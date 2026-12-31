const plexService = require('./plex');
const tautulliService = require('./tautulli');
const tmdbService = require('./tmdb');
const { buildPreferenceProfile, partialShuffle, tieredSample, getRelatedForItem, seesNothing, resolveAccess } = require('./recommender');
const db = require('../db/database');
const libraryAccess = require('./libraryAccess');
const historyIdentity = require('./historyIdentity');
const C = require('./recommend/constants');
const affinity = require('./recommend/affinity');

const CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours
// Background warm-up: a pool this old is rebuilt before it can expire under a
// visitor. Younger ones are rebuilt only when the user has watched something since.
const WARM_AFTER = CACHE_TTL - 60 * 60 * 1000;
const CANDIDATES_TTL = 8 * 60 * 60 * 1000; // 8 hours for shared candidate pool
const POOL_SIZES = { topPicks: 300, movies: 400, tvShows: 300, anime: 150 };

function makePoolKey(region, language, showMature) {
  return `${region || ''}:${language || ''}:${showMature ? '1' : '0'}`;
}

// ── In-library matching ───────────────────────────────────────────────────────
// TMDB ids are unique only *within* a media type (movie 121 is The Two Towers,
// tv 121 is Doctor Who 1963), so every check is keyed by "<tmdbId>:<mediaType>".
// The title fallback is type-scoped too, and only fires when the candidate has a
// year — a year-less match would treat Doctor Who (1963) as owned merely because
// Doctor Who (2005) is in the library.
function normTitle(t) {
  return (t || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

function makeInLibraryCheck(libraryTmdbKeys, libraryTitleYears) {
  return function isInLibrary(tmdbId, mediaType, title, year) {
    if (libraryTmdbKeys.has(`${tmdbId}:${mediaType}`)) return true;
    if (!year) return false;
    const norm = normTitle(title);
    // ±1 year window absorbs slight year discrepancies between Plex and TMDB
    return libraryTitleYears.has(`${norm}|${year}|${mediaType}`)
      || libraryTitleYears.has(`${norm}|${year - 1}|${mediaType}`)
      || libraryTitleYears.has(`${norm}|${year + 1}|${mediaType}`);
  };
}

// For a restricted user (access non-null): true for titles the library holds
// only in sections they can't access — the "restricted" tri-state (no Request
// or Notify Me). Unrestricted users never get the flag.
function makeRestrictedCheck(access, allowedTmdbKeys, allowedTitleYears) {
  if (!access) return () => false;
  const inLibrary = makeInLibraryCheck(db.getLibraryTmdbKeys(), db.getLibraryTitleYearSet());
  const allowed = makeInLibraryCheck(allowedTmdbKeys, allowedTitleYears);
  return (item) => inLibrary(item.tmdbId, item.mediaType, item.title, item.year)
    && !allowed(item.tmdbId, item.mediaType, item.title, item.year);
}

// Per-user in-memory cache: userId -> { pools, builtAt, accessFp }. accessFp is
// the libraryAccess fingerprint the pools were built for (their in-library
// exclusion only counts titles that user may access); a different one is stale.
const discoverCache = new Map();
// userId -> start time of their newest play when the pool was built
const builtForPlay = new Map();
// Track in-progress background rebuilds to avoid duplicates
const rebuildInProgress = new Set();

// The persisted copy (discover_pool_cache) keeps the fingerprint inside its pools JSON.
function savePools(userId, pools, builtAt, accessFp) {
  builtForPlay.set(String(userId), db.getLastPlayAt(userId));
  discoverCache.set(String(userId), { pools, builtAt, accessFp });
  db.setDiscoverPool(String(userId), { ...pools, accessFp }, builtAt);
}

function loadSavedPools(userId) {
  const saved = db.getDiscoverPool(userId);
  if (!saved?.pools || !saved.builtAt) return null;
  const { accessFp = null, ...pools } = saved.pools;
  return { pools, builtAt: saved.builtAt, accessFp };
}

// A fully cached batch never waits on the network, so without this a build
// holds the event loop from start to finish.
const yieldToRequests = () => new Promise(resolve => setImmediate(resolve));

// Whether the background warm-up should rebuild a user's pool. Dismissals,
// ratings, reviews and the like already reset it (invalidateUserCache), so what's
// left to notice is a new play, a change of access, and age.
function needsWarming(userId, access) {
  const key = String(userId);
  let entry = discoverCache.get(key);
  if (!entry) {
    entry = loadSavedPools(key);
    if (entry) discoverCache.set(key, entry);
  }
  if (!entry || !entry.pools.topPicks) return true;
  if (entry.accessFp !== libraryAccess.fingerprint(access)) return true;
  if (Date.now() - entry.builtAt > WARM_AFTER) return true;
  const lastPlay = db.getLastPlayAt(key);
  // After a restart, plays since the build stand in for the remembered one
  return builtForPlay.has(key) ? lastPlay !== builtForPlay.get(key) : lastPlay * 1000 > entry.builtAt;
}

function invalidateUserCache(userId) {
  discoverCache.delete(String(userId));
  db.setDiscoverPool(String(userId), {}, 0); // mark DB cache as stale too
}

function invalidateAllCaches() {
  discoverCache.clear();
}

// Signal rank for reason display — mirrors recommender.js exactly
const SIGNAL_TYPE_RANK = { collection: 0, director: 1, similar: 2, taste: 3, actor: 3, social: 4, keyword: 5, studio: 6, rating: 7, new: 8, genre: 99 };

// Genre names that are clearly titles rather than real genres (e.g. Plex custom genres)
function isRealGenre(g) {
  return g.length <= 20 && g.split(' ').length <= 3;
}

/**
 * Score a TMDB candidate against the user's preference profile.
 * Mirrors scoreItem() in recommender.js — same signal budget and thresholds.
 */
function scoreTmdbItem(item, profile) {
  const { genreWeights, directorWeights, actorWeights, studioWeights, decadeWeights,
          keywordWeights, collectionWeights, tmdbSimilarMap, interestSimilarMap, dismissalProfile,
          reviewProfile, directorTriggers, actorTriggers, studioTriggers } = profile;

  const signals = [];

  // ── TMDB Similarity (max 40pts) ───────────────────────────────────────────
  // Discover items already have numeric tmdbId from the TMDB API.
  let similarPts = 0;
  if (item.tmdbId && tmdbSimilarMap) {
    const entry = tmdbSimilarMap.get(Number(item.tmdbId));
    if (entry) {
      similarPts = Math.min(entry.weight * 8, 40);
      if (similarPts > 3) {
        const reason = entry.fromRec
          ? `${entry.sourceTitle} watchers liked`
          : `Similar to ${entry.sourceTitle}`;
        signals.push({ pts: similarPts, reason, type: 'similar' });
      }
    }
  }

  // ── Interest signals (watchlist + request seeds, max 14pts) ─────────────
  // Lighter than watch-history signals — user hasn't seen the source yet.
  let interestSimilarPts = 0;
  if (interestSimilarMap && item.tmdbId) {
    const entry = interestSimilarMap.get(Number(item.tmdbId));
    if (entry) {
      interestSimilarPts = 14;
      const reason = entry.fromSearch
        ? `Because you searched for ${entry.sourceTitle}`
        : `Because you're interested in ${entry.sourceTitle}`;
      signals.push({ pts: interestSimilarPts, reason, type: 'similar' });
    }
  }

  // ── Director (max 30pts) ──────────────────────────────────────────────────
  let dirPts = 0, topDir = null, dirTrigger = null;
  for (const d of (item.directors || [])) {
    const pts = (directorWeights.get(d) || 0) * 30;
    if (pts > dirPts) { dirPts = pts; topDir = d; dirTrigger = directorTriggers.get(d); }
  }
  dirPts = Math.min(dirPts, 30);
  if (dirPts > 3) {
    const reason = dirTrigger?.isHighlyRated
      ? `Because you loved ${dirTrigger.title}`
      : `Directed by ${topDir}`;
    signals.push({ pts: dirPts, reason, type: 'director' });
  }

  // ── Actor (max 35pts, genre-context scaled) ───────────────────────────────
  let actPts = 0, topActor = null, actTrigger = null;
  for (const a of (item.cast || []).slice(0, 10)) {
    const w = actorWeights.get(a) || 0;
    if (w > 0.1) {
      const scale = affinity.actorContextScale(a, item.genres, profile.actorGenreCtx, profile.actorItemCount);
      actPts += w * 15 * scale;
      if (!topActor || w > (actorWeights.get(topActor) || 0)) {
        topActor = a;
        actTrigger = actorTriggers.get(a);
      }
    }
  }
  actPts = Math.min(actPts, 35);
  if (actPts > 3) {
    const isTastePick = profile.tastePeople?.has(topActor);
    const reason = isTastePick ? `One of your favorites: ${topActor}`
      : actTrigger?.isHighlyRated ? `Because you loved ${actTrigger.title}`
      : `Starring ${topActor}`;
    signals.push({ pts: actPts, reason, type: isTastePick ? 'taste' : 'actor' });
  }

  // ── Keywords / themes (max 25pts) ─────────────────────────────────────────
  let kwPts = 0;
  for (const kw of (item.keywords || [])) {
    const w = keywordWeights?.get(kw) || 0;
    if (w > 0.1) kwPts += Math.min(w * 5, 5);
  }
  kwPts = Math.min(kwPts, 25);
  if (kwPts > 3) {
    signals.push({ pts: kwPts, reason: `Matches themes you enjoy`, type: 'keyword' });
  }

  // ── Franchise/Collection (max 30pts) ──────────────────────────────────────
  let collectionPts = 0;
  if (item.collection && collectionWeights) {
    collectionPts = Math.min((collectionWeights.get(item.collection) || 0) * 30, 30);
    if (collectionPts > 5) {
      signals.push({ pts: collectionPts, reason: `Part of a series you watch`, type: 'collection' });
    }
  }

  // ── Studio/Network (max 10pts, supporting context only) ───────────────────
  let studioPts = 0, topStudio = null;
  if (item.studio) {
    for (const s of item.studio.split(',').map(s => s.trim())) {
      const pts = Math.min((studioWeights.get(s) || 0) * 10, 10);
      if (pts > studioPts) { studioPts = pts; topStudio = s; }
    }
  }

  // ── Genre (max 8pts) ──────────────────────────────────────────────────────
  let genrePts = 0;
  const matchedGenres = [];
  for (const g of (item.genres || [])) {
    const w = genreWeights.get(g) || 0;
    genrePts += Math.min(w * 4, 4);
    if (w > 0.35 && isRealGenre(g)) matchedGenres.push({ g, w });
  }
  genrePts = Math.min(genrePts, 8);

  // ── Decade (max 8pts) ─────────────────────────────────────────────────────
  let decadePts = 0;
  if (item.year) {
    const decade = `${Math.floor(item.year / 10) * 10}s`;
    decadePts = Math.min((decadeWeights.get(decade) || 0) * 8, 8);
  }

  // ── Conditional pushes: studio, genre, rating ─────────────────────────────
  const hasPersonalSignal = signals.some(s => ['similar', 'director', 'actor', 'keyword', 'collection'].includes(s.type));

  // Studio only as supporting context
  if (studioPts > 3 && hasPersonalSignal && topStudio) {
    const t = studioTriggers.get(topStudio);
    const reason = t?.isHighlyRated ? `Because you loved ${t.title}` : `More from ${topStudio}`;
    signals.push({ pts: studioPts, reason, type: 'studio' });
  }

  // Genre when fewer than 2 personal signals and item is decent quality
  const personalCount = signals.filter(s => ['similar', 'director', 'actor', 'keyword', 'collection'].includes(s.type)).length;
  if (genrePts > 2 && matchedGenres.length > 0 && personalCount < 2) {
    matchedGenres.sort((a, b) => b.w - a.w);
    if (item.voteAverage >= 7.0 || personalCount === 0) {
      signals.push({ pts: genrePts, reason: `Because you like ${matchedGenres[0].g}`, type: 'genre' });
    }
  }

  // Rating only when nothing personal matched at all
  const ratingBonus = item.voteAverage >= 9.0 ? 3 : item.voteAverage >= 8.0 ? 1 : 0;
  if (ratingBonus >= 3 && !hasPersonalSignal) {
    signals.push({ pts: ratingBonus, reason: 'Highly Rated', type: 'rating' });
  }

  // ── Social: loved by people you follow (max 12pts) ───────────────────────
  let socialPts = 0;
  if (profile.socialLovedMap?.size && item.tmdbId) {
    const lovers = profile.socialLovedMap.get(`${Number(item.tmdbId)}:${item.mediaType}`);
    if (lovers?.length) {
      socialPts = Math.min(C.SOCIAL_PTS_PER_LOVER * lovers.length, C.SOCIAL_PTS_CAP);
      signals.push({ pts: socialPts, reason: `Loved by ${lovers[0]}`, type: 'social' });
    }
  }

  // ── Dismissal penalty (max -20pts) ───────────────────────────────────────
  let dismissPenalty = 0;
  if (dismissalProfile) {
    const { genreWeights: dgw, directorWeights: ddw, actorWeights: daw } = dismissalProfile;
    for (const g of (item.genres || []))           dismissPenalty += (dgw.get(g) || 0) * 2;
    for (const d of (item.directors || []))        dismissPenalty += (ddw.get(d) || 0) * 3;
    for (const a of (item.cast || []).slice(0, 5)) dismissPenalty += (daw.get(a) || 0) * 2;
    dismissPenalty = Math.min(dismissPenalty, C.DISMISS_PENALTY_CAP);
  }

  // ── Review penalty/bonus (max -5 / +5) — mirrors recommender.js ──────────
  let reviewPenalty = 0;
  let reviewBonus = 0;
  if (reviewProfile) {
    for (const g of (item.genres || [])) {
      reviewPenalty += (reviewProfile.negativeGenres.get(g) || 0) * 1.5;
      reviewBonus += (reviewProfile.positiveGenres.get(g) || 0) * 1.5;
    }
    for (const d of (item.directors || [])) {
      reviewPenalty += (reviewProfile.negativeDirectors.get(d) || 0) * 2;
      reviewBonus += (reviewProfile.positiveDirectors.get(d) || 0) * 2;
    }
    for (const a of (item.cast || []).slice(0, 5)) {
      reviewPenalty += (reviewProfile.negativeActors.get(a) || 0) * 1;
      reviewBonus += (reviewProfile.positiveActors.get(a) || 0) * 1;
    }
    reviewPenalty = Math.min(reviewPenalty, 5);
    reviewBonus = Math.min(reviewBonus, 5);
  }

  // ── Multiplicative dampener (see recommend/affinity.js) ──────────────────
  const { M, matched: dampMatched } = affinity.itemDampener(item.genres, item.keywords, profile.affinity);

  const positiveSum = similarPts + interestSimilarPts + dirPts + actPts + kwPts +
                      collectionPts + genrePts + studioPts + decadePts + socialPts;
  const score = positiveSum * M + ratingBonus + reviewBonus - dismissPenalty - reviewPenalty;

  const breakdown = {
    similarPts, interestSimilarPts, dirPts, actPts, kwPts, collectionPts,
    genrePts, studioPts, decadePts, socialPts, ratingBonus, reviewBonus,
    dismissPenalty, reviewPenalty,
    dampener: M < 0.85 ? { M, categories: dampMatched } : undefined,
    M,
  };

  signals.sort((a, b) => {
    const ra = SIGNAL_TYPE_RANK[a.type] ?? 50;
    const rb = SIGNAL_TYPE_RANK[b.type] ?? 50;
    if (ra !== rb) return ra - rb;
    return b.pts - a.pts;
  });
  const reasons = signals.slice(0, 3).map(s => s.reason).filter(r => r && r.trim());

  return { ...item, score, reasons, breakdown };
}

/**
 * Get the user's top watched items (by recency + frequency) that have TMDB IDs.
 * Returns { topMovieIds: string[], topTvIds: string[] }
 */
async function getTopWatchedTmdbIds(userId) {
  // Tautulli (Plex plays) merged with the mirrored Jellyfin plays — both feed
  // the same rating_key → library_items → TMDB resolution below.
  const jellyfinService = require('./jellyfin');
  const history = [
    ...await tautulliService.getFullHistory(userId),
    ...jellyfinService.getFullHistoryFromDb(userId),
  ];
  // user_watched is the union of Plex + Tautulli + onDeck + Jellyfin — more complete than Tautulli alone
  const dbWatchedKeys = db.getWatchedKeysFromDb(userId);

  // Count watches per rating key from Tautulli (has recency + frequency data)
  const counts = new Map();
  const latestAt = new Map();
  for (const e of history) {
    counts.set(e.rating_key, (counts.get(e.rating_key) || 0) + 1);
    const cur = latestAt.get(e.rating_key) || 0;
    if (e.watched_at > cur) latestAt.set(e.rating_key, e.watched_at);
  }

  // Union: user_watched captures items Tautulli may have missed
  // This catches pre-Tautulli watches, items manually marked as watched in Plex, etc.
  const allKeys = new Set([...counts.keys(), ...dbWatchedKeys]);
  if (!allKeys.size) return { topMovieIds: [], topTvIds: [], topMovieKeys: [], topTvKeys: [] };

  // Score: Tautulli-known items get count + recency bonus; db-only items get base score of 1
  const now = Math.floor(Date.now() / 1000);
  const scored = [...allKeys].map(key => {
    const count = counts.get(key);
    if (count) {
      const agedays = (now - (latestAt.get(key) || 0)) / 86400;
      const recency = agedays < 30 ? 3 : agedays < 90 ? 2 : agedays < 365 ? 1 : 0;
      return { key, score: count + recency };
    }
    return { key, score: 1 };
  }).sort((a, b) => b.score - a.score);

  // Look up TMDB IDs from library DB; also keep top ratingKeys for Plex /related seeding
  const topMovieIds = [], topTvIds = [], topMovieKeys = [], topTvKeys = [];
  for (const { key } of scored) {
    if (topMovieIds.length >= 35 && topTvIds.length >= 25) break;
    // Titles since removed from the library still seed by their TMDB id; only
    // live items seed Plex's /related by key.
    const ent = historyIdentity.resolveEntity(key);
    const item = ent?.item;
    if (!item?.tmdbId) continue;
    const liveKey = ent.live ? ent.ratingKey : null;
    if (item.type === 'movie' && topMovieIds.length < 35) {
      topMovieIds.push(item.tmdbId);
      if (liveKey) topMovieKeys.push(liveKey);
    } else if (item.type === 'show' && topTvIds.length < 25) {
      topTvIds.push(item.tmdbId);
      if (liveKey) topTvKeys.push(liveKey);
    }
  }

  return { topMovieIds, topTvIds, topMovieKeys, topTvKeys };
}

/**
 * Fetch and enrich the shared set of TMDB candidates for a given pref combo.
 * Covers genre discovery + trending + anime — parts identical for all users
 * with the same region/language/mature settings.
 * Per-user parts (TMDB recs from watch history, person/keyword candidates)
 * are still fetched inside buildDiscoverPools.
 *
 * Calls getItemDetails on all collected IDs to pre-populate tmdb_cache and
 * stores full enriched item objects in discover_candidates_cache (8hr TTL).
 * Returns Array<enrichedItem> — ready for scoring, no re-fetch needed.
 */
async function fetchSharedCandidates(opts = {}) {
  const poolKey = makePoolKey(opts.region, opts.language, opts.includeAdult);
  const cached = db.getDiscoverCandidates(poolKey);
  if (cached && Date.now() - cached.updatedAt < CANDIDATES_TTL) {
    console.log(`[discoverRec] Shared candidates cache hit for key "${poolKey}" (${cached.items.length} items)`);
    return cached.items;
  }

  console.log(`[discoverRec] Building shared candidates for key "${poolKey}"...`);
  const seen = new Map(); // key -> { tmdbId, mediaType }

  function addId(tmdbId, mediaType) {
    if (!tmdbId) return;
    const mt = mediaType === 'tv' || mediaType === 'show' ? 'tv' : 'movie';
    seen.set(`${tmdbId}:${mt}`, { tmdbId, mediaType: mt });
  }

  // Genre discovery — ALL genres in the maps (not just user's top genres)
  // so the shared pool covers any user regardless of their preferences.
  const popularPages = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const ratedPages = [1, 2, 3, 4, 5];

  const genrePromises = [
    ...Object.values(tmdbService.MOVIE_GENRE_MAP).flatMap(ids => [
      ...popularPages.map(p => tmdbService.discoverByGenreIds('movie', ids, p, 'popularity.desc', opts).then(recs => recs.forEach(r => addId(r.tmdbId, 'movie')))),
      ...ratedPages.map(p => tmdbService.discoverByGenreIds('movie', ids, p, 'vote_average.desc', opts).then(recs => recs.forEach(r => addId(r.tmdbId, 'movie')))),
    ]),
    ...Object.values(tmdbService.TV_GENRE_MAP).flatMap(ids => [
      ...popularPages.map(p => tmdbService.discoverByGenreIds('tv', ids, p, 'popularity.desc', opts).then(recs => recs.forEach(r => addId(r.tmdbId, 'tv')))),
      ...ratedPages.map(p => tmdbService.discoverByGenreIds('tv', ids, p, 'vote_average.desc', opts).then(recs => recs.forEach(r => addId(r.tmdbId, 'tv')))),
    ]),
  ];

  // Trending (global — no region, only mature flag matters)
  const trendingPromises = [
    ...[1, 2, 3, 4, 5].map(p => tmdbService.getTrending('movie', p, { includeAdult: opts.includeAdult }).then(recs => recs.forEach(r => addId(r.tmdbId, 'movie')))),
    ...[1, 2, 3, 4, 5].map(p => tmdbService.getTrending('tv', p, { includeAdult: opts.includeAdult }).then(recs => recs.forEach(r => addId(r.tmdbId, 'tv')))),
  ];

  // Anime — always JP origin, no regional filter
  const animePromise = Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(p => tmdbService.discoverAnime(p)))
    .then(pages => pages.flat().forEach(r => addId(r.tmdbId, 'tv')));

  await Promise.all([...genrePromises, ...trendingPromises, animePromise]);

  const idList = [...seen.values()];
  console.log(`[discoverRec] Fetching details for ${idList.length} shared candidates (key "${poolKey}")...`);

  // Enrich all candidates — populates tmdb_cache so per-user builds are instant DB hits.
  // Only delay between batches when items are actually uncached (real API calls).
  const today = new Date().toISOString().slice(0, 10);
  const enriched = [];
  const BATCH = 15;
  for (let i = 0; i < idList.length; i += BATCH) {
    const batch = idList.slice(i, i + BATCH);
    // Check which items are already in tmdb_cache before fetching
    const hadUncached = batch.some(({ tmdbId, mediaType }) => !db.hasTmdbCache(tmdbId, mediaType));
    const results = await Promise.all(batch.map(({ tmdbId, mediaType }) =>
      tmdbService.getItemDetails(tmdbId, mediaType)
    ));
    for (const item of results) {
      if (!item) continue;
      if (item.releaseDate && item.releaseDate > today) continue;
      enriched.push(item);
    }
    // Only rate-limit delay when we actually made API calls
    if (hadUncached && i + BATCH < idList.length) {
      await new Promise(r => setTimeout(r, 80));
    } else {
      await yieldToRequests();
    }
  }

  console.log(`[discoverRec] Shared candidates enriched: ${enriched.length} items for key "${poolKey}"`);
  db.setDiscoverCandidates(poolKey, enriched);

  // Evaluate monitors against newly cached TMDB items (requestable content)
  try {
    const monitorMatcher = require('./monitorMatcher');
    const monitorNotifier = require('./monitorNotifier');
    const contents = enriched.map(monitorMatcher.buildContentFromTmdb);
    const matches = await monitorMatcher.evaluateBatch(contents, 'tmdb');
    if (matches.length > 0) monitorNotifier.sendMatches(matches, 'tmdb');
  } catch {}

  return enriched;
}

// `access` (services/libraryAccess): whose library counts as "already have".
// The taste profile still reads the whole library (the user's own history).
async function buildDiscoverPools(userId, userToken, access) {
  access = resolveAccess(userId, arguments.length >= 3, access);
  // Read user's stored preferences for pool selection
  const prefs = db.getUserPreferences(userId);
  const discoverOpts = {
    region: prefs.region || null,
    language: prefs.language || null,
    includeAdult: !!prefs.show_mature,
  };

  const isJellyfinUser = String(userId).startsWith('jf_');
  const [plexMovies, plexTv] = await Promise.all([
    plexService.getLibraryItems(db.getSetting('plex_movies_section', null) || process.env.PLEX_MOVIES_SECTION_ID || '1').catch(() => []),
    plexService.getLibraryItems(db.getSetting('plex_tv_section', null) || process.env.PLEX_TV_SECTION_ID || '2').catch(() => []),
    (isJellyfinUser || !userToken)
      ? Promise.resolve(null) // watched state already mirrored into the DB by the Jellyfin sync
      : plexService.getWatchedKeys(userId, userToken).catch(() => null),
  ]);
  const jellyfinService = require('./jellyfin');
  const jfItems = jellyfinService.isEnabled() ? db.getLibraryItemsBySource('jellyfin') : [];
  const movies = [...plexMovies, ...jfItems.filter(i => i.type === 'movie')];
  const tv = [...plexTv, ...jfItems.filter(i => i.type === 'show')];

  const libraryMap = new Map([...movies, ...tv].map(i => [i.ratingKey, i]));
  const [profile, { topMovieIds, topTvIds, topMovieKeys, topTvKeys }] = await Promise.all([
    buildPreferenceProfile(userId, libraryMap),
    getTopWatchedTmdbIds(userId),
  ]);

  // Library keys ("<tmdbId>:<mediaType>") to exclude from results, plus a
  // title+year fallback for when TMDB IDs aren't populated yet. Only titles
  // this user may access count: one held only in a library they can't see
  // stays a candidate (flagged restricted when served).
  // Requested items are NOT excluded — they appear as candidates with isRequested flag.
  // Titles they watched that have since left the library are no news either.
  const isInLibrary = makeInLibraryCheck(db.getLibraryTmdbKeys(null, access), db.getLibraryTitleYearSet(null, access));
  const watchedTmdbKeys = db.getWatchedTmdbKeys(userId);
  const isAlreadyHave = (tmdbId, mediaType, title, year) =>
    watchedTmdbKeys.has(`${tmdbId}:${mediaType}`) || isInLibrary(tmdbId, mediaType, title, year);

  // ── Gather candidates ────────────────────────────────────────────────────

  const candidateSet = new Map(); // key: `${tmdbId}:${mediaType}` -> { tmdbId, mediaType }

  function addCandidate(tmdbId, mediaType, title, year) {
    if (!tmdbId) return;
    const mt = mediaType === 'tv' || mediaType === 'show' ? 'tv' : 'movie';
    const key = `${tmdbId}:${mt}`;
    if (!isAlreadyHave(tmdbId, mt, title, year)) candidateSet.set(key, { tmdbId, mediaType: mt });
  }

  // 1. TMDB recommendations + similar for user's top watched movies
  const movieRecPromises = topMovieIds.slice(0, 35).flatMap((id, i) => {
    const pages = i < 10 ? [1, 2, 3, 4, 5] : i < 25 ? [1, 2, 3] : [1, 2];
    return pages.map(p => tmdbService.getRecommendations(id, 'movie', p).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))));
  });
  const movieSimPromises = topMovieIds.slice(0, 25).flatMap((id, i) => {
    const pages = i < 15 ? [1, 2] : [1];
    return pages.map(p => tmdbService.getSimilar(id, 'movie', p).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))));
  });

  // 2. TMDB recommendations + similar for user's top watched shows
  const tvRecPromises = topTvIds.slice(0, 25).flatMap((id, i) => {
    const pages = i < 10 ? [1, 2, 3, 4] : i < 20 ? [1, 2, 3] : [1, 2];
    return pages.map(p => tmdbService.getRecommendations(id, 'tv', p).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))));
  });
  const tvSimPromises = topTvIds.slice(0, 20).flatMap((id, i) => {
    const pages = i < 12 ? [1, 2] : [1];
    return pages.map(p => tmdbService.getSimilar(id, 'tv', p).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))));
  });

  // 3. Server related seeds — Plex same.director/same.actor hubs (or Jellyfin
  // /Similar for Jellyfin-owned seeds) from the user's top watched items find
  // second-hop library items, then TMDB recommendations are pulled from those too.
  // Capped at top 8 movies + 5 shows to avoid excessive API calls.
  const plexRelatedPromise = (async () => {
    const relatedSeeds = new Set();
    const relatedKeys = [...topMovieKeys.slice(0, 8), ...topTvKeys.slice(0, 5)];
    const hubs = await Promise.all(relatedKeys.map(k => {
      const seed = libraryMap.get(String(k)) || db.getLibraryItemByKey(k) || { ratingKey: k };
      return getRelatedForItem(seed);
    }));
    for (const itemHubs of hubs) {
      for (const hub of itemHubs) {
        const ctx = hub.context || '';
        if (!ctx.includes('same.director') && !ctx.includes('same.actor') && !ctx.startsWith('hub.jellyfin')) continue;
        for (const relItem of hub.items) {
          if (!relItem.ratingKey) continue;
          const libItem = db.getLibraryItemByKey(relItem.ratingKey);
          if (libItem?.tmdbId) relatedSeeds.add(`${libItem.tmdbId}:${libItem.type === 'movie' ? 'movie' : 'tv'}`);
        }
      }
    }
    const relatedPromises = [...relatedSeeds].flatMap(seed => {
      const [tmdbId, mt] = seed.split(':');
      return [
        tmdbService.getRecommendations(Number(tmdbId), mt, 1).then(recs => recs.forEach(r => addCandidate(r.tmdbId, mt, r.title, r.year))),
        tmdbService.getRecommendations(Number(tmdbId), mt, 2).then(recs => recs.forEach(r => addCandidate(r.tmdbId, mt, r.title, r.year))),
      ];
    });
    await Promise.all(relatedPromises);
    console.log(`[discoverRec] Plex /related added ${relatedSeeds.size} second-hop seeds for user ${userId}`);
  })();

  // 4. Shared candidates (genre discovery + trending + anime) — fetched once per
  //    region+language+mature combo and reused across all users with matching prefs.
  //    Returns pre-enriched items — no getItemDetails call needed for these.
  let sharedEnrichedItems = [];
  const sharedCandidatesPromise = fetchSharedCandidates(discoverOpts).then(items => {
    sharedEnrichedItems = items;
    // Register in candidateSet for deduplication (per-user candidates won't re-add)
    for (const item of items) {
      if (!item?.tmdbId) continue;
      const mt = item.mediaType === 'tv' || item.mediaType === 'show' ? 'tv' : 'movie';
      candidateSet.set(`${item.tmdbId}:${mt}`, { tmdbId: item.tmdbId, mediaType: mt });
    }
    console.log(`[discoverRec] Loaded ${items.length} pre-enriched shared candidates for user ${userId}`);
  });

  // 3b. Interest seeds: TMDB recs for watchlisted items + recent requests
  // Items the user has explicitly shown interest in act as additional seed sources.
  // Uses the interestSimilarMap built in buildPreferenceProfile (already cached).
  if (profile?.interestSimilarMap?.size) {
    for (const [tmdbId, entry] of profile.interestSimilarMap) {
      addCandidate(tmdbId, entry.mediaType || 'movie', null, null);
    }
    console.log(`[discoverRec] Added ${profile.interestSimilarMap.size} interest-seeded candidates for user ${userId}`);
  }

  // 3c. Social seeds: titles loved by people the user follows become candidates
  // so "Loved by <name>" can surface even outside the usual discovery paths.
  if (profile?.socialLovedMap?.size) {
    for (const key of profile.socialLovedMap.keys()) {
      const [tmdbId, mt] = key.split(':');
      addCandidate(Number(tmdbId), mt, null, null);
    }
  }

  // 5. Person-based candidates: top 20 actors + top 12 directors (movie + TV)
  let personPromises = [];
  if (profile) {
    const topActors = [...profile.actorWeights.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name]) => name);
    const topDirectors = [...profile.directorWeights.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name]) => name);

    personPromises = [
      ...topActors.map(name =>
        tmdbService.getPersonCandidates(name, 'movie').then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year)))
      ),
      ...topDirectors.map(name =>
        tmdbService.getPersonCandidates(name, 'movie').then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year)))
      ),
      ...topActors.slice(0, 12).map(name =>
        tmdbService.getPersonCandidates(name, 'tv').then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year)))
      ),
      ...topDirectors.slice(0, 6).map(name =>
        tmdbService.getPersonCandidates(name, 'tv').then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year)))
      ),
    ];
  }

  // 6. Monitor criteria seeds: keyword + person criteria on the user's enabled
  // monitors are explicit declared interests — feed them into discovery.
  let monitorPromises = [];
  try {
    const monitorKeywordIds = [];
    const monitorPeople = [];
    for (const monitor of db.getMonitors(userId)) {
      if (!monitor.enabled) continue;
      for (const crit of db.getCriteria(monitor.id)) {
        if (crit.type === 'keyword' && crit.entityId) monitorKeywordIds.push(Number(crit.entityId));
        else if (['cast', 'director'].includes(crit.type) && crit.entityName) monitorPeople.push(crit.entityName);
      }
    }
    monitorPromises = [
      ...monitorKeywordIds.slice(0, 5).flatMap(id => [
        tmdbService.discoverByKeywordId('movie', id, 1, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))),
        tmdbService.discoverByKeywordId('tv', id, 1, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))),
      ]),
      ...monitorPeople.slice(0, 5).map(name =>
        tmdbService.getPersonCandidates(name, 'movie').then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year)))
      ),
    ];
  } catch { /* monitors optional */ }

  // 7. Keyword-based discovery — top 20 keywords, pages 1+2+3 each
  // Very targeted: surfaces content matching specific themes you've enjoyed
  let keywordPromises = [];
  if (profile?.keywordIdWeights?.size) {
    const topKeywords = [...profile.keywordIdWeights.entries()]
      .sort((a, b) => b[1].weight - a[1].weight).slice(0, 20);
    keywordPromises = topKeywords.flatMap(([id]) => [
      tmdbService.discoverByKeywordId('movie', id, 1, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))),
      tmdbService.discoverByKeywordId('movie', id, 2, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))),
      tmdbService.discoverByKeywordId('movie', id, 3, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'movie', r.title, r.year))),
      tmdbService.discoverByKeywordId('tv', id, 1, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))),
      tmdbService.discoverByKeywordId('tv', id, 2, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))),
      tmdbService.discoverByKeywordId('tv', id, 3, discoverOpts).then(recs => recs.forEach(r => addCandidate(r.tmdbId, 'tv', r.title, r.year))),
    ]);
  }

  await Promise.all([...movieRecPromises, ...movieSimPromises, ...tvRecPromises, ...tvSimPromises, sharedCandidatesPromise, ...personPromises, ...keywordPromises, ...monitorPromises, plexRelatedPromise]);

  // ── Fetch details for all candidates ────────────────────────────────────
  // Shared candidates are pre-enriched — only fetch details for per-user candidates.
  const sharedKeys = new Set(sharedEnrichedItems.map(i => `${i.tmdbId}:${i.mediaType}`));
  const perUserCandidates = [...candidateSet.values()].filter(
    c => !sharedKeys.has(`${c.tmdbId}:${c.mediaType}`)
  );
  console.log(`[discoverRec] Fetching details for ${perUserCandidates.length} per-user candidates (${sharedEnrichedItems.length} shared pre-enriched) for user ${userId}`);

  const today = new Date().toISOString().slice(0, 10);

  // Filter pre-enriched shared items against this user's library/requests
  const detailedItems = sharedEnrichedItems.filter(item => {
    if (!item) return false;
    if (isAlreadyHave(item.tmdbId, item.mediaType, item.title, item.year)) return false;
    if (item.releaseDate && item.releaseDate > today) return false;
    return true;
  });

  // Fetch per-user candidates — only delay when actual API calls are made
  const BATCH = 15;
  for (let i = 0; i < perUserCandidates.length; i += BATCH) {
    const batch = perUserCandidates.slice(i, i + BATCH);
    const hadUncached = batch.some(({ tmdbId, mediaType }) => !db.hasTmdbCache(tmdbId, mediaType));
    const batchResults = await Promise.all(batch.map(({ tmdbId, mediaType }) =>
      tmdbService.getItemDetails(tmdbId, mediaType)
    ));
    detailedItems.push(...batchResults.filter(item => {
      if (!item) return false;
      if (isAlreadyHave(item.tmdbId, item.mediaType, item.title, item.year)) return false;
      if (item.releaseDate && item.releaseDate > today) return false;
      return true;
    }));
    if (hadUncached && i + BATCH < perUserCandidates.length) {
      await new Promise(r => setTimeout(r, 80));
    } else {
      await yieldToRequests();
    }
  }

  // ── Score items ───────────────────────────────────────────────────────────

  // Signed affinity against THIS candidate universe (TMDB genre/keyword
  // vocabulary), so "you watch far less superhero than the pool offers"
  // becomes a negative multiplier. See recommend/affinity.js.
  if (profile) {
    profile.affinity = affinity.computeAffinities(profile, affinity.buildCategoryBaseline(detailedItems));
  }

  const scoreFallback = (item) => ({
    ...item,
    score: item.voteAverage || 0,
    reasons: item.voteAverage >= 8 ? ['Highly Rated'] : [],
  });

  const scoredItems = detailedItems.map(item =>
    profile ? scoreTmdbItem(item, profile) : scoreFallback(item)
  );

  // Split into sections
  const scored = {
    movies: scoredItems.filter(i => i.mediaType === 'movie' && !i.isAnime),
    tvShows: scoredItems.filter(i => i.mediaType === 'tv' && !i.isAnime),
    anime: scoredItems.filter(i => i.isAnime),
  };

  for (const key of Object.keys(scored)) {
    scored[key].sort((a, b) => b.score - a.score);
  }

  // Top picks: highest-scored blend of all types
  const topPicksPool = [...scoredItems]
    .sort((a, b) => b.score - a.score)
    .slice(0, POOL_SIZES.topPicks);

  return {
    topPicks: topPicksPool,
    movies: scored.movies.slice(0, POOL_SIZES.movies),
    tvShows: scored.tvShows.slice(0, POOL_SIZES.tvShows),
    anime: scored.anime.slice(0, POOL_SIZES.anime),
  };
}

