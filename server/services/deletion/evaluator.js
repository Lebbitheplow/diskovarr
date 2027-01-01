// Deletion profile criteria evaluation. Criteria rows are { field, op, value }
// AND-combined; exclusions are checked after a match. Pure functions over
// library_items rows (rowToItem shape) + a ctx of cross-user watch stats and
// file paths — no I/O here, which keeps the dry-run preview and the real run
// identical.

const { isUnder } = require('./libraryFiles');

const DAY = 86400;

const LIST_FIELDS = {
  genre: 'genres', actor: 'cast', director: 'directors', writer: 'writers',
  producer: 'producers', country: 'countries', collection: 'collections', label: 'labels',
};

const toArray = v => (Array.isArray(v) ? v : [v]).map(x => String(x).toLowerCase().trim()).filter(Boolean);

function numOp(actual, op, value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return false;
  switch (op) {
    case 'gt': return actual > v;
    case 'gte': return actual >= v;
    case 'lt': return actual < v;
    case 'lte': return actual <= v;
    case 'eq': return actual === v;
    case 'neq': return actual !== v;
    default: return false;
  }
}

function listOp(items, op, value) {
  const haystack = (items || []).map(x => String(x).toLowerCase());
  const wanted = toArray(value);
  const hit = wanted.some(w => haystack.includes(w));
  return op === 'not_contains' ? !hit : hit; // default op: contains (any-of)
}

function stringOp(actual, op, value) {
  const a = String(actual || '').toLowerCase();
  if (!a) return false;
  const wanted = toArray(value);
  switch (op) {
    case 'neq':
    case 'not_in': return !wanted.includes(a);
    case 'contains': return wanted.some(w => a.includes(w));
    default: return wanted.includes(a); // eq / in
  }
}

// Watch stats for an item. History rows keep the rating_key from watch time,
// so a deleted-then-re-added title (fresh Plex key) misses the key join and
// would look never-played — fall back to the title-keyed maps in that case.
function statsFor(item, ctx) {
  return ctx.viewStats[String(item.ratingKey)] || statsByTitle(item, ctx);
}

function statsByTitle(item, ctx) {
  const title = String(item.title || '').toLowerCase().trim();
  if (item.type === 'movie') return (ctx.viewStatsMovieFallback || {})[`${title}|${item.year || ''}`] || null;
  return (ctx.viewStatsShowFallback || {})[title] || null;
}

// The latest sign that anyone watched a title, 0 for none: recorded plays under
// this key or this title, and what Plex itself remembers (ctx.plexViewedAt).
// Taking the latest of them can only postpone a deletion.
function lastWatchedAt(item, ctx) {
  return Math.max(statsFor(item, ctx)?.lastPlayedAt || 0, statsByTitle(item, ctx)?.lastPlayedAt || 0,
    ctx.plexViewedAt?.get(String(item.ratingKey)) || 0);
}

// When the title last gained something to watch: for a show, its newest episode.
function newestAddedAt(item, ctx) {
  if (item.type !== 'show') return item.addedAt || 0;
  return Math.max(item.addedAt || 0, item.lastEpisodeAddedAt || 0,
    ctx.newestEpisodeAt?.get(String(item.ratingKey)) || 0);
}

// A profile limited to some library folders: 'inside' when every file of the
// title is in one of them, 'mixed' when only some are, 'outside' otherwise.
// Unknown files count as outside, so nothing is deleted on a guess.
function locationOf(item, ctx, locations) {
  const files = ctx.files?.get(String(item.ratingKey)) || [];
  const inside = files.filter(f => locations.some(dir => isUnder(f, dir))).length;
  if (inside === 0) return 'outside';
  return inside === files.length ? 'inside' : 'mixed';
}

