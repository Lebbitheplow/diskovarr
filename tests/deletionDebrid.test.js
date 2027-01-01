import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

process.env.DISKOVARR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'diskovarr-test-'))

const nodeRequire = createRequire(import.meta.url)
const db = nodeRequire('../server/db/database.js')
const automation = nodeRequire('../server/db/automation.js')
const deletionService = nodeRequire('../server/services/deletion/index.js')
const rivenIndex = nodeRequire('../server/services/deletion/rivenIndex.js')
const plexCleanup = nodeRequire('../server/services/deletion/plexCleanup.js')
const pendingTorrents = nodeRequire('../server/services/deletion/pendingTorrents.js')
const schedule = nodeRequire('../server/services/deletion/schedule.js')
const executor = nodeRequire('../server/services/deletion/executor.js')
const plexService = nodeRequire('../server/services/plex.js')
const rivenClient = nodeRequire('../server/services/rivenClient.js')

const NOW = Math.floor(Date.now() / 1000)
const OLD = NOW - 200 * 86400
const LIB = '/mnt/debrid/library'          // as Riven sees it
const PLEX_LIB = `/host${LIB}`             // as Plex sees it
const NAS = '/NAS/Movies'

// ── A small fake of Plex, Riven, AllDebrid and Radarr ────────────────────────

let world
let calls
const realFetch = global.fetch

const movie = (n, over = {}) => ({
  key: `m${n}`, tmdb: 1000 + n, title: `Movie ${n}`, dir: `movies/Movie ${n} (2000) {imdb-tt${n}}`, torrents: [`Torrent.${n}`], ...over,
})

function setup({ movies = [], shows = [], magnets, plexOnly = [] }) {
  world = {
    riven: new Map(), plex: [], episodes: [], magnets: [], down: new Set(), failMagnetDelete: false,
    playing: [], trash: { movie: [], show: [] }, rescans: 0, emptied: 0,
  }
  const names = new Set()
  for (const m of movies) {
    world.riven.set(`movie_${m.key}`, {
      id: `movie_${m.key}`, type: 'Movie', title: m.title, tmdb_id: String(m.rivenTmdb || m.tmdb),
      folder: m.torrents[0], symlink_path: `${LIB}/${m.dir}/file.mkv`,
    })
    m.torrents.forEach(t => names.add(t))
    world.plex.push({ ratingKey: m.key, files: [`${PLEX_LIB}/${m.dir}/file.mkv`, ...(m.extraFiles || [])] })
  }
  for (const s of shows) {
    world.riven.set(`show_${s.key}`, {
      id: `show_${s.key}`, type: 'Show', title: s.title, tmdb_id: String(s.tmdb), tvdb_id: '77',
      seasons: [{ id: 's', episodes: s.torrents.map((folder, i) => ({ id: `e${i}`, folder, symlink_path: `${LIB}/${s.dir}/Season 01/e${i}.mkv` })) }],
    })
    s.torrents.forEach(t => names.add(t))
    s.torrents.forEach((_, i) => world.episodes.push({
      ratingKey: `${s.key}e${i}`, grandparentRatingKey: s.key, addedAt: (s.episodeAddedAt || [])[i] || OLD,
      files: [`${PLEX_LIB}/${s.dir}/Season 01/e${i}.mkv`],
    }))
  }
  world.plex.push(...plexOnly)
  world.magnets = (magnets || [...names]).map((filename, i) => ({ id: i + 1, filename }))

  db.upsertManyItems([
    ...movies.map(m => libraryRow(m, 'movie')),
    ...plexOnly.map(p => libraryRow({ key: p.ratingKey, tmdb: p.tmdb, title: p.title }, 'movie')),
    ...shows.map(s => libraryRow(s, 'show')),
  ])
}

const libraryRow = (m, type) => ({
  ratingKey: m.key, sectionId: type === 'show' ? '2' : '1', type, title: m.title, year: 2000, tmdbId: String(m.tmdb), addedAt: OLD,
  genres: [], cast: [], directors: [], writers: [], producers: [], countries: [], collections: [], labels: [],
  audienceRating: 0, rating: 0, contentRating: '', studio: '', edition: '', duration: 0, videoResolution: null, fileSize: null,
  thumb: null, summary: '', ratingImage: '', audienceRatingImage: '', leafCount: null, releaseDate: '',
})

