import { describe, it, expect, afterEach, vi } from 'vitest'
import { BEAT_MS, DRAW_MS, snapToBeat, alignAmbientMotion } from '../src/components/ambient/clock'
import fs from 'node:fs'
import path from 'node:path'

const onBeat = (startTime, origin = 0) => {
  const beats = (startTime + origin) / BEAT_MS
  return Math.abs(beats - Math.round(beats)) < 0.001
}

afterEach(() => vi.unstubAllGlobals())

describe('ambient clock', () => {
  it('moves a start time back onto the grid by less than one step', () => {
    for (const t of [0, 1, 83, 84, 1234.5, 987654.3]) {
      const snapped = snapToBeat(t, 1_766_000_000_123.4)
      expect(onBeat(snapped, 1_766_000_000_123.4)).toBe(true)
      expect(t - snapped).toBeGreaterThanOrEqual(-0.001)
      expect(t - snapped).toBeLessThan(BEAT_MS + 0.001)
    }
  })

  it('aligns running background animations and leaves everything else alone', async () => {
    const anim = (animationName, playState, startTime) => ({ animationName, playState, startTime, ready: Promise.resolve() })
    const zoom = anim('spotlight-zoom', 'running', 1001)
    const held = anim('spotlight-beam', 'paused', null)
    const toast = anim('toast-in', 'running', 1001)
    const gone = { ...anim('spotlight-fill', 'running', 1001), ready: Promise.reject(new Error('cancelled')) }
    vi.stubGlobal('document', { getAnimations: () => [zoom, held, toast, gone] })
    alignAmbientMotion()
    await new Promise(r => setTimeout(r, 0))
    expect(onBeat(zoom.startTime, performance.timeOrigin)).toBe(true)
    expect(held.startTime).toBe(null)
    expect(toast.startTime).toBe(1001)
    expect(gone.startTime).toBe(1001)
  })

  // Snapping the start is only half of it: a step length off the grid would
  // drift straight off the beat again
  it('steps every background animation a whole number of beats at a time', () => {
    const css = ['style.css', 'marquee.css']
      .map(f => fs.readFileSync(path.join(import.meta.dirname, '../src', f), 'utf8')).join('\n')
    const rules = [...css.matchAll(/animation: (ambient-grain|spotlight-zoom|spotlight-beam|spotlight-fill) (?:var\([^,]+, )?([\d.]+)s\)? steps\((\d+)\)/g)]
    expect(rules.map(r => r[1]).sort()).toEqual(['ambient-grain', 'spotlight-beam', 'spotlight-fill', 'spotlight-zoom'])
    for (const [, name, seconds, steps] of rules) {
      expect(onBeat((seconds * 1000) / steps), name).toBe(true)
    }
    expect(DRAW_MS * 2).toBe(BEAT_MS)
  })
})