// Returns a human-readable reason string when the criterion matches, else null.
function matchCriterion(item, ctx, { field, op, value }) {
  const now = ctx.now;
  const stats = statsFor(item, ctx);
  const plays = stats ? stats.plays : 0;
  // "Watched within X days" needs a play of this very title; "not watched for
  // X days" is held back by any sign of one
  const lastPlayedAt = op === 'lt' || op === 'lte' ? (stats ? stats.lastPlayedAt : 0) : lastWatchedAt(item, ctx);

  if (LIST_FIELDS[field]) {
    return listOp(item[LIST_FIELDS[field]], op, value)
      ? `${field} ${op === 'not_contains' ? 'not in' : 'matches'} ${JSON.stringify(value)}` : null;
  }

  switch (field) {
    case 'audience_rating': {
      // 0 / null means "unrated" — never let lt/gt sweep up unrated items
      const r = Number(item.audienceRating) || 0;
      return r > 0 && numOp(r, op, value) ? `audience rating ${r} ${op} ${value}` : null;
    }
    case 'critic_rating': {
      const r = Number(item.rating) || 0;
      return r > 0 && numOp(r, op, value) ? `critic rating ${r} ${op} ${value}` : null;
    }
    case 'content_rating':
      return stringOp(item.contentRating, op, value) ? `content rating ${item.contentRating}` : null;
    case 'studio':
      return stringOp(item.studio, op, value) ? `studio ${item.studio}` : null;
    case 'edition':
      return stringOp(item.edition, op, value) ? `edition ${item.edition}` : null;
    case 'runtime_minutes': {
      const mins = (item.duration || 0) / 60000;
      return mins > 0 && numOp(mins, op, value) ? `runtime ${Math.round(mins)}m ${op} ${value}m` : null;
    }
    case 'year':
      return item.year > 0 && numOp(item.year, op, value) ? `year ${item.year} ${op} ${value}` : null;
    case 'video_resolution': {
      // null = unknown (e.g. shows) — matches nothing, deletion stays conservative
      if (!item.videoResolution) return null;
      return stringOp(item.videoResolution, op, value) ? `resolution ${item.videoResolution}` : null;
    }
    case 'file_size_gb': {
      const gb = (item.fileSize || 0) / 1e9;
      return gb > 0 && numOp(gb, op, value) ? `size ${gb.toFixed(1)}GB ${op} ${value}GB` : null;
    }
    case 'added_days_ago': {
      if (!item.addedAt) return null;
      const days = (now - item.addedAt) / DAY;
      return numOp(days, op, value) ? `added ${Math.floor(days)}d ago ${op} ${value}d` : null;
    }
    case 'last_added_days_ago': {
      const newest = newestAddedAt(item, ctx);
      if (!newest) return null;
      const days = (now - newest) / DAY;
      return numOp(days, op, value) ? `${item.type === 'show' ? 'newest episode' : 'added'} ${Math.floor(days)}d ago` : null;
    }
    case 'last_played_days_ago': {
      // "Not played in the last X days" — never-played counts as infinitely old
      const days = lastPlayedAt > 0 ? (now - lastPlayedAt) / DAY : Infinity;
      if (op === 'gt' || op === 'gte') {
        return numOp(days === Infinity ? Number.MAX_SAFE_INTEGER : days, op, value)
          ? (lastPlayedAt ? `last played ${Math.floor(days)}d ago` : 'never played') : null;
      }
      // lt/lte ("played within X days") requires an actual play
      return lastPlayedAt > 0 && numOp(days, op, value) ? `last played ${Math.floor(days)}d ago` : null;
    }
    case 'watched_days_ago': {
      // Only titles someone has watched. One marked as watched on an unknown
      // date matches nothing.
      if (!lastPlayedAt) return null;
      const days = (now - lastPlayedAt) / DAY;
      return numOp(days, op, value) ? `last watched ${Math.floor(days)}d ago` : null;
    }
    case 'never_played': {
      // Marked as watched counts too: it was seen before history was recorded
      const played = plays > 0 || !!ctx.markedWatchedKeys?.has(String(item.ratingKey));
      return played !== (value === true || value === 'true') ? (played ? 'has been played' : 'never played') : null;
    }
    case 'plays': {
      return numOp(plays, op, value) ? `${plays} plays ${op} ${value}` : null;
    }
    default:
      return null; // unknown field never matches — fail safe
  }
}

