/**
 * Discord.js client factory and shared type definitions.
 */

import { Client, GatewayIntentBits, Partials } from 'discord.js';

// ── Client factory ────────────────────────────────────────────

/**
 * Create a Discord.js client with the required intents for message handling.
 * Not cached — one client per gateway instance.
 */
export function createDiscordClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageTyping,
    ],
    partials: [Partials.Channel, Partials.Message],
  });
}
