# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
bun install          # Install dependencies
bun start            # Start daemon (self-daemonizes to background, logs to ~/.neoclaw/logs/)
bun onboard          # Generate ~/.neoclaw/config.json config template, compile neoclaw-cron binary
bun run dev          # Run with --watch (auto-restart on file changes)
bun run --bun tsc --noEmit  # Type-check without emitting
```

No test suite exists yet — quality assurance is manual.

## Project Structure

```
src/
├── index.ts                        # Entry point (dispatches to onboard or daemon)
├── dispatcher.ts                   # Message router (core orchestrator)
├── daemon.ts                       # Process lifecycle & self-daemonization
├── config.ts                       # Config loader (env > file > defaults)
├── onboard.ts                      # Setup wizard (creates dirs, templates, compiles CLI)
│
├── agents/
│   ├── types.ts                    # Agent interface, RunRequest/RunResponse, AgentStreamEvent
│   └── claude-code.ts              # ClaudeCodeAgent (subprocess pool, JSONL streaming)
│
├── gateway/
│   ├── types.ts                    # Gateway interface, InboundMessage, ReplyFn, StreamHandler
│   ├── feishu/
│   │   ├── gateway.ts              # FeishuGateway (WebSocket, streaming/non-streaming replies)
│   │   ├── client.ts               # Feishu SDK client factory
│   │   ├── receiver.ts             # Message parsing, dedup, media download
│   │   └── sender.ts               # Card JSON 2.0 formatting & sending
│   └── discord/
│       ├── gateway.ts              # DiscordGateway (discord.js, streaming via message editing)
│       ├── client.ts               # Discord.js client factory
│       ├── receiver.ts             # Message parsing, dedup, attachment download
│       └── sender.ts               # Message formatting & sending helpers
│
├── memory/
│   ├── mcp-server.ts               # Stdio MCP server (memory_read/search/save/list tools)
│   ├── manager.ts                  # Memory lifecycle, tool handlers, session summarization
│   ├── store.ts                    # SQLite FTS5 index over markdown files
│   └── summarizer.ts               # Session transcript summarizer (claude --print)
│
├── cron/
│   ├── types.ts                    # CronJob data model
│   ├── scheduler.ts                # Cron expression matcher & job scheduler
│   └── store.ts                    # Job persistence (~/.neoclaw/cron/*.json)
│
├── cli/
│   └── cron.ts                     # neoclaw-cron CLI binary (create/list/delete/update)
│
├── utils/
│   ├── logger.ts                   # Structured logger (daily-rotating file + console)
│   ├── mutex.ts                    # Async FIFO mutex
│   └── debounced-flush.ts          # Debounced function wrapper
│
└── templates/                      # Memory templates copied during onboard
    ├── SOUL.md                     # Identity memory
    ├── owner-profile.md            # Knowledge: personal info
    ├── preferences.md              # Knowledge: habits/workflow
    ├── people.md                   # Knowledge: contacts
    ├── projects.md                 # Knowledge: tech decisions
    └── notes.md                    # Knowledge: misc