function scheduleRebuild(userId, userToken, access) {
  access = resolveAccess(userId, arguments.length >= 3, access);
  const userIdStr = String(userId);
  if (rebuildInProgress.has(userIdStr)) return;
  rebuildInProgress.add(userIdStr);
  // Safety valve: if the build hangs for 30+ minutes, unlock so the next request can retry
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    console.warn(`[discover] Build timed out for user ${userIdStr}, clearing in-progress flag`);
    rebuildInProgress.delete(userIdStr);
  }, 10 * 60 * 1000);
  buildDiscoverPools(userId, userToken, access)
    .then(pools => {
      if (!timedOut) clearTimeout(timeout);
      savePools(userIdStr, pools, Date.now(), libraryAccess.fingerprint(access));
      console.log(`[discover] Pool rebuilt for user ${userIdStr}`);
    })
    .catch(err => {
      if (!timedOut) clearTimeout(timeout);
      console.error(`[discover] Background rebuild failed for ${userIdStr}:`, err.message);
    })
    .finally(() => { if (!timedOut) rebuildInProgress.delete(userIdStr); });
}

/**
 * Build trending sections (movies + TV) from TMDB's weekly trending endpoint.
 * Results are filtered to items not in the library, not dismissed, and not
 * already requested.  Fetches 3 pages (up to 60 candidates each); details come
 * from the TMDB DB cache populated during pool building, so this is fast after
 * the first pool build.
 */
