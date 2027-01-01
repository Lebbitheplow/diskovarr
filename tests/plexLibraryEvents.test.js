import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// Plex's notification stream repeats itself for media it merely re-analyses.
// Events are collected and looked up in batches (services/plexLibraryEvents,
// plex.upsertLibraryKeys), and only real changes are reported onwards.
process.env.DISKOVARR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'diskovarr-plex-events-'))
const nodeRequire = createRequire(import.meta.url)
const db = nodeRequire('../server/db/database.js')
const plex = nodeRequire('../server/services/plex.js')
const { createEventQueue, throttle, WINDOW_MS, MAX_ATTEMPTS } = nodeRequire('../server/services/plexLibraryEvents.js')

const realFetch = globalThis.fetch
let library, requests, down

const show = (over = {}) => ({
  ratingKey: '10', type: 'show', title: 'Show', year: 2020, librarySectionID: 2, leafCount: 5, addedAt: 100,
  Genre: [{ tag: 'Comedy' }], Guid: [{ id: 'tmdb://77' }], Producer: [{ tag: 'P' }], ...over,
})
const episode = (key, addedAt) => ({ ratingKey: key, type: 'episode', grandparentRatingKey: '10', librarySectionID: 2, addedAt })

beforeEach(() => {
  db.prepare('DELETE FROM library_items').run()
  db.setSetting('plex_url', 'http://plex.test')
  db.setSetting('plex_token', 't')
  requests = []
  down = false
  library = new Map([show(), episode('11', 200), episode('12', 300),
    { ratingKey: '20', type: 'movie', title: 'Movie', librarySectionID: 1, addedAt: 50 }].map(i => [i.ratingKey, i]))
  globalThis.fetch = vi.fn(async (url) => {
    const keys = new URL(url).pathname.split('/').pop().split(',')
    requests.push(keys)
    if (down) return new Response('', { status: 500 })
    return Response.json({ MediaContainer: { Metadata: keys.map(k => library.get(k)).filter(Boolean) } })
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
afterAll(() => { globalThis.fetch = realFetch })

describe('upsertLibraryKeys', () => {
  it('looks a burst of episodes up in one request, plus one for their show', async () => {
    const result = await plex.upsertLibraryKeys(['11', '12', '20'])
    expect(requests).toEqual([['11', '12', '20'], ['10']])
    expect(result).toMatchObject({ new: true, failed: [] })
    expect(result.items.map(i => i.ratingKey).sort()).toEqual(['10', '20'])
    expect(db.getLibraryItemByKey('10')).toMatchObject({ title: 'Show', sectionId: '2', tmdbId: '77', producers: ['P'], lastEpisodeAddedAt: 300 })
  })

  it('reports nothing for media that was only re-analysed', async () => {
    await plex.upsertLibraryKeys(['11', '12', '20'])
    const again = await plex.upsertLibraryKeys(['11', '12', '20'])
    expect(again).toMatchObject({ new: false, changed: false, episodes: false })
    expect(again.items).toHaveLength(2)
  })

  it('does not store a title that is in the Plex trash', async () => {
    library.set('10', show({ deletedAt: 500 }))
    library.set('20', { ...library.get('20'), deletedAt: 500 })
    library.set('12', { ...episode('12', 300), deletedAt: 500 })
    expect(await plex.upsertLibraryKeys(['10', '11', '12', '20'])).toMatchObject({ new: false, items: [] })
    expect(db.getLibraryItemByKey('10') || db.getLibraryItemByKey('20')).toBeFalsy()
  })

  it('tells a new episode from a changed title', async () => {
    await plex.upsertLibraryKeys(['12'])
    library.set('10', show({ leafCount: 6 }))
    library.set('13', episode('13', 400))
    expect(await plex.upsertLibraryKeys(['13'])).toMatchObject({ new: false, changed: false, episodes: true })
    expect(db.getLibraryItemByKey('10')).toMatchObject({ leafCount: 6, lastEpisodeAddedAt: 400 })

    library.set('10', show({ leafCount: 6, Genre: [{ tag: 'Drama' }] }))
    expect(await plex.upsertLibraryKeys(['10'])).toMatchObject({ new: false, changed: true })
    // An older episode never moves the date back
    await plex.upsertLibraryKeys(['11'])
    expect(db.getLibraryItemByKey('10').lastEpisodeAddedAt).toBe(400)
  })

  it('keeps a stored TMDB id Plex no longer sends, without calling it a change', async () => {
    await plex.upsertLibraryKeys(['10'])
    library.set('10', show({ Guid: [] }))
    expect(await plex.upsertLibraryKeys(['10'])).toMatchObject({ changed: false })
    expect(db.getLibraryItemByKey('10').tmdbId).toBe('77')
  })

  it('hands back the event keys when a lookup fails, and ignores keys Plex dropped', async () => {
    expect(await plex.upsertLibraryKeys(['999'])).toMatchObject({ items: [], failed: [] })
    down = true
    expect((await plex.upsertLibraryKeys(['11', '20'])).failed).toEqual(['11', '20'])
  })
})

describe('event queue', () => {
  it('collapses repeats into one batch per window', async () => {
    vi.useFakeTimers()
    const process = vi.fn(async () => ({ failed: [] }))
    const onResult = vi.fn()
    const q = createEventQueue({ process, onResult })
    for (let i = 0; i < 100; i++) q.push(i % 3)
    expect(process).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(process.mock.calls).toEqual([[['0', '1', '2']]])
    expect(onResult).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(WINDOW_MS * 3)
    expect(process).toHaveBeenCalledTimes(1)
  })

  it('retries failed keys a few times, then lets them go', async () => {
    vi.useFakeTimers()
    const process = vi.fn(async (keys) => ({ failed: keys }))
    createEventQueue({ process }).push('1')
    await vi.advanceTimersByTimeAsync(WINDOW_MS * 10)
    expect(process).toHaveBeenCalledTimes(MAX_ATTEMPTS)
  })

  it('never runs two batches at once, and survives a throwing one', async () => {
    vi.useFakeTimers()
    let release
    const process = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { release = reject }))
      .mockResolvedValue({ failed: [] })
    const q = createEventQueue({ process })
    q.push('1')
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    q.push('2')
    await vi.advanceTimersByTimeAsync(WINDOW_MS * 5)
    expect(process).toHaveBeenCalledTimes(1)
    release(new Error('boom'))
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(process.mock.calls[1]).toEqual([['2']])
  })

  it('throttle runs at once, then once more at the end of the interval', () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const run = throttle(fn, 1000)
    run(); run(); run()
    expect(fn).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(fn).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(5000)
    expect(fn).toHaveBeenCalledTimes(2)
  })
})
