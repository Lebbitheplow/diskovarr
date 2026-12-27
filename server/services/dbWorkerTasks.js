// Whole-table jobs, run on the database worker thread (services/dbWorker.js).
// Each takes the worker's own read-only connection. Rows are streamed: the TMDB
// cache is hundreds of MB of JSON and holding it all at once peaked near 1 GB.

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// Statements being iterated. node:sqlite's iterator doesn't keep its statement
// alive, so one that nothing else refers to can be collected mid-loop ("statement
// has been finalized").
const streaming = new Set();

// Every parsed cached title a query selects, one at a time
function* streamTitles(db, sql, ...params) {
  const stmt = db.prepare(sql);
  streaming.add(stmt);
  try {
    for (const row of stmt.iterate(...params)) {
      const item = parse(row.data);
      if (item) yield item;
    }
  } finally {
    streaming.delete(stmt);
  }
}

const ALL_TITLES = 'SELECT data FROM tmdb_cache';

// What genre browsing filters, sorts and shows. Full credits and keywords make up
// most of a cached title and are never read there; the detail view loads its own.
function toListItem(item) {
  return {
    tmdbId: item.tmdbId,
    tvdbId: item.tvdbId,
    mediaType: item.mediaType,
    title: item.title,
    year: item.year,
    releaseDate: item.releaseDate,
    overview: item.overview,
    posterUrl: item.posterUrl,
    backdropUrl: item.backdropUrl,
    voteAverage: item.voteAverage,
    popularity: item.popularity,
    genres: item.genres,
    contentRating: item.contentRating,
  };
}

// Cached titles carrying `genre`, both media types, each most popular first.
// `originalLanguage` narrows to that TMDB language code.
function genreTitles(db, { genre, originalLanguage = null }) {
  const sql = `
    SELECT c.data FROM tmdb_cache_genres g
    JOIN tmdb_cache c ON c.tmdb_id = g.tmdb_id AND c.media_type = g.media_type
    WHERE g.genre = ? AND g.media_type = ?${originalLanguage ? ' AND g.original_language = ?' : ''}
  `;
  const read = (mediaType) => {
    const items = [];
    const params = originalLanguage ? [genre, mediaType, originalLanguage] : [genre, mediaType];
    for (const item of streamTitles(db, sql, ...params)) items.push(toListItem(item));
    return items.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
  };
  return { movies: read('movie'), tv: read('tv') };
}

// Every distinct keyword in the cache, sorted (monitor keyword autocomplete)
function keywordVocabulary(db) {
  const set = new Set();
  for (const { keywords } of streamTitles(db, ALL_TITLES)) {
    if (Array.isArray(keywords)) for (const kw of keywords) if (kw) set.add(kw);
  }
  return [...set].sort();
}

// "More like this" without a TMDB key: scores every cached title by how much of
// its metadata it shares with `source`, best first.
const SIMILAR_THRESHOLD = 12; // two shared genres alone (6 pts) don't qualify
const KIDS_TV_GENRE = 10762;

function similarityScorer(source, type) {
  const genres = new Set(source.genres || []);
  const cast = new Set(source.cast || []);
  const directors = new Set(source.directors || []);
  const studios = new Set(source.studio ? source.studio.split(',').map(s => s.trim()) : []);
  const keywords = new Set(source.keywords || []);
  const isKidsTV = (source.genreIds || []).includes(KIDS_TV_GENRE);

  return (item) => {
    let score = 0;
    for (const g of (item.genres || [])) if (genres.has(g)) score += 3;
    // Top 5 cast only, to avoid minor-role contamination
    for (const a of (item.cast || []).slice(0, 5)) if (cast.has(a)) score += 5;
    for (const d of (item.directors || [])) if (directors.has(d)) score += 8;
    if (item.studio) {
      for (const s of item.studio.split(',').map(x => x.trim())) if (studios.has(s)) score += 4;
    }
    for (const kw of (item.keywords || [])) if (keywords.has(kw)) score += 2;
    if (item.mediaType === type) score += 3;
    // Heavy penalty for kids/adult mismatch
    if ((item.genreIds || []).includes(KIDS_TV_GENRE) !== isKidsTV) score -= 20;
    return score;
  };
}

function similarTitles(db, { source, tmdbId, type, limit = 20 }) {
  const score = similarityScorer(source, type);
  const scored = [];
  for (const item of streamTitles(db, ALL_TITLES)) {
    if (item.tmdbId === tmdbId) continue;
    const points = score(item);
    if (points >= SIMILAR_THRESHOLD) scored.push({ points, item: toListItem(item) });
  }
  scored.sort((a, b) => b.points - a.points || (b.item.popularity || 0) - (a.item.popularity || 0));
  return scored.slice(0, limit).map(s => s.item);
}

// A consistent, compacted snapshot of the whole database
function backup(db, { dest }) {
  db.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`);
  return true;
}

module.exports = { genreTitles, keywordVocabulary, similarTitles, backup };
