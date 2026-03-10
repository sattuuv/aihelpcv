// ============================================================
//  src/handlers/ticketHandler.js
//  Ticket Timer Handler
//
//  Logic (from PRD):
//  1. Triggered on `channelCreate` for channels matching `ticket-*`.
//  2. Waits 300 seconds (5 minutes).
//  3. If channel still exists, fetches messages → AI summarizes → Pings @manager.
// ============================================================

'use strict';

const { summarizeTicket } = require('../ai');

const MANAGER_ROLE_ID = process.env.MANAGER_ROLE_ID;
const TICKET_WAIT_MS = 5 * 60 * 1000; // 300,000 ms = 5 minutes

// Track active ticket timers to prevent double-firing
const activeTimers = new Map();

/**
 * Called when a new channel is created matching `ticket-*`.
 *
 * @param {import('discord.js').Client} client
 * @param {import('discord.js').GuildChannel} channel
 */
async function handleTicketChannel(client, channel) {
    if (activeTimers.has(channel.id)) return; // Already tracking this ticket

    console.log(`[Ticket] New ticket channel detected: ${channel.name}. Timer started (${TICKET_WAIT_MS / 1000}s).`);

    const timer = setTimeout(async () => {
        activeTimers.delete(channel.id);
        await runTicketSummary(client, channel);
    }, TICKET_WAIT_MS);

    activeTimers.set(channel.id, timer);

    // Clean up timer if the channel is deleted before the timer fires
    client.once(`channelDelete`, (deletedChannel) => {
        if (deletedChannel.id === channel.id) {
            const t = activeTimers.get(channel.id);
            if (t) {
                clearTimeout(t);
                activeTimers.delete(channel.id);
                console.log(`[Ticket] Channel ${channel.name} deleted. Timer cancelled.`);
            }
        }
    });
}

/**
 * Execute the ticket summary and manager ping.
 */
async function runTicketSummary(client, channel) {
    try {
        // Verify channel still exists
        const fetchedChannel = await client.channels.fetch(channel.id).catch(() => null);
        if (!fetchedChannel) {
            console.log(`[Ticket] Channel ${channel.name} no longer exists. Skipping summary.`);
            return;
        }

        console.log(`[Ticket] 5 minutes elapsed for ${channel.name}. Fetching messages for summary...`);

        // Fetch up to 100 messages from the ticket channel
        const messages = await fetchedChannel.messages.fetch({ limit: 100 });

        // Format messages for summarization (oldest first)
        const sortedMessages = [...messages.values()].reverse();
        const messageList = sortedMessages
            .filter((m) => !m.author.bot && m.content.trim().length > 0)
            .map((m) => ({
                author: m.author.username,
                content: m.content,
            }));

        if (messageList.length === 0) {
            console.log(`[Ticket] No user messages found in ${channel.name}. Skipping summary.`);
            return;
        }

        // Generate AI summary
        const summary = await summarizeTicket(messageList);

        // Build the manager ping message
        const managerPing = MANAGER_ROLE_ID ? `<@&${MANAGER_ROLE_ID}>` : '@Manager';

        const notificationMessage =
            `🎫 **Ticket Summary — \`${channel.name}\`**\n\n` +
            `${summary}\n\n` +
            `${managerPing} — This ticket has been open for 5 minutes without resolution. Please review! 🙏`;

        await fetchedChannel.send(notificationMessage);
        console.log(`[Ticket] Manager pinged in ${channel.name}.`);
    } catch (err) {
        console.error(`[Ticket] runTicketSummary error for ${channel.name}:`, err.message);
    }
}

/**
 * Get count of active ticket timers (for diagnostics).
 */
function getActiveTicketCount() {
    return activeTimers.size;
}

module.exports = { handleTicketChannel, getActiveTicketCount };
