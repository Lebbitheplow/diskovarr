'use strict';

// After a deletion: have Plex rescan, wait until it has marked the deleted
// titles as missing, then empty that library's trash.
//
// Plex empties trash per library, never per title, so anything else marked
// missing goes too. When a storage mount drops, that is most of the library:
// trash is therefore left alone while an unusual share of it is not ours.
//
// A scan over a debrid mount can take an hour, so this runs in the background
// from a queue kept in settings, which survives a restart.

const db = require('../../db/database');
const plexService = require('../plex');
const logger = require('../logger');
const { plexRequest } = require('./libraryFiles');

const QUEUE_KEY = 'deletion_pending_trash';
const RESULT_KEY = 'deletion_last_trash';
const BATCH = 40;
const PAGE_SIZE = 1000;
const HOLD_SHARE = 0.05; // of the library's movies/episodes
const HOLD_MIN = 100;
const GIVE_UP_MS = 3 * 86400 * 1000;
const TIMING = { pollMs: 30 * 1000, scanTimeoutMs: 3 * 3600 * 1000, emptyTimeoutMs: 10 * 60 * 1000 };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function readQueue() {
  try {
    const rows = JSON.parse(db.getSetting(QUEUE_KEY, '[]'));
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}
const writeQueue = (rows) => db.setSetting(QUEUE_KEY, JSON.stringify(rows));

// A show can stay unmarked while all its episodes are; that counts as missing.
async function showIsMissing(key) {
  const json = await plexRequest(`/library/metadata/${key}/allLeaves`);
  const episodes = json?.MediaContainer?.Metadata || [];
  return episodes.every(e => e.deletedAt);
}

/** Split keys into { listed: still in Plex and available, trashed, removed }. */
async function stateOf(keys, type) {
  const state = { listed: [], trashed: [], removed: [] };
  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    let rows = [];
    try {
      rows = (await plexRequest(`/library/metadata/${batch.join(',')}`))?.MediaContainer?.Metadata || [];
    } catch (e) {
      if (e.status !== 404) throw e; // 404: none of them exist any more
    }
    const found = new Map(rows.map(r => [String(r.ratingKey), r]));
    for (const key of batch) {
      const row = found.get(key);
      if (!row) state.removed.push(key);
      else if (row.deletedAt || (type === 'show' && await showIsMissing(key))) state.trashed.push(key);
      else state.listed.push(key);
    }
  }
  return state;
}

// Movies/episodes in the section's trash that this cleanup didn't put there.
async function foreignTrash(sectionId, type, ownKeys) {
  const listing = `/library/sections/${sectionId}/all?type=${type === 'show' ? 4 : 1}`;
  const all = await plexRequest(`${listing}&X-Plex-Container-Start=0&X-Plex-Container-Size=0`);
  const total = Number(all?.MediaContainer?.totalSize) || 0;
  let foreign = 0;
  for (let start = 0; ;) {
    const page = (await plexRequest(`${listing}&trash=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`))?.MediaContainer;
    const rows = page?.Metadata || [];
    foreign += rows.filter(r => !ownKeys.has(String(type === 'show' ? r.grandparentRatingKey : r.ratingKey))).length;
    start += rows.length;
    if (rows.length === 0 || start >= (Number(page.totalSize) || 0)) break;
  }
  return { foreign, total };
}

// A large rescan keeps Plex busy enough to time out now and then.
async function patiently(fn, pollMs, tries = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      logger.warn(`[deletion] Plex is busy, trying again: ${e.message}`);
      await sleep(pollMs);
    }
  }
}

/**
 * Drop titles from Diskovarr's copy of the library (the next section sync would
 * prune them anyway). Archived first, so watch history keeps their identity.
 */
function forgetLibraryKeys(keys) {
  const list = keys.map(String);
  if (list.length === 0) return;
  db.archiveLibraryItemsByKeys(list);
  const drop = db.prepare('DELETE FROM library_items WHERE rating_key = ?');
  for (const key of list) drop.run(key);
  try { plexService.invalidateCache(); } catch {}
}

