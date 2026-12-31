// Watch-history identity beyond the current library.
//
// History rows reference the rating key an item had when it was played. When
// the item later leaves the library (deleted, or removed and re-added under a
// new key, which Plex and Jellyfin both do), a lookup by that key finds
// nothing, so the row could not be reviewed and dropped out of the taste
// profile. This module resolves a history key through, in order:
//   1. the live library row with that key;
//   2. the archived row of a removed item (library_item_archive): its alias (a
//      live item matched by title), then a live item with the same TMDB id,
//      then the archived row itself;
// and backfills the archive for keys removed before it existed (title match
// against the library, then an unambiguous TMDB search; a user can also pick
// the match by hand). It also owns the review-eligibility rule, judged from
// the user's own watch history rather than the current library.

const db = require('../db/database');
const tmdb = require('./tmdb');

// A play counts as complete past this share of the runtime (Tautulli's default).
const COMPLETE_PERCENT = 85;
// Movie plays qualify for a review past this share (or when complete). Shows
// qualify with any episode. Matches tautulli.getWatchedMovieKeys.
const REVIEW_MIN_PERCENT = 10;
// A play of unknown completion (no runtime for a removed item) qualifies when
// it lasted this long.
const UNKNOWN_RUNTIME_WATCHED_SEC = 600;
// An unmatched key is searched again after this long.
const UNMATCHED_RETRY_SEC = 30 * 86400;

const reviewTypeOf = (libType) => (libType === 'show' ? 'tv' : 'movie');
const libTypeOf = (mediaType) => (mediaType === 'tv' ? 'show' : 'movie');

// The library entity a history row belongs to: episodes roll up to their show.
function entityKeyOf(row) {
  const isEpisode = (row.media_type ?? row.mediaType) === 'episode';
  const key = isEpisode ? (row.grandparent_rating_key ?? row.grandparentRatingKey) : (row.rating_key ?? row.ratingKey);
  return key == null || key === '' ? null : String(key);
}

function archivedItem(a) {
  let row = null;
  try { row = a.row_json ? JSON.parse(a.row_json) : null; } catch { row = null; }
  const base = db.rowToItem({
    ...(row || {}),
    rating_key: a.rating_key,
    title: a.title ?? row?.title,
    year: a.year ?? row?.year,
    type: a.type || row?.type,
    source: a.source || row?.source,
  });
  return { ...base, tmdbId: a.tmdb_id || base.tmdbId || null, archived: true };
}

// { item, ratingKey, live } for a history key, or null when nothing is known.
// `ratingKey` is the live item's key when the title is still in the library
// (possibly under a new key), else its newest archived key.
function resolveEntity(ratingKey) {
  if (ratingKey == null || ratingKey === '') return null;
  const key = String(ratingKey);
  const live = db.getLibraryItemByKey(key);
  if (live) return { item: live, ratingKey: key, live: true };
  const a = db.getArchivedItem(key);
  if (!a || a.matched_by === 'unmatched') return null;
  if (a.alias_of) {
    const aliased = db.getLibraryItemByKey(a.alias_of);
    if (aliased) return { item: aliased, ratingKey: aliased.ratingKey, live: true };
  }
  if (a.tmdb_id) {
    const mt = reviewTypeOf(a.type);
    const raw = db.getLibraryItemByTmdbId(a.tmdb_id, mt, a.source) || db.getLibraryItemByTmdbId(a.tmdb_id, mt);
    if (raw) return { item: db.rowToItem(raw), ratingKey: String(raw.rating_key), live: true };
  }
  // Not in the library: one title is one entity, whichever of its keys was played
  const same = (a.tmdb_id && db.getNewestArchivedItem(a.tmdb_id, a.type, a.source))
    || (a.alias_of && db.getArchivedItem(a.alias_of)) || a;
  const row = same.matched_by === 'unmatched' ? a : same;
  return { item: archivedItem(row), ratingKey: String(row.rating_key), live: false };
}

