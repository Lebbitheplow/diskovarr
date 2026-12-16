const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const requireAuth = require('../middleware/requireAuth');
const plexService = require('../services/plex');
const plexCast = require('../services/plexCast');
const recommender = require('../services/recommender');
const discordAgent = require('../services/discordAgent');
const pushoverAgent = require('../services/pushoverAgent');
const discoverRecommender = require('../services/discoverRecommender');
const tmdbService = require('../services/tmdb');
const tmdbIntegration = require('../services/tmdbIntegration');
const tautulliService = require('../services/tautulli');
const jellyfinService = require('../services/jellyfin');
const historyIdentity = require('../services/historyIdentity');
const overseerrService = require('../services/overseerr');
const reviewFeed = require('../services/reviewFeed');
const reviewCardCache = require('../services/reviewCardCache');
const db = require('../db/database');
const logger = require('../services/logger');
const cryptoUtil = require('../utils/crypto');
const { mapReviewToTmdb } = require('../services/integrationCapabilities');
const monitorMatcher = require('../services/monitorMatcher');
const monitorNotifier = require('../services/monitorNotifier');
const { enqueueForUser } = require('../services/notificationAgents');
const searchCandidates = require('../services/searchCandidates');
const seasonAvailability = require('../services/seasonAvailability');
const posterUpstream = require('../services/posterUpstream');
const { fetchImage, ImageFetchError } = require('../services/imageFetch');
const requestPolicy = require('../services/requestPolicy');
const requestNotifications = require('../services/requestNotifications');
const libraryAccess = require('../services/libraryAccess');

// Reverse maps: TMDB genre ID → genre name (built once at startup)
const MOVIE_ID_TO_GENRE = {};
const TV_ID_TO_GENRE = {};
for (const [name, ids] of Object.entries(tmdbService.MOVIE_GENRE_MAP || {})) {
  for (const id of ids) MOVIE_ID_TO_GENRE[id] = name;
}
for (const [name, ids] of Object.entries(tmdbService.TV_GENRE_MAP || {})) {
  for (const id of ids) { if (!TV_ID_TO_GENRE[id]) TV_ID_TO_GENRE[id] = name; }
}

router.use(requireAuth);
// req.libraryAccess: what this user may see of the libraries (Plex sharing /
// Jellyfin policy) — null when unrestricted. See services/libraryAccess.
router.use(libraryAccess.middleware);

// Deep links for a library item, dispatched on which server it lives on.
// Plex items keep the plexAppLink native-app URI; Jellyfin has no equivalent.
function mediaLinks(libItem) {
  if (!libItem || !libItem.ratingKey) return { deepLink: null, plexAppLink: null };
  if ((libItem.source || 'plex') === 'jellyfin') {
    return { deepLink: jellyfinService.getDeepLink(libItem.ratingKey), plexAppLink: null };
  }
  return {
    deepLink: plexService.getDeepLink(libItem.ratingKey),
    plexAppLink: plexService.getAppLink(libItem.ratingKey),
  };
}

// The session's active library source ('plex' | 'jellyfin'). Defaults to plex
// for sessions predating the toggle.
function activeSource(req) {
  return req.session?.activeSource === 'jellyfin' ? 'jellyfin' : 'plex';
}

// The search family's availability index for this user: the Plex movie/TV
// sections plus Jellyfin rows they may see (in-library is the union of both
// servers; a title on both resolves to the active source, as later entries win
// in buildLibraryIndex's maps), and which titles the library holds only where
// they can't see them (the restricted tri-state, requestPolicy.restrictedTitles).
async function libraryIndexFor(req) {
  const access = req.libraryAccess;
  const [plex, jf] = await Promise.all([
    libraryAccess.libraryPool(access, { source: 'plex' }),
    libraryAccess.libraryPool(access, { source: 'jellyfin' }),
  ]);
  const items = activeSource(req) === 'jellyfin' ? [...plex, ...jf] : [...jf, ...plex];
  return buildLibraryIndex(items, requestPolicy.restrictedTitles(access));
}

// Library browse follows the toggled source (Jellyfin rows, or Plex's movie/TV
// sections), limited to what the user may see. type: 'movie' | 'show'.
function browsePool(req, type) {
  const source = jellyfinService.isEnabled() && activeSource(req) === 'jellyfin' ? 'jellyfin' : 'plex';
  return libraryAccess.libraryPool(req.libraryAccess, { source, type });
}

// Abuse guards for compute/TMDB-heavy endpoints. Limits are far above normal
// browsing rates — they only stop a user or leaked key from hammering routes
// that fan out to TMDB/Tautulli or rebuild recommendations.
const heavyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down' },
});
// Posters load per-card (a page can request 100+ at once), so this ceiling is high.
const posterLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down' },
});
router.use('/recommendations', heavyLimiter);
router.use('/search', heavyLimiter);
router.use('/trailer', heavyLimiter);
router.use('/poster', posterLimiter);

// Resolve a publicly-accessible TMDB poster URL from a Plex rating key.
// Plex thumb paths (/library/metadata/.../thumb) require auth and can't be used
// in Discord embeds. Tries the TMDB cache first; falls back to a live fetch.
async function getPublicPosterUrl(ratingKey) {
  const item = db.getLibraryItemByKey(ratingKey);
  if (!item?.tmdbId) return null;
  const mediaType = item.type === 'show' ? 'tv' : 'movie';
  const cached = db.getTmdbCache(item.tmdbId, mediaType);
  if (cached?.posterUrl) return cached.posterUrl;
  // Cache miss — fetch from TMDB (also populates cache for future calls)
  try {
    const details = await tmdbService.getItemDetails(item.tmdbId, mediaType);
    return details?.posterUrl || null;
  } catch {
    return null;
  }
}

// GET /api/trailer?tmdbId=X&mediaType=movie|tv
// Lazy-fetches and caches trailer key from TMDB. Works for both library and explore items.
router.get('/trailer', async (req, res) => {
  const { tmdbId, mediaType } = req.query;
  if (!tmdbId || !['movie', 'tv'].includes(mediaType)) return res.json({ trailerKey: null });
  try {
    // Check existing DB cache first
    const cached = db.getTmdbCache(tmdbId, mediaType);
    if (cached && cached.trailerKey !== undefined) return res.json({ trailerKey: cached.trailerKey });

    // Fetch just the videos endpoint to get trailer key without re-fetching full details
    const json = await tmdbService.tmdbFetchPublic(`/${mediaType}/${tmdbId}/videos`);
    const trailerKey = (json?.results || [])
      .filter(v => v.site === 'YouTube' && v.type === 'Trailer')
      .sort((a, b) => (b.official ? 1 : 0) - (a.official ? 1 : 0))[0]?.key || null;

    // Patch the cache entry if it exists so future calls are instant
    if (cached) {
      cached.trailerKey = trailerKey;
      db.setTmdbCache(tmdbId, mediaType, cached);
    }
    res.json({ trailerKey });
  } catch {
    res.json({ trailerKey: null });
  }
});

// GET /api/recommendations
router.get('/recommendations', async (req, res) => {
  try {
    const { id: userId, token: userToken } = req.session.plexUser;
    // Scope Home recs to the toggled library source once Jellyfin is in play
    const sourceFilter = jellyfinService.isEnabled() ? activeSource(req) : null;
    const data = await recommender.getRecommendations(userId, userToken, sourceFilter, req.libraryAccess);
    // Score breakdowns are admin-only debugging output (?debug=1)
    const showDebug = req.query.debug === '1' && !!(req.session.isAdmin || req.session.isPlexAdminUser);
    // Attach deepLink to every item so the client can open them in Plex
    const addDeepLinks = items => items.map(item => {
      const { breakdown, ...rest } = item;
      return {
        ...rest,
        ...(showDebug ? { breakdown } : {}),
        ...mediaLinks(item),
      };
    });
    res.json({
      ...data,
      topPicks: addDeepLinks(data.topPicks || []),
      movies:   addDeepLinks(data.movies   || []),
      tvShows:  addDeepLinks(data.tvShows  || []),
      anime:    addDeepLinks(data.anime    || []),
    });
  } catch (err) {
    logger.error('recommendations error:', err.message);
    res.status(500).json({ error: 'Failed to fetch recommendations' });
  }
});

// GET /api/popular
// Returns most popular movies and TV shows from Tautulli (last 90 days),
// enriched with library metadata and TMDB cache.
// Cross-user popularity computed from the mirrored watch_history table —
// covers Jellyfin (which has no Tautulli) and doubles as a fallback when
// Tautulli is unreachable. Same shape as tautulliService.getPopularItems().
function popularFromWatchHistory(source = null) {
  const since = Math.floor(Date.now() / 1000) - 90 * 86400;
  const srcClause = source ? 'AND source = ?' : '';
  const params = source ? [since, source] : [since];
  const movies = db.prepare(`
    SELECT rating_key AS key, COUNT(*) AS plays FROM watch_history
    WHERE media_type = 'movie' AND rating_key IS NOT NULL AND watched_at >= ? ${srcClause}
    GROUP BY rating_key ORDER BY plays DESC LIMIT 60
  `).all(...params).map(r => ({ ratingKey: String(r.key), totalPlays: r.plays || 0 }));
  const tvShows = db.prepare(`
    SELECT grandparent_rating_key AS key, COUNT(*) AS plays FROM watch_history
    WHERE media_type = 'episode' AND grandparent_rating_key IS NOT NULL AND watched_at >= ? ${srcClause}
    GROUP BY grandparent_rating_key ORDER BY plays DESC LIMIT 60
  `).all(...params).map(r => ({ ratingKey: String(r.key), totalPlays: r.plays || 0 }));
  return { movies, tvShows };
}

router.get('/popular', async (req, res) => {
  try {
    const { id: userId } = req.session.plexUser;
    const popularSource = jellyfinService.isEnabled() ? activeSource(req) : null;
    let tautulliData = popularSource === 'jellyfin'
      ? popularFromWatchHistory('jellyfin')
      : await tautulliService.getPopularItems();
    if (!tautulliData.movies.length && !tautulliData.tvShows.length) {
      tautulliData = popularFromWatchHistory(popularSource);
    }

    const POPULAR_LIMIT = 20; // display up to this many genuine library items per section
    const enrichItems = async (items, mediaType) => {
      const result = [];
      for (const entry of items) {
        if (result.length >= POPULAR_LIMIT) break;
        // Popularity is server-wide; only titles this user may see are shown
        const libItem = db.getLibraryItemByKeyFor(entry.ratingKey, req.libraryAccess);
        if (!libItem) continue;

        const tmdbCached = libItem.tmdbId ? db.getTmdbCache(libItem.tmdbId, mediaType) : null;

        result.push({
          ...libItem,
          posterUrl: tmdbCached?.posterUrl || libItem.thumb || null,
          backdropUrl: tmdbCached?.backdropUrl || libItem.art || null,
          audienceRating: tmdbCached?.voteAverage || libItem.audienceRating || 0,
          contentRating: tmdbCached?.contentRating || libItem.contentRating || '',
          ...mediaLinks(libItem),
        });
      }
      return result;
    };

    const watchlistKeys = new Set(db.getWatchlistFromDb(userId)); // array -> Set of ratingKey strings
    const watchedKeys = db.getWatchedKeysFromDb(userId);          // already a Set

    const [movies, tvShows] = await Promise.all([
      enrichItems(tautulliData.movies, 'movie'),
      enrichItems(tautulliData.tvShows, 'tv'),
    ]);

    const markStatus = (items) => items.map(item => ({
      ...item,
      isInWatchlist: watchlistKeys.has(item.ratingKey),
      isWatched: watchedKeys.has(item.ratingKey),
    }));

    res.json({
      movies: markStatus(movies),
      tvShows: markStatus(tvShows),
    });
  } catch (err) {
    logger.error('popular error:', err.message);
    res.json({ movies: [], tvShows: [] });
  }
});

// GET /api/poster?path=/library/metadata/... (Plex) or /Items/<id>/Images/... (Jellyfin)
// Proxies media-server art through the server — browser never sees tokens.
// Only known image path shapes are accepted, and only image bodies (capped)
// are relayed. Optional &w=<px> resizes upstream (see services/posterUpstream).
router.get('/poster', async (req, res) => {
  const { path: posterPath, w } = req.query;
  const kind = posterUpstream.posterKind(posterPath);
  if (!kind) {
    return res.status(400).json({ error: 'Invalid poster path' });
  }
  // Art of a library title the user can't access on the media server looks
  // like any missing poster. Ids that aren't library rows (episodes, seasons,
  // collections) pass.
  if (!libraryAccess.allowsPoster(req.libraryAccess, posterPath)) {
    return res.status(404).send('Poster not found');
  }

  try {
    const url = posterUpstream.upstreamUrl(posterPath, {
      width: w,
      plexUrl: kind === 'plex' ? plexService.getPlexUrl() : null,
      plexToken: kind === 'plex' ? plexService.getPlexToken() : null,
      jellyfinUrl: kind === 'jellyfin' ? jellyfinService.getJellyfinUrl() : null,
    });
    if (!url) return res.status(404).send('Poster not found'); // media server not configured
    const img = await fetchImage(url, { timeoutMs: 10000 });
    res.setHeader('Content-Type', img.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Plex paths end in the item's update timestamp and most Jellyfin paths
    // carry an image tag, so changed art usually arrives under a new URL.
    // With per-user library access enforced, a shared cache must not hand art
    // fetched by one user to another, so only the browser may keep it.
    const scope = libraryAccess.isEnforced() ? 'private' : 'public';
    res.setHeader('Cache-Control', `${scope}, max-age=604800, stale-while-revalidate=86400`);
    res.send(img.body);
  } catch (err) {
    if (err instanceof ImageFetchError) return res.status(err.status).send('Poster not found');
    console.error('poster proxy error:', err.message);
    res.status(500).send('Failed to fetch poster');
  }
});

// GET /api/jellyfin/avatar/:jfUserId — proxies Jellyfin user avatars so the
// (often LAN-only) Jellyfin origin never reaches the browser.
router.get('/jellyfin/avatar/:jfUserId', posterLimiter, async (req, res) => {
  const { jfUserId } = req.params;
  if (!/^[A-Za-z0-9-]+$/.test(jfUserId)) return res.status(400).send('Invalid user id');
  try {
    const tag = /^[A-Za-z0-9]+$/.test(String(req.query.tag || '')) ? `?tag=${req.query.tag}` : '';
    const img = await fetchImage(`${jellyfinService.getJellyfinUrl()}/Users/${jfUserId}/Images/Primary${tag}`, {
      timeoutMs: 10000, maxBytes: 5 * 1024 * 1024,
    });
    res.setHeader('Content-Type', img.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(img.body);
  } catch (err) {
    if (err instanceof ImageFetchError) return res.status(err.status).send('Avatar not found');
    res.status(500).send('Failed to fetch avatar');
  }
});

// GET /api/watchlist
router.get('/watchlist', (req, res) => {
  const { id: userId } = req.session.plexUser;
  const keys = db.getWatchlistFromDb(userId);
  const watchedKeys = db.getWatchedKeysFromDb(userId);
  const items = [];
  for (const k of keys) {
    const libItem = db.getLibraryItemByKey(k);
    // Left out: titles in a library this user can't access (Plex sharing /
    // Jellyfin policy) — e.g. added before their share changed
    if (libItem && !libraryAccess.allows(req.libraryAccess, libItem)) continue;
    items.push({
      ratingKey: k,
      isWatched: watchedKeys.has(String(k)),
      isInWatchlist: true,
      ...(libItem || {}),
    });
  }
  res.json({ items });
});

// A title this user can't open (Plex sharing / Jellyfin policy): its library
// row is in a section hidden from them or — known only by TMDB id — the
// library holds it only in such sections (requestPolicy.isRestrictedTitle).
// Always false for unrestricted (null) access; undefined sees no library.
function libraryTitleRestricted(access, { ratingKey, tmdbId, mediaType }) {
  if (access === null) return false;
  access = access ?? libraryAccess.NO_ACCESS;
  if (ratingKey != null && ratingKey !== '') {
    if (!libraryAccess.allowsKey(access, ratingKey)) return true;
    if (db.getLibraryItemByKey(ratingKey)) return false; // an allowed copy
  }
  return tmdbId != null && ['movie', 'tv'].includes(mediaType)
    && requestPolicy.isRestrictedTitle({ access, tmdbId, mediaType });
}

// Answers 403 (and returns true) for a rating key in a library section the
// user can't access. Keys that aren't library rows (episodes, seasons,
// collections) pass — they aren't a section's title.
function refuseRestrictedKey(req, res, ratingKey) {
  if (libraryAccess.allowsKey(req.libraryAccess, ratingKey)) return false;
  res.status(403).json({ error: requestPolicy.RESTRICTED_MESSAGE, restricted: true });
  return true;
}

// The signed-in user's Jellyfin user GUID, whether they logged in with
// Jellyfin or linked it to their Plex account. Null when neither.
function jellyfinIdentity(req) {
  const u = req.session.plexUser || {};
  if (u.jellyfin?.userId) return u.jellyfin.userId;
  if (String(u.id || '').startsWith('jf_')) return String(u.id).slice(3);
  return null;
}

// POST /api/watchlist/add
router.post('/watchlist/add', (req, res) => {
  const { ratingKey } = req.body;
  if (!ratingKey) return res.status(400).json({ error: 'ratingKey required' });
  if (!/^[A-Za-z0-9-]+$/.test(String(ratingKey))) return res.status(400).json({ error: 'Invalid ratingKey' });
  if (refuseRestrictedKey(req, res, ratingKey)) return;

  const { id: userId, token: userToken, serverToken } = req.session.plexUser;

  // Jellyfin items: the watchlist analog is Favorites (Jellyfin has none natively)
  const libItem = db.getLibraryItemByKey(ratingKey);
  if (libItem?.source === 'jellyfin' || (!libItem && !/^\d+$/.test(String(ratingKey)))) {
    db.addToWatchlistDb(userId, ratingKey, 'jellyfin');
    res.json({ success: true });
    const jfUserId = jellyfinIdentity(req);
    if (jfUserId) {
      jellyfinService.setFavorite(jfUserId, String(ratingKey), true)
        .catch(err => console.warn(`Jellyfin favorite add failed for user ${userId}:`, err.message));
    }
    return;
  }

  const isOwner = userId === db.getOwnerUserId();
  const usePlaylist = isOwner && db.getAdminWatchlistMode() === 'playlist';
  db.addToWatchlistDb(userId, ratingKey);
  res.json({ success: true });

  // Unlinked Jellyfin identities have no Plex token — the local row is enough.
  if (!userToken && !serverToken) return;

  if (usePlaylist) {
    // Admin: sync to server playlist (needed for pd_zurg watchlist monitoring)
    const plexToken = serverToken || userToken;
    plexService.addToWatchlist(plexToken, String(ratingKey))
      .then(() => Promise.all([
        plexService.getWatchlist(plexToken),
        plexService.resolvePlaylistKey(String(ratingKey)),
      ]))
      .then(([playlist, playlistKey]) => {
        if (!playlist.playlistId) return;
        const item = playlist.items.find(i => i.ratingKey === playlistKey);
        if (item) db.updateWatchlistPlexIds(userId, ratingKey, playlist.playlistId, item.playlistItemId);
        console.log(`Plex playlist synced for user ${userId}: added ratingKey ${ratingKey}`);
      })
      .catch(err => console.warn(`Plex playlist add failed for user ${userId}:`, err.message));
  } else {
    // All other users (and admin in watchlist mode): add to plex.tv Watchlist
    plexService.addToPlexTvWatchlist(userToken, String(ratingKey))
      .then(guid => {
        db.updateWatchlistPlexGuid(userId, ratingKey, guid);
        console.log(`Plex.tv watchlist synced for user ${userId}: added ratingKey ${ratingKey} (guid ${guid})`);
      })
      .catch(err => console.warn(`Plex.tv watchlist add failed for user ${userId}:`, err.message));
  }
});

// POST /api/watchlist/remove
router.post('/watchlist/remove', (req, res) => {
  const { ratingKey } = req.body;
  if (!ratingKey) return res.status(400).json({ error: 'ratingKey required' });
  if (!/^[A-Za-z0-9-]+$/.test(String(ratingKey))) return res.status(400).json({ error: 'Invalid ratingKey' });

  const { id: userId, token: userToken, serverToken } = req.session.plexUser;

  const libItem = db.getLibraryItemByKey(ratingKey);
  if (libItem?.source === 'jellyfin' || (!libItem && !/^\d+$/.test(String(ratingKey)))) {
    db.removeFromWatchlistDb(userId, ratingKey);
    res.json({ success: true });
    const jfUserId = jellyfinIdentity(req);
    if (jfUserId) {
      jellyfinService.setFavorite(jfUserId, String(ratingKey), false)
        .catch(err => console.warn(`Jellyfin favorite remove failed for user ${userId}:`, err.message));
    }
    return;
  }

  const isOwner = userId === db.getOwnerUserId();
  const usePlaylist = isOwner && db.getAdminWatchlistMode() === 'playlist';
  // Read Plex IDs before deleting the row
  const plexIds = db.getWatchlistPlexIds(userId, ratingKey);
  db.removeFromWatchlistDb(userId, ratingKey);
  res.json({ success: true });

  if (!userToken && !serverToken) return;

  if (usePlaylist) {
    // Admin: remove from server playlist
    const plexToken = serverToken || userToken;
    if (plexIds?.plex_playlist_id && plexIds?.plex_item_id) {
      plexService.removeFromWatchlist(plexToken, plexIds.plex_playlist_id, plexIds.plex_item_id)
        .catch(err => console.warn(`Plex playlist remove failed for user ${userId}:`, err.message));
    } else {
      Promise.all([
        plexService.getWatchlist(plexToken),
        plexService.resolvePlaylistKey(String(ratingKey)),
      ])
        .then(([playlist, playlistKey]) => {
          if (!playlist.playlistId) return;
          const item = playlist.items.find(i => i.ratingKey === playlistKey);
          if (item) return plexService.removeFromWatchlist(plexToken, playlist.playlistId, item.playlistItemId);
        })
        .catch(err => console.warn(`Plex playlist remove failed for user ${userId}:`, err.message));
    }
  } else {
    // All other users (and admin in watchlist mode): remove from plex.tv Watchlist using stored guid
    plexService.removeFromPlexTvWatchlist(userToken, plexIds?.plex_guid)
      .catch(err => console.warn(`Plex.tv watchlist remove failed for user ${userId}:`, err.message));
  }
});

// GET /api/discover — filtered library browse
// Query: type (movie|show|anime|all), genres (comma list), decade, minRating, sort, page
router.get('/discover', async (req, res) => {
  try {
    const { id: userId } = req.session.plexUser;
    const {
      type = 'all',
      genres = '',
      decade = '',
      minScore = '0',
      sort = 'recommended',
      page = '1',
      q = '',
      contentRatings = '',
      directors = '',
      actors = '',
      writers = '',
      producers = '',
      countries = '',
      collections = '',
      studios = '',
      editions = '',
      labels = '',
      year = '',
      releaseFrom = '',
      releaseTo = '',
      durationMin = '',
      durationMax = '',
    } = req.query;

    const PAGE_SIZE = 40;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const minScoreNum = parseFloat(minScore) || 0;
    const searchQuery = q.trim().toLowerCase();
    // Comma-separated multi-value filters → lowercase lists for case-insensitive matching.
    const csv = s => (s ? s.split(',').map(x => x.trim()).filter(Boolean) : []);
    const csvLower = s => csv(s).map(x => x.toLowerCase());
    const genreList = csvLower(genres);
    const contentRatingList = csv(contentRatings);
    const directorList = csvLower(directors);
    const actorList = csvLower(actors);
    const writerList = csvLower(writers);
    const producerList = csvLower(producers);
    const countryList = csvLower(countries);
    const collectionList = csvLower(collections);
    const studioList = csvLower(studios);
    const editionList = csvLower(editions);
    const labelList = csvLower(labels);
    const yearNum = parseInt(year) || 0;
    // Release date range (YYYY-MM-DD strings, lexicographically comparable).
    const relFrom = releaseFrom.trim();
    const relTo = releaseTo.trim();
    // Duration range in minutes (UI) → milliseconds (stored).
    const durMinMs = durationMin ? parseInt(durationMin) * 60000 : 0;
    const durMaxMs = durationMax ? parseInt(durationMax) * 60000 : 0;
    // Match a lowercased filter list against an item's multi-value array (any-of).
    const someMatch = (list, arr) => {
      if (list.length === 0) return true;
      const lower = (arr || []).map(v => String(v).toLowerCase());
      return list.some(v => lower.includes(v));
    };

    // Library browse follows the toggled source: Jellyfin rows come straight
    // from the DB (synced on its own schedule); Plex keeps its cache path.
    const [movies, tv] = await Promise.all([browsePool(req, 'movie'), browsePool(req, 'show')]);
    const dismissedKeys = db.getDismissals(userId);
    const watchedKeys = db.getWatchedKeysFromDb(String(userId));

    // Categorise TV
    const animeItems = tv.filter(i => i.genres.some(g => g.toLowerCase() === 'anime'));
    const tvOnlyItems = tv.filter(i => !i.genres.some(g => g.toLowerCase() === 'anime'));

    let pool = [];
    if (type === 'movie') pool = movies;
    else if (type === 'show') pool = tvOnlyItems;
    else if (type === 'anime') pool = animeItems;
    else pool = [...movies, ...tvOnlyItems, ...animeItems];

    // Pool minus dismissed — basis for the available-options chips
    const visiblePool = pool.filter(item => !dismissedKeys.has(item.ratingKey));

    // Apply filters
    let filtered = visiblePool.filter(item => {
      if (searchQuery && !item.title.toLowerCase().includes(searchQuery)) return false;
      if (item.audienceRating < minScoreNum) return false;
      if (!someMatch(genreList, item.genres)) return false;
      if (decade) {
        const d = parseInt(decade);
        if (!item.year || Math.floor(item.year / 10) * 10 !== d) return false;
      }
      if (yearNum && item.year !== yearNum) return false;
      if (contentRatingList.length > 0 && !contentRatingList.includes(item.contentRating)) return false;
      if (!someMatch(directorList, item.directors)) return false;
      if (!someMatch(actorList, item.cast)) return false;
      if (!someMatch(writerList, item.writers)) return false;
      if (!someMatch(producerList, item.producers)) return false;
      if (!someMatch(countryList, item.countries)) return false;
      if (!someMatch(collectionList, item.collections)) return false;
      if (!someMatch(labelList, item.labels)) return false;
      if (studioList.length > 0 && !studioList.includes(String(item.studio || '').toLowerCase())) return false;
      if (editionList.length > 0 && !editionList.includes(String(item.edition || '').toLowerCase())) return false;
      if (relFrom && (!item.releaseDate || item.releaseDate < relFrom)) return false;
      if (relTo && (!item.releaseDate || item.releaseDate > relTo)) return false;
      if (durMinMs && (item.duration || 0) < durMinMs) return false;
      if (durMaxMs && (item.duration || 0) > durMaxMs) return false;
      return true;
    });

    // Sort — fetch the extra per-user data sources only for the sorts that need them.
    let userRatings = null;
    let viewStats = null;
    if (sort === 'user_rating') {
      userRatings = db.getUserRatingsFromDb(String(userId)); // Map<ratingKey, rating>
    } else if (sort === 'date_viewed' || sort === 'plays') {
      // Copy the (cached) Tautulli stats before folding in mirrored Jellyfin
      // plays — mutating the cache would double-count on every request.
      const base = await tautulliService.getViewStats(userId); // { ratingKey: {lastViewedAt, plays} }
      viewStats = {};
      for (const [k, v] of Object.entries(base)) viewStats[k] = { ...v };
      for (const row of jellyfinService.getFullHistoryFromDb(String(userId))) {
        const key = row.media_type === 'show' ? String(row.grandparent_rating_key) : String(row.rating_key);
        if (!key || key === 'null') continue;
        const entry = viewStats[key] || (viewStats[key] = { lastViewedAt: 0, plays: 0 });
        entry.plays += row.media_type === 'show' ? (row.episodeCount || 1) : 1;
        if (row.watched_at > entry.lastViewedAt) entry.lastViewedAt = row.watched_at;
      }
    }

    if (sort === 'rating') {
      filtered.sort((a, b) => b.audienceRating - a.audienceRating);
    } else if (sort === 'critic_rating') {
      filtered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    } else if (sort === 'content_rating') {
      const idx = r => { const i = CONTENT_RATING_ORDER_SERVER.indexOf(r); return i === -1 ? 999 : i; };
      filtered.sort((a, b) => idx(a.contentRating) - idx(b.contentRating));
    } else if (sort === 'year_desc') {
      filtered.sort((a, b) => (b.year || 0) - (a.year || 0));
    } else if (sort === 'year_asc') {
      filtered.sort((a, b) => (a.year || 0) - (b.year || 0));
    } else if (sort === 'release_desc') {
      filtered.sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
    } else if (sort === 'release_asc') {
      filtered.sort((a, b) => (a.releaseDate || '').localeCompare(b.releaseDate || ''));
    } else if (sort === 'added') {
      filtered.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    } else if (sort === 'last_episode') {
      filtered.sort((a, b) => (b.lastEpisodeAddedAt || 0) - (a.lastEpisodeAddedAt || 0));
    } else if (sort === 'duration_desc') {
      filtered.sort((a, b) => (b.duration || 0) - (a.duration || 0));
    } else if (sort === 'duration_asc') {
      filtered.sort((a, b) => (a.duration || 0) - (b.duration || 0));
    } else if (sort === 'unwatched') {
      // Unwatched first, then by audience rating within each group.
      filtered.sort((a, b) => {
        const aw = watchedKeys.has(a.ratingKey) ? 1 : 0;
        const bw = watchedKeys.has(b.ratingKey) ? 1 : 0;
        return aw - bw || b.audienceRating - a.audienceRating;
      });
    } else if (sort === 'user_rating') {
      filtered.sort((a, b) => (userRatings.get(b.ratingKey) || 0) - (userRatings.get(a.ratingKey) || 0));
    } else if (sort === 'date_viewed') {
      filtered.sort((a, b) => (viewStats[b.ratingKey]?.lastViewedAt || 0) - (viewStats[a.ratingKey]?.lastViewedAt || 0));
    } else if (sort === 'plays') {
      filtered.sort((a, b) => (viewStats[b.ratingKey]?.plays || 0) - (viewStats[a.ratingKey]?.plays || 0));
    } else if (sort === 'title') {
      filtered.sort((a, b) => a.title.localeCompare(b.title));
    } else {
      // 'recommended' — sort by audience rating as proxy when no personal profile applied
      filtered.sort((a, b) => b.audienceRating - a.audienceRating);
    }

    const total = filtered.length;
    const items = filtered.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE);

    // Get all available genres and content ratings from the visible pool for the filter UI
    const allGenres = [...new Set(visiblePool.flatMap(i => i.genres))].sort();
    const ratingSet = new Set(visiblePool.map(i => i.contentRating).filter(Boolean));
    const availableContentRatings = CONTENT_RATING_ORDER_SERVER.filter(r => ratingSet.has(r));

    // Attach watchlist and watched status from local DB (no Plex API needed)
    const watchlistKeys = new Set(db.getWatchlistFromDb(userId));

    const itemsWithWatchlist = items.map(item => ({
      ...item,
      ...mediaLinks(item),
      isInWatchlist: watchlistKeys.has(item.ratingKey),
      isWatched: watchedKeys.has(item.ratingKey),
    }));

    res.json({
      items: itemsWithWatchlist,
      total,
      page: pageNum,
      pages: Math.ceil(total / PAGE_SIZE),
      availableGenres: allGenres,
      availableContentRatings,
    });
  } catch (err) {
    console.error('discover error:', err);
    res.status(500).json({ error: 'Failed to fetch discover results' });
  }
});

// Library pool for the toggled source — matches the /discover browse pool so
// filter options always describe the library the user is actually browsing
// (facet values would otherwise leak titles from libraries they can't see).
async function libraryPoolForSource(req) {
  const [movies, tv] = await Promise.all([browsePool(req, 'movie'), browsePool(req, 'show')]);
  return [...movies, ...tv];
}

// GET /api/discover/genres — all unique genres in library
router.get('/discover/genres', async (req, res) => {
  try {
    const pool = await libraryPoolForSource(req);
    const genres = [...new Set(pool.flatMap(i => i.genres))].sort();
    res.json({ genres });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch genres' });
  }
});

// GET /api/discover/facets?field=<f>&q=<text>&limit=<n>
// Distinct filter values computed in-memory from the cached library (no Plex call).
// Small fields return the full (optionally q-filtered) list; high-cardinality person fields
// (actor/director/writer/producer) require q and return the top matches for type-ahead.
const FACET_MULTI = {
  genre: 'genres', country: 'countries', collection: 'collections',
  label: 'labels', actor: 'cast', director: 'directors',
  writer: 'writers', producer: 'producers',
};
const FACET_SCALAR = { studio: 'studio', edition: 'edition', contentRating: 'contentRating' };
const FACET_HIGH_CARDINALITY = new Set(['actor', 'director', 'writer', 'producer']);

router.get('/discover/facets', async (req, res) => {
  try {
    const field = String(req.query.field || '');
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 30));

    if (field === 'decade') {
      const pool = await libraryPoolForSource(req);
      const decades = [...new Set(pool
        .map(i => i.year ? Math.floor(i.year / 10) * 10 : null).filter(Boolean))]
        .sort((a, b) => b - a).map(d => String(d));
      return res.json({ values: decades });
    }

    const multiKey = FACET_MULTI[field];
    const scalarKey = FACET_SCALAR[field];
    if (!multiKey && !scalarKey) return res.status(400).json({ error: 'Unknown facet field' });

    // High-cardinality person fields need a query to avoid returning tens of thousands of names.
    if (FACET_HIGH_CARDINALITY.has(field) && !q) return res.json({ values: [] });

    const pool = await libraryPoolForSource(req);

    const set = new Set();
    for (const item of pool) {
      if (multiKey) {
        for (const v of (item[multiKey] || [])) { if (v && String(v).trim()) set.add(String(v)); }
      } else {
        const v = item[scalarKey];
        if (v && String(v).trim()) set.add(String(v));
      }
    }

    let values = [...set];
    if (q) values = values.filter(v => v.toLowerCase().includes(q));
    values.sort((a, b) => a.localeCompare(b));
    if (FACET_HIGH_CARDINALITY.has(field)) values = values.slice(0, limit);

    res.json({ values });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch facet values' });
  }
});

