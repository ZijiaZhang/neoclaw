/**
 * Discord message sending utilities.
 *
 * Two reply modes:
 *
 * 1. Non-streaming (direct send):
 *    Sends a complete message with optional thinking in a spoiler block,
 *    main content, and stats footer.
 *
 * 2. Streaming (message editing):
 *    Creates an initial message on first content delta, then progressively
 *    edits it as new content arrives. Discord has a 2000-char limit per
 *    message, so long responses are split across follow-up messages.
 *    A typing indicator is shown while the agent is processing.
 */

import type { RunResponse } from '../../agents/types.js';
import { logger } from '../../utils/logger.js';
import type { Message, TextChannel, DMChannel, ThreadChannel } from 'discord.js';

const log = logger('discord:sender');

/** Discord message character limit. */
const MAX_MESSAGE_LENGTH = 2000;

// ── Formatting helpers ────────────────────────────────────────

/** Format stats into a footer string. */
export function formatStats(response: RunResponse): string | null {
  const parts: string[] = [];
  if (response.model) parts.push(response.model);
  if (response.elapsedMs != null) parts.push(`${(response.elapsedMs / 1000).toFixed(1)}s`);
  if (response.inputTokens != null) parts.push(`${response.inputTokens} in`);
  if (response.outputTokens != null) parts.push(`${response.outputTokens} out`);
  if (response.costUsd != null) parts.push(`$${response.costUsd.toFixed(4)}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Build a complete non-streaming response string. */
export function buildResponseText(opts: {
  text: string;
  thinking?: string | null;
  stats?: string | null;
}): string {
  const parts: string[] = [];

  if (opts.thinking) {
    // Use Discord spoiler for thinking (collapsed by default)
    const truncated =
      opts.thinking.length > 800 ? opts.thinking.slice(0, 800) + '...' : opts.thinking;
    parts.push(`||💭 **Thinking**\n${truncated}||`);
  }

  parts.push(opts.text);

  if (opts.stats) {
    parts.push(`-# *${opts.stats}*`);
  }

  return parts.join('\n\n');
}

// ── Send helpers ──────────────────────────────────────────────

type SendableChannel = TextChannel | DMChannel | ThreadChannel;

/**
 * Send a potentially long message, splitting into multiple messages if needed.
 * Returns the first message sent (used as the "main" message for threading).
 */
export async function sendLongMessage(
  channel: SendableChannel,
  content: string,
  opts?: { replyToMessageId?: string }
): Promise<Message> {
  const chunks = splitMessage(content);
  let firstMsg: Message | null = null;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    try {
      let msg: Message;
      if (i === 0 && opts?.replyToMessageId) {
        // Reply to the original message
        const ref = await channel.messages.fetch(opts.replyToMessageId).catch(() => null);
        if (ref) {
          msg = await ref.reply(chunk);
        } else {
          msg = await channel.send(chunk);
        }
      } else {
        msg = await channel.send(chunk);
      }
      if (!firstMsg) firstMsg = msg;
    } catch (err) {
      log.error(`Failed to send message chunk ${i}: ${err}`);
      throw err;
    }
  }

  return firstMsg!;
}

/** Split content into chunks that fit within Discord's message limit. */
function splitMessage(content: string): string[] {
  if (content.length <= MAX_MESSAGE_LENGTH) return [content];

  const chunks: string[] = [];
  let remaining = content;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_MESSAGE_LENGTH) {
      chunks.push(remaining);
      break;
    }

    // Try to split at a newline near the limit
    let splitIdx = remaining.lastIndexOf('\n', MAX_MESSAGE_LENGTH);
    if (splitIdx < MAX_MESSAGE_LENGTH / 2) {
      // No good newline found, split at a space
      splitIdx = remaining.lastIndexOf(' ', MAX_MESSAGE_LENGTH);
    }
    if (splitIdx < MAX_MESSAGE_LENGTH / 2) {
      // No good split point, hard split
      splitIdx = MAX_MESSAGE_LENGTH;
    }

    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }

  return chunks;
}
