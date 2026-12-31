import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// The db module resolves its data dir at import time; point it at a throwaway
// directory BEFORE loading so tests never open the live database.
process.env.DISKOVARR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'diskovarr-test-'))

// Load through Node's CommonJS loader so every module shares the same db
// instance (Vitest's ESM import would create a second transformed copy).
const nodeRequire = createRequire(import.meta.url)
const db = nodeRequire('../server/db/database.js')
const automation = nodeRequire('../server/db/automation.js')
const listSources = nodeRequire('../server/services/listSources/index.js')
const evaluator = nodeRequire('../server/services/deletion/evaluator.js')
const executor = nodeRequire('../server/services/deletion/executor.js')
const deletionService = nodeRequire('../server/services/deletion/index.js')
const tmdbService = nodeRequire('../server/services/tmdb.js')

const NOW = Math.floor(Date.now() / 1000)

function makeItem(overrides = {}) {
  return {
    ratingKey: 'rk1', sectionId: '1', type: 'movie', title: 'Test Movie', year: 2015,
    genres: [], cast: [], directors: [], writers: [], producers: [], countries: [],
    collections: [], labels: [], audienceRating: 0, rating: 0, contentRating: '',
    studio: '', edition: '', duration: 0, videoResolution: null, fileSize: null,
    addedAt: NOW - 100 * 86400, thumb: null, tmdbId: '550',
    summary: '', ratingImage: '', audienceRatingImage: '', leafCount: null, releaseDate: '',
    ...overrides,
  }
}

const baseCtx = { now: NOW, viewStats: {}, watchlistedKeys: new Set(), watchHistoryAvailable: true }

// ── List URL parsing ──────────────────────────────────────────────────────────

describe('parseListUrl', () => {
  it.each([
    ['https://trakt.tv/users/foo/lists/my-list', 'trakt'],
    ['https://trakt.tv/movies/trending', 'trakt'],
    ['https://mdblist.com/lists/user/some-list', 'mdblist'],
    ['https://www.themoviedb.org/list/12345', 'tmdb'],
    ['https://www.imdb.com/chart/top/', 'imdb'],
    ['https://www.imdb.com/list/ls012345678/', 'imdb'],
    ['https://letterboxd.com/user/list/some-list/', 'letterboxd'],
    ['https://anilist.co/user/SomeUser/animelist', 'anilist'],
  ])('parses %s as %s', (url, sourceType) => {
    expect(listSources.parseListUrl(url).sourceType).toBe(sourceType)
  })

  it('rejects unsupported and malformed URLs', () => {
    expect(() => listSources.parseListUrl('https://example.com/list/1')).toThrow(/Unsupported/)
    expect(() => listSources.parseListUrl('not a url')).toThrow(/valid URL/)
    expect(() => listSources.parseListUrl('https://letterboxd.com/film/parasite-2019/')).toThrow(/Unsupported/)
  })
})

// ── Criteria-based lists ──────────────────────────────────────────────────────

