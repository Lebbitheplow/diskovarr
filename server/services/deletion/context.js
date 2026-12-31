'use strict';

// Everything a deletion run judges titles by: watch stats, watchlists and file
// locations across all users and servers.

const db = require('../../db/database');
const plexService = require('../plex');
const tautulliService = require('../tautulli');
const historyIdentity = require('../historyIdentity');
const rivenClient = require('../rivenClient');
const libraryFiles = require('./libraryFiles');
const rivenIndex = require('./rivenIndex');
const evaluator = require('./evaluator');

// The live key a remembered one stands for. A title that was removed and
// re-added has a new rating key; its plays and watchlist entries still count.
function liveKey(ratingKey) {
  if (db.getLibraryItemByKey(ratingKey)) return String(ratingKey);
  const entity = historyIdentity.resolveEntity(ratingKey);
  return entity?.live ? String(entity.ratingKey) : null;
}

function withRekeyedPlays(byRatingKey) {
  const stats = { ...byRatingKey };
  for (const [key, row] of Object.entries(byRatingKey)) {
    const live = liveKey(key);
    if (!live || live === key) continue;
    const prev = stats[live] || { plays: 0, lastPlayedAt: 0 };
    stats[live] = { plays: prev.plays + row.plays, lastPlayedAt: Math.max(prev.lastPlayedAt, row.lastPlayedAt) };
  }
  return stats;
}

function withLiveKeys(keys) {
  const all = new Set(keys);
  for (const key of keys) {
    const live = liveKey(key);
    if (live) all.add(live);
  }
  return all;
}

function buildContext() {
  const { byRatingKey, movieFallback, showFallback } = tautulliService.getGlobalViewStats();
  const keysOf = (table) => db.prepare(`SELECT DISTINCT rating_key FROM ${table}`).all().map(r => String(r.rating_key));
  return {
    now: Math.floor(Date.now() / 1000),
    viewStats: withRekeyedPlays(byRatingKey),
    viewStatsMovieFallback: movieFallback,
    viewStatsShowFallback: showFallback,
    watchlistedKeys: withLiveKeys(keysOf('watchlist')),
    markedWatchedKeys: withLiveKeys(keysOf('user_watched')),
    // Any mirrored history counts (Tautulli or Jellyfin) — getWatchHistoryCount spans both.
    watchHistoryAvailable: tautulliService.hasWatchHistoryData(),
  };
}

// When each title was last viewed according to Plex, across all accounts. It
// knows plays Tautulli missed and when a title was marked as watched.
async function loadPlexViews(ctx) {
  if (!plexService.isConfigured()) return;
  const json = await libraryFiles.plexRequest('/status/sessions/history/all?X-Plex-Container-Start=0&X-Plex-Container-Size=1000000');
  if (!json?.MediaContainer) throw new Error('Plex sent no viewing history');
  const byKey = new Map();
  for (const view of json.MediaContainer.Metadata || []) {
    const key = view.type === 'episode' ? /(\d+)$/.exec(view.grandparentKey || '')?.[1] : view.ratingKey;
    if (key) byKey.set(String(key), Math.max(byKey.get(String(key)) || 0, Number(view.viewedAt) || 0));
  }
  ctx.plexViewedAt = new Map(byKey);
  for (const [key, at] of byKey) {
    const live = liveKey(key);
    if (live) ctx.plexViewedAt.set(live, Math.max(ctx.plexViewedAt.get(live) || 0, at));
  }
}

/**
 * Add to ctx what only the servers know: viewing dates for profiles that go by
 * them, and file locations for profiles limited to certain folders. Throws
 * when Plex can't be read, or when Riven is enabled but can't say where its
 * library is: without that, a debrid title would be deleted the wrong way.
 */
async function loadServerData(ctx, profiles) {
  if (profiles.some(evaluator.usesWatchDates)) await loadPlexViews(ctx);
  const paths = profiles.flatMap(p => p.locations || []);
  if (paths.length === 0) return ctx;
  const { files, newestEpisodeAt } = await libraryFiles.loadFilesForPaths(paths);
  ctx.files = files;
  ctx.newestEpisodeAt = newestEpisodeAt;
  if (rivenClient.isRivenEnabled() && rivenClient.getRivenApiKey()) {
    ctx.rivenLibraryPath = await rivenClient.getLibraryPath();
    if (!ctx.rivenLibraryPath) throw new Error('Riven did not report its library path');
    ctx.dirUsers = rivenIndex.mapDirUsers(files, ctx.rivenLibraryPath);
  }
  return ctx;
}

const isRivenManaged = (item, ctx) => !!ctx.rivenLibraryPath
  && (ctx.files?.get(String(item.ratingKey)) || []).some(f => rivenIndex.isRivenFile(f, ctx.rivenLibraryPath));

/** Titles playing on Plex right now: a first viewing isn't in the history yet. */
async function loadPlaying(ctx) {
  if (!plexService.isConfigured()) return;
  const json = await libraryFiles.plexRequest('/status/sessions');
  ctx.playingKeys = new Set((json?.MediaContainer?.Metadata || [])
    .map(m => String(m.type === 'episode' ? m.grandparentRatingKey : m.ratingKey)));
}

/**
 * Re-read what protects titles right before deleting. The watchlist sync keeps
 * its stored rows when plex.tv fails, so only the history sync has to succeed.
 */
async function refreshProtections() {
  await plexService.syncAllUserWatchlists();
  if (tautulliService.isConfigured()) await tautulliService.syncWatchHistory({ strict: true });
}

/**
 * Bring ctx up to date during a long run: new plays, watchlist entries and
 * whatever has started playing. Titles seen playing earlier stay protected.
 */
async function refreshLive(ctx) {
  const seen = ctx.playingKeys || new Set();
  await loadPlaying(ctx);
  ctx.playingKeys = new Set([...seen, ...(ctx.playingKeys || [])]);
  Object.assign(ctx, buildContext(), { now: ctx.now });
}

module.exports = { buildContext, loadServerData, loadPlaying, refreshProtections, refreshLive, isRivenManaged };
