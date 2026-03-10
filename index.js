// ============================================================
//  ClipVault AI — index.js
//  Main Entry Point
//  Wispbyte Hosted | 512MB RAM Limit | Self-Heal Enabled
// ============================================================

'use strict';

require('dotenv').config();

const { Client, GatewayIntentBits, Events, Partials } = require('discord.js');
const cron = require('node-cron');

// ── Local Modules ──────────────────────────────────────────
const { initFirebase }        = require('./src/firebase');
const { handleMessage }       = require('./src/handlers/messageHandler');
const { handleTicketChannel } = require('./src/handlers/ticketHandler');
const { startSyncListeners }  = require('./src/sync');
const { resetDailyQuotas }    = require('./src/ai');

// ============================================================
//  SELF-HEAL: Memory Guard
//  If RAM usage exceeds 480MB, exit so Wispbyte auto-restarts.
// ============================================================
const MEMORY_THRESHOLD_MB = 480;

function startMemoryGuard() {
  setInterval(() => {
    const usedMB = process.memoryUsage().heapUsed / 1024 / 1024;
    if (usedMB > MEMORY_THRESHOLD_MB) {
      console.error(`[SELF-HEAL] Memory usage critical: ${usedMB.toFixed(1)}MB. Triggering restart.`);
      process.exit(1); // Wispbyte will auto-restart
    }
    if (usedMB > 400) {
      console.warn(`[MEMORY] Warning: ${usedMB.toFixed(1)}MB used.`);
    }
  }, 15_000); // Check every 15 seconds
}

// ============================================================
//  DISCORD CLIENT
// ============================================================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel, Partials.Message],
});

// ============================================================
//  BOOT SEQUENCE
// ============================================================
async function boot() {
  console.log('[BOOT] Initializing ClipVault AI...');

  // 1. Connect Firebase
  await initFirebase();
  console.log('[BOOT] Firebase connection established.');

  // 2. Start memory watchdog
  startMemoryGuard();
  console.log(`[BOOT] Self-Heal memory guard active (threshold: ${MEMORY_THRESHOLD_MB}MB).`);

  // 3. Register Discord event handlers
  client.once(Events.ClientReady, (c) => {
    console.log(`[BOOT] Logged in as ${c.user.tag}.`);

    // Start announcement/admin-docs sync listeners
    startSyncListeners(client);
    console.log('[BOOT] Sync listeners active.');

    // Daily quota reset at 00:00 UTC
    cron.schedule('0 0 * * *', () => {
      resetDailyQuotas();
      console.log('[CRON] Daily image quotas reset.');
    }, { timezone: 'UTC' });
  });

  // 4. Handle incoming messages
  client.on(Events.MessageCreate, async (message) => {
    // Ignore bot messages
    if (message.author.bot) return;
    await handleMessage(client, message);
  });

  // 5. Handle new channels (Ticket detection)
  client.on(Events.ChannelCreate, async (channel) => {
    if (channel.name && channel.name.startsWith('ticket-')) {
      await handleTicketChannel(client, channel);
    }
  });

  // 6. Login to Discord
  await client.login(process.env.DISCORD_TOKEN);
}

// ============================================================
//  GLOBAL ERROR HANDLERS (prevent crash loops on non-critical errors)
// ============================================================
process.on('unhandledRejection', (reason) => {
  console.error('[ERROR] Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[ERROR] Uncaught Exception:', err);
  // For critical uncaught errors, self-heal
  process.exit(1);
});

// ── Start ──────────────────────────────────────────────────
boot().catch((err) => {
  console.error('[BOOT] Fatal boot error:', err);
  process.exit(1);
});