describe('criteria list source', () => {
  const criteriaSource = nodeRequire('../server/services/listSources/criteria.js')

  afterEach(() => vi.restoreAllMocks())

  function mockTmdb(routes) {
    return vi.spyOn(tmdbService, 'tmdbFetchPublic').mockImplementation(async (p) => {
      for (const [prefix, payload] of Object.entries(routes)) {
        if (p.startsWith(prefix)) return typeof payload === 'function' ? payload(p) : payload
      }
      return null
    })
  }

  it('builds discover params for genre and runs both media types', async () => {
    const spy = mockTmdb({
      '/discover/movie': { results: [{ id: 1, title: 'Scary Movie', release_date: '2020-01-01', popularity: 9 }], total_pages: 1 },
      '/discover/tv': { results: [{ id: 2, name: 'Scary Show', first_air_date: '2021-01-01', popularity: 5 }], total_pages: 1 },
    })
    const items = await criteriaSource.fetchEntries({
      mediaType: 'all', matchMode: 'ALL',
      criteria: [{ type: 'genre', entityName: 'comedy' }],
    }, { limit: 10 })
    expect(items.map(i => i.title).sort()).toEqual(['Scary Movie', 'Scary Show'])
    expect(spy.mock.calls.some(([p]) => p.startsWith('/discover/movie') && p.includes('with_genres=35'))).toBe(true)
    expect(spy.mock.calls.some(([p]) => p.startsWith('/discover/tv') && p.includes('with_genres=35'))).toBe(true)
  })

  it('intersects discover results with person credits in ALL mode', async () => {
    mockTmdb({
      '/search/person': { results: [{ id: 99 }] },
      '/person/99/combined_credits': {
        cast: [],
        crew: [
          { media_type: 'movie', id: 1, title: 'Match', release_date: '2018-01-01', job: 'Director', popularity: 8 },
          { media_type: 'movie', id: 3, title: 'Other Genre', release_date: '2019-01-01', job: 'Director', popularity: 7 },
        ],
      },
      '/discover/movie': { results: [
        { id: 1, title: 'Match', release_date: '2018-01-01', popularity: 8 },
        { id: 2, title: 'Different Director', release_date: '2020-01-01', popularity: 6 },
      ], total_pages: 1 },
    })
    const items = await criteriaSource.fetchEntries({
      mediaType: 'movie', matchMode: 'ALL',
      criteria: [{ type: 'genre', entityName: 'Horror' }, { type: 'director', entityName: 'Someone' }],
    }, { limit: 10 })
    expect(items.map(i => i.title)).toEqual(['Match'])
  })

  it('network criteria are TV-only: movies yield nothing in ALL mode', async () => {
    mockTmdb({
      '/discover/tv': { results: [{ id: 5, name: 'Netflix Show', first_air_date: '2022-01-01', popularity: 3 }], total_pages: 1 },
    })
    const all = await criteriaSource.fetchEntries({
      mediaType: 'all', matchMode: 'ALL',
      criteria: [{ type: 'network', entityName: 'Netflix' }],
    }, { limit: 10 })
    expect(all.map(i => i.mediaType)).toEqual(['tv'])
  })

  it('ANY mode unions criteria results without duplicates', async () => {
    mockTmdb({
      '/search/collection': { results: [{ id: 7 }] },
      '/collection/7': { parts: [
        { id: 1, title: 'Shared', release_date: '2001-01-01', popularity: 10 },
        { id: 4, title: 'Collection Only', release_date: '2002-01-01', popularity: 2 },
      ] },
      '/discover/movie': { results: [{ id: 1, title: 'Shared', release_date: '2001-01-01', popularity: 10 }], total_pages: 1 },
    })
    const items = await criteriaSource.fetchEntries({
      mediaType: 'movie', matchMode: 'ANY',
      criteria: [{ type: 'genre', entityName: 'Horror' }, { type: 'collection', entityName: 'Some Saga' }],
    }, { limit: 10 })
    expect(items.map(i => i.title).sort()).toEqual(['Collection Only', 'Shared'])
  })

  it('throws clear errors for unknown entities and types', async () => {
    mockTmdb({ '/search/person': { results: [] } })
    await expect(criteriaSource.fetchEntries({
      mediaType: 'movie', matchMode: 'ALL',
      criteria: [{ type: 'cast', entityName: 'Nobody At All' }],
    }, { limit: 5 })).rejects.toThrow(/person not found/)
    await expect(criteriaSource.fetchEntries({
      mediaType: 'movie', matchMode: 'ALL',
      criteria: [{ type: 'bogus', entityName: 'x' }],
    }, { limit: 5 })).rejects.toThrow(/unsupported criterion type/)
  })
})

// ── Evaluator ─────────────────────────────────────────────────────────────────

