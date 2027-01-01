import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createRequestHarness } from './helpers/requestApp.js'

// "Add to my watchlist once it's available" on the request dialog.
const h = createRequestHarness()
const { db } = h
const fulfillment = h.nodeRequire('../../server/services/requestFulfillment.js')
const watchlist = h.nodeRequire('../../server/services/watchlist.js')
const policy = h.nodeRequire('../../server/services/requestPolicy.js')
const jellyfin = h.nodeRequire('../../server/services/jellyfin/index.js')

const JF_GUID = 'aaaabbbbccccddddeeeeffff00001111'

beforeAll(async () => {
  db.upsertKnownUser('alice', 'alice', null, 'alice-token')
  db.upsertKnownUser('boss', 'boss', null, 'boss-token')
  db.setUserAdmin('boss', true)
  await h.start()
})
afterAll(() => h.stop())

let push
beforeEach(() => {
  h.reset()
  db.prepare('DELETE FROM watchlist').run()
  push = vi.spyOn(h.plex, 'addToPlexTvWatchlist').mockResolvedValue('guid-1')
})
afterEach(() => vi.restoreAllMocks())

const request = (body = {}, opts) => h.call('POST', '/api/request', {
  body: { tmdbId: 700, mediaType: 'movie', title: 'Wanted', service: 'none', ...body }, ...opts,
})
const rows = () => db.prepare('SELECT * FROM discover_requests ORDER BY id').all()
const flag = () => rows()[0].watchlist_on_available
const onList = (user = 'alice') => db.getWatchlistFromDb(user)
// The fulfilment check starts the add in the background; run the pass to its end
async function settle() {
  fulfillment.checkAndNotifyFulfilled('test')
  await new Promise(r => setTimeout(r, 20))
}

