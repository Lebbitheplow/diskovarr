// Plex's "this item changed" notifications, turned into batched library updates.
//
// The stream carries one event per item, and Plex also sends them when it merely
// re-analyses media, so a busy server emits thousands an hour for episodes that
// haven't changed. Handling each one on its own cost two Plex requests, a DB write
// and a wipe of every user's recommendation cache. Here the keys are collected for
// a few seconds and looked up together, and only real changes reach the caches.
const logger = require('./logger');

const WINDOW_MS = 10 * 1000;
// A key whose lookup failed (Plex busy or restarting) is tried again with the next batches
const MAX_ATTEMPTS = 3;

/**
 * Collects rating keys and hands them over in batches, one batch at a time.
 *
 * `process(keys)` resolves to `{ failed: string[] }` (keys to retry) plus anything
 * `onResult` wants to see.
 */
function createEventQueue({ process: processKeys, onResult, windowMs = WINDOW_MS }) {
  let pending = new Map(); // ratingKey -> attempts so far
  let timer = null;
  let running = false;
  let closed = false;

  function schedule() {
    if (timer || running || closed || pending.size === 0) return;
    timer = setTimeout(flush, windowMs);
    timer.unref?.();
  }

  async function flush() {
    timer = null;
    running = true;
    const batch = pending;
    pending = new Map();
    try {
      const result = await processKeys([...batch.keys()]);
      for (const key of result?.failed || []) {
        const attempts = (batch.get(key) || 0) + 1;
        if (attempts < MAX_ATTEMPTS && !pending.has(key)) pending.set(key, attempts);
      }
      await onResult?.(result);
    } catch (err) {
      logger.warn('[plex sse] library update failed:', err.message);
    } finally {
      running = false;
      schedule();
    }
  }

  return {
    push(ratingKey) {
      if (closed) return;
      // A fresh event resets the retry count
      pending.set(String(ratingKey), 0);
      schedule();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
}

/**
 * Wraps `fn` so it runs at once, then at most every `intervalMs`; calls made in
 * between collapse into one run at the end of the interval.
 */
function throttle(fn, intervalMs) {
  let last = -Infinity;
  let timer = null;
  return () => {
    if (timer) return;
    const wait = last + intervalMs - Date.now();
    if (wait <= 0) {
      last = Date.now();
      fn();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      fn();
    }, wait);
    timer.unref?.();
  };
}

module.exports = { createEventQueue, throttle, WINDOW_MS, MAX_ATTEMPTS };