describe('deletion evaluator', () => {
  it('matches nothing with empty criteria (empty profile must never mean delete-all)', () => {
    const { matches } = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [], exclusions: {} }, [makeItem()], baseCtx)
    expect(matches).toHaveLength(0)
  })

  it('requires ALL criteria to match', () => {
    const items = [makeItem({ audienceRating: 4, videoResolution: '4k' })]
    const both = evaluator.evaluateProfile({
      mediaType: 'movie',
      criteria: [
        { field: 'audience_rating', op: 'lt', value: 5 },
        { field: 'video_resolution', op: 'eq', value: '4k' },
      ],
      exclusions: {},
    }, items, baseCtx)
    expect(both.matches).toHaveLength(1)
    const one = evaluator.evaluateProfile({
      mediaType: 'movie',
      criteria: [
        { field: 'audience_rating', op: 'lt', value: 3 },
        { field: 'video_resolution', op: 'eq', value: '4k' },
      ],
      exclusions: {},
    }, items, baseCtx)
    expect(one.matches).toHaveLength(0)
  })

  it('never matches unrated items on rating thresholds', () => {
    const { matches } = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'audience_rating', op: 'lt', value: 9 }], exclusions: {} },
      [makeItem({ audienceRating: 0 })], baseCtx)
    expect(matches).toHaveLength(0)
  })

  it('treats never-played as matching "not played in X days"', () => {
    const items = [
      makeItem({ ratingKey: 'never' }),
      makeItem({ ratingKey: 'recent' }),
      makeItem({ ratingKey: 'old-play' }),
    ]
    const ctx = {
      ...baseCtx,
      viewStats: {
        recent: { lastPlayedAt: NOW - 2 * 86400, plays: 1 },
        'old-play': { lastPlayedAt: NOW - 400 * 86400, plays: 2 },
      },
    }
    const { matches } = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'last_played_days_ago', op: 'gt', value: 90 }], exclusions: {} },
      items, ctx)
    expect(matches.map(m => m.item.ratingKey).sort()).toEqual(['never', 'old-play'])
  })

  it('honors watchlist, collection, and min-age exclusions', () => {
    const items = [
      makeItem({ ratingKey: 'wl' }),
      makeItem({ ratingKey: 'col', collections: ['Keep Forever'] }),
      makeItem({ ratingKey: 'fresh', addedAt: NOW - 2 * 86400 }),
      makeItem({ ratingKey: 'ok' }),
    ]
    const ctx = { ...baseCtx, watchlistedKeys: new Set(['wl']) }
    const { matches, excluded } = evaluator.evaluateProfile({
      mediaType: 'movie',
      criteria: [{ field: 'year', op: 'eq', value: 2015 }],
      exclusions: { watchlisted: true, collections: ['keep forever'], minAgeDays: 30 },
    }, items, ctx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['ok'])
    expect(excluded).toBe(3)
  })

  it('filters by media type and matches people/list fields case-insensitively', () => {
    const items = [
      makeItem({ ratingKey: 'm', type: 'movie', cast: ['Nicolas Cage'] }),
      makeItem({ ratingKey: 's', type: 'show', cast: ['Nicolas Cage'] }),
    ]
    const { matches } = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'actor', op: 'contains', value: ['nicolas cage'] }], exclusions: {} },
      items, baseCtx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['m'])
  })

  it('never_played treats a title marked as watched as played', () => {
    const profile = { mediaType: 'movie', criteria: [{ field: 'never_played', op: 'eq', value: true }], exclusions: {} }
    const ctx = { ...baseCtx, markedWatchedKeys: new Set(['seen']) }
    const { matches } = evaluator.evaluateProfile(profile, [makeItem({ ratingKey: 'seen' }), makeItem({ ratingKey: 'unseen' })], ctx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['unseen'])
  })

  it('watched_days_ago matches only titles someone watched, and long enough ago', () => {
    const profile = { mediaType: 'movie', criteria: [{ field: 'watched_days_ago', op: 'gt', value: 180 }], exclusions: {} }
    const play = (days) => ({ lastPlayedAt: NOW - days * 86400, plays: 1 })
    const keys = ['never', 'recent', 'old', 'marked-undated', 'marked-old', 'plex-recent', 'rewatched']
    const items = keys.map(ratingKey => makeItem({ ratingKey, title: ratingKey }))
    const ctx = {
      ...baseCtx,
      viewStats: { recent: play(20), old: play(400), 'plex-recent': play(400), rewatched: play(400) },
      // Watched again under another key (re-added, or on another server)
      viewStatsMovieFallback: { 'rewatched|2015': play(10) },
      markedWatchedKeys: new Set(['marked-undated', 'marked-old']),
      // Plex's own record: a play Tautulli missed, and a title marked as watched
      plexViewedAt: new Map([['plex-recent', NOW - 5 * 86400], ['marked-old', NOW - 300 * 86400]]),
    }
    const { matches } = evaluator.evaluateProfile(profile, items, ctx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['old', 'marked-old'])
    expect(matches[0].reasons).toEqual(['last watched 400d ago'])
    expect(evaluator.usesWatchData(profile)).toBe(true)
  })

  it('last_added_days_ago keeps an old show with a recent episode', () => {
    const profile = { mediaType: 'show', criteria: [{ field: 'last_added_days_ago', op: 'gt', value: 90 }], exclusions: {} }
    const day = (n) => NOW - n * 86400
    const items = [
      makeItem({ ratingKey: 'stale', type: 'show', addedAt: day(400), lastEpisodeAddedAt: day(200) }),
      makeItem({ ratingKey: 'running', type: 'show', addedAt: day(400), lastEpisodeAddedAt: day(10) }),
      // Stored date is behind; Plex's own listing wins
      makeItem({ ratingKey: 'behind', type: 'show', addedAt: day(400), lastEpisodeAddedAt: day(200) }),
    ]
    const ctx = { ...baseCtx, newestEpisodeAt: new Map([['behind', day(3)]]) }
    expect(evaluator.evaluateProfile(profile, items, ctx).matches.map(m => m.item.ratingKey)).toEqual(['stale'])
  })

  it('a profile limited to folders skips other storage and keeps titles stored in both', () => {
    const profile = { mediaType: 'movie', criteria: [{ field: 'year', op: 'eq', value: 2015 }], exclusions: {}, locations: ['/mnt/debrid/movies'] }
    const items = ['debrid', 'nas', 'both', 'lookalike', 'unknown'].map(ratingKey => makeItem({ ratingKey }))
    const ctx = { ...baseCtx, files: new Map([
      ['debrid', ['/mnt/debrid/movies/A/a.mkv']],
      ['nas', ['/NAS/Movies/B/b.mkv']],
      ['both', ['/mnt/debrid/movies/C/c.mkv', '/NAS/Movies/C/c.mkv']],
      ['lookalike', ['/mnt/debrid/movies2/D/d.mkv']],
    ]) }
    const { matches, excluded } = evaluator.evaluateProfile(profile, items, ctx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['debrid'])
    expect(excluded).toBe(1)
    // Without file data nothing is deleted on a guess
    expect(evaluator.evaluateProfile(profile, items, baseCtx).matches).toEqual([])
  })

  it('flags profiles that need watch data', () => {
    expect(evaluator.usesWatchData({ criteria: [{ field: 'never_played', op: 'eq', value: true }] })).toBe(true)
    expect(evaluator.usesWatchData({ criteria: [{ field: 'year', op: 'lt', value: 2000 }] })).toBe(false)
  })

  // Regression: history rows keep the rating_key from watch time, so a
  // deleted-then-re-added title (fresh key) must fall back to title-keyed
  // stats instead of looking never-played and getting deleted.
  it('rating_key drift: title fallback stops re-added items matching never_played', () => {
    const ctx = {
      ...baseCtx,
      viewStats: {}, // new rating key → no key-join hit
      viewStatsMovieFallback: { 'test movie|2015': { lastPlayedAt: NOW - 5 * 86400, plays: 3 } },
      viewStatsShowFallback: { 'some show': { lastPlayedAt: NOW - 10 * 86400, plays: 8 } },
    }
    const movie = makeItem({ ratingKey: 'new-key-123' })
    const neverPlayed = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'never_played', op: 'eq', value: true }], exclusions: {} },
      [movie], ctx)
    expect(neverPlayed.matches).toHaveLength(0)
    const stale = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'last_played_days_ago', op: 'gt', value: 30 }], exclusions: {} },
      [movie], ctx)
    expect(stale.matches).toHaveLength(0)

    const show = makeItem({ ratingKey: 'new-key-456', type: 'show', title: 'Some Show' })
    const showStats = evaluator.statsFor(show, ctx)
    expect(showStats.plays).toBe(8)

    // No fallback entry either → still treated as never played (deletable)
    const unknown = makeItem({ ratingKey: 'new-key-789', title: 'Truly Unwatched' })
    const stillMatches = evaluator.evaluateProfile(
      { mediaType: 'movie', criteria: [{ field: 'never_played', op: 'eq', value: true }], exclusions: {} },
      [unknown], ctx)
    expect(stillMatches.matches).toHaveLength(1)
  })

  it('getGlobalViewStats returns key-joined stats plus title fallback maps', () => {
    const tautulliService = nodeRequire('../server/services/tautulli.js')
    db.prepare('DELETE FROM watch_history').run()
    db.upsertWatchHistoryBatch([
      { historyId: 9001, userId: '1', ratingKey: 'old-100', title: 'Test Movie', year: 2015, mediaType: 'movie', watchedAt: NOW - 40 * 86400 },
      { historyId: 9002, userId: '2', ratingKey: 'old-100', title: 'Test Movie', year: 2015, mediaType: 'movie', watchedAt: NOW - 20 * 86400 },
      { historyId: 9003, userId: '1', ratingKey: 'ep-1', grandparentRatingKey: 'show-7', title: 'S1E1', parentTitle: 'Some Show', mediaType: 'episode', watchedAt: NOW - 3 * 86400 },
    ])
    const { byRatingKey, movieFallback, showFallback } = tautulliService.getGlobalViewStats()
    expect(byRatingKey['old-100'].plays).toBe(2)
    expect(movieFallback['test movie|2015'].plays).toBe(2)
    expect(movieFallback['test movie|2015'].lastPlayedAt).toBe(NOW - 20 * 86400)
    expect(byRatingKey['show-7'].plays).toBe(1)
    expect(showFallback['some show'].plays).toBe(1)
    db.prepare('DELETE FROM watch_history').run()
  })

  // Safety: watch-based profiles with no explicit min-age exclusion get a
  // 14-day floor so a freshly added, not-yet-watched title can't be deleted.
  it('applies a default min-age floor to watch-based profiles', () => {
    const watchProfile = { mediaType: 'movie', criteria: [{ field: 'never_played', op: 'eq', value: true }], exclusions: {} }
    const fresh = makeItem({ ratingKey: 'fresh', addedAt: NOW - 10 * 86400 })
    const seasoned = makeItem({ ratingKey: 'seasoned', addedAt: NOW - 40 * 86400 })

    const { matches, excluded } = evaluator.evaluateProfile(watchProfile, [fresh, seasoned], baseCtx)
    expect(matches.map(m => m.item.ratingKey)).toEqual(['seasoned'])
    expect(excluded).toBe(1)

    // An explicit admin value always wins, even a smaller one
    const explicit = { ...watchProfile, exclusions: { minAgeDays: 5 } }
    expect(evaluator.evaluateProfile(explicit, [fresh], baseCtx).matches).toHaveLength(1)

    // Non-watch profiles are unaffected by the floor
    const yearProfile = { mediaType: 'movie', criteria: [{ field: 'year', op: 'eq', value: 2015 }], exclusions: {} }
    expect(evaluator.evaluateProfile(yearProfile, [fresh], baseCtx).matches).toHaveLength(1)
  })
})

