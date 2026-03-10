// ============================================================
//  src/ai.js
//  Gemini AI Core — ClipVault AI
//  - TEXT ONLY: Image processing disabled (Memory Guard).
//  - Grounded: Answers ONLY from knowledge_base + updates.
//  - Low temperature (0.2) for accuracy.
// ============================================================

'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
const {
    getKnowledgeBase,
    getUpdates,
    getAIMetadata,
    updateAIMetadata,
} = require('./firebase');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ── Model Config ────────────────────────────────────────────
const MODEL_NAME = 'gemini-1.5-flash';
const GENERATION_CONFIG = {
    temperature: 0.2,
    maxOutputTokens: 1024, // Keep responses concise to save memory
};

// MEMORY GUARD: Image processing is DISABLED.
// All multimodal / attachment content will be rejected.
const IMAGE_PROCESSING_ENABLED = false;

// ============================================================
//  KNOWLEDGE BUILDER
//  Builds a grounded system prompt from Firestore data.
// ============================================================
async function buildSystemPrompt() {
    const [knowledgeDocs, updateDocs] = await Promise.all([
        getKnowledgeBase(),
        getUpdates(),
    ]);

    const knowledgeText = knowledgeDocs
        .map((d, i) => `[KB-${i + 1}] ${d.content}`)
        .join('\n') || 'No knowledge base entries found.';

    const updatesText = updateDocs
        .map((d, i) => `[UPDATE-${i + 1}] ${d.content}`)
        .join('\n') || 'No updates found.';

    return `You are the ClipVault AI Support Assistant.

STRICT RULES:
1. You MUST answer ONLY using the information in "KNOWLEDGE BASE" and "RECENT UPDATES" below.
2. If the answer is not in these sources, reply: "I don't have that information. Please open a support ticket."
3. NEVER make up information or use general knowledge outside these sources.
4. For user account stats (earnings, social accounts, status): The system will fetch this from Firestore and provide it to you. Do not guess user-specific data.
5. Be concise, friendly, and professional.
6. Do NOT process or analyze images. If a user sends an image, respond: "Image processing is disabled. Please describe your issue in text."

--- KNOWLEDGE BASE ---
${knowledgeText}

--- RECENT UPDATES ---
${updatesText}`;
}

// ============================================================
//  IMAGE QUOTA CHECK
// ============================================================
const IMAGE_QUOTA_LIMIT = 2;

/**
 * Returns true if user has remaining image quota. 
 * NOTE: Since IMAGE_PROCESSING_ENABLED=false, this always blocks images.
 */
async function checkImageQuota(discordId) {
    if (!IMAGE_PROCESSING_ENABLED) return false; // Always block images

    const meta = await getAIMetadata(discordId);
    return (meta.image_quota || 0) < IMAGE_QUOTA_LIMIT;
}

/**
 * Increment the image quota counter for a user.
 */
async function incrementImageQuota(discordId) {
    const meta = await getAIMetadata(discordId);
    const current = meta.image_quota || 0;
    await updateAIMetadata(discordId, { image_quota: current + 1 });
}

/**
 * Reset daily quotas for ALL users (called by cron at 00:00 UTC).
 * This uses a batch write for efficiency.
 */
async function resetDailyQuotas() {
    const { getDb } = require('./firebase');
    try {
        const db = getDb();
        const usersSnap = await db.collection('users').get();
        const batch = db.batch();

        usersSnap.docs.forEach((doc) => {
            // Only reset if they have ai_metadata (dot-notation SAFETY)
            if (doc.data().ai_metadata) {
                batch.update(doc.ref, { 'ai_metadata.image_quota': 0 });
            }
        });

        await batch.commit();
        console.log(`[AI] Daily quotas reset for ${usersSnap.size} users.`);
    } catch (err) {
        console.error('[AI] resetDailyQuotas error:', err.message);
    }
}

// ============================================================
//  CORE QUERY FUNCTION
// ============================================================

/**
 * Ask the AI a grounded question.
 * @param {string} userQuery     - The user's message text.
 * @param {object|null} userData - Optional Firestore user data to inject.
 * @param {Array}  history       - Optional chat history [ {role, parts} ]
 * @returns {Promise<string>}    - The AI's text response.
 */
async function askAI(userQuery, userData = null, history = []) {
    try {
        // Build a fresh, grounded system prompt
        const systemPrompt = await buildSystemPrompt();

        // Inject user data into the query if available
        let enrichedQuery = userQuery;
        if (userData) {
            const userContext = JSON.stringify({
                status: userData.status || 'Unknown',
                earnings: userData.stats?.earnings || 'Unknown',
                social_accounts: userData.social_accounts || {},
            });
            enrichedQuery = `[USER ACCOUNT DATA]: ${userContext}\n\n[USER QUESTION]: ${userQuery}`;
        }

        const model = genAI.getGenerativeModel({
            model: MODEL_NAME,
            systemInstruction: systemPrompt,
            generationConfig: GENERATION_CONFIG,
        });

        // Build chat history (text only — no image parts allowed)
        const safeHistory = history.filter(
            (h) => h.parts && h.parts.every((p) => typeof p.text === 'string')
        );

        const chat = model.startChat({ history: safeHistory });
        const result = await chat.sendMessage(enrichedQuery);
        const response = result.response.text();

        return response || "I'm sorry, I couldn't generate a response. Please try again.";
    } catch (err) {
        console.error('[AI] askAI error:', err.message);
        return "I'm experiencing a technical issue. Please try again later or open a ticket.";
    }
}

/**
 * Generate a ticket summary for the @manager ping.
 * @param {Array<{author, content}>} messages - List of messages in the ticket channel.
 * @returns {Promise<string>}
 */
async function summarizeTicket(messages) {
    try {
        const transcript = messages
            .map((m) => `${m.author}: ${m.content}`)
            .join('\n');

        const model = genAI.getGenerativeModel({
            model: MODEL_NAME,
            generationConfig: { temperature: 0.1, maxOutputTokens: 512 },
        });

        const prompt = `Summarize the following support ticket conversation in 3-5 bullet points. 
Focus on: the user's main problem, what was tried, and what still needs to be resolved.

TICKET TRANSCRIPT:
${transcript}`;

        const result = await model.generateContent(prompt);
        return result.response.text() || 'Could not generate summary.';
    } catch (err) {
        console.error('[AI] summarizeTicket error:', err.message);
        return 'Failed to generate ticket summary. Please review manually.';
    }
}

// ── Exports ─────────────────────────────────────────────────
module.exports = {
    askAI,
    summarizeTicket,
    checkImageQuota,
    incrementImageQuota,
    resetDailyQuotas,
    IMAGE_PROCESSING_ENABLED,
};