async function buildTrendingSections(requestedIds, dismissedIds, libraryTmdbKeys, libraryTitleYears, mature) {
  // Do NOT filter by requestedIds — requested items show in trending with a badge
  const isInLibrary = makeInLibraryCheck(libraryTmdbKeys, libraryTitleYears);

  // Fetch 3 pages per type (60 candidates). tmdbFetch caches page results in-process.
  const trendingOpts = { includeAdult: mature };
  const [moviePages, tvPages] = await Promise.all([
    Promise.all([1, 2, 3].map(p => tmdbService.getTrending('movie', p, trendingOpts))),
    Promise.all([1, 2, 3].map(p => tmdbService.getTrending('tv', p, trendingOpts))),
  ]);

  async function enrichAndFilter(candidates, mediaType) {
    // Pre-filter using lightweight data before fetching full details
    const preFiltered = candidates
      .filter(c => !isInLibrary(c.tmdbId, mediaType, c.title, c.year))
      .filter(c => !dismissedIds.has(`${c.tmdbId}:${mediaType}`));

    // Fetch details in parallel — mostly hits DB cache after first pool build
    const details = await Promise.all(
      preFiltered.map(c => tmdbService.getItemDetails(c.tmdbId, mediaType))
    );

    return details
      .filter(item => item && !isInLibrary(item.tmdbId, item.mediaType, item.title, item.year))
      // Adult content is already excluded at query time via include_adult=false/true on getTrending.
      // Applying our broader computed adult flag (which includes TV-MA/R-rated mainstream shows)
      // here would remove too many popular titles from trending.
      .filter(item => !item.isAnime)
      .slice(0, 50)
      .map(item => ({
        ...item,
        isRequested: requestedIds.has(`${item.tmdbId}:${item.mediaType}`),
        reasons: [],
      }));
  }

  const [trendingMovies, trendingTV] = await Promise.all([
    enrichAndFilter(moviePages.flat(), 'movie'),
    enrichAndFilter(tvPages.flat(), 'tv'),
  ]);

  return { trendingMovies, trendingTV };
}