// Every key (live, archived, aliased) that carries one identity.
function identityKeys(mediaType, { tmdbId = null, ratingKey = null } = {}) {
  const keys = new Set();
  if (tmdbId != null && tmdbId !== '') {
    for (const r of db.prepare('SELECT rating_key FROM library_items WHERE tmdb_id = ? AND type = ?')
      .all(String(tmdbId), libTypeOf(mediaType))) keys.add(String(r.rating_key));
    for (const k of db.getArchivedKeysByTmdbId(tmdbId, mediaType)) keys.add(k);
  }
  if (ratingKey != null && ratingKey !== '') {
    keys.add(String(ratingKey));
    const ent = resolveEntity(ratingKey);
    if (ent) keys.add(ent.ratingKey);
    // A title with a TMDB id is one identity across all its keys.
    if (ent?.item?.tmdbId && (tmdbId == null || tmdbId === '')) {
      for (const k of identityKeys(mediaType, { tmdbId: ent.item.tmdbId })) keys.add(k);
    }
  }
  for (const k of [...keys]) for (const alias of db.getArchivedAliasKeys(k)) keys.add(alias);
  return [...keys];
}

// True when the user's own history shows they watched this title: a movie
// play that completed, passed REVIEW_MIN_PERCENT, or (completion unknown)
// lasted UNKNOWN_RUNTIME_WATCHED_SEC; for a show, any episode.
function hasWatchedInHistory(userId, mediaType, identity) {
  const keys = identityKeys(mediaType, identity);
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    const marks = chunk.map(() => '?').join(',');
    const hit = mediaType === 'tv'
      ? db.prepare(`SELECT 1 FROM watch_history WHERE user_id = ? AND media_type = 'episode'
          AND grandparent_rating_key IN (${marks}) LIMIT 1`).get(String(userId), ...chunk)
      : db.prepare(`SELECT 1 FROM watch_history WHERE user_id = ? AND media_type = 'movie'
          AND rating_key IN (${marks})
          AND (watched_status = 'complete' OR percent_complete > ?
               OR (percent_complete IS NULL AND duration >= ?)) LIMIT 1`)
        .get(String(userId), ...chunk, REVIEW_MIN_PERCENT, UNKNOWN_RUNTIME_WATCHED_SEC);
    if (hit) return true;
  }
  return false;
}

// ── Backfill for keys removed before the archive existed ─────────────────────

const normTitle = (t) => String(t || '').toLowerCase()
  .replace(/\{[^}]*\}/g, ' ') // Plex "{imdb-tt…}" suffixes
  .replace(/\(\d{4}\)/g, ' ')
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/^the /, '')
  .trim();

// History entities whose key is neither live nor archived (or whose last
// search failed long enough ago to retry).
function findOrphans(now = Math.floor(Date.now() / 1000)) {
  return db.prepare(`
    SELECT source, k, type, MAX(title) AS title, MAX(year) AS year FROM (
      SELECT source,
        CASE WHEN media_type = 'episode' THEN grandparent_rating_key ELSE rating_key END AS k,
        CASE WHEN media_type = 'episode' THEN 'show' ELSE 'movie' END AS type,
        CASE WHEN media_type = 'episode' THEN parent_title ELSE title END AS title,
        CASE WHEN media_type = 'episode' THEN NULL ELSE year END AS year
      FROM watch_history
    ) h
    WHERE k IS NOT NULL AND k != ''
      AND NOT EXISTS (SELECT 1 FROM library_items li WHERE li.rating_key = h.k)
      AND NOT EXISTS (SELECT 1 FROM library_item_archive a WHERE a.rating_key = h.k
                      AND (a.matched_by != 'unmatched' OR a.archived_at > ?))
    GROUP BY source, k, type
  `).all(now - UNMATCHED_RETRY_SEC);
}

