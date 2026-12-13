const fs = require('fs');
const path = require('path');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('stocksMultiDB');

// Local fallback file path
const LOCAL_DB_PATH = path.join(__dirname, 'backups', 'stocks_local_db.json');

// In-memory data store with disk persistence
let memoryDB = {
  signals: {},
  rawMessages: {},
  deletedRawMessages: {},
  clarifications: {},
  insights: [],
  notifications: [],
  sheetSnapshots: {},
  alertCooldowns: {},
  stockIntel: {},
  researchWebsites: {},
  intelSeenEvents: {},
  whatsappScrapeStatus: {
    'SOIC 3yr Research': {
      groupName: 'SOIC 3yr Research',
      lastScrapedAt: null,
      status: 'idle',
      totalMessagesScanned: 0,
      signalsFound: 0,
      lastError: null
    },
    'Watchlist model': {
      groupName: 'Watchlist model',
      lastScrapedAt: null,
      status: 'idle',
      totalMessagesScanned: 0,
      signalsFound: 0,
      lastError: null
    }
  },
  meta: {
    lastUpdated: new Date().toISOString(),
    primaryDB: 'firebase'
  }
};

// Ensure backup directory exists and load local backup
try {
  const dir = path.dirname(LOCAL_DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(LOCAL_DB_PATH)) {
    const raw = fs.readFileSync(LOCAL_DB_PATH, 'utf8');
    memoryDB = { ...memoryDB, ...JSON.parse(raw) };
  }
} catch (e) {
  logger.warn('Could not initialize local stocks DB backup file', { error: e.message });
}

function persistLocalDB() {
  try {
    memoryDB.meta.lastUpdated = new Date().toISOString();
    fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(memoryDB, null, 2), 'utf8');
  } catch (e) {
    logger.error('Failed to persist local stocks DB', { error: e.message });
  }
}

// Get Firebase admin database reference if initialized
function getFirebaseDB() {
  try {
    const admin = require('firebase-admin');
    if (admin.apps && admin.apps.length > 0) {
      return admin.database();
    }
  } catch (e) {
    // Firebase not initialized yet
  }
  return null;
}

/**
 * Run a promise against an enforced timeout to prevent network hangs on Render/cloud
 */
function safeFirebaseRead(promise, timeoutMs = 2500) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Firebase read timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
}

function safeFirebaseWrite(promise, timeoutMs = 4000) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Firebase write timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
}

/**
 * Source of Truth Priority Rank:
 * 1: WhatsApp (Realtime Advisor Calls - 1st Priority / Source of Truth)
 * 2: Google Sheets (Watchlist & Stock list - 2nd Priority / Curated Baseline)
 * 3: Telegram (Channel Ingestion - Supplementary)
 * 4: Other / General
 */
function getSourcePriority(source = '') {
  const s = (source || '').toLowerCase();
  if (s.includes('whatsapp')) return 1;
  if (s.includes('google sheet') || s.includes('sheet') || s.includes('gs:')) return 2;
  if (s.includes('telegram')) return 3;
  return 4;
}

/**
 * Sort raw messages descending by real message timestamp (newest first),
 * falling back to domIndex & storedAt when timestamps tie.
 */
function sortRawMessagesDesc(list) {
  return (list || []).sort((a, b) => {
    const tA = new Date(a.timestamp || a.storedAt || 0).getTime() || 0;
    const tB = new Date(b.timestamp || b.storedAt || 0).getTime() || 0;
    if (tB !== tA) return tB - tA;
    const dA = Number(a.domIndex || 0);
    const dB = Number(b.domIndex || 0);
    if (dB !== dA) return dB - dA;
    const sA = new Date(a.storedAt || 0).getTime() || 0;
    const sB = new Date(b.storedAt || 0).getTime() || 0;
    return sB - sA;
  });
}

function buildRawMessageDedupKey(m) {
  const rawChat = String(m?.chatTitle || m?.source || '')
    .toLowerCase()
    .replace(/\(telegram fwd\)/gi, '')
    .replace(/^(whatsapp|telegram fwd|telegram):\s*/i, '')
    .trim();
  const sender = String(m?.sender || '').toLowerCase().trim();
  const normText = String(m?.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const ms = new Date(m?.timestamp || m?.storedAt || 0).getTime();
  const minuteBucket = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 60000) : 'nodate';
  return `${rawChat}|${sender}|${minuteBucket}|${normText}`;
}

function buildRawMessageLooseKey(m) {
  const rawChat = String(m?.chatTitle || m?.source || '')
    .toLowerCase()
    .replace(/\(telegram fwd\)/gi, '')
    .replace(/^(whatsapp|telegram fwd|telegram):\s*/i, '')
    .trim();
  const normText = String(m?.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normText || normText.length < 25) return null;
  return `${rawChat}|${normText}`;
}

function pickRicherRawMessage(existing, candidate) {
  const score = (item) => {
    let s = 0;
    if (String(item?.id || '').startsWith('WA_MSG_')) s += 4;
    if (item?.isTradeSignal) s += 3;
    if (Array.isArray(item?.matchedSymbols) && item.matchedSymbols.length > 0) s += 2;
    if (item?.header) s += 1;
    return s;
  };
  return score(candidate) > score(existing) ? candidate : existing;
}

/**
 * Save raw inbound message for permanent audit trail (deduplicated to avoid redundant writes)
 */