```

Runtime data lives under `~/.neoclaw/`:
```
~/.neoclaw/
├── bin/neoclaw-cron                # Compiled CLI binary
├── cache/
│   ├── neoclaw.pid                 # Daemon PID file
│   ├── restart-notify.json         # Restart context
│   └── sessions.json              # Persisted session IDs (debounced 2s flush)
├── config.json                     # User configuration
├── cron/<id>.json                  # CronJob definitions
├── logs/YYYY-MM-DD.log             # Daily rotating logs
├── memory/
│   ├── index.sqlite                # FTS5 index database
│   ├── identity/SOUL.md            # Identity memory
│   ├── knowledge/*.md              # Knowledge topics
│   └── episodes/*.md               # Session summaries
├── skills/                         # Skill directories (each with SKILL.md)
└── workspaces/<conversationId>/
    ├── .neoclaw/.history/*.txt     # Conversation history
    ├── .mcp.json                   # MCP server config (auto-generated)
    └── .claude/skills/             # Skill symlinks (auto-managed)
```

## Architecture

Gateway pattern. `Dispatcher` (`dispatcher.ts`) routes messages from **Gateways** (I/O adapters) to **Agents** (AI backends).

```
Gateway.start(dispatcher.handle)
  → InboundMessage + ReplyFn + StreamHandler → Dispatcher → Agent.stream() → AgentStreamEvent*
                                                                            ↓
                                                             streamHandler(stream) → Gateway renders
```

**Message flow:**
1. Gateway receives a raw platform event, parses it into `InboundMessage`, creates a `reply` closure and a `streamHandler` closure with protocol context bound
2. Gateway calls `dispatcher.handle(msg, reply, streamHandler)`
3. Dispatcher acquires a per-conversation `Mutex` lock (FIFO) to prevent race conditions
4. Checks for slash commands (`/clear`, `/new`, `/restart`, `/status`, `/help`) — always use non-streaming `reply()`
5. If `streamHandler` is provided and agent has `stream()`, uses streaming path; otherwise falls back to `agent.run()` + `reply()`
6. Gateway's `streamHandler` renders content progressively as events arrive

**Session isolation**: Thread messages use key `${chatId}_thread_${threadId}` so threads don't share context with the main chat.

### Key Interfaces (in `*/types.ts`)

- `Agent`: `run()`, `stream?()`, `healthCheck()`, `clearConversation()`, `dispose()` — AI backend
- `Gateway`: `start(handler)`, `stop()`, `send()` — messaging platform adapter
- `ReplyFn`: `(response: RunResponse) => Promise<void>` — for slash commands and non-streaming fallback
- `StreamHandler`: `(stream: AsyncIterable<AgentStreamEvent>) => Promise<void>` — for progressive rendering
- `MessageHandler`: `(msg, reply, streamHandler?) => Promise<void>` — called by Gateway for each message
- `InboundMessage`: `id`, `text`, `chatId`, `threadRootId?`, `authorId`, `authorName?`, `gatewayKind`, `attachments?: Attachment[]`, `meta?`
- `RunRequest`: `text`, `conversationId`, `chatId`, `gatewayKind`, `attachments?`, `extra?`
- `RunResponse`: `text`, `thinking?`, `sessionId?`, `costUsd?`, `inputTokens?`, `outputTokens?`, `elapsedMs?`, `model?`
- `AgentStreamEvent`:
  - `{ type: 'thinking_delta', text }` — incremental thinking display
  - `{ type: 'text_delta', text }` — response text
  - `{ type: 'tool_use', name, input }` — tool invocations
  - `{ type: 'ask_questions', questions, conversationId }` — interactive form (AskUserQuestion)
  - `{ type: 'done', response: RunResponse }` — final response with stats
- `AskQuestion`: `question`, `header?`, `options: { label, description? }[]`, `multiSelect?`

### Agents

`ClaudeCodeAgent` uses Claude Code CLI via long-running subprocess with bidirectional JSONL streaming. Maintains one subprocess per `conversationId` (pooled, reaped after **20 min** idle). After idle reap, session IDs are persisted to `~/.neoclaw/cache/sessions.json` so the next request **resumes** the same Claude session (`--resume <sessionId>`). Each conversation runs in its own workspace directory `~/.neoclaw/workspaces/<conversationId>` (`:` replaced with `_`); the directory is created on first use. Default model: `claude-sonnet-4-6`.

The `stream()` method yields `AgentStreamEvent`s: `thinking_delta`, `text_delta`, and `tool_use` are emitted for each JSONL `content_block_delta`; a final `done` event carries the full `RunResponse` (including stats).

**Disallowed native tools**: CronCreate, CronDelete, CronList — cron is handled via the built-in `neoclaw-cron` CLI instead.

### Gateways

`FeishuGateway` (Feishu/Lark WebSocket). Handles:
- Reaction emoji lifecycle (`OneSecond` emoji added on receive, removed after reply)
- Reply threading (replies are sent as thread replies to the original message)
- Error reporting back to the user — all transparent to the Dispatcher
- **Streaming responses** via Feishu Card JSON 2.0 (cardkit API): card created lazily on first delta, updated progressively via `cardkit.v1.cardElement.content`, closed with `cardkit.v1.card.settings`. `print_strategy: 'delay'` gives typewriter effect on the client side
- **Thinking panel**: inserted dynamically via `insertThinkingPanel()` only when a `thinking_delta` arrives (not pre-created); collapsed automatically on `done`
- **Interactive forms**: `ask_questions` events rendered as card form elements for AskUserQuestion; responses routed back through the card action callback
- Non-streaming responses (slash commands, proactive sends) use Feishu Card JSON 2.0 cards with optional collapsible Thinking panel, markdown body, stats note footer
- Media attachment download: images, files, audio, video, stickers are downloaded and passed as `Attachment[]` in `InboundMessage.attachments`; a `<media:type>` placeholder is appended to the message text
- Quoted/parent message fetching: when a message quotes another (`parent_id`), the quoted text is prepended as `[Replying to: "..."]`
- In group chats, the sender's display name is prepended to the message text for context
- `groupAutoReply`: chats listed in `feishu.groupAutoReply` receive replies without requiring an @mention

**Feishu sender** (`gateway/feishu/sender.ts`): Two card formats:
1. **Non-streaming** (direct send): `buildCard()` → `sendCard()` / `sendMarkdown()`
2. **Streaming** (cardkit): `buildStreamingCard()` → `createCardEntity()` → `sendCardByRef()` → `updateCardText()` / `insertThinkingPanel()` / `patchCardElement()` / `appendCardElements()` → `closeCardStreaming()`
   - Element IDs tracked in `STREAM_EL` constant (`thinking_panel`, `thinking_md`, `thinking_hr`, `main_md`, `stats_hr`, `stats_note`)
   - Stats footer uses `markdown` tag (JSON 2.0 does not support `note` tag)
   - Question forms rendered via `buildQuestionFormElements()`

`DiscordGateway` (Discord via discord.js). Handles:
- Typing indicator while processing (refreshed every 8s)
- Reply threading (replies to the original message)
- Error reporting back to the user
- **Streaming responses** via progressive message editing: message created lazily on first delta, edited at most once per 1s to respect rate limits. When content exceeds Discord's 2000-char limit, follow-up messages are sent automatically
- **Thinking display**: thinking and tool_use content rendered in Discord spoiler tags (`||...||`)
- Stats footer rendered as small text (`-# *stats*`)
- Media attachment download: images, files, audio, video downloaded and passed as `Attachment[]`
- Reply/reference message fetching: quoted text prepended as `[Replying to: "..."]`
- In guild channels, the sender's username is prepended to the message text for context
- `autoReplyChannels`: channels listed in `discord.autoReplyChannels` receive replies without requiring an @mention
- DM support: responds to direct messages without requiring @mention
- Thread support: messages in threads get isolated sessions via `threadRootId`