// ── Candidate lifecycle ───────────────────────────────────────────────────────

describe('deletion candidates', () => {
  let profileId
  beforeEach(() => {
    profileId = automation.createDeletionProfile({ name: `p-${Math.random()}`, criteria: [{ field: 'year', op: 'lt', value: 2000 }] })
  })

  it('preserves terminal status on re-match and keeps history through pruning', () => {
    automation.upsertCandidate({ profileId, ratingKey: 'a', title: 'A', mediaType: 'movie', status: 'matched' })
    const candidate = automation.getCandidates({ profileId })[0]
    automation.setCandidateStatus(candidate.id, 'deleted', { deleteMethod: 'radarr' })
    // A later run still matching the (now deleted) key must not resurrect it
    automation.upsertCandidate({ profileId, ratingKey: 'a', title: 'A', mediaType: 'movie', status: 'matched' })
    expect(automation.getCandidateById(candidate.id).status).toBe('deleted')
    // Pruning open candidates never removes history rows
    automation.upsertCandidate({ profileId, ratingKey: 'b', title: 'B', mediaType: 'movie', status: 'matched' })
    const pruned = automation.pruneStaleCandidates(profileId, [])
    expect(pruned).toBe(1)
    expect(automation.getCandidateById(candidate.id).status).toBe('deleted')
  })

  it('retries a failed deletion with its old grace anchor, but not forever', () => {
    const upsert = () => automation.upsertCandidate({ profileId, ratingKey: 'f', title: 'F', mediaType: 'movie', status: 'matched' })
    upsert()
    const { id } = automation.getCandidates({ profileId })[0]
    db.prepare('UPDATE deletion_candidates SET first_matched_at = 5 WHERE id = ?').run(id)
    for (let i = 0; i < 5; i++) {
      upsert()
      expect(automation.getCandidateById(id)).toMatchObject({ status: 'matched', firstMatchedAt: 5 })
      automation.setCandidateStatus(id, 'failed', { error: 'Riven unreachable' })
    }
    upsert()
    expect(automation.getCandidateById(id).status).toBe('failed')
  })

  it('anchors the grace period at first match', () => {
    automation.upsertCandidate({ profileId, ratingKey: 'g', title: 'G', mediaType: 'movie', status: 'matched' })
    const first = automation.getCandidates({ profileId })[0].firstMatchedAt
    automation.upsertCandidate({ profileId, ratingKey: 'g', title: 'G', mediaType: 'movie', status: 'matched' })
    expect(automation.getCandidates({ profileId })[0].firstMatchedAt).toBe(first)
  })
})