/**
 * Build upcoming sections (movies + TV) from TMDB's upcoming/discover endpoints.
 * Returns items with future release dates (next 90 days) that are not in the
 * library and not dismissed.  Fetches 3 pages per type.
 */
async function buildUpcomingSections(requestedIds, dismissedIds, libraryTmdbKeys, libraryTitleYears, mature) {
  const isInLibrary = makeInLibraryCheck(libraryTmdbKeys, libraryTitleYears);

  // Fetch 3 pages per type (20 results per page from TMDB)
  const upcomingOpts = { includeAdult: mature };
  const [moviePages, tvPages] = await Promise.all([
    Promise.all([1, 2, 3].map(p => tmdbService.getUpcoming('movie', p, upcomingOpts))),
    Promise.all([1, 2, 3].map(p => tmdbService.getUpcoming('tv', p, upcomingOpts))),
  ]);

  async function enrichAndFilter(candidates, mediaType) {
    const preFiltered = candidates
      .filter(c => !isInLibrary(c.tmdbId, mediaType, c.title, c.year))
      .filter(c => !dismissedIds.has(`${c.tmdbId}:${mediaType}`));

    const details = await Promise.all(
      preFiltered.map(c => tmdbService.getItemDetails(c.tmdbId, mediaType))
    );

    const today = new Date().toISOString().slice(0, 10);
    return details
      .filter(item => item && !isInLibrary(item.tmdbId, item.mediaType, item.title, item.year))
      .filter(item => item.releaseDate && item.releaseDate >= today)
      .filter(item => !item.isAnime)
      .slice(0, 50)
      .map(item => ({
        ...item,
        isRequested: requestedIds.has(`${item.tmdbId}:${item.mediaType}`),
        reasons: [],
      }));
  }

  const [upcomingMovies, upcomingTV] = await Promise.all([
    enrichAndFilter(moviePages.flat(), 'movie'),
    enrichAndFilter(tvPages.flat(), 'tv'),
  ]);

  return { upcomingMovies, upcomingTV };
}