async function saveRawMessage(msgData) {
  if (!memoryDB.rawMessages) memoryDB.rawMessages = {};
  const nextTimestamp = msgData.timestamp || new Date().toISOString();
  const candidate = { ...msgData, timestamp: nextTimestamp };
  const dedupKey = buildRawMessageDedupKey(candidate);

  // Check by exact ID OR by canonical dedup key so locale variations never create duplicate records
  let id = msgData.id || `MSG_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  if (isDeletedRawMessage({ ...candidate, id })) {
    return null;
  }
  let existing = memoryDB.rawMessages[id] || null;

  if (!existing) {
    const matchedEntry = Object.values(memoryDB.rawMessages).find(item => item && buildRawMessageDedupKey(item) === dedupKey);
    if (matchedEntry) {
      id = matchedEntry.id;
      existing = matchedEntry;
    }
  }

  // Skip redundant disk/Firebase writes when deterministic message payload hasn't changed
  if (
    existing &&
    existing.text === msgData.text &&
    (existing.matchedSymbols || []).join(',') === (msgData.matchedSymbols || []).join(',') &&
    Boolean(existing.isTradeSignal) === Boolean(msgData.isTradeSignal)
  ) {
    return existing;
  }

  const record = {
    ...(existing || {}),
    ...msgData,
    id,
    timestamp: existing?.timestamp || nextTimestamp,
    storedAt: existing?.storedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  memoryDB.rawMessages[id] = record;

  // Prune memory cache to latest 500 unique raw messages
  const allRaw = Object.values(memoryDB.rawMessages);
  if (allRaw.length > 500) {
    const kept = sortRawMessagesDesc(allRaw).slice(0, 500);
    memoryDB.rawMessages = {};
    for (const item of kept) {
      memoryDB.rawMessages[item.id] = item;
    }
  }
  persistLocalDB();

  // Sync to Firebase
  const fb = getFirebaseDB();
  if (fb) {
    try {
      await safeFirebaseWrite(fb.ref(`stocks/raw_messages/${id}`).set(record));
    } catch (fbErr) {
      logger.warn('Firebase raw_messages write failed, saved to local fallback', { error: fbErr.message });
    }
  }

  return record;
}

function normalizeFuzzyWaText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, u => u.split('?')[0])
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isDeletedRawMessage(msgOrId) {
  const map = memoryDB.deletedRawMessages || {};
  if (typeof msgOrId === 'string') {
    return Boolean(map[msgOrId]);
  }
  if (!msgOrId) return false;
  if (msgOrId.id && map[msgOrId.id]) return true;
  if (msgOrId.text) {
    const sigKey = `SIGTXT_${normalizeFuzzyWaText(msgOrId.text).slice(0, 120)}`;
    const exactEntry = map[sigKey];
    if (exactEntry && exactEntry.chatTitle === (msgOrId.chatTitle || msgOrId.source || '') && exactEntry.timestamp === msgOrId.timestamp) {
      return true;
    }
    if (msgOrId.id && String(msgOrId.id).startsWith('SIG_ARCHIVE_') && map[msgOrId.id]) {
      return true;
    }
  }
  return false;
}

/**
 * Fetch raw inbound messages sorted strictly descending by timestamp (latest first).
 * Strictly deduplicates locale/header variants & re-scrapes using canonical normalized keys.
 */
async function getRawMessages(limit = 300, sourceFilter = null) {
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(
        fb.ref('stocks/raw_messages').orderByChild('timestamp').limitToLast(Math.max(limit * 2, 400)).once('value'),
        2500
      );
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        memoryDB.rawMessages = { ...(memoryDB.rawMessages || {}), ...val };
      }
    } catch (e) {
      logger.warn('Could not read raw_messages from Firebase, returning memory cache', { error: e.message });
    }
  }

  let list = Object.values(memoryDB.rawMessages || {}).filter(m => !isDeletedRawMessage(m));
  // Remove accidental shopping deals leak from Deals Global
  list = list.filter(m => !/deals global|dealshubglobal/i.test(m.source || m.chatTitle || ''));

  const dedupedByKey = new Map();
  for (const m of list) {
    if (!m || !m.text) continue;
    const key = buildRawMessageDedupKey(m);
    const prev = dedupedByKey.get(key);
    dedupedByKey.set(key, prev ? pickRicherRawMessage(prev, m) : m);
  }

  list = Array.from(dedupedByKey.values());

  if (sourceFilter) {
    const q = sourceFilter.toLowerCase();
    list = list.filter(m =>
      (m.source && m.source.toLowerCase().includes(q)) ||
      (m.sourceType && m.sourceType.toLowerCase().includes(q)) ||
      (q === 'whatsapp' && (m.sourceType === 'telegram_forward' || (m.source || '').toLowerCase().includes('telegram fwd') || (m.source || '').toLowerCase().includes('via telegram')))
    );
  }
  return sortRawMessagesDesc(list).slice(0, limit);
}

/**
 * Purge duplicate WhatsApp / rawMessages permanently from memoryDB, local JSON backup & Firebase RTDB.
 * Reads full Firebase stocks/raw_messages node so legacy MSG_* duplicates & Deals Global leaks are purged cleanly.
 */
async function purgeDuplicateRawMessages() {
  if (!memoryDB.rawMessages) memoryDB.rawMessages = {};
  if (!memoryDB.deletedRawMessages) memoryDB.deletedRawMessages = {};

  const fb = getFirebaseDB();
  let combinedMap = { ...(memoryDB.rawMessages || {}) };
  let totalFetched = Object.keys(combinedMap).length;

  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/raw_messages').once('value'), 10000);
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        combinedMap = { ...val, ...combinedMap };
        totalFetched = Object.keys(combinedMap).length;
      }
    } catch (e) {
      logger.warn('Could not fetch full raw_messages from Firebase during purge, using memory cache:', { error: e.message });
    }
  }

  const allEntries = Object.values(combinedMap);
  const keptByKey = new Map();
  const keptByLooseGroup = new Map();
  const duplicateIds = [];

  // Process WA_MSG_/TG_FWD_ & newest first
  const sorted = sortRawMessagesDesc([...allEntries]);
  for (const m of sorted) {
    if (!m || !m.text || isDeletedRawMessage(m)) {
      if (m?.id) duplicateIds.push(m.id);
      continue;
    }
    if (/deals global|dealshubglobal/i.test(m.source || m.chatTitle || '')) {
      if (m?.id) duplicateIds.push(m.id);
      continue;
    }

    const key = buildRawMessageDedupKey(m);
    const loose = buildRawMessageLooseKey(m);

    if (keptByKey.has(key)) {
      const prev = keptByKey.get(key);
      const winner = pickRicherRawMessage(prev, m);
      const loser = winner === prev ? m : prev;
      keptByKey.set(key, winner);
      if (loser?.id) duplicateIds.push(loser.id);
      continue;
    }

    // Legacy MSG_* duplicates repeating the exact same text inside the same chat group across 3-min intervals
    if (loose && keptByLooseGroup.has(loose)) {
      const prev = keptByLooseGroup.get(loose);
      const isEitherLegacy = String(prev?.id || '').startsWith('MSG_') || String(m?.id || '').startsWith('MSG_');
      if (isEitherLegacy) {
        const winner = pickRicherRawMessage(prev, m);
        const loser = winner === prev ? m : prev;
        if (winner !== prev) {
          keptByKey.set(buildRawMessageDedupKey(winner), winner);
          keptByLooseGroup.set(loose, winner);
        }
        if (loser?.id) duplicateIds.push(loser.id);
        continue;
      }
    }

    keptByKey.set(key, m);
    if (loose) keptByLooseGroup.set(loose, m);
  }

  const nextMap = {};
  for (const winner of sortRawMessagesDesc(Array.from(keptByKey.values())).slice(0, 500)) {
    nextMap[winner.id] = winner;
  }
  memoryDB.rawMessages = nextMap;
  persistLocalDB();

  if (fb && duplicateIds.length > 0) {
    try {
      const idsToDelete = Array.from(new Set(duplicateIds)).filter(dupId => dupId && !nextMap[dupId]);
      // Batch Firebase RTDB null removals in chunks of 400 to avoid oversized writes
      for (let i = 0; i < idsToDelete.length; i += 400) {
        const chunk = idsToDelete.slice(i, i + 400);
        const updates = {};
        chunk.forEach(dupId => {
          updates[`stocks/raw_messages/${dupId}`] = null;
        });
        await safeFirebaseWrite(fb.ref().update(updates), 8000);
      }
    } catch (fbErr) {
      logger.warn('Firebase duplicate raw_messages purge warning:', { error: fbErr.message });
    }
  }

  return {
    beforeCount: totalFetched,
    afterCount: Object.keys(nextMap).length,
    removedCount: Math.max(0, totalFetched - Object.keys(nextMap).length)
  };
}

/**
 * Delete a single WhatsApp / raw message permanently (supports both rawMessages and SIG_ARCHIVE_* items)
 */
async function deleteRawMessage(id, meta = {}) {
  if (!id || typeof id !== 'string') {
    throw new Error('Message ID is required');
  }
  const cleanId = id.trim();
  if (!memoryDB.rawMessages) memoryDB.rawMessages = {};
  if (!memoryDB.deletedRawMessages) memoryDB.deletedRawMessages = {};

  const existing = memoryDB.rawMessages[cleanId] || null;
  if (existing) {
    delete memoryDB.rawMessages[cleanId];
  }

  const tombstone = {
    id: cleanId,
    chatTitle: existing?.chatTitle || existing?.source || meta.chatTitle || '',
    timestamp: existing?.timestamp || meta.timestamp || '',
    deletedAt: new Date().toISOString()
  };
  memoryDB.deletedRawMessages[cleanId] = tombstone;

  if (meta.text || existing?.text) {
    const sigKey = `SIGTXT_${normalizeFuzzyWaText(meta.text || existing?.text).slice(0, 120)}`;
    memoryDB.deletedRawMessages[sigKey] = tombstone;
  }

  // Prune tombstone log cleanly to last 1000
  const tombKeys = Object.keys(memoryDB.deletedRawMessages);
  if (tombKeys.length > 1000) {
    tombKeys.slice(0, tombKeys.length - 1000).forEach(k => delete memoryDB.deletedRawMessages[k]);
  }
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      const updates = {
        [`stocks/raw_messages/${cleanId}`]: null,
        [`stocks/deleted_raw_messages/${cleanId}`]: tombstone
      };
      await safeFirebaseWrite(fb.ref().update(updates), 6000);
    } catch (fbErr) {
      logger.warn('Firebase deleteRawMessage warning:', { error: fbErr.message });
    }
  }

  return { id: cleanId, deleted: true };
}

/**
 * Delete multiple WhatsApp / raw messages in one batch
 */
async function deleteRawMessagesBulk(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { deletedCount: 0, deletedIds: [] };
  }
  if (!memoryDB.rawMessages) memoryDB.rawMessages = {};
  if (!memoryDB.deletedRawMessages) memoryDB.deletedRawMessages = {};

  const updates = {};
  const deletedIds = [];

  for (const item of items) {
    const cleanId = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
    if (!cleanId) continue;
    const existing = memoryDB.rawMessages[cleanId] || null;
    if (existing) delete memoryDB.rawMessages[cleanId];

    const tombstone = {
      id: cleanId,
      chatTitle: existing?.chatTitle || existing?.source || item?.chatTitle || '',
      timestamp: existing?.timestamp || item?.timestamp || '',
      deletedAt: new Date().toISOString()
    };
    memoryDB.deletedRawMessages[cleanId] = tombstone;
    updates[`stocks/raw_messages/${cleanId}`] = null;
    updates[`stocks/deleted_raw_messages/${cleanId}`] = tombstone;
    deletedIds.push(cleanId);
  }

  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb && Object.keys(updates).length > 0) {
    try {
      const keys = Object.keys(updates);
      for (let i = 0; i < keys.length; i += 400) {
        const chunkUpdates = {};
        keys.slice(i, i + 400).forEach(k => { chunkUpdates[k] = updates[k]; });
        await safeFirebaseWrite(fb.ref().update(chunkUpdates), 8000);
      }
    } catch (fbErr) {
      logger.warn('Firebase deleteRawMessagesBulk warning:', { error: fbErr.message });
    }
  }

  return { deletedCount: deletedIds.length, deletedIds };
}

/**
 * Scan WhatsApp messages (rawMessages + archived signals) to suggest duplicates & non-advisory noise for cleanup
 */
async function findWhatsAppDuplicatesAndNoise() {
  const rawList = await getRawMessages(500, 'whatsapp');
  const existingTexts = new Set(rawList.map(m => normalizeFuzzyWaText(m.text)));
  const allSigs = await getAllSignals().catch(() => []);
  const combined = [...rawList];

  for (const s of allSigs) {
    const src = (s.source || '').toLowerCase();
    if (!src.includes('whatsapp') || !s.rawText) continue;
    const archiveId = `SIG_ARCHIVE_${s.id}`;
    if (isDeletedRawMessage(archiveId)) continue;
    const norm = normalizeFuzzyWaText(s.rawText);
    if (!norm || existingTexts.has(norm)) continue;
    existingTexts.add(norm);
    combined.push({
      id: archiveId,
      chatTitle: s.whatsappGroup === 'Watchlist' || src.includes('watchlist') ? 'Watchlist model' : 'SOIC 3yr Research',
      source: s.source,
      sender: s.sender || 'Archive',
      text: s.rawText,
      timestamp: s.timestamp || s.updatedAt || new Date().toISOString(),
      isTradeSignal: true,
      fromSignalArchive: true
    });
  }

  const normalizedCombined = combined.map(m => ({
    ...m,
    chatTitle: String(m.chatTitle || m.source || 'WhatsApp').replace(/^WhatsApp:\s*/i, '').trim() || 'WhatsApp'
  }));

  // 1. Detect duplicate/cross-posted text groups
  const byFuzzy = new Map();
  for (const m of normalizedCombined) {
    const k = normalizeFuzzyWaText(m.text);
    if (!k) continue;
    if (!byFuzzy.has(k)) byFuzzy.set(k, []);
    byFuzzy.get(k).push(m);
  }

  const groupPriorityScore = (m) => {
    let score = 0;
    const chat = (m.chatTitle || '').toLowerCase();
    if (chat.includes('soic') || chat.includes('watchlist')) score += 10;
    if (String(m.id || '').startsWith('WA_MSG_')) score += 5;
    if (m.isTradeSignal) score += 3;
    if (!m.fromSignalArchive) score += 2;
    return score;
  };

  const duplicateGroups = [];
  const dupSuggestedIds = new Set();

  for (const [normKey, items] of byFuzzy.entries()) {
    if (items.length < 2) continue;
    const sorted = [...items].sort((a, b) => {
      const pDiff = groupPriorityScore(b) - groupPriorityScore(a);
      if (pDiff !== 0) return pDiff;
      return (new Date(b.timestamp || 0).getTime() || 0) - (new Date(a.timestamp || 0).getTime() || 0);
    });
    const keep = sorted[0];
    const remove = sorted.slice(1);
    remove.forEach(r => dupSuggestedIds.add(r.id));
    duplicateGroups.push({
      key: normKey.slice(0, 80),
      count: items.length,
      keep: {
        id: keep.id,
        chatTitle: keep.chatTitle,
        sender: keep.sender || keep.chatTitle,
        timestamp: keep.timestamp,
        preview: (keep.text || '').slice(0, 110)
      },
      duplicates: remove.map(r => ({
        id: r.id,
        chatTitle: r.chatTitle,
        sender: r.sender || r.chatTitle,
        timestamp: r.timestamp,
        preview: (r.text || '').slice(0, 110),
        reason: r.chatTitle !== keep.chatTitle
          ? `Cross-posted duplicate (already in ${keep.chatTitle})`
          : (String(r.id || '').startsWith('MSG_') ? 'Legacy repeated scraper record' : 'Repeated identical message')
      }))
    });
  }

  // 2. Detect personal chat / wrong non-advisory noise (not already in dupSuggestedIds)
  const noiseSuggestions = normalizedCombined
    .filter(m => !dupSuggestedIds.has(m.id))
    .filter(m => {
      const chat = (m.chatTitle || '').toLowerCase();
      const txt = (m.text || '').trim();
      const isPersonalChat = chat === 'avinash' || (!chat.includes('soic') && !chat.includes('watchlist') && !chat.includes('telegram'));
      const isShortNonSignal = !m.isTradeSignal && (txt.length < 35 || /^(ok|hi|hello|photo|video|sticker|yes|no|thanks|thx)\b/i.test(txt));
      return (isPersonalChat && !m.isTradeSignal) || isShortNonSignal;
    })
    .map(m => ({
      id: m.id,
      chatTitle: m.chatTitle,
      sender: m.sender || m.chatTitle,
      timestamp: m.timestamp,
      preview: (m.text || '').slice(0, 110),
      reason: (m.chatTitle || '').toLowerCase() === 'avinash'
        ? 'Personal chat message ("Avinash") — not a research group'
        : 'Short / non-advisory chatter'
    }));

  const totalDuplicateCopies = duplicateGroups.reduce((s, g) => s + g.duplicates.length, 0);
  return {
    totalScanned: normalizedCombined.length,
    duplicateGroups,
    totalDuplicateCopies,
    noiseSuggestions,
    totalSuggestedDeletions: totalDuplicateCopies + noiseSuggestions.length
  };
}

/**
 * Save captured Google Sheet tab screenshots & metadata
 */
async function saveSheetSnapshots(snapshotsMap = {}) {
  if (!memoryDB.sheetSnapshots) memoryDB.sheetSnapshots = {};
  const updatedAt = new Date().toISOString();
  const payload = {
    ...memoryDB.sheetSnapshots,
    ...snapshotsMap,
    updatedAt
  };
  memoryDB.sheetSnapshots = payload;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      await safeFirebaseWrite(fb.ref('stocks/sheet_snapshots').set(payload), 6000);
    } catch (fbErr) {
      logger.warn('Firebase sheet_snapshots write failed, saved to local fallback', { error: fbErr.message });
    }
  }
  return payload;
}

/**
 * Retrieve captured Google Sheet screenshots & metadata
 */
async function getSheetSnapshots() {
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/sheet_snapshots').once('value'), 2500);
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        memoryDB.sheetSnapshots = { ...(memoryDB.sheetSnapshots || {}), ...val };
      }
    } catch (e) {
      logger.warn('Could not read sheet_snapshots from Firebase, returning memory cache', { error: e.message });
    }
  }
  return memoryDB.sheetSnapshots || {};
}

const DEFAULT_WHATSAPP_GROUPS_STATUS = {
  'SOIC 3yr Research': {
    groupName: 'SOIC 3yr Research',
    lastScrapedAt: null,
    status: 'idle',
    totalMessagesScanned: 0,
    signalsFound: 0,
    lastError: null
  },
  'Watchlist model': {
    groupName: 'Watchlist model',
    lastScrapedAt: null,
    status: 'idle',
    totalMessagesScanned: 0,
    signalsFound: 0,
    lastError: null
  }
};

/**
 * Save per-group WhatsApp scrape status (e.g. 'SOIC 3yr Research', 'Watchlist model')
 */
async function saveWhatsAppScrapeStatus(statusMap = {}) {
  if (!memoryDB.whatsappScrapeStatus) {
    memoryDB.whatsappScrapeStatus = { ...DEFAULT_WHATSAPP_GROUPS_STATUS };
  }
  const updatedAt = new Date().toISOString();
  const payload = {
    ...DEFAULT_WHATSAPP_GROUPS_STATUS,
    ...memoryDB.whatsappScrapeStatus,
    ...statusMap,
    updatedAt
  };
  memoryDB.whatsappScrapeStatus = payload;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      await safeFirebaseWrite(fb.ref('stocks/whatsapp_groups_status').set(payload));
    } catch (fbErr) {
      logger.warn('Firebase whatsapp_groups_status write failed, saved to local fallback', { error: fbErr.message });
    }
  }
  return payload;
}

/**
 * Retrieve per-group WhatsApp scrape status
 */
async function getWhatsAppScrapeStatus() {
  if (!memoryDB.whatsappScrapeStatus) {
    memoryDB.whatsappScrapeStatus = { ...DEFAULT_WHATSAPP_GROUPS_STATUS };
  }
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/whatsapp_groups_status').once('value'), 2500);
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        memoryDB.whatsappScrapeStatus = { ...DEFAULT_WHATSAPP_GROUPS_STATUS, ...memoryDB.whatsappScrapeStatus, ...val };
      }
    } catch (e) {
      logger.warn('Could not read whatsapp_groups_status from Firebase, returning memory cache', { error: e.message });
    }
  }

  // Retrieve current database metrics so UI displays stored data even when live port scraper is idle
  const allSignals = Object.values(memoryDB.signals || {});
  const soicSignals = allSignals.filter(s => s.whatsappGroup === 'SOIC' || (s.source && s.source.toLowerCase().includes('soic')));
  const watchlistSignals = allSignals.filter(s => s.whatsappGroup === 'Watchlist' || (s.source && s.source.toLowerCase().includes('watchlist')));

  const rawMsgs = Object.values(memoryDB.rawMessages || {});
  const soicMsgs = rawMsgs.filter(m => m.source?.toLowerCase().includes('soic') || m.chatTitle?.toLowerCase().includes('soic'));
  const watchlistMsgs = rawMsgs.filter(m => m.source?.toLowerCase().includes('watchlist') || m.chatTitle?.toLowerCase().includes('watchlist'));

  const statusMap = {
    ...memoryDB.whatsappScrapeStatus,
    'SOIC 3yr Research': {
      groupName: 'SOIC 3yr Research',
      lastScrapedAt: memoryDB.whatsappScrapeStatus['SOIC 3yr Research']?.lastScrapedAt || new Date().toISOString(),
      status: soicSignals.length > 0 ? 'success' : (memoryDB.whatsappScrapeStatus['SOIC 3yr Research']?.status || 'idle'),
      totalMessagesScanned: Math.max(soicMsgs.length, soicSignals.length),
      signalsFound: soicSignals.length,
      lastError: soicSignals.length > 0 ? null : memoryDB.whatsappScrapeStatus['SOIC 3yr Research']?.lastError,
      latestMessage: soicSignals[0]?.rawText || memoryDB.whatsappScrapeStatus['SOIC 3yr Research']?.latestMessage || null
    },
    'Watchlist model': {
      groupName: 'Watchlist model',
      lastScrapedAt: memoryDB.whatsappScrapeStatus['Watchlist model']?.lastScrapedAt || new Date().toISOString(),
      status: watchlistSignals.length > 0 ? 'success' : (memoryDB.whatsappScrapeStatus['Watchlist model']?.status || 'idle'),
      totalMessagesScanned: Math.max(watchlistMsgs.length, watchlistSignals.length),
      signalsFound: watchlistSignals.length,
      lastError: watchlistSignals.length > 0 ? null : memoryDB.whatsappScrapeStatus['Watchlist model']?.lastError,
      latestMessage: watchlistSignals[0]?.rawText || memoryDB.whatsappScrapeStatus['Watchlist model']?.latestMessage || null
    }
  };

  return statusMap;
}

/**
 * Compute the WhatsApp trade lifecycle state for each symbol:
 * - hasExit: boolean (true if latest WhatsApp message is SELL, EXIT, COMPLETE_EXIT, PARTIAL_EXIT)
 * - isExpired: boolean (true if latest WhatsApp message is an exit AND no newer reinitiate/buy message has arrived)
 * - isReinitiated: boolean (true if a newer WhatsApp BUY / REINITIATE message came after the exit)
 * - latestExit: { action, price, timestamp, rawText }
 * - latestReinitiate: { action, price, timestamp, rawText }
 */
function getWhatsAppStockStates(signals) {
  const allSignals = signals || Object.values(memoryDB.signals || {});
  const waSignals = allSignals.filter(s => 
    s.source && s.source.toLowerCase().includes('whatsapp') && s.symbol
  );

  const bySymbol = new Map();
  waSignals.forEach(s => {
    const sym = s.symbol.toUpperCase();
    if (!bySymbol.has(sym)) bySymbol.set(sym, []);
    bySymbol.get(sym).push(s);
  });

  const states = new Map();

  for (const [sym, symSignals] of bySymbol.entries()) {
    // Sort chronologically ascending
    symSignals.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));

    let latestExit = null;
    let latestReinitiate = null;
    let latestBuy = null;

    for (const s of symSignals) {
      const act = (s.action || '').toUpperCase();
      const isExit = act.includes('SELL') || act.includes('EXIT') || s.isExitCall;
      const isReinit = act.includes('REINITIATE') || s.isReinitiateCall || /reinitiate|re-initiate|re-enter|fresh\s+buy/i.test(s.rawText || '');
      const isBuy = act === 'BUY' || isReinit;

      if (isExit) {
        latestExit = {
          action: s.action,
          price: s.entryPrice || s.target1 || null,
          timestamp: s.timestamp,
          rawText: s.rawText,
          id: s.id
        };
      } else if (isBuy) {
        latestBuy = {
          action: isReinit ? 'REINITIATE' : 'BUY',
          price: s.entryPrice || s.entryMax || null,
          timestamp: s.timestamp,
          rawText: s.rawText,
          id: s.id
        };
        if (latestExit && new Date(s.timestamp) > new Date(latestExit.timestamp)) {
          latestReinitiate = latestBuy;
        }
      }
    }

    if (latestExit) {
      const hasReinitAfterExit = latestBuy && new Date(latestBuy.timestamp) > new Date(latestExit.timestamp);
      states.set(sym, {
        symbol: sym,
        hasExit: true,
        isExpired: !hasReinitAfterExit, // Buy expired unless reinitiated in WhatsApp
        isReinitiated: Boolean(hasReinitAfterExit),
        latestExit,
        latestReinitiate: hasReinitAfterExit ? latestBuy : null,
        activeAction: hasReinitAfterExit ? latestBuy.action : latestExit.action,
        activePrice: hasReinitAfterExit ? latestBuy.price : latestExit.price
      });
    } else if (latestBuy) {
      states.set(sym, {
        symbol: sym,
        hasExit: false,
        isExpired: false,
        isReinitiated: false,
        latestExit: null,
        latestReinitiate: null,
        activeAction: 'BUY',
        activePrice: latestBuy.price
      });
    }
  }

  return states;
}

/**
 * Deterministic Signal ID generator: guarantees exactly 1 record per stock per source.
 * - WhatsApp: WA_SOIC_${symbol}
 * - Google Sheet Watchlist: GS_WATCHLIST_${symbol}
 * - Google Sheet Stock list: GS_STOCKLIST_${symbol}
 * - Telegram: TG_${symbol}
 */
function getDeterministicSignalId(sig) {
  const sym = (sig.symbol || '').toUpperCase().trim().replace(/[^A-Z0-9_-]/g, '');
  const src = (sig.source || '').toLowerCase();
  const waGrp = (sig.whatsappGroup || '').toLowerCase();
  const grp = (sig.whatsappGroup || sig.sourceGroup || '').toLowerCase();

  if (src.includes('google sheet') || src.startsWith('gs:') || src.startsWith('google sheet')) {
    if (src.includes('stock list') || grp === 'stock list') return `GS_STOCKLIST_${sym}`;
    return `GS_WATCHLIST_${sym}`;
  }
  if (src.includes('whatsapp') || waGrp || grp === 'soic' || grp === 'watchlist') {
    if (grp === 'watchlist' || src.includes('watchlist model') || src.includes('wa_watchlist')) {
      return `WA_WATCHLIST_${sym}`;
    }
    return `WA_SOIC_${sym}`;
  }
  if (src.includes('watchlist')) return `GS_WATCHLIST_${sym}`;
  if (src.includes('stock list')) return `GS_STOCKLIST_${sym}`;
  if (src.includes('telegram')) return `TG_${sym}`;
  return `STOCK_${sym}`;
}

/**
 * Save array of parsed signals (UPSERT - updates existing rather than recreating)
 */
async function saveSignals(signals) {
  if (!Array.isArray(signals) || signals.length === 0) return [];
  const saved = [];
  const fbWrites = [];

  const fb = getFirebaseDB();
  const waStockStates = getWhatsAppStockStates();

  for (const sig of signals) {
    if (!sig.symbol) continue;
    const sym = (sig.symbol || '').toUpperCase().trim();
    if (isBogusTicker(sym)) continue;
    const src = (sig.source || '').toLowerCase();
    const grp = (sig.whatsappGroup || sig.sourceGroup || '').toLowerCase();
    if (src.includes('deals global') || /loot|flipkart|amazon|combo\s+pack|\bmrp\s*:/i.test(sig.rawText || '')) continue;

    const id = getDeterministicSignalId(sig);
    const priority = sig.sourcePriority || getSourcePriority(sig.source);
    const isSourceOfTruth = priority === 1;

    // Check if incoming signal itself is from WhatsApp
    const isIncomingWA = isSourceOfTruth || (sig.source && sig.source.toLowerCase().includes('whatsapp'));
    const isIncomingExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes((sig.action || '').toUpperCase()) || sig.isExitCall;

    // If incoming message from WhatsApp is an EXIT, immediately expire ALL existing BUY signals for this symbol
    if (isIncomingWA && isIncomingExit) {
      Object.values(memoryDB.signals || {}).forEach(existing => {
        const exAct = (existing.action || '').toUpperCase();
        if (existing.symbol?.toUpperCase() === sym && (exAct === 'BUY' || exAct === 'ACCUMULATE' || exAct === 'REINITIATE')) {
          existing.isExpired = true;
          existing.status = 'EXPIRED';
          existing.statusReason = `Buy expired: WhatsApp exit call issued (${sig.action} @ ₹${sig.entryPrice || sig.target1 || 'market'}) unless reinitiated in WhatsApp`;
          if (fb) {
            fb.ref(`stocks/signals/${existing.id}/status`).set('EXPIRED').catch(() => {});
            fb.ref(`stocks/signals/${existing.id}/statusReason`).set(existing.statusReason).catch(() => {});
            fb.ref(`stocks/signals/${existing.id}/isExpired`).set(true).catch(() => {});
          }
        }
      });
    }

    let finalEntryPrice = sig.entryPrice;
    let finalEntryMax = sig.entryMax;
    let finalAction = sig.action || 'BUY';
    let finalTarget1 = sig.target1;
    let finalStopLoss = sig.stopLoss;

    // Aarti Pharmalabs user rule: strictly ₹770 recommended buy ceiling
    if (sym === 'AARTIPHARM') {
      finalEntryPrice = 770;
      finalEntryMax = 770;
    }

    // Determine WhatsApp Expiry state
    const currentWAState = waStockStates.get(sym);
    let isExpired = Boolean(sig.isExpired);
    let isReinitiated = Boolean(sig.isReinitiated);
    let status = sig.status;
    let statusReason = sig.statusReason;

    if (currentWAState) {
      if (currentWAState.isExpired && (finalAction === 'BUY' || finalAction === 'ACCUMULATE') && !isIncomingWA) {
        isExpired = true;
        status = 'EXPIRED';
        statusReason = `Buy expired: WhatsApp exit call issued (${currentWAState.latestExit.action} @ ₹${currentWAState.latestExit.price || 'market'}) unless reinitiated in WhatsApp`;
      } else if (currentWAState.isReinitiated) {
        isExpired = false;
        isReinitiated = true;
      }
    }

    // UPSERT: If record already exists under this deterministic ID, update it rather than recreating it
    const existing = memoryDB.signals[id];
    const newStatus = status || (existing ? existing.status : 'ACTIVE');
    const prevStatus = existing ? existing.status : null;
    const isStateChanged = Boolean(existing && prevStatus && newStatus && prevStatus !== newStatus);

    const resolvedGroup = sig.whatsappGroup || sig.sourceGroup || 
      (grp === 'watchlist' || src.includes('watchlist') ? 'Watchlist' : 
      (grp === 'soic' || src.includes('soic') ? 'SOIC' : 
      (src.includes('stock list') ? 'Stock list' : (existing ? (existing.whatsappGroup || existing.sourceGroup) : null))));

    const resolvedSourceLabel = sig.sourceLabel || 
      (resolvedGroup === 'Watchlist' ? 'WhatsApp (Watchlist)' : 
      (resolvedGroup === 'SOIC' ? 'WhatsApp (SOIC)' : 
      (isSourceOfTruth ? 'WhatsApp (Source of Truth)' : (priority === 2 ? 'Google Sheet (Secondary)' : 'Telegram'))));

    const isSafeZoneNow = (!isExpired && (
      (finalAction === 'BUY' && (newStatus === 'IN_BUY_RANGE' || (finalEntryMax && sig.currentCMP && sig.currentCMP <= finalEntryMax))) ||
      ((finalAction === 'SELL' || finalAction === 'EXIT' || finalAction === 'COMPLETE_EXIT' || finalAction === 'PARTIAL_EXIT') && (newStatus === 'TRIGGERED' || (finalEntryPrice && sig.currentCMP && sig.currentCMP >= finalEntryPrice)))
    ));

    const lastCrossedAt = sig.lastCrossedAt || (existing ? existing.lastCrossedAt : null) || (isSafeZoneNow ? (existing ? (existing.lastStatusChangedAt || existing.updatedAt) : new Date().toISOString()) : null);
    const crossType = sig.crossType || (existing ? existing.crossType : null) || (isSafeZoneNow ? (finalAction === 'BUY' ? 'BUY_SAFE_ZONE' : 'EXIT_SAFE_ZONE') : null);

    const isImmediateExitCall = isIncomingExit && String(sig.exitDirection || '').toUpperCase() === 'IMMEDIATE';
    const record = {
      ...(existing || {}),
      ...sig,
      id,
      symbol: sym,
      sourcePriority: priority,
      isSourceOfTruth,
      whatsappGroup: resolvedGroup,
      sourceGroup: resolvedGroup,
      sourceLabel: resolvedSourceLabel,
      callType: sig.callType || (existing ? existing.callType : (resolvedGroup === 'Watchlist' ? 'LONG_TERM' : 'SWING')),
      conviction: sig.conviction !== undefined ? sig.conviction : (existing ? existing.conviction : null),
      marketScope: sig.marketScope || (existing ? existing.marketScope : 'INDIA'),
      timeHorizon: sig.timeHorizon || (existing ? existing.timeHorizon : null),
      entryPrice: isImmediateExitCall ? null : (finalEntryPrice !== undefined && finalEntryPrice !== null ? finalEntryPrice : (existing ? existing.entryPrice : null)),
      entryMax: isImmediateExitCall ? null : (finalEntryMax !== undefined && finalEntryMax !== null ? finalEntryMax : (existing ? existing.entryMax : null)),
      action: finalAction || (existing ? existing.action : 'BUY'),
      target1: isImmediateExitCall ? null : (finalTarget1 !== undefined && finalTarget1 !== null ? finalTarget1 : (existing ? existing.target1 : null)),
      stopLoss: finalStopLoss !== undefined && finalStopLoss !== null ? finalStopLoss : (existing ? existing.stopLoss : null),
      rating: sig.rating !== null && sig.rating !== undefined ? sig.rating : (existing ? existing.rating : null),
      status: newStatus,
      statusReason: statusReason || (existing ? existing.statusReason : null),
      previousStatus: isStateChanged ? prevStatus : (existing ? existing.previousStatus : null),
      lastStatusChangedAt: isStateChanged ? new Date().toISOString() : (existing ? existing.lastStatusChangedAt : null),
      statusChanged: isStateChanged,
      lastNotifiedStatus: sig.lastNotifiedStatus || (existing ? existing.lastNotifiedStatus : null),
      lastNotifiedZone: sig.lastNotifiedZone || (existing ? existing.lastNotifiedZone : null),
      lastNotifiedAt: sig.lastNotifiedAt || (existing ? existing.lastNotifiedAt : null),
      lastNotifiedMsgHash: sig.lastNotifiedMsgHash || (existing ? existing.lastNotifiedMsgHash : null),
      lastCrossedAt,
      crossType,
      isSafeZone: isSafeZoneNow,
      isExpired,
      isReinitiated,
      currentCMP: sig.currentCMP || (existing ? existing.currentCMP : null),
      dayChangePercent: sig.dayChangePercent !== undefined && sig.dayChangePercent !== null ? sig.dayChangePercent : (existing ? existing.dayChangePercent : null),
      pnlPercent: sig.pnlPercent !== undefined && sig.pnlPercent !== null ? sig.pnlPercent : (existing ? existing.pnlPercent : null),
      target1Distance: sig.target1Distance !== undefined && sig.target1Distance !== null ? sig.target1Distance : (existing ? existing.target1Distance : null),
      stopLossDistance: sig.stopLossDistance !== undefined && sig.stopLossDistance !== null ? sig.stopLossDistance : (existing ? existing.stopLossDistance : null),
      riskRewardRatio: sig.riskRewardRatio !== undefined && sig.riskRewardRatio !== null ? sig.riskRewardRatio : (existing ? existing.riskRewardRatio : null),
      cmpUpdatedAt: sig.cmpUpdatedAt || (existing ? existing.cmpUpdatedAt : null),
      rawText: sig.rawText || (existing ? existing.rawText : ''),
      updatedAt: new Date().toISOString()
    };

    const prevId = sig.previousSignalId;
    if (record.previousSignalId) delete record.previousSignalId;

    // If ticker was migrated to a new canonical ID, remove stale unmapped signal key
    if (prevId && prevId !== id) {
      delete memoryDB.signals[prevId];
      if (memoryDB.clarifications[prevId]) {
        memoryDB.clarifications[prevId].status = 'RESOLVED';
        memoryDB.clarifications[prevId].resolvedSymbol = sym;
        memoryDB.clarifications[prevId].resolvedAt = new Date().toISOString();
        memoryDB.clarifications[prevId].notes = `Auto-resolved to canonical ticker ${sym}`;
      }
      if (fb) {
        fb.ref(`stocks/signals/${prevId}`).remove().catch(() => {});
        if (memoryDB.clarifications[prevId]) {
          fb.ref(`stocks/clarifications/${prevId}`).update({
            status: 'RESOLVED',
            resolvedSymbol: sym,
            resolvedAt: new Date().toISOString(),
            notes: `Auto-resolved to canonical ticker ${sym}`
          }).catch(() => {});
        }
      }
    }

    // In-memory single record
    memoryDB.signals[id] = record;
    saved.push(record);

    // If signal needs clarification, save to clarifications queue; otherwise clear any pending clarification
    if (record.requiresClarification) {
      memoryDB.clarifications[id] = {
        signalId: id,
        symbol: record.symbol,
        companyName: record.companyName,
        action: record.action,
        entryPrice: record.entryPrice,
        reason: record.clarificationReason,
        status: 'PENDING',
        createdAt: new Date().toISOString()
      };
    } else if (memoryDB.clarifications[id] && memoryDB.clarifications[id].status === 'PENDING') {
      memoryDB.clarifications[id].status = 'RESOLVED';
      memoryDB.clarifications[id].resolvedSymbol = sym;
      memoryDB.clarifications[id].resolvedAt = new Date().toISOString();
      memoryDB.clarifications[id].notes = record.tickerResolvedVia ? `Auto-resolved via ${record.tickerResolvedVia}` : 'Ticker confirmed';
    }

    // Sync to Firebase
    if (fb) {
      try {
        const cleanRecord = JSON.parse(JSON.stringify(record));
        fbWrites.push(fb.ref(`stocks/signals/${id}`).set(cleanRecord).catch(() => {}));
        if (record.requiresClarification) {
          const cleanClar = JSON.parse(JSON.stringify(memoryDB.clarifications[id]));
          fbWrites.push(fb.ref(`stocks/clarifications/${id}`).set(cleanClar).catch(() => {}));
        } else if (memoryDB.clarifications[id]) {
          fbWrites.push(fb.ref(`stocks/clarifications/${id}`).update({
            status: 'RESOLVED',
            resolvedSymbol: sym,
            resolvedAt: memoryDB.clarifications[id].resolvedAt || new Date().toISOString(),
            notes: memoryDB.clarifications[id].notes || 'Ticker confirmed'
          }).catch(() => {}));
        }
      } catch (fbErr) {
        logger.warn(`Firebase signal write failed for ${id}, kept in local DB`, { error: fbErr.message });
      }
    }
  }

  if (fbWrites.length > 0) {
    await safeFirebaseWrite(Promise.allSettled(fbWrites), 8000).catch(() => {});
  }
  persistLocalDB();
  return saved;
}

function isBogusTicker(sym) {
  if (!sym || typeof sym !== 'string') return true;
  const s = sym.trim().toUpperCase();
  if (s.length < 2 || s.length > 15 || s.includes(' ')) return true;
  if (/^\d{1,2}-[A-Z]{3}-\d{2,4}$/i.test(s) || /^\d+$/.test(s)) return true;
  if (s === 'NA' || s === 'N/A' || s.startsWith('#N/A')) return true;
  if (s.startsWith('WHEREWEEXPECT') || s.startsWith('MAXQTY') || s === 'FAST' || s === 'NOW' || s === 'MAXQUANTITY') return true;
  if (['STOCLTOSELL', 'STOCKSTOSELL', 'STOCKTOSELL', 'SHARESTOSELL', 'STOCKSTOBUY', 'INDIAN', 'WATCHLISTALERT'].includes(s)) return true;
  return false;
}

/**
 * Get all signals with optional filtering
 */
async function getAllSignals(filters = {}) {
  let signalsList = Object.values(memoryDB.signals || {});

  // Try fetching fresh state from Firebase if available (with 2500ms timeout)
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/signals').once('value'), 2500);
      const val = snap ? snap.val() : null;
      if (val) {
        // Detect legacy duplicate keys or timestamped keys in Firebase
        const rawList = Object.values(val);
        const hasLegacyDuplicates = Object.keys(val).some(k => /_\d{10,}/.test(k) || /^STOCK_\d+/.test(k));
        if (hasLegacyDuplicates) {
          logger.info(`Deduplicating ${rawList.length} Firebase signals to deterministic canonical IDs...`);
          const canonicalMap = {};
          // Sort chronologically ascending so newer updates take precedence
          rawList.sort((a, b) => new Date(a.timestamp || a.date || a.updatedAt || 0) - new Date(b.timestamp || b.date || b.updatedAt || 0));
          rawList.forEach(s => {
            const sym = (s.symbol || '').toUpperCase().trim();
            if (isBogusTicker(sym)) return;
            if ((s.source || '').includes('Deals Global') || /loot|flipkart|amazon|combo\s+pack|\bmrp\s*:/i.test(s.rawText || '')) return;
            const detId = getDeterministicSignalId(s);
            canonicalMap[detId] = {
              ...(canonicalMap[detId] || {}),
              ...s,
              id: detId,
              symbol: sym
            };
          });
          memoryDB.signals = canonicalMap;
          signalsList = Object.values(canonicalMap);
          persistLocalDB();
          // Overwrite Firebase with clean canonical map
          fb.ref('stocks/signals').set(canonicalMap).catch(err => {
            logger.warn('Failed to overwrite Firebase with deduplicated signals', { error: err.message });
          });
          logger.info(`Successfully purged duplicates from Firebase. Reduced from ${rawList.length} to ${signalsList.length} signals.`);
        } else {
          memoryDB.signals = val;
          signalsList = Object.values(val);
        }
      }
    } catch (fbErr) {
      logger.warn('Could not read from Firebase, returning local cache', { error: fbErr.message });
    }
  }

  // Filter out any bogus tickers and clean Firebase
  signalsList = signalsList.filter(s => {
    if (isBogusTicker(s.symbol)) {
      if (fb) fb.ref(`stocks/signals/${s.id}`).remove().catch(() => {});
      delete memoryDB.signals[s.id];
      return false;
    }
    return true;
  });

  // Register valid catalog stocks for dynamic subset symbol matching across WhatsApp & Telegram parsers
  try {
    const { registerKnownStocks } = require('../services/marketQuoteService');
    registerKnownStocks(signalsList);
  } catch (_) {}

  // Compute real-time WhatsApp state per symbol (Exit vs. Reinitiate)
  const waStockStates = getWhatsAppStockStates(signalsList);

  // Normalize signals: enforce Source of Truth priorities, WhatsApp exit expiry, and canonical recommended buy prices
  let firebaseUpdates = null;
  signalsList = signalsList.map(s => {
    const prio = s.sourcePriority || getSourcePriority(s.source);
    const isTruth = prio === 1;
    const sym = (s.symbol || '').toUpperCase().trim();
    let entryPrice = s.entryPrice;
    let entryMax = s.entryMax;
    let status = s.status;
    let statusReason = s.statusReason;
    let isExpired = Boolean(s.isExpired);
    let isReinitiated = Boolean(s.isReinitiated);
    let modified = false;

    // 1. Check WhatsApp Exit / Reinitiate state for this symbol
    const waState = waStockStates.get(sym);
    if (waState) {
      if (waState.isExpired) {
        // Once WhatsApp issues an exit, ALL BUY / REINITIATE calls for this stock are expired unless reinitiated in WhatsApp
        const sAct = (s.action || '').toUpperCase();
        if (sAct === 'BUY' || sAct === 'ACCUMULATE' || sAct === 'REINITIATE') {
          if (!isExpired || status !== 'EXPIRED') {
            isExpired = true;
            status = 'EXPIRED';
            statusReason = `Buy expired: WhatsApp exit call issued (${waState.latestExit.action} @ ₹${waState.latestExit.price || 'market'}) unless reinitiated in WhatsApp`;
            modified = true;
          }
        }
      } else if (waState.isReinitiated) {
        if (isExpired) {
          isExpired = false;
          isReinitiated = true;
          modified = true;
          if (s.currentCMP && entryMax) {
            status = s.currentCMP <= entryMax ? 'IN_BUY_RANGE' : 'ABOVE_ENTRY';
            statusReason = s.currentCMP <= entryMax 
              ? `In buy range after WhatsApp reinitiation (CMP ₹${s.currentCMP} <= ₹${entryMax})`
              : `Above buy ceiling after WhatsApp reinitiation (CMP ₹${s.currentCMP} > ₹${entryMax})`;
          }
        }
      }
    }

    // Restore true Google Sheet Watchlist prices from rawText if not AARTIPHARM
    if (s.source?.includes('Watchlist') && s.rawText && sym !== 'AARTIPHARM') {
      const m = s.rawText.match(/Buy Range:\s*([\d,]+(?:\.\d+)?)/i);
      if (m) {
        const truePrice = parseFloat(m[1].replace(/,/g, ''));
        if (!isNaN(truePrice) && truePrice > 0 && truePrice !== entryPrice) {
          entryPrice = truePrice;
          entryMax = truePrice;
          modified = true;
        }
      }
    }

    // 2. Aarti Pharmalabs global rule: strictly ₹770 per user instruction
    if (sym === 'AARTIPHARM' && !isExpired) {
      if (entryPrice !== 770 || entryMax !== 770) {
        entryPrice = 770;
        entryMax = 770;
        modified = true;
        if (s.currentCMP && s.currentCMP > 770) {
          status = 'ABOVE_ENTRY';
          statusReason = `Above recommended buy ceiling (CMP ₹${s.currentCMP} > ₹770)`;
        }
      }
    }

    let pnlPercent = s.pnlPercent;
    if (s.currentCMP && entryPrice && entryPrice > 0) {
      pnlPercent = parseFloat((((s.currentCMP - entryPrice) / entryPrice) * 100).toFixed(2));
    }

    if (modified && fb) {
      if (!firebaseUpdates) firebaseUpdates = {};
      firebaseUpdates[`stocks/signals/${s.id}/entryPrice`] = entryPrice;
      firebaseUpdates[`stocks/signals/${s.id}/entryMax`] = entryMax;
      if (pnlPercent !== undefined) firebaseUpdates[`stocks/signals/${s.id}/pnlPercent`] = pnlPercent;
      if (status) firebaseUpdates[`stocks/signals/${s.id}/status`] = status;
      if (statusReason) firebaseUpdates[`stocks/signals/${s.id}/statusReason`] = statusReason;
      firebaseUpdates[`stocks/signals/${s.id}/sourcePriority`] = prio;
      firebaseUpdates[`stocks/signals/${s.id}/isSourceOfTruth`] = isTruth;
      firebaseUpdates[`stocks/signals/${s.id}/isExpired`] = isExpired;
      firebaseUpdates[`stocks/signals/${s.id}/isReinitiated`] = isReinitiated;
    }

    const resolvedGroup = s.whatsappGroup || s.sourceGroup ||
      (s.id?.startsWith('WA_WATCHLIST_') ? 'Watchlist' :
      (s.id?.startsWith('WA_SOIC_') ? 'SOIC' :
      (s.source?.toLowerCase().includes('watchlist') ? 'Watchlist' :
      (s.source?.toLowerCase().includes('soic') ? 'SOIC' : null))));

    const resolvedSourceLabel = s.sourceLabel && !s.sourceLabel.includes('Source of Truth') ? s.sourceLabel :
      (resolvedGroup ? `WhatsApp (${resolvedGroup})` : (isTruth ? 'WhatsApp (Source of Truth)' : (s.source?.includes('Watchlist') ? 'Google Sheet: Watchlist' : s.source?.includes('Stock list') ? 'Google Sheet: Stock list' : s.source)));

    const isSafeZoneNow = (!isExpired && (
      (s.action === 'BUY' && (status === 'IN_BUY_RANGE' || (entryMax && s.currentCMP && s.currentCMP <= entryMax))) ||
      ((s.action === 'SELL' || s.action === 'EXIT' || s.action === 'COMPLETE_EXIT' || s.action === 'PARTIAL_EXIT') && (status === 'TRIGGERED' || (entryPrice && s.currentCMP && s.currentCMP >= entryPrice)))
    ));

    const lastCrossedAt = s.lastCrossedAt || (isSafeZoneNow ? (s.lastStatusChangedAt || s.cmpUpdatedAt || s.updatedAt || s.timestamp) : null);
    const crossType = s.crossType || (isSafeZoneNow ? (s.action === 'BUY' ? 'BUY_SAFE_ZONE' : 'EXIT_SAFE_ZONE') : null);

    return {
      ...s,
      symbol: sym,
      sourcePriority: prio,
      isSourceOfTruth: isTruth,
      whatsappGroup: resolvedGroup,
      sourceGroup: resolvedGroup,
      sourceLabel: resolvedSourceLabel,
      callType: s.callType || (resolvedGroup === 'Watchlist' ? 'LONG_TERM' : 'SWING'),
      conviction: s.conviction || null,
      marketScope: s.marketScope || 'INDIA',
      timeHorizon: s.timeHorizon || null,
      entryPrice: entryPrice ?? null,
      entryMax: entryMax ?? null,
      status: status || 'ACTIVE',
      statusReason: statusReason || null,
      pnlPercent,
      isExpired,
      isReinitiated,
      isSafeZone: isSafeZoneNow,
      lastCrossedAt,
      crossType
    };
  });

  // Group by symbol to provide multi-source view (WhatsApp, Google Sheet Watchlist, Google Sheet Stock list, etc.)
  const bySymbolMap = new Map();
  signalsList.forEach(s => {
    const sym = (s.symbol || '').toUpperCase().trim();
    if (!bySymbolMap.has(sym)) bySymbolMap.set(sym, []);
    bySymbolMap.get(sym).push(s);
  });

  const consolidatedList = [];
  bySymbolMap.forEach((group, sym) => {
    const hasMultipleSources = group.length > 1;

    const sourcesBreakdown = group.map(sib => {
      const isWA = sib.isSourceOfTruth || (sib.source && sib.source.toLowerCase().includes('whatsapp'));
      const grp = sib.whatsappGroup || sib.sourceGroup || 
        (sib.id?.startsWith('WA_WATCHLIST_') ? 'Watchlist' : 
        (sib.id?.startsWith('WA_SOIC_') ? 'SOIC' : 
        (sib.source?.toLowerCase().includes('watchlist') ? 'Watchlist' : 
        (sib.source?.toLowerCase().includes('soic') ? 'SOIC' : null))));
      const sLabel = sib.sourceLabel || (grp ? `WhatsApp (${grp})` : (isWA ? 'WhatsApp (Source of Truth)' : (sib.source?.includes('Watchlist') ? 'Google Sheet: Watchlist' : sib.source?.includes('Stock list') ? 'Google Sheet: Stock list' : sib.source)));
      return {
        id: sib.id,
        symbol: sym,
        companyName: sib.companyName || sym,
        source: sib.source,
        sourceLabel: sLabel,
        sourceType: isWA ? 'whatsapp' : (sib.source?.toLowerCase().includes('sheet') ? 'google_sheet' : 'telegram'),
        whatsappGroup: grp,
        sourceGroup: grp,
        callType: sib.callType || (grp === 'Watchlist' ? 'LONG_TERM' : 'SWING'),
        conviction: sib.conviction || null,
        marketScope: sib.marketScope || 'INDIA',
        timeHorizon: sib.timeHorizon || null,
        action: sib.action,
        price: sib.entryPrice || sib.entryMax || sib.target1,
        rating: sib.rating,
        status: sib.status,
        statusReason: sib.statusReason,
        isExpired: Boolean(sib.isExpired),
        isSourceOfTruth: Boolean(isWA),
        timestamp: sib.timestamp || sib.updatedAt,
        sender: sib.sender,
        rawHeader: sib.rawHeader || null,
        rawText: sib.rawText,
        sheetUrl: sib.sheetUrl || null,
        sheetTab: sib.sheetTab || null,
        sheetRow: sib.sheetRow || null
      };
    });

    // Sort: WhatsApp (1st Priority Source of Truth) is always index 0
    sourcesBreakdown.sort((a, b) => (b.isSourceOfTruth ? 1 : 0) - (a.isSourceOfTruth ? 1 : 0));

    const waCall = sourcesBreakdown.find(x => x.isSourceOfTruth);
    let finalVerdict = null;
    if (hasMultipleSources) {
      if (waCall) {
        if (waCall.isExpired || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(waCall.action)) {
          finalVerdict = `WhatsApp is the Final Source of Truth: Exit call active (${waCall.action} @ ₹${waCall.price || 'market'}). Google Sheet buy call is EXPIRED.`;
        } else {
          finalVerdict = `WhatsApp is the Final Source of Truth: Active Buy call (${waCall.action} upto ₹${waCall.price}).`;
        }
      } else {
        finalVerdict = `Consensus across ${group.length} advisory sources.`;
      }
    }

    // Select primary representation: WhatsApp is 1st Priority Source of Truth, else Watchlist, else highest rated
    const primarySignal = group.find(s => s.isSourceOfTruth || s.source?.toLowerCase().includes('whatsapp'))
      || group.find(s => s.source?.toLowerCase().includes('watchlist'))
      || group[0];

    const resolvedPrimaryGroup = primarySignal.whatsappGroup || primarySignal.sourceGroup ||
      (primarySignal.id?.startsWith('WA_WATCHLIST_') ? 'Watchlist' : 
      (primarySignal.id?.startsWith('WA_SOIC_') ? 'SOIC' : 
      (primarySignal.source?.toLowerCase().includes('watchlist') ? 'Watchlist' : 
      (primarySignal.source?.toLowerCase().includes('soic') ? 'SOIC' : null))));

    consolidatedList.push({
      ...primarySignal,
      whatsappGroup: resolvedPrimaryGroup,
      sourceGroup: resolvedPrimaryGroup,
      sourceLabel: primarySignal.sourceLabel || (resolvedPrimaryGroup ? `WhatsApp (${resolvedPrimaryGroup})` : primarySignal.source),
      callType: primarySignal.callType || (resolvedPrimaryGroup === 'Watchlist' ? 'LONG_TERM' : 'SWING'),
      conviction: primarySignal.conviction || null,
      marketScope: primarySignal.marketScope || 'INDIA',
      timeHorizon: primarySignal.timeHorizon || null,
      hasMultipleSources,
      sourcesBreakdown,
      sourceOfTruth: waCall ? 'WhatsApp' : null,
      finalVerdict
    });
  });

  signalsList = filters.raw ? signalsList : consolidatedList;

  // Async sync back corrections to Firebase if needed (non-blocking)
  if (firebaseUpdates && fb) {
    fb.ref().update(firebaseUpdates).catch(err => {
      logger.debug('Firebase batch corrections sync failed', { error: err.message });
    });
  }

  // Apply filters
  if (filters.action) {
    signalsList = signalsList.filter(s => s.action?.toUpperCase() === filters.action.toUpperCase());
  }
  if (filters.source) {
    const srcLower = filters.source.toLowerCase();
    if (srcLower === 'multi_source' || srcLower === 'multi') {
      signalsList = signalsList.filter(s => s.hasMultipleSources);
    } else {
      signalsList = signalsList.filter(s => 
        s.source?.toLowerCase().includes(srcLower) || 
        s.sourcesBreakdown?.some(sb => sb.sourceLabel?.toLowerCase().includes(srcLower) || sb.sourceType?.toLowerCase().includes(srcLower))
      );
    }
  }
  if (filters.status) {
    signalsList = signalsList.filter(s => s.status?.toUpperCase() === filters.status.toUpperCase());
  }
  if (filters.requiresClarification !== undefined) {
    signalsList = signalsList.filter(s => Boolean(s.requiresClarification) === Boolean(filters.requiresClarification));
  }

  // Sort by Source Priority first (WhatsApp: 1st Priority/Source of Truth, Google Sheets: 2nd Priority, Telegram: 3),
  // then descending by timestamp / updatedAt
  signalsList.sort((a, b) => {
    const prioA = a.sourcePriority || getSourcePriority(a.source);
    const prioB = b.sourcePriority || getSourcePriority(b.source);
    if (prioA !== prioB) {
      return prioA - prioB;
    }
    return new Date(b.timestamp || b.updatedAt || 0) - new Date(a.timestamp || a.updatedAt || 0);
  });
  return signalsList;
}

/**
 * Update signal status or fields (e.g. CMP, status, target hit)
 */
async function updateSignal(id, updates) {
  if (!memoryDB.signals[id]) {
    // Check if in Firebase (with timeout)
    const fb = getFirebaseDB();
    if (fb) {
      try {
        const snap = await safeFirebaseRead(fb.ref(`stocks/signals/${id}`).once('value'), 1500);
        if (snap && snap.val()) memoryDB.signals[id] = snap.val();
      } catch (e) {}
    }
  }

  if (!memoryDB.signals[id]) return null;

  const updatedRecord = {
    ...memoryDB.signals[id],
    ...updates,
    updatedAt: new Date().toISOString()
  };

  memoryDB.signals[id] = updatedRecord;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      fb.ref(`stocks/signals/${id}`).update(updates).catch(() => {});
    } catch (fbErr) {
      logger.warn(`Firebase update failed for signal ${id}`, { error: fbErr.message });
    }
  }

  return updatedRecord;
}

/**
 * Get pending clarification requests (purging bogus/stale entries & auto-resolving via trusted web sources)
 */
async function getPendingClarifications() {
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/clarifications').once('value'), 2000);
      const val = snap ? snap.val() : null;
      if (val) memoryDB.clarifications = val;
    } catch (e) {}
  }

  const hasLoadedSignals = Object.keys(memoryDB.signals || {}).length > 0;
  const remainingPending = [];
  let dirty = false;

  for (const [key, c] of Object.entries(memoryDB.clarifications || {})) {
    if (!c || c.status !== 'PENDING') continue;

    const signalId = c.signalId || key;
    const isOrphan = hasLoadedSignals && !memoryDB.signals[signalId];
    if (isBogusTicker(c.symbol) || isOrphan) {
      delete memoryDB.clarifications[key];
      dirty = true;
      if (fb) fb.ref(`stocks/clarifications/${key}`).remove().catch(() => {});
      continue;
    }

    // Attempt trusted web auto-resolution for real pending signals
    try {
      const { resolveTickerFromWeb } = require('../services/marketQuoteService');
      const webMatch = await resolveTickerFromWeb(c.companyName || c.symbol);
      if (webMatch && webMatch.symbol) {
        await resolveClarification(signalId, webMatch.symbol, `Auto-resolved via ${webMatch.source}`);
        continue;
      }
    } catch (_) {}

    remainingPending.push(c);
  }

  if (dirty) persistLocalDB();
  return remainingPending;
}

/**
 * Resolve clarification, migrate canonical signal ID if needed, and update live CMP
 */
async function resolveClarification(id, resolvedSymbol, resolvedNotes = '') {
  const upperSym = (resolvedSymbol || '').toUpperCase().trim();
  const nowIso = new Date().toISOString();

  if (memoryDB.clarifications[id]) {
    memoryDB.clarifications[id].status = 'RESOLVED';
    memoryDB.clarifications[id].resolvedSymbol = upperSym;
    memoryDB.clarifications[id].resolvedAt = nowIso;
    memoryDB.clarifications[id].notes = resolvedNotes;
  }

  let updatedSig = null;
  let finalSignalId = id;

  if (memoryDB.signals[id]) {
    let sig = {
      ...memoryDB.signals[id],
      symbol: upperSym,
      requiresClarification: false,
      clarificationReason: null,
      updatedAt: nowIso
    };

    try {
      const { getLiveQuote, evaluateSignalWithCMP, COMPANY_TICKER_MAP } = require('../services/marketQuoteService');
      if (sig.companyName) {
        const key = sig.companyName.trim().toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ');
        if (key && key.length >= 2) COMPANY_TICKER_MAP[key] = upperSym;
      }
      const quote = await getLiveQuote(upperSym);
      if (quote) {
        sig = evaluateSignalWithCMP(sig, quote) || sig;
      }
    } catch (_) {}

    finalSignalId = getDeterministicSignalId(sig);
    sig.id = finalSignalId;
    if (finalSignalId !== id) {
      delete memoryDB.signals[id];
    }
    memoryDB.signals[finalSignalId] = sig;
    updatedSig = sig;
  }

  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      await fb.ref(`stocks/clarifications/${id}`).update({
        status: 'RESOLVED',
        resolvedSymbol: upperSym,
        resolvedAt: nowIso,
        notes: resolvedNotes
      });
      if (updatedSig) {
        if (finalSignalId !== id) {
          await fb.ref(`stocks/signals/${id}`).remove().catch(() => {});
        }
        await fb.ref(`stocks/signals/${finalSignalId}`).set(JSON.parse(JSON.stringify(updatedSig)));
      }
    } catch (e) {}
  }

  return updatedSig;
}

/**
 * Save and get Best Insights
 */
async function saveBestInsights(insights) {
  memoryDB.insights = insights;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      // Deep sanitize to prevent Firebase "value argument contains undefined" rejection
      const sanitized = JSON.parse(JSON.stringify(insights || []));
      await safeFirebaseWrite(fb.ref('stocks/insights').set(sanitized));
    } catch (e) {
      logger.warn('Failed to sync best insights to Firebase RTDB', { error: e.message });
    }
  }
  return insights;
}

async function getBestInsights() {
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/insights').once('value'), 2000);
      const val = snap ? snap.val() : null;
      if (val) memoryDB.insights = val;
    } catch (e) {
      logger.warn('Could not read insights from Firebase, returning memory cache', { error: e.message });
    }
  }
  return memoryDB.insights || [];
}

/**
 * Save and get Triggered Notifications (strictly sorted descending by timestamp - latest first)
 */
function sortNotificationsDesc(list) {
  return (list || []).sort((a, b) => {
    const tA = new Date(a.timestamp || a.triggeredAt || 0).getTime() || 0;
    const tB = new Date(b.timestamp || b.triggeredAt || 0).getTime() || 0;
    return tB - tA;
  });
}

async function saveNotification(notif) {
  if (!memoryDB.notifications) {
    memoryDB.notifications = [];
  }
  const normalized = {
    ...notif,
    timestamp: notif.timestamp || new Date().toISOString()
  };

  // Prevent exact duplicate in memory
  const existingIdx = memoryDB.notifications.findIndex(n => n.id === normalized.id);
  if (existingIdx >= 0) {
    memoryDB.notifications[existingIdx] = normalized;
  } else {
    memoryDB.notifications.unshift(normalized);
  }

  sortNotificationsDesc(memoryDB.notifications);
  if (memoryDB.notifications.length > 100) {
    memoryDB.notifications = memoryDB.notifications.slice(0, 100);
  }
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      fb.ref(`stocks/notifications/${normalized.id}`).set(normalized).catch(() => {});
    } catch (e) {}
  }
  return normalized;
}

async function getNotifications(limit = 50) {
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/notifications').limitToLast(limit).once('value'), 2000);
      const val = snap ? snap.val() : null;
      if (val) {
        memoryDB.notifications = sortNotificationsDesc(Object.values(val));
      }
    } catch (e) {
      logger.warn('Could not read notifications from Firebase, returning memory cache', { error: e.message });
    }
  }
  return sortNotificationsDesc([...(memoryDB.notifications || [])]).slice(0, limit);
}

/**
 * Persistent Alert Cooldowns (survives process restarts, Render & Local PC sync via Firebase)
 * Default 12 hours cooldown per symbol_condition to eliminate notification noise
 */
let lastCooldownSyncMs = 0;

function sanitizeCooldownKey(key = '') {
  return String(key || '').replace(/[.$#\[\]\/]/g, '_');
}

async function syncAlertCooldownsFromFirebase(force = false) {
  const now = Date.now();
  if (!force && now - lastCooldownSyncMs < 45000) {
    return memoryDB.alertCooldowns || {};
  }
  const fb = getFirebaseDB();
  if (!fb) return memoryDB.alertCooldowns || {};

  lastCooldownSyncMs = now;
  try {
    const snap = await safeFirebaseRead(fb.ref('stocks/alert_cooldowns').once('value'), 2000);
    const val = snap ? snap.val() : null;
    if (val && typeof val === 'object') {
      if (!memoryDB.alertCooldowns) memoryDB.alertCooldowns = {};
      for (const [k, ts] of Object.entries(val)) {
        const numTs = Number(ts) || 0;
        if (numTs > (memoryDB.alertCooldowns[k] || 0)) {
          memoryDB.alertCooldowns[k] = numTs;
        }
      }
    }
  } catch (e) {
    logger.debug('Could not sync alertCooldowns from Firebase:', { error: e.message });
  }
  return memoryDB.alertCooldowns || {};
}

function isAlertOnCooldown(cooldownKey, cooldownMs = 12 * 60 * 60 * 1000) {
  if (!memoryDB.alertCooldowns) {
    memoryDB.alertCooldowns = {};
  }
  const safeKey = sanitizeCooldownKey(cooldownKey);
  const lastSent = Math.max(
    Number(memoryDB.alertCooldowns[cooldownKey] || 0),
    Number(memoryDB.alertCooldowns[safeKey] || 0)
  );
  return (Date.now() - lastSent) < cooldownMs;
}

function recordAlertSent(cooldownKey) {
  if (!memoryDB.alertCooldowns) {
    memoryDB.alertCooldowns = {};
  }
  const safeKey = sanitizeCooldownKey(cooldownKey);
  const ts = Date.now();
  memoryDB.alertCooldowns[cooldownKey] = ts;
  memoryDB.alertCooldowns[safeKey] = ts;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      fb.ref(`stocks/alert_cooldowns/${safeKey}`).set(ts).catch(() => {});
    } catch (_) {}
  }
}

const DEFAULT_RESEARCH_WEBSITES = [
  {
    id: 'site_screener',
    name: 'Screener.in',
    urlTemplate: 'https://www.screener.in/company/{SYMBOL}/consolidated/',
    fallbackUrlTemplate: 'https://www.screener.in/company/{SYMBOL}/',
    category: 'Fundamentals & Ratios',
    description: 'M.Cap, P/E, ROE, ROCE, Quarterly Sales/Profit progression, Shareholding & Pros/Cons',
    scraperType: 'screener',
    builtIn: true,
    enabled: true
  },
  {
    id: 'site_tijori',
    name: 'Tijori Finance',
    urlTemplate: 'https://www.tijorifinance.com/company/{SLUG}/',
    category: 'Operational & Revenue Mix (Zerodha)',
    description: 'Segment revenue mix, operational metrics, market share & triggers',
    scraperType: 'generic',
    builtIn: true,
    enabled: true
  },
  {
    id: 'site_trendlyne',
    name: 'Trendlyne',
    urlTemplate: 'https://trendlyne.com/equity/{SYMBOL}/stock-analysis/',
    category: 'DVM Scores & Analyst Forecasts',
    description: 'Durability, Valuation, Momentum scores, shareholding shifts & events',
    scraperType: 'generic',
    builtIn: true,
    enabled: true
  },
  {
    id: 'site_tickertape',
    name: 'Tickertape',
    urlTemplate: 'https://www.tickertape.in/stocks/{SLUG}',
    category: 'Valuation & Forecasts',
    description: 'Analyst forecasts, peer comparison, checklists & corporate actions',
    scraperType: 'generic',
    builtIn: true,
    enabled: true
  },
  {
    id: 'site_corp_news',
    name: 'Corporate Filings & News (M&A / Transitions)',
    urlTemplate: 'https://news.google.com/rss/search?q={QUERY}+acquisition+OR+merger+OR+CEO+OR+CFO+OR+order+OR+results+stock&hl=en-IN&gl=IN&ceid=IN:en',
    category: 'Transitions & Acquisitions',
    description: 'Real-time acquisitions, buyouts, CEO/CFO transitions, order wins & corporate actions',
    scraperType: 'news_rss',
    builtIn: true,
    enabled: true
  },
  {
    id: 'site_nse',
    name: 'NSE India / MarketsMojo',
    urlTemplate: 'https://www.nseindia.com/get-quotes/equity?symbol={SYMBOL}',
    category: 'Exchange Filings & Internal View',
    description: 'Official NSE corporate announcements, board meetings & price bands',
    scraperType: 'generic',
    builtIn: true,
    enabled: true
  }
];

function stripUndefinedDeep(obj) {
  if (Array.isArray(obj)) {
    return obj.map(stripUndefinedDeep).filter(v => v !== undefined);
  }
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out;
  }
  return obj;
}

function ensureDefaultResearchWebsites() {
  if (!memoryDB.researchWebsites || typeof memoryDB.researchWebsites !== 'object') {
    memoryDB.researchWebsites = {};
  }
  let seeded = false;
  for (const defSite of DEFAULT_RESEARCH_WEBSITES) {
    if (!memoryDB.researchWebsites[defSite.id]) {
      memoryDB.researchWebsites[defSite.id] = {
        ...defSite,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastScrapedAt: null
      };
      seeded = true;
    }
  }
  if (seeded) persistLocalDB();
  return memoryDB.researchWebsites;
}

async function getResearchWebsites() {
  ensureDefaultResearchWebsites();
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/research_websites').once('value'), 2000);
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        memoryDB.researchWebsites = { ...memoryDB.researchWebsites, ...val };
        persistLocalDB();
      } else {
        fb.ref('stocks/research_websites').set(stripUndefinedDeep(memoryDB.researchWebsites)).catch(() => {});
      }
    } catch (e) {
      logger.debug('Could not read research_websites from Firebase, returning cache:', { error: e.message });
    }
  }
  return Object.values(memoryDB.researchWebsites).sort((a, b) => {
    if (Boolean(a.builtIn) !== Boolean(b.builtIn)) return a.builtIn ? -1 : 1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

async function saveResearchWebsite(siteInput = {}) {
  ensureDefaultResearchWebsites();
  const name = String(siteInput.name || '').trim();
  const urlTemplate = String(siteInput.urlTemplate || siteInput.url || '').trim();
  if (!name || !urlTemplate) {
    throw new Error('Website name and URL template are required');
  }
  if (!/^https?:\/\//i.test(urlTemplate)) {
    throw new Error('Website URL template must start with http:// or https://');
  }

  const rawId = siteInput.id || `site_custom_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32)}_${Date.now().toString(36)}`;
  const id = sanitizeCooldownKey(rawId);
  const existing = memoryDB.researchWebsites[id] || {};
  const record = stripUndefinedDeep({
    ...existing,
    id,
    name,
    urlTemplate,
    fallbackUrlTemplate: siteInput.fallbackUrlTemplate || existing.fallbackUrlTemplate || null,
    category: String(siteInput.category || existing.category || 'Custom Research').trim(),
    description: String(siteInput.description || existing.description || 'User-configured stock research website').trim(),
    scraperType: siteInput.scraperType || existing.scraperType || (/rss|news\.google/i.test(urlTemplate) ? 'news_rss' : 'generic'),
    builtIn: Boolean(existing.builtIn),
    enabled: siteInput.enabled !== undefined ? Boolean(siteInput.enabled) : (existing.enabled !== undefined ? Boolean(existing.enabled) : true),
    lastScrapedAt: siteInput.lastScrapedAt || existing.lastScrapedAt || null,
    createdAt: existing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  memoryDB.researchWebsites[id] = record;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    await safeFirebaseWrite(fb.ref(`stocks/research_websites/${id}`).set(record), 3500).catch(err => {
      logger.warn('Failed syncing research website to Firebase:', { error: err.message });
    });
  }
  return record;
}

async function deleteResearchWebsite(id) {
  ensureDefaultResearchWebsites();
  const safeId = sanitizeCooldownKey(id);
  const existing = memoryDB.researchWebsites[safeId];
  if (!existing) return { deleted: false, reason: 'NOT_FOUND' };
  if (existing.builtIn) {
    throw new Error('Built-in research websites cannot be deleted; disable them instead.');
  }

  delete memoryDB.researchWebsites[safeId];
  persistLocalDB();
  const fb = getFirebaseDB();
  if (fb) {
    await safeFirebaseWrite(fb.ref(`stocks/research_websites/${safeId}`).remove(), 3500).catch(() => {});
  }
  return { deleted: true, id: safeId };
}

async function getAllStockIntel() {
  if (!memoryDB.stockIntel || typeof memoryDB.stockIntel !== 'object') {
    memoryDB.stockIntel = {};
  }
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref('stocks/stock_intel').once('value'), 3000);
      const val = snap ? snap.val() : null;
      if (val && typeof val === 'object') {
        memoryDB.stockIntel = { ...memoryDB.stockIntel, ...val };
        persistLocalDB();
      }
    } catch (e) {
      logger.debug('Could not read stock_intel from Firebase, returning cache:', { error: e.message });
    }
  }
  return memoryDB.stockIntel;
}

async function getStockIntel(symbol) {
  const cleanSym = sanitizeCooldownKey(String(symbol || '').toUpperCase().trim());
  if (!cleanSym) return null;
  if (!memoryDB.stockIntel) memoryDB.stockIntel = {};
  const fb = getFirebaseDB();
  if (fb) {
    try {
      const snap = await safeFirebaseRead(fb.ref(`stocks/stock_intel/${cleanSym}`).once('value'), 2500);
      const val = snap ? snap.val() : null;
      if (val) {
        memoryDB.stockIntel[cleanSym] = val;
        persistLocalDB();
        return val;
      }
    } catch (_) {}
  }
  return memoryDB.stockIntel[cleanSym] || null;
}

async function saveStockIntel(symbol, intelData) {
  const cleanSym = sanitizeCooldownKey(String(symbol || '').toUpperCase().trim());
  if (!cleanSym || !intelData) return null;
  if (!memoryDB.stockIntel) memoryDB.stockIntel = {};

  const record = stripUndefinedDeep({
    ...intelData,
    symbol: String(symbol || cleanSym).toUpperCase().trim(),
    updatedAt: new Date().toISOString()
  });

  memoryDB.stockIntel[cleanSym] = record;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    await safeFirebaseWrite(fb.ref(`stocks/stock_intel/${cleanSym}`).set(record), 12000).catch(err => {
      logger.warn(`Failed syncing stock_intel for ${cleanSym} to Firebase:`, { error: err.message });
    });
  }
  return record;
}

let lastSeenEventsSyncMs = 0;

async function syncIntelSeenEventsFromFirebase(force = false) {
  const now = Date.now();
  if (!force && now - lastSeenEventsSyncMs < 45000) {
    return memoryDB.intelSeenEvents || {};
  }
  if (!memoryDB.intelSeenEvents) memoryDB.intelSeenEvents = {};
  const fb = getFirebaseDB();
  if (!fb) return memoryDB.intelSeenEvents;
  lastSeenEventsSyncMs = now;
  try {
    const snap = await safeFirebaseRead(fb.ref('stocks/intel_seen_events').once('value'), 2500);
    const val = snap ? snap.val() : null;
    if (val && typeof val === 'object') {
      memoryDB.intelSeenEvents = { ...memoryDB.intelSeenEvents, ...val };
    }
  } catch (_) {}
  return memoryDB.intelSeenEvents;
}

function isIntelEventNotified(eventHash) {
  if (!memoryDB.intelSeenEvents) memoryDB.intelSeenEvents = {};
  const safeKey = sanitizeCooldownKey(eventHash);
  return Boolean(memoryDB.intelSeenEvents[safeKey]);
}

function recordIntelEventNotified(eventHash, meta = {}) {
  if (!memoryDB.intelSeenEvents) memoryDB.intelSeenEvents = {};
  const safeKey = sanitizeCooldownKey(eventHash);
  const payload = stripUndefinedDeep({
    ...meta,
    eventHash: safeKey,
    notifiedAt: new Date().toISOString()
  });
  memoryDB.intelSeenEvents[safeKey] = payload;
  persistLocalDB();

  const fb = getFirebaseDB();
  if (fb) {
    try {
      fb.ref(`stocks/intel_seen_events/${safeKey}`).set(payload).catch(() => {});
    } catch (_) {}
  }
}

module.exports = {
  getSourcePriority,
  saveRawMessage,
  getRawMessages,
  purgeDuplicateRawMessages,
  deleteRawMessage,
  deleteRawMessagesBulk,
  findWhatsAppDuplicatesAndNoise,
  isDeletedRawMessage,
  saveSheetSnapshots,
  getSheetSnapshots,
  saveWhatsAppScrapeStatus,
  getWhatsAppScrapeStatus,
  saveSignals,
  getAllSignals,
  updateSignal,
  getPendingClarifications,
  resolveClarification,
  saveBestInsights,
  getBestInsights,
  saveNotification,
  getNotifications,
  syncAlertCooldownsFromFirebase,
  isAlertOnCooldown,
  recordAlertSent,
  DEFAULT_RESEARCH_WEBSITES,
  getResearchWebsites,
  saveResearchWebsite,
  deleteResearchWebsite,
  getAllStockIntel,
  getStockIntel,
  saveStockIntel,
  syncIntelSeenEventsFromFirebase,
  isIntelEventNotified,
  recordIntelEventNotified,
  persistLocalDB,
  getFirebaseDB,
  getWhatsAppStockStates,
  memoryDB
};