// ── Executor tier selection ───────────────────────────────────────────────────

describe('deletion executor', () => {
  const realFetch = global.fetch
  let calls

  beforeEach(() => {
    calls = []
    db.setSetting('radarr_enabled', '1')
    db.setSetting('radarr_url', 'http://radarr.test')
    db.setSetting('radarr_api_key', 'rk')
    db.setSetting('sonarr_enabled', '0')
    db.setSetting('riven_enabled', '0')
    db.setSetting('plex_url', 'http://plex.test')
    db.setSetting('plex_token', 'pt')
  })

  afterEach(() => {
    global.fetch = realFetch
    vi.restoreAllMocks()
  })

  function mockFetch(handler) {
    global.fetch = vi.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET' })
      const result = handler(String(url), opts.method || 'GET')
      if (result === undefined) return { ok: true, status: 200, text: async () => '[]', json: async () => [] }
      return result
    })
  }

  it('deletes via Radarr when the movie is managed there', async () => {
    mockFetch((url) => {
      if (url.includes('/api/v3/movie?tmdbId=550')) {
        return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 42 }]) }
      }
      return undefined
    })
    const item = makeItem({ ratingKey: 'rad1' })
    db.upsertManyItems([{ ...item, sectionId: '1' }])
    const { method } = await executor.deleteItem(item, { arrImportExclusion: true })
    expect(method).toBe('radarr')
    expect(calls.some(c => c.method === 'DELETE' && c.url.includes('/api/v3/movie/42') && c.url.includes('addImportExclusion=true'))).toBe(true)
    // Never touched Plex's delete endpoint
    expect(calls.some(c => c.method === 'DELETE' && c.url.includes('/library/metadata'))).toBe(false)
    // Cached library row is gone
    expect(db.getLibraryItemByKey('rad1')).toBeNull()
  })

  it('falls back to Plex when Radarr does not manage the movie', async () => {
    mockFetch((url) => {
      if (url.includes('/api/v3/movie?tmdbId=550')) {
        return { ok: true, status: 200, text: async () => '[]' }
      }
      return undefined
    })
    const { method } = await executor.deleteItem(makeItem({ ratingKey: 'plex1' }), { arrImportExclusion: true })
    expect(method).toBe('plex')
    expect(calls.some(c => c.method === 'DELETE' && c.url.includes('/library/metadata/plex1'))).toBe(true)
  })

  it('surfaces an actionable error when Plex blocks deletion', async () => {
    db.setSetting('radarr_enabled', '0')
    mockFetch((url, method) => {
      if (method === 'DELETE' && url.includes('/library/metadata')) {
        return { ok: false, status: 403, text: async () => '' }
      }
      return undefined
    })
    await expect(executor.deleteItem(makeItem(), { arrImportExclusion: false }))
      .rejects.toThrow(/Allow media deletion/)
  })

  it('cleans up Riven and old requests after deletion', async () => {
    db.setSetting('radarr_enabled', '0')
    db.setSetting('riven_enabled', '1')
    db.setSetting('riven_api_key', 'riven-key')
    db.setSetting('riven_url', 'http://riven.test')
    vi.spyOn(tmdbService, 'tmdbFetchPublic').mockResolvedValue({ imdb_id: 'tt0137523' })

    // Seed an approved request + a list item that both reference the title
    db.addDiscoverRequestWithStatus('autorequest', 550, 'movie', 'Test Movie', 'riven', 1, 'approved', null, null)
    const listId = automation.createListSource({ name: 'l1', sourceType: 'imdb', url: 'https://www.imdb.com/chart/top/' })
    automation.upsertListItem({ listId, tmdbId: 550, mediaType: 'movie', title: 'Test Movie', status: 'requested' })

    mockFetch((url) => {
      const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body })
      if (url.includes('/items/550?use_tmdb_id=true')) return json({ id: 'movie_tmdb550', type: 'Movie', title: 'Test Movie', folder: 'Test.Movie.1999.1080p' })
      if (url.includes('/settings/get/downloaders')) return json({ downloaders: { all_debrid: { enabled: true, api_key: 'ad-key' } } })
      if (url.includes('/magnet/status')) return json({ status: 'success', data: { magnets: [{ id: 7, filename: 'Test.Movie.1999.1080p' }, { id: 8, filename: 'Other.Movie' }] } })
      if (url.includes('/magnet/delete')) return json({ status: 'success', data: { message: 'Magnet was successfully deleted' } })
      return undefined
    })

    const { method, notes } = await executor.deleteItem(makeItem({ ratingKey: 'riv1' }), { arrImportExclusion: false })
    expect(method).toBe('plex')
    expect(calls.some(c => c.method === 'DELETE' && c.url.includes('/items/remove?ids=movie_tmdb550'))).toBe(true)
    // Riven leaves the torrent in the debrid account — only the matching one goes
    expect(calls.filter(c => c.url.includes('/magnet/delete'))).toHaveLength(1)
    expect(notes).toContain('alldebrid: deleted 1 torrent(s)')
    // Old request rows removed → DUMB pull mode can't re-request it
    const remaining = db.prepare('SELECT COUNT(*) AS c FROM discover_requests WHERE tmdb_id = 550').get()
    expect(remaining.c).toBe(0)
    // List item flagged so list sync skips it forever
    expect(automation.getListItems(listId)[0].status).toBe('deleted')
  })

  it('counts a Riven removal as the delete when Plex refuses', async () => {
    db.setSetting('radarr_enabled', '0')
    db.setSetting('riven_enabled', '1')
    db.setSetting('riven_api_key', 'riven-key')
    db.setSetting('riven_url', 'http://riven.test')
    mockFetch((url, method) => {
      const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body })
      if (method === 'DELETE' && url.includes('/library/metadata')) return { ok: false, status: 403, text: async () => '' }
      if (url.includes('/items/550?use_tmdb_id=true')) return json({ id: 'movie_tmdb550', type: 'Movie', title: 'Test Movie' })
      if (url.includes('/settings/get/downloaders')) return json({ downloaders: {} })
      return undefined
    })
    const { method, notes } = await executor.deleteItem(makeItem({ ratingKey: 'riv2' }), { arrImportExclusion: false })
    expect(method).toBe('riven')
    expect(notes.some(n => /Allow media deletion/.test(n))).toBe(true)
  })
})