// `access` (services/libraryAccess): null is unrestricted; omitted, it is
// resolved from userId. Routes pass req.libraryAccess (see resolveAccess).
async function getDiscoverRecommendations(userId, userToken, opts = {}) {
  let { mature } = opts;
  const { hideRequested = false } = opts;
  const access = resolveAccess(userId, 'access' in opts, opts.access);
  // Use stored preference as authoritative source; runtime param can override for post-filter
  const prefs = db.getUserPreferences(userId);
  if (mature === undefined) mature = !!prefs.show_mature;
  const userIdStr = String(userId);
  const accessFp = libraryAccess.fingerprint(access);

  // 1. Check in-memory cache
  let cached = discoverCache.get(userIdStr);

  // 2. Fall back to DB cache (survives server restarts)
  if (!cached) {
    cached = loadSavedPools(userIdStr);
    if (cached) discoverCache.set(userIdStr, cached);
  }

  // Pools built for other library access are stale like expired ones: still
  // served (they hold TMDB titles, never library rows) while they rebuild.
  const otherAccess = !!cached && cached.accessFp !== accessFp;
  const isStale = !cached || Date.now() - cached.builtAt > CACHE_TTL || otherAccess;

  let pools;
  if (cached?.pools && Object.keys(cached.pools).length > 0) {
    // Serve existing cache immediately (fresh or stale)
    pools = cached.pools;
    // Kick off background rebuild if stale
    if (isStale) scheduleRebuild(userId, userToken, access);
  } else {
    // No cache at all — kick off background build and signal client to poll
    console.log(`[discover] No cache for user ${userIdStr}, building in background...`);
    scheduleRebuild(userId, userToken, access);
    return { status: 'building' };
  }

  // Sample fresh results from pools on every call
  const requestedIds = db.getAllRequestedTmdbIds();       // global: any user's request
  const userRequestedIds = db.getRequestedTmdbIds(userId); // this user's own requests
  const dismissedIds = db.getExploreDismissedIds(userId);

  // Only titles this user may access count as "in library" (trending/upcoming
  // exclusion below); titles held only in libraries they can't see are flagged.
  const libraryTmdbKeys = db.getLibraryTmdbKeys(null, access);
  const libraryTitleYears = db.getLibraryTitleYearSet(null, access);
  const isRestricted = makeRestrictedCheck(access, libraryTmdbKeys, libraryTitleYears);
  const restrictedFlag = (item) => (isRestricted(item) ? { restricted: true } : {});
  // A pool can hold titles the user has gained since it was built (a new
  // arrival, a share added, enforcement turned off): drop them until the next
  // rebuild, or they'd show as requestable.
  const isOwned = makeInLibraryCheck(libraryTmdbKeys, libraryTitleYears);

  function filterAndMark(items) {
    return items
      .filter(item => !isOwned(item.tmdbId, item.mediaType, item.title, item.year))
      .filter(item => !dismissedIds.has(`${item.tmdbId}:${item.mediaType}`))
      .filter(item => mature || !item.adult)
      .filter(item => !hideRequested || !requestedIds.has(`${item.tmdbId}:${item.mediaType}`))
      .map(item => {
        const key = `${item.tmdbId}:${item.mediaType}`;
        const isRequested = requestedIds.has(key);
        const isMyRequest = userRequestedIds.has(key);
        return {
          ...item,
          isRequested,
          isMyRequest,
          badgeRequested: isRequested,
          ...restrictedFlag(item),
        };
      });
  }

  // Trending sections run in parallel with the pool sampling — they use
  // the shared TMDB DB cache so they're fast after the first pool build.
  const [trendingResult, upcomingResult] = await Promise.all([
    buildTrendingSections(requestedIds, dismissedIds, libraryTmdbKeys, libraryTitleYears, mature),
    buildUpcomingSections(requestedIds, dismissedIds, libraryTmdbKeys, libraryTitleYears, mature),
  ]);

  function markTrending(items) {
    return items
      .filter(item => !hideRequested || !requestedIds.has(`${item.tmdbId}:${item.mediaType}`))
      .map(item => {
        const key = `${item.tmdbId}:${item.mediaType}`;
        return { ...item, isMyRequest: userRequestedIds.has(key), badgeRequested: requestedIds.has(key), ...restrictedFlag(item) };
      });
  }

  function markUpcoming(items) {
    return items
      .filter(item => !hideRequested || !requestedIds.has(`${item.tmdbId}:${item.mediaType}`))
      .map(item => {
        const key = `${item.tmdbId}:${item.mediaType}`;
        return { ...item, isMyRequest: userRequestedIds.has(key), badgeRequested: requestedIds.has(key), ...restrictedFlag(item) };
      });
  }

  return {
    topPicks: filterAndMark(partialShuffle(pools.topPicks, Math.min(72, pools.topPicks.length))),
    movies: filterAndMark(tieredSample(pools.movies, 60)),
    tvShows: filterAndMark(tieredSample(pools.tvShows, 60)),
    anime: filterAndMark(tieredSample(pools.anime, 60)),
    trendingMovies: markTrending(trendingResult.trendingMovies),
    trendingTV: markTrending(trendingResult.trendingTV),
    upcomingMovies: markUpcoming(upcomingResult.upcomingMovies),
    upcomingTV: markUpcoming(upcomingResult.upcomingTV),
  };
}