// GET /api/clients — list Plex player clients for the logged-in user
// Uses plex.tv cloud sources only (user's own token) so each user sees their own devices.
// Server-side sources (PMS /clients, GDM UDP) are intentionally excluded — they discover
// devices on the server's LAN and would expose the admin's devices to all users.
// Both plex.tv calls below are slow (~1-2s); device lists change rarely, so a
// short per-user cache makes reopening the cast picker instant.
const _clientsCache = new Map(); // userId -> { clients, at }
const CLIENTS_CACHE_TTL = 5 * 60 * 1000;

// Jellyfin sessions the signed-in user may control, in the same client shape
// (+ source: 'jellyfin'). Live — Jellyfin sessions come and go every minute.
async function jellyfinClientsFor(user) {
  if (!user?.jellyfin?.userId || !jellyfinService.isEnabled()) return [];
  try {
    const jellyfinSessions = require('../services/jellyfin/sessions');
    const sessions = await jellyfinSessions.listControllableSessions(user.jellyfin.userId, { token: user.jellyfin.token });
    return sessions.map(jellyfinSessions.toClient);
  } catch (err) {
    logger.warn('/api/clients: Jellyfin sessions fetch failed:', err.message);
    return [];
  }
}

// Handles /cast and /cast/prepare for Jellyfin-owned items. Returns true when
// it answered the request (success or error); false → the Plex path continues.
// Dispatch is on the item's source, so a GUID never reaches Plex validation.
async function tryJellyfinCast(req, res, ratingKey, clientId) {
  const key = String(ratingKey);
  // Jellyfin ids arrive with or without dashes; rows hold the 32-hex form
  const libItem = db.getLibraryItemByKey(key)
    || (/[A-F-]/.test(key) ? db.getLibraryItemByKey(key.toLowerCase().replace(/-/g, '')) : null);
  const isJellyfinItem = libItem ? (libItem.source || 'plex') === 'jellyfin' : !/^\d+$/.test(key);
  if (!isJellyfinItem) return false;
  // A restricted user may only start library rows they can access (checked
  // by refuseRestrictedKey): a non-row id is played unscoped below, with the
  // admin key when the session has no Jellyfin token
  if (!libItem && req.libraryAccess) {
    res.status(403).json({ error: requestPolicy.RESTRICTED_MESSAGE, restricted: true });
    return true;
  }
  const jf = req.session.plexUser?.jellyfin;
  if (!jf?.userId || !jellyfinService.isEnabled()) {
    res.status(400).json({ error: 'Playing on a device requires a linked Jellyfin account' });
    return true;
  }
  try {
    const jellyfinSessions = require('../services/jellyfin/sessions');
    const sessions = await jellyfinSessions.listControllableSessions(jf.userId, { token: jf.token });
    const session = sessions.find(s => s.id === String(clientId));
    if (!session) {
      res.status(400).json({ error: 'Player not found. Make sure the Jellyfin app is open on your device.' });
      return true;
    }
    const itemIds = await jellyfinSessions.resolvePlayableItemIds(key, jf.userId, { token: jf.token, type: libItem?.type });
    if (!itemIds.length) {
      res.status(400).json({ error: 'Nothing playable found for this title' });
      return true;
    }
    await jellyfinSessions.playOnSession(session.id, itemIds, { token: jf.token });
    res.json({ ok: true, success: true, source: 'jellyfin', clientName: session.name, itemIds });
  } catch (err) {
    logger.error('/api/cast (jellyfin) error:', err.message);
    res.status(502).json({ error: 'Jellyfin refused the playback command. Check the app is still open on the device.' });
  }
  return true;
}

router.get('/clients', async (req, res) => {
  try {
    const { token: userToken, id: clientsUserId } = req.session.plexUser;
    const jfClients = await jellyfinClientsFor(req.session.plexUser);
    // Plex players need the user's own plex.tv token; a Jellyfin-only identity
    // still gets its Jellyfin sessions.
    if (!userToken) return res.json({ clients: jfClients });
    const cachedClients = _clientsCache.get(String(clientsUserId));
    if (cachedClients && Date.now() - cachedClients.at < CLIENTS_CACHE_TTL) {
      return res.json({ clients: [...cachedClients.clients, ...jfClients] });
    }
    const clients = [];
    const seenIds = new Set();

    const [resourcesResult, devicesXmlResult] = await Promise.allSettled([
      fetch('https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1', {
        headers: {
          'X-Plex-Token': userToken,
          'X-Plex-Client-Identifier': 'diskovarr-app',
          'X-Plex-Product': 'Diskovarr',
          'Accept': 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      }),
      fetch('https://plex.tv/devices.xml', {
        headers: {
          'X-Plex-Token': userToken,
          'X-Plex-Client-Identifier': 'diskovarr-app',
        },
        signal: AbortSignal.timeout(10000),
      }),
    ]);

    // Primary: plex.tv/api/v2/resources — cloud-registered clients with relay connection info
    if (resourcesResult.status === 'fulfilled' && resourcesResult.value?.ok) {
      const resources = await resourcesResult.value.json().catch(() => []);
      for (const r of (Array.isArray(resources) ? resources : [])) {
        const provides = (r.provides || '').split(',').map(s => s.trim());
        if ((provides.includes('player') || provides.includes('pubsub-player'))
            && !provides.includes('server')
            && r.owned === true
            && r.clientIdentifier && !seenIds.has(r.clientIdentifier)) {
          // probeUri lets the frontend fire a throwaway local-network request
          // when the cast picker opens, so Chrome's Local Network Access
          // prompt appears while the user is still choosing a device.
          const player = plexCast.resolvePlayerConnections(resources, r.clientIdentifier);
          clients.push({
            name: r.name,
            machineIdentifier: r.clientIdentifier,
            product: r.product || '',
            platform: r.platform || '',
            probeUri: player?.connections[0]?.uri || null,
          });
          seenIds.add(r.clientIdentifier);
        }
      }
    } else {
      logger.warn('/api/clients: resources fetch failed:', resourcesResult.reason?.message || resourcesResult.value?.status);
    }

    // Fallback: devices.xml — catches TV-type devices that register as provides=controller
    // TV-product filter avoids pulling in Plexamp, Plex Dash, phones, etc.
    const TV_PRODUCT_RE = /\(TV\)|HTPC|Roku|Apple TV/i;
    if (devicesXmlResult.status === 'fulfilled' && devicesXmlResult.value?.ok) {
      const xml = await devicesXmlResult.value.text().catch(() => '');
      for (const match of xml.matchAll(/<Device\s([^>]*?)(?:\/>|>)/gs)) {
        const attrs = {};
        for (const a of match[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = a[2];
        const id = attrs.clientIdentifier;
        const product = attrs.product || '';
        if (id && attrs.owned === '1' && TV_PRODUCT_RE.test(product) && !seenIds.has(id)) {
          clients.push({ name: attrs.name || id, machineIdentifier: id, product, platform: attrs.platform || '' });
          seenIds.add(id);
        }
      }
    } else {
      logger.debug('/api/clients: devices.xml fetch skipped or failed:', devicesXmlResult.reason?.message || devicesXmlResult.value?.status);
    }

    logger.debug(`/api/clients: user=${req.session.plexUser.id} plex=${clients.length} jellyfin=${jfClients.length}`);
    _clientsCache.set(String(req.session.plexUser.id), { clients, at: Date.now() });
    res.json({ clients: [...clients, ...jfClients] });
  } catch (err) {
    logger.error('/api/clients error:', err.message);
    res.json({ clients: [] });
  }
});

// Casting is split in two: the browser delivers the playMedia command (it is
// the only party on the same LAN as a remote user's player — the server can
// never reach inside another household's network), while the server prepares
// everything the browser needs. POST /api/cast remains as a server-side
// fallback for players on the *server's* LAN.

// POST /api/cast/prepare — body: { ratingKey, clientId }
// Creates the PlayQueue and returns player connection candidates plus ready
// playMedia params. The payload includes the user's own server access token —
// their credential, going to their own browser (see note in plexCast.js).
router.post('/cast/prepare', async (req, res) => {
  try {
    const { ratingKey, clientId } = req.body;
    if (!ratingKey || !clientId) return res.status(400).json({ error: 'ratingKey and clientId required' });
    // Both servers: a title in a library this user can't access is refused up front
    if (refuseRestrictedKey(req, res, ratingKey)) return;
    // Jellyfin items play server-side in one step: { ok, source: 'jellyfin', clientName }.
    if (await tryJellyfinCast(req, res, ratingKey, clientId)) return;
    if (!/^\d+$/.test(String(ratingKey))) return res.status(400).json({ error: 'Invalid ratingKey' });

    const { serverToken, token: userToken } = req.session.plexUser;
    if (!userToken) return res.status(400).json({ error: 'Casting requires a Plex account' });
    const resources = await plexCast.fetchUserResources(userToken);
    const player = plexCast.resolvePlayerConnections(resources, clientId);
    if (!player) {
      return res.status(400).json({ error: "This device doesn't accept remote playback commands. Open the Plex app on it and try again." });
    }
    const containerKey = await plexCast.createPlayQueue(ratingKey, serverToken || userToken);
    const endpoint = plexCast.resolveServerEndpoint(resources);
    const params = plexCast.buildPlayMediaParams({ ratingKey, containerKey, endpoint, serverToken: serverToken || userToken });
    res.json({
      player: { clientId, name: player.name, product: player.product },
      connections: player.connections.map(c => c.uri),
      params,
      clientIdentifier: plexCast.CAST_CLIENT_ID,
      targetClientIdentifier: clientId,
    });
  } catch (err) {
    logger.error('/api/cast/prepare error:', err.message);
    res.status(500).json({ error: plexCast.friendlyCastError(err) });
  }
});

// POST /api/cast — body: { ratingKey, clientId }
// Server-side fallback delivery: only works when the player is reachable from
// the server (admin household LAN), but costs nothing to keep and covers
// browsers that block local-network requests.
router.post('/cast', async (req, res) => {
  try {
    const { ratingKey, clientId } = req.body;
    if (!ratingKey || !clientId) return res.status(400).json({ error: 'ratingKey and clientId required' });
    if (refuseRestrictedKey(req, res, ratingKey)) return;
    if (await tryJellyfinCast(req, res, ratingKey, clientId)) return;
    if (!/^\d+$/.test(String(ratingKey))) return res.status(400).json({ error: 'Invalid ratingKey' });

    // The frontend races this route against browser-side delivery and aborts
    // it when the browser wins. Detect the hang-up so we never send the
    // player a duplicate playMedia after the browser's command landed.
    let clientGone = false;
    res.on('close', () => { if (!res.writableEnded) clientGone = true; });

    const { serverToken, token: userToken } = req.session.plexUser;
    if (!userToken) return res.status(400).json({ error: 'Casting requires a Plex account' });
    const resources = await plexCast.fetchUserResources(userToken);
    const player = plexCast.resolvePlayerConnections(resources, clientId);
    if (!player) {
      return res.status(400).json({ error: 'Player not found. Make sure your Plex app is open on your TV.' });
    }
    const containerKey = await plexCast.createPlayQueue(ratingKey, serverToken || userToken);
    const endpoint = plexCast.resolveServerEndpoint(resources);
    const params = plexCast.buildPlayMediaParams({ ratingKey, containerKey, endpoint, serverToken: serverToken || userToken });
    const result = await plexCast.sendPlayMediaFromServer({
      connections: player.connections, clientId, params, userToken,
      shouldAbort: () => clientGone,
    });
    if (result.aborted) return; // connection is gone; nothing to respond to
    if (result.ok) return res.json({ success: true });
    res.status(400).json({
      error: result.status
        ? `The player refused the command (status ${result.status}). Try restarting the Plex app on it.`
        : 'Could not reach the player from the server.',
    });
  } catch (err) {
    logger.error('/api/cast error:', err.message);
    res.status(500).json({ error: plexCast.friendlyCastError(err) });
  }
});

// POST /api/dismiss — body: { ratingKey }
router.post('/dismiss', (req, res) => {
  const { ratingKey } = req.body;
  if (!ratingKey) return res.status(400).json({ error: 'ratingKey required' });
  // Plex keys are numeric; Jellyfin item ids are hex GUIDs
  if (!/^[A-Za-z0-9-]+$/.test(String(ratingKey))) {
    return res.status(400).json({ error: 'Invalid ratingKey' });
  }

  const { id: userId } = req.session.plexUser;
  db.addDismissal(userId, ratingKey);
  recommender.invalidateUserCache(userId);
  res.json({ success: true });
});

// DELETE /api/dismiss — body: { ratingKey }
router.delete('/dismiss', (req, res) => {
  const { ratingKey } = req.body;
  if (!ratingKey) return res.status(400).json({ error: 'ratingKey required' });
  if (!/^[A-Za-z0-9-]+$/.test(String(ratingKey))) {
    return res.status(400).json({ error: 'Invalid ratingKey' });
  }

  const { id: userId } = req.session.plexUser;
  db.removeDismissal(userId, ratingKey);
  res.json({ success: true });
});

// ── Blacklist (unified dismissals view) ───────────────────────────────────────

// GET /api/blacklist — current user's blacklisted items enriched with metadata
router.get('/blacklist', async (req, res) => {
  const { id: userId } = req.session.plexUser;
  const items = [];

  try {
    // Library dismissals — join with library_items for metadata
    const libRows = db.getUserDismissalRows(userId);
    for (const row of libRows) {
      const lib = db.getLibraryItemByKey(row.rating_key);
      if (lib) {
        const thumbPath = lib.thumb || lib.art;
        let posterUrl = null;
        if (thumbPath) {
          posterUrl = thumbPath.startsWith('http') ? thumbPath : `/api/poster?path=${encodeURIComponent(thumbPath)}`;
        }
        items.push({
          ratingKey: row.rating_key,
          title: lib.title || 'Unknown',
          year: lib.year || null,
          posterUrl,
          type: lib.type === 'show' ? 'show' : 'movie',
          source: 'library',
          dismissed_at: row.dismissed_at,
        });
      }
    }

    // Explore dismissals — enrich via TMDB cache, fallback to live fetch
    const exploreRows = db.getUserExploreDismissalRows(userId);
    for (const row of exploreRows) {
      const tmdbId = row.tmdb_id;
      const mediaType = row.media_type;
      let title = null;
      let year = null;
      let posterUrl = null;

      // Try cache first
      const cached = db.getTmdbCache(tmdbId, mediaType);
      if (cached) {
        try {
          const data = JSON.parse(cached);
          title = data.title || data.name;
          const dateStr = data.release_date || data.first_air_date || '';
          year = dateStr ? parseInt(dateStr.slice(0, 4)) : null;
          if (data.poster_path) posterUrl = `https://image.tmdb.org/t/p/w200${data.poster_path}`;
        } catch { /* ignore parse error */ }
      }

      // Fallback to live TMDB fetch
      if (!title && db.hasTmdbKey()) {
        try {
          const json = await tmdbService.tmdbFetchPublic(`/${mediaType}/${tmdbId}`);
          title = json.title || json.name;
          const dateStr = json.release_date || json.first_air_date || '';
          year = dateStr ? parseInt(dateStr.slice(0, 4)) : null;
          if (json.poster_path) posterUrl = `https://image.tmdb.org/t/p/w200${json.poster_path}`;
          // Cache it
          db.setTmdbCache(tmdbId, mediaType, JSON.stringify(json));
        } catch { /* ignore fetch error */ }
      }

      items.push({
        tmdbId,
        mediaType,
        title: title || `TMDB ${tmdbId}`,
        year,
        posterUrl,
        type: mediaType === 'tv' ? 'show' : 'movie',
        source: 'explore',
        dismissed_at: row.dismissed_at,
      });
    }
  } catch (err) {
    logger.error('blacklist fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch blacklist' });
  }

  res.json({ items });
});

// DELETE /api/blacklist/library/:ratingKey — remove library dismissal
router.delete('/blacklist/library/:ratingKey', (req, res) => {
  const { ratingKey } = req.params;
  if (!/^[A-Za-z0-9-]+$/.test(String(ratingKey))) {
    return res.status(400).json({ error: 'Invalid ratingKey' });
  }

  const { id: userId } = req.session.plexUser;
  db.removeDismissal(userId, ratingKey);
  recommender.invalidateUserCache(userId);
  try { require('../services/discoverRecommender').invalidateUserCache(userId); } catch {}
  res.json({ success: true });
});

// DELETE /api/blacklist/explore/:tmdbId/:mediaType — remove explore dismissal
router.delete('/blacklist/explore/:tmdbId/:mediaType', (req, res) => {
  const { tmdbId, mediaType } = req.params;
  if (!/^\d+$/.test(String(tmdbId))) {
    return res.status(400).json({ error: 'Invalid tmdbId' });
  }
  if (!['movie', 'tv'].includes(mediaType)) {
    return res.status(400).json({ error: 'Invalid mediaType' });
  }

  const { id: userId } = req.session.plexUser;
  db.removeExploreDismissal(userId, tmdbId, mediaType);
  res.json({ success: true });
});

// ── TMDB Search ───────────────────────────────────────────────────────────────

// GET /api/search/suggest?q=term — fast autocomplete (no details fetch)
router.get('/search/suggest', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q || q.length < 2) return res.json({ results: [] });
  if (!db.hasTmdbKey()) return res.json({ results: [] });
  try {
    const json = await tmdbService.tmdbFetchPublic(
      `/search/multi?query=${encodeURIComponent(q)}&page=1&include_adult=false`
    );
    const results = (json?.results || [])
      .filter(r => r.media_type === 'movie' || r.media_type === 'tv')
      .slice(0, 6)
      .map(r => ({
        tmdbId: r.id,
        mediaType: r.media_type,
        title: r.title || r.name,
        year: parseInt((r.release_date || r.first_air_date || '').slice(0, 4)) || null,
        posterUrl: r.poster_path ? `https://image.tmdb.org/t/p/w92${r.poster_path}` : null,
      }));
    res.json({ results });
  } catch {
    res.json({ results: [] });
  }
});

// GET /api/search/details?tmdbId=X&type=movie|tv — full item details for modal
router.get('/search/details', async (req, res) => {
  const { tmdbId, type } = req.query;
  if (!tmdbId || !['movie', 'tv'].includes(type)) return res.status(400).json({ error: 'Invalid params' });
  if (!db.hasTmdbKey()) return res.status(503).json({ error: 'no_tmdb_key' });
  try {
    const { id: userId } = req.session.plexUser;
    const item = await tmdbService.getItemDetails(Number(tmdbId), type);
    if (!item) return res.status(404).json({ error: 'Not found' });

    // Cross-reference with the library this user may see
    const libraryIndex = await libraryIndexFor(req);

    const libItem = libraryIndex.lookup(tmdbId, null, type);
    const restricted = !libItem && libraryIndex.restricted(tmdbId, null, type);
    const watchlistKeys = new Set(db.getWatchlistFromDb(userId));
    const requestedIds = db.getAllRequestedTmdbIds();
    const isRequested = !restricted && requestedIds.has(`${tmdbId}:${type}`);

    const result = {
      ...item,
      inLibrary: !!libItem,
      ...restrictedFlag(restricted),
      ratingKey: libItem?.ratingKey || null,
      // Rotten Tomatoes critic/audience scores live only on the Plex library item
      // (not TMDB), so surface them from the cross-referenced match. Lets the detail
      // modal show the Tomatometer/Audience badges on any page that builds items
      // from this endpoint (Reviews, profiles, deep links…), matching the library grid.
      rating: libItem?.rating || null,
      ratingImage: libItem?.ratingImage || null,
      audienceRating: libItem?.audienceRating || null,
      audienceRatingImage: libItem?.audienceRatingImage || null,
      ...mediaLinks(libItem),
      isInWatchlist: libItem ? watchlistKeys.has(libItem.ratingKey) : false,
      isRequested,
    };
    res.json(result);
  } catch (err) {
    console.error('search/details error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/search/seasons?tmdbId=X[&ratingKey=Y] — seasons of a TV show.
// `seasons` is the plain number list (Queue's editor still uses it);
// `details` adds per-season episode counts, what the library already holds,
// and whether a season is already requested, so the request modal can gray
// out seasons that don't need requesting. ratingKey pins the library copy;
// without it the show is resolved by TMDB id.
router.get('/search/seasons', async (req, res) => {
  const { tmdbId, ratingKey } = req.query;
  if (!tmdbId || !/^\d+$/.test(String(tmdbId))) return res.status(400).json({ error: 'tmdbId required' });
  if (ratingKey && !/^[A-Za-z0-9-]+$/.test(String(ratingKey))) return res.status(400).json({ error: 'Invalid ratingKey' });
  if (!db.hasTmdbKey()) return res.json({ seasons: [], details: [], inLibrary: false });
  try {
    const tmdbSeasons = await seasonAvailability.fetchTmdbSeasons(Number(tmdbId));

    // Only a copy this user may see: one in a library they can't access must
    // neither reveal its seasons nor grey them out as already held
    const access = req.libraryAccess;
    let libItem = ratingKey ? db.getLibraryItemByKeyFor(ratingKey, access) : null;
    if (!libItem) {
      const row = db.getLibraryItemByTmdbId(tmdbId, 'tv', null, access);
      if (row) libItem = db.getLibraryItemByKey(row.rating_key);
    }
    let librarySeasons = null;
    if (libItem) {
      try {
        librarySeasons = await seasonAvailability.fetchLibrarySeasons(libItem);
      } catch (e) {
        // Show is owned but the media server didn't answer: keep every season
        // selectable rather than pretend nothing is there.
        logger.warn(`seasons: library lookup failed for ${libItem.ratingKey}: ${e.message}`);
        librarySeasons = [];
      }
    }

    const requested = seasonAvailability.parseRequestedSeasons(
      db.getRequestedSeasonRows(tmdbId, libItem?.tvdbId || null)
    );
    const details = seasonAvailability.mergeSeasonAvailability({ tmdbSeasons, librarySeasons, requested });
    res.json({ seasons: details.map(d => d.number), inLibrary: !!libItem, details });
  } catch (err) {
    console.error('seasons error:', err);
    res.json({ seasons: [], details: [], inLibrary: false });
  }
});

// GET /api/search?q=term&genre=name&type=movie|tv&page=N
//        &contentRatings=PG,PG-13&filterGenres=Action,Drama
//        &yearFrom=2000&yearTo=2010&minScore=7
// Supports text search (q) and genre-based browsing (genre + type), with
// server-side filtering applied uniformly so the total count, pagination,
// and availableContentRatings/availableGenres all reflect the filtered set.
const SEARCH_PAGE_SIZE = 40;
const CONTENT_RATING_ORDER_SERVER = ['G','PG','PG-13','R','NC-17','TV-G','TV-PG','TV-14','TV-MA'];
const TEXT_SEARCH_MAX_TMDB_PAGES = 3;

// ── Library index ─────────────────────────────────────────────────────────────
// TMDB and TVDB ids are only unique *within* a media type: TMDB movie 121 is
// The Lord of the Rings: The Two Towers while TMDB tv 121 is Doctor Who (1963).
// Keying the lookup maps by "<id>:<mediaType>" stops a colliding movie from
// marking a show as already-in-library, which hides its Request button and makes
// a deleted show impossible to re-request.
function libKey(id, mediaType) {
  return `${id}:${mediaType}`;
}

// `restricted` (tmdbId, tvdbId, mediaType) → bool marks titles held only in
// libraries the user can't access; they are never in `items`, so lookup()
// misses them and the caller reports inLibrary:false, restricted:true.
function buildLibraryIndex(items, restricted = () => false) {
  const byTmdb = new Map();
  const byTvdb = new Map();
  for (const i of items) {
    const mediaType = i.type === 'show' ? 'tv' : 'movie';
    if (i.tmdbId) byTmdb.set(libKey(i.tmdbId, mediaType), i);
    if (i.tvdbId) byTvdb.set(libKey(i.tvdbId, mediaType), i);
  }
  return {
    byTmdb,
    byTvdb,
    restricted,
    lookup(tmdbId, tvdbId, mediaType) {
      if (tmdbId) {
        const hit = byTmdb.get(libKey(tmdbId, mediaType));
        if (hit) return hit;
      }
      if (tvdbId) {
        const hit = byTvdb.get(libKey(tvdbId, mediaType));
        if (hit) return hit;
      }
      return null;
    },
  };
}

// Results only carry `restricted` when it is true, so unrestricted users get
// exactly the payload they always have.
function restrictedFlag(restricted) {
  return restricted ? { restricted: true } : {};
}

// In-memory cache of the TMDB-derived pool per (query, lang, region). Keeps
// filter changes instant — they re-slice this pool instead of re-hitting TMDB.
// Pool contains user-independent data only; per-user fields (inLibrary,
// watchlist, etc.) are layered on at request time.
const SEARCH_POOL_TTL_MS = 10 * 60 * 1000;
const SEARCH_POOL_MAX_ENTRIES = 100;
const _searchPoolCache = new Map();

// Entry: { items, pending, enriching, ts }. `pending` holds the lightweight
// placeholders still awaiting TMDB details; `enriching` is the in-flight
// background pass (or null).
function getSearchPool(key) {
  const entry = _searchPoolCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > SEARCH_POOL_TTL_MS) {
    _searchPoolCache.delete(key);
    return null;
  }
  // Refresh LRU position
  _searchPoolCache.delete(key);
  _searchPoolCache.set(key, entry);
  return entry;
}

function setSearchPool(key, items, pending = []) {
  if (_searchPoolCache.size >= SEARCH_POOL_MAX_ENTRIES) {
    const firstKey = _searchPoolCache.keys().next().value;
    if (firstKey !== undefined) _searchPoolCache.delete(firstKey);
  }
  const entry = { items, pending, enriching: null, ts: Date.now() };
  _searchPoolCache.set(key, entry);
  return entry;
}

// Fill in TMDB details for a pool's placeholders off the request path. The
// placeholders are the same objects the pool holds, so later pages and filter
// passes over the cached pool see the upgraded data. Failed items keep their
// placeholder and are retried on the next hit for this pool.
function kickEnrichment(entry) {
  if (!entry || entry.enriching) return;
  const pending = (entry.pending || []).filter(i => i.enriched === false);
  if (pending.length === 0) return;
  entry.enriching = searchCandidates.enrichPending(pending, tmdbService.getItemDetails)
    .catch(err => { logger.warn('search enrichment failed:', err.message); return 0; })
    .finally(() => { entry.enriching = null; });
}

// Resolve with the promise's value, or null once `ms` has elapsed. Never rejects.
function withTimeout(promise, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(null); }
    );
  });
}

// How long a text search waits for Sonarr's TVDB lookup before answering
// without it. The lookup proxies to Skyhook and regularly takes 2–8s; late
// hits are merged into the cached pool for the next page/filter pass.
const SONARR_LOOKUP_BUDGET_MS = 1500;

function parseCsv(v) {
  if (!v) return [];
  return String(v).split(',').map(s => s.trim()).filter(Boolean);
}