const media = (files) => [{ Part: files.map(file => ({ file })) }]

function respond(url, method) {
  const u = new URL(url)
  const q = u.searchParams
  if (world.down.has(u.hostname)) return [503, {}]
  if (u.hostname === 'plex.test') {
    const page = (rows) => {
      const start = Number(q.get('X-Plex-Container-Start') || 0)
      const size = Number(q.get('X-Plex-Container-Size') || 1000)
      return [200, { MediaContainer: { totalSize: rows.length, Metadata: rows.slice(start, start + size) } }]
    }
    if (u.pathname === '/library/sections') {
      return [200, { MediaContainer: { Directory: [
        { key: '1', type: 'movie', title: 'Movies', Location: [{ path: `${PLEX_LIB}/movies` }, { path: NAS }] },
        { key: '2', type: 'show', title: 'TV', Location: [{ path: `${PLEX_LIB}/shows` }] },
      ] } }]
    }
    if (u.pathname === '/status/sessions/history/all') return world.noHistory ? [500, {}] : [200, { MediaContainer: { Metadata: world.views || [] } }]
    if (u.pathname === '/status/sessions') return [200, { MediaContainer: { Metadata: world.playing.map(ratingKey => ({ type: 'movie', ratingKey })) } }]
    if (u.pathname.endsWith('/refresh')) { world.rescans++; world.onRescan?.(); return [200, {}] }
    if (u.pathname.endsWith('/emptyTrash')) { world.emptied++; world.plex = world.plex.filter(p => !p.deletedAt); return [200, {}] }
    if (/\/sections\/\d+\/all$/.test(u.pathname)) {
      const show = q.get('type') === '4'
      if (q.get('trash')) return page(show ? world.trash.show : [...world.plex.filter(p => p.deletedAt), ...world.trash.movie])
      const rows = show ? world.episodes : world.plex
      return page(rows.map(r => ({ ...r, Media: media(r.files) })))
    }
    const meta = u.pathname.match(/^\/library\/metadata\/([^/]+)$/)
    if (meta) {
      const found = world.plex.filter(p => meta[1].split(',').includes(p.ratingKey))
      return found.length ? [200, { MediaContainer: { Metadata: found } }] : [404, {}]
    }
  }
  if (u.hostname === 'riven.test') {
    const p = u.pathname.replace('/api/v1', '')
    if (p === '/settings/get/symlink') return [200, { symlink: { library_path: LIB } }]
    if (p === '/settings/get/downloaders') return [200, { downloaders: { all_debrid: { enabled: true, api_key: 'ad' } } }]
    if (p === '/items') {
      const items = [...world.riven.values()].filter(i => i.type.toLowerCase() === q.get('type')).map(i => ({ id: i.id }))
      return [200, { items, total_items: items.length, total_pages: 1 }]
    }
    if (p === '/items/remove') {
      // Riven must not be able to pick the request up again after this point
      world.requestsAtRemoval = db.prepare('SELECT COUNT(*) AS c FROM discover_requests').get().c
      world.riven.delete(q.get('ids'))
      return [200, {}]
    }
    const item = world.riven.get(decodeURIComponent(p.replace('/items/', '')))
    return item ? [200, item] : [404, { detail: 'Item not found' }]
  }
  if (u.hostname === 'api.alldebrid.com') {
    if (u.pathname.endsWith('/magnet/status')) return [200, { status: 'success', data: { magnets: world.magnets } }]
    if (u.pathname.endsWith('/magnet/delete')) return world.failMagnetDelete ? [500, {}] : [200, { status: 'success', data: {} }]
  }
  throw new Error(`unexpected request: ${method} ${url}`)
}

