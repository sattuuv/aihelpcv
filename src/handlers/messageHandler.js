// ============================================================
//  src/handlers/messageHandler.js
//  Discord Message Handler
//
//  Logic:
//  - #ai-help channel: Auto-reply, tagging the user.
//  - Other channels: Respond ONLY if @mentioned.
//  - Account stat queries: Fetch from Firestore, reply Ephemerally.
//  - Image attachments: Block (Image processing disabled).
// ============================================================

'use strict';

const { askAI, IMAGE_PROCESSING_ENABLED } = require('../ai');
const { getUserData, getAIMetadata } = require('../firebase');

const AI_HELP_CHANNEL_ID = process.env.AI_HELP_CHANNEL_ID;

// ── Rate limit (per user, sliding window) ───────────────────
// Protects AI quota/cost from spam. Defaults: 5 queries / 60s.
const RATE_LIMIT_MAX = parseInt(process.env.AI_RATE_LIMIT_MAX, 10) || 5;
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.AI_RATE_LIMIT_WINDOW_MS, 10) || 60_000;
const rateLimitHits = new Map(); // userId -> [timestamps]
const rateLimitWarnedAt = new Map(); // userId -> last warning timestamp

function isRateLimited(userId) {
    const now = Date.now();
    const hits = (rateLimitHits.get(userId) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (hits.length >= RATE_LIMIT_MAX) {
        rateLimitHits.set(userId, hits);
        return true;
    }
    hits.push(now);
    rateLimitHits.set(userId, hits);
    return false;
}

// Keywords that signal the user wants their private account stats
const PRIVATE_STAT_KEYWORDS = [
    'my stats', 'my earnings', 'my account', 'my status',
    'my social', 'my balance', 'check my', 'my profile',
];

/**
 * Main message handler. Called for every non-bot MessageCreate event.
 *
 * @param {import('discord.js').Client} client
 * @param {import('discord.js').Message} message
 */
async function handleMessage(client, message) {
    const isAIHelpChannel = message.channelId === AI_HELP_CHANNEL_ID;
    const isMentioned = message.mentions.users.has(client.user.id);

    // ── Guard: Only respond in #ai-help (auto) OR if @mentioned ──
    if (!isAIHelpChannel && !isMentioned) return;

    // ── Guard: Block image attachments (Memory Guard) ─────────
    if (!IMAGE_PROCESSING_ENABLED && message.attachments.size > 0) {
        const hasImage = [...message.attachments.values()].some((a) =>
            a.contentType && a.contentType.startsWith('image/')
        );
        if (hasImage) {
            const reply = '🚫 **Image processing is currently disabled.** Please describe your issue in text and I\'ll do my best to help!';
            return sendContextualReply(message, reply, false);
        }
    }

    // Strip the bot mention from the message content to get the clean query
    const cleanQuery = message.content
        .replace(`<@${client.user.id}>`, '')
        .replace(`<@!${client.user.id}>`, '')
        .trim();

    if (!cleanQuery) {
        return sendContextualReply(message, 'Hi! How can I help you today? 😊', false);
    }

    // ── Guard: Per-user rate limit before any AI call ─────────
    if (isRateLimited(message.author.id)) {
        const now = Date.now();
        // Warn at most once per window so the warning itself can't spam.
        if (now - (rateLimitWarnedAt.get(message.author.id) || 0) >= RATE_LIMIT_WINDOW_MS) {
            rateLimitWarnedAt.set(message.author.id, now);
            return sendContextualReply(message, '⏳ You are sending messages too fast. Please wait a minute and try again.', false);
        }
        return;
    }

    // ── Check if user is asking for private account stats ─────
    const isPrivateQuery = PRIVATE_STAT_KEYWORDS.some((kw) =>
        cleanQuery.toLowerCase().includes(kw)
    );

    // Show typing indicator
    await message.channel.sendTyping().catch(() => { });

    if (isPrivateQuery) {
        await handlePrivateStatQuery(client, message, cleanQuery);
    } else {
        await handlePublicQuery(message, cleanQuery);
    }
}

// ============================================================
//  PUBLIC QUERY: General AI answer, post in channel
// ============================================================
async function handlePublicQuery(message, query) {
    try {
        const response = await askAI(query);

        // In #ai-help, tag the user so they don't miss the reply
        const replyContent = `<@${message.author.id}> ${response}`;
        await sendContextualReply(message, replyContent, false);
    } catch (err) {
        console.error('[MessageHandler] handlePublicQuery error:', err.message);
        await message.reply('Sorry, I ran into an issue. Please try again.');
    }
}

// ============================================================
//  PRIVATE QUERY: Fetch user data, reply Ephemerally via DM
//  Discord.js does NOT support ephemeral messages outside slash
//  commands, so we DM the user and confirm in channel.
// ============================================================
async function handlePrivateStatQuery(client, message, query) {
    try {
        const discordId = message.author.id;
        const userData = await getUserData(discordId);

        if (!userData) {
            // Can't find user — reply ephemerally via DM
            await dmUser(client, discordId,
                '⚠️ I couldn\'t find your account in our database. Please make sure you\'re registered. If this is wrong, open a support ticket.'
            );
            await message.reply(`<@${discordId}> I've sent your account info to your DMs! 🔒`);
            return;
        }

        const aiResponse = await askAI(query, userData);

        // Send the sensitive data via DM (private / ephemeral-equivalent)
        await dmUser(client, discordId,
            `🔒 **Your Private Account Info:**\n\n${aiResponse}`
        );

        // Confirm publicly without revealing data
        await sendContextualReply(
            message,
            `<@${discordId}> I've sent your account stats to your DMs to keep them private! 🔒`,
            false
        );
    } catch (err) {
        console.error('[MessageHandler] handlePrivateStatQuery error:', err.message);
        await message.reply('Sorry, I couldn\'t retrieve your account data. Please try again.');
    }
}

// ============================================================
//  HELPERS
// ============================================================

/**
 * Send a reply. Uses message.reply() to keep thread context.
 */
async function sendContextualReply(message, content, ephemeral = false) {
    try {
        // Truncate if over Discord's 2000-char limit
        const truncated = content.length > 1990
            ? content.substring(0, 1987) + '...'
            : content;
        await message.reply({ content: truncated });
    } catch (err) {
        console.error('[MessageHandler] Failed to send reply:', err.message);
    }
}

/**
 * Send a DM to a user (ephemeral-equivalent for non-slash commands).
 */
async function dmUser(client, discordId, content) {
    try {
        const user = await client.users.fetch(discordId);
        await user.send(content);
    } catch (err) {
        console.error(`[MessageHandler] Could not DM user ${discordId}:`, err.message);
    }
}

module.exports = { handleMessage };
