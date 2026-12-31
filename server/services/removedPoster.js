'use strict';

// Posters of titles that left the library. Watch history and Wrapped keep the
// media server's image path from when a title was played, and the server stops
// answering it once the title is deleted. The TMDB poster stands in for it.

const db = require('../db/database');
const tmdb = require('./tmdb');
const historyIdentity = require('./historyIdentity');
const { parsePosterPath } = require('./posterUpstream');

const PLEX_THUMB = /^\/library\/metadata\/(\d+)\/thumb(?:\/|$)/;
const JELLYFIN_PRIMARY = /^\/Items\/([^/]+)\/Images\/Primary(?:\/|$)/;

// History rows of an episode carry the poster of its season.
function showOfSeason(seasonKey) {
  return db.prepare(`SELECT grandparent_rating_key AS k FROM watch_history
    WHERE parent_rating_key = ? AND grandparent_rating_key IS NOT NULL LIMIT 1`).get(seasonKey)?.k || null;
}

/** TMDB poster URL for the title a stored poster path belonged to, or null. */
async function removedPosterUrl(posterPath) {
  const path = parsePosterPath(posterPath)?.path || '';
  const key = (PLEX_THUMB.exec(path) || JELLYFIN_PRIMARY.exec(path))?.[1];
  if (!key) return null;
  const item = (historyIdentity.resolveEntity(key) || historyIdentity.resolveEntity(showOfSeason(key)))?.item;
  if (!item?.tmdbId) return null;
  const mediaType = item.type === 'show' ? 'tv' : 'movie';
  const details = db.getTmdbCache(item.tmdbId, mediaType)
    || await tmdb.getItemDetails(item.tmdbId, mediaType).catch(() => null);
  return details?.posterUrl || null;
}

module.exports = { removedPosterUrl };