beforeEach(() => {
  calls = []
  for (const table of ['deletion_profiles', 'library_items', 'watch_history', 'watchlist', 'user_watched', 'user_ratings', 'reviews', 'library_item_archive', 'discover_requests']) db.prepare(`DELETE FROM ${table}`).run()
  for (const [k, v] of Object.entries({
    plex_url: 'http://plex.test', plex_token: 't', riven_enabled: '1', riven_url: 'http://riven.test', riven_api_key: 'k',
    radarr_enabled: '1', radarr_url: 'http://radarr.test', radarr_api_key: 'r', sonarr_enabled: '1', sonarr_url: 'http://sonarr.test', sonarr_api_key: 's',
    deletion_pending_trash: '[]', deletion_pending_torrents: '[]', deletion_last_nightly: '', deletion_run_hour: '3',
  })) db.setSetting(k, v)
  // Any play makes watch criteria usable
  db.prepare("INSERT INTO watch_history (history_id, user_id, rating_key, title, year, media_type, watched_at) VALUES ('h1', 'u', 'other', 'Something Else', 1990, 'movie', ?)").run(NOW)
  rivenIndex._reset()
  vi.spyOn(plexService, 'syncAllUserWatchlists').mockResolvedValue()
  vi.spyOn(executor, 'refreshAndEmptyTrash').mockResolvedValue([])
  global.fetch = vi.fn(async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body })
    const [status, body] = respond(String(url), opts.method || 'GET')
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }
  })
})
afterEach(() => { global.fetch = realFetch; vi.restoreAllMocks() })

const createProfile = (over = {}) => automation.createDeletionProfile({
  name: 'debrid', mode: 'auto', mediaType: 'movie', gracePeriodDays: 0, maxDeletionsPerRun: 50,
  criteria: [{ field: 'last_added_days_ago', op: 'gt', value: 90 }, { field: 'never_played', op: 'eq', value: true }],
  exclusions: { watchlisted: true, debridSlotsOnly: true }, locations: [`${PLEX_LIB}/movies`], ...over,
})
const deletedMagnets = () => calls.filter(c => c.url.includes('/magnet/delete'))
  .map(c => world.magnets.find(m => String(m.id) === new URLSearchParams(c.body).get('id')).filename)
const writes = () => calls.filter(c => c.method !== 'GET')
const inLibrary = (key) => !!db.getLibraryItemByKey(key)

describe('titles watched long ago', () => {
  const watchedProfile = () => createProfile({
    name: 'watched', criteria: [{ field: 'last_added_days_ago', op: 'gt', value: 90 }, { field: 'watched_days_ago', op: 'gt', value: 180 }],
  })
  const DAY = 86400
  const played = (n, daysAgo) => db.prepare(`INSERT INTO watch_history (history_id, user_id, rating_key, title, year, media_type, watched_at, duration, percent_complete, watched_status)
    VALUES (?, 'u', ?, ?, 2000, 'movie', ?, 6000, 100, 'complete')`).run(`w${n}`, `m${n}`, `Movie ${n}`, NOW - daysAgo * DAY)

  it('deletes them, and keeps their plays, watched marks, ratings and reviews', async () => {
    setup({ movies: [movie(1), movie(2), movie(3), movie(4)] })
    played(1, 190); played(2, 30); played(4, 190)
    world.views = [{ type: 'movie', ratingKey: 'm4', viewedAt: NOW - 2 * DAY }] // Tautulli missed this one
    db.replaceWatchedBatch('u', ['m1', 'm2'])
    db.replaceUserRatings('u', [{ ratingKey: 'm1', userRating: 9 }], 'plex')
    db.createReview({ userId: 'u', mediaType: 'movie', tmdbId: 1001, ratingKey: null, title: 'Movie 1', year: 2000, rating: 4.5, reviewText: '', spoiler: false, rewatch: false, watchedDate: NOW })
    const id = watchedProfile()

    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 1, deleted: 1 })
    expect(['m1', 'm2', 'm3', 'm4'].map(inLibrary)).toEqual([false, true, true, true])

    // The next sync no longer hears about the title from Plex
    db.replaceWatchedBatch('u', ['m2'])
    db.replaceUserRatings('u', [], 'plex')
    expect(db.prepare("SELECT COUNT(*) c FROM watch_history WHERE rating_key = 'm1'").get().c).toBe(1)
    expect([...db.getWatchedKeysFromDb('u')].sort()).toEqual(['m1', 'm2'])
    expect(db.getUserRatingsFromDb('u').get('m1')).toBe(9)
    expect(db.getReview('u', 'movie', 1001).rating).toBe(4.5)
    expect(db.getWatchedTmdbKeys('u').has('1001:movie')).toBe(true)

    // Added again under a new key: still watched, and not deleted again at once
    db.upsertManyItems([{ ...libraryRow({ ...movie(1), key: 'm9' }, 'movie'), addedAt: NOW }])
    expect(db.getWatchedKeysFromDb('u').has('m9')).toBe(true)
    expect(db.getWatchedKeysFromDb('someone-else').has('m9')).toBe(false)
  })

  it('a mark on a title still in the library is cleared when Plex no longer reports it', () => {
    setup({ movies: [movie(1)] })
    db.replaceWatchedBatch('u', ['m1'])
    db.replaceWatchedBatch('u', [])
    expect(db.getWatchedKeysFromDb('u').size).toBe(0)
  })

  it('deletes nothing while Plex cannot say when titles were viewed', async () => {
    setup({ movies: [movie(1)] })
    played(1, 400)
    world.noHistory = true
    const id = watchedProfile()
    expect((await deletionService.runProfiles())[id].error).toMatch(/could not read library data/)
    expect(inLibrary('m1')).toBe(true)
  })
})