function applySearchFilters(pool, { filterGenres, contentRatings, yearFrom, yearTo, minScore }) {
  return pool.filter(item => {
    if (filterGenres.length > 0) {
      const itemGenres = (item.genres || []);
      if (!filterGenres.every(g => itemGenres.includes(g))) return false;
    }
    if (contentRatings.length > 0) {
      if (!contentRatings.includes(item.contentRating)) return false;
    }
    if (yearFrom != null && (item.year || 0) < yearFrom) return false;
    if (yearTo != null && (item.year || Infinity) > yearTo) return false;
    if (minScore != null && (item.voteAverage || 0) < minScore) return false;
    return true;
  });
}

function computeAvailable(pool) {
  const ratingSet = new Set();
  const genreSet = new Set();
  for (const item of pool) {
    if (item.contentRating) ratingSet.add(item.contentRating);
    for (const g of (item.genres || [])) if (g) genreSet.add(g);
  }
  return {
    availableContentRatings: CONTENT_RATING_ORDER_SERVER.filter(r => ratingSet.has(r)),
    availableGenres: [...genreSet].sort(),
  };
}

router.get('/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  const genre = (req.query.genre || '').trim();
  // Movies/TV tab: narrows the page to one media type; counts stay per type.
  const rawType = String(req.query.type || '').toLowerCase();
  const type = ['movie', 'tv'].includes(rawType) ? rawType : 'all';
  const page = Math.max(1, parseInt(req.query.page) || 1);

  const filterGenres = parseCsv(req.query.filterGenres);
  const contentRatings = parseCsv(req.query.contentRatings);
  const yearFrom = req.query.yearFrom ? parseInt(req.query.yearFrom) : null;
  const yearTo = req.query.yearTo ? parseInt(req.query.yearTo) : null;
  const minScore = req.query.minScore ? parseFloat(req.query.minScore) : null;
  const filterOpts = { filterGenres, contentRatings, yearFrom, yearTo, minScore };

  if (!q && !genre) {
    return res.json({ results: [], total: 0, pages: 0, page: 1, query: '', availableContentRatings: [], availableGenres: [] });
  }

  // Library-only search when discover/TMDB is not configured
  if (!db.hasTmdbKey() || !db.isDiscoverEnabled()) {
    try {
      const { id: userId } = req.session.plexUser;
      // Search spans both servers, like the TMDB-backed path's availability
      // union — only the libraries this user may see.
      const pool = await libraryAccess.libraryPool(req.libraryAccess);
      const watchlistKeys = new Set(db.getWatchlistFromDb(userId));
      const watchedKeys = db.getWatchedKeysFromDb(String(userId));
      const ql = q.toLowerCase();
      const matched = pool
        .filter(item => (item.title || '').toLowerCase().includes(ql))
        .map(item => ({
          tmdbId: item.tmdbId || null,
          mediaType: item.type === 'show' ? 'tv' : 'movie',
          title: item.title,
          year: item.year || null,
          overview: item.summary || '',
          posterUrl: item.thumb
            ? `/api/poster?path=${encodeURIComponent(item.thumb)}`
            : (item.source !== 'jellyfin' && item.ratingKey ? `/api/poster?path=${encodeURIComponent(`/library/metadata/${item.ratingKey}/thumb`)}` : null),
          voteAverage: 0,
          inLibrary: true,
          ratingKey: item.ratingKey,
          ...mediaLinks(item),
          isInWatchlist: watchlistKeys.has(item.ratingKey),
          isWatched: watchedKeys.has(item.ratingKey),
          isRequested: false,
        }));
      return res.json({ results: matched, total: matched.length, pages: 1, page: 1, query: q, availableContentRatings: [], availableGenres: [] });
    } catch (err) {
      console.error('search error:', err);
      return res.status(500).json({ error: 'Search failed: ' + err.message });
    }
  }

  try {
    const { id: userId } = req.session.plexUser;
    const isGenreSearch = !!genre;
    const userPrefs = db.getUserPreferences(userId);
    const userLanguage = userPrefs?.language || null;
    const userRegion = userPrefs?.region || null;

    // Library items for cross-referencing
    const libraryIndex = await libraryIndexFor(req);
    const watchlistKeys = new Set(db.getWatchlistFromDb(userId));
    const watchedKeys = db.getWatchedKeysFromDb(String(userId));
    const requestedIds = db.getAllRequestedTmdbIds();

    // The genre pool holds both media types; the Movies/TV tab slices it below.
    const poolKey = isGenreSearch
      ? `g:${genre.toLowerCase()}:${userLanguage || ''}:${userRegion || ''}`
      : `q:${q.toLowerCase()}:${userLanguage || ''}:${userRegion || ''}`;

    let poolEntry = getSearchPool(poolKey);
    let externalResults = poolEntry ? poolEntry.items : null;

    if (!externalResults) {
      let poolPending = [];
      if (isGenreSearch) {
        const startedAt = Date.now();
        const langOpt = { originalLanguage: userLanguage };
        const cachedMovies = db.getItemsByGenre('movie', genre, langOpt);
        const cachedTV = db.getItemsByGenre('tv', genre, langOpt);

        if (cachedMovies.length > 0 || cachedTV.length > 0) {
          externalResults = [...cachedMovies, ...cachedTV];
          console.log(`[search] Genre "${genre}": ${cachedMovies.length} movies + ${cachedTV.length} tv from db cache (${Date.now() - startedAt}ms)`);
        } else {
          // Nothing cached yet (fresh install): seed from TMDB discover, both
          // media types, so the Movies and TV tabs each have something.
          const MAX_CANDIDATE_PAGES = 5;
          const discoverOpts = {};
          if (userRegion) discoverOpts.region = userRegion;
          if (userLanguage) discoverOpts.language = userLanguage;
          const candidatesFor = async (fetchType) => {
            const found = [];
            for (let p = 1; p <= MAX_CANDIDATE_PAGES; p++) {
              const pageResults = await tmdbService.discoverByGenreName(genre, fetchType, p, { includeAdult: true, ...discoverOpts });
              if (!pageResults.length) break;
              found.push(...pageResults);
            }
            return found;
          };
          const allCandidates = (await Promise.all(['movie', 'tv'].map(candidatesFor))).flat();
          const enriched = await tmdbService.batchGetDetails(
            allCandidates.map(r => ({ tmdbId: r.tmdbId, mediaType: r.mediaType }))
          );
          externalResults = enriched.filter(item => item !== null);
          if (userLanguage) {
            externalResults = externalResults.filter(item => item.originalLanguage === userLanguage);
          }
        }
      } else {
        const startedAt = Date.now();
        // Start Sonarr's TVDB lookup immediately so it overlaps the TMDB
        // fetches below instead of adding its latency on top. Only for text
        // search, only when YouTube requests are enabled, always failure-tolerant.
        const conn = db.getConnectionSettings();
        const sonarrLookupPromise = (conn.youtubeEnabled && conn.sonarrEnabled && conn.sonarrUrl && conn.sonarrApiKey)
          ? fetch(
              `${conn.sonarrUrl.replace(/\/$/, '')}/api/v3/series/lookup?term=${encodeURIComponent(q)}`,
              { headers: { 'X-Api-Key': conn.sonarrApiKey }, signal: AbortSignal.timeout(8000) }
            )
              .then(r => (r.ok ? r.json() : []))
              .catch(e => { logger.warn('sonarr lookup merge failed:', e.message); return []; })
          : null;

        const searchPage = (p) => tmdbService.tmdbFetchPublic(
          `/search/multi?query=${encodeURIComponent(q)}&page=${p}&include_adult=false`
        );
        const pageItemsOf = (json) => (json?.results || []).filter(searchCandidates.isTitle);

        // Page 1 tells us how many pages exist; the rest fetch in parallel.
        const firstPage = await searchPage(1);
        const allMatches = pageItemsOf(firstPage);
        const totalPages = Math.min(firstPage?.total_pages || 1, TEXT_SEARCH_MAX_TMDB_PAGES);
        if (allMatches.length && totalPages > 1) {
          const restPages = await Promise.all(
            Array.from({ length: totalPages - 1 }, (_, i) => searchPage(i + 2))
          );
          for (const json of restPages) allMatches.push(...pageItemsOf(json));
        }

        // Answer from what's on hand: cached TMDB details where we have them,
        // lightweight entries from the search payload otherwise. Missing
        // details are fetched after the response goes out (kickEnrichment) —
        // previously every candidate was enriched first, which cost seconds
        // whenever a query surfaced titles not yet in the cache.
        const built = searchCandidates.buildPool(allMatches, db.getTmdbCache);
        externalResults = built.pool;
        poolPending = built.pending;

        // Merge Sonarr's TVDB lookup so shows absent from TMDB (YouTube web
        // series, mostly) are still findable — but don't let a slow Skyhook
        // proxy hold the page: past the budget, merge whenever it lands.
        if (sonarrLookupPromise) {
          const pool = externalResults;
          const lookup = await withTimeout(sonarrLookupPromise, SONARR_LOOKUP_BUDGET_MS - (Date.now() - startedAt));
          if (lookup) {
            searchCandidates.mergeSonarrLookup(pool, lookup);
          } else {
            sonarrLookupPromise
              .then(late => { if (Array.isArray(late) && late.length) searchCandidates.mergeSonarrLookup(pool, late); })
              .catch(() => {});
          }
        }
      }

      poolEntry = setSearchPool(poolKey, externalResults, poolPending);
    } else {
      console.log(`[search] pool cache hit "${poolKey}" (${externalResults.length} items)`);
    }
    kickEnrichment(poolEntry);

    // Common path: enrich, filter, paginate (works for both genre and text search)
    // For genre search we historically hide items already in library; preserve that
    // (titles held only in libraries the user can't access count as in the library:
    // they can't be requested either). Text search keeps in-library items so users
    // can find what they own.
    const isRestricted = (item) => libraryIndex.restricted(item.tmdbId, item.tvdbId, item.mediaType);
    const visiblePool = isGenreSearch
      ? externalResults.filter(item => !libraryIndex.lookup(item.tmdbId, item.tvdbId, item.mediaType) && !isRestricted(item))
      : externalResults;

    let filteredPool = applySearchFilters(visiblePool, filterOpts);
    const { availableContentRatings, availableGenres } = computeAvailable(visiblePool);

    // Per-type totals of everything matching the filters, so the Movies/TV
    // tabs can show accurate counts without the client holding the whole set.
    const counts = { all: filteredPool.length, movie: 0, tv: 0 };
    for (const item of filteredPool) {
      if (item.mediaType === 'tv') counts.tv++;
      else counts.movie++;
    }
    if (type !== 'all') filteredPool = filteredPool.filter(item => item.mediaType === type);

    // Sort by popularity (fallback voteAverage) so highest-signal items lead.
    filteredPool.sort((a, b) => (b.popularity || 0) - (a.popularity || 0) || (b.voteAverage || 0) - (a.voteAverage || 0));

    // Always paginated. A genre used to ship its whole pool (thousands of
    // titles) so the tabs could be sliced client-side; the counts above cover
    // that now, and the page only carries what is about to be drawn.
    const total = filteredPool.length;
    const pages = Math.max(1, Math.ceil(total / SEARCH_PAGE_SIZE));
    const pageItems = filteredPool.slice((page - 1) * SEARCH_PAGE_SIZE, page * SEARCH_PAGE_SIZE);

    const results = pageItems.map(item => {
      const libItem = libraryIndex.lookup(item.tmdbId, item.tvdbId, item.mediaType);
      const inLibrary = isGenreSearch ? false : !!libItem;
      // In a library the user can't access: no ratingKey, links or watch flags
      const restricted = !libItem && isRestricted(item);
      const requestKey = item.tmdbId
        ? `${item.tmdbId}:${item.mediaType}`
        : `tvdb:${item.tvdbId}:${item.mediaType}`;
      return {
        tmdbId: item.tmdbId,
        tvdbId: item.tvdbId || null,
        source: item.source || 'tmdb',
        seasons: item.seasons || undefined,
        mediaType: item.mediaType,
        title: item.title,
        year: item.year,
        releaseDate: item.releaseDate || null,
        overview: item.overview || '',
        posterUrl: item.posterUrl,
        backdropUrl: item.backdropUrl || null,
        voteAverage: item.voteAverage || 0,
        genres: item.genres || [],
        contentRating: item.contentRating || null,
        // false while the TMDB details pass is still pending for this title;
        // the detail modal fetches credits/studio itself in that case.
        enriched: item.enriched !== false,
        inLibrary,
        ...restrictedFlag(restricted),
        ratingKey: inLibrary ? libItem.ratingKey : null,
        ...mediaLinks(inLibrary ? libItem : null),
        isInWatchlist: inLibrary ? watchlistKeys.has(libItem.ratingKey) : false,
        isWatched: inLibrary ? watchedKeys.has(libItem.ratingKey) : false,
        isRequested: !inLibrary && !restricted && requestedIds.has(requestKey),
      };
    });

    res.json({
      results,
      total,
      pages,
      page,
      query: isGenreSearch ? genre : q,
      counts,
      availableContentRatings,
      availableGenres,
    });
  } catch (err) {
    console.error('search error:', err);
    res.status(500).json({ error: 'Search failed: ' + err.message });
  }
});