// The single live item an orphan's title (and year, for movies) names, or null.
function titleMatch(orphan, index) {
  const cands = (index.get(`${orphan.type}|${normTitle(orphan.title)}`) || []);
  if (!cands.length) return null;
  const pick = (list) => {
    const same = list.filter(c => c.source === orphan.source);
    if (same.length === 1) return same[0];
    return list.length === 1 ? list[0] : null;
  };
  if (orphan.type === 'movie' && orphan.year) {
    const exact = cands.filter(c => Number(c.year) === Number(orphan.year));
    if (exact.length) return pick(exact);
    return pick(cands.filter(c => Math.abs(Number(c.year) - Number(orphan.year)) <= 1));
  }
  return pick(cands);
}

function libraryTitleIndex() {
  const index = new Map();
  for (const r of db.prepare("SELECT * FROM library_items WHERE type IN ('movie', 'show')").all()) {
    const k = `${r.type}|${normTitle(r.title)}`;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(r);
  }
  return index;
}

// The one TMDB result whose title is exactly the orphan's (and, for a movie
// with a known year, within a year of it). Ambiguity is left unmatched: a
// wrong match would misattribute a review and taste signal.
async function searchTmdbUnique(orphan) {
  const mt = reviewTypeOf(orphan.type);
  const yearParam = mt === 'movie' && orphan.year ? `&year=${Number(orphan.year)}` : '';
  const json = await tmdb.tmdbFetchPublic(`/search/${mt}?query=${encodeURIComponent(orphan.title)}${yearParam}`);
  const want = normTitle(orphan.title);
  const results = (json?.results || []).filter(r =>
    normTitle(r.title || r.name) === want || normTitle(r.original_title || r.original_name) === want);
  const yearOf = (r) => parseInt(String(r.release_date || r.first_air_date || '').slice(0, 4), 10) || 0;
  let list = results;
  if (mt === 'movie' && orphan.year) {
    const exact = results.filter(r => yearOf(r) === Number(orphan.year));
    list = exact.length ? exact : results.filter(r => Math.abs(yearOf(r) - Number(orphan.year)) <= 1);
  }
  return list.length === 1 ? list[0].id : null;
}

async function movieRuntimeSec(tmdbId) {
  try {
    const raw = await tmdb.tmdbFetchPublic(`/movie/${Number(tmdbId)}`);
    return raw?.runtime ? Number(raw.runtime) * 60 : null;
  } catch { return null; }
}

// Archive an orphan under a TMDB identity, with the features the taste
// profile reads.
async function archiveTmdbMatch(orphan, tmdbId, matchedBy) {
  const mt = reviewTypeOf(orphan.type);
  const details = await tmdb.getItemDetails(Number(tmdbId), mt);
  if (!details) return false;
  const row = {
    rating_key: String(orphan.k), source: orphan.source || 'plex', type: orphan.type,
    title: details.title || orphan.title, year: details.year || orphan.year || null,
    genres: JSON.stringify(details.genres || []), directors: JSON.stringify(details.directors || []),
    cast: JSON.stringify(details.cast || []), studio: details.studio || '', tmdb_id: String(tmdbId),
    content_rating: details.contentRating || '',
  };
  db.upsertArchivedItem({
    ratingKey: orphan.k, source: row.source, type: orphan.type, title: row.title, year: row.year,
    tmdbId: String(tmdbId), runtime: mt === 'movie' ? await movieRuntimeSec(tmdbId) : null,
    aliasOf: null, rowJson: JSON.stringify(row), matchedBy,
  });
  return true;
}