describe('nightly debrid cleanup', () => {
  it('tells the admins which deleted titles Plex still has files for', async () => {
    setup({ movies: [movie(1)] })
    executor.refreshAndEmptyTrash.mockResolvedValue([{ sectionId: '1', status: 'emptied', missing: 3, remaining: 1, remainingTitles: ['Movie 1'] }])
    const notices = vi.spyOn(db, 'createOrBundleNotification').mockReturnValue(1)
    vi.spyOn(db, 'getPrivilegedUserIds').mockReturnValue(['admin'])
    createProfile()
    await deletionService.runProfiles()
    await vi.waitFor(() => expect(notices.mock.calls.map(([n]) => n.title)).toContain('Deleted titles still in Plex'))
    expect(notices.mock.calls.find(([n]) => n.title === 'Deleted titles still in Plex')[0].body).toMatch(/^Movie 1: /)
  })

  it('removes an old unwatched movie from Riven and AllDebrid, and its requests first', async () => {
    setup({ movies: [movie(1, { rivenTmdb: 9001 })] })
    db.addDiscoverRequestWithStatus('u', 1001, 'movie', 'Movie 1', 'riven', 1, 'approved', null, null)
    db.addDiscoverRequestWithStatus('u', 9001, 'movie', 'Movie 1', 'riven', 1, 'approved', null, null) // Riven's own id for it
    db.addDiscoverRequestWithStatus('u', 555, 'movie', 'Unrelated', 'riven', 1, 'approved', null, null)
    const id = createProfile()

    const summary = (await deletionService.runProfiles())[id]
    expect(summary).toMatchObject({ matched: 1, deleted: 1, failed: 0, freedTorrents: 1 })
    expect(world.riven.size).toBe(0)
    expect(deletedMagnets()).toEqual(['Torrent.1'])
    expect(world.requestsAtRemoval).toBe(1)
    expect(db.prepare('SELECT tmdb_id FROM discover_requests').all().map(r => r.tmdb_id)).toEqual([555])
    expect(inLibrary('m1')).toBe(false)
    expect(executor.refreshAndEmptyTrash).toHaveBeenCalledWith([{ sectionId: '1', ratingKey: 'm1', type: 'movie' }])
  })

  it('never touches NAS titles, titles stored in both places, Radarr or Plex file deletes', async () => {
    setup({
      movies: [movie(1), movie(2, { extraFiles: [`${NAS}/Movie 2/m.mkv`] })],
      plexOnly: [{ ratingKey: 'nas1', tmdb: 2001, title: 'On the NAS', files: [`${NAS}/On the NAS/n.mkv`] }],
    })
    const id = createProfile()
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 1, excluded: 1, deleted: 1 })
    expect(inLibrary('m2') && inLibrary('nas1')).toBe(true)
    expect(world.riven.has('movie_m2')).toBe(true)
    expect(calls.some(c => /radarr|sonarr/.test(c.url))).toBe(false)
    expect(writes().every(c => /\/items\/remove|\/magnet\/delete/.test(c.url))).toBe(true)
  })

  it('keeps watched, marked-watched, watchlisted and currently playing titles', async () => {
    setup({ movies: [1, 2, 3, 4, 5].map(n => movie(n)) })
    db.prepare("INSERT INTO watch_history (history_id, user_id, rating_key, title, year, media_type, watched_at) VALUES ('h2', 'u', 'm1', 'Movie 1', 2000, 'movie', ?)").run(NOW)
    db.prepare("INSERT INTO user_watched (user_id, rating_key) VALUES ('u', 'm2')").run()
    db.addToWatchlistDb('someone', 'm3')
    world.playing = ['m4']
    createProfile()
    await deletionService.runProfiles()
    expect([1, 2, 3, 4, 5].filter(n => inLibrary(`m${n}`))).toEqual([1, 2, 3, 4])
  })

  it('deletes a whole show, but keeps one with a recent episode', async () => {
    const show = (key, over) => ({ key, tmdb: 3000 + Number(key.slice(1)), title: `Show ${key}`, dir: `shows/Show ${key} (2001) {imdb-tt}${key}`, ...over })
    setup({ shows: [
      show('s1', { torrents: ['S1.Pack', 'S1.Extra'] }),
      show('s2', { torrents: ['S2.Old', 'S2.New'], episodeAddedAt: [OLD, NOW - 5 * 86400] }),
    ] })
    createProfile({ mediaType: 'show', locations: [`${PLEX_LIB}/shows`] })
    await deletionService.runProfiles()
    expect([inLibrary('s1'), inLibrary('s2')]).toEqual([false, true])
    expect(deletedMagnets().sort()).toEqual(['S1.Extra', 'S1.Pack'])
  })

  it('keeps a torrent another title still uses until the last one goes', async () => {
    setup({ movies: [movie(1, { torrents: ['Trilogy'] }), movie(2, { torrents: ['Trilogy'] })] })
    db.addToWatchlistDb('someone', 'm2')
    // On its own m1 frees nothing, so "only titles that free a slot" keeps it
    const id = createProfile()
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 0 })
    automation.updateDeletionProfile(id, { exclusions: { watchlisted: true } })
    await deletionService.runProfiles()
    expect(inLibrary('m1')).toBe(false)
    expect(deletedMagnets()).toEqual([])
    db.removeFromWatchlistDb('someone', 'm2')
    await deletionService.runProfiles()
    expect(deletedMagnets()).toEqual(['Trilogy'])
  })

  it('leaves titles whose torrent is not in the debrid account', async () => {
    setup({ movies: [movie(1), movie(2)], magnets: ['Torrent.2'] })
    createProfile()
    await deletionService.runProfiles()
    expect([inLibrary('m1'), inLibrary('m2')]).toEqual([true, false])
  })

  it('honours the per-run limit, oldest first, and the grace period', async () => {
    setup({ movies: [1, 2, 3].map(n => movie(n)) })
    db.prepare("UPDATE library_items SET added_at = added_at - 1000 WHERE rating_key = 'm3'").run()
    const id = createProfile({ maxDeletionsPerRun: 1, gracePeriodDays: 7 })
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 3, deleted: 0 })
    db.prepare('UPDATE deletion_candidates SET first_matched_at = first_matched_at - 8 * 86400').run()
    await deletionService.runProfiles()
    expect([1, 2, 3].filter(n => inLibrary(`m${n}`))).toEqual([1, 2])
  })

  it('deletes everything due in one run when the limit is 0', async () => {
    setup({ movies: Array.from({ length: 12 }, (_, i) => movie(i + 1)) })
    const id = createProfile({ maxDeletionsPerRun: 0 })
    expect(automation.getDeletionProfile(id).maxDeletionsPerRun).toBe(0)
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 12, deleted: 12 })
    automation.updateDeletionProfile(id, { maxDeletionsPerRun: 'x' })
    expect(automation.getDeletionProfile(id).maxDeletionsPerRun).toBe(10)
  })

  it('notices during a long run that a title was watchlisted or is being watched', async () => {
    setup({ movies: [1, 2, 3, 4].map(n => movie(n)) })
    const id = createProfile({ maxDeletionsPerRun: 0 })
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const removeById = rivenClient.removeById
    vi.spyOn(rivenClient, 'removeById').mockImplementation(async (...args) => {
      clock += 3 * 60 * 1000
      if (inLibrary('m2')) { db.addToWatchlistDb('someone', 'm2'); world.playing = ['m3'] }
      return removeById(...args)
    })
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 4, deleted: 2 })
    expect([1, 2, 3, 4].filter(n => inLibrary(`m${n}`))).toEqual([2, 3])
  })

  it('stops a long run when it can no longer see what is playing', async () => {
    setup({ movies: [1, 2, 3].map(n => movie(n)) })
    const id = createProfile({ maxDeletionsPerRun: 0 })
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const removeById = rivenClient.removeById
    vi.spyOn(rivenClient, 'removeById').mockImplementation(async (...args) => {
      clock += 3 * 60 * 1000
      world.down = new Set(['plex.test'])
      return removeById(...args)
    })
    const summary = (await deletionService.runProfiles())[id]
    expect(summary.deleted).toBe(1)
    expect(summary.error).toMatch(/what is playing/)
  })

  it('deletes nothing when Riven, Plex or Tautulli cannot be read', async () => {
    setup({ movies: [movie(1)] })
    db.setSetting('tautulli_url', 'http://tautulli.test')
    db.setSetting('tautulli_api_key', 'tk')
    const id = createProfile()
    for (const host of ['tautulli.test', 'plex.test', 'riven.test', 'api.alldebrid.com']) {
      rivenIndex._reset()
      world.down = new Set(host === 'tautulli.test' ? [host] : [host])
      if (host !== 'tautulli.test') db.setSetting('tautulli_url', '')
      const summary = (await deletionService.runProfiles())[id]
      expect(summary.error, host).toBeTruthy()
      expect(writes(), host).toEqual([])
    }
    db.setSetting('tautulli_api_key', '')
    expect(inLibrary('m1')).toBe(true)
  })

  it('a report-only run never deletes, and runs do not overlap', async () => {
    setup({ movies: [movie(1)] })
    createProfile()
    const first = deletionService.runProfiles({ allowDelete: false })
    await expect(deletionService.runProfiles()).rejects.toThrow(/already in progress/)
    expect(() => deletionService.approveCandidates([1])).toThrow(/already in progress/)
    await first
    expect(writes()).toEqual([])
    expect(deletionService.getStatus().activity).toBeNull()
  })

  it('remembers a torrent that failed to delete and retries it next run', async () => {
    setup({ movies: [movie(1), movie(2)] })
    db.addToWatchlistDb('someone', 'm2')
    createProfile()
    world.failMagnetDelete = true
    await deletionService.runProfiles()
    expect(inLibrary('m1')).toBe(false)
    expect(pendingTorrents.read()).toEqual([{ provider: 'alldebrid', name: 'Torrent.1' }])
    world.failMagnetDelete = false
    calls = []
    await deletionService.runProfiles()
    expect(deletedMagnets()).toEqual(['Torrent.1'])
    expect(pendingTorrents.read()).toEqual([])
  }, 15000)

  it('refuses a folder Plex also uses for another title', async () => {
    const shared = movie(1)
    setup({ movies: [shared], plexOnly: [{ ratingKey: 'x', tmdb: 4001, title: 'Extra cut', files: [`${PLEX_LIB}/${shared.dir}/other.mkv`] }] })
    const id = createProfile()
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 0 })
    expect(writes()).toEqual([])
  })
})

