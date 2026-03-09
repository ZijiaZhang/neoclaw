/**
 * DiscordGateway — Discord messaging gateway adapter.
 *
 * Connects to Discord via discord.js, parses incoming messages,
 * and delivers responses as channel messages.
 *
 * Protocol-level concerns handled here:
 * - Discord.js client lifecycle
 * - Message deduplication (via receiver.ts)
 * - Typing indicator while processing
 * - Reply threading (replies to the original message)
 * - Error reporting back to the user
 * - Streaming responses via progressive message editing
 */

import type { Client, Message, TextChannel, DMChannel, ThreadChannel } from 'discord.js';
import type { AgentStreamEvent, RunResponse } from '../../agents/types.js';
import type { DiscordConfig } from '../../config.js';
import { logger } from '../../utils/logger.js';
import type { Gateway, InboundMessage, MessageHandler, ReplyFn, StreamHandler } from '../types.js';
import { createDiscordClient } from './client.js';
import { parseMessage } from './receiver.js';
import { buildResponseText, formatStats, sendLongMessage } from './sender.js';

const log = logger('discord');

/** Discord message character limit. */
const MAX_MESSAGE_LENGTH = 2000;

/** Minimum interval between message edits (ms) to avoid rate limits. */
const EDIT_INTERVAL_MS = 1000;

type SendableChannel = TextChannel | DMChannel | ThreadChannel;

// ── DiscordGateway ───────────────────────────────────────────

export class DiscordGateway implements Gateway {
  readonly kind = 'discord';

  private _client: Client | null = null;
  private _stopped = false;
  private _handler: MessageHandler | null = null;
  private _resolveStart: (() => void) | null = null;

  constructor(private readonly _config: DiscordConfig) {}

  async start(handler: MessageHandler): Promise<void> {
    if (!this._config.botToken) {
      throw new Error('Discord gateway: botToken is required');
    }
    this._handler = handler;

    const client = createDiscordClient();
    this._client = client;

    client.on('ready', () => {
      log.info(`Discord bot logged in as ${client.user?.tag}`);
    });

    client.on('messageCreate', async (msg: Message) => {
      if (this._stopped) return;
      try {
        await this._handleMessage(msg);
      } catch (err) {
        log.error(`Unhandled error in Discord message handler: ${err}`);
      }
    });

    await client.login(this._config.botToken);
    log.info('Discord gateway started');

    // start() must not resolve until stop() is called
    return new Promise<void>((resolve) => {
      this._resolveStart = resolve;
    });
  }

  async stop(): Promise<void> {
    this._stopped = true;
    this._handler = null;
    if (this._client) {
      this._client.destroy();
      this._client = null;
    }
    if (this._resolveStart) {
      this._resolveStart();
      this._resolveStart = null;
    }
    log.info('Discord gateway stopped');
  }

  /** Proactively send a message to a channel (e.g. restart notifications). */
  async send(chatId: string, response: RunResponse): Promise<void> {
    if (!this._client) return;
    const channel = await this._client.channels.fetch(chatId);
    if (!channel || !channel.isTextBased()) {
      log.warn(`send: channel "${chatId}" not found or not text-based`);
      return;
    }

    const stats = formatStats(response);
    const text = buildResponseText({
      text: response.text,
      thinking: response.thinking,
      stats,
    });
    await sendLongMessage(channel as SendableChannel, text);
  }

  // ── Internals ───────────────────────────────────────────────

  private async _handleMessage(msg: Message): Promise<void> {
    if (!this._handler || !this._client?.user) return;

    const parsed = await parseMessage(msg, this._client.user.id, {
      autoReplyChannels: this._config.autoReplyChannels,
    });
    if (!parsed) return;

    const inbound: InboundMessage = {
      id: parsed.messageId,
      text: parsed.text,
      chatId: parsed.channelId,
      threadRootId: parsed.threadId,
      authorId: parsed.authorId,
      authorName: parsed.authorName,
      gatewayKind: this.kind,
      attachments: parsed.attachments,
      meta: {
        isGuild: parsed.isGuild,
        mentionedBot: parsed.mentionedBot,
      },
    };

    const channel = msg.channel as SendableChannel;

    // reply() for slash commands and non-streaming fallback
    const reply: ReplyFn = (response) =>
      this._sendReply(channel, response, parsed.messageId);
    // streamHandler for normal agent responses (progressive message editing)
    const streamHandler: StreamHandler = (stream) =>
      this._streamingReply(channel, stream, parsed.messageId);

    // Show typing indicator while processing
    let typingInterval: ReturnType<typeof setInterval> | null = null;
    try {
      channel.sendTyping().catch(() => {});
      typingInterval = setInterval(() => {
        channel.sendTyping().catch(() => {});
      }, 8000);

      await this._handler(inbound, reply, streamHandler);
    } catch (err) {
      log.error(`Failed to process message ${parsed.messageId}: ${err}`);
      try {
        await msg.reply(`**Error:** ${String(err)}`.slice(0, MAX_MESSAGE_LENGTH));
      } catch {
        /* give up */
      }
    } finally {
      if (typingInterval) clearInterval(typingInterval);
    }
  }

  /** Non-streaming reply (slash commands, proactive sends). */
  private async _sendReply(
    channel: SendableChannel,
    response: RunResponse,
    replyToMessageId: string
  ): Promise<void> {
    const stats = formatStats(response);
    const text = buildResponseText({
      text: response.text,
      thinking: response.thinking,
      stats,
    });
    await sendLongMessage(channel, text, { replyToMessageId });
  }

