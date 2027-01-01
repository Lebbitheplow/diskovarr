import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createRequestHarness } from './helpers/requestApp.js'

// Watch-history identity beyond the library (issues #43/#44/#45):
// archive on removal, re-keyed titles, review eligibility from history, the
// orphan backfill, manual TMDB matching, and Plex's grouped Tautulli keys.
const h = createRequestHarness()
const { db } = h
const identity = h.nodeRequire('../../server/services/historyIdentity.js')
const tautulli = h.nodeRequire('../../server/services/tautulli.js')

const T = 1_765_000_000
let seq = 0
const play = (over) => ({
  historyId: `h${++seq}`, userId: 'alice', mediaType: 'movie', title: 'Heat', year: 1995,
  watchedAt: T + seq, duration: 6000, percentComplete: 100, watchedStatus: 'complete', source: 'plex', ...over,
})
const addItem = (key, over = {}) => db.prepare(`INSERT INTO library_items
  (rating_key, section_id, title, year, type, tmdb_id, genres, duration, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, over.section || '1', over.title || 'Heat', over.year ?? 1995,
  over.type || 'movie', 'tmdb' in over ? over.tmdb : '949', JSON.stringify(over.genres || ['Crime']), over.duration ?? 10_200_000, over.source || 'plex')

const resetTables = () => {
  for (const t of ['library_items', 'library_item_archive', 'watch_history', 'reviews']) db.prepare(`DELETE FROM ${t}`).run()
}

beforeAll(() => h.start())
afterAll(() => h.stop())
beforeEach(() => { h.reset(); resetTables() })

describe('library archive', () => {
  it('keeps a pruned item’s identity, runtime and features for its history', () => {
    addItem('100')
    addItem('101', { title: 'Other', tmdb: '1' })
    expect(db.pruneLibrarySectionItems('1', ['101'])).toBe(1)
    const ent = identity.resolveEntity('100')
    expect(ent).toMatchObject({ live: false, ratingKey: '100' })
    expect(ent.item).toMatchObject({ title: 'Heat', tmdbId: '949', type: 'movie', genres: ['Crime'], archived: true })
    expect(db.getArchivedItem('100').runtime).toBe(10_200)
  })

  it('resolves a re-keyed title to the live item that replaced it', () => {
    addItem('100')
    db.pruneLibrarySectionItems('1', ['200'].concat([])) // nothing listed but 200 below
    addItem('200')
    expect(identity.resolveEntity('100')).toMatchObject({ live: true, ratingKey: '200' })
  })

  it('treats a removed title played under several keys as one', () => {
    for (const key of ['100', '200']) { addItem(key); db.deleteLibraryItems('1') }
    const ents = ['100', '200'].map(k => identity.resolveEntity(k))
    expect(ents.map(e => e.live)).toEqual([false, false])
    expect(ents[0].ratingKey).toBe(ents[1].ratingKey)
  })

  it('archives on section deletion and keeps a TMDB id a later listing drops', () => {
    addItem('100')
    db.deleteLibraryItems('1')
    expect(identity.resolveEntity('100')?.item.tmdbId).toBe('949')
    addItem('300', { tmdb: '5' })
    db.upsertManyItems([{
      ratingKey: '300', sectionId: '1', title: 'Heat', year: 1995, thumb: null, type: 'movie', genres: [], directors: [], cast: [],
      audienceRating: 0, contentRating: '', addedAt: 0, summary: '', rating: 0, ratingImage: '', audienceRatingImage: '', studio: '', tmdbId: null,
    }])
    expect(db.getLibraryItemByKey('300').tmdbId).toBe('5')
  })
})

describe('review eligibility from history', () => {
  it('judges per title across keys, with unknown completion counting by time played', () => {
    addItem('100')
    db.pruneLibrarySectionItems('1', ['x'])
    addItem('200') // re-added
    db.upsertWatchHistoryBatch([play({ ratingKey: '100', percentComplete: 3, watchedStatus: 'incomplete' })])
    expect(identity.hasWatchedInHistory('alice', 'movie', { tmdbId: 949 })).toBe(false)
    db.upsertWatchHistoryBatch([play({ ratingKey: '100', percentComplete: 95 })])
    expect(identity.hasWatchedInHistory('alice', 'movie', { tmdbId: 949 })).toBe(true)
    expect(identity.hasWatchedInHistory('alice', 'movie', { ratingKey: '200' })).toBe(true)
    expect(identity.hasWatchedInHistory('bob', 'movie', { tmdbId: 949 })).toBe(false)

    db.upsertWatchHistoryBatch([play({ ratingKey: 'gone', percentComplete: null, watchedStatus: null, duration: 500, source: 'jellyfin' })])
    expect(identity.hasWatchedInHistory('alice', 'movie', { ratingKey: 'gone' })).toBe(false)
    db.upsertWatchHistoryBatch([play({ ratingKey: 'gone', percentComplete: null, watchedStatus: null, duration: 700, source: 'jellyfin' })])
    expect(identity.hasWatchedInHistory('alice', 'movie', { ratingKey: 'gone' })).toBe(true)
  })

  it('any episode qualifies a show', () => {
    db.upsertWatchHistoryBatch([play({ ratingKey: 'ep', grandparentRatingKey: 'show', mediaType: 'episode', percentComplete: 1 })])
    expect(identity.hasWatchedInHistory('alice', 'tv', { ratingKey: 'show' })).toBe(true)
  })
})

describe('orphan backfill', () => {
  it('matches by title (and year) against the library, offline', async () => {
    db.setSetting('tmdb_api_key', '')
    addItem('900', { year: 1995 })
    addItem('901', { title: 'Heat', year: 1986, tmdb: '77' })
    db.upsertWatchHistoryBatch([play({ ratingKey: 'old-heat', year: 1995 })])
    const stats = await identity.resolveOrphans()
    expect(stats).toMatchObject({ title: 1 })
    expect(identity.resolveEntity('old-heat')).toMatchObject({ live: true, ratingKey: '900' })
  })

  it('takes a TMDB search result only when it is unambiguous', async () => {
    const tmdb = h.tmdb
    const realFetch = tmdb.tmdbFetchPublic
    const realDetails = tmdb.getItemDetails
    tmdb.tmdbFetchPublic = async (path) => {
      if (path.startsWith('/search/movie?query=Solo')) return { results: [{ id: 1, title: 'Solo', release_date: '2018-05-01' }, { id: 2, title: 'Solo', release_date: '1996-01-01' }] }
      if (path.startsWith('/search/movie?query=Unique')) return { results: [{ id: 3, title: 'Unique', release_date: '2001-01-01' }, { id: 4, title: 'Unique Too' }] }
      if (path === '/movie/3') return { runtime: 100 }
      return null
    }
    tmdb.getItemDetails = async (id) => ({ tmdbId: id, title: 'Unique', year: 2001, genres: ['Drama'], directors: ['D'], cast: ['C'] })
    try {
      db.upsertWatchHistoryBatch([
        play({ ratingKey: 'solo', title: 'Solo', year: null, source: 'jellyfin', percentComplete: null, watchedStatus: null, duration: 3000 }),
        play({ ratingKey: 'uniq', title: 'Unique', year: null, source: 'jellyfin', percentComplete: null, watchedStatus: null, duration: 3000 }),
      ])
      const stats = await identity.resolveOrphans()
      expect(stats).toMatchObject({ tmdb: 1, unmatched: 1 })
      expect(identity.resolveEntity('solo')).toBe(null)
      expect(identity.resolveEntity('uniq').item).toMatchObject({ tmdbId: '3', genres: ['Drama'], archived: true })
      // The removed movie's completion is recovered from TMDB's runtime.
      expect(await identity.fillUnknownRuntimes()).toBe(1)
      expect(db.prepare("SELECT runtime, percent_complete, watched_status FROM watch_history WHERE rating_key = 'uniq'").get())
        .toEqual({ runtime: 6000, percent_complete: 50, watched_status: 'incomplete' })
    } finally {
      tmdb.tmdbFetchPublic = realFetch
      tmdb.getItemDetails = realDetails
    }
  })
})

describe('reviews of titles no longer in the library', () => {
  it('reviews a deleted, watched movie by TMDB id and refuses an unwatched one', async () => {
    addItem('100')
    db.pruneLibrarySectionItems('1', ['x'])
    db.upsertWatchHistoryBatch([play({ ratingKey: '100' })])
    const body = { mediaType: 'movie', tmdbId: 949, title: 'Heat', rating: 4.5, watchedDate: T }
    expect((await h.call('POST', '/api/reviews', { body, user: 'alice' })).status).toBe(200)
    expect((await h.call('POST', '/api/reviews', { body, user: 'bob' })).status).toBe(403)
  })

  it('reviews a removed title the user had only marked as watched', async () => {
    addItem('100')
    db.replaceWatchedBatch('carol', ['100'])
    db.pruneLibrarySectionItems('1', ['x'])
    db.replaceWatchedBatch('carol', [])
    const body = { mediaType: 'movie', tmdbId: 949, title: 'Heat', rating: 4, watchedDate: T }
    expect((await h.call('POST', '/api/reviews', { body, user: 'carol' })).status).toBe(200)
  })

  it('Wrapped keeps a removed show’s year and genres, as one title', () => {
    const wrapped = h.nodeRequire('../../server/services/wrappedStats.js')
    for (const key of ['700', '701']) { addItem(key, { title: 'Old Show', type: 'show', year: 1998, tmdb: '70', genres: ['Western'] }); db.deleteLibraryItems('1') }
    db.upsertWatchHistoryBatch(['700', '701'].map((k, i) => play({
      ratingKey: `ep${i}`, grandparentRatingKey: k, mediaType: 'episode', parentTitle: 'Old Show', title: `Ep ${i}`, year: null,
      watchedAt: Math.floor(new Date(2025, 5, 1 + i).getTime() / 1000),
    })))
    wrapped.computeWrappedYear(2025)
    const payload = JSON.parse(db.prepare("SELECT payload FROM wrapped_stats WHERE year = 2025 AND user_id = 'alice'").get().payload)
    expect(payload.topShows.byPlays).toMatchObject([{ title: 'Old Show', year: 1998, plays: 2 }])
    expect(payload.genres[0].name).toBe('Western')
  })

  it('reviews a no-TMDB title by its rating key (#43) and serves per-title eligibility', async () => {
    addItem('500', { title: 'Tube video', tmdb: null })
    db.upsertWatchHistoryBatch([
      play({ ratingKey: '500', title: 'Tube video', percentComplete: 0, watchedStatus: 'incomplete', duration: 30 }),
      play({ ratingKey: '500', title: 'Tube video', percentComplete: 100 }),
    ])
    const hist = await h.call('GET', '/api/history', { user: 'alice' })
    const rows = hist.data.items.filter(i => i.ratingKey === '500')
    expect(rows).toHaveLength(2)
    // The 0% fragment is reviewable because the title was finished.
    expect(rows.every(r => r.canReview && r.reviewRatingKey === '500' && r.tmdbId === null)).toBe(true)
    const res = await h.call('POST', '/api/reviews', { body: { mediaType: 'movie', ratingKey: '500', title: 'Tube video', rating: 3, watchedDate: T }, user: 'alice' })
    expect(res.status).toBe(200)
    expect(res.data).toMatchObject({ ratingKey: '500', tmdbId: null })
  })

  it('offers a manual TMDB match for an unidentified title, only from your own history', async () => {
    db.upsertWatchHistoryBatch([
      play({ ratingKey: 'mystery', title: 'Mystery', source: 'jellyfin', percentComplete: null, watchedStatus: null }),
      play({ ratingKey: 'barely', title: 'Barely', percentComplete: 5, watchedStatus: 'incomplete', duration: 300 }),
    ])
    const hist = await h.call('GET', '/api/history', { user: 'alice' })
    const byKey = (k) => hist.data.items.find(i => i.ratingKey === k)
    expect(byKey('mystery')).toMatchObject({ matchable: true, matchKey: 'mystery', canReview: true, percentComplete: null })
    // Barely started: linking it would still leave it unreviewable, so no picker.
    expect(byKey('barely')).toMatchObject({ matchable: false, matchKey: null, canReview: false })

    const realDetails = h.tmdb.getItemDetails
    const realFetch = h.tmdb.tmdbFetchPublic
    h.tmdb.getItemDetails = async (id) => ({ tmdbId: id, title: 'The Mystery', year: 2004, genres: [] })
    h.tmdb.tmdbFetchPublic = async () => ({ runtime: 100 })
    try {
      const other = await h.call('POST', '/api/history/match', { body: { ratingKey: 'mystery', mediaType: 'movie', tmdbId: 42 }, user: 'bob' })
      expect(other.status).toBe(404)
      const res = await h.call('POST', '/api/history/match', { body: { ratingKey: 'mystery', mediaType: 'movie', tmdbId: 42 }, user: 'alice' })
      expect(res.status).toBe(200)
      expect(res.data).toMatchObject({ tmdbId: 42, reviewMediaType: 'movie', title: 'The Mystery' })
      const review = await h.call('POST', '/api/reviews', { body: { mediaType: 'movie', tmdbId: 42, title: 'The Mystery', rating: 4, watchedDate: T }, user: 'alice' })
      expect(review.status).toBe(200)
    } finally {
      h.tmdb.getItemDetails = realDetails
      h.tmdb.tmdbFetchPublic = realFetch
    }
  })
})

describe('Plex history keyed on Tautulli groups (#45 on Plex)', () => {
  it('keys a grouped row on reference_id and drops the stale per-resume copies', async () => {
    db.setSetting('tautulli_url', 'http://tautulli.invalid')
    db.setSetting('tautulli_api_key', 'k')
    // What earlier syncs stored while the viewing was being resumed.
    db.upsertWatchHistoryBatch([
      play({ historyId: '39636', ratingKey: 'loki', duration: 967, percentComplete: 36, watchedStatus: 'incomplete' }),
      play({ historyId: '39637', ratingKey: 'loki', duration: 1757, percentComplete: 64, watchedStatus: 'incomplete' }),
    ])
    const urls = []
    h.setResponder((url) => {
      urls.push(url)
      const type = new URL(url).searchParams.get('media_type')
      const data = type === 'movie' ? [{
        id: 39638, row_id: 39638, reference_id: 39636, group_count: 3, group_ids: '39636,39637,39638',
        date: T, duration: 2626, percent_complete: 100, watched_status: 1, rating_key: 'loki', user_id: 'alice', media_type: 'movie',
      }] : []
      return Response.json({ response: { result: 'success', data: { data } } })
    })
    await tautulli.syncWatchHistory()
    expect(urls.every(u => new URL(u).searchParams.get('grouping') === '1')).toBe(true)
    expect(db.prepare("SELECT history_id, duration, percent_complete FROM watch_history WHERE source = 'plex' ORDER BY history_id").all())
      .toEqual([{ history_id: '39636', duration: 2626, percent_complete: 100 }])
  })
})
