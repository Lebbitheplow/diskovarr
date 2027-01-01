// Adding a title to one user's watchlist: the local row plus the place it is
// mirrored from (plex.tv Watchlist, the owner's Plex playlist, or Jellyfin
// Favorites). Used by POST /api/watchlist/add and by requests whose "add to my
// watchlist once it's available" box was ticked.
const db = require('../db/database');
const logger = require('./logger');
const libraryAccess = require('./libraryAccess');

// How long after a title became available its watchlist add is still retried
const RETRY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// plex.js reaches this file through requestFulfillment, so load it on demand
const plex = () => require('./plex');
const jellyfin = () => require('./jellyfin');

function usesPlaylist(userId) {
  return String(userId) === String(db.getOwnerUserId()) && db.getAdminWatchlistMode() === 'playlist';
}

// Push one add to the service that owns the user's watchlist. Rejects when it
// could not be stored there. Resolves to the ids recordPush keeps, or null when
// the local row is all there is (no Plex token, no Jellyfin account).
async function pushAdd({ userId, ratingKey, source, userToken, serverToken, jfUserId }) {
  const key = String(ratingKey);
  if (source === 'jellyfin') {
    if (jfUserId) await jellyfin().setFavorite(jfUserId, key, true);
    return null;
  }
  if (!userToken && !serverToken) return null;
  if (!usesPlaylist(userId)) {
    return { plexGuid: await plex().addToPlexTvWatchlist(userToken, key) };
  }
  // Owner in playlist mode: the server playlist pd_zurg-style tools watch
  const token = serverToken || userToken;
  await plex().addToWatchlist(token, key);
  try {
    const [playlist, playlistKey] = await Promise.all([plex().getWatchlist(token), plex().resolvePlaylistKey(key)]);
    const item = playlist.playlistId && playlist.items.find(i => i.ratingKey === playlistKey);
    return item ? { playlistId: playlist.playlistId, playlistItemId: item.playlistItemId } : null;
  } catch (err) {
    // The add itself worked; without the ids a later removal looks them up
    logger.warn(`[watchlist] playlist lookup failed for user ${userId}: ${err.message}`);
    return null;
  }
}

function recordPush(userId, ratingKey, ids) {
  if (ids?.plexGuid) db.updateWatchlistPlexGuid(userId, ratingKey, ids.plexGuid);
  if (ids?.playlistId) db.updateWatchlistPlexIds(userId, ratingKey, ids.playlistId, ids.playlistItemId);
}

// ── Requests that asked for it ────────────────────────────────────────────────

// The library copies to watchlist for a requester: one per media server they
// have an account on, or any copy they may see when none of those has it yet.
function targetsFor(request, userId, jfUserId) {
  const access = libraryAccess.forUser(userId);
  const visible = db.getLibraryItemsForRequest(request).filter(item => libraryAccess.allows(access, item));
  const sourceOf = item => (item.source === 'jellyfin' ? 'jellyfin' : 'plex');
  const own = [
    userId.startsWith('jf_') ? null : visible.find(i => sourceOf(i) === 'plex'),
    jfUserId ? visible.find(i => sourceOf(i) === 'jellyfin') : null,
  ].filter(Boolean);
  return (own.length ? own : visible.slice(0, 1)).map(i => ({ ratingKey: String(i.ratingKey), source: sourceOf(i) }));
}

async function addForRequest(request) {
  // The account may have been linked to a Plex one since the request was made
  const userId = db.resolveCanonicalUserId(request.user_id);
  const jfRowId = userId.startsWith('jf_') ? userId : db.getLinkedJellyfinRow(userId)?.user_id;
  const jfUserId = jfRowId ? String(jfRowId).slice(3) : null;
  const targets = targetsFor(request, userId, jfUserId);
  if (targets.length === 0) return false; // reported available before the library sync saw it

  const userToken = db.getKnownUserById(userId)?.plex_token || null;
  const serverToken = usesPlaylist(userId) ? plex().getPlexToken() : null;
  let added = false;
  for (const { ratingKey, source } of targets) {
    if (db.getWatchlistFromDb(userId).includes(ratingKey)) { added = true; continue; }
    try {
      // Pushed before the local row is written: a row plex.tv doesn't have
      // would be dropped again by the next watchlist sync.
      const ids = await pushAdd({ userId, ratingKey, source, userToken, serverToken, jfUserId });
      db.addToWatchlistDb(userId, ratingKey, source);
      recordPush(userId, ratingKey, ids);
      added = true;
    } catch (err) {
      logger.warn(`[watchlist] could not add "${request.title}" for user ${userId}, will retry: ${err.message}`);
    }
  }
  return added;
}

const inFlight = new Set();

// Add every available, still-waiting request to its requester's watchlist.
// Each request is done once: a title the user takes off again stays off.
async function addAvailableRequests() {
  const since = Math.floor(Date.now() / 1000) - RETRY_WINDOW_SECONDS;
  let done = 0;
  for (const request of db.getRequestsAwaitingWatchlist(since)) {
    if (inFlight.has(request.id)) continue;
    inFlight.add(request.id);
    try {
      if (await addForRequest(request)) {
        db.clearRequestWatchlistFlag(request.id);
        done++;
      }
    } catch (err) {
      logger.warn(`[watchlist] request #${request.id} failed: ${err.message}`);
    } finally {
      inFlight.delete(request.id);
    }
  }
  if (done) logger.info(`[watchlist] ${done} requested title(s) added to their requester's watchlist`);
  return done;
}

module.exports = { pushAdd, recordPush, addAvailableRequests };