// ── "More Like This" ──────────────────────────────────────────────────────────
// GET /api/search/similar?tmdbId=X&type=movie|tv&hideLibrary=false
// Returns up to 20 similar items (cross-type) based on TMDB similarity + local
// metadata overlap.  Enforces request permission and hide-in-library filters.
router.get('/search/similar', async (req, res) => {
  const { tmdbId, type, hideLibrary } = req.query;
  if (!tmdbId || !['movie', 'tv'].includes(type)) {
    return res.status(400).json({ error: 'tmdbId and type are required' });
  }
  if (!/^\d+$/.test(String(tmdbId))) {
    return res.status(400).json({ error: 'Invalid tmdbId' });
  }
  const numericTmdbId = Number(tmdbId);
  const hideLib = hideLibrary === 'true';
  const { id: userId } = req.session.plexUser;
  const discoverEnabled = db.isDiscoverEnabled();
  const requestedIds = db.getAllRequestedTmdbIds();
  const dismissedKeys = db.getDismissals(userId);

  try {
    // Library items for cross-referencing inLibrary status
    const libraryIndex = await libraryIndexFor(req);
    const watchedKeys = db.getWatchedKeysFromDb(String(userId));
    const watchlistKeys = new Set(db.getWatchlistFromDb(userId));

    // Helper to build a result item from a TMDB-enriched candidate
    function buildResult(candidate) {
      const libItem = libraryIndex.lookup(candidate.tmdbId, null, candidate.mediaType);
      // Held only in a library the user can't access: hidden with the library
      const restricted = !libItem && libraryIndex.restricted(candidate.tmdbId, null, candidate.mediaType);
      if (hideLib && (libItem || restricted)) return null;
      if (!discoverEnabled && !libItem) return null;
      return {
        tmdbId: candidate.tmdbId,
        mediaType: candidate.mediaType,
        title: candidate.title,
        year: candidate.year || null,
        releaseDate: candidate.releaseDate || null,
        overview: candidate.overview || '',
        posterUrl: candidate.posterUrl,
        voteAverage: candidate.voteAverage || 0,
        genres: candidate.genres || [],
        contentRating: candidate.contentRating || null,
        inLibrary: !!libItem,
        ...restrictedFlag(restricted),
        ratingKey: libItem?.ratingKey || null,
        ...mediaLinks(libItem),
        isInWatchlist: libItem ? watchlistKeys.has(libItem.ratingKey) : false,
        isWatched: libItem ? watchedKeys.has(libItem.ratingKey) : false,
        isRequested: !libItem && !restricted && requestedIds.has(`${candidate.tmdbId}:${candidate.mediaType}`),
        _popularity: candidate.popularity || 0,
        _rank: candidate._rank ?? 9999,
      };
    }

    // ── TMDB path ──────────────────────────────────────────────────────────
    if (db.hasTmdbKey()) {
      // Get source item details (for title)
      const sourceDetails = await tmdbService.getItemDetails(numericTmdbId, type).catch(() => null);
      if (!sourceDetails) {
        return res.json({ sourceTitle: null, similar: [] });
      }

      const sourceTitle = sourceDetails.title;
      const allCandidates = [];
      const seenKeys = new Set();
      seenKeys.add(`${numericTmdbId}:${type}`); // exclude the source item itself

      // Use /recommendations (3 pages) as the candidate pool.
      // /similar is intentionally excluded: it uses naive genre/keyword bag-matching and
      // consistently returns unrelated content. /recommendations is editorially curated
      // and produces meaningfully related results.
      const fetches = [
        tmdbService.getRecommendations(numericTmdbId, type, 1).catch(() => []),
        tmdbService.getRecommendations(numericTmdbId, type, 2).catch(() => []),
        tmdbService.getRecommendations(numericTmdbId, type, 3).catch(() => []),
      ];
      const [recs1, recs2, recs3] = await Promise.all(fetches);
      const raw = [...recs1, ...recs2, ...recs3];

      // Deduplicate by (tmdbId, mediaType) — movies and TV share the same integer space
      for (const r of raw) {
        const key = `${r.tmdbId}:${r.mediaType}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        allCandidates.push(r);
      }

      // Enrich from cache (fast — most items already cached from pool builds);
      // uncached ones are fetched together through the bounded worker pool
      // rather than one at a time. Preserve insertion rank so TMDB's relevance
      // ordering (recs p1 > p2 > p3) is not destroyed by a raw popularity re-sort later.
      const uncached = allCandidates.filter(c => !db.getTmdbCache(c.tmdbId, c.mediaType));
      if (uncached.length > 0) {
        await tmdbService.batchGetDetails(uncached.map(c => ({ tmdbId: c.tmdbId, mediaType: c.mediaType })));
      }
      const enriched = [];
      for (let i = 0; i < allCandidates.length; i++) {
        const c = allCandidates[i];
        const details = db.getTmdbCache(c.tmdbId, c.mediaType);
        if (details) enriched.push({ ...details, _rank: i });
      }

      // Content-safety filter: block Kids TV (10762) and Reality/Talk (10764, 10767)
      // from appearing in results unless the source item is itself in that category.
      const KIDS_TV_GENRE_ID = 10762;
      const REALITY_GENRE_IDS = new Set([10764, 10767]);
      const sourceGenreIdSet = new Set(sourceDetails.genreIds || []);
      const sourceIsKidsTV = sourceGenreIdSet.has(KIDS_TV_GENRE_ID);
      const sourceIsReality = [...sourceGenreIdSet].some(id => REALITY_GENRE_IDS.has(id));

      const safeEnriched = enriched.filter(candidate => {
        const candIds = new Set(candidate.genreIds || []);
        if (candIds.has(KIDS_TV_GENRE_ID) !== sourceIsKidsTV) return false;
        const candIsReality = [...candIds].some(id => REALITY_GENRE_IDS.has(id));
        if (candIsReality !== sourceIsReality) return false;
        return true;
      });

      // Local metadata scoring: rerank TMDB recommendations by verified metadata overlap.
      // TMDB ordering is used as a tiebreaker, so items TMDB rates highly but with
      // no local overlap still appear — but items with strong overlap float to the top.
      function computeLocalScore(src, cand) {
        let s = 0;
        // Franchise / collection match (strongest signal)
        if (src.collection && cand.collection && src.collection === cand.collection) s += 50;
        // Director / creator overlap
        const srcDirs = new Set(src.directors || []);
        for (const d of (cand.directors || [])) if (srcDirs.has(d)) s += 20;
        // Top-5 cast overlap (avoid minor-role noise)
        const srcCast = new Set((src.cast || []).slice(0, 5));
        for (const a of (cand.cast || []).slice(0, 5)) if (srcCast.has(a)) s += 8;
        // Genre overlap: primary genre (index 0) worth more than secondary
        const candGids = new Set(cand.genreIds || []);
        (src.genreIds || []).forEach((id, i) => { if (candGids.has(id)) s += i === 0 ? 10 : 5; });
        // Keyword / theme overlap
        const srcKws = new Set(src.keywords || []);
        for (const kw of (cand.keywords || [])) if (srcKws.has(kw)) s += 2;
        // Same original language
        if (src.originalLanguage && src.originalLanguage === cand.originalLanguage) s += 3;
        return s;
      }

      // Sort: local metadata score first, TMDB position as tiebreaker, popularity last
      const scoredEnriched = safeEnriched.map(c => ({ ...c, _localScore: computeLocalScore(sourceDetails, c) }));
      scoredEnriched.sort((a, b) => b._localScore - a._localScore || a._rank - b._rank || b.popularity - a.popularity);

      const results = scoredEnriched
        .map(buildResult)
        .filter(Boolean)
        .filter(item => !dismissedKeys.has(item.ratingKey))
        .slice(0, 20)
        .map(item => {
          delete item._popularity;
          delete item._rank;
          return item;
        });

      return res.json({ sourceTitle, similar: results });
    }

    // ── No-TMDB fallback: local metadata-based scoring ─────────────────────
    // Look up source item from cache
    const sourceCached = db.getTmdbCache(numericTmdbId, type);
    if (!sourceCached) {
      return res.json({ sourceTitle: null, similar: [] });
    }

    const sourceGenres = new Set(sourceCached.genres || []);
    const sourceCast = new Set(sourceCached.cast || []);
    const sourceDirectors = new Set(sourceCached.directors || []);
    const sourceStudio = sourceCached.studio ? new Set(sourceCached.studio.split(',').map(s => s.trim())) : new Set();
    const sourceKeywords = sourceCached.keywords || [];

    // Get all cached TMDB items (both movie and TV)
    const allCached = db.getAllTmdbCacheItems();

    // Score each candidate by overlap
    const FALLBACK_THRESHOLD = 12; // raised from 5: 2 genres alone (6 pts) no longer qualifies
    const sourceIsKidsTV = (sourceCached.genreIds || []).includes(10762);
    const scored = [];
    for (const item of allCached) {
      if (item.tmdbId === numericTmdbId) continue;
      let score = 0;

      for (const g of (item.genres || [])) if (sourceGenres.has(g)) score += 3;

      // Limit cast to top 5 to avoid minor-role contamination
      for (const a of (item.cast || []).slice(0, 5)) if (sourceCast.has(a)) score += 5;

      for (const d of (item.directors || [])) if (sourceDirectors.has(d)) score += 8;
      if (item.studio) {
        for (const s of item.studio.split(',').map(x => x.trim())) {
          if (sourceStudio.has(s)) score += 4;
        }
      }
      for (const kw of (item.keywords || [])) {
        if (sourceKeywords.includes(kw)) score += 2;
      }

      // Same media type bonus
      if (item.mediaType === type) score += 3;

      // Heavy penalty for kids/adult mismatch
      const itemIsKidsTV = (item.genreIds || []).includes(10762);
      if (itemIsKidsTV !== sourceIsKidsTV) score -= 20;

      if (score < FALLBACK_THRESHOLD) continue;
      scored.push({ ...item, score, _popularity: item.popularity || 0 });
    }

    scored.sort((a, b) => b.score - a.score || b._popularity - a._popularity);

    const results = scored
      .slice(0, 20)
      .map(item => {
        delete item.score;
        return buildResult(item);
      })
      .filter(Boolean)
      .filter(item => !dismissedKeys.has(item.ratingKey))
      .map(item => {
        delete item._popularity;
        delete item._rank;
        return item;
      });

    return res.json({ sourceTitle: sourceCached.title, similar: results });

  } catch (err) {
    logger.error('search/similar error:', err.message);
    res.status(500).json({ error: 'Failed to fetch similar items' });
  }
});

// GET /api/search/person?personId=X&hideLibrary=false
// Returns movies/TV a person is credited on (cast or crew), enriched with local
// library/watchlist/request status — powers the "More with X" search browse.
router.get('/search/person', async (req, res) => {
  const { personId, hideLibrary } = req.query;
  if (!personId || !/^\d+$/.test(String(personId))) {
    return res.status(400).json({ error: 'Valid personId is required' });
  }
  if (!db.hasTmdbKey()) return res.json({ credits: [] });

  const hideLib = hideLibrary === 'true';
  const { id: userId } = req.session.plexUser;
  const discoverEnabled = db.isDiscoverEnabled();
  const requestedIds = db.getAllRequestedTmdbIds();
  const dismissedKeys = db.getDismissals(userId);

  try {
    const libraryIndex = await libraryIndexFor(req);
    const watchedKeys = db.getWatchedKeysFromDb(String(userId));
    const watchlistKeys = new Set(db.getWatchlistFromDb(userId));

    // Same shape as /search/similar so the cards render identically client-side.
    function buildResult(candidate) {
      const libItem = libraryIndex.lookup(candidate.tmdbId, null, candidate.mediaType);
      const restricted = !libItem && libraryIndex.restricted(candidate.tmdbId, null, candidate.mediaType);
      if (hideLib && (libItem || restricted)) return null;
      if (!discoverEnabled && !libItem) return null;
      return {
        tmdbId: candidate.tmdbId,
        mediaType: candidate.mediaType,
        title: candidate.title,
        year: candidate.year || null,
        releaseDate: candidate.releaseDate || null,
        overview: candidate.overview || '',
        posterUrl: candidate.posterUrl,
        voteAverage: candidate.voteAverage || 0,
        genres: candidate.genres || [],
        contentRating: candidate.contentRating || null,
        inLibrary: !!libItem,
        ...restrictedFlag(restricted),
        ratingKey: libItem?.ratingKey || null,
        ...mediaLinks(libItem),
        isInWatchlist: libItem ? watchlistKeys.has(libItem.ratingKey) : false,
        isWatched: libItem ? watchedKeys.has(libItem.ratingKey) : false,
        isRequested: !libItem && !restricted && requestedIds.has(`${candidate.tmdbId}:${candidate.mediaType}`),
      };
    }

    const candidates = await tmdbService.getPersonCombinedCredits(Number(personId));
    const credits = candidates
      .map(buildResult)
      .filter(Boolean)
      .filter(item => !item.ratingKey || !dismissedKeys.has(item.ratingKey))
      .slice(0, 40);

    return res.json({ credits });
  } catch (err) {
    logger.error('search/person error:', err.message);
    res.status(500).json({ error: 'Failed to fetch person credits' });
  }
});

// ── Explore (external content) recommendations ────────────────────────────────

// GET /api/explore/services — which request services are enabled
router.get('/explore/services', (req, res) => {
  const c = db.getConnectionSettings();
  const hasOverseerr = c.overseerrEnabled && !!c.overseerrUrl;
  const hasRadarr    = c.radarrEnabled    && !!c.radarrUrl;
  const hasSonarr    = c.sonarrEnabled    && !!c.sonarrUrl;
  const hasRiven     = c.rivenEnabled && !!c.rivenUrl;
  // The admin chooses the default request app in Admin → Connections ('overseerr' | 'riven' | 'direct').
  // Honor that choice — the client resolves it to a concrete service for the media type and falls back
  // if it isn't available. DUMB pull-vs-push is only a delivery mode and must NOT override the default.
  // Surface the default only when ≥2 request "sides" exist (mirrors when the admin selector is shown).
  const sideCount = [hasOverseerr, hasRiven, hasRadarr || hasSonarr].filter(Boolean).length;
  const defaultService = sideCount >= 2 ? (c.defaultRequestService || 'overseerr') : null;
  const directRequestAccess = db.getDirectRequestAccess();
  // Whether this session may pick Radarr/Sonarr as an alternate app (enforced
  // server-side by requestPolicy.checkServiceAccess)
  const directAllowed = directRequestAccess !== '1' || requestPolicy.isPrivilegedSession(req.session);
  const tuberr = c.youtubeEnabled && hasSonarr && !!c.tuberrUrl && !!c.tuberrApiKey;
  res.json({ overseerr: hasOverseerr, radarr: hasRadarr, sonarr: hasSonarr, riven: hasRiven, tuberr, defaultService, directRequestAccess, directAllowed });
});

// GET /api/tuberr/channels?q= — channel suggestions for the YouTube downloader
// picker in the request modal (session-authed; requesters need it, not just admins)
router.get('/tuberr/channels', async (req, res) => {
  const c = db.getConnectionSettings();
  if (!c.youtubeEnabled) return res.status(403).json({ error: 'YouTube requests not enabled' });
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    const tuberrService = require('../services/tuberr');
    res.json(await tuberrService.searchChannels(q));
  } catch (e) {
    logger.warn('tuberr/channels error:', e.message);
    res.status(502).json({ error: e.message });
  }
});

// GET /api/explore/recommendations
router.get('/explore/recommendations', async (req, res) => {
  if (!db.isDiscoverEnabled()) {
    return res.status(403).json({ error: 'Discover feature not enabled' });
  }
  if (!db.hasTmdbKey()) {
    return res.status(503).json({ error: 'no_tmdb_key', message: 'TMDB API key not configured. Add one in Admin → Connections.' });
  }
  try {
    const { id: userId, token: userToken } = req.session.plexUser;
    const mature = req.query.mature === 'true';
    const hideRequested = req.query.hideRequested === 'true';
    const data = await discoverRecommender.getDiscoverRecommendations(userId, userToken, { mature, hideRequested, access: req.libraryAccess });
    // Score breakdowns are admin-only debugging output (?debug=1)
    const showDebug = req.query.debug === '1' && !!(req.session.isAdmin || req.session.isPlexAdminUser);
    if (!showDebug && data && typeof data === 'object') {
      for (const key of Object.keys(data)) {
        if (Array.isArray(data[key])) {
          data[key] = data[key].map(({ breakdown: _breakdown, ...rest }) => rest);
        }
      }
    }
    res.json(data);
  } catch (err) {
    logger.error('explore/recommendations error:', err.message);
    res.status(500).json({ error: 'Failed to fetch discover recommendations' });
  }
});

// POST /api/explore/dismiss — body: { tmdbId, mediaType }
router.post('/explore/dismiss', (req, res) => {
  const { tmdbId, mediaType } = req.body;
  if (!tmdbId || !mediaType) return res.status(400).json({ error: 'tmdbId and mediaType required' });
  if (!['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid mediaType' });
  if (!/^\d+$/.test(String(tmdbId))) return res.status(400).json({ error: 'Invalid tmdbId' });

  const { id: userId } = req.session.plexUser;
  db.addExploreDismissal(userId, tmdbId, mediaType);
  // Explore dismissals feed the affinity model now — rebuild both profiles.
  // Discover rebuilds happen in the background, so UX is unaffected.
  try { recommender.invalidateUserCache(userId); } catch {}
  try { discoverRecommender.invalidateUserCache(userId); } catch {}
  res.json({ success: true });
});

// POST /api/explore/follow — "notify me when available" for already-requested items
// Attaches a follower row (is_follow) to someone's live pending/approved request
// so this user also gets the fulfillment notification. A follower acquires
// nothing: no submission, no quota, never listed to pull-mode consumers. Titles
// nobody has an active request for can't be followed (409) — request them.
router.post('/explore/follow', async (req, res) => {
  if (!db.isDiscoverEnabled()) return res.status(403).json({ error: 'Discover not enabled' });
  const { tmdbId, mediaType, title } = req.body;
  if (!tmdbId || !mediaType) return res.status(400).json({ error: 'tmdbId and mediaType required' });
  if (!['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid mediaType' });
  if (!/^\d+$/.test(String(tmdbId))) return res.status(400).json({ error: 'Invalid tmdbId' });
  const { id: userId } = req.session.plexUser;
  try {
    // No Notify Me for a title held only in a library this user can't access
    requestPolicy.checkLibraryAccess({ userId, access: req.libraryAccess, tmdbId: Number(tmdbId), mediaType });
    const result = requestPolicy.followRequest({ userId, tmdbId: Number(tmdbId), mediaType, title });
    if (result.alreadyFollowing) return res.json({ success: true, alreadyFollowing: true });
    logger.info(`Follow created: user=${userId} tmdbId=${tmdbId} type=${mediaType} follows request #${result.followsRequestId}`);
    res.json({ success: true });
  } catch (err) {
    if (err instanceof requestPolicy.RequestError) return res.status(err.status).json({ error: err.message, ...err.extra });
    logger.error('explore/follow error:', err.message);
    res.status(500).json({ error: 'Failed to follow' });
  }
});

// ── Reusable request submission function ─────────────────────────────────────

async function submitRequestToService(requestData) {
  const { tmdbId, mediaType, title, service, seasons, downloader, youtube } = requestData;
  const c = db.getConnectionSettings();

  if (service === 'overseerr') {
    if (!c.overseerrEnabled || !c.overseerrUrl || !c.overseerrApiKey) {
      throw new Error('Overseerr not configured');
    }
    let agentUserId = null;
    try {
      agentUserId = await overseerrService.getOrCreateAgentUserId(c.overseerrUrl, c.overseerrApiKey);
    } catch (e) {
      console.warn('[overseerr] Could not resolve agent user, falling back to admin:', e.message);
    }
    const r = await fetch(`${c.overseerrUrl.replace(/\/$/, '')}/api/v1/request`, {
      method: 'POST',
      headers: {
        'X-Api-Key': c.overseerrApiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        mediaType,
        mediaId: Number(tmdbId),
        ...(agentUserId ? { userId: agentUserId } : {}),
        ...(mediaType === 'tv' ? { seasons: (Array.isArray(seasons) && seasons.length > 0) ? seasons.map(Number) : 'all' } : {}),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const body = await r.text();
      throw new Error(`Overseerr error: ${body}`);
    }
  } else if (service === 'radarr') {
    if (!c.radarrEnabled || !c.radarrUrl || !c.radarrApiKey) {
      throw new Error('Radarr not configured');
    }
    const [profilesRes, foldersRes] = await Promise.all([
      fetch(`${c.radarrUrl.replace(/\/$/, '')}/api/v3/qualityprofile`, {
        headers: { 'X-Api-Key': c.radarrApiKey }, signal: AbortSignal.timeout(8000),
      }),
      fetch(`${c.radarrUrl.replace(/\/$/, '')}/api/v3/rootfolder`, {
        headers: { 'X-Api-Key': c.radarrApiKey }, signal: AbortSignal.timeout(8000),
      }),
    ]);
    const profiles = await profilesRes.json();
    const folders = await foldersRes.json();
    const savedProfileId = Number(db.getSetting('radarr_quality_profile_id', '')) || null;
    const qualityProfileId = (savedProfileId && profiles.some(p => p.id === savedProfileId))
      ? savedProfileId
      : profiles[0]?.id;
    const rootFolderPath = folders[0]?.path;
    if (!qualityProfileId || !rootFolderPath) {
      throw new Error('Could not determine Radarr quality profile or root folder');
    }
    const r = await fetch(`${c.radarrUrl.replace(/\/$/, '')}/api/v3/movie`, {
      method: 'POST',
      headers: { 'X-Api-Key': c.radarrApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tmdbId: Number(tmdbId),
        title: title || '',
        qualityProfileId,
        rootFolderPath,
        monitored: true,
        addOptions: { searchForMovie: true },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const body = await r.text();
      throw new Error(`Radarr error: ${body}`);
    }
  } else if (service === 'sonarr') {
    if (!c.sonarrEnabled || !c.sonarrUrl || !c.sonarrApiKey) {
      throw new Error('Sonarr not configured');
    }
    const sonarrFetch = (path, opts = {}) => fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3${path}`, {
      headers: { 'X-Api-Key': c.sonarrApiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      ...opts,
    });
    const [profilesRes, foldersRes, langRes] = await Promise.all([
      fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/qualityprofile`, {
        headers: { 'X-Api-Key': c.sonarrApiKey }, signal: AbortSignal.timeout(8000),
      }),
      fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/rootfolder`, {
        headers: { 'X-Api-Key': c.sonarrApiKey }, signal: AbortSignal.timeout(8000),
      }),
      fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/languageprofile`, {
        headers: { 'X-Api-Key': c.sonarrApiKey }, signal: AbortSignal.timeout(8000),
      }).catch(() => ({ json: () => ([]) })),
    ]);
    const profiles = await profilesRes.json();
    const folders = await foldersRes.json();
    const langs = langRes.ok ? await langRes.json() : [];
    const savedSonarrProfileId = Number(db.getSetting('sonarr_quality_profile_id', '')) || null;
    const qualityProfileId = (savedSonarrProfileId && profiles.some(p => p.id === savedSonarrProfileId))
      ? savedSonarrProfileId
      : profiles[0]?.id;
    // Optional: admins with a dedicated YouTube library (e.g. /NAS/YT Videos) can
    // route YouTube-downloader series there via youtube_root_folder. Unset (the
    // default) means YouTube series use the same root folder as every other show.
    let rootFolderPath = folders[0]?.path;
    if (downloader === 'youtube' && c.youtubeRootFolder) {
      const ytFolder = folders.find(f => f.path === c.youtubeRootFolder);
      if (ytFolder) rootFolderPath = ytFolder.path;
      else logger.warn(`YouTube root folder "${c.youtubeRootFolder}" not found in Sonarr — using default`);
    }
    const languageProfileId = langs[0]?.id || 1;
    if (!qualityProfileId || !rootFolderPath) {
      throw new Error('Could not determine Sonarr quality profile or root folder');
    }
    // TVDB-sourced items (YouTube shows found via Sonarr lookup) carry the id directly;
    // TMDB items still resolve through external_ids
    let tvdbId = Number(requestData.tvdbId) || null;
    if (!tvdbId && tmdbId) {
      const externalIds = await tmdbService.tmdbFetchPublic(`/tv/${tmdbId}/external_ids`).catch(() => ({}));
      tvdbId = externalIds?.tvdb_id;
    }
    if (!tvdbId && downloader === 'youtube' && title) {
      // YouTube web series are often found via TMDB but TMDB carries no TVDB
      // cross-reference. Ask Sonarr's lookup, but only accept an EXACT title
      // match — its fuzzy search returns unrelated shows for obscure titles
      // (e.g. "Half in the Bag" → "What's In My Bag?"), and silently adding the
      // wrong series is far worse than a clear error.
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const lookup = await fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/series/lookup?term=${encodeURIComponent(title)}`, {
        headers: { 'X-Api-Key': c.sonarrApiKey }, signal: AbortSignal.timeout(8000),
      }).then(r => (r.ok ? r.json() : [])).catch(() => []);
      const exact = lookup.find(s => s.tvdbId && norm(s.title) === norm(title));
      tvdbId = exact?.tvdbId || null;
    }
    if (!tvdbId) {
      throw new Error('Could not resolve TVDB ID for this show. TMDB may not have a TVDB mapping yet.');
    }

    // YouTube downloader routing: the yt tag confines the series to the Tuberr
    // indexer + download client configured with that tag in Sonarr
    let ytTagId = null;
    if (downloader === 'youtube') {
      const tags = await (await sonarrFetch('/tag')).json();
      ytTagId = tags.find(t => t.label === 'yt')?.id;
      if (!ytTagId) {
        const created = await (await sonarrFetch('/tag', { method: 'POST', body: JSON.stringify({ label: 'yt' }) })).json();
        ytTagId = created.id;
      }
    }
    // A season selection must reach Sonarr as an explicit per-season monitor
    // list. Without it a new series would be added monitoring (and
    // downloading) every season, so a failed lookup never adds the series —
    // it can only update one Sonarr already has (below).
    const selection = Array.isArray(seasons) && seasons.length > 0;
    let seasonsPayload = undefined;
    let lookupError = null;
    if (selection) {
      try {
        const lookupRes = await fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/series/lookup?term=tvdb:${tvdbId}`, {
          headers: { 'X-Api-Key': c.sonarrApiKey },
          signal: AbortSignal.timeout(8000),
        });
        if (!lookupRes.ok) throw new Error(`HTTP ${lookupRes.status}`);
        const lookupData = await lookupRes.json();
        const seriesInfo = Array.isArray(lookupData) ? lookupData[0] : null;
        if (!Array.isArray(seriesInfo?.seasons)) throw new Error('no season list returned');
        const selectedNums = new Set(seasons.map(Number));
        seasonsPayload = seriesInfo.seasons.map(s => ({
          ...s,
          monitored: selectedNums.has(s.seasonNumber),
        }));
      } catch (e) {
        lookupError = e;
      }
    }

    const sonarrBody = {
      tvdbId,
      title: title || '',
      qualityProfileId,
      languageProfileId,
      rootFolderPath,
      monitored: true,
      addOptions: { searchForMissingEpisodes: true },
    };
    if (seasonsPayload) sonarrBody.seasons = seasonsPayload;
    if (ytTagId) sonarrBody.tags = [ytTagId];

    const r = lookupError ? null : await fetch(`${c.sonarrUrl.replace(/\/$/, '')}/api/v3/series`, {
      method: 'POST',
      headers: { 'X-Api-Key': c.sonarrApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(sonarrBody),
      signal: AbortSignal.timeout(10000),
    });
    let sonarrSeries = null;
    if (r && r.ok) {
      sonarrSeries = await r.json().catch(() => null);
    } else {
      const body = r ? await r.text() : null;
      // Sonarr rejects adding a series it already has. That's the normal case
      // for "request missing seasons" on a library show (and for YouTube
      // re-routes): monitor the requested seasons on the existing entry and
      // kick off a search instead of failing the request.
      const existing = await sonarrFetch(`/series?tvdbId=${tvdbId}`)
        .then(x => (x.ok ? x.json() : []))
        .catch(() => []);
      sonarrSeries = existing[0] || null;
      if (!sonarrSeries) {
        throw new Error(lookupError
          ? `Sonarr season lookup failed (${lookupError.message}); not adding the series without the selected seasons`
          : `Sonarr error: ${body}`);
      }

      const selected = (Array.isArray(seasons) && seasons.length > 0) ? new Set(seasons.map(Number)) : null;
      const updated = {
        ...sonarrSeries,
        monitored: true,
        seasons: (sonarrSeries.seasons || []).map(s => ({
          ...s,
          monitored: s.monitored || (selected ? selected.has(s.seasonNumber) : s.seasonNumber > 0),
        })),
      };
      if (ytTagId && !(updated.tags || []).includes(ytTagId)) updated.tags = [...(updated.tags || []), ytTagId];
      const put = await sonarrFetch(`/series/${sonarrSeries.id}`, {
        method: 'PUT', body: JSON.stringify(updated), signal: AbortSignal.timeout(10000),
      });
      if (!put.ok) throw new Error(`Sonarr error: ${await put.text().catch(() => put.status)}`);
      sonarrSeries = await put.json().catch(() => updated);

      const commands = selected
        ? [...selected].map(n => ({ name: 'SeasonSearch', seriesId: sonarrSeries.id, seasonNumber: n }))
        : [{ name: 'SeriesSearch', seriesId: sonarrSeries.id }];
      // The search is the acquisition here (the series was already added), so
      // a rejected command fails the submission instead of reporting success.
      for (const cmd of commands) {
        let cmdRes;
        try {
          cmdRes = await sonarrFetch('/command', { method: 'POST', body: JSON.stringify(cmd) });
        } catch (e) {
          throw new Error(`Sonarr ${cmd.name} failed for series ${sonarrSeries.id}: ${e.message}`);
        }
        if (!cmdRes.ok) {
          const detail = await cmdRes.text().catch(() => '');
          throw new Error(`Sonarr ${cmd.name} failed for series ${sonarrSeries.id}: HTTP ${cmdRes.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`);
        }
      }
      logger.info(`Sonarr already had tvdb=${tvdbId}; monitored ${selected ? [...selected].join(',') : 'all'} season(s) and queued a search`);
    }

    // Create the Tuberr series↔channel mapping so episodes can be matched and
    // grabbed. A failure here must not roll back the Sonarr add — the mapping
    // can be created later from the admin review UI.
    if (downloader === 'youtube') {
      try {
        const tuberrService = require('../services/tuberr');
        await tuberrService.createMapping({
          tvdbId,
          title: title || sonarrSeries?.title || '',
          channelId: youtube?.channelId || null,
          channelTitle: youtube?.channelTitle || null,
          playlistIds: youtube?.playlistIds || [],
          sonarrSeriesId: sonarrSeries?.id || null,
        });
      } catch (e) {
        logger.warn(`Tuberr mapping creation failed (Sonarr add succeeded): tvdb=${tvdbId} error=${e.message}`);
      }
    }
  } else if (service === 'riven') {
    // "Request missing seasons" on a show Riven already tracks: a repeat
    // request is a no-op for Riven (push or pull), so retry the incomplete
    // seasons directly. Unknown shows fall through to the normal paths.
    if (mediaType === 'tv' && Array.isArray(seasons) && seasons.length > 0) {
      const rivenClient = require('../services/rivenClient');
      if (rivenClient.isRivenEnabled() && rivenClient.getRivenApiKey()) {
        try {
          const retried = await rivenClient.retrySeasonsByTmdb({ tmdbId, seasons });
          if (retried) {
            logger.info(`[riven] ${retried.item.id} already tracked — retried ${retried.targets.map(t => t.label).join(', ') || 'nothing (requested seasons complete)'}`);
            return;
          }
        } catch (e) {
          logger.warn(`[riven] season retry failed for tmdbId=${tmdbId}: ${e.message}`);
        }
      }
    }
    // DUMB pull mode: skip the push — DUMB polls /api/v1/request?filter=approved instead
    if (['1', 'true'].includes(db.getSetting('riven_enabled', '0')) && db.getSetting('dumb_request_mode', 'pull') === 'pull') {
      logger.info(`[riven] DUMB pull mode active — skipping push for tmdbId=${tmdbId}`);
      return;
    }
    if (!c.rivenEnabled || !c.rivenUrl) {
      throw new Error('Riven requests not configured');
    }
    // Resolve API key — stored override or auto-read from DUMB settings.json
    const fs = require('fs');
    const RIVEN_SETTINGS_PATH = process.env.RIVEN_SETTINGS_PATH || '/opt/riven/settings.json';
    let rivenApiKey = c.rivenApiKey;
    if (!rivenApiKey) {
      try {
        const raw = fs.readFileSync(RIVEN_SETTINGS_PATH, 'utf8');
        rivenApiKey = JSON.parse(raw)?.api_key || '';
      } catch { /* fall through */ }
    }
    if (!rivenApiKey) throw new Error('Riven API key not configured');

    // Riven uses IMDB IDs — resolve from TMDB
    const apiKey = db.getSetting('tmdb_api_key', '') || process.env.TMDB_API_KEY || '';
    if (!apiKey) throw new Error('TMDB API key required to look up IMDB ID for Riven');
    const base = 'https://api.themoviedb.org/3';
    const extPath = mediaType === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}/external_ids`;
    const tmdbRes = await fetch(`${base}${extPath}?api_key=${apiKey}`, { signal: AbortSignal.timeout(10000) });
    if (!tmdbRes.ok) throw new Error(`TMDB lookup failed: ${tmdbRes.status}`);
    const tmdbData = await tmdbRes.json();
    const imdbId = tmdbData.imdb_id;
    if (!imdbId) throw new Error('Could not resolve IMDB ID for this title — TMDB may not have a mapping yet');

    const rivenBase = c.rivenUrl.replace(/\/$/, '');
    const r = await fetch(`${rivenBase}/api/v1/items/add?imdb_ids=${encodeURIComponent(imdbId)}`, {
      method: 'POST',
      headers: { 'X-API-KEY': rivenApiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      const body = await r.text();
      throw new Error(`Riven error: ${body}`);
    }
  } else {
    throw new Error('Invalid service');
  }
}

// POST /api/request — submit a request via Overseerr, Radarr, or Sonarr
router.post('/request', async (req, res) => {
  if (!db.isDiscoverEnabled() || !db.hasTmdbKey()) {
    return res.status(403).json({ error: 'Discover feature not enabled' });
  }
  const { tmdbId, mediaType, title, year, service, seasons, downloader, youtube } = req.body;
  const tvdbId = Number(req.body.tvdbId) || null;
  // TVDB-only items (YouTube shows absent from TMDB) are valid TV requests
  if ((!tmdbId && !(tvdbId && mediaType === 'tv')) || !mediaType || !service) {
    return res.status(400).json({ error: 'tmdbId (or tvdbId for TV), mediaType, and service are required' });
  }
  if (downloader !== undefined && !['torrent', 'youtube'].includes(downloader)) {
    return res.status(400).json({ error: 'Invalid downloader' });
  }
  if (downloader === 'youtube' && service !== 'sonarr') {
    return res.status(400).json({ error: 'YouTube downloader is only available for Sonarr requests' });
  }
  if (!['overseerr', 'radarr', 'sonarr', 'riven', 'none'].includes(service)) {
    return res.status(400).json({ error: 'Invalid service' });
  }
  if (!['movie', 'tv'].includes(mediaType)) {
    return res.status(400).json({ error: 'Invalid mediaType' });
  }
  if (tmdbId && !/^\d+$/.test(String(tmdbId))) {
    return res.status(400).json({ error: 'Invalid tmdbId' });
  }

  const { id: userId, token: userToken } = req.session.plexUser;

  // Policy (direct-service access, season-accurate quota, duplicate refusal),
  // approval, submission and notifications live in services/requestPolicy so
  // the watchlist auto-request worker applies exactly the same rules.
  let result;
  try {
    result = await requestPolicy.createRequest({
      userId,
      username: req.session.plexUser.username || userId,
      tmdbId: tmdbId ? Number(tmdbId) : null,
      tvdbId,
      mediaType,
      title,
      service,
      seasons,
      downloader,
      youtube,
      privileged: requestPolicy.isPrivilegedSession(req.session),
      access: req.libraryAccess,
    });
  } catch (err) {
    if (err instanceof requestPolicy.RequestError) {
      if (err.status >= 500) console.error('request error:', err.message);
      return res.status(err.status).json({ error: err.message, ...err.extra });
    }
    console.error('request error:', err);
    requestNotifications.notifyProcessFailed({ title, tmdbId, mediaType, error: err });
    return res.status(500).json({ error: 'Request failed: ' + err.message });
  }
  if (result.status === 'pending') return res.json({ success: true, pending: true });

  // Add the item to the user's native Plex.tv Watchlist so they can track it
  // in the Plex app while waiting for the download.
  const watchlistMode = db.getAdminWatchlistMode();
  const ownerUserId = db.getOwnerUserId();
  const isOwnerInPlaylistMode = watchlistMode === 'playlist' && userId === ownerUserId;

  // Unlinked Jellyfin identities have no plex.tv token to watchlist with.
  if (!isOwnerInPlaylistMode && userToken) {
    fetch(`https://discover.provider.plex.tv/library/search?query=${encodeURIComponent(title || '')}&limit=10&X-Plex-Token=${userToken}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
      .then(r => r.ok ? r.json() : null)
      .then(async data => {
        const hits = data?.MediaContainer?.SearchResult || [];
        const hit = hits.find(h => {
          const guids = h.Metadata?.Guid || [];
          const hasTmdb = guids.some(g => g.id === `tmdb://${tmdbId}`);
          const titleMatch = h.Metadata?.title === title && String(h.Metadata?.year) === String(year);
          return hasTmdb || titleMatch;
        });
        if (!hit?.Metadata?.ratingKey) return;
        const plexGuid = String(hit.Metadata.ratingKey);
        await plexService.addToPlexTvWatchlistByGuid(userToken, plexGuid);
      })
      .catch(() => {});
  }

  res.json({ success: true });
});

// ── Queue management endpoints (Plex admin users) ─────────────────────────────

// eslint-disable-next-line no-unused-vars -- spare admin guard; queue routes currently check inline
function requirePlexAdmin(req, res, next) {
  if (req.session && (req.session.isAdmin || req.session.isPlexAdminUser)) return next();
  res.status(403).json({ error: 'Admin access required' });
}

// Checked against the current database per request (see requireAuth), so a
// revoked role stops working without waiting for the session to end.
function requirePrivileged(req, res, next) {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  if (requireAuth.isPrivilegedRequest(req)) return next();
  res.status(403).json({ error: 'Privileged access required' });
}

// requestIsAvailable as the request's requester sees it: a title that only
// sits in library sections they can't access (Plex sharing / Jellyfin policy)
// is not available to them. Key sets are built once per distinct access.
function requestAvailability() {
  const sets = new Map(); // access fingerprint → [tmdbKeys, tvdbKeys]
  return (row) => {
    const access = libraryAccess.forUser(row.user_id);
    const fp = libraryAccess.fingerprint(access);
    if (!sets.has(fp)) sets.set(fp, [db.getLibraryTmdbKeys(null, access), db.getLibraryTvdbKeys(access)]);
    const [tmdbKeys, tvdbKeys] = sets.get(fp);
    return db.requestIsAvailable(row, tmdbKeys, tvdbKeys);
  };
}

// GET /api/queue
router.get('/queue', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  const userId = req.session.plexUser.id;
  const { status = 'all', page = '1', limit: limitParam = '25', sort: sortParam = 'requested_at', sortDir: sortDirParam = 'DESC', search: searchParam = '', userId: userIdParam = '', from: fromParam = '', to: toParam = '', service: serviceParam = '' } = req.query;
  const limit = Math.min(100, Math.max(1, parseInt(limitParam) || 25));
  const pageNum = Math.max(1, parseInt(page) || 1);
  const ALLOWED_SORT_COLS = ['title', 'username', 'media_type', 'requested_at', 'status'];
  const sortCol = ALLOWED_SORT_COLS.includes(sortParam) ? sortParam : 'requested_at';
  const sortDir = sortDirParam === 'ASC' ? 'ASC' : 'DESC';
  const search = typeof searchParam === 'string' ? searchParam.trim() : '';
  const userIdFilter = isAdmin && typeof userIdParam === 'string' && userIdParam.trim() ? userIdParam.trim() : null;
  const dateFrom = (() => { const n = parseInt(fromParam, 10); return Number.isFinite(n) ? n : null; })();
  const dateTo = (() => { const n = parseInt(toParam, 10); return Number.isFinite(n) ? n : null; })();
  const ALLOWED_SERVICES = ['overseerr', 'radarr', 'sonarr', 'riven', 'youtube', 'default'];
  const serviceFilter = ALLOWED_SERVICES.includes(serviceParam) ? serviceParam : null;

  // 'requested' and 'available' are computed displayStatuses derived from approved rows:
  //   requested = approved + NOT available
  //   available = approved + in library (season-gated rows: their seasons are, see requestIsAvailable)
  // Both require fetching all approved and filtering in memory.
  const isAvailableToRequester = requestAvailability();
  const isComputedFilter = status === 'requested' || status === 'available';
  const dbStatus = isComputedFilter ? 'approved' : status;

  let rows, total;
  if (isComputedFilter) {
    const all = isAdmin
      ? db.getAllRequests(10000, 0, 'approved', sortCol, sortDir, search || null, userIdFilter, dateFrom, dateTo, serviceFilter)
      : db.getUserRequests(userId, 10000, 0, 'approved', sortCol, sortDir, search || null, dateFrom, dateTo, serviceFilter);
    const filtered = all.rows.filter(r => {
      const owned = isAvailableToRequester(r);
      return status === 'available' ? owned : !owned;
    });
    total = filtered.length;
    rows = filtered.slice((pageNum - 1) * limit, pageNum * limit);
  } else {
    ({ rows, total } = isAdmin
      ? db.getAllRequests(limit, (pageNum - 1) * limit, dbStatus, sortCol, sortDir, search || null, userIdFilter, dateFrom, dateTo, serviceFilter)
      : db.getUserRequests(userId, limit, (pageNum - 1) * limit, dbStatus, sortCol, sortDir, search || null, dateFrom, dateTo, serviceFilter));
  }

  // Fetch TMDB details on-demand for rows with no cache entry, or TV rows whose
  // cache predates the numberOfSeasons field (identified by having no seasons_json
  // and a cache entry that lacks numberOfSeasons — evict so getItemDetails re-fetches).
  const needsFetch = rows.filter(r => {
    const cached = db.getTmdbCache(r.tmdb_id, r.media_type);
    if (!cached) return true;
    if (r.media_type === 'tv' && r.seasons_json === null && cached.numberOfSeasons === undefined) {
      db.deleteTmdbCache(r.tmdb_id, r.media_type);
      return true;
    }
    return false;
  });
  if (needsFetch.length > 0) {
    await Promise.all(needsFetch.map(r => tmdbService.getItemDetails(r.tmdb_id, r.media_type)));
  }

  const enriched = rows.map(r => {
    const cached = db.getTmdbCache(r.tmdb_id, r.media_type);
    const isAvailable = isAvailableToRequester(r);
    let displayStatus = r.status;
    if (r.status === 'approved') displayStatus = isAvailable ? 'available' : 'requested';
    // Backfill seasons_json for TV requests that predate the seasons feature.
    // If TMDB has numberOfSeasons, build the array. If it doesn't (obscure show),
    // write '[]' so we stop re-fetching on every queue load.
    let seasons_json = r.seasons_json;
    if (!seasons_json && r.media_type === 'tv') {
      if (cached?.numberOfSeasons > 0) {
        seasons_json = JSON.stringify(Array.from({ length: cached.numberOfSeasons }, (_, i) => i + 1));
      } else if (cached) {
        seasons_json = '[]'; // TMDB confirmed no season count — stop retrying
      }
      if (seasons_json !== null) {
        db.prepare('UPDATE discover_requests SET seasons_json = ? WHERE id = ?').run(seasons_json, r.id);
      }
    }
    return {
      ...r,
      seasons_json,
      posterUrl: r.poster_url || cached?.posterUrl || null,
      year: cached?.releaseDate ? parseInt(cached.releaseDate.slice(0, 4)) || null : null,
      contentRating: cached?.contentRating || null,
      displayStatus,
    };
  });

  res.json({
    requests: enriched,
    total,
    page: pageNum,
    totalPages: Math.ceil(total / limit),
  });
});

// GET /api/queue/users — distinct users who have made requests (admin-only, for filter dropdown)
router.get('/queue/users', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
  res.json({ users: db.getRequestUsers() });
});