### Daemon

`daemon.ts`: Self-daemonizes on first launch (forks to background with `NEOCLAW_DAEMON=1` env var, redirects I/O to `~/.neoclaw/logs/neoclaw.log`). Uses PID file (`~/.neoclaw/cache/neoclaw.pid`) with SIGTERM takeover of existing instance (up to 5s grace, then SIGKILL). `/restart` command saves `~/.neoclaw/cache/restart-notify.json` (contains `{ chatId, gatewayKind }`), forks a new process, then aborts the current one; new process waits 5s for gateways to initialize, then delivers restart confirmation via `dispatcher.sendTo()` (retries up to 3 times with 3s delay).

### Cron System

Scheduled jobs triggered via the `neoclaw-cron` CLI binary (compiled during `bun onboard`).

- **Scheduler** (`cron/scheduler.ts`): Polls every 30s for due jobs. Standard 5-field cron expressions (`min hour dom month dow`) with support for `*`, ranges, steps, and lists. Double-fire prevention with 50s grace period. One-time jobs (`runAt`) are disabled after firing.
- **Store** (`cron/store.ts`): Persists jobs as `~/.neoclaw/cron/<id>.json`.
- **CLI** (`cli/cron.ts`): `neoclaw-cron create|list|delete|update` — reads `NEOCLAW_CHAT_ID` and `NEOCLAW_GATEWAY_KIND` from env. Output is JSON.
- **Execution**: Fires jobs as synthetic `InboundMessage` through Dispatcher.

### MCP & Skills Workspace Sync

`ClaudeCodeAgent._prepareWorkspace()` runs each time a new Claude Code subprocess starts:
- `_syncMcpServers()` hot-reloads `mcpServers` from the config file (not cached opts) and writes `<workspace>/.mcp.json`; the built-in `neoclaw-memory` MCP server is always injected alongside user-configured servers.
- `_syncSkills()` reads `skillsDir`, symlinks valid skill directories (containing `SKILL.md`) into `<workspace>/.claude/skills/`, and removes stale symlinks for deleted skills.

### Memory System

Three-layer architecture (`src/memory/`) exposed via a built-in stdio MCP server:

