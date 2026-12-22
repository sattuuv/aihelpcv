// ============================================================
//  src/ai.js
//  AI Core — ClipVault AI
//  - Provider chain: Groq (primary) -> OpenRouter (fallback)
//    -> Gemini (only if GEMINI_API_KEY is set, last resort).
//  - TEXT ONLY: Image processing disabled (Memory Guard).
//  - Grounded: Answers ONLY from knowledge_base + updates.
//  - Low temperature (0.2) for accuracy.
// ============================================================

'use strict';

const {
    getKnowledgeBase,
    getUpdates,
    getAIMetadata,
    updateAIMetadata,
} = require('./firebase');

// ── Provider Config ─────────────────────────────────────────
// Groq and OpenRouter both speak the OpenAI chat-completions
// format, so one fetch helper covers both (Node >= 18 fetch).
const OPENAI_COMPATIBLE_PROVIDERS = [
    {
        name: 'groq',
        apiKey: process.env.GROQ_API_KEY,
        url: 'https://api.groq.com/openai/v1/chat/completions',
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    },
    {
        name: 'openrouter',
        apiKey: process.env.OPENROUTER_API_KEY,
        url: 'https://openrouter.ai/api/v1/chat/completions',
        model: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free',
    },
].filter((p) => p.apiKey);

const GEMINI_MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-1.5-flash';
const GENERATION_CONFIG = {
    temperature: 0.2,
    maxOutputTokens: 1024, // Keep responses concise to save memory
};
const AI_TIMEOUT_MS = parseInt(process.env.AI_TIMEOUT_MS, 10) || 30_000;

// MEMORY GUARD: Image processing is DISABLED.
const IMAGE_PROCESSING_ENABLED = false;

// ============================================================
//  KNOWLEDGE BUILDER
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
//  PROVIDER CHAIN
// ============================================================
function historyToMessages(history) {
    return (history || [])
        .filter((h) => h.parts && h.parts.every((p) => typeof p.text === 'string'))
        .map((h) => ({
            role: h.role === 'model' ? 'assistant' : 'user',
            content: h.parts.map((p) => p.text).join(''),
        }));
}

async function callOpenAICompatible(provider, messages, temperature, maxTokens) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
    try {
        const res = await fetch(provider.url, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${provider.apiKey}`,
            },
            body: JSON.stringify({
                model: provider.model,
                messages,
                temperature,
                max_tokens: maxTokens,
            }),
        });
        if (!res.ok) throw new Error(`${provider.name} HTTP ${res.status}`);
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content;
        if (!text) throw new Error(`${provider.name} returned no content`);
        return text;
    } finally {
        clearTimeout(timer);
    }
}

async function callGemini(systemPrompt, userQuery, history, temperature, maxTokens) {
    // Lazy require/instantiate so Gemini is truly optional.
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
        model: GEMINI_MODEL_NAME,
        systemInstruction: systemPrompt || undefined,
        generationConfig: { temperature, maxOutputTokens: maxTokens },
    });
    const safeHistory = (history || []).filter(
        (h) => h.parts && h.parts.every((p) => typeof p.text === 'string')
    );
    const chat = model.startChat({ history: safeHistory });
    const result = await chat.sendMessage(userQuery);
    const text = result.response.text();
    if (!text) throw new Error('gemini returned no content');
    return text;
}

/**
 * Try Groq, then OpenRouter, then Gemini (if configured).
 * Throws only if every configured provider fails / none is set.
 */
async function chatCompletion({ systemPrompt, userQuery, history = [], temperature, maxTokens }) {
    const messages = [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        ...historyToMessages(history),
        { role: 'user', content: userQuery },
    ];

    let lastError = null;
    for (const provider of OPENAI_COMPATIBLE_PROVIDERS) {
        try {
            return await callOpenAICompatible(provider, messages, temperature, maxTokens);
        } catch (err) {
            console.error(`[AI] ${provider.name} failed, trying next provider:`, err.message);
            lastError = err;
        }
    }

    if (process.env.GEMINI_API_KEY) {
        try {
            return await callGemini(systemPrompt, userQuery, history, temperature, maxTokens);
        } catch (err) {
            console.error('[AI] gemini fallback failed:', err.message);
            lastError = err;
        }
    }

    throw lastError || new Error('No AI provider configured. Set GROQ_API_KEY or OPENROUTER_API_KEY (or GEMINI_API_KEY).');
}

// ============================================================
//  IMAGE QUOTA CHECK
// ============================================================
const IMAGE_QUOTA_LIMIT = 2;

async function checkImageQuota(discordId) {
    if (!IMAGE_PROCESSING_ENABLED) return false;
    const meta = await getAIMetadata(discordId);
    return (meta.image_quota || 0) < IMAGE_QUOTA_LIMIT;
}

async function incrementImageQuota(discordId) {
    const meta = await getAIMetadata(discordId);
    const current = meta.image_quota || 0;
    await updateAIMetadata(discordId, { image_quota: current + 1 });
}

async function resetDailyQuotas() {
    const { getDb } = require('./firebase');
    try {
        const db = getDb();
        const usersSnap = await db.collection('users').get();
        const batch = db.batch();
        usersSnap.docs.forEach((doc) => {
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
async function askAI(userQuery, userData = null, history = []) {
    try {
        const systemPrompt = await buildSystemPrompt();

        let enrichedQuery = userQuery;
        if (userData) {
            const userContext = JSON.stringify({
                status: userData.status || 'Unknown',
                earnings: userData.stats?.earnings || 'Unknown',
                social_accounts: userData.social_accounts || {},
            });
            enrichedQuery = `[USER ACCOUNT DATA]: ${userContext}\n\n[USER QUESTION]: ${userQuery}`;
        }

        const response = await chatCompletion({
            systemPrompt,
            userQuery: enrichedQuery,
            history,
            temperature: GENERATION_CONFIG.temperature,
            maxTokens: GENERATION_CONFIG.maxOutputTokens,
        });
        return response || "I'm sorry, I couldn't generate a response. Please try again.";
    } catch (err) {
        console.error('[AI] askAI error:', err.message);
        return "I'm experiencing a technical issue. Please try again later or open a ticket.";
    }
}

async function summarizeTicket(messages) {
    try {
        const transcript = messages
            .map((m) => `${m.author}: ${m.content}`)
            .join('\n');

        const prompt = `Summarize the following support ticket conversation in 3-5 bullet points.
Focus on: the user's main problem, what was tried, and what still needs to be resolved.

TICKET TRANSCRIPT:
${transcript}`;

        const summary = await chatCompletion({
            systemPrompt: null,
            userQuery: prompt,
            temperature: 0.1,
            maxTokens: 512,
        });
        return summary || 'Could not generate summary.';
    } catch (err) {
        console.error('[AI] summarizeTicket error:', err.message);
        return 'Failed to generate ticket summary. Please review manually.';
    }
}

module.exports = {
    askAI,
    summarizeTicket,
    checkImageQuota,
    incrementImageQuota,
    resetDailyQuotas,
    IMAGE_PROCESSING_ENABLED,
};