// GET /api/queue/:id — fetch a single request by id
router.get('/queue/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const request = db.getRequestById(parseInt(req.params.id));
  if (!request) return res.status(404).json({ error: 'Not found' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  if (!isAdmin && String(request.user_id) !== String(req.session.plexUser.id)) return res.status(403).json({ error: 'Forbidden' });
  res.json(request);
});

// PUT /api/queue/:id — edit a pending request, or an approved request not yet available
router.put('/queue/:id', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = requestPolicy.isPrivilegedSession(req.session);
  const request = db.getRequestById(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (!isAdmin && request.user_id !== req.session.plexUser.id) return res.status(403).json({ error: 'Forbidden' });
  // A follower only waits for someone else's request — editing it would turn
  // it into an acquisition of its own
  if (request.is_follow) return res.status(400).json({ error: 'Notify-only subscriptions can’t be edited' });
  if (request.status !== 'pending' && request.status !== 'approved') {
    return res.status(400).json({ error: 'Request is not editable' });
  }
  if (request.status === 'approved') {
    if (requestAvailability()(request)) {
      return res.status(400).json({ error: 'Content is already available in the library' });
    }
  }
  // A requester's own edit of a title the library now holds only where they
  // can't see it is refused like a new request. Queue management by admins
  // and request managers stays unfiltered, like /queue/:id/approve.
  const ownRequest = String(request.user_id) === String(req.session.plexUser.id);
  if (ownRequest) {
    try {
      requestPolicy.checkLibraryAccess({
        userId: request.user_id, access: req.libraryAccess,
        tmdbId: request.tmdb_id, tvdbId: request.tvdb_id, mediaType: request.media_type,
      });
    } catch (err) {
      return res.status(err.status || 409).json({ error: err.message, ...err.extra });
    }
  }

  const { service } = req.body;
  // seasons: an explicit list, 'all' for the whole show, or omitted/empty to
  // keep the stored selection. The edit dialog has no season list to show for
  // TVDB-only (YouTube) shows or when the TMDB lookup fails, and a plain Save
  // there must not turn the request into the whole series.
  const storedSeasons = requestPolicy.parseSeasonList(request.seasons_json);
  const rawSeasons = req.body.seasons;
  const keepSeasons = rawSeasons == null || (Array.isArray(rawSeasons) && rawSeasons.length === 0);
  const seasons = rawSeasons === 'all' ? null : (keepSeasons ? storedSeasons : rawSeasons);
  // YouTube-downloader requests only work through Sonarr + Tuberr — reassigning
  // them to Overseerr/DUMB/etc. would silently break the download path
  const isYoutube = request.downloader === 'youtube';
  if (isYoutube && service && service !== 'sonarr') {
    return res.status(400).json({ error: 'YouTube requests can only be handled by Sonarr' });
  }
  if (service && !['overseerr', 'radarr', 'sonarr', 'riven', 'none'].includes(service)) {
    return res.status(400).json({ error: 'Invalid service' });
  }
  const tvdbOnly = !request.tmdb_id && !!request.tvdb_id;
  try {
    if (service) {
      requestPolicy.checkServiceAccess({
        service, mediaType: request.media_type, tvdbOnly, downloader: request.downloader,
        privileged: isAdmin, currentService: request.service,
      });
    }
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  let outcome;
  try {
    outcome = await requestPolicy.withUserLock(request.user_id, async () => {
      const ids = { tmdbId: request.tmdb_id, tvdbId: request.tvdb_id };
      const plan = requestPolicy.pinLibrarySeasons(
        await requestPolicy.resolveSeasonPlan({ ...ids, mediaType: request.media_type, seasons }), ids);
      // Re-pricing a TV request (e.g. one season → the whole show) is still
      // bound by the owner's quota; admins editing on their behalf are not.
      if (request.media_type === 'tv' && !isAdmin) {
        requestPolicy.checkQuota(request.user_id, 'tv', plan.cost, { replacing: request });
      }
      const fields = {
        seasonsJson: plan.seasons ? JSON.stringify(plan.seasons) : null,
        seasonsCount: request.media_type === 'tv' ? (plan.cost || 1) : 1,
        seasonGated: request.media_type === 'tv' && requestPolicy.isSeasonGated(plan, { tmdbId: request.tmdb_id, tvdbId: request.tvdb_id }),
      };
      if (request.status === 'pending') {
        db.updateRequest(request.id, { service: isYoutube ? 'sonarr' : (service || request.service), ...fields });
        return { ok: true };
      }

      // An approved request was approved for the seasons it named; adding
      // seasons is a new acquisition and needs the approval a fresh request
      // would. Refused rather than sent back to pending: the approved seasons
      // were already sent, and a denial would wrongly cover them too.
      if (request.media_type === 'tv' && !isAdmin && !db.getEffectiveAutoApprove(request.user_id, 'tv')
        && storedSeasons && (!plan.seasons || plan.seasons.some(n => !storedSeasons.includes(n)))) {
        throw new requestPolicy.RequestError(403, 'Adding seasons to an approved request needs approval. Request the extra seasons as a new request.');
      }

      // Approved: re-submit with the new configuration, then store the routing
      // that was actually used. YouTube requests always route to Sonarr;
      // "Default" means the configured default app, as in the request dialog.
      const dumbPullActive = db.getSetting('dumb_request_mode', 'pull') === 'pull' && ['1', 'true'].includes(db.getSetting('riven_enabled', '0'));
      let effectiveService = isYoutube ? 'sonarr'
        : (service && service !== 'none') ? service
        : dumbPullActive ? 'riven'
        : requestPolicy.resolveDefaultService(request.media_type, { tvdbOnly });
      // Nothing configured: keep the routing the request already has
      if (effectiveService === 'none') effectiveService = request.service || 'none';
      // The service actually used must pass the same gate as an explicit pick
      requestPolicy.checkServiceAccess({
        service: effectiveService, mediaType: request.media_type, tvdbOnly, downloader: request.downloader,
        privileged: isAdmin, currentService: request.service,
      });
      try {
        if (effectiveService !== 'none') await submitRequestToService({
          tmdbId: request.tmdb_id,
          mediaType: request.media_type,
          title: request.title,
          service: effectiveService,
          seasons: plan.seasons,
          tvdbId: request.tvdb_id || null,
          downloader: request.downloader || undefined,
          youtube: request.youtube_json ? JSON.parse(request.youtube_json) : null,
        });
      } catch (e) {
        // Keep what the user asked for, flagged as not sent: saving again retries it
        db.updateRequest(request.id, { service: effectiveService, ...fields });
        db.setRequestSubmitError(request.id, e.message);
        logger.warn(`Re-submission after edit failed: id=${request.id} service=${effectiveService} error=${e.message}`);
        requestNotifications.notifyProcessFailed({ title: request.title, tmdbId: request.tmdb_id, mediaType: request.media_type, error: e, posterUrl: request.poster_url });
        return { ok: false, service: effectiveService, error: e };
      }
      db.updateRequest(request.id, { service: effectiveService, ...fields });
      db.setRequestSubmitError(request.id, null);
      logger.info(`Request re-submitted after edit: id=${request.id} tmdbId=${request.tmdb_id} service=${effectiveService}`);
      return { ok: true };
    });
  } catch (err) {
    if (err instanceof requestPolicy.RequestError) return res.status(err.status).json({ error: err.message });
    console.error('queue edit error:', err);
    return res.status(500).json({ error: 'Failed to update request' });
  }

  const updated = db.getRequestById(request.id);
  if (!outcome.ok) {
    return res.status(502).json({
      error: `Saved, but sending it to ${outcome.service} failed: ${outcome.error.message}. Save again to retry.`,
      request: updated,
    });
  }
  res.json({ success: true, request: updated });
});

// POST /api/queue/:id/approve
router.post('/queue/:id/approve', requirePrivileged, async (req, res) => {
  try {
    const found = db.getRequestById(req.params.id);
    if (!found) return res.status(404).json({ error: 'Request not found' });
    // Under the owner's request lock, re-read: a double click or a second
    // approver must not submit it to the download app twice
    const request = await requestPolicy.withUserLock(found.user_id, async () => {
      const row = db.getRequestById(found.id);
      if (!row || row.status !== 'pending') return null;

      const storedSeasons = row.seasons_json ? JSON.parse(row.seasons_json) : null;
      // If service is 'none' (e.g. queued via shim), pick the best available service now.
      // When DUMB pull mode is active, prefer riven so submitRequestToService early-returns cleanly.
      // YouTube requests always route to Sonarr — no other service can handle them.
      const dumbPullActive = db.getSetting('dumb_request_mode', 'pull') === 'pull' && ['1', 'true'].includes(db.getSetting('riven_enabled', '0'));
      const service = row.downloader === 'youtube' ? 'sonarr'
        : (!row.service || row.service === 'none')
        ? (dumbPullActive ? 'riven'
          : (row.media_type === 'movie'
              ? (db.getConnectionSettings().radarrEnabled ? 'radarr' : db.getConnectionSettings().overseerrEnabled ? 'overseerr' : 'riven')
              : (db.getConnectionSettings().sonarrEnabled ? 'sonarr' : db.getConnectionSettings().overseerrEnabled ? 'overseerr' : 'riven')))
        : row.service;
      await submitRequestToService({
        tmdbId: row.tmdb_id,
        mediaType: row.media_type,
        title: row.title,
        service,
        seasons: storedSeasons,
        tvdbId: row.tvdb_id || null,
        downloader: row.downloader || undefined,
        youtube: row.youtube_json ? JSON.parse(row.youtube_json) : null,
      });

      db.updateRequestStatus(row.id, 'approved', null);
      db.setRequestSubmitError(row.id, null);
      return row;
    });
    if (!request) return res.status(400).json({ error: 'Request is not pending' });
    logger.info(`Request approved by admin: id=${request.id} tmdbId=${request.tmdb_id} title="${request.title}"`);
    requestNotifications.notifyApproved(request);
    res.json({ success: true, request: db.getRequestById(request.id) });
  } catch (err) {
    console.error('queue approve error:', err);
    const request = db.getRequestById(req.params.id);
    requestNotifications.notifyProcessFailed({
      title: request?.title || 'Unknown', tmdbId: request?.tmdb_id, mediaType: request?.media_type,
      error: err, posterUrl: request?.poster_url,
    });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/queue/:id/deny
router.post('/queue/:id/deny', requirePrivileged, async (req, res) => {
  const { note } = req.body;
  const found = db.getRequestById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Request not found' });
  const { request, conflict } = await requestPolicy.denyRequest(found, note);
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (conflict) return res.status(409).json({ error: `The request was ${request.status} meanwhile — reload the queue` });
  logger.info(`Request denied by admin: id=${request.id} tmdbId=${request.tmdb_id} title="${request.title}"`);
  res.json({ success: true, request });
});

// DELETE /api/queue/:id
// POST /api/queue/bulk-delete — admin-only bulk removal
router.post('/queue/bulk-delete', requirePrivileged, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
  if (ids.length > 500) return res.status(400).json({ error: 'Too many ids (max 500)' });
  const rows = ids.map(id => db.getRequestById(id)).filter(Boolean);
  const deletedCount = db.deleteRequestsByIds(ids);
  for (const row of rows) db.pruneOrphanFollowers(row);
  res.json({ success: true, deletedCount });
});

router.delete('/queue/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  const request = db.getRequestById(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (!isAdmin) {
    if (request.user_id !== req.session.plexUser.id) return res.status(403).json({ error: 'Forbidden' });
    // Users may withdraw pending requests and unfollow (followers acquire nothing)
    if (request.status !== 'pending' && !request.is_follow) return res.status(403).json({ error: 'Can only delete pending requests' });
  }
  db.deleteRequest(request.id);
  db.pruneOrphanFollowers(request);
  res.json({ success: true });
});

// ── Issue reporting endpoints ──────────────────────────────────────────────────

// Resolve the admin's chosen "default request app" to a concrete service for a
// TV request — mirrors the fallback logic used when approving a queued request.
function resolveDefaultTvService() {
  const c = db.getConnectionSettings();
  const dumbPullActive = db.getSetting('dumb_request_mode', 'pull') === 'pull'
    && ['1', 'true'].includes(db.getSetting('riven_enabled', '0'));
  if (dumbPullActive) return 'riven';
  const choice = c.defaultRequestService || 'overseerr';
  if (choice === 'riven' && c.rivenEnabled) return 'riven';
  if (choice === 'overseerr' && c.overseerrEnabled) return 'overseerr';
  if (choice === 'direct' && c.sonarrEnabled) return 'sonarr';
  // Configured default isn't available — fall back to whatever is enabled
  if (c.sonarrEnabled) return 'sonarr';
  if (c.overseerrEnabled) return 'overseerr';
  if (c.rivenEnabled) return 'riven';
  return null;
}

// Queue a search for the missing season/episode named in a TV issue, using the
// admin's default request app. A show already in Sonarr is searched in place
// (SeasonSearch/EpisodeSearch); a show not in Sonarr, or a non-Sonarr default
// app, falls back to a normal season-level request submission. Returns the app.
async function triggerSearchForIssue(issue) {
  if (issue.media_type === 'movie') throw new Error('Search is only supported for TV issues');
  if (issue.scope !== 'season' && issue.scope !== 'episode') throw new Error('Search requires a season or episode scope');
  const season = Number(issue.scope_season);
  if (!Number.isFinite(season)) throw new Error('Issue has no season number');
  const episode = issue.scope === 'episode' ? Number(issue.scope_episode) : null;

  const libItem = db.getLibraryItemByKey(issue.rating_key);
  const tmdbId = libItem?.tmdbId || null;
  let tvdbId = libItem?.tvdbId || null;

  const service = resolveDefaultTvService();
  if (!service) throw new Error('No request app is configured to search');
  const c = db.getConnectionSettings();

  // Non-Sonarr default apps can't do episode-level searches — request the season.
  if (service !== 'sonarr') {
    if (!tmdbId) throw new Error('Cannot request season — no TMDB id for this library item');
    await submitRequestToService({ tmdbId, mediaType: 'tv', title: issue.title, service, seasons: [season], tvdbId });
    return service;
  }

  if (!c.sonarrEnabled || !c.sonarrUrl || !c.sonarrApiKey) throw new Error('Sonarr not configured');
  const base = c.sonarrUrl.replace(/\/$/, '');
  const sonarrFetch = (path, opts = {}) => fetch(`${base}/api/v3${path}`, {
    headers: { 'X-Api-Key': c.sonarrApiKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    ...opts,
  });

  if (!tvdbId && tmdbId) {
    const externalIds = await tmdbService.tmdbFetchPublic(`/tv/${tmdbId}/external_ids`).catch(() => ({}));
    tvdbId = externalIds?.tvdb_id || null;
  }
  if (!tvdbId) throw new Error('Could not resolve TVDB id for this show');

  const series = await sonarrFetch(`/series?tvdbId=${tvdbId}`).then(r => (r.ok ? r.json() : [])).catch(() => []);
  const show = series[0];
  if (!show) {
    // Not in Sonarr yet — add it with the affected season monitored + searched.
    if (!tmdbId) throw new Error('Show is not in Sonarr and has no TMDB id to add it');
    await submitRequestToService({ tmdbId, mediaType: 'tv', title: issue.title, service: 'sonarr', seasons: [season], tvdbId });
    return 'sonarr';
  }

  // Make sure the affected season is monitored before searching.
  const seasonObj = (show.seasons || []).find(s => s.seasonNumber === season);
  if (seasonObj && !seasonObj.monitored) {
    seasonObj.monitored = true;
    await sonarrFetch(`/series/${show.id}`, { method: 'PUT', body: JSON.stringify(show) }).catch(() => {});
  }

  if (episode != null && Number.isFinite(episode)) {
    const eps = await sonarrFetch(`/episode?seriesId=${show.id}&seasonNumber=${season}`).then(r => (r.ok ? r.json() : [])).catch(() => []);
    const ep = eps.find(e => e.episodeNumber === episode);
    if (!ep) throw new Error(`Episode S${season}E${episode} not found in Sonarr`);
    if (!ep.monitored) {
      await sonarrFetch('/episode/monitor', { method: 'PUT', body: JSON.stringify({ episodeIds: [ep.id], monitored: true }) }).catch(() => {});
    }
    const cmd = await sonarrFetch('/command', { method: 'POST', body: JSON.stringify({ name: 'EpisodeSearch', episodeIds: [ep.id] }) });
    if (!cmd.ok) throw new Error(`Sonarr episode search failed: ${await cmd.text()}`);
  } else {
    const cmd = await sonarrFetch('/command', { method: 'POST', body: JSON.stringify({ name: 'SeasonSearch', seriesId: show.id, seasonNumber: season }) });
    if (!cmd.ok) throw new Error(`Sonarr season search failed: ${await cmd.text()}`);
  }
  return 'sonarr';
}

// POST /api/issues — report an issue with a library item
router.post('/issues', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { ratingKey, title, mediaType, posterPath, scope, scopeSeason, scopeEpisode, description, missing } = req.body;
  if (!ratingKey || !title || !mediaType) return res.status(400).json({ error: 'Missing required fields' });
  if (refuseRestrictedKey(req, res, ratingKey)) return;

  // A "missing content" report for a specific season/episode of a show can auto-queue
  // a search. If this user's requests need admin approval, hold it for an admin instead.
  const isMissing = !!missing;
  const isTvMissing = mediaType !== 'movie' && (scope === 'season' || scope === 'episode') && isMissing;
  let searchStatus = null;
  if (isTvMissing) {
    searchStatus = db.getEffectiveAutoApprove(userId, 'tv') ? 'searching' : 'needs_admin';
  }

  const id = db.createIssue({
    userId, ratingKey, title, mediaType,
    posterPath: posterPath || null,
    scope: scope || 'series',
    scopeSeason: scopeSeason != null ? Number(scopeSeason) : null,
    scopeEpisode: scopeEpisode != null ? Number(scopeEpisode) : null,
    description: description || null,
    isMissing,
    searchStatus,
  });

  // Fire the auto-search (only when this user's requests auto-approve).
  if (searchStatus === 'searching') {
    try {
      await triggerSearchForIssue(db.getIssueById(id));
      db.setIssueSearchStatus(id, 'done');
    } catch (e) {
      logger.warn(`Issue auto-search failed (issue #${id}):`, e.message);
      db.setIssueSearchStatus(id, 'failed');
    }
  }
  try {
    const shortDesc = description ? description.slice(0, 120) : 'A user has reported an issue.';
    for (const adminId of db.getPrivilegedUserIds()) {
      const prefs = db.getUserNotificationPrefs(adminId);
      if (!prefs.notify_issue_new) continue;
      const notifId = db.createOrBundleNotification({
        userId: adminId, type: 'issue_new',
        title: `Issue reported: "${title}"`, body: shortDesc,
        data: { issueId: id, ratingKey, mediaType },
      });
      const posterUrl = await getPublicPosterUrl(ratingKey);
      enqueueForUser({ notificationId: notifId, userId: adminId, payload: { type: 'issue_new', title: `Issue reported: "${title}"`, body: shortDesc, posterUrl, userId: adminId } });
    }
  } catch (e) { logger.warn('Issue notification error:', e.message); }
  res.json({ success: true, id });
});

// Enrich an issue row with a resolved posterUrl
function enrichIssuePoster(issue) {
  const libItem = db.getLibraryItemByKey(issue.rating_key);
  const mediaType = libItem?.type === 'show' ? 'tv' : issue.media_type;
  const cached = libItem?.tmdbId ? db.getTmdbCache(libItem.tmdbId, mediaType) : null;
  let posterUrl = null;
  if (cached?.posterUrl) {
    posterUrl = cached.posterUrl;
  } else if (libItem?.thumb) {
    posterUrl = `/api/poster?path=${encodeURIComponent(libItem.thumb)}`;
  }
  // tmdbId lets the client offer app-side actions (e.g. a Riven reset) for the item.
  return { ...issue, posterUrl, tmdbId: libItem?.tmdbId || null };
}

// GET /api/issues — paginated list (admin sees all, users see own)
router.get('/issues', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  const userId = String(req.session.plexUser.id);
  const { status = 'all', page = '1', limit: lp = '25', search: searchParam = '', userId: userIdParam = '', from: fromParam = '', to: toParam = '' } = req.query;
  const limit = Math.min(100, Math.max(1, parseInt(lp) || 25));
  const pageNum = Math.max(1, parseInt(page) || 1);
  const search = typeof searchParam === 'string' ? searchParam.trim() : '';
  const userIdFilter = isAdmin && typeof userIdParam === 'string' && userIdParam.trim() ? userIdParam.trim() : null;
  const dateFrom = (() => { const n = parseInt(fromParam, 10); return Number.isFinite(n) ? n : null; })();
  const dateTo = (() => { const n = parseInt(toParam, 10); return Number.isFinite(n) ? n : null; })();
  const { rows, total } = isAdmin
    ? db.getAllIssues(limit, (pageNum - 1) * limit, status, search || null, userIdFilter, dateFrom, dateTo)
    : db.getUserIssues(userId, limit, (pageNum - 1) * limit, status, search || null, dateFrom, dateTo);
  const enriched = rows.map(enrichIssuePoster);
  res.json({ issues: enriched, total, page: pageNum, totalPages: Math.ceil(total / limit) || 1 });
});

// GET /api/issues/users — distinct users who have reported issues (admin-only, for filter dropdown)
router.get('/issues/users', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
  res.json({ users: db.getIssueUsers() });
});

// GET /api/issues/:id — fetch a single issue by id
router.get('/issues/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const issue = db.getIssueById(parseInt(req.params.id));
  if (!issue) return res.status(404).json({ error: 'Not found' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  if (!isAdmin && String(issue.user_id) !== String(req.session.plexUser.id)) return res.status(403).json({ error: 'Forbidden' });
  res.json(enrichIssuePoster(issue));
});

// POST /api/issues/:id/search — admin-triggered search for a missing season/episode.
// Used when the reporter's requests don't auto-approve, or to retry a failed search.
router.post('/issues/:id/search', requirePrivileged, async (req, res) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Not found' });
  try {
    db.setIssueSearchStatus(issue.id, 'searching');
    const service = await triggerSearchForIssue(issue);
    db.setIssueSearchStatus(issue.id, 'done');
    res.json({ success: true, service });
  } catch (e) {
    db.setIssueSearchStatus(issue.id, 'failed');
    logger.warn(`Manual issue search failed (issue #${issue.id}):`, e.message);
    res.status(502).json({ error: e.message });
  }
});

// POST /api/issues/:id/resolve — mark resolved with optional note
router.post('/issues/:id/resolve', requirePrivileged, async (req, res) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  const note = req.body.note || null;
  db.updateIssueStatus(issue.id, 'resolved', note);
  try {
    const prefs = db.getUserNotificationPrefs(issue.user_id);
    if (prefs.notify_issue_update) {
      const body = note ? `Note: ${note}` : 'Your reported issue has been marked resolved.';
      const notifId = db.createOrBundleNotification({
        userId: issue.user_id, type: 'issue_updated',
        title: `Issue resolved: "${issue.title}"`, body,
        data: { issueId: issue.id },
      });
      const posterUrl = await getPublicPosterUrl(issue.rating_key);
      enqueueForUser({ notificationId: notifId, userId: issue.user_id, payload: { type: 'issue_updated', title: `Issue resolved: "${issue.title}"`, body, posterUrl, userId: issue.user_id } });
    }
  } catch (e) { logger.warn('Issue notification error:', e.message); }
  res.json({ success: true });
});

// POST /api/issues/:id/close — mark closed with optional note
router.post('/issues/:id/close', requirePrivileged, async (req, res) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  const note = req.body.note || null;
  db.updateIssueStatus(issue.id, 'closed', note);
  try {
    const prefs = db.getUserNotificationPrefs(issue.user_id);
    if (prefs.notify_issue_update) {
      const body = note ? `Note: ${note}` : 'Your reported issue has been closed.';
      const notifId = db.createOrBundleNotification({
        userId: issue.user_id, type: 'issue_updated',
        title: `Issue closed: "${issue.title}"`, body,
        data: { issueId: issue.id },
      });
      const posterUrl = await getPublicPosterUrl(issue.rating_key);
      enqueueForUser({ notificationId: notifId, userId: issue.user_id, payload: { type: 'issue_updated', title: `Issue closed: "${issue.title}"`, body, posterUrl, userId: issue.user_id } });
    }
  } catch (e) { logger.warn('Issue notification error:', e.message); }
  res.json({ success: true });
});

// POST /api/issues/bulk-delete — admin-only bulk removal
router.post('/issues/bulk-delete', requirePrivileged, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
  if (ids.length > 500) return res.status(400).json({ error: 'Too many ids (max 500)' });
  const deletedCount = db.deleteIssuesByIds(ids);
  res.json({ success: true, deletedCount });
});

// DELETE /api/issues/:id
router.delete('/issues/:id', requirePrivileged, (req, res) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  db.deleteIssue(issue.id);
  res.json({ success: true });
});

// GET /api/issues/:id/comments
router.get('/issues/:id/comments', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const isPriv = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(userId);
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  if (!isPriv && issue.user_id !== userId) return res.status(403).json({ error: 'Forbidden' });
  const comments = db.getIssueComments(issue.id);
  res.json({ comments });
});

// POST /api/issues/:id/comments
router.post('/issues/:id/comments', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const isPriv = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(userId);
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  if (!isPriv && issue.user_id !== userId) return res.status(403).json({ error: 'Forbidden' });
  const { comment } = req.body;
  if (!comment || typeof comment !== 'string' || !comment.trim()) return res.status(400).json({ error: 'Comment is required' });
  if (comment.trim().length > 1000) return res.status(400).json({ error: 'Comment too long (max 1000 chars)' });
  const commentId = db.addIssueComment(issue.id, userId, comment.trim(), isPriv);
  try {
    if (isPriv) {
      // Admin commented — notify the issue reporter (if they are not admin)
      if (issue.user_id !== userId) {
        const prefs = db.getUserNotificationPrefs(issue.user_id);
        if (prefs.notify_issue_comment) {
          const notifTitle = `Admin replied to your issue: "${issue.title}"`;
          const notifBody = comment.trim().slice(0, 200);
          const notifId = db.createOrBundleNotification({ userId: issue.user_id, type: 'issue_comment_added_user', title: notifTitle, body: notifBody, data: { issueId: issue.id } });
          const posterUrl = await getPublicPosterUrl(issue.rating_key);
          enqueueForUser({ notificationId: notifId, userId: issue.user_id, payload: { type: 'issue_comment_added_user', title: notifTitle, body: notifBody, posterUrl, userId: issue.user_id } });
        }
      }
    } else {
      // User commented — notify all admins
      for (const adminId of db.getPrivilegedUserIds()) {
        const prefs = db.getUserNotificationPrefs(adminId);
        if (!prefs.notify_issue_comment) continue;
        const notifTitle = `Comment on issue: "${issue.title}"`;
        const notifBody = comment.trim().slice(0, 200);
        const notifId = db.createOrBundleNotification({ userId: adminId, type: 'issue_comment_added_admin', title: notifTitle, body: notifBody, data: { issueId: issue.id } });
        const posterUrl = await getPublicPosterUrl(issue.rating_key);
        enqueueForUser({ notificationId: notifId, userId: adminId, payload: { type: 'issue_comment_added_admin', title: notifTitle, body: notifBody, posterUrl, userId: adminId } });
      }
    }
  } catch (e) { logger.warn('Issue comment notification error:', e.message); }
  res.json({ success: true, id: commentId });
});

// DELETE /api/issues/:id/comments/:commentId
router.delete('/issues/:id/comments/:commentId', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const isPriv = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(userId);
  const issue = db.getIssueById(req.params.id);
  if (!issue) return res.status(404).json({ error: 'Issue not found' });
  db.deleteIssueComment(req.params.commentId, userId, isPriv);
  res.json({ success: true });
});

// Library sources this deployment offers (mirrors auth.js availableSources).
function serverSources() {
  const plexConfigured = !!(db.getSetting('plex_url', null) || process.env.PLEX_URL) || !!process.env.PLEX_SERVER_ID;
  const s = [];
  if (plexConfigured) s.push('plex');
  if (jellyfinService.isEnabled()) s.push('jellyfin');
  return s.length ? s : ['plex'];
}

// POST /api/user/source — the nav toggle. Persists the preference and flips the
// session's active source immediately.
router.post('/user/source', (req, res) => {
  const { source } = req.body || {};
  if (!['plex', 'jellyfin'].includes(source)) return res.status(400).json({ error: 'Invalid source' });
  if (!serverSources().includes(source)) return res.status(400).json({ error: `${source} is not configured` });
  const userId = String(req.session.plexUser.id);
  req.session.activeSource = source;
  db.setPreferredSource(userId, source);
  recommender.invalidateUserCache(userId);
  res.json({ success: true, activeSource: source });
});

// GET /api/user/link — connected media-server accounts for the Settings page
router.get('/user/link', (req, res) => {
  const user = req.session.plexUser;
  const userId = String(user.id);
  const isJellyfinIdentity = userId.startsWith('jf_');
  let jellyfinAccount = null;
  if (user.jellyfin?.userId) {
    const row = db.getKnownUserById(isJellyfinIdentity ? userId : `jf_${user.jellyfin.userId}`);
    jellyfinAccount = { username: row?.username || null, linked: !isJellyfinIdentity };
  } else if (isJellyfinIdentity) {
    jellyfinAccount = { username: user.username, linked: false };
  }
  res.json({
    provider: user.provider || 'plex',
    jellyfinEnabled: jellyfinService.isEnabled(),
    plexConfigured: serverSources().includes('plex'),
    plex: isJellyfinIdentity ? null : { username: user.username },
    jellyfin: jellyfinAccount,
  });
});

// POST /api/user/link/jellyfin — a signed-in Plex user connects their Jellyfin
// account with its credentials. Any data the Jellyfin identity accumulated
// merges into the Plex (canonical) account. One Jellyfin account per Plex
// user. Credential checks share the Jellyfin login's attempt limiter.
const { jellyfinCredentialLimiter } = require('./auth');
const accountLinks = require('../services/accountLinks');
const LINKED_ELSEWHERE = 'That Jellyfin account is already linked to another user';
const ALREADY_LINKED = 'Your account already has a Jellyfin account linked. Unlink it first.';
router.post('/user/link/jellyfin', jellyfinCredentialLimiter, async (req, res) => {
  if (!jellyfinService.isEnabled()) return res.status(400).json({ error: 'Jellyfin is not enabled' });
  const user = req.session.plexUser;
  const userId = String(user.id);
  if (userId.startsWith('jf_')) {
    return res.status(400).json({ error: 'Link Plex from a Jellyfin session using the Plex sign-in button' });
  }
  const { username, password } = req.body || {};
  if (!username) return res.status(400).json({ error: 'Username required' });
  try {
    const auth = await jellyfinService.authenticateByName(username, password);
    if (!auth) return res.status(401).json({ error: 'Invalid Jellyfin username or password' });
    const jfDiskovarrId = `jf_${auth.userId}`;
    const existing = db.getKnownUserById(jfDiskovarrId);
    if (existing?.linked_user_id && String(existing.linked_user_id) !== userId) {
      return res.status(409).json({ error: LINKED_ELSEWHERE });
    }
    const current = db.getLinkedJellyfinRow(userId);
    if (current && current.user_id !== jfDiskovarrId) return res.status(409).json({ error: ALREADY_LINKED });
    db.upsertJellyfinUser(jfDiskovarrId, auth.name, jellyfinService.getAvatarPath(auth.userId, auth.primaryImageTag), auth.accessToken);
    accountLinks.link(jfDiskovarrId, userId);
    req.session.plexUser = { ...user, jellyfin: { userId: auth.userId, token: auth.accessToken } };
    logger.info(`User ${userId} linked Jellyfin account ${jfDiskovarrId}`);
    res.json({ success: true, jellyfinUsername: auth.name });
  } catch (err) {
    // A concurrent request linked another account first
    if (err.code === 'LINK_CONFLICT') return res.status(409).json({ error: ALREADY_LINKED });
    logger.error('Jellyfin link error:', err.message);
    res.status(502).json({ error: 'Could not reach Jellyfin' });
  }
});

// DELETE /api/user/link/jellyfin — disconnect. Data already merged stays with
// the Plex account; the Jellyfin login becomes a standalone account again.
router.delete('/user/link/jellyfin', (req, res) => {
  const user = req.session.plexUser;
  const userId = String(user.id);
  if (userId.startsWith('jf_')) return res.status(400).json({ error: 'Sign in with Plex to manage links' });
  const jfRow = db.getLinkedJellyfinRow(userId);
  if (!jfRow) return res.status(404).json({ error: 'No linked Jellyfin account' });
  accountLinks.unlink(jfRow.user_id);
  req.session.plexUser = { ...user, jellyfin: null };
  res.json({ success: true });
});

// DELETE /api/user/link/plex — the reverse of the above, from a Jellyfin
// sign-in whose account is linked to a Plex user (session id = the Plex id,
// provider 'jellyfin'). Clears the link and drops the session back to the
// standalone Jellyfin identity. Merged data stays with the Plex (canonical)
// row — exactly what unlinking from the Plex side does.
router.delete('/user/link/plex', (req, res) => {
  const user = req.session.plexUser;
  const userId = String(user.id);
  const jfGuid = user.jellyfin?.userId;
  if (user.provider !== 'jellyfin' || !jfGuid) {
    return res.status(400).json({ error: 'Sign in with Jellyfin to unlink Plex from it' });
  }
  if (userId.startsWith('jf_')) return res.status(404).json({ error: 'No linked Plex account' });
  const jfDiskovarrId = `jf_${jfGuid}`;
  const jfRow = db.getKnownUserById(jfDiskovarrId);
  if (!jfRow?.linked_user_id || String(jfRow.linked_user_id) !== userId) {
    return res.status(404).json({ error: 'No linked Plex account' });
  }
  accountLinks.unlink(jfDiskovarrId);
  req.session.plexUser = {
    ...user,
    id: jfDiskovarrId,
    username: jfRow.username || user.username,
    thumb: jfRow.thumb || user.thumb,
    token: null,
    serverToken: null,
    provider: 'jellyfin',
  };
  req.session.isPlexAdminUser = db.isAdminUser(jfDiskovarrId);
  if (req.session.activeSource === 'plex' && jellyfinService.isEnabled()) req.session.activeSource = 'jellyfin';
  logger.info(`Jellyfin user ${jfDiskovarrId} unlinked Plex account ${userId}`);
  res.json({ success: true, userId: jfDiskovarrId });
});