async function resolveOrphans({ tmdbLimit = 40 } = {}) {
  const orphans = findOrphans();
  if (!orphans.length) return { title: 0, tmdb: 0, unmatched: 0 };
  const index = libraryTitleIndex();
  const stats = { title: 0, tmdb: 0, unmatched: 0 };
  const rest = [];
  for (const o of orphans) {
    const live = o.title ? titleMatch(o, index) : null;
    if (!live) { rest.push(o); continue; }
    db.upsertArchivedItem({
      ratingKey: o.k, source: o.source || 'plex', type: o.type, title: o.title, year: o.year ?? null,
      tmdbId: live.tmdb_id || null, runtime: null, aliasOf: live.rating_key, rowJson: JSON.stringify(live), matchedBy: 'title',
    });
    stats.title++;
  }
  if (!db.hasTmdbKey()) return stats;
  for (const o of rest.slice(0, tmdbLimit)) {
    try {
      const id = o.title ? await searchTmdbUnique(o) : null;
      if (id && await archiveTmdbMatch(o, id, 'tmdb_search')) { stats.tmdb++; continue; }
    } catch (err) {
      console.warn(`[history] TMDB match for "${o.title}" failed: ${err.message}`);
      continue; // a transient failure: try again next run
    }
    db.upsertArchivedItem({
      ratingKey: o.k, source: o.source || 'plex', type: o.type, title: o.title, year: o.year ?? null,
      tmdbId: null, runtime: null, aliasOf: null, rowJson: null, matchedBy: 'unmatched',
    });
    stats.unmatched++;
  }
  return stats;
}

// ── Unknown completion → runtime from the archive or TMDB ────────────────────

async function runtimeForRow(row, cache) {
  const ent = resolveEntity(entityKeyOf(row));
  if (!ent?.item) return null;
  if (row.media_type === 'movie') {
    const archived = db.getArchivedItem(row.rating_key);
    if (archived?.runtime) return Number(archived.runtime);
    if (ent.live && ent.item.duration) return Math.round(ent.item.duration / 1000);
    if (!ent.item.tmdbId || !db.hasTmdbKey()) return null;
    const k = `m:${ent.item.tmdbId}`;
    if (!cache.has(k)) cache.set(k, await movieRuntimeSec(ent.item.tmdbId));
    return cache.get(k);
  }
  if (!ent.item.tmdbId || row.season_number == null || row.episode_number == null || !db.hasTmdbKey()) return null;
  const k = `e:${ent.item.tmdbId}:${row.season_number}:${row.episode_number}`;
  if (!cache.has(k)) {
    try {
      const ep = await tmdb.tmdbFetchPublic(`/tv/${Number(ent.item.tmdbId)}/season/${Number(row.season_number)}/episode/${Number(row.episode_number)}`);
      cache.set(k, ep?.runtime ? Number(ep.runtime) * 60 : null);
    } catch { cache.set(k, null); }
  }
  return cache.get(k);
}

// Fill runtime and completion for history rows recorded without one. `keys`
// (optional) limits the pass to those rating keys.
async function fillUnknownRuntimes({ limit = 60, keys = null } = {}) {
  const filter = keys?.length ? `AND (rating_key IN (${keys.map(() => '?').join(',')}) OR grandparent_rating_key IN (${keys.map(() => '?').join(',')}))` : '';
  const rows = db.prepare(`
    SELECT history_id, rating_key, grandparent_rating_key, media_type, duration, season_number, episode_number
    FROM watch_history WHERE percent_complete IS NULL AND runtime IS NULL ${filter}
    ORDER BY watched_at DESC LIMIT ?
  `).all(...(keys?.length ? [...keys, ...keys] : []), limit);
  const cache = new Map();
  const update = db.prepare('UPDATE watch_history SET runtime = ?, percent_complete = ?, watched_status = ? WHERE history_id = ?');
  let filled = 0;
  for (const r of rows) {
    const runtime = await runtimeForRow(r, cache);
    if (!runtime) continue;
    const percent = Math.min(100, Math.round((Number(r.duration || 0) / runtime) * 100));
    update.run(runtime, percent, percent >= COMPLETE_PERCENT ? 'complete' : 'incomplete', r.history_id);
    filled++;
  }
  return filled;
}

// ── Library items with a TVDB id but no TMDB id ──────────────────────────────

