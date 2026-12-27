import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// Whole-table jobs run on a worker thread with its own read-only connection
process.env.DISKOVARR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'diskovarr-db-worker-'))
const nodeRequire = createRequire(import.meta.url)
const db = nodeRequire('../server/db/database.js')
const dbWorker = nodeRequire('../server/services/dbWorker.js')

const title = (tmdbId, over = {}) => ({ tmdbId, mediaType: 'movie', title: `T${tmdbId}`, genres: ['Drama'], popularity: tmdbId, ...over })
const SOURCE = title(1, { directors: ['D'], cast: ['A', 'B'], keywords: ['space', 'robot'], studio: 'S1, S2', genreIds: [18] })

beforeAll(() => {
  for (const t of [
    SOURCE,
    title(2, { directors: ['D'], structuredCast: [{ id: 1 }] }),   // 3 + 8 + 3 = 14
    title(3, { cast: ['A', 'B'], keywords: ['space'] }),           // 3 + 10 + 2 + 3 = 18
    title(4),                                                      // 6, below the threshold
    title(5, { directors: ['D'], cast: ['A'], genreIds: [10762] }), // kids mismatch
  ]) db.setTmdbCache(t.tmdbId, t.mediaType, t)
  db.prepare("INSERT INTO tmdb_cache (tmdb_id, media_type, data, fetched_at) VALUES (99, 'movie', '{broken', 0)").run()
})

describe('dbWorker', () => {
  it('ranks similar titles by shared metadata and returns list fields only', async () => {
    const similar = await dbWorker.run('similarTitles', { source: SOURCE, tmdbId: 1, type: 'movie' })
    expect(similar.map(i => i.tmdbId)).toEqual([3, 2])
    expect(similar[1]).not.toHaveProperty('structuredCast')
  })

  it('collects distinct keywords in order', async () => {
    expect(await dbWorker.run('keywordVocabulary')).toEqual(['robot', 'space'])
  })

  it('writes a complete backup', async () => {
    const dest = path.join(process.env.DISKOVARR_DATA_DIR, "it's a backup.db")
    await dbWorker.run('backup', { dest })
    const { DatabaseSync } = nodeRequire('node:sqlite')
    const copy = new DatabaseSync(dest, { readOnly: true })
    expect(copy.prepare('SELECT COUNT(*) AS n FROM tmdb_cache').get().n).toBe(6)
    copy.close()
  })

  it('shares one run between identical requests', () => {
    const a = dbWorker.run('keywordVocabulary')
    expect(dbWorker.run('keywordVocabulary')).toBe(a)
    return a
  })

  it('rejects a failing task and keeps working', async () => {
    await expect(dbWorker.run('nope')).rejects.toThrow('Unknown database task')
    await expect(dbWorker.run('backup', { dest: '/nonexistent/dir/x.db' })).rejects.toThrow()
    expect(await dbWorker.run('keywordVocabulary')).toHaveLength(2)
  })
})