  /**
   * Streaming reply: creates a message on the first content event,
   * then progressively edits it as agent events arrive.
   *
   * Discord has a 2000-char limit per message and rate limits on edits,
   * so we:
   * - Edit at most once per EDIT_INTERVAL_MS
   * - When content exceeds MAX_MESSAGE_LENGTH, send follow-up messages
   * - Thinking and tool_use content goes into a spoiler block
   */
  private async _streamingReply(
    channel: SendableChannel,
    stream: AsyncIterable<AgentStreamEvent>,
    replyToMessageId: string
  ): Promise<void> {
    let currentMsg: Message | null = null;
    let processText = ''; // Accumulated thinking + tool call content
    let mainText = '';
    let lastEditTime = 0;

    // Messages already sent that are "complete" (overflow messages)
    const sentMessages: Message[] = [];

    const ensureMessage = async (): Promise<Message> => {
      if (currentMsg) return currentMsg;
      try {
        const ref = await channel.messages.fetch(replyToMessageId).catch(() => null);
        if (ref) {
          currentMsg = await ref.reply('...');
        } else {
          currentMsg = await channel.send('...');
        }
      } catch {
        currentMsg = await channel.send('...');
      }
      return currentMsg;
    };

    const buildCurrentContent = (): string => {
      const parts: string[] = [];
      if (processText) {
        const truncated =
          processText.length > 800 ? processText.slice(0, 800) + '...' : processText;
        parts.push(`||💭 **Thinking**\n${truncated}||`);
      }
      parts.push(mainText || '...');
      return parts.join('\n\n');
    };

    const flushEdit = async (force: boolean = false): Promise<void> => {
      const now = Date.now();
      if (!force && now - lastEditTime < EDIT_INTERVAL_MS) return;
      if (!currentMsg) return;

      const content = buildCurrentContent();

      // If content fits in one message, edit in place
      if (content.length <= MAX_MESSAGE_LENGTH) {
        await currentMsg.edit(content).catch((e) => log.warn(`edit failed: ${e}`));
        lastEditTime = now;
        return;
      }

      // Content overflows: finalize current message and start a new one
      // Put only the main text in the current message (thinking already shown)
      const mainContent = mainText.slice(0, MAX_MESSAGE_LENGTH);
      await currentMsg.edit(mainContent).catch((e) => log.warn(`edit failed: ${e}`));
      sentMessages.push(currentMsg);

      // The rest goes into a new message
      const overflow = mainText.slice(MAX_MESSAGE_LENGTH);
      if (overflow) {
        currentMsg = await channel.send(overflow.slice(0, MAX_MESSAGE_LENGTH));
        mainText = overflow;
      }
      lastEditTime = now;
    };

    try {
      for await (const event of stream) {
        if (event.type === 'thinking_delta') {
          processText += event.text;
          await ensureMessage();
          await flushEdit();
        } else if (event.type === 'tool_use') {
          const inputStr = JSON.stringify(event.input);
          const truncated = inputStr.length > 200 ? inputStr.slice(0, 200) + '…' : inputStr;
          processText += `\n> 🔧 **${event.name}** \`${truncated}\`\n`;
          await ensureMessage();
          await flushEdit();
        } else if (event.type === 'text_delta') {
          mainText += event.text;
          await ensureMessage();
          await flushEdit();
        } else if (event.type === 'done') {
          const response = event.response;
          await ensureMessage();

          // Final flush with canonical response text
          mainText = response.text || mainText;

          const stats = formatStats(response);
          const parts: string[] = [];
          if (processText) {
            const truncated =
              processText.length > 800 ? processText.slice(0, 800) + '...' : processText;
            parts.push(`||💭 **Thinking**\n${truncated}||`);
          }
          parts.push(mainText);
          if (stats) {
            parts.push(`-# *${stats}*`);
          }

          const finalContent = parts.join('\n\n');

          // If it fits, edit in place. Otherwise, send the full response as split messages.
          if (finalContent.length <= MAX_MESSAGE_LENGTH) {
            await currentMsg!.edit(finalContent).catch((e) => log.warn(`final edit failed: ${e}`));
          } else {
            // Replace current message with first chunk, send rest as follow-ups
            const chunks = splitForDiscord(finalContent);
            await currentMsg!
              .edit(chunks[0]!)
              .catch((e) => log.warn(`final edit failed: ${e}`));
            for (let i = 1; i < chunks.length; i++) {
              await channel.send(chunks[i]!).catch((e) => log.warn(`follow-up send failed: ${e}`));
            }
          }
        }
      }
    } catch (err) {
      log.error(`Streaming reply error: ${err}`);
      // Try to send the error in the current message
      const errMsg = currentMsg as Message | null;
      if (errMsg) {
        await errMsg
          .edit(`${mainText}\n\n**Error:** ${String(err)}`.slice(0, MAX_MESSAGE_LENGTH))
          .catch(() => {});
      }
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────

/** Split content into chunks that fit within Discord's message limit. */
function splitForDiscord(content: string): string[] {
  if (content.length <= MAX_MESSAGE_LENGTH) return [content];

  const chunks: string[] = [];
  let remaining = content;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_MESSAGE_LENGTH) {
      chunks.push(remaining);
      break;
    }

    let splitIdx = remaining.lastIndexOf('\n', MAX_MESSAGE_LENGTH);
    if (splitIdx < MAX_MESSAGE_LENGTH / 2) {
      splitIdx = remaining.lastIndexOf(' ', MAX_MESSAGE_LENGTH);
    }
    if (splitIdx < MAX_MESSAGE_LENGTH / 2) {
      splitIdx = MAX_MESSAGE_LENGTH;
    }

    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }

  return chunks;
}