const _findTried = new Set();
async function resolveLibraryTmdbIds({ limit = 30 } = {}) {
  if (!db.hasTmdbKey()) return 0;
  const rows = db.prepare(`
    SELECT rating_key, type, tvdb_id FROM library_items
    WHERE (tmdb_id IS NULL OR tmdb_id = '') AND tvdb_id IS NOT NULL AND tvdb_id != ''
  `).all().filter(r => !_findTried.has(r.rating_key)).slice(0, limit);
  let found = 0;
  for (const r of rows) {
    _findTried.add(r.rating_key);
    try {
      const json = await tmdb.tmdbFetchPublic(`/find/${encodeURIComponent(r.tvdb_id)}?external_source=tvdb_id`);
      const hits = r.type === 'show' ? json?.tv_results : json?.movie_results;
      if (hits?.length === 1) {
        db.prepare('UPDATE library_items SET tmdb_id = ? WHERE rating_key = ?').run(String(hits[0].id), r.rating_key);
        found++;
      }
    } catch (err) {
      console.warn(`[history] TVDB→TMDB lookup failed for ${r.tvdb_id}: ${err.message}`);
    }
  }
  return found;
}

// ── Manual match (review modal) ─────────────────────────────────────────────

class MatchError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// Link a history key the resolver couldn't match to a TMDB title. Only for a
// key in the user's own history (any key for an admin), not a live item.
async function matchManually({ userId, isAdmin = false, ratingKey, mediaType, tmdbId }) {
  const key = String(ratingKey || '').slice(0, 200);
  const id = Number(tmdbId);
  if (!key || !Number.isInteger(id) || id <= 0) throw new MatchError('ratingKey and a valid tmdbId are required');
  if (!['movie', 'tv'].includes(mediaType)) throw new MatchError('Invalid mediaType');
  if (db.getLibraryItemByKey(key)) throw new MatchError('This title is already matched to a library item', 409);
  const histType = mediaType === 'tv' ? 'episode' : 'movie';
  const keyCol = mediaType === 'tv' ? 'grandparent_rating_key' : 'rating_key';
  const owner = isAdmin ? '' : 'AND user_id = ?';
  const hist = db.prepare(`
    SELECT source, title, parent_title, year FROM watch_history
    WHERE ${keyCol} = ? AND media_type = ? ${owner} LIMIT 1
  `).get(key, histType, ...(isAdmin ? [] : [String(userId)]));
  if (!hist) throw new MatchError('Not found in your watch history', 404);
  const orphan = {
    k: key, source: hist.source || 'plex', type: libTypeOf(mediaType),
    title: mediaType === 'tv' ? hist.parent_title : hist.title, year: mediaType === 'tv' ? null : hist.year,
  };
  if (!db.hasTmdbKey()) throw new MatchError('TMDB is not configured', 503);
  if (!await archiveTmdbMatch(orphan, id, 'user')) throw new MatchError('TMDB title not found', 404);
  await fillUnknownRuntimes({ keys: [key] }).catch(() => 0);
  return resolveEntity(key);
}

// The scheduled pass (server.js): never throws.
async function runBackfill() {
  const out = {};
  try { out.orphans = await resolveOrphans(); } catch (err) { console.warn('[history] Orphan resolve failed:', err.message); }
  try { out.runtimes = await fillUnknownRuntimes(); } catch (err) { console.warn('[history] Runtime fill failed:', err.message); }
  try { out.tvdb = await resolveLibraryTmdbIds(); } catch (err) { console.warn('[history] TVDB lookup failed:', err.message); }
  return out;
}

module.exports = {
  COMPLETE_PERCENT, REVIEW_MIN_PERCENT, UNKNOWN_RUNTIME_WATCHED_SEC,
  entityKeyOf, resolveEntity, identityKeys, hasWatchedInHistory,
  normTitle, findOrphans, resolveOrphans, fillUnknownRuntimes, resolveLibraryTmdbIds,
  matchManually, MatchError, runBackfill,
};
