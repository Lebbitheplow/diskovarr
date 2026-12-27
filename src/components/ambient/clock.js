// One beat for everything that moves in the background.
//
// Each looping background animation updates in steps, 12 a second or fewer. On
// their own clocks those steps fall at different moments, and every one of them
// makes the browser redraw the stage: the curtain's 24 plus the art's 12 plus the
// beam's 12 and so on. Snapped to a shared grid they land together, so the same
// motion costs one redraw instead of several.

/** The grid the CSS animations step on: every steps() duration is a multiple of it */
export const BEAT_MS = 1000 / 12

/** The curtain draws twice a beat (24 fps), so every second draw shares one */
export const DRAW_MS = BEAT_MS / 2

const AMBIENT = new Set(['ambient-grain', 'spotlight-zoom', 'spotlight-beam', 'spotlight-fill'])

/** The start time, moved back onto the grid. `origin` makes page and worker agree. */
export function snapToBeat(startTime, origin = 0) {
  return Math.floor((startTime + origin) / BEAT_MS) * BEAT_MS - origin
}

/**
 * Puts the running background animations on the beat. Call after anything that
 * starts or resumes one: a resumed animation gets a new start time. Moves each
 * by less than one step, so nothing visibly jumps.
 */
export function alignAmbientMotion() {
  if (typeof document.getAnimations !== 'function') return
  for (const animation of document.getAnimations()) {
    if (!AMBIENT.has(animation.animationName) || animation.playState !== 'running') continue
    animation.ready.then(() => {
      if (animation.playState !== 'running' || animation.startTime == null) return
      animation.startTime = snapToBeat(animation.startTime, performance.timeOrigin)
    }).catch(() => { /* cancelled before it started */ })
  }
}