// GET /api/user/settings — load user's current preferences + notification prefs
router.get('/user/settings', (req, res) => {
  const userId = req.session.plexUser.id;
  const prefs = db.getUserPreferences(userId);
  const notif = db.getUserNotificationPrefs(userId);
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser);
  const isElevated = !isAdmin && db.getPrivilegedUserIds().includes(String(userId));
  const discordConfig = (() => { try { return JSON.parse(db.getSetting('discord_agent', 'null')); } catch { return null; } })();
  const pushoverConfig = pushoverAgent.getConfig();
  const getAgentEnabled = (key) => { try { const c = JSON.parse(db.getSetting(key, 'null')); return !!(c && c.enabled); } catch { return false; } };
  const enabled_providers = [
    discordConfig?.enabled ? 'discord' : null,
    pushoverConfig?.enabled ? 'pushover' : null,
    getAgentEnabled('telegram_agent') ? 'telegram' : null,
    getAgentEnabled('pushbullet_agent') ? 'pushbullet' : null,
    getAgentEnabled('email_agent') ? 'email' : null,
    // ntfy, Gotify, Slack and Webhook are admin feeds with no per-user target.
    getAgentEnabled('webpush_agent') ? 'webpush' : null,
  ].filter(Boolean);
  res.json({
    region: prefs.region,
    language: prefs.language,
    ui_language: prefs.ui_language,
    landing_page: prefs.landing_page,
    show_mature: prefs.show_mature,
    review_privacy: prefs.review_privacy || 'public',
    taste_quiz_state: db.getTasteQuizState(userId),
    is_admin: isAdmin,
    is_elevated: isElevated,
    discover_enabled: db.getSetting('discover_enabled', '1') === '1',
    pushover_agent_enabled: !!(pushoverConfig && pushoverConfig.enabled),
    discord_agent_enabled: !!(discordConfig && discordConfig.enabled),
    discord_invite_link: discordConfig?.inviteLink || null,
    enabled_providers,
    ...notif,
  });
});

// POST /api/user/settings — save user's own content preferences + notification prefs.
// Partial update: only fields present in the body change; everything else
// (including the admin-managed auto-request flags) keeps its stored value. The
// whole payload is validated before anything is written.
const { isDiscordWebhookUrl } = require('../services/notificationAgents/destinations');
const USER_PREF_TEXT_FIELDS = ['region', 'language', 'ui_language', 'landing_page'];
// Opt-out toggles (on unless explicitly false); the second list only for privileged users.
const NOTIF_TOGGLE_FIELDS = ['notify_approved', 'notify_denied', 'notify_available', 'notify_issue_update',
  'notify_issue_comment', 'notify_monitor', 'notify_movie_night_added', 'notify_movie_night_comment'];
const NOTIF_PRIVILEGED_TOGGLE_FIELDS = ['notify_pending', 'notify_auto_approved', 'notify_process_failed', 'notify_issue_new'];
// Channel switches (off unless explicitly true) and destinations.
const NOTIF_FLAG_FIELDS = ['discord_enabled', 'pushover_enabled', 'telegram_send_silently', 'telegram_enabled',
  'pushbullet_enabled', 'email_enabled', 'webpush_enabled'];
const NOTIF_TEXT_FIELDS = ['discord_webhook', 'discord_user_id', 'pushover_user_key', 'pushover_application_token',
  'pushover_sound', 'telegram_chat_id', 'telegram_message_thread_id', 'pushbullet_access_token', 'email_address', 'pgp_key'];

router.post('/user/settings', (req, res) => {
  const userId = req.session.plexUser.id;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const has = (key) => body[key] !== undefined;

  // ── Validate everything first ──
  for (const field of [...USER_PREF_TEXT_FIELDS, ...NOTIF_TEXT_FIELDS]) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    const max = field === 'pgp_key' ? 20000 : 2048;
    if ((typeof v !== 'string' && typeof v !== 'number') || String(v).length > max) {
      return res.status(400).json({ error: `Invalid ${field}` });
    }
  }
  if (has('review_privacy') && body.review_privacy !== null && !['public', 'private'].includes(body.review_privacy)) {
    return res.status(400).json({ error: 'Invalid review_privacy' });
  }
  // Shape check only — a bad address would just bounce, but this keeps obvious
  // junk (and anything header-injection shaped) out of the mailer.
  let newEmailAddress;
  if (typeof body.email_address === 'string' && body.email_address.trim()) {
    const addr = body.email_address.trim();
    if (addr.length > 254 || !/^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/.test(addr)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }
    newEmailAddress = addr;
  } else if (has('email_address')) {
    newEmailAddress = null;
  }
  // A personal webhook must be Discord's own HTTPS webhook endpoint, so a user
  // can't point server-originated requests at internal services.
  let newDiscordWebhook;
  if (typeof body.discord_webhook === 'string' && body.discord_webhook.trim()) {
    if (!isDiscordWebhookUrl(body.discord_webhook)) {
      return res.status(400).json({ error: 'Discord webhook must be an https://discord.com/api/webhooks/… URL' });
    }
    newDiscordWebhook = body.discord_webhook.trim();
  } else if (has('discord_webhook')) {
    newDiscordWebhook = null;
  }

  // ── Build the partial update ──
  const oldPrefs = db.getUserPreferences(userId);
  // Admin-facing event toggles only exist for privileged users (the ones those
  // events are delivered to); everyone else keeps the stored default.
  const isPrivileged = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(userId));

  const preferences = {};
  for (const field of USER_PREF_TEXT_FIELDS) if (has(field)) preferences[field] = body[field] ? String(body[field]) : null;
  if (has('show_mature')) preferences.show_mature = body.show_mature === true || body.show_mature === 'true' || body.show_mature === 1;
  if (has('review_privacy')) preferences.review_privacy = body.review_privacy === 'private' ? 'private' : 'public';

  const notificationPrefs = {};
  for (const field of [...NOTIF_TOGGLE_FIELDS, ...(isPrivileged ? NOTIF_PRIVILEGED_TOGGLE_FIELDS : [])]) {
    if (has(field)) notificationPrefs[field] = body[field] !== false && body[field] !== 'false';
  }
  for (const field of NOTIF_FLAG_FIELDS) {
    if (has(field)) notificationPrefs[field] = body[field] === true || body[field] === 'true';
  }
  for (const field of NOTIF_TEXT_FIELDS) {
    if (has(field)) notificationPrefs[field] = body[field] ? String(body[field]) : null;
  }
  if (newEmailAddress !== undefined) notificationPrefs.email_address = newEmailAddress;
  if (newDiscordWebhook !== undefined) notificationPrefs.discord_webhook = newDiscordWebhook;

  db.updateOwnUserSettings(userId, { preferences, notificationPrefs });

  // Invalidate discover pool cache if any pref that affects pool selection changed
  const newPrefs = db.getUserPreferences(userId);
  const poolChanged = oldPrefs.show_mature !== newPrefs.show_mature
    || oldPrefs.region   !== newPrefs.region
    || oldPrefs.language !== newPrefs.language;
  if (poolChanged) {
    try { require('../services/discoverRecommender').invalidateUserCache(userId); } catch {}
  }
  // Toggling review privacy changes which reviews belong in the public feed.
  if (oldPrefs.review_privacy !== newPrefs.review_privacy) {
    reviewFeed.invalidateFeedCache();
  }
  res.json({ ok: true });
});

// ── Taste quiz ────────────────────────────────────────────────────────────────

// GET /api/user/taste — current taste entries + quiz state
router.get('/user/taste', (req, res) => {
  const userId = req.session.plexUser.id;
  res.json({
    entries: db.getUserTaste(userId),
    quiz_state: db.getTasteQuizState(userId),
  });
});

// PUT /api/user/taste — full replace of the user's taste set (quiz submit)
router.put('/user/taste', (req, res) => {
  const userId = req.session.plexUser.id;
  const { entries } = req.body || {};
  if (!Array.isArray(entries)) return res.status(400).json({ error: 'entries must be an array' });
  if (entries.length > 200) return res.status(400).json({ error: 'Too many taste entries' });
  const VALID_KINDS = ['genre', 'keyword', 'person', 'title', 'mood'];
  const VALID_SENTIMENTS = ['love', 'avoid'];
  for (const e of entries) {
    if (!e || !VALID_KINDS.includes(e.kind) || !VALID_SENTIMENTS.includes(e.sentiment)) {
      return res.status(400).json({ error: 'Invalid taste entry' });
    }
    if (typeof e.entity_name !== 'string' || !e.entity_name.trim() || e.entity_name.length > 200) {
      return res.status(400).json({ error: 'Invalid entity_name' });
    }
    if (e.media_type !== undefined && e.media_type !== null && !['movie', 'tv'].includes(e.media_type)) {
      return res.status(400).json({ error: 'Invalid media_type' });
    }
  }
  db.replaceUserTaste(userId, entries);
  db.setTasteQuizState(userId, 'done');
  // Taste feeds the preference profile — rebuild both recommenders
  try { recommender.invalidateUserCache(userId); } catch {}
  try { discoverRecommender.invalidateUserCache(userId); } catch {}
  res.json({ ok: true });
});

// POST /api/user/taste/skip — user declined the quiz; don't prompt again
router.post('/user/taste/skip', (req, res) => {
  const userId = req.session.plexUser.id;
  if (!db.getTasteQuizState(userId)) db.setTasteQuizState(userId, 'skipped');
  res.json({ ok: true });
});

// GET /api/user/taste/suggest?type=genre|keyword|person|title|mood&q=...
// Quiz option sources. Genres/moods are static lists; the rest hit TMDB —
// deliberately NOT library-scoped, the quiz must cover things you don't have.
router.get('/user/taste/suggest', async (req, res) => {
  const { type, q = '' } = req.query;
  const query = String(q).trim();
  try {
    if (type === 'genre') {
      const names = new Set([
        ...Object.keys(tmdbService.MOVIE_GENRE_MAP),
        ...Object.keys(tmdbService.TV_GENRE_MAP),
      ]);
      return res.json({ results: [...names].sort().map(name => ({ name })) });
    }
    if (type === 'mood') {
      const { MOODS } = require('../services/recommend/tasteConstants');
      return res.json({ results: MOODS.map(({ id, label, description, sentiment }) => ({ id, label, description, sentiment })) });
    }
    if (!query || query.length > 100) return res.json({ results: [] });
    if (type === 'person') return res.json({ results: await tmdbService.searchPerson(query) });
    if (type === 'keyword') return res.json({ results: await tmdbService.searchKeyword(query) });
    if (type === 'title') return res.json({ results: await tmdbService.searchTitles(query) });
    return res.status(400).json({ error: 'Invalid suggest type' });
  } catch (err) {
    logger.error('taste/suggest error:', err.message);
    res.status(500).json({ error: 'Suggest failed' });
  }
});

// POST /api/search/click — record that a search result was opened (interest signal)
router.post('/search/click', (req, res) => {
  const userId = req.session.plexUser.id;
  const { query, tmdbId, mediaType, title } = req.body || {};
  if (tmdbId !== undefined && !/^\d+$/.test(String(tmdbId))) return res.status(400).json({ error: 'Invalid tmdbId' });
  if (mediaType !== undefined && !['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid mediaType' });
  db.addSearchClick(userId, {
    query: typeof query === 'string' ? query.slice(0, 200) : null,
    tmdbId, mediaType,
    title: typeof title === 'string' ? title.slice(0, 300) : null,
  });
  res.json({ ok: true });
});

// ── Notification endpoints ─────────────────────────────────────────────────────

router.get('/notifications', (req, res) => {
  const userId = req.session.plexUser.id;
  const countOnly = req.query.countOnly === '1';
  const unreadCount = db.getUnreadNotificationCount(userId);
  if (countOnly) return res.json({ unreadCount });
  const notifications = db.getNotifications(userId, 20);
  const recentRead = db.getRecentReadNotifications(userId, 5);
  res.json({ notifications, recentRead, unreadCount });
});

// Body: { ids: [..] } marks those; { all: true } marks everything. An empty or
// missing ids list marks nothing. Returns the fresh unread count so the bell
// can reconcile.
router.post('/notifications/read', (req, res) => {
  const userId = req.session.plexUser.id;
  const { ids, all } = req.body || {};
  if (all === true) db.markAllNotificationsRead(userId);
  else db.markNotificationsRead(userId, Array.isArray(ids) ? ids : []);
  res.json({ ok: true, unreadCount: db.getUnreadNotificationCount(userId) });
});

router.post('/notifications/read-all', (req, res) => {
  const userId = req.session.plexUser.id;
  db.markAllNotificationsRead(userId);
  res.json({ ok: true, unreadCount: db.getUnreadNotificationCount(userId) });
});

router.delete('/notifications/:id', (req, res) => {
  const userId = req.session.plexUser.id;
  db.deleteNotification(userId, req.params.id);
  res.json({ ok: true });
});

router.post('/user/pushover/test', async (req, res) => {
  const { userKey } = req.body;
  if (!userKey) return res.json({ ok: false, error: 'No Pushover user key provided' });
  const config = pushoverAgent.getConfig();
  if (!config || !config.enabled) return res.json({ ok: false, error: 'Pushover is not enabled' });
  try {
    await pushoverAgent.sendTest(config.appToken, userKey);
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.post('/user/discord/test', async (req, res) => {
  const { discordUserId } = req.body;
  if (!discordUserId) return res.json({ ok: false, error: 'No Discord User ID provided' });
  const config = discordAgent.getConfig();
  if (!config || !config.enabled || config.mode !== 'bot') {
    return res.json({ ok: false, error: 'Discord bot mode is not enabled' });
  }
  try {
    await discordAgent.sendTest({ mode: 'bot', botToken: config.botToken, discordUserId, botUsername: config.botUsername });
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── Web push (browser notifications) ─────────────────────────────────────────

const webpushEnabled = () => { try { return !!JSON.parse(db.getSetting('webpush_agent', 'null'))?.enabled; } catch { return false; } };

// GET /api/user/webpush/vapid-key — public key the browser needs to subscribe
router.get('/user/webpush/vapid-key', (req, res) => {
  if (!webpushEnabled()) return res.status(404).json({ error: 'Browser notifications are not enabled by the admin' });
  const webpushAgent = require('../services/webpushAgent');
  res.json({ publicKey: webpushAgent.initVapid().public });
});

// POST /api/user/webpush/subscribe — register this browser for the signed-in user
// The endpoint must be an https push service, never loopback/private/localhost
// (webpushAgent.registerSubscription, shared with the legacy admin route).
// Subscribing is the opt-in, so the user's webpush channel flag is switched on.
router.post('/user/webpush/subscribe', (req, res) => {
  const webpushAgent = require('../services/webpushAgent');
  const result = webpushAgent.registerSubscription(req.session.plexUser.id, (req.body || {}).subscription);
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  res.json({ success: true });
});

// POST /api/user/webpush/unsubscribe — forget this browser's subscription
router.post('/user/webpush/unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint || typeof endpoint !== 'string') return res.status(400).json({ error: 'endpoint required' });
  const webpushAgent = require('../services/webpushAgent');
  webpushAgent.removeSubscription(req.session.plexUser.id, endpoint);
  res.json({ success: true });
});

// GET /api/user/webpush/subscriptions — how many devices this user has registered
router.get('/user/webpush/subscriptions', (req, res) => {
  const webpushAgent = require('../services/webpushAgent');
  const subs = webpushAgent.getUserSubscriptions(req.session.plexUser.id);
  res.json({ count: subs.length, endpoints: subs.map(s => s.endpoint) });
});

// POST /api/user/webpush/test — push a test to this user's own devices
router.post('/user/webpush/test', async (req, res) => {
  if (!webpushEnabled()) return res.json({ ok: false, error: 'Browser notifications are not enabled by the admin' });
  const webpushAgent = require('../services/webpushAgent');
  try {
    await webpushAgent.sendTestToUser(req.session.plexUser.id);
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── Monitors ──────────────────────────────────────────────────────────────────

// GET /api/monitors — list user's monitors
router.get('/monitors', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitors = db.getMonitors(userId);
  const result = monitors.map(m => ({
    ...m,
    criteria: db.getCriteria(m.id),
  }));
  res.json(result);
});

// POST /api/monitors — create monitor
router.post('/monitors', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const { name, enabled, matchMode, notifyPlex, notifyRequestable, criteria } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Monitor name is required' });

  const monitorId = db.createMonitor({
    userId,
    name: name.trim(),
    enabled: enabled !== false,
    matchMode: matchMode || 'ALL',
    notifyPlex: notifyPlex !== false,
    notifyRequestable: notifyRequestable !== false,
  });

  if (Array.isArray(criteria)) {
    for (const c of criteria) {
      if (c.type && c.entityName && monitorMatcher.VALID_CRITERION_TYPES.has(c.type)) {
        db.createCriteria({
          monitorId,
          type: c.type,
          entityId: c.entityId || null,
          entityName: c.entityName,
          metadata: c.metadata || null,
        });
      }
    }
  }

  const monitor = db.getMonitor(monitorId, userId);
  monitor.criteria = db.getCriteria(monitorId);
  res.json(monitor);
});

// GET /api/monitors/:id — get monitor detail
router.get('/monitors/:id', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
  monitor.criteria = db.getCriteria(monitor.id);
  res.json(monitor);
});

// PUT /api/monitors/:id — update monitor
router.put('/monitors/:id', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });

  const { name, enabled, matchMode, notifyPlex, notifyRequestable, criteria } = req.body;
  db.updateMonitor(monitor.id, userId, { name, enabled, matchMode, notifyPlex, notifyRequestable });

  // Optional full criteria replace: the editor sends the complete set so
  // removals persist and re-saves can't duplicate rows
  if (Array.isArray(criteria)) {
    const valid = criteria
      .filter(c => c.type && c.entityName && monitorMatcher.VALID_CRITERION_TYPES.has(c.type))
      .map(c => ({ type: c.type, entityId: c.entityId || null, entityName: c.entityName, metadata: c.metadata || null }));
    db.replaceCriteria(monitor.id, valid);
  }

  const updated = db.getMonitor(monitor.id, userId);
  updated.criteria = db.getCriteria(monitor.id);
  res.json(updated);
});

// DELETE /api/monitors/:id — delete monitor
router.delete('/monitors/:id', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
  db.deleteMonitor(monitor.id, userId);
  res.json({ ok: true });
});

// POST /api/monitors/:id/toggle — enable/disable monitor
router.post('/monitors/:id/toggle', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const { enabled } = req.body;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
  db.toggleMonitor(monitor.id, userId, enabled);
  const updated = db.getMonitor(monitor.id, userId);
  res.json(updated);
});

// POST /api/monitors/:id/criteria — add criterion
router.post('/monitors/:id/criteria', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
  const { type, entityId, entityName, metadata } = req.body;
  if (!type || !entityName) return res.status(400).json({ error: 'type and entityName are required' });
  if (!monitorMatcher.VALID_CRITERION_TYPES.has(type)) return res.status(400).json({ error: `Invalid criterion type: ${type}` });

  const criteriaId = db.createCriteria({
    monitorId: monitor.id,
    type,
    entityId: entityId || null,
    entityName,
    metadata: metadata || null,
  });
  const criterion = db.getCriteria(monitor.id).find(c => c.id === criteriaId);
  res.json(criterion);
});

// DELETE /api/monitors/:id/criteria/:criteriaId — remove criterion
router.delete('/monitors/:id/criteria/:criteriaId', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const monitor = db.getMonitor(req.params.id, userId);
  if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
  db.deleteCriteria(req.params.criteriaId, monitor.id);
  res.json({ ok: true });
});

// POST /api/monitors/quick — quick-create monitor from content context
router.post('/monitors/quick', requireAuth, (req, res) => {
  const userId = req.session.plexUser.id;
  const { name, criteria } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Monitor name is required' });
  if (!Array.isArray(criteria) || criteria.length === 0) return res.status(400).json({ error: 'At least one criterion is required' });

  const monitorId = db.createMonitor({
    userId,
    name: name.trim(),
    enabled: true,
    matchMode: 'ALL',
    notifyPlex: true,
    notifyRequestable: true,
  });

  for (const c of criteria) {
    if (c.type && c.entityName && monitorMatcher.VALID_CRITERION_TYPES.has(c.type)) {
      db.createCriteria({
        monitorId,
        type: c.type,
        entityId: c.entityId || null,
        entityName: c.entityName,
        metadata: c.metadata || null,
      });
    }
  }

  const monitor = db.getMonitor(monitorId, userId);
  monitor.criteria = db.getCriteria(monitorId);
  res.json(monitor);
});

// GET /api/monitors/criteria/suggest — autocomplete for criterion values
router.get('/monitors/criteria/suggest', requireAuth, async (req, res) => {
  try {
    const { type, q, limit } = req.query;
    const query = (q || '').trim();
    const maxLimit = Math.min(100, Math.max(1, parseInt(limit) || 20));

    if (type === 'genre') {
      const allGenres = new Set();
      const tmdbMovieGenres = Object.keys(tmdbService.MOVIE_GENRE_MAP || {});
      const tmdbTvGenres = Object.keys(tmdbService.TV_GENRE_MAP || {});
      tmdbMovieGenres.forEach(g => allGenres.add(g));
      tmdbTvGenres.forEach(g => allGenres.add(g));
      let results = [...allGenres].sort();
      if (query) results = results.filter(g => g.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results.slice(0, maxLimit) });
    }

    if (type === 'media_type') {
      const types = ['movie', 'tv'];
      let results = types;
      if (query) results = results.filter(t => t.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results });
    }

    if (type === 'language') {
      const languages = ['English', 'Spanish', 'French', 'German', 'Japanese', 'Korean', 'Chinese', 'Italian', 'Portuguese', 'Russian'];
      let results = languages.sort();
      if (query) results = results.filter(l => l.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results.slice(0, maxLimit) });
    }

    // Library-derived suggestions come from the libraries this user may see
    if (type === 'country') {
      const pool = await libraryAccess.libraryPool(req.libraryAccess);
      const set = new Set();
      for (const item of pool) {
        for (const c of (item.countries || [])) { if (c) set.add(c); }
      }
      let results = [...set].sort();
      if (query) results = results.filter(c => c.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results.slice(0, maxLimit) });
    }

    // For cast, director, writer, studio, network, collection, keyword, producer
    // Reuse the facets endpoint logic
    const FACET_MAP = {
      cast: 'cast', director: 'directors', writer: 'writers',
      producer: 'producers', studio: 'studio', collection: 'collections',
    };
    const facetKey = FACET_MAP[type];
    if (facetKey) {
      const pool = await libraryAccess.libraryPool(req.libraryAccess);
      const set = new Set();
      for (const item of pool) {
        const val = item[facetKey];
        if (Array.isArray(val)) {
          for (const v of val) { if (v) set.add(String(v)); }
        } else if (val) {
          set.add(String(val));
        }
      }
      let results = [...set].sort();
      if (query) results = results.filter(v => v.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results.slice(0, maxLimit) });
    }

    // Network: use studio field from library
    if (type === 'network') {
      const pool = await libraryAccess.libraryPool(req.libraryAccess, { type: 'show' });
      const set = new Set();
      for (const item of pool) {
        if (item.studio) set.add(item.studio);
      }
      let results = [...set].sort();
      if (query) results = results.filter(v => v.toLowerCase().includes(query.toLowerCase()));
      return res.json({ values: results.slice(0, maxLimit) });
    }

    // Keyword: search TMDB cache
    if (type === 'keyword' && query) {
      const items = db.getAllTmdbCacheItems();
      const set = new Set();
      for (const item of items) {
        if (item.keywords && Array.isArray(item.keywords)) {
          for (const kw of item.keywords) {
            if (kw && kw.toLowerCase().includes(query.toLowerCase())) set.add(kw);
          }
        }
      }
      return res.json({ values: [...set].sort().slice(0, maxLimit) });
    }

    res.json({ values: [] });
  } catch (err) {
    res.json({ values: [] });
  }
});

// POST /api/monitors/evaluate — manual evaluation trigger (admin only)
router.post('/monitors/evaluate', requireAuth, async (req, res) => {
  const userId = req.session.plexUser.id;
  const isAdmin = db.isAdminUser(userId);
  if (!isAdmin) return res.status(403).json({ error: 'Admin only' });

  try {
    const [movies, tv] = await Promise.all([
      plexService.getLibraryItems(plexService.MOVIES_SECTION),
      plexService.getLibraryItems(plexService.TV_SECTION),
    ]);
    const pool = [...movies, ...tv];
    if (jellyfinService.isEnabled()) pool.push(...db.getLibraryItemsBySource('jellyfin'));
    const contents = pool.map(monitorMatcher.buildContentFromLibrary);
    const matches = await monitorMatcher.evaluateBatch(contents, 'plex');
    await monitorNotifier.sendMatches(matches, 'plex');
    res.json({ ok: true, matches: matches.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/rebuild-pool — force rebuild discover candidate pools + tmdb_cache
router.post('/admin/rebuild-pool', requireAuth, async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser);
  if (!isAdmin) return res.status(403).json({ error: 'Admin access required' });
  try {
    console.log('[admin] Force pool rebuild started by user', req.session.plexUser.id);
    await discoverRecommender.refreshSharedCandidatePools();
    await discoverRecommender.warmAllUserDiscoverCaches();
    console.log('[admin] Force pool rebuild complete');
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] Pool rebuild failed:', err);
    res.status(500).json({ error: 'Rebuild failed: ' + err.message });
  }
});

// ── Watch History ─────────────────────────────────────────────────────────────

// GET /api/history — user's watch history from Tautulli
router.get('/history', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(userId);

  const {
    mediaType = 'all',
    startDate = '',
    endDate = '',
    watchedStatus = 'all',
    search = '',
    sortBy = 'date',
    sortDir = 'desc',
    page = '1',
    perPage = '25',
    userIds = '',
    reviewedOnly = '',
  } = req.query;

  // "Reviewed only" filters to rows the requester has personally reviewed (reviews
  // are always own-only, even for admins viewing the aggregate).
  const reviewedByUserId = (reviewedOnly === '1' || reviewedOnly === 'true') ? userId : null;

  // Admins see an aggregate of all users by default; an explicit `userIds`
  // whitelist (comma-separated) narrows it down. Standard users only ever see
  // their own history regardless of the params they send.
  const includeUserIds = isAdmin && userIds
    ? String(userIds).split(',').map(s => s.trim()).filter(Boolean)
    : null;
  // Non-admins are locked to their own rows; admins query the aggregate.
  const ownUserId = isAdmin ? null : userId;

  const pageNum = Math.max(1, parseInt(page) || 1);
  const perPageNum = Math.min(100, Math.max(1, parseInt(perPage) || 25));

  // History is served from the local cache (populated by a background sync). On a
  // cold start with nothing cached yet, prime it once so the first load isn't empty.
  if (db.getWatchHistoryCount() === 0 && db.getSyncTime('watch_history') === 0) {
    try { await tautulliService.syncWatchHistory(); } catch { /* fall through to empty */ }
    // Jellyfin plays are mirrored by the same kind of all-users sync.
    if (jellyfinService.isEnabled()) {
      try { await jellyfinService.syncAllUsers(); } catch { /* fall through to empty */ }
    }
  }

  const result = db.queryWatchHistory({
    ownUserId,
    includeUserIds,
    mediaType,
    // Frontend sends date filters in ms; the cache stores watched_at in seconds.
    startDate: startDate ? Math.floor(parseInt(startDate) / 1000) : null,
    endDate: endDate ? Math.floor(parseInt(endDate) / 1000) : null,
    watchedStatus,
    search: search.trim(),
    sortBy,
    sortDir,
    page: pageNum,
    perPage: perPageNum,
    reviewedByUserId,
  });

  // Enrich each item (and, for grouped shows, each child episode) with TMDB ids,
  // the requester's own review, avatar, and a proxied poster. Identity resolves
  // through the archive too, so a title removed from (or re-added to) the
  // library stays reviewable from its history rows.
  const eligibility = new Map(); // identity → canReview, per request
  const enrich = (item) => {
    const ent = historyIdentity.resolveEntity(item.ratingKey)
      || (item.grandparentRatingKey ? historyIdentity.resolveEntity(item.grandparentRatingKey) : null);
    const effectiveLib = ent?.item || null;
    const tmdbId = effectiveLib?.tmdbId || null;
    // Reviews apply to any identified title. Items with a TMDB id are keyed by
    // it; items without one (e.g. YouTube/abridged content) fall back to the
    // rating_key so they can still be reviewed.
    const mediaTypeForReview = effectiveLib
      ? (effectiveLib.type === 'show' ? 'tv' : 'movie')
      : null;
    const reviewTmdbId = tmdbId ? Number(tmdbId) : null;
    const reviewRatingKey = ent?.ratingKey || null;

    // A row is "own" when it belongs to the requesting user. Reviews and review
    // controls only ever apply to your own watched content — admins never see or
    // touch other users' reviews.
    const isOwnWatch = item.userId == null || String(item.userId) === userId;

    let review = null;
    if (isOwnWatch && mediaTypeForReview) {
      if (reviewTmdbId) review = db.getReview(userId, mediaTypeForReview, reviewTmdbId);
      else if (reviewRatingKey) review = db.getReviewByRatingKey(userId, reviewRatingKey);
    }

    // Eligibility is per title, not per row: a short or 0% fragment of a title
    // the user finished elsewhere in their history is still reviewable.
    const historyType = item.mediaType === 'episode' ? 'tv' : 'movie';
    const entityKey = historyIdentity.entityKeyOf(item);
    let canReview = false;
    if (isOwnWatch) {
      const idKey = reviewTmdbId ? `${mediaTypeForReview}:t:${reviewTmdbId}` : `${historyType}:k:${reviewRatingKey || entityKey}`;
      if (!eligibility.has(idKey)) {
        eligibility.set(idKey, historyIdentity.hasWatchedInHistory(userId, mediaTypeForReview || historyType,
          reviewTmdbId ? { tmdbId: reviewTmdbId } : { ratingKey: reviewRatingKey || entityKey }));
      }
      canReview = !!review || eligibility.get(idKey);
    }

    // Tautulli user_thumb is typically an absolute avatar URL; Plex /library/
    // paths get proxied; Jellyfin avatars are already app-relative proxy paths.
    let userAvatarUrl = null;
    if (item.userThumb) {
      if (/^https?:\/\//i.test(item.userThumb)) userAvatarUrl = item.userThumb;
      else if (item.userThumb.startsWith('/library/')) userAvatarUrl = `/api/poster?path=${encodeURIComponent(item.userThumb)}`;
      else if (item.userThumb.startsWith('/api/')) userAvatarUrl = item.userThumb;
    }

    return {
      ...item,
      // duration stays in seconds (actual time watched); no runtime fallback.
      duration: item.duration || 0,
      tmdbId: reviewTmdbId,
      reviewMediaType: mediaTypeForReview,
      reviewRatingKey,
      contentRating: effectiveLib?.contentRating || null,
      isOwnWatch,
      canReview,
      // No identity at all: the review modal offers a TMDB search to link it —
      // only for a title the user watched enough to review once it's linked.
      matchable: canReview && !ent && !!entityKey,
      matchKey: canReview && !ent ? entityKey : null,
      userAvatarUrl,
      review: review ? {
        id: review.id,
        rating: review.rating,
        reviewText: review.review_text,
        spoiler: !!review.spoiler,
        rewatch: !!review.rewatch,
      } : null,
      posterUrl: item.thumb ? `/api/poster?path=${encodeURIComponent(item.thumb)}` : null,
      children: Array.isArray(item.children) ? item.children.map(enrich) : undefined,
    };
  };

  const items = result.items.map(enrich);

  res.json({ ...result, items });
});

// POST /api/history/match — link a history title the server couldn't identify
// (removed from the library before its identity was archived) to a TMDB title.
router.post('/history/match', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser) || db.getPrivilegedUserIds().includes(userId);
  const { ratingKey, mediaType, tmdbId } = req.body || {};
  if (typeof ratingKey !== 'string' || !ratingKey || ratingKey.length > 200) {
    return res.status(400).json({ error: 'ratingKey is required' });
  }
  try {
    const ent = await historyIdentity.matchManually({ userId, isAdmin, ratingKey, mediaType, tmdbId });
    res.json({
      tmdbId: ent?.item?.tmdbId ? Number(ent.item.tmdbId) : null,
      reviewMediaType: ent?.item ? (ent.item.type === 'show' ? 'tv' : 'movie') : mediaType,
      reviewRatingKey: ent?.ratingKey || null,
      title: ent?.item?.title || null,
      year: ent?.item?.year || null,
    });
  } catch (err) {
    if (err instanceof historyIdentity.MatchError) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: 'Match failed' });
  }
});