describe('Plex rescan and trash', () => {
  const FAST = { pollMs: 1, scanTimeoutMs: 60, emptyTimeoutMs: 60 }
  const run = (keys) => plexCleanup.refreshAndEmptyTrash(keys.map(ratingKey => ({ sectionId: '1', ratingKey, type: 'movie' })), FAST)

  beforeEach(() => setup({ movies: [1, 2, 3].map(n => movie(n)) }))
  const markMissing = (key) => { world.plex.find(p => p.ratingKey === key).deletedAt = NOW }

  it('empties the trash only once Plex has marked the titles missing', async () => {
    world.onRescan = () => setTimeout(() => markMissing('m1'), 15)
    const [result] = await run(['m1'])
    expect(result).toMatchObject({ status: 'emptied', missing: 1, remaining: 0 })
    expect(world.emptied).toBe(1)
    expect(plexCleanup.pendingCount()).toBe(0)
  })

  it('rides out Plex timeouts, and forgets titles a library sync stored again', async () => {
    world.onRescan = () => {
      markMissing('m1')
      world.down = new Set(['plex.test'])
      setTimeout(() => { world.down = new Set() }, 10)
    }
    expect(inLibrary('m1')).toBe(true)
    const [result] = await run(['m1'])
    expect(result).toMatchObject({ status: 'emptied', remaining: 0 })
    expect(inLibrary('m1')).toBe(false)
    expect(inLibrary('m2')).toBe(true)
  })

  it('leaves the trash alone when Plex never notices, and keeps the titles queued', async () => {
    const [result] = await run(['m1'])
    expect(result).toMatchObject({ status: 'not_noticed', remaining: 1, remainingTitles: ['Movie 1'] })
    expect(world.emptied).toBe(0)
    expect(plexCleanup.pendingCount()).toBe(1)
  })

  it('holds the trash when much of the library is missing (a mount is offline)', async () => {
    markMissing('m1')
    world.trash.movie = Array.from({ length: 150 }, (_, i) => ({ ratingKey: `gone${i}` }))
    const [result] = await run(['m1'])
    expect(result).toMatchObject({ status: 'held', foreign: 150 })
    expect(world.emptied).toBe(0)
  })
})