- **MemoryStore** (`store.ts`): SQLite FTS5 index over markdown files. Content table + FTS5 virtual table with triggers for sync. Categories: `identity`, `knowledge`, `episode`. `reindex(memoryDir)` rebuilds from disk. CJK-aware search (character-level OR fallback for improved recall).
- **MemoryManager** (`manager.ts`): Tool handlers (`handleRead`, `handleSearch`, `handleSave`, `handleList`), session summarization (`summarizeSession`), periodic reindex (every 5 min).
- **Summarizer** (`summarizer.ts`): Calls `claude --print` (haiku model, configurable via `agent.summaryModel`) to generate structured session summaries with frontmatter.
- **MCP Server** (`mcp-server.ts`): Standalone stdio MCP server. Automatically injected into each workspace's `.mcp.json`. Receives `NEOCLAW_MEMORY_DIR` via env var.
- **Session summarization**: On `/clear` or `/new`, Dispatcher calls `summarizeSession()` which reads only new content from `.history/` (tracked via `.last-summarized-offset` marker), generates summary, saves to `episodes/`, updates index.
- **Storage layout**: `~/.neoclaw/memory/` — `identity/SOUL.md` (identity), `knowledge/*.md` (semantic), `episodes/*.md` (episodic), `index.sqlite` (FTS5 index). All `.md` files use the same frontmatter format (`title`, `date`, `tags`).
- **Four tools**: `memory_read` (get entry by id), `memory_search` (query + optional category filter), `memory_save` (content + topic for knowledge, or category="identity" for identity/SOUL.md), `memory_list` (list entries with id/title/category/date/tags; optional category filter).

## Configuration

Loaded from env vars > `~/.neoclaw/config.json` > defaults. Env var prefix: `NEOCLAW_*` for agent/runtime, `FEISHU_*` for Feishu credentials, `DISCORD_*` for Discord credentials.

```jsonc
{
  "agent": {
    "type": "claude_code",          // only supported value
    "model": "sonnet",              // Claude model name or ID
    "summaryModel": "haiku",        // model for session summarization
    "systemPrompt": "...",          // extra system prompt
    "allowedTools": [],             // empty = --dangerously-skip-permissions
    "timeoutSecs": 600              // agent response timeout
  },
  "feishu": {
    "appId": "",
    "appSecret": "",
    "verificationToken": "",
    "encryptKey": "",
    "domain": "feishu",             // "feishu", "lark", or custom base URL
    "groupAutoReply": []            // chat IDs for auto-reply without @mention
  },
  "discord": {
    "botToken": "",                 // Discord bot token
    "autoReplyChannels": []         // channel IDs for auto-reply without @mention
  },
  "mcpServers": {                   // MCP servers exposed to agents (hot-reloaded)
    "server-name": {
      "type": "stdio",              // "stdio" | "http" | "sse"
      "command": "npx",
      "args": ["-y", "@example/mcp-server"],
      "env": {}
    }
  },
  "skillsDir": "~/.neoclaw/skills", // skill directories (each with SKILL.md)
  "logLevel": "info",               // "debug" | "info" | "warn" | "error"
  "workspacesDir": "~/.neoclaw/workspaces"  // base dir; per-conversation subdirs created on demand
}
```

**Env var overrides**: `NEOCLAW_AGENT_TYPE`, `NEOCLAW_MODEL`, `NEOCLAW_SUMMARY_MODEL`, `NEOCLAW_SYSTEM_PROMPT`, `NEOCLAW_ALLOWED_TOOLS`, `NEOCLAW_TIMEOUT_SECS`, `NEOCLAW_LOG_LEVEL`, `NEOCLAW_WORKSPACES_DIR`, `NEOCLAW_SKILLS_DIR`, `NEOCLAW_CONFIG` (config file path), `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_VERIFICATION_TOKEN`, `FEISHU_ENCRYPT_KEY`, `FEISHU_DOMAIN`, `FEISHU_GROUP_AUTO_REPLY`, `DISCORD_BOT_TOKEN`, `DISCORD_AUTO_REPLY_CHANNELS`.

## Conventions

- Full async/await — no sync blocking in async paths
- TypeScript strict mode with `noUncheckedIndexedAccess`
- Interfaces over class inheritance for loose coupling
- All runtime files (`logs/`, `cache/`, `workspaces/`, `skills/`, `memory/`, `cron/`) live under `~/.neoclaw/`
- `Bun.spawn()` for subprocesses; `Bun.sleepSync()` only in daemon takeover loop
- Per-conversation `Mutex` (FIFO) for serial message processing — prevents race conditions
- Session IDs flushed to disk via debounced writer (2s coalesce)
- Dependencies: `@larksuiteoapi/node-sdk` (Feishu API), `discord.js` (Discord API), `@modelcontextprotocol/sdk` (MCP server)
- ESLint + Prettier for linting/formatting