const WATCH_FIELDS = new Set(['last_played_days_ago', 'watched_days_ago', 'never_played', 'plays']);
// Fields that go by the date of the last viewing
const WATCH_DATE_FIELDS = new Set(['last_played_days_ago', 'watched_days_ago']);

// Watch-based profiles with no explicit min-age exclusion get this floor, so a
// freshly added title can't be deleted before anyone had a chance to watch it.
// An explicit admin-set minAgeDays (any value > 0) always wins.
const DEFAULT_WATCH_MIN_AGE_DAYS = 14;

function usesWatchData(profile) {
  return (profile.criteria || []).some(c => WATCH_FIELDS.has(c.field));
}

function usesWatchDates(profile) {
  return (profile.criteria || []).some(c => WATCH_DATE_FIELDS.has(c.field));
}

function isExcluded(item, ctx, exclusions, minAge) {
  if (exclusions.watchlisted !== false && ctx.watchlistedKeys.has(String(item.ratingKey))) {
    return 'on a user watchlist';
  }
  if (Array.isArray(exclusions.collections) && exclusions.collections.length > 0
      && listOp(item.collections, 'contains', exclusions.collections)) {
    return 'in an excluded collection';
  }
  if (Array.isArray(exclusions.labels) && exclusions.labels.length > 0
      && listOp(item.labels, 'contains', exclusions.labels)) {
    return 'has an excluded label';
  }
  const newest = newestAddedAt(item, ctx);
  if (minAge > 0 && newest && (ctx.now - newest) / DAY < minAge) {
    return newest > (item.addedAt || 0) ? `new episode less than ${minAge}d ago` : `added less than ${minAge}d ago`;
  }
  if (ctx.playingKeys?.has(String(item.ratingKey))) return 'being watched right now';
  return null;
}

function minAgeFor(profile) {
  const explicitMinAge = Number((profile.exclusions || {}).minAgeDays) || 0;
  return explicitMinAge > 0
    ? explicitMinAge
    : (usesWatchData(profile) ? DEFAULT_WATCH_MIN_AGE_DAYS : 0);
}

/**
 * Evaluate one item against one profile: { reasons } when it matches,
 * { excluded: reason } when it matches but an exclusion protects it, null
 * when it doesn't match. A profile with zero criteria matches nothing.
 */
function evaluateItem(profile, item, ctx) {
  const criteria = profile.criteria || [];
  if (criteria.length === 0) return null;
  if (item.type !== (profile.mediaType === 'show' ? 'show' : 'movie')) return null;
  const locations = profile.locations || [];
  const location = locations.length > 0 ? locationOf(item, ctx, locations) : 'inside';
  if (location === 'outside') return null;
  const reasons = [];
  for (const criterion of criteria) {
    const reason = matchCriterion(item, ctx, criterion);
    if (!reason) return null;
    reasons.push(reason);
  }
  if (location === 'mixed') return { excluded: 'also has files outside the selected folders' };
  const excluded = isExcluded(item, ctx, profile.exclusions || {}, minAgeFor(profile));
  return excluded ? { excluded } : { reasons };
}

/**
 * Evaluate one profile over the library. Returns { matches, excluded } where
 * matches = [{ item, reasons }]. A profile with zero criteria matches nothing —
 * an empty profile must never mean "delete everything".
 */
function evaluateProfile(profile, items, ctx) {
  const matches = [];
  let excluded = 0;
  for (const item of items) {
    const result = evaluateItem(profile, item, ctx);
    if (!result) continue;
    if (result.excluded) excluded++;
    else matches.push({ item, reasons: result.reasons });
  }
  return { matches, excluded };
}

module.exports = {
  newestAddedAt, evaluateProfile, evaluateItem, usesWatchData, usesWatchDates, matchCriterion, statsFor, lastWatchedAt, DEFAULT_WATCH_MIN_AGE_DAYS,
};
