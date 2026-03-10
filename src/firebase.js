// ============================================================
//  src/firebase.js
//  Shared Firebase Admin SDK — Safety Wrapper
//  RULES:
//    - NEVER overwrite documents. Always use { merge: true }.
//    - NEVER overwrite social_accounts map. Use dot-notation.
//    - All AI data stored under `ai_metadata` namespace.
// ============================================================

'use strict';

const admin = require('firebase-admin');

let db;

// ── Init ────────────────────────────────────────────────────
async function initFirebase() {
    if (admin.apps.length > 0) return; // Already initialized

    const credentials = JSON.parse(process.env.FIREBASE_CREDENTIALS);

    admin.initializeApp({
        credential: admin.credential.cert(credentials),
    });

    db = admin.firestore();
    db.settings({ ignoreUndefinedProperties: true });
    console.log('[Firebase] Initialized successfully.');
}

function getDb() {
    if (!db) throw new Error('[Firebase] DB not initialized. Call initFirebase() first.');
    return db;
}

// ============================================================
//  USER OPERATIONS
// ============================================================

/**
 * Fetch a user document from `users/{discordId}`.
 * Returns null if user doesn't exist.
 */
async function getUserData(discordId) {
    try {
        const doc = await getDb().collection('users').doc(discordId).get();
        if (!doc.exists) return null;
        return doc.data();
    } catch (err) {
        console.error('[Firebase] getUserData error:', err.message);
        return null;
    }
}

/**
 * Update ONLY ai_metadata fields using dot-notation.
 * This is SAFE — it will NEVER touch social_accounts or other fields.
 * @param {string} discordId
 * @param {object} metaFields  e.g. { image_quota: 1, last_query: Date.now() }
 */
async function updateAIMetadata(discordId, metaFields) {
    try {
        const dotNotationUpdate = {};
        for (const [key, value] of Object.entries(metaFields)) {
            dotNotationUpdate[`ai_metadata.${key}`] = value; // Safe dot-notation
        }
        await getDb().collection('users').doc(discordId).set(
            dotNotationUpdate,
            { merge: true } // SAFETY: never overwrite existing data
        );
    } catch (err) {
        console.error('[Firebase] updateAIMetadata error:', err.message);
    }
}

/**
 * Get a user's ai_metadata, defaulting to safe values if not present.
 */
async function getAIMetadata(discordId) {
    const user = await getUserData(discordId);
    if (!user || !user.ai_metadata) {
        return { image_quota: 0, last_quota_reset: null, history: [] };
    }
    return user.ai_metadata;
}

// ============================================================
//  KNOWLEDGE BASE OPERATIONS
// ============================================================

/**
 * Fetch all documents from the `knowledge_base` collection.
 */
async function getKnowledgeBase() {
    try {
        const snapshot = await getDb().collection('knowledge_base').orderBy('timestamp', 'desc').limit(50).get();
        return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    } catch (err) {
        console.error('[Firebase] getKnowledgeBase error:', err.message);
        return [];
    }
}

/**
 * Add a new entry to the `knowledge_base` collection (SAFE: creates new doc, never overwrites).
 */
async function addToKnowledgeBase(content, source = 'admin-docs') {
    try {
        await getDb().collection('knowledge_base').add({
            content,
            source,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(`[Firebase] Added to knowledge_base from source: ${source}`);
    } catch (err) {
        console.error('[Firebase] addToKnowledgeBase error:', err.message);
    }
}

// ============================================================
//  UPDATES COLLECTION
// ============================================================

/**
 * Fetch all documents from the `updates` collection.
 */
async function getUpdates() {
    try {
        const snapshot = await getDb().collection('updates').orderBy('timestamp', 'desc').limit(30).get();
        return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    } catch (err) {
        console.error('[Firebase] getUpdates error:', err.message);
        return [];
    }
}

/**
 * Add a new entry to the `updates` collection (SAFE: creates new doc).
 */
async function addToUpdates(content, authorId = 'system') {
    try {
        await getDb().collection('updates').add({
            content,
            authorId,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log('[Firebase] Added to updates collection.');
    } catch (err) {
        console.error('[Firebase] addToUpdates error:', err.message);
    }
}

// ── Exports ─────────────────────────────────────────────────
module.exports = {
    initFirebase,
    getDb,
    getUserData,
    updateAIMetadata,
    getAIMetadata,
    getKnowledgeBase,
    addToKnowledgeBase,
    getUpdates,
    addToUpdates,
};