describe('nightly schedule', () => {
  it('is due once, during the chosen hour', async () => {
    const at = (h, m = 0) => new Date(2027, 0, 2, h, m)
    expect(schedule.isDue(at(3, 10), 3, '')).toBe(true)
    expect(schedule.isDue(at(4), 3, '')).toBe(false)
    expect(await schedule.tick(at(3, 10))).toBe(true)
    expect(await schedule.tick(at(3, 15))).toBe(false)
  })
})

describe('changing a profile later', () => {
  const express = nodeRequire('../server/node_modules/express')
  let server
  const call = async (method, route, body) => {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }
  beforeEach(async () => {
    const app = express()
    app.use(express.json(), (req, res, next) => { req.session = { isAdmin: true }; next() })
    app.use(nodeRequire('../server/routes/adminAutomation.js'))
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r) })
  })
  afterEach(() => new Promise(r => server.close(r)))

  it('saves every setting, and the next run follows them', async () => {
    setup({ movies: [movie(1), movie(2)] })
    db.addToWatchlistDb('someone', 'm2')
    const id = createProfile({ mode: 'dry_run' })
    expect((await deletionService.runProfiles())[id].matched).toBe(1)
    const edit = {
      name: 'renamed', mode: 'review', gracePeriodDays: 3, maxDeletionsPerRun: 0, enabled: true, mediaType: 'movie',
      criteria: [{ field: 'last_added_days_ago', op: 'gt', value: 30 }, { field: 'plays', op: 'lt', value: 2 }],
      exclusions: { watchlisted: false, collections: ['Keep'], labels: ['keep'], minAgeDays: 20 },
      locations: [`${PLEX_LIB}/movies`, NAS],
    }
    const { status, data } = await call('PUT', `/profiles/${id}`, edit)
    expect(status).toBe(200)
    expect(data.profile).toMatchObject(edit)
    expect((await deletionService.runProfiles())[id].matched).toBe(2)
    await call('PUT', `/profiles/${id}`, { criteria: [{ field: 'last_added_days_ago', op: 'gt', value: 5000 }] })
    expect((await deletionService.runProfiles())[id]).toMatchObject({ matched: 0, pruned: 2 })
  })

  it.each(['', ' ', null, 'abc', true])('refuses %j where a number of days is needed', async (value) => {
    const id = createProfile()
    const { status } = await call('PUT', `/profiles/${id}`, { criteria: [{ field: 'last_added_days_ago', op: 'gt', value }] })
    expect(status).toBe(400)
    expect(automation.getDeletionProfile(id).criteria[0].value).toBe(90)
  })
})
