// ============================================================
//  src/sync.js
//  Auto-Sync Listener
//  Monitors #announcements and #admin-docs channels.
//  Writes new messages to Firestore to keep the AI grounded.
// ============================================================

'use strict';

const { Events, PermissionFlagsBits } = require('discord.js');
const { addToUpdates, addToKnowledgeBase } = require('./firebase');

// Channel IDs from environment variables
const ANNOUNCEMENTS_CHANNEL_ID = process.env.ANNOUNCEMENTS_CHANNEL_ID;
const ADMIN_DOCS_CHANNEL_ID = process.env.ADMIN_DOCS_CHANNEL_ID;

// Minimum content length to sync (avoid syncing empty or trivial messages)
const MIN_CONTENT_LENGTH = 10;
const MANAGER_ROLE_ID = process.env.MANAGER_ROLE_ID;

/**
 * Only trusted staff may write into the knowledge base / updates.
 * Without this, any member who can post in the sync channels could
 * poison the AI's grounded answers. Allowed: Administrator,
 * Manage Server, or the configured Manager role.
 */
function canSyncToKnowledgeBase(message) {
    const member = message.member;
    if (!member) return false; // DMs / unresolved member: never sync
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    if (MANAGER_ROLE_ID && member.roles.cache.has(MANAGER_ROLE_ID)) return true;
    return false;
}

/**
 * Starts the sync event listeners on the Discord client.
 * This piggybacks on the existing MessageCreate event to detect
 * messages in monitored channels.
 *
 * Call this once in index.js after the client is ready.
 *
 * @param {import('discord.js').Client} client
 */
function startSyncListeners(client) {
    if (!ANNOUNCEMENTS_CHANNEL_ID && !ADMIN_DOCS_CHANNEL_ID) {
        console.warn('[Sync] WARNING: No sync channel IDs configured. Set ANNOUNCEMENTS_CHANNEL_ID and/or ADMIN_DOCS_CHANNEL_ID in .env.');
        return;
    }

    client.on(Events.MessageCreate, async (message) => {
        // Ignore bot messages for sync (prevents feedback loops)
        if (message.author.bot) return;

        // Ignore messages that are too short to be meaningful
        if (!message.content || message.content.length < MIN_CONTENT_LENGTH) return;

        const channelId = message.channelId;

        // ── Permission check: staff only ─────────────────────
        if ((channelId === ANNOUNCEMENTS_CHANNEL_ID || channelId === ADMIN_DOCS_CHANNEL_ID)
            && !canSyncToKnowledgeBase(message)) {
            console.warn(`[Sync] Ignored sync-channel message from non-staff user ${message.author.id} in ${channelId}.`);
            return;
        }

        // ── Sync: #announcements → `updates` collection ──────────
        if (channelId === ANNOUNCEMENTS_CHANNEL_ID) {
            console.log(`[Sync] New announcement detected. Syncing to Firestore...`);
            await addToUpdates(message.content, message.author.id);
            return;
        }

        // ── Sync: #admin-docs → `knowledge_base` collection ──────
        if (channelId === ADMIN_DOCS_CHANNEL_ID) {
            console.log(`[Sync] New admin-doc detected. Syncing to Firestore knowledge_base...`);
            await addToKnowledgeBase(message.content, 'admin-docs');
            return;
        }
    });

    console.log('[Sync] Listeners active for channels:');
    console.log(`  #announcements → ${ANNOUNCEMENTS_CHANNEL_ID || 'NOT SET'}`);
    console.log(`  #admin-docs    → ${ADMIN_DOCS_CHANNEL_ID || 'NOT SET'}`);
}

module.exports = { startSyncListeners };