describe('deletion executor — Jellyfin items', () => {
  const realFetch = global.fetch
  let calls
  const jfItem = (overrides = {}) => makeItem({ ratingKey: 'guid-1', sectionId: 'jf_f', source: 'jellyfin', ...overrides })

  beforeEach(() => {
    calls = []
    db.setSetting('radarr_enabled', '0')
    db.setSetting('sonarr_enabled', '0')
    db.setSetting('riven_enabled', '0')
    db.setSetting('jellyfin_url', 'http://jellyfin.test:8096')
    db.setSetting('jellyfin_api_key', 'admin-key')
    db.setSetting('jellyfin_enabled', '1')
    global.fetch = vi.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET' })
      return { ok: true, status: 200, text: async () => '', json: async () => null }
    })
  })
  afterEach(() => { global.fetch = realFetch; vi.restoreAllMocks() })

  it('deletes via Jellyfin when no arr manages the item, never touching Plex', async () => {
    db.upsertManyItems([{ ...jfItem(), sectionId: 'jf_f' }])
    const { method } = await executor.deleteItem(jfItem(), { arrImportExclusion: false })
    expect(method).toBe('jellyfin')
    expect(calls).toEqual([{ url: 'http://jellyfin.test:8096/Items/guid-1', method: 'DELETE' }])
    expect(db.getLibraryItemByKey('guid-1')).toBeNull()
  })

  it('prefers Radarr for Jellyfin movies too', async () => {
    db.setSetting('radarr_enabled', '1'); db.setSetting('radarr_url', 'http://radarr.test'); db.setSetting('radarr_api_key', 'rk')
    global.fetch = vi.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET' })
      if (String(url).includes('/api/v3/movie?tmdbId=550')) return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 7 }]) }
      return { ok: true, status: 200, text: async () => '' }
    })
    const { method } = await executor.deleteItem(jfItem({ ratingKey: 'guid-2' }), { arrImportExclusion: false })
    expect(method).toBe('radarr')
    expect(calls.some(c => c.url.includes('/Items/guid-2'))).toBe(false)
  })

  it('refuses when Jellyfin is disabled and no arr applies; surfaces permission errors', async () => {
    db.setSetting('jellyfin_enabled', '0')
    await expect(executor.deleteItem(jfItem(), {})).rejects.toThrow(/Jellyfin is not enabled/)
    expect(calls).toEqual([])
    db.setSetting('jellyfin_enabled', '1')
    global.fetch = vi.fn(async () => ({ ok: false, status: 403, text: async () => '' }))
    await expect(executor.deleteItem(jfItem(), {})).rejects.toThrow(/Allow media deletion/)
  })

  it('refreshAndEmptyTrash triggers one Jellyfin library refresh for jf_ sections', async () => {
    await executor.refreshAndEmptyTrash([{ sectionId: 'jf_a', ratingKey: 'a' }, { sectionId: 'jf_b', ratingKey: 'b' }])
    expect(calls).toEqual([{ url: 'http://jellyfin.test:8096/Library/Refresh', method: 'POST' }])
  })

  it('previewProfile includes Jellyfin items only while Jellyfin is enabled', async () => {
    db.setSyncEnabledSections([{ id: 'jf_f', enabled: true }])
    db.upsertManyItems([{ ...jfItem({ ratingKey: 'guid-p', year: 1990 }), sectionId: 'jf_f' }])
    const profile = { name: 'old', mode: 'dry_run', criteria: [{ field: 'year', op: 'lt', value: 2000 }], match: 'all' }
    expect((await deletionService.previewProfile(profile)).matches.map(m => m.ratingKey)).toContain('guid-p')
    db.setSetting('jellyfin_enabled', '0')
    expect((await deletionService.previewProfile(profile)).matches.map(m => m.ratingKey)).not.toContain('guid-p')
    db.setSetting('jellyfin_enabled', '1')
    db.setSyncEnabledSections([])
  })

  // JF-22: an unlisted Jellyfin folder is synced (default-enabled), so it is a candidate too
  it('previewProfile follows the ingestion rules for folders never toggled (dry run)', async () => {
    db.setSyncEnabledSections([{ id: '1', enabled: true }, { id: '2', enabled: true }])
    db.upsertManyItems([
      { ...jfItem({ ratingKey: 'guid-new', year: 1990 }), sectionId: 'jf_new' },
      { ...jfItem({ ratingKey: 'guid-off', year: 1990 }), sectionId: 'jf_off' },
    ])
    const profile = { name: 'old', mode: 'dry_run', criteria: [{ field: 'year', op: 'lt', value: 2000 }], match: 'all' }
    const matched = async () => (await deletionService.previewProfile(profile)).matches.map(m => m.ratingKey)
    expect(await matched()).toContain('guid-new')
    expect(await matched()).toContain('guid-off')
    // Explicitly disabled in Synced Libraries → out, the same as ingestion skips it
    db.setSyncEnabledSections([{ id: '1', enabled: true }, { id: '2', enabled: true }, { id: 'jf_off', enabled: false }])
    expect(await matched()).toContain('guid-new')
    expect(await matched()).not.toContain('guid-off')
    expect(calls).toEqual([]) // preview never deletes
    db.setSyncEnabledSections([])
  })
})

