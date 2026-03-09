/**
 * Discord message parsing and deduplication.
 *
 * Handles:
 * - Message dedup (in-memory with TTL)
 * - Text extraction from Discord messages
 * - Attachment download (images, files)
 * - Bot @mention detection and stripping
 * - Reply/reference message fetching
 */

import type { Attachment as AgentAttachment } from '../../agents/types.js';
import { logger } from '../../utils/logger.js';
import type { Message } from 'discord.js';

const log = logger('discord:receiver');

// ── Deduplication ─────────────────────────────────────────────

const DEDUP_TTL_MS = 600_000;
const DEDUP_MAX_ENTRIES = 1_000;

const seenIds = new Map<string, number>();

/** Returns true if the message is new (and marks it as seen). */
function markSeen(messageId: string): boolean {
  const now = Date.now();

  // Periodic cleanup of expired entries
  if (seenIds.size > DEDUP_MAX_ENTRIES / 2) {
    for (const [id, ts] of seenIds) {
      if (now - ts > DEDUP_TTL_MS) seenIds.delete(id);
    }
  }

  if (seenIds.has(messageId)) return false;

  if (seenIds.size >= DEDUP_MAX_ENTRIES) {
    const oldest = seenIds.keys().next().value;
    if (oldest) seenIds.delete(oldest);
  }

  seenIds.set(messageId, now);
  return true;
}

// ── Parsed message ────────────────────────────────────────────

export type ParsedMessage = {
  messageId: string;
  text: string;
  channelId: string;
  threadId?: string;
  authorId: string;
  authorName?: string;
  isGuild: boolean;
  mentionedBot: boolean;
  attachments: AgentAttachment[];
};

// ── Attachment download ───────────────────────────────────────

async function downloadAttachments(msg: Message): Promise<AgentAttachment[]> {
  const results: AgentAttachment[] = [];
  for (const attachment of msg.attachments.values()) {
    try {
      const res = await fetch(attachment.url);
      if (!res.ok) continue;
      const buffer = Buffer.from(await res.arrayBuffer());
      const contentType = attachment.contentType ?? 'application/octet-stream';
      const mediaType = contentType.startsWith('image/')
        ? 'image'
        : contentType.startsWith('audio/')
          ? 'audio'
          : contentType.startsWith('video/')
            ? 'video'
            : 'file';
      results.push({ buffer, mediaType, fileName: attachment.name ?? undefined });
    } catch (err) {
      log.warn(`Failed to download attachment ${attachment.id}: ${err}`);
    }
  }
  return results;
}

// ── Main processing function ──────────────────────────────────

export async function parseMessage(
  msg: Message,
  botUserId: string,
  opts: { autoReplyChannels?: string[] } = {}
): Promise<ParsedMessage | null> {
  // Ignore bot messages
  if (msg.author.bot) return null;

  if (!markSeen(msg.id)) return null;

  const channelId = msg.channelId;
  const isGuild = msg.guild !== null;
  const mentionedBot = msg.mentions.users.has(botUserId);
  const isAutoReply = opts.autoReplyChannels?.includes(channelId) ?? false;
  const isDM = !isGuild;

  // In guild channels, only respond when @mentioned or in an auto-reply channel
  if (isGuild && !mentionedBot && !isAutoReply) return null;

  // Strip bot mention from message text
  let text = msg.content;
  if (mentionedBot) {
    text = text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
  }

  // Determine thread context
  let threadId: string | undefined;
  if (msg.channel.isThread()) {
    threadId = msg.channel.id;
  }

  // Fetch referenced/replied-to message
  if (msg.reference?.messageId) {
    try {
      const ref = await msg.channel.messages.fetch(msg.reference.messageId);
      if (ref) {
        const refText = ref.content.slice(0, 500);
        text = `[Replying to: "${refText}"]\n\n${text}`;
      }
    } catch {
      /* skip */
    }
  }

  // In guild channels (non-auto-reply), prepend author info for context
  if (isGuild && !isAutoReply && !isDM) {
    text = `${msg.author.username}: ${text}`;
  }

  // Download attachments
  const attachments = await downloadAttachments(msg);
  if (attachments.length > 0) {
    const types = attachments.map((a) => `<media:${a.mediaType}>`).join(' ');
    text = text ? `${text}\n${types}` : types;
  }

  if (!text && attachments.length === 0) return null;

  log.info(
    `Message ${msg.id}: channel=${channelId}, guild=${isGuild}, mentioned=${mentionedBot}, autoReply=${isAutoReply}`
  );

  return {
    messageId: msg.id,
    text,
    channelId,
    threadId,
    authorId: msg.author.id,
    authorName: msg.author.displayName ?? msg.author.username,
    isGuild,
    mentionedBot,
    attachments,
  };
}