// GET /api/history/users — users present in cached history (admin only)
router.get('/history/users', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const isAdmin = !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(String(req.session.plexUser.id));
  if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });

  try {
    res.json({ users: db.getWatchHistoryUsers() });
  } catch (err) {
    res.json({ users: [] });
  }
});

// ── Reviews ───────────────────────────────────────────────────────────────────

// GET /api/reviews — current user's reviews
router.get('/reviews', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { page = '1', perPage = '50' } = req.query;
  const pageNum = Math.max(1, parseInt(page) || 1);
  const perPageNum = Math.min(100, Math.max(1, parseInt(perPage) || 50));
  const reviews = db.getUserReviews(userId, perPageNum, (pageNum - 1) * perPageNum);
  const total = db.getUserReviewsCount(userId);
  res.json({
    reviews: reviews.map(r => ({
      id: r.id,
      mediaType: r.media_type,
      tmdbId: r.tmdb_id,
      title: r.title,
      year: r.year,
      rating: r.rating,
      reviewText: r.review_text,
      spoiler: !!r.spoiler,
      rewatch: !!r.rewatch,
      watchedDate: r.watched_date,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    total,
    page: pageNum,
    totalPages: Math.ceil(total / perPageNum) || 1,
  });
});

// GET /api/reviews/:mediaType/:tmdbId — check for existing review
router.get('/reviews/:mediaType/:tmdbId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const { mediaType, tmdbId } = req.params;
  if (!['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid mediaType' });
  const review = db.getReview(String(req.session.plexUser.id), mediaType, Number(tmdbId));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  res.json({
    id: review.id,
    mediaType: review.media_type,
    tmdbId: review.tmdb_id,
    title: review.title,
    year: review.year,
    rating: review.rating,
    reviewText: review.review_text,
    spoiler: !!review.spoiler,
    rewatch: !!review.rewatch,
    watchedDate: review.watched_date,
    tmdbSyncedRating: review.tmdb_synced_rating ?? null,
    createdAt: review.created_at,
    updatedAt: review.updated_at,
  });
});

// Server-side match for the review textarea's maxLength — also what keeps the
// public full-review share image (and its render cost) bounded.
const REVIEW_TEXT_MAX = 2000;
const REVIEW_TITLE_MAX = 500;
function reviewTextError({ reviewText, title }) {
  if (reviewText != null && (typeof reviewText === 'object' || String(reviewText).length > REVIEW_TEXT_MAX)) {
    return `Review text must be at most ${REVIEW_TEXT_MAX} characters`;
  }
  if (title != null && (typeof title === 'object' || String(title).length > REVIEW_TITLE_MAX)) {
    return `Title must be at most ${REVIEW_TITLE_MAX} characters`;
  }
  return null;
}

// POST /api/reviews — create or update review
router.post('/reviews', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { mediaType, tmdbId, ratingKey, title, year, rating, reviewText, spoiler, rewatch, watchedDate } = req.body;

  if (!mediaType || (tmdbId == null && !ratingKey) || rating == null || !watchedDate) {
    return res.status(400).json({ error: 'mediaType, (tmdbId or ratingKey), rating, and watchedDate are required' });
  }
  const textError = reviewTextError({ reviewText, title });
  if (textError) return res.status(400).json({ error: textError });
  if (!['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid mediaType' });
  const ratingNum = Number(rating);
  if (ratingNum < 0.5 || ratingNum > 5.0 || ratingNum % 0.5 !== 0) {
    return res.status(400).json({ error: 'Rating must be between 0.5 and 5.0 in 0.5 increments' });
  }

  // You may only review content you have actually watched. Resolve the library
  // item on each server — by TMDB id, or by rating_key for items with no TMDB
  // match — then confirm a watch: Plex items against the user's own Tautulli
  // history, Jellyfin items against the mirrored played state in user_watched,
  // and any title (including one since removed from the library) against the
  // user's own cached watch history. Enforced here so it can't be bypassed.
  let libPlex = null, libJf = null;
  let resolvedKey = null; // rating_key identity of a review with no TMDB id
  if (tmdbId != null) {
    libPlex = db.getLibraryItemByTmdbId(Number(tmdbId), mediaType, 'plex') || null;
    libJf = db.getLibraryItemByTmdbId(Number(tmdbId), mediaType, 'jellyfin') || null;
  } else {
    const ent = historyIdentity.resolveEntity(String(ratingKey));
    if (ent?.live) {
      if (ent.item.source === 'jellyfin') libJf = ent.item;
      else libPlex = ent.item;
    }
    resolvedKey = ent?.ratingKey || null;
  }
  // getLibraryItemByTmdbId returns a raw row (rating_key); getLibraryItemByKey
  // returns a mapped item (ratingKey).
  const keyOf = (lib) => String(lib.rating_key ?? lib.ratingKey);
  let hasWatched = false;
  if (libPlex && !userId.startsWith('jf_')) {
    const watchedKeys = mediaType === 'movie'
      ? await tautulliService.getWatchedMovieKeys(userId)
      : await tautulliService.getWatchedShowKeys(userId);
    hasWatched = watchedKeys.has(keyOf(libPlex));
  }
  if (!hasWatched) {
    const dbWatched = db.getWatchedKeysFromDb(userId);
    if (libJf && dbWatched.has(keyOf(libJf))) hasWatched = true;
    if (!hasWatched && libPlex && dbWatched.has(keyOf(libPlex))) hasWatched = true;
  }
  if (!hasWatched) {
    hasWatched = historyIdentity.hasWatchedInHistory(userId, mediaType,
      tmdbId != null ? { tmdbId: Number(tmdbId) } : { ratingKey: resolvedKey });
  }
  if (!hasWatched || (tmdbId == null && !resolvedKey)) {
    return res.status(403).json({ error: 'You can only review content you have watched' });
  }
  const libRatingKey = (libPlex || libJf) ? keyOf(libPlex || libJf) : resolvedKey;

  db.createReview({
    userId,
    mediaType,
    tmdbId: tmdbId != null ? Number(tmdbId) : null,
    ratingKey: tmdbId != null ? null : libRatingKey,
    title: title || '',
    year: year != null ? Number(year) : null,
    rating: ratingNum,
    reviewText: reviewText || '',
    spoiler: !!spoiler,
    rewatch: !!rewatch,
    watchedDate: Number(watchedDate),
  });

  recommender.invalidateUserCache(userId);
  reviewFeed.invalidateFeedCache();

  // Mirror the rating into the user's personal Plex rating (0.5–5 → 0–10 scale)
  // and/or their Jellyfin like/dislike. Best-effort; never blocks the response.
  if (libPlex && !userId.startsWith('jf_')) {
    plexService.setUserRating(userId, keyOf(libPlex), ratingNum * 2).catch(() => {});
  }
  const reviewJfUserId = jellyfinIdentity(req);
  if (libJf && reviewJfUserId) {
    jellyfinService.syncReviewRating(reviewJfUserId, keyOf(libJf), ratingNum).catch(() => {});
  }

  const review = tmdbId != null
    ? db.getReview(userId, mediaType, Number(tmdbId))
    : db.getReviewByRatingKey(userId, libRatingKey);
  reviewCardCache.invalidate(review.id);
  res.json({
    id: review.id,
    mediaType: review.media_type,
    tmdbId: review.tmdb_id,
    ratingKey: review.rating_key,
    title: review.title,
    year: review.year,
    rating: review.rating,
    reviewText: review.review_text,
    spoiler: !!review.spoiler,
    rewatch: !!review.rewatch,
    watchedDate: review.watched_date,
    tmdbSyncedRating: review.tmdb_synced_rating ?? null,
  });
});

// Library rows (per source) a review attaches to, for mirroring ratings out.
function reviewLibRows(review) {
  if (review.tmdb_id != null) {
    return {
      plex: db.getLibraryItemByTmdbId(review.tmdb_id, review.media_type, 'plex') || null,
      jf: db.getLibraryItemByTmdbId(review.tmdb_id, review.media_type, 'jellyfin') || null,
    };
  }
  const byKey = review.rating_key ? db.getLibraryItemByKey(String(review.rating_key)) : null;
  return byKey?.source === 'jellyfin' ? { plex: null, jf: byKey } : { plex: byKey, jf: null };
}

// PUT /api/reviews/:id — update review
router.put('/reviews/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  if (review.user_id !== userId) return res.status(403).json({ error: 'Forbidden' });

  const { title, year, rating, reviewText, spoiler, rewatch } = req.body;
  const textError = reviewTextError({ reviewText, title });
  if (textError) return res.status(400).json({ error: textError });
  if (rating != null) {
    const ratingNum = Number(rating);
    if (ratingNum < 0.5 || ratingNum > 5.0 || ratingNum % 0.5 !== 0) {
      return res.status(400).json({ error: 'Rating must be between 0.5 and 5.0 in 0.5 increments' });
    }
  }

  db.updateReview(review.id, userId, { title, year, rating, reviewText, spoiler, rewatch });
  recommender.invalidateUserCache(userId);
  reviewFeed.invalidateFeedCache();
  reviewCardCache.invalidate(review.id);
  const updated = db.getReviewById(review.id);

  // Push the (possibly changed) rating to the user's personal Plex rating
  // and/or Jellyfin like/dislike.
  if (rating != null) {
    const { plex: libPlex, jf: libJf } = reviewLibRows(updated);
    if (libPlex && !userId.startsWith('jf_')) {
      plexService.setUserRating(userId, String(libPlex.rating_key ?? libPlex.ratingKey), Number(updated.rating) * 2).catch(() => {});
    }
    const jfUserId = jellyfinIdentity(req);
    if (libJf && jfUserId) {
      jellyfinService.syncReviewRating(jfUserId, String(libJf.rating_key ?? libJf.ratingKey), Number(updated.rating)).catch(() => {});
    }
  }

  res.json({
    id: updated.id,
    mediaType: updated.media_type,
    tmdbId: updated.tmdb_id,
    ratingKey: updated.rating_key,
    title: updated.title,
    year: updated.year,
    rating: updated.rating,
    reviewText: updated.review_text,
    spoiler: !!updated.spoiler,
    rewatch: !!updated.rewatch,
    watchedDate: updated.watched_date,
    tmdbSyncedRating: updated.tmdb_synced_rating ?? null,
  });
});

// DELETE /api/reviews/:id
router.delete('/reviews/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  if (review.user_id !== userId) return res.status(403).json({ error: 'Forbidden' });

  // Clear the user's personal Plex rating / Jellyfin like (the review was the
  // source of truth).
  {
    const { plex: libPlex, jf: libJf } = reviewLibRows(review);
    if (libPlex && !userId.startsWith('jf_')) {
      plexService.setUserRating(userId, String(libPlex.rating_key ?? libPlex.ratingKey), -1).catch(() => {});
    }
    const jfUserId = jellyfinIdentity(req);
    if (libJf && jfUserId) {
      jellyfinService.syncReviewRating(jfUserId, String(libJf.rating_key ?? libJf.ratingKey), null).catch(() => {});
    }
  }

  db.deleteReview(review.id, userId);
  recommender.invalidateUserCache(userId);
  reviewFeed.invalidateFeedCache();
  reviewCardCache.invalidate(review.id);
  res.json({ success: true });
});

// ── Social Review Feed ────────────────────────────────────────────────────────

// GET /api/reviews/feed — public review feed
router.get('/reviews/feed', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const { page = '1', perPage = '20', followedOnly = 'false' } = req.query;
  const pageNum = Math.max(1, parseInt(page) || 1);
  const perPageNum = Math.min(100, Math.max(1, parseInt(perPage) || 20));
  const offset = (pageNum - 1) * perPageNum;
  const followedSet = new Set(db.getFollowedUserIds(currentUserId));

  // The global feed is a shared, user-independent dataset (counts are denormalized
  // columns) so it's served from the in-memory cache. The followed-only feed is
  // per-user, so it stays a live query.
  // Library poster/content rating follow what this viewer may access (Plex
  // sharing / Jellyfin policy); the review text is user content and stays.
  const access = req.libraryAccess;
  let reviews;
  let total;
  if (followedOnly === 'true') {
    const followedUserIds = Array.from(followedSet);
    reviews = db.getPublicReviews(perPageNum, offset, followedUserIds, access);
    total = db.getPublicReviewsCount(followedUserIds);
  } else {
    const cached = reviewFeed.getGlobalFeedPage(perPageNum, offset);
    if (cached) {
      // Cached rows carry any copy's artwork: re-resolve (on copies) for a restricted viewer
      reviews = access
        ? cached.rows.map(r => ({ ...r, ...db.reviewLibraryArt(r.tmdb_id, r.media_type, access) }))
        : cached.rows;
      total = cached.total;
    } else {
      // Deep pagination past the cached window — fall back to the DB.
      reviews = db.getPublicReviews(perPageNum, offset, null, access);
      total = db.getPublicReviewsCount(null);
    }
  }

  // Overlay the per-user flag that can't be cached: did *this* viewer react?
  const reactedSet = new Set(db.getUserReactedReviewIds(currentUserId, reviews.map(r => r.id)));

  res.json({
    reviews: reviews.map(r => ({
      id: r.id,
      userId: r.user_id,
      username: r.username || r.user_id,
      userAvatar: r.thumb || null,
      mediaType: r.media_type,
      tmdbId: r.tmdb_id,
      title: r.title,
      year: r.year,
      posterUrl: r.poster_url || null,
      contentRating: r.content_rating || '',
      rating: r.rating,
      reviewText: r.review_text,
      spoiler: !!r.spoiler,
      rewatch: !!r.rewatch,
      watchedDate: r.watched_date,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      reactionCount: r.reaction_count || 0,
      commentCount: r.comment_count || 0,
      hasReacted: reactedSet.has(r.id),
      isOwn: r.user_id === currentUserId,
      isFollowing: followedSet.has(r.user_id),
    })),
    total,
    page: pageNum,
    totalPages: Math.ceil(total / perPageNum) || 1,
  });
});

// GET /api/reviews/media/:mediaType/:tmdbId — every visible review of one
// title (public + the viewer's own), for the Reviews tab in the detail modal.
router.get('/reviews/media/:mediaType/:tmdbId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const { mediaType, tmdbId } = req.params;
  if (!['movie', 'tv'].includes(mediaType) || !/^\d+$/.test(String(tmdbId))) {
    return res.status(400).json({ error: 'Invalid media' });
  }
  const rows = db.getReviewsForMedia(mediaType, tmdbId, currentUserId);
  const reactedSet = new Set(db.getUserReactedReviewIds(currentUserId, rows.map(r => r.id)));
  const followedSet = new Set(db.getFollowedUserIds(currentUserId));
  // Same artwork resolution as the feed: the matching library item's thumb,
  // from a copy this viewer may access (none: no library poster/rating)
  const art = db.reviewLibraryArt(Number(tmdbId), mediaType, req.libraryAccess);
  res.json({
    reviews: rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      username: r.username || r.user_id,
      userAvatar: r.thumb || null,
      mediaType: r.media_type,
      tmdbId: r.tmdb_id,
      title: r.title,
      year: r.year,
      posterUrl: art.poster_url,
      contentRating: art.content_rating,
      rating: r.rating,
      reviewText: r.review_text,
      spoiler: !!r.spoiler,
      rewatch: !!r.rewatch,
      watchedDate: r.watched_date,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      reactionCount: r.reaction_count || 0,
      commentCount: r.comment_count || 0,
      hasReacted: reactedSet.has(r.id),
      isOwn: r.user_id === currentUserId,
      isFollowing: followedSet.has(r.user_id),
    })),
    total: rows.length,
  });
});

// GET /api/reviews/:id — single review by ID (for feed detail / share link)
router.get('/reviews/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  // Check privacy
  const prefs = db.getUserPreferences(review.user_id);
  if (prefs.review_privacy === 'private' && review.user_id !== currentUserId) {
    return res.status(404).json({ error: 'Review not found' });
  }
  const ku = db.prepare('SELECT username, thumb FROM known_users WHERE user_id = ?').get(review.user_id);
  const reactionCount = db.getReviewReactionCount(review.id);
  const commentCount = db.getReviewCommentCount(review.id);
  const hasReacted = db.hasUserReacted(review.id, currentUserId);
  const followedSet = new Set(db.getFollowedUserIds(currentUserId));
  // Resolve poster + content rating from a matching library item this viewer may access
  const art = db.reviewLibraryArt(review.tmdb_id, review.media_type, req.libraryAccess);
  res.json({
    id: review.id,
    userId: review.user_id,
    username: ku?.username || review.user_id,
    userAvatar: ku?.thumb || null,
    mediaType: review.media_type,
    tmdbId: review.tmdb_id,
    title: review.title,
    year: review.year,
    posterUrl: art.poster_url,
    contentRating: art.content_rating,
    rating: review.rating,
    reviewText: review.review_text,
    spoiler: !!review.spoiler,
    rewatch: !!review.rewatch,
    watchedDate: review.watched_date,
    createdAt: review.created_at,
    updatedAt: review.updated_at,
    reactionCount,
    commentCount,
    hasReacted,
    isOwn: review.user_id === currentUserId,
    isFollowing: followedSet.has(review.user_id),
  });
});

// POST /api/reviews/:id/react — toggle reaction
router.post('/reviews/:id/react', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  // Check privacy
  const prefs = db.getUserPreferences(review.user_id);
  if (prefs.review_privacy === 'private') {
    return res.status(403).json({ error: 'Cannot react to private reviews' });
  }
  const reacted = db.toggleReaction(review.id, currentUserId);
  const count = db.getReviewReactionCount(review.id);
  reviewFeed.invalidateFeedCache();
  res.json({ reacted, count });
});

// GET /api/reviews/:id/reactions — reaction info
router.get('/reviews/:id/reactions', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  // Don't leak reaction info for private reviews (parity with /comments and /react).
  const prefs = db.getUserPreferences(review.user_id);
  if (prefs.review_privacy === 'private' && review.user_id !== currentUserId) {
    return res.status(404).json({ error: 'Review not found' });
  }
  res.json({
    count: db.getReviewReactionCount(review.id),
    hasReacted: db.hasUserReacted(review.id, currentUserId),
  });
});

// ── Review Comments ───────────────────────────────────────────────────────────

// GET /api/reviews/:id/comments
router.get('/reviews/:id/comments', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  const prefs = db.getUserPreferences(review.user_id);
  if (prefs.review_privacy === 'private' && review.user_id !== currentUserId) {
    return res.status(404).json({ error: 'Review not found' });
  }
  const comments = db.getReviewComments(review.id);
  const authorIds = [...new Set(comments.map(c => c.user_id))];
  const kuRows = authorIds.length
    ? db.prepare('SELECT user_id, username, thumb FROM known_users WHERE user_id IN (' + authorIds.map(() => '?').join(',') + ')').all(...authorIds)
    : [];
  const kuMap = {};
  for (const ku of kuRows) kuMap[ku.user_id] = ku;
  res.json({
    comments: comments.map(c => ({
      id: c.id,
      userId: c.user_id,
      username: kuMap[c.user_id]?.username || c.user_id,
      userAvatar: kuMap[c.user_id]?.thumb || null,
      body: c.body,
      parentId: c.parent_id,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      isOwn: c.user_id === currentUserId,
    })),
  });
});

// POST /api/reviews/:id/comments
router.post('/reviews/:id/comments', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const review = db.getReviewById(Number(req.params.id));
  if (!review) return res.status(404).json({ error: 'Review not found' });
  const prefs = db.getUserPreferences(review.user_id);
  if (prefs.review_privacy === 'private') {
    return res.status(403).json({ error: 'Cannot comment on private reviews' });
  }
  const { body, parentId } = req.body;
  if (!body || !String(body).trim()) {
    return res.status(400).json({ error: 'Comment body is required' });
  }
  if (String(body).length > 1000) {
    return res.status(400).json({ error: 'Comment must be 1000 characters or less' });
  }
  // Validate parentId if provided
  let validParentId = null;
  if (parentId) {
    const parent = db.getReviewComment(Number(parentId));
    if (!parent || parent.review_id !== review.id) {
      return res.status(400).json({ error: 'Invalid parent comment' });
    }
    validParentId = Number(parentId);
  }
  const result = db.createReviewComment(review.id, currentUserId, body, validParentId);
  reviewFeed.invalidateFeedCache();
  const comment = db.getReviewComment(result.lastInsertRowid);
  const ku = db.prepare('SELECT username, thumb FROM known_users WHERE user_id = ?').get(currentUserId);
  res.status(201).json({
    id: comment.id,
    userId: comment.user_id,
    username: ku?.username || currentUserId,
    userAvatar: ku?.thumb || null,
    body: comment.body,
    parentId: comment.parent_id,
    createdAt: comment.created_at,
    isOwn: true,
  });
});

// PUT /api/reviews/comments/:commentId
router.put('/reviews/comments/:commentId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const comment = db.getReviewComment(Number(req.params.commentId));
  if (!comment) return res.status(404).json({ error: 'Comment not found' });
  if (comment.user_id !== currentUserId) return res.status(403).json({ error: 'Forbidden' });
  const { body } = req.body;
  if (!body || !String(body).trim()) {
    return res.status(400).json({ error: 'Comment body is required' });
  }
  if (String(body).length > 1000) {
    return res.status(400).json({ error: 'Comment must be 1000 characters or less' });
  }
  db.updateReviewComment(comment.id, currentUserId, body);
  const updated = db.getReviewComment(comment.id);
  res.json({
    id: updated.id,
    body: updated.body,
    updatedAt: updated.updated_at,
  });
});

// DELETE /api/reviews/comments/:commentId
router.delete('/reviews/comments/:commentId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const currentUserId = String(req.session.plexUser.id);
  const comment = db.getReviewComment(Number(req.params.commentId));
  if (!comment) return res.status(404).json({ error: 'Comment not found' });
  if (comment.user_id !== currentUserId) return res.status(403).json({ error: 'Forbidden' });
  db.deleteReviewComment(comment.id, currentUserId);
  reviewFeed.invalidateFeedCache();
  res.json({ success: true });
});

// ── Follow System ─────────────────────────────────────────────────────────────

// POST /api/users/init-follows — seed default follows on first visit
router.post('/users/init-follows', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  db.seedDefaultFollows(userId);
  res.json({ ok: true });
});

// POST /api/users/:userId/follow
router.post('/users/:userId/follow', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const followerId = String(req.session.plexUser.id);
  const followeeId = String(req.params.userId);
  if (followerId === followeeId) return res.status(400).json({ error: 'Cannot follow yourself' });
  const target = db.prepare('SELECT 1 FROM known_users WHERE user_id = ?').get(followeeId);
  if (!target) return res.status(404).json({ error: 'User not found' });
  db.followUser(followerId, followeeId);
  res.json({ following: true });
});

// DELETE /api/users/:userId/follow
router.delete('/users/:userId/follow', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const followerId = String(req.session.plexUser.id);
  const followeeId = String(req.params.userId);
  if (followerId === followeeId) return res.status(400).json({ error: 'Cannot unfollow yourself' });
  db.unfollowUser(followerId, followeeId);
  res.json({ following: false });
});

// GET /api/users/:userId/following — check if current user follows target
router.get('/users/:userId/following', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const followerId = String(req.session.plexUser.id);
  const followeeId = String(req.params.userId);
  res.json({ following: db.isFollowing(followerId, followeeId) });
});

// GET /api/users/:userId/followers — list followers
router.get('/users/:userId/followers', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.params.userId);
  const followerIds = db.getFollowers(userId);
  const kuRows = db.prepare('SELECT user_id, username, thumb FROM known_users WHERE user_id IN (' + followerIds.map(() => '?').join(',') + ')').all(...followerIds);
  const kuMap = {};
  for (const ku of kuRows) kuMap[ku.user_id] = ku;
  res.json({
    followers: followerIds.map(fid => ({
      userId: fid,
      username: kuMap[fid]?.username || fid,
      thumb: kuMap[fid]?.thumb || null,
    })),
    count: followerIds.length,
  });
});

// GET /api/users/:userId/following-list — list who user follows
router.get('/users/:userId/following-list', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.params.userId);
  const followingIds = db.getFollowing(userId);
  const kuRows = db.prepare('SELECT user_id, username, thumb FROM known_users WHERE user_id IN (' + followingIds.map(() => '?').join(',') + ')').all(...followingIds);
  const kuMap = {};
  for (const ku of kuRows) kuMap[ku.user_id] = ku;
  res.json({
    following: followingIds.map(fid => ({
      userId: fid,
      username: kuMap[fid]?.username || fid,
      thumb: kuMap[fid]?.thumb || null,
    })),
    count: followingIds.length,
  });
});

// GET /api/users/follow-stats — batch follow stats for multiple users
router.get('/users/follow-stats', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const { userIds } = req.query;
  if (!userIds) return res.json({});
  const ids = Array.isArray(userIds) ? userIds : String(userIds).split(',');
  res.json(db.getFollowStats(ids));
});

// GET /api/users/:userId/profile — get a user's profile
router.get('/users/:userId/profile', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const targetId = String(req.params.userId);
  const profile = db.getUserProfile(targetId);
  if (!profile) return res.status(404).json({ error: 'User not found' });
  const currentUserId = String(req.session.plexUser.id);
  const isOwn = targetId === currentUserId;
  const isFollowing = isOwn ? false : db.isFollowing(currentUserId, targetId);
  res.json({ ...profile, isOwn, isFollowing });
});

// PUT /api/users/profile — update current user's profile
router.put('/users/profile', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { bio, favoriteGenres, favoriteMedia } = req.body || {};
  if (bio !== undefined && typeof bio !== 'string') return res.status(400).json({ error: 'bio must be a string' });
  if (favoriteGenres !== undefined && !Array.isArray(favoriteGenres)) return res.status(400).json({ error: 'favoriteGenres must be an array' });
  if (favoriteMedia !== undefined && !Array.isArray(favoriteMedia)) return res.status(400).json({ error: 'favoriteMedia must be an array' });
  if (favoriteGenres && favoriteGenres.length > 5) return res.status(400).json({ error: 'Maximum 5 favorite genres allowed' });
  if (favoriteMedia && favoriteMedia.length > 5) return res.status(400).json({ error: 'Maximum 5 favorite media items allowed' });
  db.updateUserProfile(userId, { bio, favoriteGenres, favoriteMedia });
  // favorite_genres feed the recommender as weak priors — rebuild profiles
  if (favoriteGenres !== undefined || favoriteMedia !== undefined) {
    try { recommender.invalidateUserCache(userId); } catch {}
    try { discoverRecommender.invalidateUserCache(userId); } catch {}
  }
  res.json(db.getUserProfile(userId));
});

// GET /api/users/:userId/reviews — get a user's public reviews (paginated)
router.get('/users/:userId/reviews', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const targetId = String(req.params.userId);
  const currentUserId = String(req.session.plexUser.id);
  const { page = '1', perPage = '20' } = req.query;
  const pageNum = Math.max(1, parseInt(page) || 1);
  const perPageNum = Math.min(100, Math.max(1, parseInt(perPage) || 20));
  const offset = (pageNum - 1) * perPageNum;
  const isOwn = targetId === currentUserId;
  if (!isOwn) {
    const prefs = db.getUserPreferences(targetId);
    if (prefs.review_privacy === 'private') {
      return res.json({ reviews: [], total: 0, page: pageNum, totalPages: 1 });
    }
  }
  // Library poster/content rating follow what this viewer may access
  const reviews = db.getUserPublicReviews(targetId, perPageNum, offset, req.libraryAccess);
  const total = db.getUserPublicReviewsCount(targetId);
  const followedSet = new Set(db.getFollowedUserIds(currentUserId));
  const reactedSet = new Set(db.getUserReactedReviewIds(currentUserId, reviews.map(r => r.id)));
  res.json({
    reviews: reviews.map(r => ({
      id: r.id,
      userId: r.user_id,
      username: r.username || r.user_id,
      userAvatar: r.thumb || null,
      mediaType: r.media_type,
      tmdbId: r.tmdb_id,
      title: r.title,
      year: r.year,
      posterUrl: r.poster_url || null,
      contentRating: r.content_rating || '',
      rating: r.rating,
      reviewText: r.review_text,
      spoiler: !!r.spoiler,
      rewatch: !!r.rewatch,
      watchedDate: r.watched_date,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      reactionCount: r.reaction_count || 0,
      commentCount: r.comment_count || 0,
      hasReacted: reactedSet.has(r.id),
      isOwn: r.user_id === currentUserId,
      isFollowing: followedSet.has(r.user_id),
    })),
    total,
    page: pageNum,
    totalPages: Math.ceil(total / perPageNum) || 1,
  });
});

// ── TMDB Per-User Integration ─────────────────────────────────────────────────

function getAppUrl(req) {
  return process.env.APP_URL || req.appUrl || `${req.protocol}://${req.get('host')}`;
}

function isInternalUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h.startsWith('192.168.') ||
      h.startsWith('10.') || h.startsWith('172.16.') || h.endsWith('.local') ||
      h.includes('internal');
  } catch {
    return true;
  }
}

