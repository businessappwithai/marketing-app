#!/usr/bin/env node
// Registers config/discord-commands.json as guild commands (bulk overwrite, idempotent).
// Usage: DISCORD_APP_ID=… DISCORD_GUILD_ID=… DISCORD_BOT_TOKEN=… node scripts/register-discord-commands.mjs [--dry-run]
// The bot token is read from the environment for this one call only; never commit it or paste it in chat.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const cmds = JSON.parse(readFileSync(join(ROOT, 'config', 'discord-commands.json'), 'utf8'));
for (const c of cmds) {
  if (!/^[-_a-z0-9]{1,32}$/.test(c.name) || !c.description || c.description.length > 100) throw new Error(`invalid command ${c.name}`);
}
if (process.argv.includes('--dry-run')) {
  console.log(`✓ ${cmds.length} commands valid: ${cmds.map((c) => '/' + c.name).join(' ')}`);
  process.exit(0);
}
const { DISCORD_APP_ID: app, DISCORD_GUILD_ID: guild, DISCORD_BOT_TOKEN: token } = process.env;
if (!app || !guild || !token) throw new Error('set DISCORD_APP_ID, DISCORD_GUILD_ID and DISCORD_BOT_TOKEN');
const res = await fetch(`https://discord.com/api/v10/applications/${app}/guilds/${guild}/commands`, {
  method: 'PUT', headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds),
});
if (!res.ok) throw new Error(`Discord ${res.status}: ${(await res.text()).slice(0, 300)}`);
console.log(`✓ registered ${(await res.json()).length} commands in guild ${guild}`);