// ── runProfiles safety ────────────────────────────────────────────────────────

describe('deletion runProfiles', () => {
  const realFetch = global.fetch
  afterEach(() => { global.fetch = realFetch })

  it('no-ops when no profiles exist', async () => {
    db.prepare('DELETE FROM deletion_profiles').run()
    const result = await deletionService.runProfiles()
    expect(result.skipped).toBe(true)
  })

  it('dry-run records matches without any network calls', async () => {
    db.prepare('DELETE FROM deletion_profiles').run()
    db.prepare('DELETE FROM library_items').run()
    db.upsertManyItems([makeItem({ ratingKey: 'dry1', year: 1990, sectionId: '1' })])
    const profileId = automation.createDeletionProfile({
      name: 'dry', mode: 'dry_run', criteria: [{ field: 'year', op: 'lt', value: 2000 }],
    })
    global.fetch = vi.fn(() => { throw new Error('dry run must not call the network') })
    await deletionService.runProfiles()
    const candidates = automation.getCandidates({ profileId })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].status).toBe('matched')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('skips watch-data profiles when no watch history has synced', async () => {
    db.prepare('DELETE FROM deletion_profiles').run()
    db.prepare('DELETE FROM watch_history').run()
    db.upsertManyItems([makeItem({ ratingKey: 'wh1', sectionId: '1' })])
    const profileId = automation.createDeletionProfile({
      name: 'watch-guard', mode: 'dry_run',
      criteria: [{ field: 'never_played', op: 'eq', value: true }],
    })
    const result = await deletionService.runProfiles()
    expect(result[profileId].error).toMatch(/watch history/)
    expect(automation.getCandidates({ profileId })).toHaveLength(0)
  })
})