describe('ticked', () => {
  it('waits for the title, then adds it once to plex.tv and the local watchlist', async () => {
    expect((await request({ watchlistOnAvailable: true })).status).toBe(200)
    await settle()
    expect(push).not.toHaveBeenCalled()
    expect(h.outbound.filter(o => o.url.includes('plex.tv'))).toEqual([])
    expect(flag()).toBe(1)

    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    await settle()
    expect(push.mock.calls).toEqual([['alice-token', '7001']])
    expect(onList()).toEqual(['7001'])
    expect(db.getWatchlistPlexIds('alice', '7001').plex_guid).toBe('guid-1')
    expect(flag()).toBe(0)

    // Taken off again by the user: it stays off
    db.removeFromWatchlistDb('alice', '7001')
    await settle()
    expect(onList()).toEqual([])
    expect(push).toHaveBeenCalledTimes(1)
  })

  it('retries after a failed plex.tv add and leaves no local row meanwhile', async () => {
    await request({ watchlistOnAvailable: true })
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    push.mockRejectedValueOnce(new Error('503'))
    await settle()
    expect(rows()[0].notified_available_at).toBeTruthy()
    expect(onList()).toEqual([])
    expect(flag()).toBe(1)
    await settle()
    expect(onList()).toEqual(['7001'])
    expect(flag()).toBe(0)
  })

  it('stops retrying a week after the title became available', async () => {
    await request({ watchlistOnAvailable: true })
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    db.prepare('UPDATE discover_requests SET notified_available_at = ?').run(Math.floor(Date.now() / 1000) - 8 * 86400)
    expect(await watchlist.addAvailableRequests()).toBe(0)
    expect(push).not.toHaveBeenCalled()
  })

  it('works for a request approved later', async () => {
    db.setSetting('auto_approve_movies', '0')
    h.enableOverseerr()
    h.setResponder(() => Response.json({ id: 1 }))
    expect((await request({ watchlistOnAvailable: true, service: 'overseerr' })).data.pending).toBe(true)
    const [row] = rows()
    expect(row).toMatchObject({ status: 'pending', watchlist_on_available: 1 })
    expect((await h.call('POST', `/api/queue/${row.id}/approve`, { user: 'boss', role: 'admin' })).status).toBe(200)
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    await settle()
    expect(onList()).toEqual(['7001'])
  })

  it('never adds a denied request', async () => {
    await request({ watchlistOnAvailable: true })
    db.prepare("UPDATE discover_requests SET status = 'denied', notified_available_at = unixepoch()").run()
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    await settle()
    expect(onList()).toEqual([])
  })

  it('waits for the library when an external app reports it available first', async () => {
    await request({ watchlistOnAvailable: true })
    db.markRequestsNotifiedAvailable([rows()[0].id])
    await settle()
    expect(flag()).toBe(1)
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    await settle()
    expect(onList()).toEqual(['7001'])
  })

  it('waits for the requested season, not just the show', async () => {
    db.setTmdbCache(701, 'tv', {
      tmdbId: 701, mediaType: 'tv', title: 'Show', numberOfSeasons: 2,
      seasonDetails: [1, 2].map(number => ({ number, episodeCount: 10 })),
    })
    h.addLibraryShow({ ratingKey: 7101, tmdbId: 701 })
    const seasons = { 1: 10 }
    vi.spyOn(h.plex, 'getShowSeasons').mockImplementation(async () =>
      Object.entries(seasons).map(([number, episodeCount]) => ({ number: Number(number), episodeCount })))
    const res = await request({ tmdbId: 701, mediaType: 'tv', seasons: [2], watchlistOnAvailable: true })
    expect(res.status).toBe(200)
    await settle()
    await fulfillment.checkSeasonGatedRequests('test')
    expect(onList()).toEqual([])
    seasons[2] = 10
    expect(await fulfillment.checkSeasonGatedRequests('test')).toBe(1)
    await new Promise(r => setTimeout(r, 20))
    expect(onList()).toEqual(['7101'])
  })

  it('uses the server playlist for the owner in playlist mode', async () => {
    db.setOwnerUserId('boss')
    db.setAdminWatchlistMode('playlist')
    try {
      const add = vi.spyOn(h.plex, 'addToWatchlist').mockResolvedValue({})
      vi.spyOn(h.plex, 'getPlexToken').mockReturnValue('server-token')
      vi.spyOn(h.plex, 'resolvePlaylistKey').mockResolvedValue('7001')
      vi.spyOn(h.plex, 'getWatchlist').mockResolvedValue({ playlistId: '9', items: [{ ratingKey: '7001', playlistItemId: '55' }] })
      await request({ watchlistOnAvailable: true }, { user: 'boss' })
      h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
      await settle()
      expect(add.mock.calls).toEqual([['server-token', '7001']])
      expect(push).not.toHaveBeenCalled()
      expect(db.getWatchlistPlexIds('boss', '7001')).toMatchObject({ plex_playlist_id: '9', plex_item_id: '55' })
    } finally {
      db.setAdminWatchlistMode('watchlist')
      db.setOwnerUserId('')
    }
  })

  it('favorites the Jellyfin copy for a Jellyfin account', async () => {
    db.seedJellyfinUser(`jf_${JF_GUID}`, 'jelly', null)
    const favorite = vi.spyOn(jellyfin, 'setFavorite').mockResolvedValue()
    await request({ watchlistOnAvailable: true }, { user: `jf_${JF_GUID}` })
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    db.prepare("INSERT INTO library_items (rating_key, section_id, title, type, tmdb_id, source) VALUES ('jfitem1', 'jf', 'Wanted', 'movie', '700', 'jellyfin')").run()
    await settle()
    expect(favorite.mock.calls).toEqual([[JF_GUID, 'jfitem1', true]])
    expect(db.getWatchlistFromDb(`jf_${JF_GUID}`, 'jellyfin')).toEqual(['jfitem1'])
    expect(push).not.toHaveBeenCalled()
  })

  it('does not add a copy the requester has no library access to', async () => {
    await request({ watchlistOnAvailable: true })
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    db.setSetting('library_access_enforced', '1')
    h.nodeRequire('../../server/services/libraryAccess').invalidate()
    await settle()
    expect(onList()).toEqual([])
    expect(push).not.toHaveBeenCalled()
  })
})

describe('off', () => {
  it.each([[{ watchlistOnAvailable: false }], [{}]])('adds nothing, now or later (%j)', async (body) => {
    expect((await request(body)).status).toBe(200)
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    await settle()
    expect(rows()[0].notified_available_at).toBeTruthy()
    expect(onList()).toEqual([])
    expect(push).not.toHaveBeenCalled()
    expect(h.outbound.filter(o => o.url.includes('plex.tv'))).toEqual([])
  })

  it('is off for callers that do not ask, such as the auto-request workers', async () => {
    await policy.createRequest({ userId: 'alice', tmdbId: 700, mediaType: 'movie', title: 'Wanted', service: 'none', privileged: true, origin: 'watchlist' })
    expect(flag()).toBe(0)
  })

  it('refuses a value that is not a boolean', async () => {
    expect((await request({ watchlistOnAvailable: 'yes' })).status).toBe(400)
    expect(rows()).toEqual([])
  })
})

describe('POST /api/watchlist/add', () => {
  it('still stores the row at once and records the plex.tv guid', async () => {
    // The harness session has no token: only the local row is written
    h.addLibraryMovie({ ratingKey: 7001, tmdbId: 700 })
    expect((await h.call('POST', '/api/watchlist/add', { body: { ratingKey: '7001' } })).status).toBe(200)
    expect(onList()).toEqual(['7001'])
    expect(push).not.toHaveBeenCalled()
    const ids = await watchlist.pushAdd({ userId: 'alice', ratingKey: '7001', source: 'plex', userToken: 'alice-token' })
    watchlist.recordPush('alice', '7001', ids)
    expect(db.getWatchlistPlexIds('alice', '7001').plex_guid).toBe('guid-1')
  })
})
