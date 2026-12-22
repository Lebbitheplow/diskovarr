import { useCallback, useLayoutEffect, useRef } from 'react'

/**
 * A callback whose identity never changes but which always runs the latest
 * version of `fn`. For event handlers passed to memoised children: a handler
 * that depends on page state would otherwise re-render every one of them each
 * time that state changes. Not for use while rendering.
 */
export default function useStableCallback(fn) {
  const latest = useRef(fn)
  useLayoutEffect(() => { latest.current = fn })
  return useCallback((...args) => latest.current(...args), [])
}