async function cleanSection(sectionId, type, keys, timing) {
  await patiently(() => plexRequest(`/library/sections/${sectionId}/refresh`), timing.pollMs);
  logger.info(`[deletion] Plex rescan requested for section ${sectionId}, waiting for ${keys.length} title(s) to go missing`);

  const scanDeadline = Date.now() + timing.scanTimeoutMs;
  const state = { listed: keys, trashed: [], removed: [] };
  for (;;) {
    await sleep(timing.pollMs);
    let failure = null;
    try {
      // Only the ones still listed: there can be thousands
      const now = await stateOf(state.listed, type);
      state.listed = now.listed;
      state.trashed.push(...now.trashed);
      state.removed.push(...now.removed);
    } catch (e) {
      failure = e;
      logger.warn(`[deletion] Plex did not answer, checking again: ${e.message}`);
    }
    if (state.listed.length === 0) break;
    if (Date.now() >= scanDeadline) {
      if (failure && state.trashed.length === 0) throw failure;
      break;
    }
  }
  const result = { sectionId, missing: state.trashed.length + state.removed.length, remaining: state.listed };
  if (state.trashed.length === 0) {
    // Nothing of ours in the trash: Plex removed it all itself, or never noticed
    return { ...result, status: state.listed.length ? 'not_noticed' : 'emptied' };
  }

  const { foreign, total } = await patiently(() => foreignTrash(sectionId, type, new Set(keys)), timing.pollMs);
  if (foreign > Math.max(HOLD_MIN, total * HOLD_SHARE)) {
    return { ...result, status: 'held', foreign, total, remaining: [...state.listed, ...state.trashed] };
  }
  await patiently(() => plexRequest(`/library/sections/${sectionId}/emptyTrash`, { method: 'PUT' }), timing.pollMs);

  const emptyDeadline = Date.now() + timing.emptyTimeoutMs;
  let left = state.trashed;
  while (left.length > 0 && Date.now() < emptyDeadline) {
    await sleep(timing.pollMs);
    try {
      const after = await stateOf(left, type);
      left = [...after.trashed, ...after.listed];
    } catch (e) {
      logger.warn(`[deletion] Plex did not answer, checking again: ${e.message}`);
    }
  }
  return { ...result, status: left.length ? 'empty_incomplete' : 'emptied', foreign, remaining: [...state.listed, ...left] };
}

const titleOf = (key) => (db.getLibraryItemByKey(key) || db.getArchivedItem(key))?.title || key;

let running = null;

async function drain(timing) {
  const results = [];
  const tried = new Set();
  for (;;) {
    // Re-read every time: a deletion may have queued more titles meanwhile
    const pending = readQueue().filter(r => !tried.has(r.ratingKey));
    if (pending.length === 0) break;
    const { sectionId } = pending[0];
    const rows = pending.filter(r => r.sectionId === sectionId);
    rows.forEach(r => tried.add(r.ratingKey));
    let result;
    try {
      result = await cleanSection(sectionId, rows[0].type, rows.map(r => r.ratingKey), timing);
    } catch (e) {
      result = { sectionId, status: 'error', error: e.message, missing: 0, remaining: rows.map(r => r.ratingKey) };
    }
    const remaining = new Set(result.remaining);
    const mine = new Set(rows.map(r => r.ratingKey));
    // A library sync during the rescan can have stored some of them again
    forgetLibraryKeys([...mine].filter(key => !remaining.has(key)));
    writeQueue(readQueue().filter(r => !mine.has(r.ratingKey)
      || (remaining.has(r.ratingKey) && Date.now() - r.queuedAt < GIVE_UP_MS)));
    logger.info(`[deletion] Plex cleanup for section ${sectionId}: ${JSON.stringify({ ...result, remaining: remaining.size })}`);
    results.push({ ...result, remaining: remaining.size, remainingTitles: [...remaining].slice(0, 10).map(titleOf) });
  }
  if (results.length > 0) {
    db.setSetting(RESULT_KEY, JSON.stringify({ at: Math.floor(Date.now() / 1000), sections: results }));
  }
  return results;
}

/** Work through the queue (single flight). Resolves with one result per section. */
function processQueue(timing = {}) {
  if (!running) {
    running = drain({ ...TIMING, ...timing }).finally(() => { running = null; });
  }
  return running;
}

async function refreshJellyfin() {
  try {
    const jellyfin = require('../jellyfin');
    if (!jellyfin.isEnabled()) return;
    await jellyfin.jfFetch('/Library/Refresh', { method: 'POST' });
    logger.info('[deletion] triggered Jellyfin library refresh');
  } catch (e) {
    logger.warn(`[deletion] Jellyfin library refresh failed: ${e.message}`);
  }
}

/**
 * Bring the media servers up to date after deleting `items`
 * ([{ sectionId, ratingKey, type }]). Jellyfin has no per-library trash, so one
 * library scan is enough there.
 */
async function refreshAndEmptyTrash(items, timing) {
  const isJellyfin = (item) => String(item.sectionId).startsWith('jf_');
  if (items.some(isJellyfin)) await refreshJellyfin();
  const plexItems = items.filter(i => !isJellyfin(i));
  if (plexItems.length === 0) return [];
  const queue = readQueue();
  const known = new Set(queue.map(r => r.ratingKey));
  for (const item of plexItems) {
    const ratingKey = String(item.ratingKey);
    if (!known.has(ratingKey)) queue.push({ sectionId: String(item.sectionId), ratingKey, type: item.type, queuedAt: Date.now() });
  }
  writeQueue(queue);
  return processQueue(timing);
}

const isBusy = () => !!running;
const pendingCount = () => readQueue().length;
function lastResult() {
  try { return JSON.parse(db.getSetting(RESULT_KEY, 'null')); } catch { return null; }
}

module.exports = { forgetLibraryKeys, refreshAndEmptyTrash, processQueue, isBusy, pendingCount, lastResult };
