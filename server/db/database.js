const { DatabaseSync } = require('node:sqlite');
// Overridable via DISKOVARR_DATA_DIR (tests, non-Docker installs); resolved in one place
const { dataDir, dataPath } = require('../utils/dataDir');
// Per-user library access → SQL (pure module, no require cycle)
const { sqlPredicate } = require('../services/libraryAccess/predicate');

const db = new DatabaseSync(dataPath('diskovarr.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
// Enforce ON DELETE CASCADE (reviews→reactions/comments, comment→replies). Without
// this, foreign_keys defaults to OFF and deletes orphan their child rows. Migrations
// that rebuild tables pause/restore this pragma themselves.
db.exec('PRAGMA foreign_keys=ON;');

// Re-entrant: a nested call joins the outer transaction.
let txDepth = 0;
function withTransaction(fn) {
  if (txDepth > 0) {
    txDepth++;
    try { return fn(); } finally { txDepth--; }
  }
  db.exec('BEGIN');
  txDepth = 1;
  try { const r = fn(); txDepth = 0; db.exec('COMMIT'); return r; }
  catch (e) { txDepth = 0; db.exec('ROLLBACK'); throw e; }
}

// Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS dismissals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plex_user_id TEXT NOT NULL,
    rating_key TEXT NOT NULL,
    dismissed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(plex_user_id, rating_key)
  );
  CREATE INDEX IF NOT EXISTS idx_dismissals_user ON dismissals(plex_user_id);

  CREATE TABLE IF NOT EXISTS explore_dismissals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plex_user_id TEXT NOT NULL,
    tmdb_id TEXT NOT NULL,
    media_type TEXT NOT NULL,
    dismissed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(plex_user_id, tmdb_id, media_type)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_dismissals_user ON explore_dismissals(plex_user_id);

  CREATE TABLE IF NOT EXISTS library_items (
    rating_key TEXT PRIMARY KEY,
    section_id TEXT NOT NULL,
    title TEXT,
    year INTEGER,
    thumb TEXT,
    type TEXT,
    genres TEXT DEFAULT '[]',
    directors TEXT DEFAULT '[]',
    cast TEXT DEFAULT '[]',
    audience_rating REAL DEFAULT 0,
    content_rating TEXT DEFAULT '',
    added_at INTEGER DEFAULT 0,
    summary TEXT DEFAULT '',
    synced_at INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_library_section ON library_items(section_id);

  CREATE TABLE IF NOT EXISTS user_watched (
    user_id TEXT NOT NULL,
    rating_key TEXT NOT NULL,
    synced_at INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, rating_key)
  );
  CREATE INDEX IF NOT EXISTS idx_watched_user ON user_watched(user_id);

  CREATE TABLE IF NOT EXISTS sync_log (
    key TEXT PRIMARY KEY,
    last_sync INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tmdb_cache (
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (tmdb_id, media_type)
  );

  -- One row per (title, genre) so genre browsing is an index lookup instead of
  -- a parse of every cached title. Kept in step with tmdb_cache by
  -- setTmdbCache/deleteTmdbCache; original_language lets the user's language
  -- preference filter in SQL too.
  CREATE TABLE IF NOT EXISTS tmdb_cache_genres (
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    genre TEXT NOT NULL,
    original_language TEXT,
    PRIMARY KEY (tmdb_id, media_type, genre)
  );
  CREATE INDEX IF NOT EXISTS idx_tmdb_cache_genres_genre ON tmdb_cache_genres (genre, media_type);

  CREATE TABLE IF NOT EXISTS discover_pool_cache (
    user_id TEXT PRIMARY KEY,
    pools TEXT NOT NULL,
    built_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS discover_candidates_cache (
    pool_key   TEXT PRIMARY KEY,
    candidate_ids TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

const stmtAdd = db.prepare(
  'INSERT OR IGNORE INTO dismissals (plex_user_id, rating_key) VALUES (?, ?)'
);
const stmtGet = db.prepare(
  'SELECT rating_key FROM dismissals WHERE plex_user_id = ?'
);
const stmtRemove = db.prepare(
  'DELETE FROM dismissals WHERE plex_user_id = ? AND rating_key = ?'
);

function addDismissal(userId, ratingKey) {
  stmtAdd.run(String(userId), String(ratingKey));
}

function getDismissals(userId) {
  const rows = stmtGet.all(String(userId));
  return new Set(rows.map(r => r.rating_key));
}

function removeDismissal(userId, ratingKey) {
  stmtRemove.run(String(userId), String(ratingKey));
}

function getUserDismissalRows(userId) {
  return db.prepare('SELECT rating_key, dismissed_at FROM dismissals WHERE plex_user_id = ? ORDER BY dismissed_at DESC')
    .all(String(userId));
}

// ── Explore dismissals (by TMDB ID) ──────────────────────────────────────────

function addExploreDismissal(userId, tmdbId, mediaType) {
  db.prepare('INSERT OR IGNORE INTO explore_dismissals (plex_user_id, tmdb_id, media_type) VALUES (?, ?, ?)')
    .run(String(userId), String(tmdbId), String(mediaType));
}

function getExploreDismissedIds(userId) {
  const rows = db.prepare('SELECT tmdb_id, media_type FROM explore_dismissals WHERE plex_user_id = ?').all(String(userId));
  return new Set(rows.map(r => `${r.tmdb_id}:${r.media_type}`));
}

function getUserExploreDismissalRows(userId) {
  return db.prepare('SELECT tmdb_id, media_type, dismissed_at FROM explore_dismissals WHERE plex_user_id = ? ORDER BY dismissed_at DESC')
    .all(String(userId));
}

function removeExploreDismissal(userId, tmdbId, mediaType) {
  db.prepare('DELETE FROM explore_dismissals WHERE plex_user_id = ? AND tmdb_id = ? AND media_type = ?')
    .run(String(userId), String(tmdbId), String(mediaType));
}

// ── Request limits ────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS global_request_limits (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER DEFAULT 0,
    movie_limit INTEGER DEFAULT 0,
    movie_window_days INTEGER DEFAULT 7,
    season_limit INTEGER DEFAULT 0,
    season_window_days INTEGER DEFAULT 7
  );
  INSERT OR IGNORE INTO global_request_limits (id) VALUES (1);

  CREATE TABLE IF NOT EXISTS user_request_limits (
    user_id TEXT PRIMARY KEY,
    override_enabled INTEGER DEFAULT 0,
    movie_limit INTEGER DEFAULT 0,
    movie_window_days INTEGER DEFAULT 7,
    season_limit INTEGER DEFAULT 0,
    season_window_days INTEGER DEFAULT 7
  );
`);

function getGlobalRequestLimits() {
  const row = db.prepare('SELECT * FROM global_request_limits WHERE id = 1').get();
  return {
    enabled: row ? !!row.enabled : false,
    movieLimit: row?.movie_limit ?? 0,
    movieWindowDays: row?.movie_window_days ?? 7,
    seasonLimit: row?.season_limit ?? 0,
    seasonWindowDays: row?.season_window_days ?? 7,
  };
}

function setGlobalRequestLimits({ enabled, movieLimit, movieWindowDays, seasonLimit, seasonWindowDays }) {
  db.prepare(`
    INSERT OR REPLACE INTO global_request_limits (id, enabled, movie_limit, movie_window_days, season_limit, season_window_days)
    VALUES (1, ?, ?, ?, ?, ?)
  `).run(enabled ? 1 : 0, Number(movieLimit) || 0, Number(movieWindowDays) || 7,
         Number(seasonLimit) || 0, Number(seasonWindowDays) || 7);
}

function getUserRequestLimitOverride(userId) {
  const row = db.prepare('SELECT * FROM user_request_limits WHERE user_id = ?').get(String(userId));
  if (!row) return null;
  return {
    overrideEnabled: !!row.override_enabled,
    movieLimit: row.movie_limit,
    movieWindowDays: row.movie_window_days,
    seasonLimit: row.season_limit,
    seasonWindowDays: row.season_window_days,
  };
}

// Updates only the limit columns: the row also holds the user's own
// preferences (review privacy, language, auto-request flags...), which a
// REPLACE would reset to their defaults.
function setUserRequestLimitOverride(userId, { overrideEnabled, movieLimit, movieWindowDays, seasonLimit, seasonWindowDays }) {
  db.prepare('INSERT OR IGNORE INTO user_request_limits (user_id) VALUES (?)').run(String(userId));
  db.prepare(`
    UPDATE user_request_limits
    SET override_enabled = ?, movie_limit = ?, movie_window_days = ?, season_limit = ?, season_window_days = ?
    WHERE user_id = ?
  `).run(overrideEnabled ? 1 : 0, Number(movieLimit) || 0, Number(movieWindowDays) || 7,
         Number(seasonLimit) || 0, Number(seasonWindowDays) || 7, String(userId));
}

function getAllUserRequestLimitOverrides() {
  const rows = db.prepare('SELECT * FROM user_request_limits').all();
  const map = {};
  for (const r of rows) {
    map[r.user_id] = {
      overrideEnabled: !!r.override_enabled,
      movieLimit: r.movie_limit,
      movieWindowDays: r.movie_window_days,
      seasonLimit: r.season_limit,
      seasonWindowDays: r.season_window_days,
    };
  }
  return map;
}

// Returns the effective limits for a user (user override if active, else global).
// 0 means unlimited for that type; enforcement checks > 0 per field.
function getEffectiveLimits(userId) {
  const global = getGlobalRequestLimits();
  const override = getUserRequestLimitOverride(userId);
  if (override && override.overrideEnabled) {
    return {
      movieLimit: override.movieLimit,
      movieWindowDays: override.movieWindowDays,
      seasonLimit: override.seasonLimit,
      seasonWindowDays: override.seasonWindowDays,
    };
  }
  return {
    movieLimit: global.movieLimit,
    movieWindowDays: global.movieWindowDays,
    seasonLimit: global.seasonLimit,
    seasonWindowDays: global.seasonWindowDays,
  };
}

// "Notify me" follower rows (is_follow = 1) acquire nothing, so they never
// count against a quota. The column arrives with the request_policy_v1
// migration, which runs before any request can be counted.
function countRecentMovieRequests(userId, windowDays) {
  const since = Math.floor(Date.now() / 1000) - windowDays * 86400;
  const row = db.prepare(
    "SELECT COUNT(*) as cnt FROM discover_requests WHERE user_id = ? AND media_type = 'movie' AND requested_at > ? AND status != 'denied' AND is_follow = 0"
  ).get(String(userId), since);
  return row?.cnt || 0;
}

function countRecentSeasonRequests(userId, windowDays) {
  const since = Math.floor(Date.now() / 1000) - windowDays * 86400;
  const row = db.prepare(
    "SELECT COALESCE(SUM(seasons_count), 0) as cnt FROM discover_requests WHERE user_id = ? AND media_type = 'tv' AND requested_at > ? AND status != 'denied' AND is_follow = 0"
  ).get(String(userId), since);
  return row?.cnt || 0;
}

// ── Known users (created here so migration block below can ALTER it) ─────────

db.exec(`
  CREATE TABLE IF NOT EXISTS known_users (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    thumb TEXT,
    seen_at INTEGER DEFAULT 0,
    is_admin INTEGER NOT NULL DEFAULT 0
  );
`);

// ── Discover requests log (created here so migration block below can ALTER it) ──

db.exec(`
  CREATE TABLE IF NOT EXISTS discover_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    title TEXT,
    service TEXT,
    requested_at INTEGER DEFAULT 0,
    seasons_count INTEGER DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'approved',
    denial_note TEXT,
    seasons_json TEXT,
    poster_url TEXT DEFAULT NULL,
    notified_available_at INTEGER DEFAULT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_discover_requests_user ON discover_requests(user_id);
`);

// ── Migrate: add columns if this is an existing DB ────────────────────────────
[
  'ALTER TABLE library_items ADD COLUMN rating REAL DEFAULT 0',
  "ALTER TABLE library_items ADD COLUMN rating_image TEXT DEFAULT ''",
  "ALTER TABLE library_items ADD COLUMN audience_rating_image TEXT DEFAULT ''",
  "ALTER TABLE library_items ADD COLUMN studio TEXT DEFAULT ''",
  'ALTER TABLE library_items ADD COLUMN tmdb_id TEXT DEFAULT NULL',
  // TVDB guid — YouTube web series often have TVDB entries but no TMDB one
  'ALTER TABLE library_items ADD COLUMN tvdb_id TEXT DEFAULT NULL',
  'ALTER TABLE library_items ADD COLUMN art TEXT DEFAULT NULL',
  'ALTER TABLE library_items ADD COLUMN leaf_count INTEGER DEFAULT NULL',
  // Expanded filter/sort fields (Plex parity)
  "ALTER TABLE library_items ADD COLUMN writers TEXT DEFAULT '[]'",
  "ALTER TABLE library_items ADD COLUMN producers TEXT DEFAULT '[]'",
  "ALTER TABLE library_items ADD COLUMN countries TEXT DEFAULT '[]'",
  "ALTER TABLE library_items ADD COLUMN collections TEXT DEFAULT '[]'",
  "ALTER TABLE library_items ADD COLUMN labels TEXT DEFAULT '[]'",
  "ALTER TABLE library_items ADD COLUMN edition TEXT DEFAULT ''",
  "ALTER TABLE library_items ADD COLUMN release_date TEXT DEFAULT ''",
  'ALTER TABLE library_items ADD COLUMN duration INTEGER DEFAULT 0',
  'ALTER TABLE library_items ADD COLUMN last_episode_added_at INTEGER DEFAULT 0',
  'ALTER TABLE library_items ADD COLUMN detail_synced_at INTEGER DEFAULT 0',
  // Automation (deletion profiles): resolution + total file size from the Media
  // element of the bulk listing. Movies only — shows carry per-episode media.
  'ALTER TABLE library_items ADD COLUMN video_resolution TEXT DEFAULT NULL',
  'ALTER TABLE library_items ADD COLUMN file_size INTEGER DEFAULT NULL',
  // YouTube-series support: TVDB-only requests (no TMDB entry) + downloader choice
  'ALTER TABLE discover_requests ADD COLUMN tvdb_id INTEGER DEFAULT NULL',
  'ALTER TABLE discover_requests ADD COLUMN downloader TEXT DEFAULT NULL',
  'ALTER TABLE discover_requests ADD COLUMN youtube_json TEXT DEFAULT NULL',
  'ALTER TABLE discover_requests ADD COLUMN seasons_count INTEGER DEFAULT 1',
  "ALTER TABLE discover_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'",
  'ALTER TABLE discover_requests ADD COLUMN denial_note TEXT',
  'ALTER TABLE discover_requests ADD COLUMN seasons_json TEXT',
  'ALTER TABLE discover_requests ADD COLUMN poster_url TEXT DEFAULT NULL',
  'ALTER TABLE discover_requests ADD COLUMN notified_available_at INTEGER DEFAULT NULL',
  'ALTER TABLE known_users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE known_users ADD COLUMN plex_token TEXT',
  'ALTER TABLE user_request_limits ADD COLUMN auto_approve_movies INTEGER',
  'ALTER TABLE user_request_limits ADD COLUMN auto_approve_tv INTEGER',
  'ALTER TABLE known_users ADD COLUMN followers_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE known_users ADD COLUMN following_count INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE user_request_limits ADD COLUMN review_privacy TEXT NOT NULL DEFAULT 'public'",
  // Jellyfin support: 'source' scopes library/watched rows to the media server
  // they came from; known_users grows provider identity + account linking.
  "ALTER TABLE library_items ADD COLUMN source TEXT NOT NULL DEFAULT 'plex'",
  "ALTER TABLE user_watched ADD COLUMN source TEXT NOT NULL DEFAULT 'plex'",
  "ALTER TABLE known_users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'plex'",
  'ALTER TABLE known_users ADD COLUMN linked_user_id TEXT DEFAULT NULL',
  'ALTER TABLE known_users ADD COLUMN jellyfin_token TEXT DEFAULT NULL',
  'ALTER TABLE user_request_limits ADD COLUMN preferred_source TEXT DEFAULT NULL',
].forEach(sql => { try { db.exec(sql); } catch (e) { if (!e.message.includes('duplicate column') && !e.message.includes('no such table')) throw e; } });

// Indexes over ALTER-added columns (must run after Segment A). In-library lookups
// are keyed by (tmdb_id, type) — TMDB namespaces ids per media type, so movie 121
// and tv 121 are different works and both halves of the key are load-bearing.
db.exec('CREATE INDEX IF NOT EXISTS idx_library_tmdb ON library_items(tmdb_id, type)');
db.exec('CREATE INDEX IF NOT EXISTS idx_library_source ON library_items(source)');
db.exec('CREATE INDEX IF NOT EXISTS idx_known_users_linked ON known_users(linked_user_id)');

// Segment B migrations: user preferences
['ALTER TABLE user_request_limits ADD COLUMN region TEXT DEFAULT NULL',
 'ALTER TABLE user_request_limits ADD COLUMN language TEXT DEFAULT NULL',
 'ALTER TABLE user_request_limits ADD COLUMN auto_request_movies INTEGER DEFAULT 0',
 'ALTER TABLE user_request_limits ADD COLUMN auto_request_tv INTEGER DEFAULT 0',
 'ALTER TABLE user_request_limits ADD COLUMN allow_requests_override INTEGER DEFAULT 0',
 'ALTER TABLE user_request_limits ADD COLUMN landing_page TEXT DEFAULT NULL',
 'ALTER TABLE user_request_limits ADD COLUMN show_mature INTEGER DEFAULT 0',
 // Taste quiz: null = never shown, 'skipped', 'done'
 'ALTER TABLE user_request_limits ADD COLUMN taste_quiz_state TEXT DEFAULT NULL',
].forEach(sql => { try { db.exec(sql); } catch (e) { if (!e.message.includes('duplicate column') && !e.message.includes('no such table')) throw e; } });

// Initialize global auto-request settings if not set
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'auto_request_watchlist_movies'").get()) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_request_watchlist_movies', 'false')").run();
}
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'auto_request_watchlist_tv'").get()) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_request_watchlist_tv', 'false')").run();
}

// ── One-time migrations (tracked by a migrations table) ───────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, ran_at INTEGER)`);
[
  {
    name: 'mature_rating_filter_v1',
    sql: () => {
      db.prepare('DELETE FROM tmdb_cache').run();
      db.prepare('DELETE FROM discover_pool_cache').run();
    },
  },
{
    name: 'content_rating_field_v1',
    sql: () => {
      db.prepare('DELETE FROM tmdb_cache').run();
      db.prepare('DELETE FROM discover_pool_cache').run();
    },
  },
  {
    name: 'reviews_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reviews (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
          tmdb_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          year INTEGER,
          rating REAL NOT NULL CHECK (rating >= 0.5 AND rating <= 5.0 AND rating % 0.5 = 0),
          review_text TEXT DEFAULT '',
          spoiler INTEGER DEFAULT 0,
          rewatch INTEGER DEFAULT 0,
          watched_date INTEGER NOT NULL,
          created_at INTEGER DEFAULT (unixepoch()),
          updated_at INTEGER DEFAULT (unixepoch()),
          UNIQUE(user_id, media_type, tmdb_id)
        );
        CREATE INDEX IF NOT EXISTS idx_reviews_user ON reviews(user_id);
        CREATE INDEX IF NOT EXISTS idx_reviews_tmdb ON reviews(media_type, tmdb_id);
      `);
    },
  },
  {
    // Persisted Tautulli watch history so the page reads from the DB instead of
    // hitting Tautulli live on every load. Keyed by Tautulli's history id so a
    // periodic background sync can upsert (new plays + updated in-progress rows).
    name: 'watch_history_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS watch_history (
          history_id INTEGER PRIMARY KEY,
          user_id TEXT,
          rating_key TEXT,
          grandparent_rating_key TEXT,
          parent_rating_key TEXT,
          title TEXT,
          parent_title TEXT,
          year INTEGER,
          media_type TEXT,
          thumb TEXT,
          watched_at INTEGER DEFAULT 0,
          duration INTEGER DEFAULT 0,
          percent_complete INTEGER DEFAULT 0,
          watched_status TEXT,
          user_name TEXT,
          user_thumb TEXT,
          season_number INTEGER,
          episode_number INTEGER,
          bitrate TEXT,
          resolution TEXT,
          synced_at INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_wh_user ON watch_history(user_id);
        CREATE INDEX IF NOT EXISTS idx_wh_date ON watch_history(watched_at);
      `);
    },
 },
  {
    name: 'tmdb_connections_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tmdb_connections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id TEXT NOT NULL UNIQUE,
          session_id TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'connected',
          connected_at INTEGER NOT NULL,
          last_verified_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tmdb_conn_user ON tmdb_connections(user_id);
      `);
    },
  },
  {
    // Track the star rating last successfully pushed to TMDB per review.
    // NULL = never synced. Lets the UI show a "pushed" (locked) vs "update"
    // state by comparing the current rating against this value.
    name: 'reviews_tmdb_synced_rating_v1',
    sql: () => {
      db.exec('ALTER TABLE reviews ADD COLUMN tmdb_synced_rating REAL');
    },
  },
  {
    name: 'review_reactions_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS review_reactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL,
          created_at INTEGER DEFAULT (unixepoch()),
          UNIQUE(review_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_reactions_review ON review_reactions(review_id);
      `);
    },
  },
  {
    name: 'review_comments_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS review_comments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL,
          parent_id INTEGER REFERENCES review_comments(id) ON DELETE CASCADE,
          body TEXT NOT NULL,
          created_at INTEGER DEFAULT (unixepoch()),
          updated_at INTEGER DEFAULT (unixepoch())
        );
        CREATE INDEX IF NOT EXISTS idx_comments_review ON review_comments(review_id);
      `);
    },
  },
  {
    name: 'user_follows_table_v1',
    sql: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_follows (
          follower_id TEXT NOT NULL,
          followee_id TEXT NOT NULL,
          created_at INTEGER DEFAULT (unixepoch()),
          PRIMARY KEY (follower_id, followee_id)
        );
        CREATE INDEX IF NOT EXISTS idx_follows_follower ON user_follows(follower_id);
        CREATE INDEX IF NOT EXISTS idx_follows_followee ON user_follows(followee_id);
      `);
    },
  },
  {
    // Allow reviews for library items that have no TMDB match (e.g. YouTube /
    // abridged content). tmdb_id becomes nullable, a rating_key column is added,
    // and uniqueness is enforced by two partial indexes (one per identity kind).
    // FK enforcement is paused for the table swap; ids are preserved so existing
    // review_reactions / review_comments references stay valid.
    name: 'reviews_rating_key_fallback_v1',
    sql: () => {
      db.exec('PRAGMA foreign_keys=OFF;');
      db.exec(`
        BEGIN;
        CREATE TABLE reviews_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
          tmdb_id INTEGER,
          rating_key TEXT,
          title TEXT NOT NULL,
          year INTEGER,
          rating REAL NOT NULL CHECK (rating >= 0.5 AND rating <= 5.0 AND rating % 0.5 = 0),
          review_text TEXT DEFAULT '',
          spoiler INTEGER DEFAULT 0,
          rewatch INTEGER DEFAULT 0,
          watched_date INTEGER NOT NULL,
          created_at INTEGER DEFAULT (unixepoch()),
          updated_at INTEGER DEFAULT (unixepoch()),
          tmdb_synced_rating REAL,
          CHECK (tmdb_id IS NOT NULL OR rating_key IS NOT NULL)
        );
        INSERT INTO reviews_new (id, user_id, media_type, tmdb_id, rating_key, title, year, rating, review_text, spoiler, rewatch, watched_date, created_at, updated_at, tmdb_synced_rating)
          SELECT id, user_id, media_type, tmdb_id, NULL, title, year, rating, review_text, spoiler, rewatch, watched_date, created_at, updated_at, tmdb_synced_rating FROM reviews;
        DROP TABLE reviews;
        ALTER TABLE reviews_new RENAME TO reviews;
        CREATE INDEX idx_reviews_user ON reviews(user_id);
        CREATE INDEX idx_reviews_tmdb ON reviews(media_type, tmdb_id);
        CREATE UNIQUE INDEX idx_reviews_uniq_tmdb ON reviews(user_id, media_type, tmdb_id) WHERE tmdb_id IS NOT NULL;
        CREATE UNIQUE INDEX idx_reviews_uniq_ratingkey ON reviews(user_id, rating_key) WHERE rating_key IS NOT NULL;
        COMMIT;
      `);
      db.exec('PRAGMA foreign_keys=ON;');
    },
  },
  {
    // Denormalized reaction/comment counts on each review so the feed avoids a
    // correlated COUNT() subquery per row (mirrors known_users.followers_count).
    // Maintained in the reaction/comment DB helpers; backfilled here.
    name: 'reviews_denormalized_counts_v1',
    sql: () => {
      db.exec('ALTER TABLE reviews ADD COLUMN reaction_count INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE reviews ADD COLUMN comment_count INTEGER NOT NULL DEFAULT 0');
      db.exec(`
        UPDATE reviews SET
          reaction_count = (SELECT COUNT(*) FROM review_reactions rr WHERE rr.review_id = reviews.id),
          comment_count  = (SELECT COUNT(*) FROM review_comments rc WHERE rc.review_id = reviews.id)
      `);
    },
  },
   {
     // Profile fields on known_users for bio, favorite genres, and favorite media.
     name: 'user_profile_v1',
     sql: () => {
       db.exec("ALTER TABLE known_users ADD COLUMN bio TEXT DEFAULT ''");
       db.exec("ALTER TABLE known_users ADD COLUMN favorite_genres TEXT DEFAULT '[]'");
       db.exec("ALTER TABLE known_users ADD COLUMN favorite_media TEXT DEFAULT '[]'");
     },
   },
   {
      // The Cast & Crew tab added structuredCast/structuredCrew to the tmdb
      // normalizers; entries cached before that lack those fields, so the modal's
      // credits come back empty. Clear the cache once to force a re-fetch.
      name: 'structured_credits_v1',
      sql: () => {
        db.prepare('DELETE FROM tmdb_cache').run();
      },
    },
    {
      // Content monitoring system — users create monitors with criteria that
      // match against new content. When content matches, a notification fires.
      name: 'monitors_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS monitors (
            id                   INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id              TEXT NOT NULL,
            name                 TEXT NOT NULL,
            enabled              INTEGER NOT NULL DEFAULT 1,
            match_mode           TEXT NOT NULL DEFAULT 'ALL' CHECK(match_mode IN ('ALL', 'ANY')),
            notify_plex          INTEGER NOT NULL DEFAULT 1,
            notify_requestable   INTEGER NOT NULL DEFAULT 1,
            created_at           INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at           INTEGER NOT NULL DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_monitors_user ON monitors(user_id, enabled);
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS monitor_criteria (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            monitor_id    INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
            type          TEXT NOT NULL,
            entity_id     TEXT,
            entity_name   TEXT NOT NULL,
            metadata      TEXT,
            created_at    INTEGER NOT NULL DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_criteria_monitor ON monitor_criteria(monitor_id);
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS monitor_notifications (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            monitor_id        INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
            user_id           TEXT NOT NULL,
            content_tmdb_id   TEXT NOT NULL,
            content_type      TEXT NOT NULL,
            notification_type TEXT NOT NULL,
            created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(monitor_id, content_tmdb_id, content_type, notification_type)
          );
          CREATE INDEX IF NOT EXISTS idx_monitor_notif_monitor ON monitor_notifications(monitor_id);
        `);
        try { db.exec('ALTER TABLE user_notification_prefs ADD COLUMN notify_monitor INTEGER DEFAULT 1'); } catch {}
      },
    },
    {
      // Per-user UI language for frontend localization (en/es/fr/de/pt).
      // Distinct from `language`, which controls TMDB metadata language.
      name: 'ui_language_v1',
      sql: () => {
        try { db.exec('ALTER TABLE user_request_limits ADD COLUMN ui_language TEXT'); } catch {}
      },
    },
    {
      // Automation: admin-configured external list sync (auto-requests + Plex
      // collection mirroring) and deletion profiles (criteria-based auto-delete
      // with dry_run/review/auto modes). CRUD lives in server/db/automation.js.
      name: 'automation_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS list_sources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            source_type TEXT NOT NULL,
            url TEXT,
            preset_key TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            media_type TEXT NOT NULL DEFAULT 'all',
            approval_mode TEXT NOT NULL DEFAULT 'auto' CHECK(approval_mode IN ('auto', 'pending')),
            sync_interval_hours INTEGER NOT NULL DEFAULT 24,
            max_requests_per_run INTEGER NOT NULL DEFAULT 10,
            collection_enabled INTEGER NOT NULL DEFAULT 0,
            collection_name TEXT,
            collection_visibility TEXT NOT NULL DEFAULT 'library' CHECK(collection_visibility IN ('home', 'recommended', 'library')),
            collection_rating_key TEXT,
            criteria_json TEXT DEFAULT NULL,
            match_mode TEXT NOT NULL DEFAULT 'ALL',
            last_synced_at INTEGER DEFAULT 0,
            last_status TEXT,
            last_error TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          );
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS list_source_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            list_id INTEGER NOT NULL REFERENCES list_sources(id) ON DELETE CASCADE,
            tmdb_id INTEGER NOT NULL,
            media_type TEXT NOT NULL,
            title TEXT,
            status TEXT NOT NULL DEFAULT 'seen',
            request_id INTEGER,
            first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
            last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
            requested_at INTEGER,
            UNIQUE(list_id, tmdb_id, media_type)
          );
          CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_source_items(list_id);
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS deletion_profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            mode TEXT NOT NULL DEFAULT 'dry_run' CHECK(mode IN ('dry_run', 'review', 'auto')),
            media_type TEXT NOT NULL DEFAULT 'movie' CHECK(media_type IN ('movie', 'show')),
            criteria_json TEXT NOT NULL DEFAULT '[]',
            exclusions_json TEXT NOT NULL DEFAULT '{}',
            grace_period_days INTEGER NOT NULL DEFAULT 0,
            max_deletions_per_run INTEGER NOT NULL DEFAULT 10,
            arr_import_exclusion INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          );
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS deletion_candidates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            profile_id INTEGER NOT NULL REFERENCES deletion_profiles(id) ON DELETE CASCADE,
            rating_key TEXT NOT NULL,
            tmdb_id TEXT,
            title TEXT,
            media_type TEXT,
            status TEXT NOT NULL DEFAULT 'matched' CHECK(status IN ('matched', 'pending_review', 'deleted', 'dismissed', 'failed')),
            first_matched_at INTEGER NOT NULL DEFAULT (unixepoch()),
            deleted_at INTEGER,
            delete_method TEXT,
            details_json TEXT,
            UNIQUE(profile_id, rating_key)
          );
          CREATE INDEX IF NOT EXISTS idx_del_candidates_status ON deletion_candidates(status);
        `);
      },
    },
    {
      // Criteria-based auto-request lists: a list source can be defined by the
      // same criteria vocabulary as content monitors (genre/cast/network/…)
      // instead of an external URL. Columns exist in the automation_v1 CREATE
      // for fresh installs; this adds them to databases created before.
      name: 'automation_criteria_v1',
      sql: () => {
        try { db.exec('ALTER TABLE list_sources ADD COLUMN criteria_json TEXT DEFAULT NULL'); } catch {}
        try { db.exec("ALTER TABLE list_sources ADD COLUMN match_mode TEXT NOT NULL DEFAULT 'ALL'"); } catch {}
      },
    },
    {
      // Compound indexes for the hottest filter+sort patterns: per-user watch
      // history ordered by recency, request lists filtered by user+status, and
      // comment threads ordered within a review. The existing single-column
      // indexes cover the filter but still left sorts as table scans.
      name: 'perf_compound_indexes_v1',
      sql: () => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_wh_user_date ON watch_history(user_id, watched_at DESC);
          CREATE INDEX IF NOT EXISTS idx_discover_requests_user_status ON discover_requests(user_id, status);
          CREATE INDEX IF NOT EXISTS idx_comments_review_date ON review_comments(review_id, created_at);
        `);
      },
    },
    {
      // Precomputed yearly Wrapped payloads (per user + server-wide). share_slug is
      // an unguessable capability for the public /og/wrapped image routes; it is
      // generated once and preserved across recomputes so shared URLs never break.
      name: 'wrapped_stats_table_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS wrapped_stats (
            user_id TEXT NOT NULL,
            year INTEGER NOT NULL,
            payload TEXT NOT NULL,
            share_slug TEXT NOT NULL UNIQUE,
            computed_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, year)
          );
          CREATE TABLE IF NOT EXISTS wrapped_global (
            year INTEGER PRIMARY KEY,
            payload TEXT NOT NULL,
            computed_at INTEGER NOT NULL
          );
        `);
      },
    },
    {
      // Jellyfin history rows have no numeric Tautulli id — they use synthetic
      // 'jf:<user>:<item>:<ts>' keys, so history_id becomes TEXT. The rebuild
      // keeps existing Tautulli rows (ids stored as their decimal string) and
      // adds a source column so per-server queries and syncs stay scoped.
      name: 'watch_history_jellyfin_v1',
      sql: () => {
        db.exec(`
          BEGIN;
          CREATE TABLE watch_history_new (
            history_id TEXT PRIMARY KEY,
            user_id TEXT,
            rating_key TEXT,
            grandparent_rating_key TEXT,
            parent_rating_key TEXT,
            title TEXT,
            parent_title TEXT,
            year INTEGER,
            media_type TEXT,
            thumb TEXT,
            watched_at INTEGER DEFAULT 0,
            duration INTEGER DEFAULT 0,
            percent_complete INTEGER DEFAULT 0,
            watched_status TEXT,
            user_name TEXT,
            user_thumb TEXT,
            season_number INTEGER,
            episode_number INTEGER,
            bitrate TEXT,
            resolution TEXT,
            synced_at INTEGER DEFAULT 0,
            source TEXT NOT NULL DEFAULT 'plex'
          );
          INSERT INTO watch_history_new
            SELECT CAST(history_id AS TEXT), user_id, rating_key, grandparent_rating_key,
                   parent_rating_key, title, parent_title, year, media_type, thumb,
                   watched_at, duration, percent_complete, watched_status, user_name,
                   user_thumb, season_number, episode_number, bitrate, resolution,
                   synced_at, 'plex'
            FROM watch_history;
          DROP TABLE watch_history;
          ALTER TABLE watch_history_new RENAME TO watch_history;
          CREATE INDEX idx_wh_user ON watch_history(user_id);
          CREATE INDEX idx_wh_date ON watch_history(watched_at);
          CREATE INDEX idx_wh_user_date ON watch_history(user_id, watched_at DESC);
          CREATE INDEX idx_wh_source ON watch_history(source);
          COMMIT;
        `);
      },
    },
    {
      // Provenance of Jellyfin history rows: 'snapshot' (a stand-in derived from
      // the item-level played state), 'session' (a play the websocket tracker
      // observed) or 'plugin' (a Playback Reporting record). Only a snapshot
      // stand-in may be replaced by a real play. Legacy complete jf: rows
      // can't be told apart, so they count as stand-ins; the old sync only
      // wrote complete stand-ins, so an incomplete row was a real play.
      // Tautulli rows keep NULL.
      name: 'watch_history_origin_v1',
      sql: () => {
        db.exec(`
          ALTER TABLE watch_history ADD COLUMN origin TEXT;
          UPDATE watch_history
            SET origin = CASE WHEN watched_status = 'incomplete' THEN 'session' ELSE 'snapshot' END
            WHERE source = 'jellyfin';
          CREATE INDEX IF NOT EXISTS idx_wh_user_item ON watch_history(user_id, rating_key);
        `);
      },
    },
    {
      // The monitor editor used to re-POST its full criteria list on every
      // save with no server-side replace, so each edit duplicated all rows.
      // One-time dedupe; the editor now swaps criteria atomically via
      // replaceCriteria so this can't recur.
      name: 'monitor_criteria_dedupe_v1',
      sql: () => {
        db.exec(`
          DELETE FROM monitor_criteria WHERE id NOT IN (
            SELECT MIN(id) FROM monitor_criteria
            GROUP BY monitor_id, type, entity_name, entity_id
          );
        `);
      },
    },
    {
      // Taste quiz: explicit per-user love/avoid entries feeding the recommender.
      name: 'user_taste_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS user_taste (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('genre','keyword','person','title','mood')),
            sentiment TEXT NOT NULL CHECK (sentiment IN ('love','avoid')),
            entity_id TEXT,
            entity_name TEXT NOT NULL,
            media_type TEXT,
            metadata TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(user_id, kind, entity_name)
          );
          CREATE INDEX IF NOT EXISTS idx_user_taste_user ON user_taste(user_id);
        `);
      },
    },
    {
      // Search-result clicks — an interest signal for the recommender.
      name: 'user_search_history_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS user_search_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            query TEXT,
            tmdb_id INTEGER,
            media_type TEXT,
            title TEXT,
            searched_at INTEGER NOT NULL DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_search_history_user ON user_search_history(user_id, searched_at DESC);
        `);
      },
    },
    {
      // Collection manager parity (Agregarr migration): per-list item cap,
      // season grab mode for TV requests, per-list exclusions, multi-URL
      // sources, and Plex presentation controls — unwatched-only smart
      // collections, item sort, home hub order and library (titleSort) order.
      name: 'automation_collections_v2',
      sql: () => {
        // The original CHECK on collection_visibility can't admit the new
        // 'owner_home' value, and SQLite can't drop a CHECK in place, so the
        // table is rebuilt (foreign keys off so the drop doesn't cascade into
        // list_source_items, whose FK follows the rename).
        db.exec('PRAGMA foreign_keys = OFF');
        try {
          db.exec(`
            CREATE TABLE list_sources_v2 (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              source_type TEXT NOT NULL,
              url TEXT,
              preset_key TEXT,
              enabled INTEGER NOT NULL DEFAULT 1,
              media_type TEXT NOT NULL DEFAULT 'all',
              approval_mode TEXT NOT NULL DEFAULT 'auto' CHECK(approval_mode IN ('auto', 'pending')),
              sync_interval_hours INTEGER NOT NULL DEFAULT 24,
              max_requests_per_run INTEGER NOT NULL DEFAULT 10,
              collection_enabled INTEGER NOT NULL DEFAULT 0,
              collection_name TEXT,
              collection_visibility TEXT NOT NULL DEFAULT 'library',
              collection_rating_key TEXT,
              criteria_json TEXT DEFAULT NULL,
              match_mode TEXT NOT NULL DEFAULT 'ALL',
              last_synced_at INTEGER DEFAULT 0,
              last_status TEXT,
              last_error TEXT,
              created_at INTEGER NOT NULL DEFAULT (unixepoch()),
              updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
              max_items INTEGER NOT NULL DEFAULT 0,
              season_mode TEXT NOT NULL DEFAULT 'all',
              exclusions_json TEXT DEFAULT NULL,
              collection_unwatched_only INTEGER NOT NULL DEFAULT 0,
              collection_sort TEXT NOT NULL DEFAULT 'list',
              home_order INTEGER NOT NULL DEFAULT 0,
              library_order INTEGER NOT NULL DEFAULT 0,
              collection_summary TEXT DEFAULT NULL
            );
            INSERT INTO list_sources_v2
              (id, name, source_type, url, preset_key, enabled, media_type, approval_mode,
               sync_interval_hours, max_requests_per_run, collection_enabled, collection_name,
               collection_visibility, collection_rating_key, criteria_json, match_mode,
               last_synced_at, last_status, last_error, created_at, updated_at)
            SELECT id, name, source_type, url, preset_key, enabled, media_type, approval_mode,
               sync_interval_hours, max_requests_per_run, collection_enabled, collection_name,
               collection_visibility, collection_rating_key, criteria_json, match_mode,
               last_synced_at, last_status, last_error, created_at, updated_at
            FROM list_sources;
            DROP TABLE list_sources;
            ALTER TABLE list_sources_v2 RENAME TO list_sources;
          `);
        } finally {
          db.exec('PRAGMA foreign_keys = ON');
        }
        // List position so collections can be rebuilt in source order without
        // re-fetching the source (30-minute quick sync of newly added items).
        try { db.exec('ALTER TABLE list_source_items ADD COLUMN position INTEGER DEFAULT NULL'); } catch {}
      },
    },
    {
      // Rolling-window auto-request limits per monitored list (movies per X
      // days, seasons per Y days) with a global default, and the originating
      // list on each request so the queue can show which list asked for it.
      name: 'automation_limits_v1',
      sql: () => {
        for (const col of [
          'limit_override INTEGER NOT NULL DEFAULT 0',
          'movie_limit INTEGER NOT NULL DEFAULT 0',
          'movie_window_days INTEGER NOT NULL DEFAULT 7',
          'season_limit INTEGER NOT NULL DEFAULT 0',
          'season_window_days INTEGER NOT NULL DEFAULT 7',
        ]) {
          try { db.exec(`ALTER TABLE list_sources ADD COLUMN ${col}`); } catch {}
        }
        try { db.exec('ALTER TABLE discover_requests ADD COLUMN origin_list_id INTEGER DEFAULT NULL'); } catch {}
        try { db.exec('CREATE INDEX IF NOT EXISTS idx_discover_requests_origin ON discover_requests(origin_list_id, requested_at)'); } catch {}
        // Back-fill from the list item links so existing auto-requests count.
        try {
          db.exec(`UPDATE discover_requests SET origin_list_id = (
            SELECT li.list_id FROM list_source_items li WHERE li.request_id = discover_requests.id LIMIT 1
          ) WHERE origin_list_id IS NULL AND user_id = 'autorequest'`);
        } catch {}
      },
    },
    {
      // Request policy state on discover_requests:
      //   is_follow     — a "Notify me" subscription to someone else's request.
      //                   Acquires nothing: no quota, hidden from pull consumers.
      //   season_gated  — names specific seasons, so it only counts as available
      //                   once those seasons are in the library (not merely the show).
      //   submit_error  — last connector submission failure of an approved row;
      //                   NULL once a submission succeeds.
      // Plus the watchlist auto-request worker's bookkeeping tables.
      name: 'request_policy_v1',
      sql: () => {
        for (const col of [
          'is_follow INTEGER NOT NULL DEFAULT 0',
          'season_gated INTEGER NOT NULL DEFAULT 0',
          'submit_error TEXT DEFAULT NULL',
        ]) {
          try { db.exec(`ALTER TABLE discover_requests ADD COLUMN ${col}`); } catch {}
        }
        // Follow rows used to be indistinguishable approved 'none' rows. They
        // carried no poster/list/downloader and always shadowed an earlier live
        // request for the same title by someone else.
        db.exec(`
          UPDATE discover_requests SET is_follow = 1
          WHERE service = 'none' AND status = 'approved'
            AND poster_url IS NULL AND downloader IS NULL AND tvdb_id IS NULL AND origin_list_id IS NULL
            AND user_id != 'autorequest' AND substr(user_id, 1, 6) != '__svc_'
            AND EXISTS (
              SELECT 1 FROM discover_requests o
              WHERE o.tmdb_id = discover_requests.tmdb_id AND o.media_type = discover_requests.media_type
                AND o.user_id != discover_requests.user_id AND o.id < discover_requests.id AND o.status != 'denied'
            )
        `);
        db.exec(`
          CREATE TABLE IF NOT EXISTS watchlist_auto_request_state (
            user_id TEXT NOT NULL,
            media_type TEXT NOT NULL,
            enabled_since INTEGER NOT NULL,
            PRIMARY KEY (user_id, media_type)
          );
          CREATE TABLE IF NOT EXISTS watchlist_auto_requests (
            user_id TEXT NOT NULL,
            media_type TEXT NOT NULL,
            tmdb_id INTEGER NOT NULL,
            title TEXT,
            status TEXT NOT NULL,
            request_id INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, media_type, tmdb_id)
          );
        `);
      },
    },
    {
      // direct_request_access is enforced server-side now: store the canonical
      // '0'/'1' instead of a legacy 'admin'/'all', keeping what those values
      // did in practice (everyone; see normalizeDirectRequestAccess).
      name: 'direct_request_access_canonical_v1',
      sql: () => {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'direct_request_access'").get();
        if (row && row.value !== '0' && row.value !== '1') {
          db.prepare("UPDATE settings SET value = ? WHERE key = 'direct_request_access'")
            .run(normalizeDirectRequestAccess(row.value));
        }
      },
    },
    {
      // Movie Night: groups of users (plus in-house personas for shared
      // accounts) with shared watch lists, +1/-1 votes, comments, weekday
      // themes and a round-robin rotation cursor. Entries are never hard
      // deleted — 'cancelled' keeps the vote history auditable.
      name: 'movie_night_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS movie_night_groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            theme_emoji TEXT,
            mode TEXT NOT NULL DEFAULT 'rolling' CHECK (mode IN ('scheduled','recurring','rolling')),
            event_at INTEGER,
            created_by TEXT NOT NULL,
            rotate_mode INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER DEFAULT (unixepoch())
          );

          CREATE TABLE IF NOT EXISTS movie_night_members (
            group_id INTEGER NOT NULL REFERENCES movie_night_groups(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('host','member')),
            joined_at INTEGER DEFAULT (unixepoch()),
            PRIMARY KEY (group_id, user_id)
          );
          CREATE INDEX IF NOT EXISTS idx_mn_members_user ON movie_night_members(user_id);

          CREATE TABLE IF NOT EXISTS movie_night_personas (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL REFERENCES movie_night_groups(id) ON DELETE CASCADE,
            display_name TEXT NOT NULL,
            avatar_emoji TEXT,
            created_by TEXT,
            created_at INTEGER DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_mn_personas_group ON movie_night_personas(group_id);

          CREATE TABLE IF NOT EXISTS movie_night_themes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL REFERENCES movie_night_groups(id) ON DELETE CASCADE,
            weekday INTEGER,
            name TEXT NOT NULL,
            genre_filter TEXT,
            active INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_mn_themes_group ON movie_night_themes(group_id);

          CREATE TABLE IF NOT EXISTS movie_night_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL REFERENCES movie_night_groups(id) ON DELETE CASCADE,
            media_type TEXT NOT NULL CHECK (media_type IN ('movie','tv')),
            tmdb_id INTEGER,
            rating_key TEXT,
            title TEXT NOT NULL,
            year INTEGER,
            thumb TEXT,
            added_by TEXT NOT NULL,
            persona_id INTEGER REFERENCES movie_night_personas(id) ON DELETE SET NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','watched','cancelled')),
            added_at INTEGER DEFAULT (unixepoch()),
            watched_at INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_mn_entries_group ON movie_night_entries(group_id, status);

          CREATE TABLE IF NOT EXISTS movie_night_votes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id INTEGER NOT NULL REFERENCES movie_night_entries(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            persona_id INTEGER REFERENCES movie_night_personas(id) ON DELETE SET NULL,
            vote INTEGER NOT NULL CHECK (vote IN (1,-1)),
            updated_at INTEGER DEFAULT (unixepoch()),
            UNIQUE(entry_id, user_id, persona_id)
          );
          CREATE INDEX IF NOT EXISTS idx_mn_votes_entry ON movie_night_votes(entry_id);
          -- SQLite treats NULLs as distinct in UNIQUE constraints, so a persona-less
          -- user could otherwise stack duplicate votes; this pins (entry, user) when
          -- the vote is cast without a persona.
          CREATE UNIQUE INDEX IF NOT EXISTS uniq_mn_votes_no_persona
            ON movie_night_votes(entry_id, user_id) WHERE persona_id IS NULL;

          CREATE TABLE IF NOT EXISTS movie_night_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id INTEGER NOT NULL REFERENCES movie_night_entries(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            persona_id INTEGER REFERENCES movie_night_personas(id) ON DELETE SET NULL,
            body TEXT NOT NULL,
            created_at INTEGER DEFAULT (unixepoch()),
            updated_at INTEGER DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_mn_comments_entry ON movie_night_comments(entry_id, created_at);

          CREATE TABLE IF NOT EXISTS movie_night_rotation (
            group_id INTEGER PRIMARY KEY REFERENCES movie_night_groups(id) ON DELETE CASCADE,
            cursor INTEGER NOT NULL DEFAULT 0,
            last_rotated_at INTEGER
          );
        `);
      },
    },
    {
      // Category packs (Kometa-style automatic collections): the collections a
      // library pack owns, plus pack membership and a yearly schedule window
      // on monitored lists (seasonal rows are scheduled lists).
      name: 'category_packs_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS category_collections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pack TEXT NOT NULL,
            pack_key TEXT NOT NULL,
            media TEXT NOT NULL,
            title TEXT NOT NULL,
            plex_key TEXT,
            jf_id TEXT,
            visibility TEXT NOT NULL DEFAULT 'library',
            item_count INTEGER NOT NULL DEFAULT 0,
            last_synced_at INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            UNIQUE(pack, pack_key, media)
          );
        `);
        for (const col of ['pack TEXT DEFAULT NULL', 'pack_key TEXT DEFAULT NULL', 'schedule_start TEXT DEFAULT NULL', 'schedule_end TEXT DEFAULT NULL']) {
          try { db.exec(`ALTER TABLE list_sources ADD COLUMN ${col}`); } catch {}
        }
      },
    },
    {
      // Watch Together: a party is one title a host and their invitees play in
      // sync on their own Plex or Jellyfin players. Only the roster and lifecycle live
      // here — playback state is runtime-only (services/watchParty).
      name: 'watch_party_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS watch_parties (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            host_id TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'plex' CHECK (source IN ('plex','jellyfin')),
            rating_key TEXT NOT NULL,
            title TEXT NOT NULL,
            subtitle TEXT,
            thumb TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','starting','playing','ended')),
            created_at INTEGER DEFAULT (unixepoch()),
            started_at INTEGER,
            ended_at INTEGER
          );

          CREATE TABLE IF NOT EXISTS watch_party_members (
            party_id INTEGER NOT NULL REFERENCES watch_parties(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'guest' CHECK (role IN ('host','guest')),
            status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','ready','declined')),
            client_id TEXT,
            client_name TEXT,
            control_base TEXT,
            PRIMARY KEY (party_id, user_id)
          );
          CREATE INDEX IF NOT EXISTS idx_wp_members_user ON watch_party_members(user_id);
        `);
      },
    },
    {
      // Watch Together: the library title a party was started from and its
      // section (the party's rating_key is the episode the driver picked), so
      // invitees are checked against what they may access (services/libraryAccess).
      name: 'watch_party_library_v1',
      sql: () => {
        const cols = db.prepare('PRAGMA table_info(watch_parties)').all().map(c => c.name);
        if (!cols.includes('library_key')) db.exec('ALTER TABLE watch_parties ADD COLUMN library_key TEXT');
        if (!cols.includes('section_id')) db.exec('ALTER TABLE watch_parties ADD COLUMN section_id TEXT');
      },
    },
    {
      // Per-user library access mirrored from the media servers (Plex sharing,
      // Jellyfin user policy) — services/libraryAccess. Keyed by provider
      // identity (Plex account id or 'jf_<guid>'), never the canonical id, so
      // linking/unlinking accounts needs no re-keying (not in USER_ID_TABLES).
      // user_visible_items lists what a user sees in filtered sections only.
      name: 'library_access_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS user_library_access (
            user_id TEXT NOT NULL,
            source TEXT NOT NULL,
            role TEXT NOT NULL,
            all_sections INTEGER NOT NULL DEFAULT 0,
            section_ids TEXT NOT NULL DEFAULT '[]',
            filtered_section_ids TEXT NOT NULL DEFAULT '[]',
            filters TEXT DEFAULT NULL,
            fetched_at INTEGER,
            last_attempt_at INTEGER,
            last_error TEXT,
            PRIMARY KEY (user_id, source)
          );
          CREATE TABLE IF NOT EXISTS user_visible_items (
            user_id TEXT NOT NULL,
            source TEXT NOT NULL,
            rating_key TEXT NOT NULL,
            PRIMARY KEY (user_id, source, rating_key)
          );
        `);
      },
    },
    {
      // Backfill the genre index from the titles already cached. Rows whose
      // data isn't an object with a genres array (some are malformed, a few
      // were stored double-stringified) get no index rows, as they matched
      // no genre before either. The JSON functions raise on malformed text,
      // so the nested CASEs guard every call rather than a WHERE clause,
      // whose evaluation order is not guaranteed.
      name: 'tmdb_cache_genre_index_v1',
      sql: () => {
        db.exec(`
          DELETE FROM tmdb_cache_genres;
          INSERT OR IGNORE INTO tmdb_cache_genres (tmdb_id, media_type, genre, original_language)
          SELECT c.tmdb_id, c.media_type, j.value, json_extract(c.doc, '$.originalLanguage')
          FROM (
            SELECT tmdb_id, media_type,
              CASE WHEN json_valid(data)
                THEN CASE WHEN json_type(data, '$.genres') = 'array' THEN data END
              END AS doc
            FROM tmdb_cache
          ) c, json_each(c.doc, '$.genres') j
          WHERE j.type = 'text';
        `);
      },
    },
    {
      // History identity that outlives the library. When an item is removed
      // (pruned, deleted, re-keyed by a re-add), its library row is archived
      // so watch history keeps its TMDB identity, runtime and the features the
      // taste profile reads. Rows the archive never saw are resolved later by
      // title or TMDB search (matched_by records how); alias_of points an old
      // key at the live item that replaced it. watch_history.runtime (seconds,
      // NULL = unknown) lets a play's completion be shown as unknown, not 0%.
      name: 'history_identity_v1',
      sql: () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS library_item_archive (
            rating_key TEXT PRIMARY KEY,
            source TEXT NOT NULL DEFAULT 'plex',
            type TEXT,
            title TEXT,
            year INTEGER,
            tmdb_id TEXT,
            tvdb_id TEXT,
            runtime INTEGER,
            alias_of TEXT,
            row_json TEXT,
            matched_by TEXT NOT NULL DEFAULT 'library',
            archived_at INTEGER NOT NULL DEFAULT (unixepoch())
          );
          CREATE INDEX IF NOT EXISTS idx_archive_tmdb ON library_item_archive(tmdb_id, type);
          ALTER TABLE watch_history ADD COLUMN runtime INTEGER;
          CREATE INDEX IF NOT EXISTS idx_wh_show ON watch_history(user_id, grandparent_rating_key);
        `);
      },
    },
    {
      // Deletion profiles can be limited to some of Plex's library folders
      // (JSON array of paths, [] = all), and a failed deletion is retried a
      // limited number of times.
      name: 'deletion_locations_v1',
      sql: () => {
        try { db.exec("ALTER TABLE deletion_profiles ADD COLUMN locations_json TEXT NOT NULL DEFAULT '[]'"); } catch {}
        try { db.exec('ALTER TABLE deletion_candidates ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0'); } catch {}
      },
    },
    {
      // 1 while a request still has to be added to its requester's watchlist
      // once the title is available; back to 0 when that is done.
      name: 'request_watchlist_v1',
      sql: () => {
        try { db.exec('ALTER TABLE discover_requests ADD COLUMN watchlist_on_available INTEGER NOT NULL DEFAULT 0'); } catch {}
      },
    },
  ].forEach(({ name, sql }) => {
   const already = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(name);
   if (!already) {
     sql();
     db.prepare('INSERT INTO migrations (name, ran_at) VALUES (?, ?)').run(name, Date.now());
     console.log(`[db] Migration applied: ${name}`);
   }
});

// User ratings table (Plex star ratings, per user)
db.exec(`
  CREATE TABLE IF NOT EXISTS user_ratings (
    user_id TEXT NOT NULL,
    rating_key TEXT NOT NULL,
    user_rating REAL NOT NULL,
    PRIMARY KEY (user_id, rating_key)
  );
`);
// Which server a rating was imported from, so one provider's reconcile can
// drop ratings that disappeared upstream without touching the other's. Plex
// rating keys are numeric; existing non-numeric keys are Jellyfin item ids.
try {
  db.exec("ALTER TABLE user_ratings ADD COLUMN source TEXT NOT NULL DEFAULT 'plex'");
  db.exec("UPDATE user_ratings SET source = 'jellyfin' WHERE rating_key GLOB '*[^0-9]*'");
} catch (e) { if (!e.message.includes('duplicate column')) throw e; }

// ── Library items ─────────────────────────────────────────────────────────────

// Bulk upsert from the Plex section/all listing. Uses ON CONFLICT DO UPDATE (not
// INSERT OR REPLACE) so it updates only bulk-sourced columns and never clobbers the
// detail-only columns (producers, labels, detail_synced_at) populated by the per-item
// backfill, nor last_episode_added_at which is computed separately.
const stmtUpsertItem = db.prepare(`
  INSERT INTO library_items
    (rating_key, section_id, title, year, thumb, art, type, genres, directors, cast,
     audience_rating, content_rating, added_at, summary, synced_at,
     rating, rating_image, audience_rating_image, studio, tmdb_id, tvdb_id, leaf_count,
     writers, countries, collections, edition, release_date, duration,
     video_resolution, file_size, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(rating_key) DO UPDATE SET
    section_id=excluded.section_id, title=excluded.title, year=excluded.year,
    thumb=excluded.thumb, art=excluded.art, type=excluded.type, genres=excluded.genres,
    directors=excluded.directors, cast=excluded.cast, audience_rating=excluded.audience_rating,
    content_rating=excluded.content_rating, added_at=excluded.added_at, summary=excluded.summary,
    synced_at=excluded.synced_at, rating=excluded.rating, rating_image=excluded.rating_image,
    audience_rating_image=excluded.audience_rating_image, studio=excluded.studio,
    -- An id the listing no longer carries keeps the stored one (a TMDB id
    -- resolved from a TVDB id by services/historyIdentity survives resyncs).
    tmdb_id=COALESCE(excluded.tmdb_id, library_items.tmdb_id), tvdb_id=COALESCE(excluded.tvdb_id, library_items.tvdb_id),
    leaf_count=excluded.leaf_count, writers=excluded.writers,
    countries=excluded.countries, collections=excluded.collections, edition=excluded.edition,
    release_date=excluded.release_date, duration=excluded.duration,
    video_resolution=excluded.video_resolution, file_size=excluded.file_size,
    source=excluded.source
`);

const stmtItemCollections = db.prepare('SELECT collections FROM library_items WHERE rating_key = ?');

// `withDetails: true` also writes producers/labels and stamps detail_synced_at in
// the same transaction — for sources whose listing already carries the detail
// fields (Jellyfin), so those rows never enter the Plex-only detail backfill.
// `collections: null` means membership is unknown (an incremental Jellyfin
// fetch, or a failed BoxSet lookup): the row keeps the names it already has.
function upsertManyItems(items, { withDetails = false } = {}) {
  withTransaction(() => {
    for (const item of items) {
      const collections = item.collections == null
        ? (stmtItemCollections.get(String(item.ratingKey))?.collections ?? '[]')
        : JSON.stringify(item.collections);
      stmtUpsertItem.run(
        item.ratingKey, item.sectionId, item.title, item.year, item.thumb, item.art || null, item.type,
        JSON.stringify(item.genres), JSON.stringify(item.directors), JSON.stringify(item.cast),
        item.audienceRating, item.contentRating, item.addedAt, item.summary,
        Math.floor(Date.now() / 1000),
        item.rating, item.ratingImage, item.audienceRatingImage, item.studio,
        item.tmdbId || null, item.tvdbId || null, item.leafCount ?? null,
        JSON.stringify(item.writers || []), JSON.stringify(item.countries || []),
        collections, item.edition || '',
        item.releaseDate || '', item.duration || 0,
        item.videoResolution || null, item.fileSize ?? null,
        item.source || 'plex'
      );
      if (withDetails) updateItemDetailFields(item.ratingKey, item);
    }
  });
}

// Remove cached items in a section that are no longer present in Plex. `validRatingKeys`
// is the authoritative full set from a section sync. Prevents stale rows (deleted /
// re-keyed items) from lingering — those serve dead poster paths and phantom results.
// Returns the number of rows pruned.
function pruneLibrarySectionItems(sectionId, validRatingKeys) {
  if (!validRatingKeys || validRatingKeys.length === 0) return 0; // never wipe on an empty/failed fetch
  const keep = new Set(validRatingKeys.map(String));
  const existing = db.prepare('SELECT rating_key FROM library_items WHERE section_id = ?').all(String(sectionId));
  const stale = existing.filter(r => !keep.has(String(r.rating_key))).map(r => r.rating_key);
  if (stale.length === 0) return 0;
  withTransaction(() => {
    archiveLibraryItemsByKeys(stale);
    const del = db.prepare('DELETE FROM library_items WHERE rating_key = ?');
    for (const key of stale) del.run(key);
  });
  return stale.length;
}

// ── Library item archive (history identity beyond the library) ───────────────
// A removed item's last library row, so watch history and reviews keep its
// TMDB id, runtime and taste features. Archived on every removal path (prune,
// section delete/clear, the deletion executor); a live row with the same key
// always takes precedence (services/historyIdentity.resolveEntity).
const stmtArchiveItem = db.prepare(`
  INSERT INTO library_item_archive
    (rating_key, source, type, title, year, tmdb_id, tvdb_id, runtime, alias_of, row_json, matched_by, archived_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(rating_key) DO UPDATE SET
    source=excluded.source, type=excluded.type, title=excluded.title, year=excluded.year,
    tmdb_id=COALESCE(excluded.tmdb_id, library_item_archive.tmdb_id),
    tvdb_id=COALESCE(excluded.tvdb_id, library_item_archive.tvdb_id),
    runtime=COALESCE(excluded.runtime, library_item_archive.runtime),
    alias_of=excluded.alias_of, row_json=COALESCE(excluded.row_json, library_item_archive.row_json),
    matched_by=excluded.matched_by, archived_at=excluded.archived_at
`);

// Upsert one archive entry. `row` (optional) is a raw library_items row whose
// fields fill anything `entry` leaves out.
function upsertArchivedItem(entry, row = null) {
  const r = row || {};
  const pick = (k, rk) => (entry[k] !== undefined ? entry[k] : (r[rk] ?? null));
  const tmdb = pick('tmdbId', 'tmdb_id');
  const tvdb = pick('tvdbId', 'tvdb_id');
  const runtime = entry.runtime !== undefined ? entry.runtime
    : (Number(r.duration) > 0 ? Math.round(Number(r.duration) / 1000) : null);
  stmtArchiveItem.run(
    String(entry.ratingKey ?? r.rating_key),
    pick('source', 'source') || 'plex',
    pick('type', 'type'),
    pick('title', 'title'),
    pick('year', 'year') != null ? Number(pick('year', 'year')) : null,
    tmdb != null && tmdb !== '' ? String(tmdb) : null,
    tvdb != null && tvdb !== '' ? String(tvdb) : null,
    runtime != null ? Math.round(Number(runtime)) || null : null,
    entry.aliasOf != null ? String(entry.aliasOf) : null,
    entry.rowJson !== undefined ? entry.rowJson : (row ? JSON.stringify(row) : null),
    entry.matchedBy || 'library',
    Math.floor(Date.now() / 1000),
  );
}

function archiveLibraryRows(rows) {
  if (!rows?.length) return 0;
  withTransaction(() => { for (const r of rows) upsertArchivedItem({ ratingKey: r.rating_key }, r); });
  return rows.length;
}

function archiveLibraryItemsByKeys(keys) {
  const list = [...new Set((keys || []).map(String))];
  const get = db.prepare('SELECT * FROM library_items WHERE rating_key = ?');
  return archiveLibraryRows(list.map(k => get.get(k)).filter(Boolean));
}

function getArchivedItem(ratingKey) {
  if (ratingKey == null) return null;
  return db.prepare('SELECT * FROM library_item_archive WHERE rating_key = ?').get(String(ratingKey)) || null;
}

// Archived keys that carry one TMDB identity ('movie' | 'tv').
function getArchivedKeysByTmdbId(tmdbId, mediaType) {
  const type = mediaType === 'tv' ? 'show' : 'movie';
  return db.prepare('SELECT rating_key FROM library_item_archive WHERE tmdb_id = ? AND type = ?')
    .all(String(tmdbId), type).map(r => String(r.rating_key));
}

// The newest archived row of a title, which can have left the library more than
// once under different keys.
function getNewestArchivedItem(tmdbId, type, source) {
  return db.prepare(`SELECT * FROM library_item_archive WHERE tmdb_id = ? AND type = ? AND source = ?
    ORDER BY archived_at DESC, rating_key DESC LIMIT 1`).get(String(tmdbId), type, source) || null;
}

// Archived keys that alias (point at) a live item.
function getArchivedAliasKeys(liveKey) {
  return db.prepare('SELECT rating_key FROM library_item_archive WHERE alias_of = ?')
    .all(String(liveKey)).map(r => String(r.rating_key));
}

// Update detail-only fields (producers, labels) fetched from /library/metadata, and stamp
// detail_synced_at so the backfill is restart-safe and one-time. Optionally accepts the
// bulk fields too (the websocket detail path has the full payload).
const stmtUpdateItemDetail = db.prepare(`
  UPDATE library_items SET producers = ?, labels = ?, detail_synced_at = ?
  WHERE rating_key = ?
`);

function updateItemDetailFields(ratingKey, { producers = [], labels = [] } = {}) {
  stmtUpdateItemDetail.run(
    JSON.stringify(producers || []), JSON.stringify(labels || []),
    Math.floor(Date.now() / 1000), String(ratingKey)
  );
}

const stmtUpdateLastEpisode = db.prepare(
  'UPDATE library_items SET last_episode_added_at = ? WHERE rating_key = ?'
);

function updateLastEpisodeAdded(showKey, ts) {
  stmtUpdateLastEpisode.run(ts || 0, String(showKey));
}

// Items that still need the per-item detail backfill (producers/labels). Movies + shows only.
// Plex rows only — the backfill hits /library/metadata/<key>, which a Jellyfin GUID
// would 404 forever. Newest rows first so a stuck row can't starve fresh ones.
function getItemsNeedingDetailSync(limit = 50) {
  return db.prepare(
    "SELECT rating_key, section_id FROM library_items WHERE detail_synced_at = 0 AND source = 'plex' ORDER BY rowid DESC LIMIT ?"
  ).all(limit).map(r => ({ ratingKey: r.rating_key, sectionId: r.section_id }));
}

function rowToItem(r) {
  return {
    ratingKey: r.rating_key,
    sectionId: r.section_id,
    title: r.title,
    year: r.year,
    thumb: r.thumb,
    art: r.art || null,
    type: r.type,
    genres: JSON.parse(r.genres || '[]').filter(g => g && g.trim()),
    directors: JSON.parse(r.directors || '[]'),
    cast: JSON.parse(r.cast || '[]'),
    audienceRating: r.audience_rating,
    contentRating: r.content_rating,
    addedAt: r.added_at,
    summary: r.summary,
    rating: r.rating || 0,
    ratingImage: r.rating_image || '',
    audienceRatingImage: r.audience_rating_image || '',
    studio: r.studio || '',
    tmdbId: r.tmdb_id || null,
    tvdbId: r.tvdb_id || null,
    leafCount: r.leaf_count ?? null,
    writers: JSON.parse(r.writers || '[]'),
    producers: JSON.parse(r.producers || '[]'),
    countries: JSON.parse(r.countries || '[]'),
    collections: JSON.parse(r.collections || '[]'),
    labels: JSON.parse(r.labels || '[]'),
    edition: r.edition || '',
    releaseDate: r.release_date || '',
    duration: r.duration || 0,
    lastEpisodeAddedAt: r.last_episode_added_at || 0,
    videoResolution: r.video_resolution || null,
    fileSize: r.file_size ?? null,
    source: r.source || 'plex',
  };
}

function getLibraryItemsFromDb(sectionId) {
  return db.prepare('SELECT * FROM library_items WHERE section_id = ?')
    .all(String(sectionId)).map(rowToItem);
}

// `access` (optional, services/libraryAccess) limits the rows to what one user
// may see; omitted or null keeps the unfiltered admin/background behaviour.
// That holds for the other optional-access accessors below too, so routes pass
// req.libraryAccess only where libraryAccess.middleware ran (else forRequest).
function getLibraryItemsBySource(source, type = null, access = null) {
  const p = sqlPredicate(access);
  if (type) {
    return db.prepare(`SELECT * FROM library_items WHERE source = ? AND type = ? AND ${p.sql}`)
      .all(String(source), String(type), ...p.params).map(rowToItem);
  }
  return db.prepare(`SELECT * FROM library_items WHERE source = ? AND ${p.sql}`)
    .all(String(source), ...p.params).map(rowToItem);
}

function getLibraryItemByKey(ratingKey) {
  const r = db.prepare('SELECT * FROM library_items WHERE rating_key = ?').get(String(ratingKey));
  return r ? rowToItem(r) : null;
}

// getLibraryItemByKey for one user: null when the row is missing or the user
// can't access it (access null = unrestricted, undefined = no access).
function getLibraryItemByKeyFor(ratingKey, access) {
  const p = sqlPredicate(access);
  const r = db.prepare(`SELECT * FROM library_items WHERE rating_key = ? AND ${p.sql}`)
    .get(String(ratingKey), ...p.params);
  return r ? rowToItem(r) : null;
}

// Start time (epoch seconds) of a user's newest play in the watch history, 0 for none
function getLastPlayAt(userId) {
  return db.prepare('SELECT MAX(watched_at) AS at FROM watch_history WHERE user_id = ?').get(String(userId))?.at || 0;
}

// ── User watched ──────────────────────────────────────────────────────────────

const stmtReplaceWatched = db.prepare(
  'INSERT OR REPLACE INTO user_watched (user_id, rating_key, synced_at, source) VALUES (?, ?, ?, ?)'
);
// A server stops listing a title once it is deleted there. That says nothing
// about whether it was watched or rated, so rows of removed titles are kept.
const notRemoved = (table) => `(EXISTS (SELECT 1 FROM library_items li WHERE li.rating_key = ${table}.rating_key)
  OR NOT EXISTS (SELECT 1 FROM library_item_archive a WHERE a.rating_key = ${table}.rating_key))`;
const stmtClearWatchedBySource = db.prepare(
  `DELETE FROM user_watched WHERE user_id = ? AND source = ? AND ${notRemoved('user_watched')}`
);

// Clear-then-insert, scoped to one source so the Plex and Jellyfin watched syncs
// can't wipe each other's rows for a linked (canonical) user.
function replaceWatchedBatch(userId, ratingKeys, source = 'plex') {
  withTransaction(() => {
    stmtClearWatchedBySource.run(String(userId), source);
    const now = Math.floor(Date.now() / 1000);
    for (const key of ratingKeys) {
      stmtReplaceWatched.run(String(userId), String(key), now, source);
    }
  });
}

// Includes the current key of a title that was watched, removed and added again.
// CROSS JOIN pins the join order: this runs on most page requests, and the
// planner otherwise starts from the whole library.
const stmtWatchedKeys = db.prepare(`
  SELECT rating_key FROM user_watched WHERE user_id = ?1
  UNION
  SELECT li.rating_key FROM user_watched uw
    CROSS JOIN library_item_archive a ON a.rating_key = uw.rating_key
    CROSS JOIN library_items li ON li.tmdb_id = a.tmdb_id AND li.type = a.type AND +li.source = a.source
    WHERE uw.user_id = ?1
  UNION
  SELECT li.rating_key FROM user_watched uw
    CROSS JOIN library_item_archive a ON a.rating_key = uw.rating_key
    CROSS JOIN library_items li ON li.rating_key = a.alias_of
    WHERE uw.user_id = ?1
`);
function getWatchedKeysFromDb(userId) {
  return new Set(stmtWatchedKeys.all(String(userId)).map(r => r.rating_key));
}

// "<tmdbId>:<movie|tv>" of everything a user watched, in the library or not.
function getWatchedTmdbKeys(userId) {
  const rows = db.prepare(`
    SELECT i.tmdb_id, i.type FROM user_watched uw JOIN library_items i ON i.rating_key = uw.rating_key
      WHERE uw.user_id = ?1 AND i.tmdb_id IS NOT NULL
    UNION
    SELECT a.tmdb_id, a.type FROM user_watched uw JOIN library_item_archive a ON a.rating_key = uw.rating_key
      WHERE uw.user_id = ?1 AND a.tmdb_id IS NOT NULL
  `).all(String(userId));
  return new Set(rows.map(r => `${r.tmdb_id}:${r.type === 'show' ? 'tv' : 'movie'}`));
}

// ── Watch history (cached Tautulli history) ─────────────────────────────────────

const stmtUpsertWatchHistory = db.prepare(`
  INSERT INTO watch_history
    (history_id, user_id, rating_key, grandparent_rating_key, parent_rating_key,
     title, parent_title, year, media_type, thumb, watched_at, duration,
     percent_complete, watched_status, user_name, user_thumb, season_number,
     episode_number, bitrate, resolution, synced_at, source, origin, runtime)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(history_id) DO UPDATE SET
    user_id=excluded.user_id, rating_key=excluded.rating_key,
    grandparent_rating_key=excluded.grandparent_rating_key,
    parent_rating_key=excluded.parent_rating_key, title=excluded.title,
    parent_title=excluded.parent_title, year=excluded.year, media_type=excluded.media_type,
    thumb=excluded.thumb, watched_at=excluded.watched_at, duration=excluded.duration,
    percent_complete=excluded.percent_complete, watched_status=excluded.watched_status,
    user_name=excluded.user_name, user_thumb=excluded.user_thumb,
    season_number=excluded.season_number, episode_number=excluded.episode_number,
    bitrate=excluded.bitrate, resolution=excluded.resolution, synced_at=excluded.synced_at,
    source=excluded.source, origin=excluded.origin,
    runtime=COALESCE(excluded.runtime, watch_history.runtime)
  WHERE NOT (COALESCE(excluded.origin, '') = 'snapshot'
             AND COALESCE(watch_history.origin, '') IN ('session', 'plugin'))
`);

// Bulk upsert mapped history rows (camelCase, as produced by the Tautulli and
// Jellyfin services). history_id is TEXT: Tautulli rows keep their numeric id
// as a decimal string, Jellyfin rows use synthetic 'jf…:' keys. A Jellyfin
// snapshot stand-in never overwrites a real (session/plugin) play.
function upsertWatchHistoryBatch(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = Math.floor(Date.now() / 1000);
  let count = 0;
  withTransaction(() => {
    for (const r of rows) {
      if (r.historyId == null) continue;
      stmtUpsertWatchHistory.run(
        String(r.historyId),
        r.userId != null ? String(r.userId) : null,
        r.ratingKey != null ? String(r.ratingKey) : null,
        r.grandparentRatingKey || null,
        r.parentRatingKey || null,
        r.title || null,
        r.parentTitle || null,
        r.year != null ? Number(r.year) : null,
        r.mediaType || null,
        r.thumb || null,
        r.watchedAt ? Number(r.watchedAt) : 0,
        r.duration ? Number(r.duration) : 0,
        // NULL = unknown completion (a play of a removed item with no runtime).
        r.percentComplete === null ? null : (Number(r.percentComplete) || 0),
        r.watchedStatus || null,
        r.userName || null,
        r.userThumb || null,
        r.seasonNumber != null ? Number(r.seasonNumber) : null,
        r.episodeNumber != null ? Number(r.episodeNumber) : null,
        r.bitrate || null,
        r.resolution || null,
        now,
        r.source || 'plex',
        r.origin || null,
        r.runtime ? Math.round(Number(r.runtime)) : null
      );
      count++;
    }
  });
  return count;
}

function rowToWatchHistoryItem(r) {
  return {
    historyId: r.history_id,
    userId: r.user_id != null ? String(r.user_id) : null,
    ratingKey: r.rating_key != null ? String(r.rating_key) : null,
    grandparentRatingKey: r.grandparent_rating_key || null,
    parentRatingKey: r.parent_rating_key || null,
    title: r.title || 'Unknown',
    parentTitle: r.parent_title || null,
    year: r.year || null,
    mediaType: r.media_type === 'episode' ? 'episode' : 'movie',
    thumb: r.thumb || null,
    watchedAt: r.watched_at || 0,
    duration: r.duration || 0,
    // null = unknown (no runtime for a removed item), shown as such.
    percentComplete: r.percent_complete == null ? null : r.percent_complete,
    watchedStatus: r.watched_status || (r.percent_complete == null ? 'unknown' : 'incomplete'),
    runtime: r.runtime || null,
    userName: r.user_name || null,
    userThumb: r.user_thumb || null,
    seasonNumber: r.season_number || null,
    episodeNumber: r.episode_number || null,
    bitrate: r.bitrate || null,
    resolution: r.resolution || null,
  };
}

// Filter/sort/paginate cached history entirely in SQL. `ownUserId` locks results
// to one user (standard users); `includeUserIds` narrows an admin's aggregate view.
//
// Episodes of the same show watched by the same user on the same calendar day are
// collapsed into a single parent "group" (with a `children` array); everything else
// is its own single row. Pagination is over groups, so a binge counts as one entry.
function queryWatchHistory(opts = {}) {
  const {
    ownUserId = null,
    includeUserIds = null,
    mediaType = 'all',
    startDate = null,
    endDate = null,
    watchedStatus = 'all',
    search = '',
    sortBy = 'date',
    sortDir = 'desc',
    page = 1,
    perPage = 25,
    // When set, restrict to rows the given user has reviewed. Reviews attach to the
    // matched library item (the movie itself, or an episode's parent show) by tmdb
    // id, falling back to rating_key — mirroring the per-item enrichment in the API.
    reviewedByUserId = null,
  } = opts;

  const where = [];
  const params = [];

  if (ownUserId != null) {
    where.push('user_id = ?');
    params.push(String(ownUserId));
  } else if (Array.isArray(includeUserIds) && includeUserIds.length) {
    where.push(`user_id IN (${includeUserIds.map(() => '?').join(',')})`);
    params.push(...includeUserIds.map(String));
  }

  if (mediaType === 'movie') { where.push('media_type = ?'); params.push('movie'); }
  else if (mediaType === 'show' || mediaType === 'episode') { where.push('media_type = ?'); params.push('episode'); }

  if (startDate) { where.push('watched_at >= ?'); params.push(Number(startDate)); }
  if (endDate) { where.push('watched_at <= ?'); params.push(Number(endDate)); }

  if (watchedStatus === 'complete') { where.push('watched_status = ?'); params.push('complete'); }
  else if (watchedStatus === 'incomplete') { where.push('watched_status = ?'); params.push('incomplete'); }

  if (search) {
    where.push('(title LIKE ? OR parent_title LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like);
  }

  if (reviewedByUserId != null) {
    // Removed items resolve through the archive (their last library row).
    where.push(`EXISTS (
      SELECT 1 FROM (
        SELECT rating_key, tmdb_id, type FROM library_items
        UNION ALL SELECT rating_key, tmdb_id, type FROM library_item_archive
      ) li
      JOIN reviews r ON r.user_id = ?
        AND (
          (li.tmdb_id IS NOT NULL
            AND r.tmdb_id = CAST(li.tmdb_id AS INTEGER)
            AND r.media_type = CASE WHEN li.type = 'show' THEN 'tv' ELSE 'movie' END)
          OR r.rating_key = li.rating_key
        )
      WHERE li.rating_key = CASE
        WHEN watch_history.media_type = 'episode' THEN watch_history.grandparent_rating_key
        ELSE watch_history.rating_key END
    )`);
    params.push(String(reviewedByUserId));
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // Group key: same show + same user + same local calendar day → one group.
  const grpExpr = `CASE
      WHEN media_type = 'episode' AND grandparent_rating_key IS NOT NULL
        THEN 'g|' || grandparent_rating_key || '|' || COALESCE(user_id,'') || '|' || strftime('%Y-%m-%d', watched_at, 'unixepoch', 'localtime')
      ELSE 's|' || history_id
    END`;

  const dir = sortDir === 'asc' ? 'ASC' : 'DESC';
  const groupOrder = sortBy === 'title'
    ? `grp_title COLLATE NOCASE ${dir}`
    : sortBy === 'duration'
      ? `grp_duration ${dir}`
      : `grp_date ${dir}`;

  const perPageNum = Math.min(100, Math.max(1, Number(perPage) || 25));
  const pageNum = Math.max(1, Number(page) || 1);
  const offset = (pageNum - 1) * perPageNum;

  // Total number of groups (drives pagination).
  const total = db.prepare(`
    WITH matched AS (SELECT (${grpExpr}) AS grp FROM watch_history ${whereSql})
    SELECT COUNT(*) AS c FROM (SELECT grp FROM matched GROUP BY grp)
  `).get(...params)?.c || 0;

  const pages = Math.max(1, Math.ceil(total / perPageNum));

  // One page of groups with their aggregate/representative fields.
  const groupRows = db.prepare(`
    WITH matched AS (SELECT *, (${grpExpr}) AS grp FROM watch_history ${whereSql})
    SELECT
      grp,
      COUNT(*) AS cnt,
      MAX(watched_at) AS grp_date,
      SUM(duration) AS grp_duration,
      MAX(COALESCE(parent_title, title)) AS grp_title,
      MAX(grandparent_rating_key) AS grp_show_key,
      MAX(year) AS grp_year,
      MAX(user_id) AS grp_user_id,
      MAX(user_name) AS grp_user_name,
      MAX(user_thumb) AS grp_user_thumb
    FROM matched
    GROUP BY grp
    ORDER BY ${groupOrder}
    LIMIT ? OFFSET ?
  `).all(...params, perPageNum, offset);

  if (groupRows.length === 0) return { items: [], total, page: pageNum, pages };

  // All child rows for the groups on this page (single rows included).
  const keys = groupRows.map(g => g.grp);
  const childRows = db.prepare(`
    WITH matched AS (SELECT *, (${grpExpr}) AS grp FROM watch_history ${whereSql})
    SELECT * FROM matched WHERE grp IN (${keys.map(() => '?').join(',')})
    ORDER BY watched_at DESC, history_id DESC
  `).all(...params, ...keys);

  const childrenByGrp = new Map();
  for (const r of childRows) {
    if (!childrenByGrp.has(r.grp)) childrenByGrp.set(r.grp, []);
    childrenByGrp.get(r.grp).push(r);
  }

  const items = groupRows.map(g => {
    const rows = childrenByGrp.get(g.grp) || [];
    if (g.cnt <= 1) {
      const item = rowToWatchHistoryItem(rows[0] || {});
      item.isGroup = false;
      return item;
    }
    const showKey = g.grp_show_key != null ? String(g.grp_show_key) : null;
    // Numeric keys are Plex rating keys; GUID-shaped keys are Jellyfin item ids.
    const groupThumb = !showKey ? null
      : /^\d+$/.test(showKey) ? `/library/metadata/${showKey}/thumb`
      : `/Items/${showKey}/Images/Primary`;
    return {
      isGroup: true,
      groupKey: g.grp,
      historyId: g.grp,
      ratingKey: showKey,
      grandparentRatingKey: showKey,
      title: g.grp_title || 'Unknown',
      parentTitle: null,
      year: g.grp_year || null,
      mediaType: 'episode',
      thumb: groupThumb,
      watchedAt: g.grp_date || 0,
      duration: g.grp_duration || 0,
      percentComplete: 0,
      watchedStatus: 'complete',
      episodeCount: g.cnt,
      userId: g.grp_user_id != null ? String(g.grp_user_id) : null,
      userName: g.grp_user_name || null,
      userThumb: g.grp_user_thumb || null,
      children: rows.map(rowToWatchHistoryItem),
    };
  });

  return { items, total, page: pageNum, pages };
}

// Distinct users that appear in cached history (for the admin filter list).
function getWatchHistoryUsers() {
  const rows = db.prepare(`
    SELECT user_id AS id, user_name AS name, user_thumb AS thumb
    FROM watch_history
    WHERE user_id IS NOT NULL
    GROUP BY user_id
    ORDER BY name COLLATE NOCASE ASC
  `).all();
  return rows.map(r => ({ id: String(r.id), name: r.name || `User ${r.id}`, thumb: r.thumb || null }));
}

function getWatchHistoryCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM watch_history').get()?.c || 0;
}

// ── Sync log ──────────────────────────────────────────────────────────────────

function getSyncTime(key) {
  const row = db.prepare('SELECT last_sync FROM sync_log WHERE key = ?').get(key);
  return row ? row.last_sync : 0;
}

function setSyncTime(key) {
  db.prepare('INSERT OR REPLACE INTO sync_log (key, last_sync) VALUES (?, ?)')
    .run(key, Math.floor(Date.now() / 1000));
}

// ── Admin stats ───────────────────────────────────────────────────────────────

function getAdminStats() {
  const movieCount = db.prepare("SELECT COUNT(*) as c FROM library_items WHERE type = 'movie'").get()?.c || 0;
  const tvCount = db.prepare("SELECT COUNT(*) as c FROM library_items WHERE type = 'show'").get()?.c || 0;
  const dismissalCount = db.prepare("SELECT COUNT(*) as c FROM dismissals").get()?.c || 0;

  // Per-user watched counts — all known users, counts all watched items (not filtered by current library).
  // last_sync is the newest watched sync for the identity: Plex stamps
  // watched_<userId>, Jellyfin jf_watched_<guid> (user_id 'jf_<guid>'). A Plex
  // row also counts the sync of the Jellyfin account linked to it, whose
  // history lands under the Plex id. 0 = never synced.
  const watchedStats = db.prepare(`
    SELECT
      ku.user_id,
      ku.username,
      ku.thumb,
      ku.auth_provider,
      ku.linked_user_id,
      ku.seen_at AS last_login,
      COALESCE(w.watched_count, 0) AS watched_count,
      COALESCE((
        SELECT MAX(sl.last_sync) FROM sync_log sl
        WHERE sl.key = 'watched_' || ku.user_id
           OR (ku.user_id LIKE 'jf\\_%' ESCAPE '\\' AND sl.key = 'jf_watched_' || SUBSTR(ku.user_id, 4))
           OR sl.key IN (
             SELECT 'jf_watched_' || SUBSTR(j.user_id, 4) FROM known_users j
             WHERE j.linked_user_id = ku.user_id AND j.auth_provider = 'jellyfin'
           )
      ), 0) AS last_sync,
      COALESCE(r.request_count, 0) AS request_count
    FROM known_users ku
    LEFT JOIN (
      SELECT uw.user_id, COUNT(*) as watched_count
      FROM user_watched uw
      GROUP BY uw.user_id
    ) w ON w.user_id = ku.user_id
    LEFT JOIN (
      SELECT user_id, COUNT(*) as request_count
      FROM discover_requests GROUP BY user_id
    ) r ON r.user_id = ku.user_id
    ORDER BY ku.seen_at DESC
  `).all();

  // Sync times — newest sync across every section (Plex or Jellyfin) holding that type
  const lastSyncFor = (type) => db.prepare(`
    SELECT MAX(last_sync) AS t FROM sync_log
    WHERE key IN (SELECT DISTINCT 'library_' || section_id FROM library_items WHERE type = ?)
  `).get(type)?.t || 0;
  const libSync1 = lastSyncFor('movie');
  const libSync2 = lastSyncFor('show');

  return {
    library: {
      movies: movieCount,
      tv: tvCount,
      lastSyncMovies: libSync1,
      lastSyncTV: libSync2,
    },
    users: watchedStats,
    dismissals: dismissalCount,
  };
}

function clearUserWatched(userId) {
  db.prepare('DELETE FROM user_watched WHERE user_id = ?').run(String(userId));
  db.prepare('DELETE FROM sync_log WHERE key = ?').run(`watched_${userId}`);
}

function clearAllUserWatched() {
  db.prepare('DELETE FROM user_watched').run();
  db.prepare("DELETE FROM sync_log WHERE key LIKE 'watched_%'").run();
}

function clearLibraryDb(sectionId) {
  archiveLibraryRows(sectionId
    ? db.prepare('SELECT * FROM library_items WHERE section_id = ?').all(String(sectionId))
    : db.prepare('SELECT * FROM library_items').all());
  if (sectionId) {
    db.prepare('DELETE FROM library_items WHERE section_id = ?').run(String(sectionId));
    db.prepare('DELETE FROM sync_log WHERE key = ?').run(`library_${sectionId}`);
  } else {
    db.prepare('DELETE FROM library_items').run();
    db.prepare("DELETE FROM sync_log WHERE key LIKE 'library_%'").run();
  }
}

function clearUserDismissals(userId) {
  if (userId) {
    db.prepare('DELETE FROM dismissals WHERE plex_user_id = ?').run(String(userId));
  } else {
    db.prepare('DELETE FROM dismissals').run();
  }
}

// ── Known users (username cache) ─────────────────────────────────────────────

function upsertKnownUser(userId, username, thumb, token) {
  db.prepare(`
    INSERT INTO known_users (user_id, username, thumb, seen_at, plex_token)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = excluded.username,
      thumb = excluded.thumb,
      seen_at = excluded.seen_at,
      plex_token = excluded.plex_token
  `).run(String(userId), username, thumb || null, Math.floor(Date.now() / 1000), token || null);
}

// Seed from sessions on startup — updates token/name/thumb but preserves seen_at
function seedKnownUser(userId, username, thumb, token) {
  db.prepare(`
    INSERT INTO known_users (user_id, username, thumb, seen_at, plex_token)
    VALUES (?, ?, ?, 0, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = excluded.username,
      thumb = excluded.thumb,
      plex_token = excluded.plex_token
  `).run(String(userId), username, thumb || null, token || null);
}

function getAllKnownUsersWithTokens() {
  return db.prepare('SELECT user_id, plex_token FROM known_users WHERE plex_token IS NOT NULL').all();
}

// ── Jellyfin identities & account linking ────────────────────────────────────
// Jellyfin users live in known_users under 'jf_<guid>' ids with
// auth_provider='jellyfin'. Linking points the Jellyfin row at the Plex row via
// linked_user_id; the Plex row is canonical — all per-user data keys on it.

function upsertJellyfinUser(userId, username, thumb, token) {
  db.prepare(`
    INSERT INTO known_users (user_id, username, thumb, seen_at, auth_provider, jellyfin_token)
    VALUES (?, ?, ?, ?, 'jellyfin', ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = excluded.username,
      thumb = excluded.thumb,
      seen_at = excluded.seen_at,
      jellyfin_token = COALESCE(excluded.jellyfin_token, known_users.jellyfin_token)
  `).run(String(userId), username, thumb || null, Math.floor(Date.now() / 1000), token || null);
}

// Background-sync variant: creates/refreshes the row without touching seen_at
// (which means "last login") or the stored login token.
function seedJellyfinUser(userId, username, thumb) {
  db.prepare(`
    INSERT INTO known_users (user_id, username, thumb, seen_at, auth_provider)
    VALUES (?, ?, ?, 0, 'jellyfin')
    ON CONFLICT(user_id) DO UPDATE SET
      username = excluded.username,
      thumb = COALESCE(excluded.thumb, known_users.thumb)
  `).run(String(userId), username, thumb || null);
}

// Follows a linked Jellyfin row to its Plex (canonical) row; identity otherwise.
function resolveCanonicalUserId(userId) {
  const row = db.prepare('SELECT linked_user_id FROM known_users WHERE user_id = ?').get(String(userId));
  return row?.linked_user_id ? String(row.linked_user_id) : String(userId);
}

function getKnownUserById(userId) {
  return db.prepare('SELECT * FROM known_users WHERE user_id = ?').get(String(userId)) || null;
}

// At most one row: a Plex user links one Jellyfin account (see
// enforceOneJellyfinLinkPerUser).
function getLinkedJellyfinRow(plexUserId) {
  return db.prepare("SELECT * FROM known_users WHERE linked_user_id = ? AND auth_provider = 'jellyfin' LIMIT 1")
    .get(String(plexUserId)) || null;
}

function getJellyfinUsers() {
  return db.prepare("SELECT * FROM known_users WHERE auth_provider = 'jellyfin'").all();
}

// One Jellyfin account per Plex user. Everything downstream (library access,
// Watch Together, the history and Favorites syncs) reads a single linked row,
// and each account's sync replaces the canonical user's Jellyfin state, so a
// second link would silently fight the first. Links made before this rule are
// repaired by keeping the most recently seen account; the others become
// standalone again (data already merged stays with the Plex account). Returns
// how many links were removed.
function enforceOneJellyfinLinkPerUser() {
  return withTransaction(() => {
    const rows = db.prepare(`
      SELECT user_id, linked_user_id FROM known_users WHERE linked_user_id IS NOT NULL
      ORDER BY linked_user_id, seen_at DESC, user_id
    `).all();
    let removed = 0;
    let kept = null;
    for (const row of rows) {
      if (kept?.linked_user_id === row.linked_user_id) {
        db.prepare('UPDATE known_users SET linked_user_id = NULL WHERE user_id = ?').run(row.user_id);
        console.warn(`[db] Unlinked ${row.user_id} from ${row.linked_user_id}: ${kept.user_id} stays linked (one Jellyfin account per user)`);
        removed++;
      } else {
        kept = row;
      }
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uniq_known_users_linked_user ON known_users(linked_user_id) WHERE linked_user_id IS NOT NULL');
    return removed;
  });
}

if (!db.prepare("SELECT 1 FROM migrations WHERE name = 'jellyfin_link_one_to_one_v1'").get()) {
  const removed = enforceOneJellyfinLinkPerUser();
  db.prepare('INSERT INTO migrations (name, ran_at) VALUES (?, ?)').run('jellyfin_link_one_to_one_v1', Date.now());
  console.log(`[db] Migration applied: jellyfin_link_one_to_one_v1 (${removed} duplicate links removed)`);
}

// Per-user tables re-keyed when a Jellyfin identity merges into a Plex one.
// user_library_access / user_visible_items are deliberately absent: they are
// keyed by provider identity, not the canonical user.
const USER_ID_TABLES = [
  ['dismissals', 'plex_user_id'],
  ['explore_dismissals', 'plex_user_id'],
  ['user_watched', 'user_id'],
  ['watchlist', 'user_id'],
  ['user_ratings', 'user_id'],
  ['user_request_limits', 'user_id'],
  ['discover_requests', 'user_id'],
  ['reviews', 'user_id'],
  ['review_reactions', 'user_id'],
  ['review_comments', 'user_id'],
  ['user_follows', 'follower_id'],
  ['user_follows', 'followee_id'],
  ['notifications', 'user_id'],
  ['user_notification_prefs', 'user_id'],
  ['user_push_subscriptions', 'user_id'],
  ['watch_history', 'user_id'],
  ['issues', 'user_id'],
  ['issue_comments', 'user_id'],
  ['monitors', 'user_id'],
  ['monitor_notifications', 'user_id'],
  ['tmdb_connections', 'user_id'],
  ['wrapped_stats', 'user_id'],
  ['user_taste', 'user_id'],
  ['user_search_history', 'user_id'],
  ['notification_queue', 'user_id'],
  ['watchlist_auto_request_state', 'user_id'],
  ['watchlist_auto_requests', 'user_id'],
  ['movie_night_groups', 'created_by'],
  ['movie_night_members', 'user_id'],
  ['movie_night_personas', 'created_by'],
  ['movie_night_entries', 'added_by'],
  ['movie_night_votes', 'user_id'],
  ['movie_night_comments', 'user_id'],
  ['watch_parties', 'host_id'],
  ['watch_party_members', 'user_id'],
];

// Memberships whose role must survive a collision: when both ids are in the
// same group/party the target's row is the one kept, so a host role held by
// the source is carried onto it first.
const MEMBER_ROLE_TABLES = [['movie_night_members', 'group_id'], ['watch_party_members', 'party_id']];

function mergeRows(fromId, toId) {
  const from = String(fromId);
  const to = String(toId);
  for (const [table, scope] of MEMBER_ROLE_TABLES) {
    try {
      db.prepare(`UPDATE ${table} SET role = 'host' WHERE user_id = ? AND ${scope} IN (
        SELECT ${scope} FROM ${table} WHERE user_id = ? AND role = 'host')`).run(to, from);
    } catch (e) { console.warn(`[merge] ${table}.role: ${e.message}`); }
  }
  for (const [table, col] of USER_ID_TABLES) {
    try {
      db.prepare(`UPDATE OR IGNORE ${table} SET ${col} = ? WHERE ${col} = ?`).run(to, from);
      db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(from);
    } catch (e) { console.warn(`[merge] ${table}.${col}: ${e.message}`); }
  }
  // A follow between the two accounts became a self-follow; the counters of
  // everyone whose follows collapsed are recomputed.
  db.prepare('DELETE FROM user_follows WHERE follower_id = ? AND followee_id = ?').run(to, to);
  for (const id of new Set([from, to, ...getFollowers(to), ...getFollowing(to)])) updateFollowCounts(id);
}

// One-time merge of everything keyed by `fromId` into `toId`. UPDATE OR IGNORE
// keeps the target's row on unique collisions (e.g. both accounts reviewed the
// same movie, or voted on the same Movie Night entry); leftover source rows
// are then dropped.
function mergeUserData(fromId, toId) {
  withTransaction(() => mergeRows(fromId, toId));
}

// Throws (code 'LINK_CONFLICT') when the Plex user already has a different
// Jellyfin account; re-linking the same pair is a no-op merge.
function linkJellyfinAccount(jfUserId, plexUserId) {
  withTransaction(() => {
    const other = db.prepare('SELECT user_id FROM known_users WHERE linked_user_id = ? AND user_id != ?')
      .get(String(plexUserId), String(jfUserId));
    if (other) {
      const err = new Error(`Plex user ${plexUserId} is already linked to Jellyfin account ${other.user_id}`);
      err.code = 'LINK_CONFLICT';
      throw err;
    }
    db.prepare('UPDATE known_users SET linked_user_id = ? WHERE user_id = ?')
      .run(String(plexUserId), String(jfUserId));
    mergeRows(jfUserId, plexUserId);
  });
}

function unlinkJellyfinAccount(jfUserId) {
  db.prepare('UPDATE known_users SET linked_user_id = NULL WHERE user_id = ?').run(String(jfUserId));
}

// TMDB ids are only unique within a media type (movie 121 = The Two Towers,
// tv 121 = Doctor Who 1963), so always pass mediaType when the caller knows it.
// Omitting it keeps the old type-blind behaviour and can match the wrong work.
// Passing `access` (services/libraryAccess) returns a row that user may see —
// a title can sit in several sections (4K, kids copies) — or null if none is
// visible. Leaving it out keeps the unfiltered behaviour below.
function getLibraryItemByTmdbId(tmdbId, mediaType, source = null, access = undefined) {
  if (access !== undefined) {
    const p = sqlPredicate(access);
    const where = ['tmdb_id = ?'];
    const params = [String(tmdbId)];
    if (mediaType) { where.push('type = ?'); params.push(mediaType === 'tv' ? 'show' : 'movie'); }
    if (source) { where.push('source = ?'); params.push(source); }
    return db.prepare(`SELECT * FROM library_items WHERE ${where.join(' AND ')} AND ${p.sql} LIMIT 1`)
      .get(...params, ...p.params) || null;
  }
  if (mediaType) {
    const plexType = mediaType === 'tv' ? 'show' : 'movie';
    if (source) {
      return db.prepare('SELECT * FROM library_items WHERE tmdb_id = ? AND type = ? AND source = ? LIMIT 1')
        .get(String(tmdbId), plexType, source);
    }
    return db.prepare('SELECT * FROM library_items WHERE tmdb_id = ? AND type = ? LIMIT 1')
      .get(String(tmdbId), plexType);
  }
  return db.prepare('SELECT * FROM library_items WHERE tmdb_id = ? LIMIT 1').get(String(tmdbId));
}

function touchKnownUser(userId) {
  db.prepare('UPDATE known_users SET seen_at = ? WHERE user_id = ?')
    .run(Math.floor(Date.now() / 1000), String(userId));
}

function getKnownUsers() {
  return db.prepare('SELECT user_id, username, thumb FROM known_users ORDER BY seen_at DESC').all();
}

// ── Watchlist (local DB — avoids Plex playlist 401 for Friend accounts) ───────

db.exec(`
  CREATE TABLE IF NOT EXISTS watchlist (
    user_id TEXT NOT NULL,
    rating_key TEXT NOT NULL,
    added_at INTEGER DEFAULT 0,
    plex_playlist_id TEXT,
    plex_item_id TEXT,
    PRIMARY KEY (user_id, rating_key)
  );
`);
// Migrate: add plex columns if this is an existing watchlist table
['ALTER TABLE watchlist ADD COLUMN plex_playlist_id TEXT',
 'ALTER TABLE watchlist ADD COLUMN plex_item_id TEXT',
 'ALTER TABLE watchlist ADD COLUMN plex_guid TEXT',
 "ALTER TABLE watchlist ADD COLUMN source TEXT NOT NULL DEFAULT 'plex'",
].forEach(sql => { try { db.exec(sql); } catch (e) { if (!e.message.includes('duplicate column') && !e.message.includes('no such table')) throw e; } });

function addToWatchlistDb(userId, ratingKey, source = 'plex') {
  db.prepare(`INSERT OR IGNORE INTO watchlist (user_id, rating_key, added_at, source) VALUES (?, ?, ?, ?)`)
    .run(String(userId), String(ratingKey), Math.floor(Date.now() / 1000), source);
}

function removeFromWatchlistDb(userId, ratingKey) {
  db.prepare('DELETE FROM watchlist WHERE user_id = ? AND rating_key = ?')
    .run(String(userId), String(ratingKey));
}

function getWatchlistFromDb(userId, source = null) {
  const rows = source
    ? db.prepare('SELECT rating_key FROM watchlist WHERE user_id = ? AND source = ? ORDER BY added_at DESC').all(String(userId), source)
    : db.prepare('SELECT rating_key FROM watchlist WHERE user_id = ? ORDER BY added_at DESC').all(String(userId));
  return rows.map(r => r.rating_key);
}

// Rows with timestamps — used by the plex.tv watchlist reconciler to honor a grace window.
function getWatchlistRows(userId, source = null) {
  if (source) {
    return db.prepare('SELECT rating_key, added_at FROM watchlist WHERE user_id = ? AND source = ?')
      .all(String(userId), source);
  }
  return db.prepare('SELECT rating_key, added_at FROM watchlist WHERE user_id = ?')
    .all(String(userId));
}

function updateWatchlistPlexIds(userId, ratingKey, plexPlaylistId, plexItemId) {
  db.prepare('UPDATE watchlist SET plex_playlist_id = ?, plex_item_id = ? WHERE user_id = ? AND rating_key = ?')
    .run(plexPlaylistId, plexItemId, String(userId), String(ratingKey));
}

function getWatchlistPlexIds(userId, ratingKey) {
  return db.prepare('SELECT plex_playlist_id, plex_item_id, plex_guid FROM watchlist WHERE user_id = ? AND rating_key = ?')
    .get(String(userId), String(ratingKey));
}

function updateWatchlistPlexGuid(userId, ratingKey, plexGuid) {
  db.prepare('UPDATE watchlist SET plex_guid = ? WHERE user_id = ? AND rating_key = ?')
    .run(plexGuid, String(userId), String(ratingKey));
}

// ── User ratings (Plex star ratings, Jellyfin likes) ─────────────────────────

const stmtUpsertUserRating = db.prepare(
  'INSERT OR REPLACE INTO user_ratings (user_id, rating_key, user_rating, source) VALUES (?, ?, ?, ?)'
);

function upsertUserRatings(userId, ratings, source = 'plex') {
  withTransaction(() => {
    for (const { ratingKey, userRating } of ratings) {
      stmtUpsertUserRating.run(String(userId), String(ratingKey), userRating, source);
    }
  });
}

// Clear-then-insert one provider's imported ratings, like replaceWatchedBatch.
// Only call it with a complete upstream read: a rating missing from `ratings`
// is treated as cleared upstream. Reviews live in their own table and are
// never touched.
function replaceUserRatings(userId, ratings, source) {
  withTransaction(() => {
    db.prepare(`DELETE FROM user_ratings WHERE user_id = ? AND source = ? AND ${notRemoved('user_ratings')}`).run(String(userId), source);
    for (const { ratingKey, userRating } of ratings) {
      stmtUpsertUserRating.run(String(userId), String(ratingKey), userRating, source);
    }
  });
}

function getUserRatingsFromDb(userId) {
  const rows = db.prepare('SELECT rating_key, user_rating FROM user_ratings WHERE user_id = ?').all(String(userId));
  return new Map(rows.map(r => [r.rating_key, r.user_rating]));
}

// ── Theme ─────────────────────────────────────────────────────────────────────

const DEFAULT_ACCENT = '#e5a00d';
let _themeColorCache = null;

function getThemeColor() {
  if (_themeColorCache !== null) return _themeColorCache;
  const row = db.prepare("SELECT value FROM settings WHERE key = 'theme_color'").get();
  _themeColorCache = row ? row.value : DEFAULT_ACCENT;
  return _themeColorCache;
}

function setThemeColor(hex) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('theme_color', ?)")
    .run(hex);
  _themeColorCache = hex;
}

// ── Watchlist mode (admin only) ───────────────────────────────────────────────
// 'watchlist' = sync to plex.tv Watchlist (default, works for all accounts)
// 'playlist'  = sync to a private server playlist (for use with pd_zurg etc.)
// Only applies to the server owner (admin); Friends always use plex.tv Watchlist.

function getAdminWatchlistMode() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'admin_watchlist_mode'").get();
  return row ? row.value : 'watchlist';
}

function setAdminWatchlistMode(mode) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_watchlist_mode', ?)")
    .run(mode);
}

// ── Server owner Plex user ID ─────────────────────────────────────────────────
// The owner gets playlist-mode watchlist sync when playlist mode is enabled.
// Set via the admin panel — pick from the known users list.

function getOwnerUserId() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'owner_plex_user_id'").get();
  return row ? row.value : null;
}

function setOwnerUserId(userId) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('owner_plex_user_id', ?)")
    .run(String(userId));
}

// ── Generic settings helpers ──────────────────────────────────────────────────

function getSetting(key, defaultValue = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : defaultValue;
}

function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .run(key, String(value));
}

function getConnectionSettings() {
  return {
    plexUrl: getSetting('plex_url', '') || process.env.PLEX_URL || '',
    plexToken: !!(getSetting('plex_token', '') || process.env.PLEX_TOKEN),
    tautulliUrl: getSetting('tautulli_url', '') || process.env.TAUTULLI_URL || '',
    tautulliApiKey: !!(getSetting('tautulli_api_key', '') || process.env.TAUTULLI_API_KEY),
    tmdbApiKey: getSetting('tmdb_api_key', '') || process.env.TMDB_API_KEY || '',
    discoverEnabled: getSetting('discover_enabled', '1') === '1',
    overseerrUrl: getSetting('overseerr_url', ''),
    overseerrApiKey: getSetting('overseerr_api_key', ''),
    overseerrEnabled: getSetting('overseerr_enabled', '0') === '1',
    radarrUrl: getSetting('radarr_url', ''),
    radarrApiKey: getSetting('radarr_api_key', ''),
    radarrEnabled: getSetting('radarr_enabled', '0') === '1',
    radarrQualityProfileId: getSetting('radarr_quality_profile_id', ''),
    radarrQualityProfileName: getSetting('radarr_quality_profile_name', ''),
    sonarrUrl: getSetting('sonarr_url', ''),
    sonarrApiKey: getSetting('sonarr_api_key', ''),
    sonarrEnabled: getSetting('sonarr_enabled', '0') === '1',
    sonarrQualityProfileId: getSetting('sonarr_quality_profile_id', ''),
    sonarrQualityProfileName: getSetting('sonarr_quality_profile_name', ''),
    defaultRequestService: getSetting('default_request_service', 'overseerr'),
    rivenUrl: getSetting('riven_url', '') || 'http://127.0.0.1:8082',
    rivenApiKey: getSetting('riven_api_key', ''),
    rivenEnabled: ['1', 'true'].includes(getSetting('riven_enabled', '0')),
    dumbEnabled: ['1', 'true'].includes(getSetting('dumb_enabled', '0')),
    dumbRequestMode: getSetting('dumb_request_mode', 'pull'),
    youtubeEnabled: getSetting('youtube_enabled', '0') === '1',
    youtubeApiKey: getSetting('youtube_api_key', ''),
    youtubeRootFolder: getSetting('youtube_root_folder', ''),
    tuberrUrl: getSetting('tuberr_url', ''),
    tuberrApiKey: getSetting('tuberr_api_key', ''),
    jellyfinUrl: getSetting('jellyfin_url', '') || process.env.JELLYFIN_URL || '',
    jellyfinExternalUrl: getSetting('jellyfin_external_url', '') || process.env.JELLYFIN_EXTERNAL_URL || '',
    jellyfinApiKey: !!(getSetting('jellyfin_api_key', '') || process.env.JELLYFIN_API_KEY),
    jellyfinEnabled: getSetting('jellyfin_enabled', '0') === '1',
  };
}

// Tab is visible if the toggle is on (TMDB key checked separately at recommendation time)
function isDiscoverEnabled() {
  return getSetting('discover_enabled', '1') === '1';
}

function hasTmdbKey() {
  return !!(getSetting('tmdb_api_key', '') || process.env.TMDB_API_KEY);
}

// ── TMDB cache ────────────────────────────────────────────────────────────────

const TMDB_CACHE_TTL = 7 * 24 * 60 * 60; // 7 days in seconds

function getTmdbCache(tmdbId, mediaType) {
  const row = db.prepare('SELECT data, fetched_at FROM tmdb_cache WHERE tmdb_id = ? AND media_type = ?')
    .get(Number(tmdbId), mediaType);
  if (!row) return null;
  if (Math.floor(Date.now() / 1000) - row.fetched_at > TMDB_CACHE_TTL) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

// Whether getTmdbCache would answer, without reading and parsing the title
function hasTmdbCache(tmdbId, mediaType) {
  return !!db.prepare('SELECT 1 FROM tmdb_cache WHERE tmdb_id = ? AND media_type = ? AND fetched_at >= ?')
    .get(Number(tmdbId), mediaType, Math.floor(Date.now() / 1000) - TMDB_CACHE_TTL);
}

// The genre index rows for a title are rewritten with its cache row. A
// savepoint (not BEGIN) so callers already inside a transaction are fine.
function setTmdbCache(tmdbId, mediaType, data) {
  const id = Number(tmdbId);
  const genres = data && typeof data === 'object' && Array.isArray(data.genres)
    ? [...new Set(data.genres.filter(g => typeof g === 'string' && g))]
    : [];
  const originalLanguage = data && typeof data === 'object' && typeof data.originalLanguage === 'string'
    ? data.originalLanguage
    : null;
  db.exec('SAVEPOINT tmdb_cache_set');
  try {
    db.prepare('INSERT OR REPLACE INTO tmdb_cache (tmdb_id, media_type, data, fetched_at) VALUES (?, ?, ?, ?)')
      .run(id, mediaType, JSON.stringify(data), Math.floor(Date.now() / 1000));
    db.prepare('DELETE FROM tmdb_cache_genres WHERE tmdb_id = ? AND media_type = ?').run(id, mediaType);
    const ins = db.prepare('INSERT OR IGNORE INTO tmdb_cache_genres (tmdb_id, media_type, genre, original_language) VALUES (?, ?, ?, ?)');
    for (const genre of genres) ins.run(id, mediaType, genre, originalLanguage);
    db.exec('RELEASE tmdb_cache_set');
  } catch (e) {
    db.exec('ROLLBACK TO tmdb_cache_set');
    db.exec('RELEASE tmdb_cache_set');
    throw e;
  }
}

function deleteTmdbCache(tmdbId, mediaType) {
  db.prepare('DELETE FROM tmdb_cache WHERE tmdb_id = ? AND media_type = ?')
    .run(Number(tmdbId), mediaType);
  db.prepare('DELETE FROM tmdb_cache_genres WHERE tmdb_id = ? AND media_type = ?')
    .run(Number(tmdbId), mediaType);
}

// ── Library TMDB IDs ──────────────────────────────────────────────────────────

// library_items.type is Plex's vocabulary ('movie' | 'show'); TMDB and the rest
// of the app speak 'movie' | 'tv'. One place to cross the boundary.
function libraryMediaType(row) {
  return row.type === 'show' ? 'tv' : 'movie';
}

// Set of "<tmdbId>:<movie|tv>" keys. TMDB namespaces ids per media type, so a
// type-blind id check reports e.g. Doctor Who (tv 121) as owned because The Lord
// of the Rings: The Two Towers (movie 121) is in the library.
// Pass a source ('plex' | 'jellyfin') to scope to one server; default is the
// union of all sources (availability badges treat "on either server" as owned).
// `access` (optional) narrows the set to the titles one user may see.
function getLibraryTmdbKeys(source = null, access = null) {
  const p = sqlPredicate(access);
  const rows = source
    ? db.prepare(`SELECT tmdb_id, type FROM library_items WHERE tmdb_id IS NOT NULL AND source = ? AND ${p.sql}`).all(source, ...p.params)
    : db.prepare(`SELECT tmdb_id, type FROM library_items WHERE tmdb_id IS NOT NULL AND ${p.sql}`).all(...p.params);
  return new Set(rows.map(r => `${r.tmdb_id}:${libraryMediaType(r)}`));
}

// Normalized "title|year|mediaType" strings for the title+year fallback, used
// when TMDB IDs aren't populated yet. Deliberately has no year-less wildcard
// entry: one would make any candidate with an unknown year match a same-titled
// library item of any year (Doctor Who 1963 vs 2005, Halloween, The Thing…).
function getLibraryTitleYearSet(source = null, access = null) {
  const p = sqlPredicate(access);
  const rows = source
    ? db.prepare(`SELECT title, year, type FROM library_items WHERE source = ? AND ${p.sql}`).all(source, ...p.params)
    : db.prepare(`SELECT title, year, type FROM library_items WHERE ${p.sql}`).all(...p.params);
  const set = new Set();
  for (const r of rows) {
    if (r.title) {
      // Normalize: lowercase, strip punctuation, collapse spaces
      const norm = r.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
      set.add(`${norm}|${r.year || ''}|${libraryMediaType(r)}`);
    }
  }
  return set;
}

// ── Discover requests log ─────────────────────────────────────────────────────

function addDiscoverRequest(userId, tmdbId, mediaType, title, service, seasonsCount) {
  db.prepare(`
    INSERT INTO discover_requests (user_id, tmdb_id, media_type, title, service, seasons_count, requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(String(userId), Number(tmdbId), mediaType, title, service,
         (typeof seasonsCount === 'number' && seasonsCount > 0) ? seasonsCount : 1,
         Math.floor(Date.now() / 1000));
}

// Sets include `tvdb:<id>:<type>` keys alongside `<tmdbId>:<type>` so TVDB-only
// requests (tmdb_id sentinel 0) can be recognized by tvdb-sourced search results
function requestKeysOf(rows) {
  const set = new Set();
  for (const r of rows) {
    if (r.tmdb_id) set.add(`${r.tmdb_id}:${r.media_type}`);
    if (r.tvdb_id) set.add(`tvdb:${r.tvdb_id}:${r.media_type}`);
  }
  return set;
}

// Only live, unfulfilled rows count as "requested" (isRequested / isMyRequest):
// a title whose requests were all denied, or fulfilled and since gone from the
// library, can be requested again. Mirrors what requestPolicy.followRequest
// accepts, so "Notify me" is only offered when there is something to follow.
const LIVE_REQUEST_SQL = "status IN ('pending', 'approved') AND notified_available_at IS NULL";

// The user's own live requests and follows.
function getRequestedTmdbIds(userId) {
  const rows = db.prepare(`SELECT tmdb_id, tvdb_id, media_type FROM discover_requests WHERE user_id = ? AND ${LIVE_REQUEST_SQL}`).all(String(userId));
  return requestKeysOf(rows);
}

// Titles someone is acquiring (followers acquire nothing).
function getAllRequestedTmdbIds() {
  const rows = db.prepare(`SELECT tmdb_id, tvdb_id, media_type FROM discover_requests WHERE is_follow = 0 AND ${LIVE_REQUEST_SQL}`).all();
  return requestKeysOf(rows);
}

// Live (non-denied) TV requests for one show, by TMDB id and/or TVDB id.
// seasons_json is NULL for whole-show requests. tmdb_id 0 is the TVDB-only
// sentinel, so a missing tmdbId must not match those rows.
function getRequestedSeasonRows(tmdbId, tvdbId = null) {
  return db.prepare(`
    SELECT id, status, seasons_json FROM discover_requests
    WHERE media_type = 'tv' AND status != 'denied'
      AND ((tmdb_id = ? AND tmdb_id != 0) OR (tvdb_id IS NOT NULL AND tvdb_id = ?))
  `).all(Number(tmdbId) || 0, Number(tvdbId) || 0);
}

function getRecentRequests(userId, limit = 20) {
  return db.prepare(
    'SELECT tmdb_id, media_type, title FROM discover_requests WHERE user_id = ? ORDER BY requested_at DESC LIMIT ?'
  ).all(String(userId), limit);
}

// ── Discover pool cache (persists across restarts) ────────────────────────────

function getDiscoverPool(userId) {
  const row = db.prepare('SELECT pools, built_at FROM discover_pool_cache WHERE user_id = ?').get(String(userId));
  if (!row) return null;
  try { return { pools: JSON.parse(row.pools), builtAt: row.built_at }; } catch { return null; }
}

function setDiscoverPool(userId, pools, builtAt) {
  db.prepare('INSERT OR REPLACE INTO discover_pool_cache (user_id, pools, built_at) VALUES (?, ?, ?)')
    .run(String(userId), JSON.stringify(pools), builtAt);
}

function getKnownUserIds() {
  return db.prepare('SELECT DISTINCT user_id FROM discover_pool_cache').all().map(r => r.user_id);
}

// ── Shared discover candidates cache ─────────────────────────────────────────

function getDiscoverCandidates(poolKey) {
  const row = db.prepare('SELECT candidate_ids, updated_at FROM discover_candidates_cache WHERE pool_key = ?').get(poolKey);
  if (!row) return null;
  try { return { items: JSON.parse(row.candidate_ids), updatedAt: row.updated_at }; } catch { return null; }
}

function setDiscoverCandidates(poolKey, items) {
  db.prepare('INSERT OR REPLACE INTO discover_candidates_cache (pool_key, candidate_ids, updated_at) VALUES (?, ?, ?)')
    .run(poolKey, JSON.stringify(items), Date.now());
}

// Returns all distinct pref combos across known users (for background pool refresh)
function getAllUserPrefsForDiscover() {
  const rows = db.prepare(`
    SELECT DISTINCT url.region, url.language, url.show_mature
    FROM known_users ku
    LEFT JOIN user_request_limits url ON url.user_id = ku.user_id
  `).all();
  // Always include the default (no prefs) combo so pool is available before first login
  const combos = rows.map(r => ({
    region: r.region || null,
    language: r.language || null,
    show_mature: !!r.show_mature,
  }));
  if (!combos.some(c => !c.region && !c.language && !c.show_mature)) {
    combos.push({ region: null, language: null, show_mature: false });
  }
  return combos;
}

function isIndividualSeasonsEnabled() {
  return getSetting('individual_seasons_enabled', '0') === '1';
}

function getLandingPage() {
  return getSetting('landing_page', 'home'); // 'home' or 'explore'
}

// Who may send a request straight to Radarr/Sonarr when it isn't the default
// app: '1' admin only, '0' everyone — the client and services/requestPolicy
// compare against '1'. Older builds documented 'admin' / 'all', but their
// client only restricted on '1' and the admin toggle showed a stored 'admin'
// as "everyone", so legacy values keep meaning everyone (migration
// direct_request_access_canonical_v1 rewrites them to '0').
function normalizeDirectRequestAccess(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' ? '1' : '0';
}
function getDirectRequestAccess() {
  return normalizeDirectRequestAccess(getSetting('direct_request_access', '0'));
}

// ── Request queue management ──────────────────────────────────────────────────

function getPendingRequests() {
  return db.prepare(`
    SELECT dr.*, COALESCE(ku.username, dr.user_id) AS username, ku.thumb AS user_thumb, ls.name AS origin_list
    FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    LEFT JOIN list_sources ls ON ls.id = dr.origin_list_id
    WHERE dr.status = 'pending'
    ORDER BY dr.requested_at ASC
  `).all();
}

// Push a WHERE fragment for the queue "request app" filter. Values:
//   youtube  → rows routed through the YouTube (Tuberr) downloader
//   default  → rows with no explicit service (resolved to an app at approval time)
//   overseerr|radarr|sonarr|riven → that concrete app, excluding YouTube downloads
function appendServiceClause(clauses, params, serviceFilter) {
  if (!serviceFilter || serviceFilter === 'all') return;
  if (serviceFilter === 'youtube') {
    clauses.push("dr.downloader = 'youtube'");
    return;
  }
  const notYoutube = "(dr.downloader IS NULL OR dr.downloader != 'youtube')";
  if (serviceFilter === 'default') {
    clauses.push(`(dr.service IS NULL OR dr.service = '' OR dr.service = 'none') AND ${notYoutube}`);
    return;
  }
  clauses.push(`dr.service = ? AND ${notYoutube}`);
  params.push(String(serviceFilter));
}

function getAllRequests(limit = 20, offset = 0, statusFilter = null, orderBy = 'requested_at', orderDir = 'DESC', search = null, userIdFilter = null, dateFrom = null, dateTo = null, serviceFilter = null) {
  const ALLOWED_COLS = { title: 'dr.title', username: 'COALESCE(ku.username, dr.user_id)', media_type: 'dr.media_type', requested_at: 'dr.requested_at', status: 'dr.status' };
  const col = ALLOWED_COLS[orderBy] || 'dr.requested_at';
  const dir = orderDir === 'ASC' ? 'ASC' : 'DESC';
  const clauses = [];
  const params = [];
  if (statusFilter && statusFilter !== 'all') {
    clauses.push('dr.status = ?');
    params.push(statusFilter);
  }
  if (search && String(search).trim()) {
    const like = `%${String(search).trim()}%`;
    clauses.push('(dr.title LIKE ? OR COALESCE(ku.username, dr.user_id) LIKE ?)');
    params.push(like, like);
  }
  if (userIdFilter) {
    clauses.push('dr.user_id = ?');
    params.push(String(userIdFilter));
  }
  if (Number.isFinite(dateFrom)) {
    clauses.push('dr.requested_at >= ?');
    params.push(Number(dateFrom));
  }
  if (Number.isFinite(dateTo)) {
    clauses.push('dr.requested_at <= ?');
    params.push(Number(dateTo));
  }
  appendServiceClause(clauses, params, serviceFilter);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT dr.*, COALESCE(ku.username, dr.user_id) AS username, ku.thumb AS user_thumb, ls.name AS origin_list
    FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    LEFT JOIN list_sources ls ON ls.id = dr.origin_list_id
    ${where}
    ORDER BY ${col} ${dir}
    LIMIT ? OFFSET ?
  `).all(...params, Number(limit), Number(offset));
  const countRow = db.prepare(`
    SELECT COUNT(*) as cnt FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    ${where}
  `).get(...params);
  return { rows, total: countRow?.cnt || 0 };
}

function getRequestUsers() {
  return db.prepare(`
    SELECT DISTINCT dr.user_id AS id, COALESCE(ku.username, dr.user_id) AS name
    FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    ORDER BY name COLLATE NOCASE ASC
  `).all();
}

function setRequestOriginList(id, listId) {
  db.prepare('UPDATE discover_requests SET origin_list_id = ? WHERE id = ?').run(Number(listId) || null, Number(id));
}

function updateRequestStatus(id, status, denialNote = null) {
  db.prepare('UPDATE discover_requests SET status = ?, denial_note = ? WHERE id = ?')
    .run(status, denialNote || null, Number(id));
}

function deleteRequest(id) {
  db.prepare('DELETE FROM discover_requests WHERE id = ?').run(Number(id));
}

function deleteRequestsByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const stmt = db.prepare('DELETE FROM discover_requests WHERE id = ?');
  return withTransaction(() => {
    let count = 0;
    for (const id of ids) count += stmt.run(Number(id)).changes;
    return count;
  });
}

function deleteRequestsByUser(userId) {
  const titles = db.prepare('SELECT DISTINCT tmdb_id, tvdb_id, media_type FROM discover_requests WHERE user_id = ? AND is_follow = 0').all(String(userId));
  db.prepare('DELETE FROM discover_requests WHERE user_id = ?').run(String(userId));
  for (const title of titles) pruneOrphanFollowers(title);
}

function getEffectiveAutoApprove(userId, mediaType) {
  // Check user-level override first
  const row = db.prepare('SELECT auto_approve_movies, auto_approve_tv FROM user_request_limits WHERE user_id = ?')
    .get(String(userId));
  const col = mediaType === 'movie' ? 'auto_approve_movies' : 'auto_approve_tv';
  if (row && row[col] !== null && row[col] !== undefined) {
    return row[col] === 1;
  }
  // Fall back to global setting (default true)
  const globalKey = mediaType === 'movie' ? 'auto_approve_movies' : 'auto_approve_tv';
  return getSetting(globalKey, '1') === '1';
}

function setUserAdmin(userId, isAdmin) {
  db.prepare('UPDATE known_users SET is_admin = ? WHERE user_id = ?')
    .run(isAdmin ? 1 : 0, String(userId));
}

function isAdminUser(userId) {
  const row = db.prepare('SELECT is_admin FROM known_users WHERE user_id = ?').get(String(userId));
  return row ? !!row.is_admin : false;
}

function getUserSettings(userId) {
  const limits = db.prepare('SELECT * FROM user_request_limits WHERE user_id = ?').get(String(userId));
  const user = db.prepare('SELECT is_admin FROM known_users WHERE user_id = ?').get(String(userId));
  return {
    movieLimit: limits?.movie_limit ?? 0,
    seasonLimit: limits?.season_limit ?? 0,
    movieWindowDays: limits?.movie_window_days ?? 7,
    tvWindowDays: limits?.season_window_days ?? 7,
    overrideGlobal: limits ? !!limits.override_enabled : false,
    auto_approve_movies: limits?.auto_approve_movies ?? null,
    auto_approve_tv: limits?.auto_approve_tv ?? null,
    is_admin: user ? !!user.is_admin : false,
    region: limits?.region || null,
    language: limits?.language || null,
    auto_request_movies: limits ? !!limits.auto_request_movies : false,
    auto_request_tv: limits ? !!limits.auto_request_tv : false,
    landing_page: limits?.landing_page || null,
  };
}

// Admin-managed user_request_limits columns, keyed by the getUserSettings field
// name, with the conversion to the stored value.
const toFlag = v => (v ? 1 : 0);
const toOptionalFlag = v => (v === null ? null : (v ? 1 : 0));
const USER_SETTINGS_COLUMNS = {
  overrideGlobal:      ['override_enabled', toFlag],
  movieLimit:          ['movie_limit', v => Number(v) || 0],
  movieWindowDays:     ['movie_window_days', v => Number(v) || 7],
  seasonLimit:         ['season_limit', v => Number(v) || 0],
  tvWindowDays:        ['season_window_days', v => Number(v) || 7],
  auto_approve_movies: ['auto_approve_movies', toOptionalFlag],
  auto_approve_tv:     ['auto_approve_tv', toOptionalFlag],
  region:              ['region', v => v || null],
  language:            ['language', v => v || null],
  auto_request_movies: ['auto_request_movies', toFlag],
  auto_request_tv:     ['auto_request_tv', toFlag],
  landing_page:        ['landing_page', v => v || null],
};

// Partial update: only keys present in `settings` are written. The same row
// holds the user's own preferences (review privacy, mature content, UI
// language, library source, taste-quiz state) which the admin modal never
// sends, so an admin edit must not reset them.
function saveUserSettings(userId, settings = {}) {
  const uid = String(userId);
  db.prepare('INSERT OR IGNORE INTO user_request_limits (user_id) VALUES (?)').run(uid);
  const sets = [];
  const params = [];
  for (const [key, [col, toDb]] of Object.entries(USER_SETTINGS_COLUMNS)) {
    if (settings[key] === undefined) continue;
    sets.push(`${col} = ?`);
    params.push(toDb(settings[key]));
  }
  if (sets.length) {
    db.prepare(`UPDATE user_request_limits SET ${sets.join(', ')} WHERE user_id = ?`).run(...params, uid);
  }

  // is_admin lives on known_users (no-op when the user has never signed in)
  if (settings.is_admin !== undefined) {
    db.prepare('UPDATE known_users SET is_admin = ? WHERE user_id = ?')
      .run(settings.is_admin ? 1 : 0, uid);
  }
}

function addDiscoverRequestWithStatus(userId, tmdbId, mediaType, title, service, seasonsCount, status = 'approved', seasonsArray = null, posterUrl = null, extra = {}) {
  // tmdb_id is NOT NULL; TVDB-only items (YouTube shows absent from TMDB) use sentinel 0 + tvdb_id
  const result = db.prepare(`
    INSERT INTO discover_requests (user_id, tmdb_id, media_type, title, service, seasons_count, requested_at, status, seasons_json, poster_url, tvdb_id, downloader, youtube_json, is_follow, season_gated, watchlist_on_available)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(String(userId), Number(tmdbId) || 0, mediaType, title, service,
         (typeof seasonsCount === 'number' && seasonsCount > 0) ? seasonsCount : 1,
         Math.floor(Date.now() / 1000),
         status,
         seasonsArray ? JSON.stringify(seasonsArray) : null,
         posterUrl || null,
         extra.tvdbId ? Number(extra.tvdbId) : null,
         extra.downloader || null,
         extra.youtube ? JSON.stringify(extra.youtube) : null,
         extra.isFollow ? 1 : 0,
         extra.seasonGated ? 1 : 0,
         extra.watchlistOnAvailable ? 1 : 0);
  return Number(result.lastInsertRowid);
}

// seasonGated: undefined keeps the stored flag (pending-request edits that
// don't know about it).
function updateRequest(id, { service, seasonsJson, seasonsCount, seasonGated }) {
  db.prepare('UPDATE discover_requests SET service=?, seasons_json=?, seasons_count=?, season_gated=COALESCE(?, season_gated) WHERE id=?')
    .run(service, seasonsJson || null, seasonsCount || 1,
         seasonGated === undefined ? null : (seasonGated ? 1 : 0), Number(id));
}

// Record (message) or clear (null) the last connector submission failure.
function setRequestSubmitError(id, message) {
  db.prepare('UPDATE discover_requests SET submit_error = ? WHERE id = ?')
    .run(message ? String(message).slice(0, 500) : null, Number(id));
}

// Live acquisition requests for one title (pending/approved, never followers),
// matched by TMDB id or, for TVDB-only rows, TVDB id. Pass userId to scope to
// one requester.
function getActiveRequestsForTitle({ tmdbId, tvdbId = null, mediaType, userId = null }) {
  const params = [String(mediaType), Number(tmdbId) || 0, Number(tvdbId) || 0];
  let sql = `
    SELECT * FROM discover_requests
    WHERE media_type = ? AND status IN ('pending', 'approved') AND is_follow = 0
      AND ((tmdb_id = ? AND tmdb_id != 0) OR (tvdb_id IS NOT NULL AND tvdb_id = ?))`;
  if (userId != null) { sql += ' AND user_id = ?'; params.push(String(userId)); }
  return db.prepare(`${sql} ORDER BY id ASC`).all(...params);
}

// "Notify me" rows ride on someone else's live request. Call after `request`
// stopped being one (denied, withdrawn, deleted): when no live request is left
// for the title, its unnotified followers follow nothing and are dropped, so
// they no longer read as requested or block a new request. Returns the count.
function pruneOrphanFollowers(request) {
  if (!request || request.is_follow) return 0;
  const title = { tmdbId: request.tmdb_id, tvdbId: request.tvdb_id, mediaType: request.media_type };
  // An already-fulfilled (notified) request doesn't keep followers of a later
  // request for the same title alive — e.g. a denied missing-seasons request
  if (getActiveRequestsForTitle(title).some(r => !r.notified_available_at)) return 0;
  return db.prepare(`
    DELETE FROM discover_requests
    WHERE is_follow = 1 AND notified_available_at IS NULL AND media_type = ?
      AND ((tmdb_id = ? AND tmdb_id != 0) OR (tvdb_id IS NOT NULL AND tvdb_id = ?))
  `).run(String(title.mediaType), Number(title.tmdbId) || 0, Number(title.tvdbId) || 0).changes;
}

function getRequestById(id) {
  return db.prepare(`
    SELECT dr.*, COALESCE(ku.username, dr.user_id) AS username
    FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    WHERE dr.id = ?
  `).get(Number(id));
}

function getUserPreferences(userId) {
  const row = db.prepare('SELECT region, language, ui_language, auto_request_movies, auto_request_tv, landing_page, show_mature, review_privacy, preferred_source FROM user_request_limits WHERE user_id = ?').get(String(userId));
  return {
    region: row?.region || null,
    language: row?.language || null,
    ui_language: row?.ui_language || null,
    auto_request_movies: row ? !!row.auto_request_movies : false,
    auto_request_tv: row ? !!row.auto_request_tv : false,
    landing_page: row?.landing_page || null,
    show_mature: row ? !!row.show_mature : false,
    review_privacy: row?.review_privacy || 'public',
    preferred_source: row?.preferred_source || null,
  };
}

// Persisted library-source preference ('plex' | 'jellyfin') seeding the session's
// active source at login; updated by the nav toggle.
function setPreferredSource(userId, source) {
  db.prepare('INSERT OR IGNORE INTO user_request_limits (user_id) VALUES (?)').run(String(userId));
  db.prepare('UPDATE user_request_limits SET preferred_source = ? WHERE user_id = ?')
    .run(source === 'jellyfin' ? 'jellyfin' : 'plex', String(userId));
}

const USER_PREFERENCE_COLUMNS = {
  region: 'text', language: 'text', ui_language: 'text', landing_page: 'text',
  auto_request_movies: 'bool', auto_request_tv: 'bool', show_mature: 'bool',
  review_privacy: 'privacy',
};

// Partial update: only keys present in `prefs` are written, so saving one
// setting (e.g. an email address) never resets another (e.g. the
// admin-managed auto-request flags).
function setUserPreferences(userId, prefs = {}) {
  // Ensure row exists first
  db.prepare('INSERT OR IGNORE INTO user_request_limits (user_id) VALUES (?)').run(String(userId));
  const sets = [];
  const params = [];
  for (const [col, kind] of Object.entries(USER_PREFERENCE_COLUMNS)) {
    if (prefs[col] === undefined) continue;
    const v = prefs[col];
    sets.push(`${col} = ?`);
    params.push(kind === 'bool' ? (v ? 1 : 0) : kind === 'privacy' ? (v === 'private' ? 'private' : 'public') : (v || null));
  }
  if (!sets.length) return;
  db.prepare(`UPDATE user_request_limits SET ${sets.join(', ')} WHERE user_id = ?`).run(...params, String(userId));
}

// ── User Profile ──────────────────────────────────────────────────────────────

function getUserProfile(userId) {
  const row = db.prepare('SELECT user_id, username, thumb, bio, favorite_genres, favorite_media, followers_count, following_count FROM known_users WHERE user_id = ?').get(String(userId));
  if (!row) return null;
  let favoriteGenres = [];
  let favoriteMedia = [];
  try { favoriteGenres = JSON.parse(row.favorite_genres || '[]'); } catch { favoriteGenres = []; }
  try { favoriteMedia = JSON.parse(row.favorite_media || '[]'); } catch { favoriteMedia = []; }
  const reviewCount = getUserReviewsCount(userId);
  return {
    userId: row.user_id,
    username: row.username,
    thumb: row.thumb || null,
    bio: row.bio || '',
    favoriteGenres,
    favoriteMedia,
    followersCount: row.followers_count || 0,
    followingCount: row.following_count || 0,
    reviewCount,
  };
}

function updateUserProfile(userId, { bio, favoriteGenres, favoriteMedia }) {
  const fields = [];
  const params = [];
  if (bio !== undefined) {
    fields.push('bio = ?');
    params.push(bio?.length > 500 ? bio.substring(0, 500) : (bio || ''));
  }
  if (favoriteGenres !== undefined) {
    fields.push('favorite_genres = ?');
    params.push(JSON.stringify(favoriteGenres.slice(0, 5)));
  }
  if (favoriteMedia !== undefined) {
    fields.push('favorite_media = ?');
    params.push(JSON.stringify(favoriteMedia.slice(0, 5)));
  }
  if (fields.length === 0) return;
  params.push(String(userId));
  db.prepare(`UPDATE known_users SET ${fields.join(', ')} WHERE user_id = ?`).run(...params);
}

// ── Taste quiz ────────────────────────────────────────────────────────────────

function getUserTaste(userId) {
  return db.prepare('SELECT kind, sentiment, entity_id, entity_name, media_type, metadata FROM user_taste WHERE user_id = ? ORDER BY id ASC')
    .all(String(userId));
}

// Full replace — the quiz always submits the complete taste set.
function replaceUserTaste(userId, entries) {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO user_taste (user_id, kind, sentiment, entity_id, entity_name, media_type, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  withTransaction(() => {
    db.prepare('DELETE FROM user_taste WHERE user_id = ?').run(String(userId));
    for (const e of entries) {
      insert.run(
        String(userId), e.kind, e.sentiment,
        e.entity_id != null ? String(e.entity_id) : null,
        String(e.entity_name),
        e.media_type || null,
        e.metadata ? JSON.stringify(e.metadata) : null,
      );
    }
  });
}

function getTasteQuizState(userId) {
  const row = db.prepare('SELECT taste_quiz_state FROM user_request_limits WHERE user_id = ?').get(String(userId));
  return row?.taste_quiz_state || null;
}

function setTasteQuizState(userId, state) {
  db.prepare('INSERT OR IGNORE INTO user_request_limits (user_id) VALUES (?)').run(String(userId));
  db.prepare('UPDATE user_request_limits SET taste_quiz_state = ? WHERE user_id = ?')
    .run(state, String(userId));
}

// ── Search-click history ──────────────────────────────────────────────────────

function addSearchClick(userId, { query, tmdbId, mediaType, title }) {
  const uid = String(userId);
  db.prepare('INSERT INTO user_search_history (user_id, query, tmdb_id, media_type, title) VALUES (?, ?, ?, ?, ?)')
    .run(uid, query || null, tmdbId != null ? Number(tmdbId) : null, mediaType || null, title || null);
  // Keep at most 50 rows per user
  db.prepare(`
    DELETE FROM user_search_history WHERE user_id = ? AND id NOT IN (
      SELECT id FROM user_search_history WHERE user_id = ? ORDER BY searched_at DESC, id DESC LIMIT 50
    )
  `).run(uid, uid);
}

// Distinct clicked titles within `days`, most recent first.
function getRecentSearchClicks(userId, days = 30, limit = 15) {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  return db.prepare(`
    SELECT tmdb_id, media_type, title, MAX(searched_at) AS searched_at
    FROM user_search_history
    WHERE user_id = ? AND searched_at >= ? AND tmdb_id IS NOT NULL
    GROUP BY tmdb_id, media_type
    ORDER BY searched_at DESC
    LIMIT ?
  `).all(String(userId), cutoff, Number(limit));
}

// ── Social signal: titles loved by people the user follows ────────────────────

function getFolloweeLoved(userId, { minRating = 4, maxAgeDays = 180 } = {}) {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeDays * 86400;
  return db.prepare(`
    SELECT r.tmdb_id, r.media_type, r.rating, ku.username
    FROM user_follows f
    JOIN reviews r ON r.user_id = f.followee_id
    LEFT JOIN known_users ku ON ku.user_id = r.user_id
    LEFT JOIN user_request_limits url ON url.user_id = r.user_id
    WHERE f.follower_id = ?
      AND r.rating >= ?
      AND r.created_at >= ?
      AND r.tmdb_id IS NOT NULL
      AND (url.review_privacy IS NULL OR url.review_privacy != 'private')
    ORDER BY r.created_at DESC
  `).all(String(userId), Number(minRating), cutoff);
}

function getUserPublicReviews(userId, limit = 20, offset = 0, access = undefined) {
  const strUserId = String(userId);
  const clauses = ['r.user_id = ?'];
  const params = [strUserId];
  clauses.push("(urp.review_privacy IS NULL OR urp.review_privacy != 'private')");
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const rows = db.prepare(`
    SELECT r.*, ku.username, ku.thumb
    FROM reviews r
    LEFT JOIN known_users ku ON ku.user_id = r.user_id
    LEFT JOIN user_request_limits urp ON urp.user_id = r.user_id
    ${where}
    ORDER BY r.created_at DESC
    LIMIT ? OFFSET ?
  `).all(...params, Number(limit), Number(offset));
  for (const r of rows) Object.assign(r, reviewLibraryArt(r.tmdb_id, r.media_type, access));
  return rows;
}

function getUserPublicReviewsCount(userId) {
  const strUserId = String(userId);
  const row = db.prepare(`
    SELECT COUNT(*) as cnt FROM reviews r
    LEFT JOIN user_request_limits urp ON urp.user_id = r.user_id
    WHERE r.user_id = ? AND (urp.review_privacy IS NULL OR urp.review_privacy != 'private')
  `).get(strUserId);
  return row?.cnt || 0;
}

function getUserRequests(userId, limit = 20, offset = 0, statusFilter = null, orderBy = 'requested_at', orderDir = 'DESC', search = null, dateFrom = null, dateTo = null, serviceFilter = null) {
  const ALLOWED_COLS = { title: 'dr.title', username: 'COALESCE(ku.username, dr.user_id)', media_type: 'dr.media_type', requested_at: 'dr.requested_at', status: 'dr.status' };
  const col = ALLOWED_COLS[orderBy] || 'dr.requested_at';
  const dir = orderDir === 'ASC' ? 'ASC' : 'DESC';
  const clauses = ['dr.user_id = ?'];
  const params = [String(userId)];
  if (statusFilter && statusFilter !== 'all') {
    clauses.push('dr.status = ?');
    params.push(statusFilter);
  }
  if (search && String(search).trim()) {
    const like = `%${String(search).trim()}%`;
    clauses.push('(dr.title LIKE ? OR COALESCE(ku.username, dr.user_id) LIKE ?)');
    params.push(like, like);
  }
  if (Number.isFinite(dateFrom)) {
    clauses.push('dr.requested_at >= ?');
    params.push(Number(dateFrom));
  }
  if (Number.isFinite(dateTo)) {
    clauses.push('dr.requested_at <= ?');
    params.push(Number(dateTo));
  }
  appendServiceClause(clauses, params, serviceFilter);
  const where = `WHERE ${clauses.join(' AND ')}`;
  const rows = db.prepare(`
    SELECT dr.*, COALESCE(ku.username, dr.user_id) AS username, ku.thumb AS user_thumb, ls.name AS origin_list
    FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    LEFT JOIN list_sources ls ON ls.id = dr.origin_list_id
    ${where}
    ORDER BY ${col} ${dir}
    LIMIT ? OFFSET ?
  `).all(...params, Number(limit), Number(offset));
  const countRow = db.prepare(`
    SELECT COUNT(*) as cnt FROM discover_requests dr
    LEFT JOIN known_users ku ON ku.user_id = dr.user_id
    ${where}
  `).get(...params);
  return { rows, total: countRow?.cnt || 0 };
}

// ── Notifications ─────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    data TEXT,
    bundle_key TEXT,
    bundle_count INTEGER DEFAULT 1,
    read INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read, created_at);

  CREATE TABLE IF NOT EXISTS user_notification_prefs (
    user_id TEXT PRIMARY KEY,
    notify_approved INTEGER DEFAULT 1,
    notify_denied INTEGER DEFAULT 1,
    notify_available INTEGER DEFAULT 1,
    discord_webhook TEXT DEFAULT NULL,
    discord_enabled INTEGER DEFAULT 0,
    pushover_user_key TEXT DEFAULT NULL,
    pushover_enabled INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS notification_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notification_id INTEGER,
    agent TEXT NOT NULL,
    user_id TEXT,
    payload TEXT,
    send_after INTEGER,
    sent INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    rating_key TEXT NOT NULL,
    title TEXT NOT NULL,
    media_type TEXT NOT NULL,
    poster_path TEXT,
    scope TEXT NOT NULL DEFAULT 'series',
    scope_season INTEGER,
    scope_episode INTEGER,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    admin_note TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_issues_user ON issues(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status, created_at);

  CREATE TABLE IF NOT EXISTS issue_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    is_admin INTEGER DEFAULT 0,
    comment TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_issue_comments_issue ON issue_comments(issue_id, created_at);
`);

// Issue search support: a "missing content" flag set at report time, plus the
// state of the auto-triggered Sonarr search (searching | needs_admin | failed | done).
for (const col of [
  'is_missing INTEGER DEFAULT 0',
  'search_status TEXT DEFAULT NULL',
]) {
  try { db.exec(`ALTER TABLE issues ADD COLUMN ${col}`); }
  catch (e) { if (!e.message.includes('duplicate column')) throw e; }
}

for (const col of [
  'notify_pending INTEGER DEFAULT 1',
  'notify_auto_approved INTEGER DEFAULT 1',
  'notify_process_failed INTEGER DEFAULT 1',
  'discord_user_id TEXT DEFAULT NULL',
  'notify_issue_new INTEGER DEFAULT 1',
  'notify_issue_update INTEGER DEFAULT 1',
  'notify_issue_comment INTEGER DEFAULT 1',
  // New notification agent columns
  'telegram_chat_id TEXT DEFAULT NULL',
  'telegram_message_thread_id TEXT DEFAULT NULL',
  'telegram_send_silently INTEGER DEFAULT 0',
  'telegram_enabled INTEGER DEFAULT 0',
  'pushbullet_access_token TEXT DEFAULT NULL',
  'pushbullet_enabled INTEGER DEFAULT 0',
  'pushover_application_token TEXT DEFAULT NULL',
  'pushover_sound TEXT DEFAULT NULL',
  'email_enabled INTEGER DEFAULT 0',
  // Stored only when a user sets up email notifications for themselves; the
  // media-server account's address is never harvested. See /privacy.
  'email_address TEXT DEFAULT NULL',
  'pgp_key TEXT DEFAULT NULL',
  // Browser push opt-in (subscriptions live in user_push_subscriptions)
  'webpush_enabled INTEGER DEFAULT 0',
  // Movie Night: entry added to one of your groups / comment on your entry
  'notify_movie_night_added INTEGER DEFAULT 1',
  'notify_movie_night_comment INTEGER DEFAULT 1',
]) {
  try { db.prepare(`ALTER TABLE user_notification_prefs ADD COLUMN ${col}`).run(); } catch {}
}

// Create WebPush subscriptions table
db.exec(`
  CREATE TABLE IF NOT EXISTS user_push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    auth TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    UNIQUE(user_id, endpoint)
  );
`);

// Notification queue delivery state. `status` is the source of truth
// (pending → sending → sent | skipped | failed); `sent` = 1 only for real
// deliveries. Retries are bounded by `attempts` and scheduled by
// `next_attempt_at`; `delivered` lists provider targets that already succeeded
// so a retry never re-sends them. `feed` marks the one row per event that
// carries the provider's admin-feed copy (see notificationAgents/delivery.js).
for (const col of [
  "status TEXT DEFAULT 'pending'",
  'attempts INTEGER DEFAULT 0',
  'next_attempt_at INTEGER DEFAULT NULL',
  'claimed_at INTEGER DEFAULT NULL',
  'last_error TEXT DEFAULT NULL',
  'delivered TEXT DEFAULT NULL',
  'feed INTEGER DEFAULT 1',
  'feed_key TEXT DEFAULT NULL',
  'updated_at INTEGER DEFAULT NULL',
]) {
  try { db.exec(`ALTER TABLE notification_queue ADD COLUMN ${col}`); }
  catch (e) { if (!e.message.includes('duplicate column')) throw e; }
}
// Rows processed before the status column existed; and claims left behind by a
// crash mid-send go back to the queue (at-least-once delivery).
db.exec(`
  UPDATE notification_queue SET status = 'sent' WHERE sent = 1 AND status = 'pending';
  UPDATE notification_queue SET status = 'pending', claimed_at = NULL WHERE status = 'sending';
  CREATE INDEX IF NOT EXISTS idx_notification_queue_status ON notification_queue(status, send_after);
  CREATE INDEX IF NOT EXISTS idx_notification_queue_feed ON notification_queue(agent, feed_key);
`);

// Saved provider type selections used to hold grouped checkboxes as one
// comma-joined element, which never matched an event. Rewrites them as flat
// event ids; returns the settings keys it changed. Runs once as a migration
// (read-time matching also expands them, for configs saved later by an old
// browser tab).
function normalizeStoredNotificationTypes() {
  const fields = ['notificationTypes', 'webhookNotificationTypes', 'botNotificationTypes'];
  const changedKeys = [];
  for (const row of db.prepare("SELECT key, value FROM settings WHERE key LIKE '%\\_agent' ESCAPE '\\'").all()) {
    let config;
    try { config = JSON.parse(row.value); } catch { continue; }
    if (!config || typeof config !== 'object') continue;
    let changed = false;
    for (const field of fields) {
      if (!Array.isArray(config[field])) continue;
      const flat = [...new Set(config[field].flatMap(t => (typeof t === 'string' ? t.split(',') : [])).map(t => t.trim()).filter(Boolean))];
      if (flat.length !== config[field].length || flat.some((t, i) => t !== config[field][i])) {
        config[field] = flat;
        changed = true;
      }
    }
    if (changed) {
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(config), row.key);
      changedKeys.push(row.key);
    }
  }
  return changedKeys;
}
if (!db.prepare("SELECT 1 FROM migrations WHERE name = 'notification_types_flat_v1'").get()) {
  normalizeStoredNotificationTypes();
  db.prepare('INSERT INTO migrations (name, ran_at) VALUES (?, ?)').run('notification_types_flat_v1', Date.now());
}

// Bell bundles are scoped to the resource they belong to, so (for example)
// picks in two different Movie Night groups never merge into one notification.
function notificationBundleScope(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.groupId != null) return `group${data.groupId}`;
  if (data.partyId != null) return `party${data.partyId}`;
  if (data.issueId != null) return `issue${data.issueId}`;
  return '';
}

const BUNDLE_SUFFIX = / and \d+ others?(?: titles?)?$/;
const MAX_BUNDLE_ITEMS = 20;

function createOrBundleNotification({ userId, type, title, body, data, bundleKey: bundleKeyOverride }) {
  const hour = Math.floor(Date.now() / 1000 / 3600);
  const scope = notificationBundleScope(data);
  const bundleKey = bundleKeyOverride || `${type}:${userId || 'admin'}:${scope ? `${scope}:` : ''}${hour}`;
  const existing = db.prepare('SELECT id, bundle_count, title, data FROM notifications WHERE bundle_key = ? AND read = 0').get(bundleKey);
  if (existing) {
    // An explicit key means "once per key" (e.g. the nightly movie-night
    // reminder) — a re-run dedupes instead of inflating the title.
    if (bundleKeyOverride) return existing.id;
    // The bundle describes its newest item: title, body, data (and so the
    // click target and poster) all follow it, with a neutral count of the
    // rest. Earlier items' data is kept in data.bundle for reference.
    const newCount = existing.bundle_count + 1;
    const others = newCount - 1;
    const newTitle = `${String(title).replace(BUNDLE_SUFFIX, '')} and ${others} other${others === 1 ? '' : 's'}`;
    let prev = {};
    try { prev = JSON.parse(existing.data || 'null') || {}; } catch { prev = {}; }
    const { bundle: prevBundle, ...prevItem } = prev;
    const bundle = [...(Array.isArray(prevBundle) ? prevBundle : []),
      { ...prevItem, title: prevItem.title || String(existing.title || '').replace(BUNDLE_SUFFIX, '') }]
      .slice(-MAX_BUNDLE_ITEMS);
    const newData = { ...(data && typeof data === 'object' ? data : {}), bundle };
    db.prepare('UPDATE notifications SET bundle_count = ?, title = ?, body = ?, data = ? WHERE id = ?')
      .run(newCount, newTitle, body || null, JSON.stringify(newData), existing.id);
    return existing.id;
  }
  const result = db.prepare(
    'INSERT INTO notifications (user_id, type, title, body, data, bundle_key) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(userId || null, type, title, body || null, data ? JSON.stringify(data) : null, bundleKey);
  return result.lastInsertRowid;
}

function getUnreadNotificationCount(userId) {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM notifications WHERE (user_id = ? OR user_id IS NULL) AND read = 0').get(String(userId));
  return row?.cnt || 0;
}

function getNotifications(userId, limit = 20) {
  return db.prepare('SELECT * FROM notifications WHERE (user_id = ? OR user_id IS NULL) AND read = 0 ORDER BY created_at DESC LIMIT ?')
    .all(String(userId), Number(limit));
}

// Marks the given notification ids read. An empty or missing list marks
// nothing — clearing everything is markAllNotificationsRead, never implied.
function markNotificationsRead(userId, ids) {
  const list = Array.isArray(ids) ? [...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 500) : [];
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  return Number(db.prepare(`UPDATE notifications SET read = 1 WHERE id IN (${placeholders}) AND read = 0 AND (user_id = ? OR user_id IS NULL)`)
    .run(...list, String(userId)).changes || 0);
}

function markAllNotificationsRead(userId) {
  return Number(db.prepare('UPDATE notifications SET read = 1 WHERE (user_id = ? OR user_id IS NULL) AND read = 0').run(String(userId)).changes || 0);
}

function deleteNotification(userId, id) {
  db.prepare('DELETE FROM notifications WHERE id = ? AND (user_id = ? OR user_id IS NULL)').run(Number(id), String(userId));
}

function getUserNotificationPrefs(userId) {
  const row = db.prepare('SELECT * FROM user_notification_prefs WHERE user_id = ?').get(String(userId));
  return {
    notify_approved: row ? !!row.notify_approved : true,
    notify_denied: row ? !!row.notify_denied : true,
    notify_available: row ? !!row.notify_available : true,
    discord_webhook: row?.discord_webhook || null,
    discord_enabled: row ? !!row.discord_enabled : false,
    discord_user_id: row?.discord_user_id || null,
    pushover_user_key: row?.pushover_user_key || null,
    pushover_enabled: row ? !!row.pushover_enabled : false,
    pushover_application_token: row?.pushover_application_token || null,
    pushover_sound: row?.pushover_sound || null,
    telegram_chat_id: row?.telegram_chat_id || null,
    telegram_message_thread_id: row?.telegram_message_thread_id || null,
    telegram_send_silently: row ? !!row.telegram_send_silently : false,
    telegram_enabled: row ? !!row.telegram_enabled : false,
    pushbullet_access_token: row?.pushbullet_access_token || null,
    pushbullet_enabled: row ? !!row.pushbullet_enabled : false,
    email_enabled: row ? !!row.email_enabled : false,
    email_address: row?.email_address || null,
    pgp_key: row?.pgp_key || null,
    webpush_enabled: row ? !!row.webpush_enabled : false,
    notify_pending: row ? (row.notify_pending !== null ? !!row.notify_pending : true) : true,
    notify_auto_approved: row ? (row.notify_auto_approved !== null ? !!row.notify_auto_approved : true) : true,
    notify_process_failed: row ? (row.notify_process_failed !== null ? !!row.notify_process_failed : true) : true,
    notify_issue_new:     row ? (row.notify_issue_new     !== null ? !!row.notify_issue_new     : true) : true,
    notify_issue_update:  row ? (row.notify_issue_update  !== null ? !!row.notify_issue_update  : true) : true,
    notify_issue_comment: row ? (row.notify_issue_comment !== null ? !!row.notify_issue_comment : true) : true,
    notify_monitor:       row ? (row.notify_monitor       !== null ? !!row.notify_monitor       : true) : true,
    notify_movie_night_added:   row ? (row.notify_movie_night_added   !== null ? !!row.notify_movie_night_added   : true) : true,
    notify_movie_night_comment: row ? (row.notify_movie_night_comment !== null ? !!row.notify_movie_night_comment : true) : true,
  };
}

// Column → how its value is stored. Toggles whose default is "on" ('optOut')
// are only off when explicitly false; channel flags ('flag') only on when truthy.
const NOTIFICATION_PREF_COLUMNS = {
  notify_approved: 'optOut', notify_denied: 'optOut', notify_available: 'optOut',
  notify_pending: 'optOut', notify_auto_approved: 'optOut', notify_process_failed: 'optOut',
  notify_issue_new: 'optOut', notify_issue_update: 'optOut', notify_issue_comment: 'optOut',
  notify_monitor: 'optOut', notify_movie_night_added: 'optOut', notify_movie_night_comment: 'optOut',
  discord_webhook: 'text', discord_enabled: 'flag', discord_user_id: 'text',
  pushover_user_key: 'text', pushover_enabled: 'flag', pushover_application_token: 'text', pushover_sound: 'text',
  telegram_chat_id: 'text', telegram_message_thread_id: 'text', telegram_send_silently: 'flag', telegram_enabled: 'flag',
  pushbullet_access_token: 'text', pushbullet_enabled: 'flag',
  email_enabled: 'flag', email_address: 'text', pgp_key: 'text',
  webpush_enabled: 'flag',
};

// Partial update: only the keys present in `prefs` change; everything else
// keeps its stored value.
function setUserNotificationPrefs(userId, prefs = {}) {
  db.prepare('INSERT OR IGNORE INTO user_notification_prefs (user_id) VALUES (?)').run(String(userId));
  for (const [col, kind] of Object.entries(NOTIFICATION_PREF_COLUMNS)) {
    if (prefs[col] === undefined) continue;
    const v = prefs[col];
    const value = kind === 'optOut' ? (v !== false ? 1 : 0)
      : kind === 'flag' ? (v ? 1 : 0)
      : (v === null || v === '' ? null : String(v));
    try {
      db.prepare(`UPDATE user_notification_prefs SET ${col} = ? WHERE user_id = ?`).run(value, String(userId));
    } catch {
      // Column may not exist yet — skip
    }
  }
}

// The user's own settings save: content preferences and notification prefs in
// one transaction, each a partial update (absent keys keep their values).
function updateOwnUserSettings(userId, { preferences = {}, notificationPrefs = {} } = {}) {
  withTransaction(() => {
    setUserPreferences(userId, preferences);
    setUserNotificationPrefs(userId, notificationPrefs);
  });
}

function getAdminUserIds() {
  const rows = db.prepare("SELECT user_id FROM known_users WHERE is_admin = 1").all();
  return rows.map(r => r.user_id);
}

function getPrivilegedUserIds() {
  const admins = db.prepare('SELECT user_id FROM known_users WHERE is_admin = 1').all().map(r => r.user_id);
  const owner = getSetting('owner_plex_user_id', null);
  return [...new Set([...admins, ...(owner ? [owner] : [])])];
}

function getNotificationById(id) {
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(Number(id));
}

function getRecentReadNotifications(userId, limit = 5) {
  return db.prepare('SELECT * FROM notifications WHERE (user_id = ? OR user_id IS NULL) AND read = 1 ORDER BY created_at DESC LIMIT ?')
    .all(String(userId), Number(limit));
}

const QUEUE_MAX_ATTEMPTS = 5;
const QUEUE_BACKOFF_SECONDS = [30, 120, 600, 1800]; // after attempts 1, 2, 3, 4
const QUEUE_LEASE_SECONDS = 10 * 60;
const FEED_DEDUPE_SECONDS = 15 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);

// Identity of an event for the admin-feed dedupe: one event fanned out to many
// recipients (every admin, every group member) is one message in a shared feed.
function notificationFeedKey(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return require('crypto').createHash('sha1')
    .update(JSON.stringify([payload.type || '', payload.title || '', payload.body || '']))
    .digest('hex');
}

// Queues one external delivery. The recipient is the row's user_id (the worker
// hands it to the provider), not anything inside the payload. The first row
// for an agent+event within the dedupe window carries the admin-feed copy.
function enqueueNotification({ notificationId, agent, userId, payload, sendAfter }) {
  const now = nowSeconds();
  const feedKey = notificationFeedKey(payload);
  const feedTaken = feedKey && db.prepare(
    'SELECT 1 FROM notification_queue WHERE agent = ? AND feed_key = ? AND feed = 1 AND created_at >= ? LIMIT 1'
  ).get(agent, feedKey, now - FEED_DEDUPE_SECONDS);
  const result = db.prepare(
    "INSERT INTO notification_queue (notification_id, agent, user_id, payload, send_after, status, feed, feed_key) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)"
  ).run(notificationId || null, agent, userId || null, JSON.stringify(payload), sendAfter || now + 120, feedTaken ? 0 : 1, feedKey);
  return Number(result.lastInsertRowid);
}

function getPendingQueuedNotifications() {
  const now = nowSeconds();
  return db.prepare("SELECT * FROM notification_queue WHERE status = 'pending' AND send_after <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id ASC LIMIT 50")
    .all(now, now);
}

// Claims due rows for one worker pass (status → 'sending'). Every pending row
// of a due bundle (same notification, agent and recipient) is claimed with it
// so the bundle goes out once. A bundle keeps its retry schedule: its rows wait
// while any of them is still backing off. Claims older than the lease are
// released first.
function claimDueQueuedNotifications(limit = 50) {
  const now = nowSeconds();
  return withTransaction(() => {
    db.prepare("UPDATE notification_queue SET status = 'pending', claimed_at = NULL WHERE status = 'sending' AND claimed_at < ?")
      .run(now - QUEUE_LEASE_SECONDS);
    const due = db.prepare(`SELECT * FROM notification_queue q
      WHERE status = 'pending' AND send_after <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND (q.notification_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM notification_queue s WHERE s.status = 'pending' AND s.notification_id = q.notification_id
            AND s.agent = q.agent AND s.user_id IS q.user_id AND s.next_attempt_at > ?))
      ORDER BY id ASC LIMIT ?`)
      .all(now, now, now, Number(limit));
    const rows = [...due];
    const ids = new Set(due.map(r => r.id));
    const groups = new Set();
    const siblings = db.prepare("SELECT * FROM notification_queue WHERE status = 'pending' AND notification_id = ? AND agent = ? AND user_id IS ? ORDER BY id ASC");
    for (const r of due) {
      const key = `${r.notification_id}:${r.agent}:${r.user_id}`;
      if (!r.notification_id || groups.has(key)) continue;
      groups.add(key);
      for (const s of siblings.all(r.notification_id, r.agent, r.user_id)) {
        if (!ids.has(s.id)) { ids.add(s.id); rows.push(s); }
      }
    }
    const claim = db.prepare("UPDATE notification_queue SET status = 'sending', claimed_at = ? WHERE id = ? AND status = 'pending'");
    return rows
      .filter(r => Number(claim.run(now, r.id).changes) === 1)
      .map(r => ({ ...r, status: 'sending' }))
      .sort((a, b) => a.id - b.id);
  });
}

// Persists the outcome of one claimed row.
// outcome: { status: 'sent'|'skipped'|'retry'|'failed', delivered?: [targetId], error?, retryAfter? }
// A retry is rescheduled with backoff until QUEUE_MAX_ATTEMPTS, then 'failed'.
function recordQueueDelivery(id, outcome) {
  const now = nowSeconds();
  const row = db.prepare('SELECT attempts FROM notification_queue WHERE id = ?').get(Number(id));
  if (!row) return null;
  const attempts = (row.attempts || 0) + (outcome.status === 'skipped' ? 0 : 1);
  let status = outcome.status;
  let nextAttemptAt = null;
  if (status === 'retry') {
    if (attempts >= QUEUE_MAX_ATTEMPTS) {
      status = 'failed';
    } else {
      const backoff = QUEUE_BACKOFF_SECONDS[Math.min(attempts - 1, QUEUE_BACKOFF_SECONDS.length - 1)];
      nextAttemptAt = now + Math.max(backoff, Math.ceil(Number(outcome.retryAfter) || 0));
      status = 'pending';
    }
  }
  const delivered = outcome.delivered?.length ? JSON.stringify([...new Set(outcome.delivered)]) : null;
  db.prepare('UPDATE notification_queue SET status = ?, sent = ?, attempts = ?, next_attempt_at = ?, claimed_at = NULL, last_error = ?, delivered = ?, updated_at = ? WHERE id = ?')
    .run(status, status === 'sent' ? 1 : 0, attempts, nextAttemptAt, outcome.error ? String(outcome.error).slice(0, 1000) : null, delivered, now, Number(id));
  return { status, attempts, nextAttemptAt };
}

function getFailedQueuedNotifications(limit = 50) {
  return db.prepare("SELECT id, notification_id, agent, user_id, payload, attempts, last_error, created_at, updated_at FROM notification_queue WHERE status = 'failed' ORDER BY id DESC LIMIT ?")
    .all(Math.min(Math.max(Number(limit) || 50, 1), 500));
}

function markQueueItemSent(id) {
  db.prepare("UPDATE notification_queue SET sent = 1, status = 'sent', claimed_at = NULL, updated_at = ? WHERE id = ?").run(nowSeconds(), Number(id));
}

function deleteQueueItem(id) {
  db.prepare('DELETE FROM notification_queue WHERE id = ?').run(Number(id));
}

// ── Issue reporting ────────────────────────────────────────────────────────────

function createIssue({ userId, ratingKey, title, mediaType, posterPath, scope, scopeSeason, scopeEpisode, description, isMissing = false, searchStatus = null }) {
  const result = db.prepare(`
    INSERT INTO issues (user_id, rating_key, title, media_type, poster_path, scope, scope_season, scope_episode, description, is_missing, search_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(userId), String(ratingKey), title, mediaType, posterPath || null,
    scope || 'series',
    scopeSeason != null ? Number(scopeSeason) : null,
    scopeEpisode != null ? Number(scopeEpisode) : null,
    description || null,
    isMissing ? 1 : 0,
    searchStatus || null
  );
  return result.lastInsertRowid;
}

function setIssueSearchStatus(id, status) {
  db.prepare('UPDATE issues SET search_status = ?, updated_at = unixepoch() WHERE id = ?')
    .run(status || null, Number(id));
}

function getIssueById(id) {
  return db.prepare(`
    SELECT i.*, COALESCE(ku.username, i.user_id) AS username
    FROM issues i LEFT JOIN known_users ku ON ku.user_id = i.user_id
    WHERE i.id = ?
  `).get(Number(id));
}

function getAllIssues(limit, offset, statusFilter, search = null, userIdFilter = null, dateFrom = null, dateTo = null) {
  const clauses = [];
  const params = [];
  if (statusFilter && statusFilter !== 'all') {
    clauses.push('i.status = ?');
    params.push(statusFilter);
  }
  if (search && String(search).trim()) {
    const like = `%${String(search).trim()}%`;
    clauses.push('(i.title LIKE ? OR i.description LIKE ? OR COALESCE(ku.username, i.user_id) LIKE ?)');
    params.push(like, like, like);
  }
  if (userIdFilter) {
    clauses.push('i.user_id = ?');
    params.push(String(userIdFilter));
  }
  if (Number.isFinite(dateFrom)) {
    clauses.push('i.created_at >= ?');
    params.push(Number(dateFrom));
  }
  if (Number.isFinite(dateTo)) {
    clauses.push('i.created_at <= ?');
    params.push(Number(dateTo));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT i.*, COALESCE(ku.username, i.user_id) AS username
    FROM issues i LEFT JOIN known_users ku ON ku.user_id = i.user_id
    ${where} ORDER BY i.created_at DESC LIMIT ? OFFSET ?
  `).all(...params, Number(limit), Number(offset));
  const { cnt } = db.prepare(`
    SELECT COUNT(*) as cnt FROM issues i
    LEFT JOIN known_users ku ON ku.user_id = i.user_id
    ${where}
  `).get(...params);
  return { rows, total: cnt || 0 };
}

function getUserIssues(userId, limit, offset, statusFilter, search = null, dateFrom = null, dateTo = null) {
  const clauses = ['i.user_id = ?'];
  const params = [String(userId)];
  if (statusFilter && statusFilter !== 'all') {
    clauses.push('i.status = ?');
    params.push(statusFilter);
  }
  if (search && String(search).trim()) {
    const like = `%${String(search).trim()}%`;
    clauses.push('(i.title LIKE ? OR i.description LIKE ? OR COALESCE(ku.username, i.user_id) LIKE ?)');
    params.push(like, like, like);
  }
  if (Number.isFinite(dateFrom)) {
    clauses.push('i.created_at >= ?');
    params.push(Number(dateFrom));
  }
  if (Number.isFinite(dateTo)) {
    clauses.push('i.created_at <= ?');
    params.push(Number(dateTo));
  }
  const where = `WHERE ${clauses.join(' AND ')}`;
  const rows = db.prepare(`
    SELECT i.*, COALESCE(ku.username, i.user_id) AS username
    FROM issues i LEFT JOIN known_users ku ON ku.user_id = i.user_id
    ${where} ORDER BY i.created_at DESC LIMIT ? OFFSET ?
  `).all(...params, Number(limit), Number(offset));
  const { cnt } = db.prepare(`
    SELECT COUNT(*) as cnt FROM issues i
    LEFT JOIN known_users ku ON ku.user_id = i.user_id
    ${where}
  `).get(...params);
  return { rows, total: cnt || 0 };
}

function getIssueUsers() {
  return db.prepare(`
    SELECT DISTINCT i.user_id AS id, COALESCE(ku.username, i.user_id) AS name
    FROM issues i
    LEFT JOIN known_users ku ON ku.user_id = i.user_id
    ORDER BY name COLLATE NOCASE ASC
  `).all();
}

function updateIssueStatus(id, status, adminNote) {
  db.prepare('UPDATE issues SET status = ?, admin_note = ?, updated_at = unixepoch() WHERE id = ?')
    .run(status, adminNote !== undefined ? adminNote : null, Number(id));
}

function deleteIssue(id) {
  db.prepare('DELETE FROM issues WHERE id = ?').run(Number(id));
}

function deleteIssuesByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const stmt = db.prepare('DELETE FROM issues WHERE id = ?');
  return withTransaction(() => {
    let count = 0;
    for (const id of ids) count += stmt.run(Number(id)).changes;
    return count;
  });
}

// ── Issue comments ─────────────────────────────────────────────────────────────

function addIssueComment(issueId, userId, comment, isAdmin) {
  const result = db.prepare(
    'INSERT INTO issue_comments (issue_id, user_id, is_admin, comment) VALUES (?, ?, ?, ?)'
  ).run(Number(issueId), String(userId), isAdmin ? 1 : 0, comment);
  db.prepare('UPDATE issues SET updated_at = unixepoch() WHERE id = ?').run(Number(issueId));
  return result.lastInsertRowid;
}

function getIssueComments(issueId) {
  return db.prepare(`
    SELECT ic.*, COALESCE(ku.username, ic.user_id) AS display_name
    FROM issue_comments ic
    LEFT JOIN known_users ku ON ku.user_id = ic.user_id
    WHERE ic.issue_id = ?
    ORDER BY ic.created_at ASC
  `).all(Number(issueId));
}

function deleteIssueComment(commentId, requesterId, isAdmin) {
  if (isAdmin) {
    db.prepare('DELETE FROM issue_comments WHERE id = ?').run(Number(commentId));
  } else {
    db.prepare('DELETE FROM issue_comments WHERE id = ? AND user_id = ?').run(Number(commentId), String(requesterId));
  }
}

// ── Request fulfillment notifications ─────────────────────────────────────────

// Set of "<tvdbId>:tv" keys for shows the library knows by TVDB id. TVDB-only
// requests (YouTube series absent from TMDB, tmdb_id sentinel 0) can only be
// recognized as available through this set. `access` (optional) narrows it to
// the shows one user may see.
function getLibraryTvdbKeys(access = null) {
  const p = sqlPredicate(access);
  const rows = db.prepare(`SELECT tvdb_id FROM library_items WHERE tvdb_id IS NOT NULL AND tvdb_id != '' AND type = 'show' AND ${p.sql}`)
    .all(...p.params);
  return new Set(rows.map(r => `${r.tvdb_id}:tv`));
}

// True when a request row's media is in the library, by TMDB id or (for
// TVDB-only requests) by TVDB id.
function requestIsInLibrary(row, tmdbKeys, tvdbKeys) {
  if (row.tmdb_id && tmdbKeys.has(`${row.tmdb_id}:${row.media_type}`)) return true;
  return !!(row.tvdb_id && row.media_type === 'tv' && tvdbKeys.has(`${row.tvdb_id}:tv`));
}

// True when a request counts as fulfilled for display/edit purposes. A
// season-gated request (specific seasons, e.g. "request missing seasons" on a
// show already in the library) is only available once the season-aware
// fulfillment check stamped it; everything else is available once its title is.
function requestIsAvailable(row, tmdbKeys, tvdbKeys) {
  if (!requestIsInLibrary(row, tmdbKeys, tvdbKeys)) return false;
  return !row.season_gated || !!row.notified_available_at;
}

// Library rows (any source) holding the show a TV request points at.
function getLibraryShowsForRequest(row) {
  return db.prepare(`
    SELECT * FROM library_items
    WHERE type = 'show' AND ((? != 0 AND tmdb_id = ?) OR (? != 0 AND tvdb_id = ?))
  `).all(Number(row.tmdb_id) || 0, String(row.tmdb_id || ''), Number(row.tvdb_id) || 0, String(row.tvdb_id || ''))
    .map(rowToItem);
}

// Every library copy (either media server) of the title a request points at.
function getLibraryItemsForRequest(row) {
  if (row.media_type === 'tv') return getLibraryShowsForRequest(row);
  if (!Number(row.tmdb_id)) return [];
  return db.prepare("SELECT * FROM library_items WHERE type = 'movie' AND tmdb_id = ?")
    .all(String(row.tmdb_id)).map(rowToItem);
}

// Available requests (since a unix time) not yet on the requester's watchlist.
function getRequestsAwaitingWatchlist(since) {
  return db.prepare(`
    SELECT * FROM discover_requests
    WHERE watchlist_on_available = 1 AND status != 'denied' AND notified_available_at >= ?
    ORDER BY id ASC
  `).all(Number(since));
}

function clearRequestWatchlistFlag(id) {
  db.prepare('UPDATE discover_requests SET watchlist_on_available = 0 WHERE id = ?').run(Number(id));
}

function getUnnotifiedFulfilledRequests() {
  const ids = getLibraryTmdbKeys();
  const tvdbIds = getLibraryTvdbKeys();
  const rows = db.prepare(`
    SELECT * FROM discover_requests
    WHERE status != 'denied'
    AND notified_available_at IS NULL
  `).all();
  return rows.filter(r => requestIsInLibrary(r, ids, tvdbIds));
}

function markRequestsNotifiedAvailable(ids) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare('UPDATE discover_requests SET notified_available_at = ? WHERE id = ?');
  for (const id of ids) stmt.run(now, id);
}

// ── Reviews (user-written, Letterboxd-style) ──────────────────────────────────

function createReview({ userId, mediaType, tmdbId, ratingKey, title, year, rating, reviewText, spoiler, rewatch, watchedDate }) {
  const common = [
    title || '', year != null ? Number(year) : null,
    Number(rating), reviewText || '',
    spoiler ? 1 : 0, rewatch ? 1 : 0,
    Number(watchedDate),
  ];
  // TMDB-keyed review (item has a TMDB match) vs rating_key-keyed review (library
  // item with no TMDB id). Each upserts against its own partial unique index.
  if (tmdbId != null) {
    return db.prepare(`
      INSERT INTO reviews (user_id, media_type, tmdb_id, title, year, rating, review_text, spoiler, rewatch, watched_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, media_type, tmdb_id) WHERE tmdb_id IS NOT NULL DO UPDATE SET
        title=excluded.title, year=excluded.year, rating=excluded.rating,
        review_text=excluded.review_text, spoiler=excluded.spoiler, rewatch=excluded.rewatch,
        watched_date=excluded.watched_date, updated_at=unixepoch()
    `).run(String(userId), String(mediaType), Number(tmdbId), ...common);
  }
  return db.prepare(`
    INSERT INTO reviews (user_id, media_type, rating_key, title, year, rating, review_text, spoiler, rewatch, watched_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, rating_key) WHERE rating_key IS NOT NULL DO UPDATE SET
      title=excluded.title, year=excluded.year, rating=excluded.rating,
      review_text=excluded.review_text, spoiler=excluded.spoiler, rewatch=excluded.rewatch,
      watched_date=excluded.watched_date, updated_at=unixepoch()
  `).run(String(userId), String(mediaType), String(ratingKey), ...common);
}

function getReview(userId, mediaType, tmdbId) {
  return db.prepare('SELECT * FROM reviews WHERE user_id = ? AND media_type = ? AND tmdb_id = ?')
    .get(String(userId), String(mediaType), Number(tmdbId));
}

function getReviewByRatingKey(userId, ratingKey) {
  return db.prepare('SELECT * FROM reviews WHERE user_id = ? AND rating_key = ?')
    .get(String(userId), String(ratingKey));
}

function getUserReviews(userId, limit = 50, offset = 0) {
  return db.prepare(
    'SELECT * FROM reviews WHERE user_id = ? ORDER BY watched_date DESC LIMIT ? OFFSET ?'
  ).all(String(userId), Number(limit), Number(offset));
}

function getUserReviewsCount(userId) {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM reviews WHERE user_id = ?').get(String(userId));
  return row?.cnt || 0;
}

function updateReview(id, userId, { title, year, rating, reviewText, spoiler, rewatch }) {
  const fields = [];
  const params = [];
  if (title !== undefined) { fields.push('title = ?'); params.push(title); }
  if (year !== undefined) { fields.push('year = ?'); params.push(year); }
  if (rating !== undefined) { fields.push('rating = ?'); params.push(Number(rating)); }
  if (reviewText !== undefined) { fields.push('review_text = ?'); params.push(reviewText); }
  if (spoiler !== undefined) { fields.push('spoiler = ?'); params.push(spoiler ? 1 : 0); }
  if (rewatch !== undefined) { fields.push('rewatch = ?'); params.push(rewatch ? 1 : 0); }
  if (fields.length === 0) return;
  fields.push('updated_at = unixepoch()');
  params.push(Number(id), String(userId));
  db.prepare(`UPDATE reviews SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);
}

function deleteReview(id, userId) {
  db.prepare('DELETE FROM reviews WHERE id = ? AND user_id = ?').run(Number(id), String(userId));
}

function getReviewById(id) {
  return db.prepare('SELECT * FROM reviews WHERE id = ?').get(Number(id));
}

// Record the star rating last pushed to TMDB (or null to clear when the remote
// rating is removed). Used to drive the review modal's "pushed/update" state.
function setReviewTmdbSyncedRating(reviewId, userId, rating) {
  db.prepare('UPDATE reviews SET tmdb_synced_rating = ? WHERE id = ? AND user_id = ?')
    .run(rating == null ? null : Number(rating), Number(reviewId), String(userId));
}

function getReviewsForRecommendation(userId) {
  return db.prepare('SELECT * FROM reviews WHERE user_id = ?').all(String(userId));
}

// ── Review Reactions ──────────────────────────────────────────────────────────

function getReviewReactionCount(reviewId) {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM review_reactions WHERE review_id = ?').get(Number(reviewId));
  return row?.cnt || 0;
}

function hasUserReacted(reviewId, userId) {
  const row = db.prepare('SELECT 1 FROM review_reactions WHERE review_id = ? AND user_id = ?').get(Number(reviewId), String(userId));
  return !!row;
}

// Batch lookup of which of the given reviews a user has reacted to. Lets the feed
// overlay each row's hasReacted flag in one query instead of one per row.
function getUserReactedReviewIds(userId, reviewIds) {
  if (!reviewIds || reviewIds.length === 0) return [];
  const placeholders = reviewIds.map(() => '?').join(',');
  return db.prepare(`SELECT review_id FROM review_reactions WHERE user_id = ? AND review_id IN (${placeholders})`)
    .all(String(userId), ...reviewIds.map(Number))
    .map(r => r.review_id);
}

// Recompute the denormalized counts on a review from the source tables. Called after
// every reaction/comment mutation so the cached columns the feed reads stay correct
// (also captures FK cascade deletes of replies).
function recountReviewReactions(reviewId) {
  db.prepare('UPDATE reviews SET reaction_count = (SELECT COUNT(*) FROM review_reactions WHERE review_id = ?) WHERE id = ?')
    .run(Number(reviewId), Number(reviewId));
}

function recountReviewComments(reviewId) {
  db.prepare('UPDATE reviews SET comment_count = (SELECT COUNT(*) FROM review_comments WHERE review_id = ?) WHERE id = ?')
    .run(Number(reviewId), Number(reviewId));
}

function addReaction(reviewId, userId) {
  db.prepare('INSERT OR IGNORE INTO review_reactions (review_id, user_id) VALUES (?, ?)').run(Number(reviewId), String(userId));
  recountReviewReactions(reviewId);
}

function removeReaction(reviewId, userId) {
  db.prepare('DELETE FROM review_reactions WHERE review_id = ? AND user_id = ?').run(Number(reviewId), String(userId));
  recountReviewReactions(reviewId);
}

function toggleReaction(reviewId, userId) {
  const exists = hasUserReacted(reviewId, userId);
  if (exists) {
    removeReaction(reviewId, userId);
    return false;
  } else {
    addReaction(reviewId, userId);
    return true;
  }
}

// ── Review Comments ───────────────────────────────────────────────────────────

function getReviewComments(reviewId) {
  return db.prepare('SELECT * FROM review_comments WHERE review_id = ? ORDER BY created_at ASC').all(Number(reviewId));
}

function getReviewCommentCount(reviewId) {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM review_comments WHERE review_id = ?').get(Number(reviewId));
  return row?.cnt || 0;
}

function createReviewComment(reviewId, userId, body, parentId) {
  const result = db.prepare(
    'INSERT INTO review_comments (review_id, user_id, body, parent_id) VALUES (?, ?, ?, ?)'
  ).run(Number(reviewId), String(userId), String(body).substring(0, 1000), parentId ? Number(parentId) : null);
  recountReviewComments(reviewId);
  return result;
}

function getReviewComment(commentId) {
  return db.prepare('SELECT * FROM review_comments WHERE id = ?').get(Number(commentId));
}

function updateReviewComment(commentId, userId, body) {
  db.prepare('UPDATE review_comments SET body = ?, updated_at = unixepoch() WHERE id = ? AND user_id = ?')
    .run(String(body).substring(0, 1000), Number(commentId), String(userId));
}

function deleteReviewComment(commentId, userId) {
  const row = db.prepare('SELECT review_id FROM review_comments WHERE id = ?').get(Number(commentId));
  db.prepare('DELETE FROM review_comments WHERE id = ? AND user_id = ?').run(Number(commentId), String(userId));
  // FK ON DELETE CASCADE also removes replies; recount captures the true total.
  if (row?.review_id != null) recountReviewComments(row.review_id);
}

// ── User Follows ──────────────────────────────────────────────────────────────

function followUser(followerId, followeeId) {
  followerId = String(followerId);
  followeeId = String(followeeId);
  if (followerId === followeeId) return;
  db.prepare('INSERT OR IGNORE INTO user_follows (follower_id, followee_id) VALUES (?, ?)').run(followerId, followeeId);
  updateFollowCounts(followerId);
  updateFollowCounts(followeeId);
}

function unfollowUser(followerId, followeeId) {
  followerId = String(followerId);
  followeeId = String(followeeId);
  db.prepare('DELETE FROM user_follows WHERE follower_id = ? AND followee_id = ?').run(followerId, followeeId);
  updateFollowCounts(followerId);
  updateFollowCounts(followeeId);
}

function isFollowing(followerId, followeeId) {
  const row = db.prepare('SELECT 1 FROM user_follows WHERE follower_id = ? AND followee_id = ?').get(String(followerId), String(followeeId));
  return !!row;
}

function getFollowedUserIds(userId) {
  return db.prepare('SELECT followee_id FROM user_follows WHERE follower_id = ?').all(String(userId)).map(r => r.followee_id);
}

function getFollowers(userId) {
  return db.prepare('SELECT follower_id FROM user_follows WHERE followee_id = ?').all(String(userId)).map(r => r.follower_id);
}

function getFollowing(userId) {
  return db.prepare('SELECT followee_id FROM user_follows WHERE follower_id = ?').all(String(userId)).map(r => r.followee_id);
}

function getFollowerCount(userId) {
  const row = db.prepare('SELECT followers_count FROM known_users WHERE user_id = ?').get(String(userId));
  return row?.followers_count || 0;
}

function getFollowingCount(userId) {
  const row = db.prepare('SELECT following_count FROM known_users WHERE user_id = ?').get(String(userId));
  return row?.following_count || 0;
}

function updateFollowCounts(userId) {
  userId = String(userId);
  const fc = db.prepare('SELECT COUNT(*) as cnt FROM user_follows WHERE followee_id = ?').get(userId);
  const sc = db.prepare('SELECT COUNT(*) as cnt FROM user_follows WHERE follower_id = ?').get(userId);
  db.prepare('UPDATE known_users SET followers_count = ?, following_count = ? WHERE user_id = ?').run(fc?.cnt || 0, sc?.cnt || 0, userId);
}

function seedDefaultFollows(userId) {
  userId = String(userId);
  const allUsers = db.prepare('SELECT user_id FROM known_users WHERE user_id != ?').all(userId);
  for (const { user_id } of allUsers) {
    followUser(userId, user_id);
  }
}

function getFollowStats(userIds) {
  const result = {};
  for (const uid of userIds) {
    const u = String(uid);
    result[u] = {
      followers: getFollowerCount(u),
      following: getFollowingCount(u),
    };
  }
  return result;
}

// ── Public Reviews Feed ───────────────────────────────────────────────────────

function getPublicReviews(limit, offset, followedUserIds, access = undefined) {
  limit = Number(limit) || 20;
  offset = Number(offset) || 0;
  const clauses = [];
  const params = [];

  // Exclude private reviews
  clauses.push("(urp.review_privacy IS NULL OR urp.review_privacy != 'private')");

  // If followedUserIds provided, filter to only those users
  if (followedUserIds && followedUserIds.length > 0) {
    const placeholders = followedUserIds.map(() => '?').join(',');
    clauses.push(`r.user_id IN (${placeholders})`);
    params.push(...followedUserIds);
  }

  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  // reaction_count / comment_count are denormalized columns (maintained on every
  // reaction/comment mutation) — no per-row COUNT() subquery needed here.
  const sql = `
    SELECT r.*, ku.username, ku.thumb
    FROM reviews r
    LEFT JOIN known_users ku ON ku.user_id = r.user_id
    LEFT JOIN user_request_limits urp ON urp.user_id = r.user_id
    ${where}
    ORDER BY r.created_at DESC
    LIMIT ? OFFSET ?
  `;
  params.push(limit, offset);
  const rows = db.prepare(sql).all(...params);
  // Resolve poster + content rating from the matching library item so the feed card
  // can show artwork and a maturity badge. Done here so cached rows carry it.
  for (const r of rows) Object.assign(r, reviewLibraryArt(r.tmdb_id, r.media_type, access));
  return rows;
}

// Poster + content rating for a review card from the matching library item.
// `access` (services/libraryAccess) picks a copy that viewer may see; a title
// only in libraries they can't access gets neither — the review text is user
// content and stays. Omitted = any copy (cached/shared rows).
function reviewLibraryArt(tmdbId, mediaType, access = undefined) {
  const lib = tmdbId != null ? getLibraryItemByTmdbId(tmdbId, mediaType, null, access) : null;
  const thumbPath = lib?.thumb || lib?.art || null;
  return {
    poster_url: thumbPath
      ? (thumbPath.startsWith('http') ? thumbPath : `/api/poster?path=${encodeURIComponent(thumbPath)}`)
      : null,
    content_rating: lib?.content_rating || '',
  };
}

// Every review of one title visible to `viewerUserId`: public reviews plus the
// viewer's own (even when their reviews are private). Powers the Reviews tab
// on the item detail modal.
function getReviewsForMedia(mediaType, tmdbId, viewerUserId) {
  const rows = db.prepare(`
    SELECT r.*, ku.username, ku.thumb
    FROM reviews r
    LEFT JOIN known_users ku ON ku.user_id = r.user_id
    LEFT JOIN user_request_limits urp ON urp.user_id = r.user_id
    WHERE r.media_type = ? AND r.tmdb_id = ?
      AND ((urp.review_privacy IS NULL OR urp.review_privacy != 'private') OR r.user_id = ?)
    ORDER BY r.created_at DESC
  `).all(String(mediaType), Number(tmdbId), String(viewerUserId ?? ''));
  return rows;
}

function getPublicReviewsCount(followedUserIds) {
  const clauses = [];
  const params = [];

  clauses.push("(urp.review_privacy IS NULL OR urp.review_privacy != 'private')");

  if (followedUserIds && followedUserIds.length > 0) {
    const placeholders = followedUserIds.map(() => '?').join(',');
    clauses.push(`r.user_id IN (${placeholders})`);
    params.push(...followedUserIds);
  }

  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const row = db.prepare(`SELECT COUNT(*) as cnt FROM reviews r LEFT JOIN user_request_limits urp ON urp.user_id = r.user_id ${where}`).get(...params);
  return row?.cnt || 0;
}

// ── API Apps (Agregarr / external integrations) ───────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS api_apps (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    api_key     TEXT UNIQUE NOT NULL,
    type        TEXT NOT NULL DEFAULT 'generic',
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL DEFAULT 0,
    notes       TEXT
  );

  CREATE TABLE IF NOT EXISTS app_service_users (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id              INTEGER NOT NULL REFERENCES api_apps(id),
    overseerr_user_id   INTEGER NOT NULL,
    user_id             TEXT NOT NULL,
    api_key             TEXT UNIQUE NOT NULL,
    email               TEXT,
    username            TEXT NOT NULL,
    permissions         INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_svc_user_overseerr ON app_service_users(app_id, overseerr_user_id);
`);

// Service users used to be created with permissions 0 and could still file
// requests. The shim now requires REQUEST (as Overseerr does), so grant it once
// to every zero-mask user. Runs here, not in the migrations array: this table
// doesn't exist yet at that point on a fresh install. The migrations row (not
// the WHERE clause) keeps it one-shot, so a mask later set back to 0 stays 0.
if (!db.prepare("SELECT 1 FROM migrations WHERE name = 'shim_service_user_request_v1'").get()) {
  withTransaction(() => {
    const { changes } = db.prepare('UPDATE app_service_users SET permissions = 32 WHERE permissions = 0').run();
    db.prepare('INSERT INTO migrations (name, ran_at) VALUES (?, ?)').run('shim_service_user_request_v1', Date.now());
    console.log(`[db] Migration applied: shim_service_user_request_v1 (${changes} service users)`);
  });
}

function createApiApp(name, type = 'generic') {
  const { randomBytes } = require('crypto');
  const key = randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const result = db.prepare(
    'INSERT INTO api_apps (name, api_key, type, enabled, created_at) VALUES (?, ?, ?, 1, ?)'
  ).run(name, key, type, now);
  return db.prepare('SELECT * FROM api_apps WHERE id = ?').get(result.lastInsertRowid);
}

function getApiApp(id) {
  return db.prepare('SELECT * FROM api_apps WHERE id = ?').get(Number(id));
}

function getApiAppByKey(apiKey) {
  return db.prepare('SELECT * FROM api_apps WHERE api_key = ? AND enabled = 1').get(apiKey);
}

function listApiApps() {
  return db.prepare('SELECT * FROM api_apps ORDER BY created_at DESC').all();
}

function updateApiApp(id, { name, enabled, notes } = {}) {
  const app = getApiApp(id);
  if (!app) return null;
  db.prepare('UPDATE api_apps SET name = ?, enabled = ?, notes = ? WHERE id = ?')
    .run(name !== undefined ? name : app.name,
         enabled !== undefined ? (enabled ? 1 : 0) : app.enabled,
         notes !== undefined ? notes : app.notes,
         Number(id));
  return getApiApp(id);
}

function regenerateApiAppKey(id) {
  const { randomBytes } = require('crypto');
  const key = randomBytes(32).toString('hex');
  db.prepare('UPDATE api_apps SET api_key = ? WHERE id = ?').run(key, Number(id));
  return key;
}

function deleteApiApp(id) {
  // Remove all service users first (and their known_users entries)
  const users = getServiceUsersByApp(id);
  for (const u of users) {
    db.prepare('DELETE FROM known_users WHERE user_id = ?').run(u.user_id);
  }
  db.prepare('DELETE FROM app_service_users WHERE app_id = ?').run(Number(id));
  db.prepare('DELETE FROM api_apps WHERE id = ?').run(Number(id));
}

// permissions defaults to 32 (REQUEST), Overseerr's default for new users and
// the minimum the shim needs to accept the user's requests (shimPolicy)
function createServiceUser(appId, { username, email, permissions = 32 }) {
  const { randomBytes } = require('crypto');
  const apiKey = randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  // Stable fake Overseerr user ID: start at 100 to avoid colliding with Overseerr admin (id=1)
  const maxRow = db.prepare('SELECT MAX(overseerr_user_id) as m FROM app_service_users WHERE app_id = ?').get(Number(appId));
  const overseerrUserId = (maxRow?.m || 99) + 1;
  const userId = `__svc_${appId}_${overseerrUserId}__`;
  // Insert into known_users so the request system can resolve a display name
  db.prepare('INSERT OR REPLACE INTO known_users (user_id, username, thumb, seen_at) VALUES (?, ?, NULL, ?)')
    .run(userId, username, now);
  const result = db.prepare(`
    INSERT INTO app_service_users (app_id, overseerr_user_id, user_id, api_key, email, username, permissions, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(Number(appId), overseerrUserId, userId, apiKey, email || null, username, permissions, now);
  return db.prepare('SELECT * FROM app_service_users WHERE id = ?').get(result.lastInsertRowid);
}

function getServiceUserByKey(apiKey) {
  return db.prepare('SELECT * FROM app_service_users WHERE api_key = ?').get(apiKey);
}

function getServiceUserById(appId, overseerrUserId) {
  return db.prepare('SELECT * FROM app_service_users WHERE app_id = ? AND overseerr_user_id = ?')
    .get(Number(appId), Number(overseerrUserId));
}

function getServiceUsersByApp(appId) {
  return db.prepare('SELECT * FROM app_service_users WHERE app_id = ? ORDER BY overseerr_user_id ASC').all(Number(appId));
}

function deleteServiceUser(id) {
  const u = db.prepare('SELECT * FROM app_service_users WHERE id = ?').get(Number(id));
  if (!u) return;
  db.prepare('DELETE FROM known_users WHERE user_id = ?').run(u.user_id);
  db.prepare('DELETE FROM app_service_users WHERE id = ?').run(Number(id));
}

// ── TMDB Per-User Connections ─────────────────────────────────────────────────

function getTmdbConnection(userId) {
  return db.prepare('SELECT * FROM tmdb_connections WHERE user_id = ?').get(String(userId));
}

function createTmdbConnection(userId, encryptedSessionId, accountId) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT OR REPLACE INTO tmdb_connections (user_id, session_id, account_id, status, connected_at, last_verified_at)
    VALUES (?, ?, ?, 'connected', ?, ?)
  `).run(String(userId), String(encryptedSessionId), Number(accountId), now, now);
  return getTmdbConnection(userId);
}

function updateTmdbConnectionStatus(userId, status) {
  db.prepare('UPDATE tmdb_connections SET status = ? WHERE user_id = ?')
    .run(status, String(userId));
}

function updateTmdbConnectionVerified(userId) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare("UPDATE tmdb_connections SET last_verified_at = ?, status = 'connected' WHERE user_id = ?")
    .run(now, String(userId));
}

function deleteTmdbConnection(userId) {
  db.prepare('DELETE FROM tmdb_connections WHERE user_id = ?').run(String(userId));
}

function getTmdbConnectionByAccountId(accountId) {
  return db.prepare('SELECT * FROM tmdb_connections WHERE account_id = ?').get(Number(accountId));
}

// ── Sync Library Section Management ──────────────────────────────────────────

/**
 * Get the list of enabled sync sections.
 * Returns array of { id, enabled } objects.
 *
 * On first call (setting doesn't exist), auto-initializes from DB sync data:
 * any section that has a sync timestamp > 0 is marked enabled for backward compatibility.
 */
function getSyncEnabledSections() {
  const raw = getSetting('sync_enabled_sections', null);
  if (raw) {
    try { return JSON.parse(raw); } catch { /* fall through to auto-init */ }
  }
  // Auto-init: find sections that have sync data in the DB
  const rows = db.prepare("SELECT key, last_sync FROM sync_log WHERE key LIKE ? AND last_sync > 0").all('library_%');
  if (rows.length > 0) {
    const sections = rows.map(r => ({ id: String(r.key.replace('library_', '')), enabled: true }));
    setSetting('sync_enabled_sections', JSON.stringify(sections));
    return sections;
  }
  return [];
}

/**
 * Save the list of enabled sync sections.
 * @param {Array<{id: string, enabled: boolean}>} sectionConfigs
 */
function setSyncEnabledSections(sectionConfigs) {
  setSetting('sync_enabled_sections', JSON.stringify(sectionConfigs));
}

/**
 * Get IDs of sections currently enabled for sync.
 */
function getEnabledSectionIds() {
  return getSyncEnabledSections()
    .filter(s => s.enabled)
    .map(s => String(s.id));
}

/**
 * Get item count for a specific library section.
 */
function getLibraryItemCount(sectionId) {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM library_items WHERE section_id = ?').get(String(sectionId));
  return row?.cnt || 0;
}

/**
 * Delete all items from library_items for a given section.
 * Also clears the sync timestamp and removes from watched data.
 */
function deleteLibraryItems(sectionId) {
  const sid = String(sectionId);
  archiveLibraryRows(db.prepare('SELECT * FROM library_items WHERE section_id = ?').all(sid));
  // Remove watched rows for this section's items before deleting the items themselves
  db.prepare('DELETE FROM user_watched WHERE rating_key IN (SELECT rating_key FROM library_items WHERE section_id = ?)').run(sid);
  db.prepare('DELETE FROM library_items WHERE section_id = ?').run(sid);
  db.prepare('DELETE FROM sync_log WHERE key = ?').run(`library_${sid}`);
  console.log(`[db] Deleted library items and watched rows for section ${sid}`);
}

// ── Monitors ──────────────────────────────────────────────────────────────────

function createMonitor({ userId, name, enabled, matchMode, notifyPlex, notifyRequestable }) {
  const result = db.prepare(
    'INSERT INTO monitors (user_id, name, enabled, match_mode, notify_plex, notify_requestable) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    String(userId), name, enabled ? 1 : 0,
    matchMode === 'ANY' ? 'ANY' : 'ALL',
    notifyPlex ? 1 : 0, notifyRequestable ? 1 : 0
  );
  return result.lastInsertRowid;
}

function getMonitors(userId) {
  return db.prepare('SELECT * FROM monitors WHERE user_id = ? ORDER BY created_at DESC').all(String(userId)).map(r => ({
    id: r.id,
    userId: r.user_id,
    name: r.name,
    enabled: !!r.enabled,
    matchMode: r.match_mode,
    notifyPlex: !!r.notify_plex,
    notifyRequestable: !!r.notify_requestable,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function getMonitor(id, userId) {
  const r = db.prepare('SELECT * FROM monitors WHERE id = ? AND user_id = ?').get(Number(id), String(userId));
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    enabled: !!r.enabled,
    matchMode: r.match_mode,
    notifyPlex: !!r.notify_plex,
    notifyRequestable: !!r.notify_requestable,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function updateMonitor(id, userId, { name, enabled, matchMode, notifyPlex, notifyRequestable }) {
  const updates = [];
  const params = [];
  if (name !== undefined) { updates.push('name = ?'); params.push(name); }
  if (enabled !== undefined) { updates.push('enabled = ?'); params.push(enabled ? 1 : 0); }
  if (matchMode !== undefined) { updates.push('match_mode = ?'); params.push(matchMode === 'ANY' ? 'ANY' : 'ALL'); }
  if (notifyPlex !== undefined) { updates.push('notify_plex = ?'); params.push(notifyPlex ? 1 : 0); }
  if (notifyRequestable !== undefined) { updates.push('notify_requestable = ?'); params.push(notifyRequestable ? 1 : 0); }
  updates.push('updated_at = ?');
  params.push(Math.floor(Date.now() / 1000));
  params.push(Number(id));
  params.push(String(userId));
  db.prepare(`UPDATE monitors SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);
}

function deleteMonitor(id, userId) {
  db.prepare('DELETE FROM monitors WHERE id = ? AND user_id = ?').run(Number(id), String(userId));
}

function toggleMonitor(id, userId, enabled) {
  db.prepare('UPDATE monitors SET enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .run(enabled ? 1 : 0, Math.floor(Date.now() / 1000), Number(id), String(userId));
}

function getAllEnabledMonitors() {
  return db.prepare('SELECT * FROM monitors WHERE enabled = 1').all().map(r => ({
    id: r.id,
    userId: r.user_id,
    name: r.name,
    enabled: !!r.enabled,
    matchMode: r.match_mode,
    notifyPlex: !!r.notify_plex,
    notifyRequestable: !!r.notify_requestable,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function createCriteria({ monitorId, type, entityId, entityName, metadata }) {
  const result = db.prepare(
    'INSERT INTO monitor_criteria (monitor_id, type, entity_id, entity_name, metadata) VALUES (?, ?, ?, ?, ?)'
  ).run(Number(monitorId), type, entityId || null, entityName, metadata ? JSON.stringify(metadata) : null);
  return result.lastInsertRowid;
}

function getCriteria(monitorId) {
  return db.prepare('SELECT * FROM monitor_criteria WHERE monitor_id = ? ORDER BY id ASC').all(Number(monitorId)).map(r => ({
    id: r.id,
    monitorId: r.monitor_id,
    type: r.type,
    entityId: r.entity_id,
    entityName: r.entity_name,
    metadata: r.metadata ? JSON.parse(r.metadata) : null,
    createdAt: r.created_at,
  }));
}

function deleteCriteria(id, monitorId) {
  db.prepare('DELETE FROM monitor_criteria WHERE id = ? AND monitor_id = ?').run(Number(id), Number(monitorId));
}

// Atomically swap a monitor's criteria for a new set. PUT /monitors/:id uses
// this so a single save persists removals and can never duplicate rows.
function replaceCriteria(monitorId, criteria) {
  withTransaction(() => {
    db.prepare('DELETE FROM monitor_criteria WHERE monitor_id = ?').run(Number(monitorId));
    for (const c of criteria) createCriteria({ ...c, monitorId });
  });
}

function hasNotified(monitorId, contentTmdbId, contentType, notificationType) {
  const r = db.prepare(
    'SELECT 1 FROM monitor_notifications WHERE monitor_id = ? AND content_tmdb_id = ? AND content_type = ? AND notification_type = ?'
  ).get(Number(monitorId), String(contentTmdbId), String(contentType), String(notificationType));
  return !!r;
}

function recordNotification({ monitorId, userId, contentTmdbId, contentType, notificationType }) {
  try {
    db.prepare(
      'INSERT OR IGNORE INTO monitor_notifications (monitor_id, user_id, content_tmdb_id, content_type, notification_type) VALUES (?, ?, ?, ?, ?)'
    ).run(Number(monitorId), String(userId), String(contentTmdbId), String(contentType), String(notificationType));
  } catch {}
}

// ── Movie Night ──────────────────────────────────────────────────────────────
// Groups of users (plus in-house personas for shared accounts) that share a
// watch list with +1/-1 votes, comments, weekday themes and a round-robin
// rotation cursor. Entries soft-delete to status='cancelled' so vote history
// survives.

function createMovieNightGroup({ name, themeEmoji, mode, eventAt, createdBy, rotateMode }) {
  const result = db.prepare(
    'INSERT INTO movie_night_groups (name, theme_emoji, mode, event_at, created_by, rotate_mode) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(String(name), themeEmoji || null, mode || 'rolling', eventAt || null, String(createdBy), rotateMode ? 1 : 0);
  const groupId = Number(result.lastInsertRowid);
  db.prepare("INSERT INTO movie_night_members (group_id, user_id, role) VALUES (?, ?, 'host')")
    .run(groupId, String(createdBy));
  db.prepare('INSERT INTO movie_night_rotation (group_id, cursor) VALUES (?, 0)')
    .run(groupId);
  return getMovieNightGroup(groupId);
}

function getMovieNightGroup(groupId) {
  return db.prepare('SELECT * FROM movie_night_groups WHERE id = ?').get(Number(groupId)) || null;
}

function updateMovieNightGroup(groupId, { name, themeEmoji, mode, eventAt, rotateMode }) {
  const sets = [];
  const params = [];
  if (name !== undefined) { sets.push('name = ?'); params.push(String(name)); }
  if (themeEmoji !== undefined) { sets.push('theme_emoji = ?'); params.push(themeEmoji || null); }
  if (mode !== undefined) { sets.push('mode = ?'); params.push(mode); }
  if (eventAt !== undefined) { sets.push('event_at = ?'); params.push(eventAt || null); }
  if (rotateMode !== undefined) { sets.push('rotate_mode = ?'); params.push(rotateMode ? 1 : 0); }
  if (!sets.length) return getMovieNightGroup(groupId);
  params.push(Number(groupId));
  db.prepare(`UPDATE movie_night_groups SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return getMovieNightGroup(groupId);
}

function deleteMovieNightGroup(groupId) {
  db.prepare('DELETE FROM movie_night_groups WHERE id = ?').run(Number(groupId));
}

function isMovieNightMember(groupId, userId) {
  return !!db.prepare('SELECT 1 FROM movie_night_members WHERE group_id = ? AND user_id = ?')
    .get(Number(groupId), String(userId));
}

function isMovieNightHost(groupId, userId) {
  return !!db.prepare("SELECT 1 FROM movie_night_members WHERE group_id = ? AND user_id = ? AND role = 'host'")
    .get(Number(groupId), String(userId));
}

function getMovieNightGroupMembers(groupId) {
  return db.prepare(`
    SELECT m.user_id, m.role, m.joined_at, u.username, u.thumb
    FROM movie_night_members m
    LEFT JOIN known_users u ON u.user_id = m.user_id
    WHERE m.group_id = ?
    ORDER BY CASE m.role WHEN 'host' THEN 0 ELSE 1 END, m.joined_at ASC
  `).all(Number(groupId));
}

function getMovieNightGroupsForUser(userId) {
  return db.prepare(`
    SELECT g.*, EXISTS(
      SELECT 1 FROM movie_night_members mh
      WHERE mh.group_id = g.id AND mh.user_id = ? AND mh.role = 'host'
    ) AS is_host
    FROM movie_night_groups g
    JOIN movie_night_members m ON m.group_id = g.id
    WHERE m.user_id = ?
    ORDER BY g.created_at ASC
  `).all(String(userId), String(userId));
}

function addMovieNightMember(groupId, userId, role = 'member') {
  db.prepare('INSERT OR IGNORE INTO movie_night_members (group_id, user_id, role) VALUES (?, ?, ?)')
    .run(Number(groupId), String(userId), role === 'host' ? 'host' : 'member');
}

function removeMovieNightMember(groupId, userId) {
  db.prepare('DELETE FROM movie_night_members WHERE group_id = ? AND user_id = ? AND role != ?')
    .run(Number(groupId), String(userId), 'host');
}

function getMovieNightPersonas(groupId) {
  return db.prepare('SELECT * FROM movie_night_personas WHERE group_id = ? ORDER BY id ASC')
    .all(Number(groupId));
}

function getMovieNightPersona(personaId) {
  return db.prepare('SELECT * FROM movie_night_personas WHERE id = ?').get(Number(personaId)) || null;
}

function addMovieNightPersona(groupId, displayName, avatarEmoji, createdBy) {
  const result = db.prepare(
    'INSERT INTO movie_night_personas (group_id, display_name, avatar_emoji, created_by) VALUES (?, ?, ?, ?)'
  ).run(Number(groupId), String(displayName), avatarEmoji || null, createdBy != null ? String(createdBy) : null);
  return getMovieNightPersona(result.lastInsertRowid);
}

function updateMovieNightPersona(personaId, { displayName, avatarEmoji }) {
  const sets = [];
  const params = [];
  if (displayName !== undefined) { sets.push('display_name = ?'); params.push(String(displayName)); }
  if (avatarEmoji !== undefined) { sets.push('avatar_emoji = ?'); params.push(avatarEmoji || null); }
  if (!sets.length) return getMovieNightPersona(personaId);
  params.push(Number(personaId));
  db.prepare(`UPDATE movie_night_personas SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return getMovieNightPersona(personaId);
}

function deleteMovieNightPersona(personaId) {
  db.prepare('DELETE FROM movie_night_personas WHERE id = ?').run(Number(personaId));
}

function getMovieNightThemes(groupId) {
  return db.prepare('SELECT * FROM movie_night_themes WHERE group_id = ? ORDER BY weekday IS NULL, weekday ASC, id ASC')
    .all(Number(groupId));
}

function getMovieNightTheme(themeId) {
  return db.prepare('SELECT * FROM movie_night_themes WHERE id = ?').get(Number(themeId)) || null;
}

function addMovieNightTheme(groupId, { weekday, name, genreFilter }) {
  const result = db.prepare(
    'INSERT INTO movie_night_themes (group_id, weekday, name, genre_filter) VALUES (?, ?, ?, ?)'
  ).run(Number(groupId), weekday == null ? null : Number(weekday), String(name), genreFilter || null);
  return getMovieNightTheme(result.lastInsertRowid);
}

function updateMovieNightTheme(themeId, { weekday, name, genreFilter, active }) {
  const sets = [];
  const params = [];
  if (weekday !== undefined) { sets.push('weekday = ?'); params.push(weekday == null ? null : Number(weekday)); }
  if (name !== undefined) { sets.push('name = ?'); params.push(String(name)); }
  if (genreFilter !== undefined) { sets.push('genre_filter = ?'); params.push(genreFilter || null); }
  if (active !== undefined) { sets.push('active = ?'); params.push(active ? 1 : 0); }
  if (!sets.length) return getMovieNightTheme(themeId);
  params.push(Number(themeId));
  db.prepare(`UPDATE movie_night_themes SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return getMovieNightTheme(themeId);
}

function deleteMovieNightTheme(themeId) {
  db.prepare('DELETE FROM movie_night_themes WHERE id = ?').run(Number(themeId));
}

// Theme pinned to a weekday (0=Sun) for a recurring group. Null when the group
// has no pinned theme for that day; pool themes (weekday NULL) never pin.
function getTonightMovieNightTheme(groupId, weekday) {
  return db.prepare(
    'SELECT * FROM movie_night_themes WHERE group_id = ? AND weekday = ? AND active = 1 LIMIT 1'
  ).get(Number(groupId), Number(weekday)) || null;
}

// ── Entries ──────────────────────────────────────────────────────────────────

// Dedupe: adding a title that is already active in the group returns the
// existing row instead of creating a duplicate.
function addMovieNightEntry({ groupId, mediaType, tmdbId, ratingKey, title, year, thumb, addedBy, personaId }) {
  if (tmdbId != null) {
    const existing = db.prepare(
      "SELECT * FROM movie_night_entries WHERE group_id = ? AND media_type = ? AND tmdb_id = ? AND status = 'active'"
    ).get(Number(groupId), String(mediaType), Number(tmdbId));
    if (existing) return { entry: existing, deduped: true };
  }
  const result = db.prepare(`
    INSERT INTO movie_night_entries (group_id, media_type, tmdb_id, rating_key, title, year, thumb, added_by, persona_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(groupId), String(mediaType),
    tmdbId != null ? Number(tmdbId) : null,
    ratingKey != null ? String(ratingKey) : null,
    String(title), year != null ? Number(year) : null, thumb || null,
    String(addedBy), personaId != null ? Number(personaId) : null,
  );
  return { entry: getMovieNightEntry(result.lastInsertRowid), deduped: false };
}

function getMovieNightEntry(entryId) {
  return db.prepare('SELECT * FROM movie_night_entries WHERE id = ?').get(Number(entryId)) || null;
}

// Entries with net votes, the caller's own vote, comment counts, and the
// adder/personas joined in one pass. Sorted by (net votes DESC, added ASC).
function getMovieNightEntries(groupId, { userId, status = 'active' } = {}) {
  const params = [Number(groupId)];
  let statusFilter = "e.status = ?";
  if (status === 'all') { statusFilter = "e.status != 'cancelled'"; params.length = 1; }
  else params.push(status);
  const rows = db.prepare(`
    SELECT e.*,
           COALESCE(v.net_votes, 0) AS net_votes,
           uv.vote AS user_vote,
           COALESCE(c.comment_count, 0) AS comment_count,
           u.username AS added_by_username,
           u.thumb AS added_by_thumb,
           p.display_name AS persona_name,
           p.avatar_emoji AS persona_emoji
    FROM movie_night_entries e
    LEFT JOIN (SELECT entry_id, SUM(vote) AS net_votes FROM movie_night_votes GROUP BY entry_id) v ON v.entry_id = e.id
    LEFT JOIN movie_night_votes uv ON uv.entry_id = e.id AND uv.user_id = ?
    LEFT JOIN (SELECT entry_id, COUNT(*) AS comment_count FROM movie_night_comments GROUP BY entry_id) c ON c.entry_id = e.id
    LEFT JOIN known_users u ON u.user_id = e.added_by
    LEFT JOIN movie_night_personas p ON p.id = e.persona_id
    WHERE e.group_id = ? AND ${statusFilter}
    ORDER BY COALESCE(v.net_votes, 0) DESC, e.added_at ASC
  `).all(String(userId != null ? userId : ''), ...params);
  return rows;
}

function setMovieNightEntryStatus(entryId, status) {
  if (status === 'watched') {
    db.prepare("UPDATE movie_night_entries SET status = 'watched', watched_at = ? WHERE id = ?")
      .run(Math.floor(Date.now() / 1000), Number(entryId));
  } else {
    db.prepare('UPDATE movie_night_entries SET status = ? WHERE id = ?').run(String(status), Number(entryId));
  }
  return getMovieNightEntry(entryId);
}

// +1/-1 vote: same-vote repeat removes it (mirrors review_reactions toggle),
// an opposite vote flips, and vote=0 removes. Returns the new net vote.
function voteMovieNightEntry(entryId, userId, personaId, vote) {
  const eid = Number(entryId);
  const uid = String(userId);
  const pid = personaId != null ? Number(personaId) : null;
  const existing = db.prepare(
    'SELECT * FROM movie_night_votes WHERE entry_id = ? AND user_id = ? AND persona_id IS ?'
  ).get(eid, uid, pid);
  if (vote === 0) {
    if (existing) db.prepare('DELETE FROM movie_night_votes WHERE id = ?').run(existing.id);
  } else if (existing && existing.vote === vote) {
    db.prepare('DELETE FROM movie_night_votes WHERE id = ?').run(existing.id);
  } else if (existing) {
    db.prepare('UPDATE movie_night_votes SET vote = ?, updated_at = ? WHERE id = ?')
      .run(Number(vote), Math.floor(Date.now() / 1000), existing.id);
  } else {
    db.prepare('INSERT INTO movie_night_votes (entry_id, user_id, persona_id, vote) VALUES (?, ?, ?, ?)')
      .run(eid, uid, pid, Number(vote));
  }
  const row = db.prepare('SELECT COALESCE(SUM(vote), 0) AS net FROM movie_night_votes WHERE entry_id = ?').get(eid);
  return row?.net || 0;
}

// ── Comments (non-threaded v1, mirrors review_comments) ─────────────────────

function addMovieNightComment(entryId, userId, body, personaId = null) {
  const result = db.prepare(
    'INSERT INTO movie_night_comments (entry_id, user_id, persona_id, body) VALUES (?, ?, ?, ?)'
  ).run(Number(entryId), String(userId), personaId != null ? Number(personaId) : null, String(body));
  return db.prepare('SELECT * FROM movie_night_comments WHERE id = ?').get(result.lastInsertRowid);
}

function getMovieNightComments(entryId) {
  return db.prepare(`
    SELECT c.*, u.username AS username, u.thumb AS user_thumb,
           p.display_name AS persona_name, p.avatar_emoji AS persona_emoji
    FROM movie_night_comments c
    LEFT JOIN known_users u ON u.user_id = c.user_id
    LEFT JOIN movie_night_personas p ON p.id = c.persona_id
    WHERE c.entry_id = ?
    ORDER BY c.created_at ASC
  `).all(Number(entryId));
}

function getMovieNightComment(commentId) {
  return db.prepare('SELECT * FROM movie_night_comments WHERE id = ?').get(Number(commentId)) || null;
}

function deleteMovieNightComment(commentId) {
  db.prepare('DELETE FROM movie_night_comments WHERE id = ?').run(Number(commentId));
}

// ── Rotation ─────────────────────────────────────────────────────────────────
// The cursor indexes the group's ordered voting identities: real members first
// (host first, then join order), personas after them (creation order).

function getMovieNightRotation(groupId) {
  let row = db.prepare('SELECT * FROM movie_night_rotation WHERE group_id = ?').get(Number(groupId));
  if (!row) {
    db.prepare('INSERT OR IGNORE INTO movie_night_rotation (group_id, cursor) VALUES (?, 0)').run(Number(groupId));
    row = db.prepare('SELECT * FROM movie_night_rotation WHERE group_id = ?').get(Number(groupId));
  }
  return row;
}

function getMovieNightIdentities(groupId) {
  const members = getMovieNightGroupMembers(groupId);
  const personas = getMovieNightPersonas(groupId);
  return [
    ...members.map(m => ({ kind: 'user', id: m.user_id, name: m.username || m.user_id, thumb: m.thumb || null })),
    ...personas.map(p => ({ kind: 'persona', id: p.id, name: p.display_name, thumb: p.avatar_emoji || null })),
  ];
}

function bumpRotationCursor(groupId) {
  const rotation = getMovieNightRotation(groupId);
  const count = getMovieNightIdentities(groupId).length || 1;
  const next = (Number(rotation.cursor) + 1) % count;
  db.prepare('UPDATE movie_night_rotation SET cursor = ?, last_rotated_at = ? WHERE group_id = ?')
    .run(next, Math.floor(Date.now() / 1000), Number(groupId));
  return next;
}

// Pure next-pick resolution over pre-fetched rows so it can be unit tested
// without a DB. `entries` are active entry rows carrying added_by, persona_id,
// net_votes and added_at.
function resolveMovieNightNextPick(identities, cursor, entries) {
  if (!identities.length) return { identity: null, entry: null, fallback: false };
  const identity = identities[cursor % identities.length];
  const belongs = (e) => identity.kind === 'persona'
    ? Number(e.persona_id) === Number(identity.id)
    : String(e.added_by) === String(identity.id);
  const topOf = (rows) => rows.slice().sort(
    (a, b) => (Number(b.net_votes || 0) - Number(a.net_votes || 0)) || (Number(a.added_at || 0) - Number(b.added_at || 0))
  )[0] || null;
  const owned = entries.filter(belongs);
  if (owned.length) return { identity, entry: topOf(owned), fallback: false };
  return { identity, entry: topOf(entries), fallback: entries.length > 0 };
}

function getMovieNightNextPick(groupId) {
  const group = getMovieNightGroup(groupId);
  if (!group) return null;
  const rotation = getMovieNightRotation(groupId);
  const identities = getMovieNightIdentities(groupId);
  const entries = db.prepare(
    "SELECT * FROM movie_night_entries WHERE group_id = ? AND status = 'active'"
  ).all(Number(groupId));
  const netVotes = db.prepare(`
    SELECT entry_id, SUM(vote) AS net FROM movie_night_votes
    WHERE entry_id IN (SELECT id FROM movie_night_entries WHERE group_id = ?)
    GROUP BY entry_id
  `).all(Number(groupId));
  const netMap = Object.fromEntries(netVotes.map(r => [r.entry_id, r.net]));
  const withVotes = entries.map(e => ({ ...e, net_votes: netMap[e.id] || 0 }));
  return resolveMovieNightNextPick(identities, Number(rotation.cursor) || 0, withVotes);
}

// ── Watch Together ───────────────────────────────────────────────────────────

function createWatchParty({ hostId, source, ratingKey, title, subtitle, thumb, durationMs, libraryKey = null, sectionId = null }) {
  const result = db.prepare(
    'INSERT INTO watch_parties (host_id, source, rating_key, title, subtitle, thumb, duration_ms, library_key, section_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(String(hostId), source === 'jellyfin' ? 'jellyfin' : 'plex', String(ratingKey), title, subtitle || null, thumb || null, Number(durationMs) || 0,
    libraryKey != null ? String(libraryKey) : null, sectionId != null ? String(sectionId) : null);
  const id = result.lastInsertRowid;
  db.prepare("INSERT INTO watch_party_members (party_id, user_id, role) VALUES (?, ?, 'host')").run(id, String(hostId));
  return getWatchParty(id);
}

function getWatchParty(partyId) {
  return db.prepare('SELECT * FROM watch_parties WHERE id = ?').get(Number(partyId)) || null;
}

function setWatchPartyStatus(partyId, status) {
  const stamp = status === 'playing' ? ', started_at = unixepoch()' : status === 'ended' ? ', ended_at = unixepoch()' : '';
  db.prepare(`UPDATE watch_parties SET status = ?${stamp} WHERE id = ?`).run(status, Number(partyId));
}

function getWatchPartyMembers(partyId) {
  return db.prepare(`
    SELECT m.*, ku.username, ku.thumb
    FROM watch_party_members m LEFT JOIN known_users ku ON ku.user_id = m.user_id
    WHERE m.party_id = ? ORDER BY (m.role = 'host') DESC, m.rowid
  `).all(Number(partyId));
}

function getWatchPartyMember(partyId, userId) {
  return db.prepare('SELECT * FROM watch_party_members WHERE party_id = ? AND user_id = ?')
    .get(Number(partyId), String(userId)) || null;
}

// Returns true only for a newly added member, so callers notify once.
function addWatchPartyMember(partyId, userId) {
  return db.prepare('INSERT OR IGNORE INTO watch_party_members (party_id, user_id) VALUES (?, ?)')
    .run(Number(partyId), String(userId)).changes > 0;
}

function removeWatchPartyMember(partyId, userId) {
  db.prepare("DELETE FROM watch_party_members WHERE party_id = ? AND user_id = ? AND role != 'host'")
    .run(Number(partyId), String(userId));
}

function setWatchPartyMemberDevice(partyId, userId, { clientId, clientName, controlBase }) {
  db.prepare("UPDATE watch_party_members SET status = 'ready', client_id = ?, client_name = ?, control_base = ? WHERE party_id = ? AND user_id = ?")
    .run(clientId, clientName || null, controlBase || null, Number(partyId), String(userId));
}

function setWatchPartyMemberStatus(partyId, userId, status) {
  db.prepare('UPDATE watch_party_members SET status = ? WHERE party_id = ? AND user_id = ?')
    .run(status, Number(partyId), String(userId));
}

// Parties the user belongs to that have not ended, newest first.
function getOpenWatchPartiesForUser(userId) {
  return db.prepare(`
    SELECT p.* FROM watch_parties p JOIN watch_party_members m ON m.party_id = p.id
    WHERE m.user_id = ? AND m.status != 'declined' AND p.status != 'ended' ORDER BY p.id DESC
  `).all(String(userId));
}

// Playback state lives in memory, so a restart orphans anything mid-flight;
// lobbies older than a day were abandoned.
function closeStaleWatchParties() {
  db.prepare(`UPDATE watch_parties SET status = 'ended', ended_at = unixepoch()
    WHERE status IN ('starting','playing') OR (status = 'lobby' AND created_at < unixepoch() - 86400)`).run();
}

module.exports = {
  addDismissal, getDismissals, removeDismissal, getUserDismissalRows,
  addToWatchlistDb, removeFromWatchlistDb, getWatchlistFromDb, getWatchlistRows,
  updateWatchlistPlexIds, getWatchlistPlexIds, updateWatchlistPlexGuid,
  upsertKnownUser, seedKnownUser, touchKnownUser, getKnownUsers, getAllKnownUsersWithTokens, getLibraryItemByTmdbId,
  upsertJellyfinUser, seedJellyfinUser, resolveCanonicalUserId, getKnownUserById, getLinkedJellyfinRow,
  getJellyfinUsers, linkJellyfinAccount, unlinkJellyfinAccount, mergeUserData, enforceOneJellyfinLinkPerUser, setPreferredSource,
  upsertManyItems, pruneLibrarySectionItems, getLibraryItemsFromDb, getLibraryItemsBySource, getLibraryItemByKey,
  upsertArchivedItem, archiveLibraryRows, archiveLibraryItemsByKeys, getArchivedItem, getArchivedKeysByTmdbId, getNewestArchivedItem, getArchivedAliasKeys, rowToItem,
  getLibraryItemByKeyFor, withTransaction,
  updateItemDetailFields, updateLastEpisodeAdded, getItemsNeedingDetailSync,
  replaceWatchedBatch, getWatchedKeysFromDb, getWatchedTmdbKeys,
  upsertWatchHistoryBatch, queryWatchHistory, getWatchHistoryUsers, getWatchHistoryCount,
  upsertUserRatings, replaceUserRatings, getUserRatingsFromDb,
  getSyncTime, setSyncTime,
  getAdminStats, clearUserWatched, clearAllUserWatched,
  clearLibraryDb, clearUserDismissals,
  getThemeColor, setThemeColor,
  getAdminWatchlistMode, setAdminWatchlistMode,
  getOwnerUserId, setOwnerUserId,
  getSetting, setSetting, getConnectionSettings, isDiscoverEnabled, hasTmdbKey,
  getTmdbCache, hasTmdbCache, setTmdbCache, deleteTmdbCache, getLastPlayAt,
  getLibraryTmdbKeys, getLibraryTitleYearSet, libraryMediaType,
  addDiscoverRequest, setRequestOriginList, getRequestedTmdbIds, getAllRequestedTmdbIds, getRecentRequests, getRequestedSeasonRows,
  addExploreDismissal, getExploreDismissedIds, getUserExploreDismissalRows, removeExploreDismissal,
  getDiscoverPool, setDiscoverPool, getKnownUserIds,
  getDiscoverCandidates, setDiscoverCandidates, getAllUserPrefsForDiscover,
  isIndividualSeasonsEnabled,
  getLandingPage,
  getDirectRequestAccess, normalizeDirectRequestAccess,
  getGlobalRequestLimits, setGlobalRequestLimits,
  getUserRequestLimitOverride, setUserRequestLimitOverride, getAllUserRequestLimitOverrides,
  getEffectiveLimits, countRecentMovieRequests, countRecentSeasonRequests,
  getPendingRequests, getAllRequests, getRequestUsers, updateRequestStatus, deleteRequest, deleteRequestsByIds, deleteRequestsByUser,
  getEffectiveAutoApprove, setUserAdmin, isAdminUser,
  getUserSettings, saveUserSettings,
  getUserPreferences, setUserPreferences,
  getUserProfile, updateUserProfile, getUserPublicReviews, getUserPublicReviewsCount,
  getUserTaste, replaceUserTaste, getTasteQuizState, setTasteQuizState,
  addSearchClick, getRecentSearchClicks, getFolloweeLoved,
  getUserRequests,
  addDiscoverRequestWithStatus, updateRequest, getRequestById,
  setRequestSubmitError, getActiveRequestsForTitle, pruneOrphanFollowers, requestIsAvailable, getLibraryShowsForRequest, getLibraryItemsForRequest,
  getRequestsAwaitingWatchlist, clearRequestWatchlistFlag,
  createOrBundleNotification, getUnreadNotificationCount, getNotifications,
  markNotificationsRead, markAllNotificationsRead, deleteNotification, getNotificationById, getRecentReadNotifications,
  getUserNotificationPrefs, setUserNotificationPrefs, updateOwnUserSettings,
  getAdminUserIds, getPrivilegedUserIds,
  enqueueNotification, getPendingQueuedNotifications, markQueueItemSent, deleteQueueItem,
  claimDueQueuedNotifications, recordQueueDelivery, getFailedQueuedNotifications,
  QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_SECONDS, normalizeStoredNotificationTypes,
  createIssue, setIssueSearchStatus, getIssueById, getAllIssues, getUserIssues, getIssueUsers, updateIssueStatus, deleteIssue, deleteIssuesByIds,
  createWatchParty, getWatchParty, setWatchPartyStatus, getWatchPartyMembers, getWatchPartyMember,
  addWatchPartyMember, removeWatchPartyMember, setWatchPartyMemberDevice, setWatchPartyMemberStatus,
  getOpenWatchPartiesForUser, closeStaleWatchParties,
  createMovieNightGroup, getMovieNightGroup, updateMovieNightGroup, deleteMovieNightGroup,
  isMovieNightMember, isMovieNightHost, getMovieNightGroupMembers, getMovieNightGroupsForUser,
  addMovieNightMember, removeMovieNightMember,
  getMovieNightPersonas, getMovieNightPersona, addMovieNightPersona, updateMovieNightPersona, deleteMovieNightPersona,
  getMovieNightThemes, getMovieNightTheme, addMovieNightTheme, updateMovieNightTheme, deleteMovieNightTheme,
  getTonightMovieNightTheme,
  addMovieNightEntry, getMovieNightEntry, getMovieNightEntries, setMovieNightEntryStatus,
  voteMovieNightEntry,
  addMovieNightComment, getMovieNightComments, getMovieNightComment, deleteMovieNightComment,
  getMovieNightRotation, getMovieNightIdentities, bumpRotationCursor, getMovieNightNextPick,
  resolveMovieNightNextPick,
  addIssueComment, getIssueComments, deleteIssueComment,
  getUnnotifiedFulfilledRequests, markRequestsNotifiedAvailable, getLibraryTvdbKeys, requestIsInLibrary,
  // Reviews
  createReview, getReview, getReviewByRatingKey, getUserReviews, getUserReviewsCount, updateReview, deleteReview, getReviewById, setReviewTmdbSyncedRating, getReviewsForRecommendation,
  // Review social features
  getReviewReactionCount, hasUserReacted, getUserReactedReviewIds, addReaction, removeReaction, toggleReaction,
  getReviewComments, getReviewCommentCount, createReviewComment, getReviewComment, updateReviewComment, deleteReviewComment,
  followUser, unfollowUser, isFollowing, getFollowedUserIds, getFollowers, getFollowing,
  getFollowerCount, getFollowingCount, seedDefaultFollows, getFollowStats,
  getPublicReviews, getPublicReviewsCount, getReviewsForMedia, reviewLibraryArt,
  // API apps (Agregarr / external integrations)
  createApiApp, getApiApp, getApiAppByKey, listApiApps, updateApiApp, regenerateApiAppKey, deleteApiApp,
  createServiceUser, getServiceUserByKey, getServiceUserById, getServiceUsersByApp, deleteServiceUser,
  // TMDB per-user connections
  getTmdbConnection, createTmdbConnection, updateTmdbConnectionStatus, updateTmdbConnectionVerified, deleteTmdbConnection, getTmdbConnectionByAccountId,
  // Sync section management
  getSyncEnabledSections, setSyncEnabledSections, getEnabledSectionIds, getLibraryItemCount, deleteLibraryItems,
  // Monitors
  createMonitor, getMonitors, getMonitor, updateMonitor, deleteMonitor, toggleMonitor, getAllEnabledMonitors,
  createCriteria, getCriteria, deleteCriteria, replaceCriteria,
  hasNotified, recordNotification,
  // Raw prepare — used by overseerrShim for ad-hoc queries not worth a dedicated function
  prepare: (sql) => db.prepare(sql),
  // Online backup: VACUUM INTO writes a compact, consistent snapshot without
  // blocking readers. The destination must not already exist.
  close: () => db.close(),
  // Runtime data location (DISKOVARR_DATA_DIR or server/data)
  dataDir, dataPath,
};