// GET /api/tmdb/reviews/:mediaType/:tmdbId — public TMDB reviews for a title
// (TVDB has no reviews API, so TMDB is the only external source).
router.get('/tmdb/reviews/:mediaType/:tmdbId', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const { mediaType, tmdbId } = req.params;
  if (!['movie', 'tv'].includes(mediaType) || !/^\d+$/.test(String(tmdbId))) {
    return res.status(400).json({ error: 'Invalid media' });
  }
  if (!db.hasTmdbKey()) return res.json({ reviews: [], available: false });
  try {
    const reviews = await tmdbService.getReviews(Number(tmdbId), mediaType);
    res.json({ reviews, available: true });
  } catch (err) {
    res.status(502).json({ error: err.message || 'TMDB reviews unavailable' });
  }
});

// GET /api/tmdb/connection — get current user's TMDB connection status (no secrets)
router.get('/tmdb/connection', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const conn = db.getTmdbConnection(userId);
  if (!conn) {
    return res.json({ connected: false });
  }
  res.json({
    connected: true,
    accountId: conn.account_id,
    status: conn.status,
    connectedAt: new Date(conn.connected_at * 1000).toISOString(),
    lastVerifiedAt: conn.last_verified_at ? new Date(conn.last_verified_at * 1000).toISOString() : null,
  });
});

// POST /api/tmdb/connect/initiate — start OAuth flow, return auth URL
router.post('/tmdb/connect/initiate', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const { requestToken, expiresAt } = await tmdbIntegration.createRequestToken();
    const callbackUrl = `${getAppUrl(req)}/api/tmdb/connect/callback`;
    const authUrl = `https://www.themoviedb.org/authenticate/${requestToken}?redirect_to=${encodeURIComponent(callbackUrl)}`;

    if (isInternalUrl(callbackUrl)) {
      console.warn(`[tmdb] Callback URL appears to be internal: ${callbackUrl}. TMDB won't be able to reach it.`);
    }

    req.session._tmdbRequestToken = requestToken;
    res.json({ authUrl, expiresAt });
  } catch (err) {
    if (err.message === 'TMDB API key not configured') {
      return res.status(503).json({ error: 'TMDB API key not configured by admin' });
    }
    console.error('[tmdb] Failed to create request token:', err);
    res.status(500).json({ error: 'Failed to initiate TMDB connection: ' + err.message });
  }
});

// GET /api/tmdb/connect/callback?request_token=xxx&approved=true — exchange request token for session
router.get('/tmdb/connect/callback', async (req, res) => {
  // TMDB redirects back with ?request_token=XXX&approved=true; fall back to the
  // token we stashed in the session at initiate time.
  const token = req.query.request_token || req.session._tmdbRequestToken;
  const approved = req.query.approved;
  if (approved === 'false' || approved === 'denied') {
    return res.send('<html><body><p>TMDB connection was cancelled. You can close this window.</p><script>window.close()</script></body></html>');
  }
  if (!token) {
    return res.status(400).send('<html><body><h1>Error</h1><p>No token provided.</p></body></html>');
  }

  try {
    const { sessionId, accountId } = await tmdbIntegration.requestTokenToSession(token);
    const encrypted = cryptoUtil.encrypt(sessionId);

    // If the user is authenticated in this session, store the connection
    if (req.session?.plexUser) {
      const userId = String(req.session.plexUser.id);
      db.createTmdbConnection(userId, encrypted, accountId);
      req.session.cookietmdbConnected = 1;
      delete req.session._tmdbRequestToken;
      res.send('<html><body><p>Connected to TMDB. You can close this window.</p><script>window.close()</script></body></html>');
    } else {
      // Store token in a short-lived cookie so the user can log in first
      res.cookie('tmdb_pending_token', token, { maxAge: 600000, httpOnly: true, sameSite: 'lax' });
      res.redirect(`${getAppUrl(req)}/`);
    }
  } catch (err) {
    console.error('[tmdb] Callback failed:', err);
    res.status(500).send('<html><body><h1>Connection Failed</h1><p>Could not connect to TMDB. Please try again.</p></body></html>');
  }
});

// POST /api/tmdb/disconnect — remove TMDB connection
router.post('/tmdb/disconnect', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const conn = db.getTmdbConnection(userId);
  if (!conn) return res.status(400).json({ error: 'No TMDB connection to remove' });

  try {
    const sessionId = cryptoUtil.decrypt(conn.session_id);
    await tmdbIntegration.deleteSession(sessionId).catch(() => {});
  } catch (err) {
    console.warn('[tmdb] Failed to delete remote session:', err.message);
  }

  db.deleteTmdbConnection(userId);
  res.json({ success: true });
});

// POST /api/tmdb/verify — verify session is still valid
router.post('/tmdb/verify', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const conn = db.getTmdbConnection(userId);
  if (!conn) return res.status(400).json({ error: 'No TMDB connection' });

  try {
    const sessionId = cryptoUtil.decrypt(conn.session_id);
    await tmdbIntegration.getAccountInfo(conn.account_id, sessionId);
    db.updateTmdbConnectionVerified(userId);
    res.json({ verified: true, status: 'connected' });
  } catch (err) {
    if (err instanceof tmdbIntegration.ExpiredSessionError) {
      db.updateTmdbConnectionStatus(userId, 'needs_reconnect');
      return res.status(401).json({ error: 'TMDB session expired. Please reconnect.', status: 'needs_reconnect' });
    }
    console.warn('[tmdb] Verify failed:', err.message);
    res.status(500).json({ error: 'Verification failed: ' + err.message });
  }
});

// POST /api/tmdb/sync-rating — push review rating to TMDB
router.post('/tmdb/sync-rating', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { reviewId } = req.body;

  const review = db.getReviewById(Number(reviewId));
  if (!review || review.user_id !== userId) {
    return res.status(404).json({ error: 'Review not found' });
  }

  const conn = db.getTmdbConnection(userId);
  if (!conn) return res.status(400).json({ error: 'No TMDB connection' });
  if (conn.status === 'needs_reconnect') {
    return res.status(401).json({ error: 'TMDB session expired. Please reconnect.', status: 'needs_reconnect' });
  }

  try {
    const sessionId = cryptoUtil.decrypt(conn.session_id);
    const mapped = mapReviewToTmdb(review);
    await tmdbIntegration.setRating(sessionId, mapped.mediaType, mapped.tmdbId, mapped.value);
    db.setReviewTmdbSyncedRating(review.id, userId, review.rating);
    db.updateTmdbConnectionVerified(userId);
    res.json({ success: true, tmdbRating: mapped.value });
  } catch (err) {
    if (err instanceof tmdbIntegration.ExpiredSessionError) {
      db.updateTmdbConnectionStatus(userId, 'needs_reconnect');
      return res.status(401).json({ error: 'TMDB session expired. Please reconnect.', status: 'needs_reconnect' });
    }
    if (err instanceof tmdbIntegration.RateLimitError) {
      return res.status(429).json({ error: 'TMDB rate limited. Rating saved locally.', retryAfter: err.retryAfter });
    }
    console.warn('[tmdb] Sync rating failed:', err.message);
    res.status(502).json({ error: 'Failed to push rating to TMDB. Rating saved locally.' });
  }
});

// DELETE /api/tmdb/sync-rating — remove TMDB rating
router.delete('/tmdb/sync-rating', async (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = String(req.session.plexUser.id);
  const { reviewId } = req.body;

  const review = db.getReviewById(Number(reviewId));
  if (!review || review.user_id !== userId) {
    return res.status(404).json({ error: 'Review not found' });
  }

  const conn = db.getTmdbConnection(userId);
  if (!conn) return res.status(400).json({ error: 'No TMDB connection' });

  try {
    const sessionId = cryptoUtil.decrypt(conn.session_id);
    await tmdbIntegration.deleteRating(sessionId, review.media_type, review.tmdb_id);
    db.setReviewTmdbSyncedRating(review.id, userId, null);
    res.json({ success: true });
  } catch (err) {
    if (err instanceof tmdbIntegration.ExpiredSessionError) {
      db.updateTmdbConnectionStatus(userId, 'needs_reconnect');
      return res.status(401).json({ error: 'TMDB session expired. Please reconnect.', status: 'needs_reconnect' });
    }
    console.warn('[tmdb] Delete rating failed:', err.message);
    res.status(502).json({ error: 'Failed to remove TMDB rating.' });
  }
});

// ── Movie Night ──────────────────────────────────────────────────────────────
// Groups of users (plus in-house personas for shared accounts) sharing a watch
// list with +1/-1 votes, comments, weekday themes and a round-robin rotation.

function movieNightActor(req) {
  return String(req.session.plexUser.id);
}

function movieNightPrivileged(req) {
  const userId = movieNightActor(req);
  return !!(req.session.isAdmin || req.session.isPlexAdminUser)
    || db.getPrivilegedUserIds().includes(userId);
}

// Resolves the group from :id and enforces membership. Sends the error response
// and returns null when the caller may not proceed.
function requireMovieNightMember(req, res, { hostOnly = false } = {}) {
  const groupId = Number(req.params.id);
  const group = db.getMovieNightGroup(groupId);
  if (!group) { res.status(404).json({ error: 'Group not found' }); return null; }
  const userId = movieNightActor(req);
  const privileged = movieNightPrivileged(req);
  if (!privileged && !db.isMovieNightMember(groupId, userId)) {
    res.status(403).json({ error: 'Not a member of this movie night' });
    return null;
  }
  if (hostOnly && !privileged && !db.isMovieNightHost(groupId, userId)) {
    res.status(403).json({ error: 'Host only' });
    return null;
  }
  return { group, userId, privileged };
}

// Whether a viewer (their library access) can't open an entry's title.
function movieNightEntryRestricted(row, access) {
  return libraryTitleRestricted(access, { ratingKey: row.rating_key, tmdbId: row.tmdb_id, mediaType: row.media_type });
}

// `access` is the viewer's (req.libraryAccess). An entry whose title sits in a
// library they can't access keeps its title and votes — group content — but
// loses the library poster and rating key, flagged `restricted: true`.
function movieNightEntryPayload(row, access) {
  const restricted = movieNightEntryRestricted(row, access);
  return {
    id: row.id,
    groupId: row.group_id,
    mediaType: row.media_type,
    tmdbId: row.tmdb_id,
    ratingKey: restricted ? null : row.rating_key,
    title: row.title,
    year: row.year,
    thumb: restricted ? null : row.thumb,
    ...(restricted ? { restricted: true } : {}),
    status: row.status,
    addedAt: row.added_at,
    watchedAt: row.watched_at,
    addedBy: row.added_by,
    addedByUsername: row.added_by_username || row.added_by,
    addedByAvatar: row.added_by_thumb || null,
    persona: row.persona_id ? { id: row.persona_id, name: row.persona_name, emoji: row.persona_emoji || null } : null,
    netVotes: Number(row.net_votes || 0),
    userVote: row.user_vote == null ? null : Number(row.user_vote),
    commentCount: Number(row.comment_count || 0),
  };
}

function movieNightIdentityName(userId) {
  const ku = db.getKnownUserById(userId);
  return { username: ku?.username || userId, avatar: ku?.thumb || null };
}

// Fan-out helper: notifies every human member of a group (optionally excluding
// the actor), gated on a per-user preference key when one is given. The event
// type follows the preference (pick → movie_night_added, comment →
// movie_night_comment); the pref key itself is not an event type.
const MOVIE_NIGHT_EVENT_FOR_PREF = {
  notify_movie_night_added: 'movie_night_added',
  notify_movie_night_comment: 'movie_night_comment',
};
// With an `entry`, members who can't access its title get no poster.
function notifyMovieNightMembers({ group, exceptUserId, title, body, data, prefKey, entry = null }) {
  const type = MOVIE_NIGHT_EVENT_FOR_PREF[prefKey] || 'movie_night_invite';
  for (const member of db.getMovieNightGroupMembers(group.id)) {
    if (exceptUserId && member.user_id === exceptUserId) continue;
    if (prefKey) {
      const prefs = db.getUserNotificationPrefs(member.user_id);
      if (!prefs[prefKey]) continue;
    }
    const memberData = entry && data?.thumb && movieNightEntryRestricted(entry, libraryAccess.forUser(member.user_id))
      ? { ...data, thumb: null }
      : data;
    const notifId = db.createOrBundleNotification({
      userId: member.user_id, type, title, body, data: memberData,
    });
    enqueueForUser({
      notificationId: notifId,
      userId: member.user_id,
      payload: { type, title, body, posterUrl: memberData?.thumb || null, userId: member.user_id },
    });
  }
}

// GET /api/movie-night/groups
router.get('/movie-night/groups', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = movieNightActor(req);
  const privileged = movieNightPrivileged(req);
  const weekday = new Date().getDay();
  const access = req.libraryAccess;
  const groups = db.getMovieNightGroupsForUser(userId).map(g => {
    const members = db.getMovieNightGroupMembers(g.id);
    // Viewer-masked: no posters of titles in libraries they can't access
    const entries = db.getMovieNightEntries(g.id, { userId }).map(e => movieNightEntryPayload(e, access));
    const next = db.getMovieNightNextPick(g.id);
    return {
      id: g.id,
      name: g.name,
      themeEmoji: g.theme_emoji,
      mode: g.mode,
      eventAt: g.event_at,
      rotateMode: !!g.rotate_mode,
      isHost: !!g.is_host || privileged,
      createdBy: g.created_by,
      memberCount: members.length,
      members: members.map(m => ({ userId: m.user_id, username: m.username || m.user_id, avatar: m.thumb || null, role: m.role })),
      posterCollage: entries.filter(e => e.thumb).slice(0, 4).map(e => e.thumb),
      entryCount: entries.length,
      tonightTheme: db.getTonightMovieNightTheme(g.id, weekday),
      nextUp: next?.entry ? { ...movieNightEntryPayload(next.entry, access), forName: next.identity?.name || null, fallback: !!next.fallback } : null,
    };
  });
  res.json({ groups });
});

// POST /api/movie-night/groups
router.post('/movie-night/groups', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = movieNightActor(req);
  const { name, themeEmoji, mode, eventAt, rotateMode, memberIds, personas } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Group name is required' });
  if (!['scheduled', 'recurring', 'rolling'].includes(mode)) return res.status(400).json({ error: 'Invalid mode' });
  const group = db.createMovieNightGroup({
    name: String(name).trim().slice(0, 80),
    themeEmoji: themeEmoji ? String(themeEmoji).slice(0, 8) : null,
    mode,
    eventAt: eventAt ? Number(eventAt) : null,
    createdBy: userId,
    rotateMode: !!rotateMode,
  });
  for (const id of (Array.isArray(memberIds) ? memberIds : [])) {
    if (id && String(id) !== userId && db.getKnownUserById(String(id))) db.addMovieNightMember(group.id, String(id));
  }
  for (const p of (Array.isArray(personas) ? personas : [])) {
    if (p && String(p.displayName || '').trim()) {
      db.addMovieNightPersona(group.id, String(p.displayName).trim().slice(0, 40), p.avatarEmoji ? String(p.avatarEmoji).slice(0, 8) : null, userId);
    }
  }
  notifyMovieNightMembers({
    group, exceptUserId: userId,
    title: `You were added to Movie Night "${group.name}"`,
    body: 'A movie night group wants you in.',
    data: { groupId: group.id },
  });
  res.status(201).json({ group: db.getMovieNightGroup(group.id) });
});

// GET /api/movie-night/member-candidates
router.get('/movie-night/member-candidates', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ users: db.getKnownUsers() });
});

// GET /api/movie-night/nightly — tonight's nights across the caller's groups
router.get('/movie-night/nightly', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const userId = movieNightActor(req);
  const now = Math.floor(Date.now() / 1000);
  const weekday = new Date().getDay();
  const nights = [];
  for (const g of db.getMovieNightGroupsForUser(userId)) {
    const theme = db.getTonightMovieNightTheme(g.id, weekday);
    const scheduledTonight = g.mode === 'scheduled' && g.event_at && g.event_at >= now && g.event_at <= now + 86400;
    if (g.mode === 'recurring' && theme) {
      nights.push({ groupId: g.id, name: g.name, themeEmoji: g.theme_emoji, mode: g.mode, theme, eventAt: null });
    } else if (scheduledTonight) {
      nights.push({ groupId: g.id, name: g.name, themeEmoji: g.theme_emoji, mode: g.mode, theme, eventAt: g.event_at });
    }
  }
  res.json({ nights });
});

// GET /api/movie-night/groups/:id
router.get('/movie-night/groups/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const { group, userId } = ctx;
  res.json({
    group: { ...group, isHost: ctx.privileged || db.isMovieNightHost(group.id, userId) },
    members: db.getMovieNightGroupMembers(group.id),
    personas: db.getMovieNightPersonas(group.id),
    themes: db.getMovieNightThemes(group.id),
    rotation: db.getMovieNightRotation(group.id),
    identities: db.getMovieNightIdentities(group.id),
  });
});

// PATCH /api/movie-night/groups/:id
router.patch('/movie-night/groups/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  const { name, themeEmoji, mode, eventAt, rotateMode } = req.body || {};
  if (mode !== undefined && !['scheduled', 'recurring', 'rolling'].includes(mode)) {
    return res.status(400).json({ error: 'Invalid mode' });
  }
  const group = db.updateMovieNightGroup(ctx.group.id, {
    name: name !== undefined ? String(name).trim().slice(0, 80) : undefined,
    themeEmoji: themeEmoji !== undefined ? (themeEmoji ? String(themeEmoji).slice(0, 8) : null) : undefined,
    mode,
    eventAt: eventAt !== undefined ? (eventAt ? Number(eventAt) : null) : undefined,
    rotateMode: rotateMode !== undefined ? !!rotateMode : undefined,
  });
  res.json({ group });
});

// DELETE /api/movie-night/groups/:id
router.delete('/movie-night/groups/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  db.deleteMovieNightGroup(ctx.group.id);
  res.json({ success: true });
});

// POST /api/movie-night/groups/:id/members
router.post('/movie-night/groups/:id/members', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  const target = String(req.body?.userId || '').trim();
  if (!target || !db.getKnownUserById(target)) return res.status(400).json({ error: 'Unknown user' });
  db.addMovieNightMember(ctx.group.id, target);
  notifyMovieNightMembers({
    group: ctx.group, exceptUserId: target,
    title: `You were added to Movie Night "${ctx.group.name}"`,
    body: `${movieNightIdentityName(ctx.userId).username} added you to the group.`,
    data: { groupId: ctx.group.id },
  });
  res.status(201).json({ members: db.getMovieNightGroupMembers(ctx.group.id) });
});

// DELETE /api/movie-night/groups/:id/members/:userId
router.delete('/movie-night/groups/:id/members/:userId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  db.removeMovieNightMember(ctx.group.id, String(req.params.userId));
  res.json({ members: db.getMovieNightGroupMembers(ctx.group.id) });
});

// POST /api/movie-night/groups/:id/personas — any member may add in-house voters
router.post('/movie-night/groups/:id/personas', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const displayName = String(req.body?.displayName || '').trim();
  if (!displayName) return res.status(400).json({ error: 'Persona name is required' });
  const persona = db.addMovieNightPersona(
    ctx.group.id, displayName.slice(0, 40),
    req.body?.avatarEmoji ? String(req.body.avatarEmoji).slice(0, 8) : null,
    ctx.userId,
  );
  res.status(201).json({ persona });
});

// PATCH /api/movie-night/personas/:personaId
router.patch('/movie-night/personas/:personaId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const persona = db.getMovieNightPersona(Number(req.params.personaId));
  if (!persona) return res.status(404).json({ error: 'Persona not found' });
  req.params.id = String(persona.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const updated = db.updateMovieNightPersona(persona.id, {
    displayName: req.body?.displayName !== undefined ? String(req.body.displayName).trim().slice(0, 40) : undefined,
    avatarEmoji: req.body?.avatarEmoji !== undefined ? (req.body.avatarEmoji ? String(req.body.avatarEmoji).slice(0, 8) : null) : undefined,
  });
  res.json({ persona: updated });
});

// DELETE /api/movie-night/personas/:personaId
router.delete('/movie-night/personas/:personaId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const persona = db.getMovieNightPersona(Number(req.params.personaId));
  if (!persona) return res.status(404).json({ error: 'Persona not found' });
  req.params.id = String(persona.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  db.deleteMovieNightPersona(persona.id);
  res.json({ success: true });
});

// GET /api/movie-night/groups/:id/entries?status=active|watched|all
router.get('/movie-night/groups/:id/entries', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const status = ['active', 'watched', 'all'].includes(req.query.status) ? req.query.status : 'active';
  const rows = db.getMovieNightEntries(ctx.group.id, { userId: ctx.userId, status });
  res.json({ entries: rows.map(r => movieNightEntryPayload(r, req.libraryAccess)) });
});

// POST /api/movie-night/groups/:id/entries
router.post('/movie-night/groups/:id/entries', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const { mediaType, tmdbId, ratingKey, title, year, thumb, personaId } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Title is required' });
  if (!['movie', 'tv'].includes(mediaType)) return res.status(400).json({ error: 'Invalid media type' });
  if (personaId != null && !db.getMovieNightPersona(personaId)) return res.status(400).json({ error: 'Unknown persona' });
  // A title in a library the adder can't access isn't theirs to nominate
  const ids = { ratingKey: ratingKey != null ? String(ratingKey) : null, tmdbId: tmdbId != null ? Number(tmdbId) : null, mediaType };
  if (libraryTitleRestricted(req.libraryAccess, ids)) {
    return res.status(403).json({ error: requestPolicy.RESTRICTED_MESSAGE, restricted: true });
  }
  const { entry, deduped } = db.addMovieNightEntry({
    groupId: ctx.group.id, mediaType,
    tmdbId: ids.tmdbId,
    ratingKey: ids.ratingKey,
    title: String(title).trim().slice(0, 200),
    year: year != null ? Number(year) : null,
    thumb: thumb || null,
    addedBy: ctx.userId,
    personaId: personaId != null ? Number(personaId) : null,
  });
  if (!deduped) {
    notifyMovieNightMembers({
      group: ctx.group, exceptUserId: ctx.userId,
      title: `New in Movie Night "${ctx.group.name}": ${entry.title}`,
      body: `${movieNightIdentityName(ctx.userId).username} added ${entry.title}${entry.year ? ` (${entry.year})` : ''}`,
      data: { groupId: ctx.group.id, entryId: entry.id, thumb: entry.thumb },
      prefKey: 'notify_movie_night_added',
      entry,
    });
  }
  const row = db.getMovieNightEntries(ctx.group.id, { userId: ctx.userId, status: 'all' }).find(r => r.id === entry.id);
  res.status(deduped ? 200 : 201).json({ entry: movieNightEntryPayload(row || entry, req.libraryAccess), deduped });
});

// PATCH /api/movie-night/entries/:id — cancel (soft delete) or reactivate
router.patch('/movie-night/entries/:id', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const entry = db.getMovieNightEntry(Number(req.params.id));
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const { status } = req.body || {};
  if (!['cancelled', 'active'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const personaOwner = entry.persona_id
    ? db.prepare('SELECT created_by FROM movie_night_personas WHERE id = ?').get(entry.persona_id)?.created_by === ctx.userId
    : false;
  if (!ctx.privileged && !db.isMovieNightHost(entry.group_id, ctx.userId)
      && entry.added_by !== ctx.userId && !personaOwner) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  res.json({ entry: movieNightEntryPayload(db.setMovieNightEntryStatus(entry.id, status), req.libraryAccess) });
});

// POST /api/movie-night/entries/:id/watched
router.post('/movie-night/entries/:id/watched', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const entry = db.getMovieNightEntry(Number(req.params.id));
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  if (!ctx.privileged && !db.isMovieNightHost(entry.group_id, ctx.userId) && entry.added_by !== ctx.userId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const updated = db.setMovieNightEntryStatus(entry.id, 'watched');
  if (ctx.group.rotate_mode) db.bumpRotationCursor(entry.group_id);
  res.json({ entry: movieNightEntryPayload(updated, req.libraryAccess), rotation: db.getMovieNightRotation(entry.group_id) });
});

// PUT /api/movie-night/entries/:id/vote
router.put('/movie-night/entries/:id/vote', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const entry = db.getMovieNightEntry(Number(req.params.id));
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const vote = Number(req.body?.vote);
  if (![-1, 0, 1].includes(vote)) return res.status(400).json({ error: 'Vote must be 1, -1 or 0' });
  const personaId = req.body?.personaId != null ? Number(req.body.personaId) : null;
  if (personaId != null) {
    const persona = db.getMovieNightPersona(personaId);
    if (!persona || persona.group_id !== entry.group_id) return res.status(400).json({ error: 'Unknown persona' });
  }
  const netVotes = db.voteMovieNightEntry(entry.id, ctx.userId, personaId, vote);
  res.json({ entryId: entry.id, netVotes, userVote: vote === 0 ? null : vote, personaId });
});

// GET /api/movie-night/entries/:id/comments
router.get('/movie-night/entries/:id/comments', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const entry = db.getMovieNightEntry(Number(req.params.id));
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const comments = db.getMovieNightComments(entry.id).map(c => ({
    id: c.id,
    userId: c.user_id,
    username: c.persona_name || c.username || c.user_id,
    userAvatar: c.persona_emoji || c.user_thumb || null,
    isPersona: !!c.persona_id,
    body: c.body,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    isOwn: c.user_id === ctx.userId,
  }));
  res.json({ comments });
});

// POST /api/movie-night/entries/:id/comments
router.post('/movie-night/entries/:id/comments', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const entry = db.getMovieNightEntry(Number(req.params.id));
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Comment body is required' });
  if (body.length > 1000) return res.status(400).json({ error: 'Comment must be 1000 characters or less' });
  const personaId = req.body?.personaId != null ? Number(req.body.personaId) : null;
  if (personaId != null) {
    const persona = db.getMovieNightPersona(personaId);
    if (!persona || persona.group_id !== entry.group_id) return res.status(400).json({ error: 'Unknown persona' });
  }
  const comment = db.addMovieNightComment(entry.id, ctx.userId, body, personaId);
  const persona = personaId ? db.getMovieNightPersona(personaId) : null;
  const who = persona?.display_name || movieNightIdentityName(ctx.userId).username;
  if (entry.added_by !== ctx.userId) {
    notifyMovieNightMembers({
      group: ctx.group, exceptUserId: ctx.userId,
      title: `Comment on ${entry.title}`,
      body: `${who}: ${body.slice(0, 200)}`,
      data: { groupId: entry.group_id, entryId: entry.id, thumb: entry.thumb },
      prefKey: 'notify_movie_night_comment',
      entry,
    });
  }
  res.status(201).json({
    id: comment.id,
    userId: comment.user_id,
    username: persona?.display_name || movieNightIdentityName(ctx.userId).username,
    userAvatar: persona?.avatar_emoji || movieNightIdentityName(ctx.userId).avatar,
    isPersona: !!personaId,
    body: comment.body,
    createdAt: comment.created_at,
    isOwn: true,
  });
});

// DELETE /api/movie-night/comments/:commentId
router.delete('/movie-night/comments/:commentId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const comment = db.getMovieNightComment(Number(req.params.commentId));
  if (!comment) return res.status(404).json({ error: 'Comment not found' });
  const entry = db.getMovieNightEntry(comment.entry_id);
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  req.params.id = String(entry.group_id);
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  if (comment.user_id !== ctx.userId && !ctx.privileged && !db.isMovieNightHost(entry.group_id, ctx.userId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  db.deleteMovieNightComment(comment.id);
  res.json({ success: true });
});

// GET /api/movie-night/groups/:id/next — rotate-mode next pick
router.get('/movie-night/groups/:id/next', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  const next = db.getMovieNightNextPick(ctx.group.id);
  const row = next?.entry
    ? db.getMovieNightEntries(ctx.group.id, { userId: ctx.userId }).find(r => r.id === next.entry.id)
    : null;
  res.json({
    identity: next?.identity || null,
    cursor: db.getMovieNightRotation(ctx.group.id).cursor,
    entry: row ? movieNightEntryPayload(row, req.libraryAccess) : null,
    fallback: !!next?.fallback,
  });
});

// POST /api/movie-night/groups/:id/rotate — manual cursor advance (host)
router.post('/movie-night/groups/:id/rotate', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  const cursor = db.bumpRotationCursor(ctx.group.id);
  const next = db.getMovieNightNextPick(ctx.group.id);
  // Raw row: masked like movieNightEntryPayload for a title the viewer can't access
  if (next?.entry && movieNightEntryRestricted(next.entry, req.libraryAccess)) {
    next.entry = { ...next.entry, rating_key: null, thumb: null, restricted: true };
  }
  res.json({ cursor, next });
});

// ── Movie Night themes ───────────────────────────────────────────────────────

// GET /api/movie-night/groups/:id/themes
router.get('/movie-night/groups/:id/themes', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res);
  if (!ctx) return undefined;
  res.json({ themes: db.getMovieNightThemes(ctx.group.id) });
});

// POST /api/movie-night/groups/:id/themes
router.post('/movie-night/groups/:id/themes', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  const { weekday, name, genreFilter } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Theme name is required' });
  if (weekday != null && weekday !== '' && !(Number(weekday) >= 0 && Number(weekday) <= 6)) {
    return res.status(400).json({ error: 'Invalid weekday' });
  }
  const theme = db.addMovieNightTheme(ctx.group.id, {
    weekday: weekday == null || weekday === '' ? null : Number(weekday),
    name: String(name).trim().slice(0, 60),
    genreFilter: genreFilter ? String(genreFilter).slice(0, 60) : null,
  });
  res.status(201).json({ theme });
});

// PATCH /api/movie-night/themes/:themeId
router.patch('/movie-night/themes/:themeId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const theme = db.getMovieNightTheme(Number(req.params.themeId));
  if (!theme) return res.status(404).json({ error: 'Theme not found' });
  req.params.id = String(theme.group_id);
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  const { weekday, name, genreFilter, active } = req.body || {};
  const updated = db.updateMovieNightTheme(theme.id, {
    weekday: weekday !== undefined ? (weekday == null || weekday === '' ? null : Number(weekday)) : undefined,
    name: name !== undefined ? String(name).trim().slice(0, 60) : undefined,
    genreFilter: genreFilter !== undefined ? (genreFilter ? String(genreFilter).slice(0, 60) : null) : undefined,
    active: active !== undefined ? !!active : undefined,
  });
  res.json({ theme: updated });
});

// DELETE /api/movie-night/themes/:themeId
router.delete('/movie-night/themes/:themeId', (req, res) => {
  if (!req.session?.plexUser) return res.status(401).json({ error: 'Not authenticated' });
  const theme = db.getMovieNightTheme(Number(req.params.themeId));
  if (!theme) return res.status(404).json({ error: 'Theme not found' });
  req.params.id = String(theme.group_id);
  const ctx = requireMovieNightMember(req, res, { hostOnly: true });
  if (!ctx) return undefined;
  db.deleteMovieNightTheme(theme.id);
  res.json({ success: true });
});

module.exports = router;
module.exports.submitRequestToService = submitRequestToService;
module.exports.requirePrivileged = requirePrivileged;