// ── Approval re-check ─────────────────────────────────────────────────────────
// A review can wait days; approving must re-evaluate current conditions
// (watchlists, exclusions, criteria, profile state) before deleting anything.
// The executor is mocked — nothing here can reach a real server.

describe('deletion approval re-evaluates current conditions', () => {
  let deleteSpy

  beforeEach(() => {
    deleteSpy = vi.spyOn(executor, 'deleteItem').mockResolvedValue({ method: 'radarr', notes: [] })
    vi.spyOn(executor, 'refreshAndEmptyTrash').mockResolvedValue([])
  })
  afterEach(() => vi.restoreAllMocks())

  function queue(ratingKey, profileFields = {}) {
    db.upsertManyItems([makeItem({ ratingKey, year: 1990, sectionId: '1' })])
    const profileId = automation.createDeletionProfile({
      name: `review-${ratingKey}`, mode: 'review',
      criteria: [{ field: 'year', op: 'lt', value: 2000 }], ...profileFields,
    })
    automation.upsertCandidate({ profileId, ratingKey, title: 'T', mediaType: 'movie', status: 'pending_review' })
    return { profileId, id: automation.getCandidates({ profileId })[0].id }
  }

  it('deletes a candidate that still qualifies', async () => {
    const { id } = queue('re-ok')
    const result = await deletionService.executeCandidates([id])
    expect(result).toMatchObject({ deleted: 1, skipped: 0, failed: 0 })
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(automation.getCandidateById(id).status).toBe('deleted')
  })

  it('skips an item watchlisted since it was queued and records why', async () => {
    const { id } = queue('re-watchlisted')
    db.addToWatchlistDb('some-user', 're-watchlisted')
    const result = await deletionService.executeCandidates([id])
    expect(result).toMatchObject({ deleted: 0, skipped: 1 })
    expect(deleteSpy).not.toHaveBeenCalled()
    const row = automation.getCandidateById(id)
    expect(row.status).toBe('dismissed')
    expect(row.details.error).toMatch(/watchlist/)
    db.removeFromWatchlistDb('some-user', 're-watchlisted')
  })

  it('skips when the profile was disabled, switched to dry-run, or no longer matches', async () => {
    const disabled = queue('re-disabled')
    automation.updateDeletionProfile(disabled.profileId, { enabled: false })
    const dry = queue('re-dry')
    automation.updateDeletionProfile(dry.profileId, { mode: 'dry_run' })
    const edited = queue('re-edited')
    automation.updateDeletionProfile(edited.profileId, { criteria: [{ field: 'year', op: 'lt', value: 1980 }] })
    const result = await deletionService.executeCandidates([disabled.id, dry.id, edited.id])
    expect(result.skipped).toBe(3)
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(result.skippedItems.map(s => s.reason)).toEqual([
      'profile is disabled', 'profile is in dry-run mode', 'no longer matches the profile criteria',
    ])
  })

  it('never executes history rows (dismissed by an admin, failed, deleted)', async () => {
    const { id } = queue('re-dismissed')
    automation.setCandidateStatus(id, 'dismissed')
    const result = await deletionService.executeCandidates([id])
    expect(result).toMatchObject({ deleted: 0, skipped: 0, failed: 0 })
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('re-queues a skipped item for a fresh review once it matches again, but not an admin dismissal', async () => {
    const skipped = queue('re-requeue')
    const dismissed = queue('re-keep-dismissed')
    db.prepare('DELETE FROM deletion_profiles WHERE id NOT IN (?, ?)').run(skipped.profileId, dismissed.profileId)
    db.prepare('UPDATE deletion_candidates SET first_matched_at = 1 WHERE id = ?').run(skipped.id)
    automation.setCandidateStatus(dismissed.id, 'dismissed')
    db.addToWatchlistDb('some-user', 're-requeue')
    await deletionService.executeCandidates([skipped.id])
    expect(automation.getCandidateById(skipped.id).status).toBe('dismissed')

    // Still protected: the next run leaves it dismissed
    await deletionService.runProfiles()
    expect(automation.getCandidateById(skipped.id).status).toBe('dismissed')

    // Protection gone: it's back in the queue with a new grace anchor
    db.removeFromWatchlistDb('some-user', 're-requeue')
    await deletionService.runProfiles()
    const reopened = automation.getCandidateById(skipped.id)
    expect(reopened.status).toBe('pending_review')
    expect(reopened.firstMatchedAt).toBeGreaterThan(1)
    expect(automation.getCandidateById(dismissed.id).status).toBe('dismissed')
    expect(deleteSpy).not.toHaveBeenCalled()
  })
})