/**
 * Refresh shared TMDB candidate pools for every unique pref combo in the DB.
 * Called by the 6-hour background job in server.js.
 * Force-refreshes stale pools; skips ones that are still fresh.
 */
async function refreshSharedCandidatePools() {
  const combos = db.getAllUserPrefsForDiscover();
  console.log(`[discoverRec] refreshSharedCandidatePools: ${combos.length} pref combo(s)`);
  for (const { region, language, show_mature } of combos) {
    const opts = { region, language, includeAdult: !!show_mature };
    const poolKey = makePoolKey(region, language, show_mature);
    const cached = db.getDiscoverCandidates(poolKey);
    if (cached && Date.now() - cached.updatedAt < CANDIDATES_TTL) {
      console.log(`[discoverRec] Shared pool "${poolKey}" is fresh, skipping`);
      continue;
    }
    try {
      await fetchSharedCandidates(opts);
    } catch (err) {
      console.warn(`[discoverRec] refreshSharedCandidatePools failed for "${poolKey}":`, err.message);
    }
  }
}

/**
 * Keep every known user's discover_pool_cache ready to serve.
 * Mirrors recommender.warmAllUserCaches() — called by the 28-min background job in server.js.
 * A build parses thousands of cached titles and asks TMDB for hundreds of lists, so a
 * pool is left alone while it is still good (needsWarming).
 * Each user's pools are built for their own library access, resolved from the user id.
 */
async function warmAllUserDiscoverCaches() {
  const usersWithTokens = db.getAllKnownUsersWithTokens();
  // Standalone Jellyfin identities have no Plex token; their data is mirrored
  // in the DB so pools build fine with a null token.
  const jellyfinUsers = (db.getJellyfinUsers?.() || [])
    .filter(u => !u.linked_user_id)
    .map(u => ({ user_id: u.user_id, plex_token: null }));
  const allUsers = [...usersWithTokens, ...jellyfinUsers];
  if (!allUsers.length) return;
  console.log(`[discoverRec] warmAllUserDiscoverCaches: ${allUsers.length} user(s)`);
  for (const { user_id, plex_token } of allUsers) {
    await yieldToRequests(); // checking a pool may load it from the DB
    const access = libraryAccess.forUser(user_id);
    if (seesNothing(access)) continue; // no snapshot yet / share removed — built on their next visit
    if (!needsWarming(user_id, access)) continue;
    try {
      const pools = await buildDiscoverPools(user_id, plex_token, access);
      savePools(user_id, pools, Date.now(), libraryAccess.fingerprint(access));
    } catch (err) {
      console.warn(`[discoverRec] warmAllUserDiscoverCaches failed for user ${user_id}:`, err.message);
    }
  }
}

module.exports = {
  getDiscoverRecommendations,
  invalidateUserCache,
  invalidateAllCaches,
  scheduleRebuild,
  refreshSharedCandidatePools,
  warmAllUserDiscoverCaches,
  // Exported for tests and the rec-debug script
  scoreTmdbItem,
};
