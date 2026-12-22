import React, { useState, useEffect, useRef, useCallback, useReducer } from 'react'
import { useTranslation } from 'react-i18next'
import { posterUrl } from '../utils/media'
import useCastPlayer from '../hooks/useCastPlayer'
import { alignAmbientMotion } from './ambient/clock'

// Slide art known to have loaded this session. Shared by every spotlight (Home
// and Explore) and kept across remounts, so art already seen shows at once
// rather than fading in again on the way back to a page.
const loadedArt = new Set()

const CAST_ICON = (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" style={{ verticalAlign: '-3px', marginRight: '6px' }} aria-hidden="true">
    <path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2C12 14.14 7.03 9 1 10zm20-7H3C1.9 3 1 3.9 1 5v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z" />
  </svg>
)

const ROTATE_MS = 7000
const MAX_SLIDES = 5
const REDUCED = '(prefers-reduced-motion: reduce)'

// Plex reports durations in milliseconds.
function runtime(ms) {
  if (!ms || ms < 60000) return null
  const total = Math.round(ms / 60000)
  const h = Math.floor(total / 60)
  const m = total % 60
  return h ? `${h}h ${m}m` : `${m}m`
}

// A slide's background: its key art, or failing that a small poster the
// stage blurs heavily, where a small copy is indistinguishable
function slideArt(s) {
  const art = posterUrl(s.art || s.backdropUrl)
  return { art, url: art || posterUrl(s.thumb || s.posterUrl, 240) }
}

// Normalises the two item shapes this hero is fed. Home passes library rows
// (Plex `art` path, `summary`, `duration`); Explore passes TMDB rows
// (absolute `backdropUrl`, `overview`, no runtime). posterUrl() leaves
// absolute URLs alone, so one call covers both.
function normalise(item) {
  return {
    art: posterUrl(item.art || item.backdropUrl),
    rating: item.audienceRating || item.voteAverage || 0,
    genres: (item.genres || []).slice(0, 2),
    length: runtime(item.duration),
    overview: item.summary || item.overview || '',
    reason: item.reasons?.find(r => r && r.trim()),
    contentRating: item.contentRating || '',
  }
}

/**
 * Cinematic spotlight that cycles through the strongest recommendations.
 *
 * Shared by Home and Explore. Which actions appear is driven by the item
 * itself rather than a variant flag: a library row has a `deepLink` and a
 * `ratingKey` so it offers Play and Watchlist, while an Explore row has
 * neither and offers Request instead — the same rule the cards already use.
 *
 * Auto-rotation pauses on hover, on keyboard focus, while the tab is hidden,
 * while a modal covers the page and while the hero is scrolled out of view,
 * and never starts at all under prefers-reduced-motion. The last two also
 * hold the art's zoom and the beam (marquee.css).
 *
 * Each slide's art fades in once it has loaded, instead of popping in over
 * the empty stage after the loading shimmer.
 */
export default function SpotlightHero({
  items, loading,
  onOpenModal, onToggleWatchlist, onRequest, onNotify,
  isInWatchlist,
}) {
  const { t } = useTranslation()
  const { castOpen, castLoading, castingId, clients, handleCastClick, handleCastMedia, canCast, noClientsMessage } = useCastPlayer()
  const slides = (items || []).filter(Boolean).slice(0, MAX_SLIDES)
  const [active, setActive] = useState(0)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const paused = hovered || focused
  const [hidden, setHidden] = useState(false)
  const [covered, setCovered] = useState(false)
  const [offscreen, setOffscreen] = useState(false)
  const reduced = useRef(false)
  const sectionRef = useRef(null)
  const halted = paused || hidden || covered || offscreen

  useEffect(() => {
    reduced.current = window.matchMedia(REDUCED).matches
  }, [])

  // Derived rather than synced: if the list shrinks under us (a dismiss, a
  // filter change) the stored index can briefly point past the end, and
  // clamping here avoids an effect that would only exist to fix up state.
  const count = slides.length
  const current = active < count ? active : 0
  // The slide being replaced. Rotation only ever moves forward, so this is
  // the one that should exit to the left; a dot jump just cross-fades.
  const outgoing = count ? (current - 1 + count) % count : 0

  // Watches each slide's art load (the same request the stage's background
  // makes, so nothing is fetched twice) and re-renders as each arrives. Not
  // decode(): that would hold every slide's full-size bitmap in memory at once.
  // A failed load counts as done: the slide shows whatever the browser has.
  const [, artArrived] = useReducer((n) => n + 1, 0)
  const artKey = slides.map(s => slideArt(s).url || '').join('\n')
  useEffect(() => {
    let live = true
    for (const url of artKey.split('\n')) {
      if (!url || loadedArt.has(url)) continue
      const img = new Image()
      img.onload = img.onerror = () => {
        loadedArt.add(url)
        if (live) artArrived()
      }
      img.src = url
    }
    return () => { live = false }
  }, [artKey])

  useEffect(() => {
    if (count < 2 || halted || reduced.current) return
    const id = setInterval(() => setActive((i) => (i + 1) % count), ROTATE_MS)
    return () => clearInterval(id)
  }, [count, halted])

  // Don't burn through the rotation in a background tab, under a modal
  // (hooks/useModalOpen) or while scrolled past
  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    const root = document.documentElement
    const modalWatch = new MutationObserver(() => setCovered(root.hasAttribute('data-modal-open')))
    modalWatch.observe(root, { attributes: true, attributeFilter: ['data-modal-open'] })
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      modalWatch.disconnect()
    }
  }, [])

  // The section only exists once there are slides to show
  const mounted = !loading && count > 0
  useEffect(() => {
    const el = sectionRef.current
    if (!mounted || !el) return undefined
    const io = new IntersectionObserver(([e]) => setOffscreen(!e.isIntersecting))
    io.observe(el)
    return () => io.disconnect()
  }, [mounted])

  // Zoom, beam and pager fill start or resume on each of these
  useEffect(() => {
    if (mounted) alignAmbientMotion()
  }, [mounted, current, halted, covered, offscreen])

  const go = useCallback((i) => {
    setActive(i)
  }, [])

  if (loading) return <section className="spotlight spotlight-loading" aria-hidden="true" />
  if (!count) return null

  const item = slides[current]
  const d = normalise(item)

  return (
    <section
      ref={sectionRef}
      className="spotlight"
      aria-roledescription="carousel"
      aria-label={t('Top picks for you')}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      // Keyboard focus only. Focus the dialog stack hands back to Details
      // after a mouse close isn't :focus-visible, and pausing on it held the
      // hero still until something else happened to take focus.
      onFocusCapture={(e) => setFocused(e.target.matches(':focus-visible'))}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false) }}
      // The pager's fill bar runs on the same clock as the rotation and must
      // hold whenever the rotation does
      data-paused={halted ? '' : undefined}
      data-offscreen={offscreen ? '' : undefined}
    >
      {/* Every slide's art stays mounted so switching is a cross-slide rather
          than a fresh image load. The zoom lives on an inner element — the
          outer one owns the slide transform. */}
      <div className="spotlight-stage" aria-hidden="true">
        {slides.map((s, i) => {
          const { art, url } = slideArt(s)
          return (
            <div
              key={s.tmdbId ? `${s.tmdbId}:${s.mediaType || ''}` : (s.ratingKey || i)}
              className={`spotlight-slide${i === current ? ' is-active' : ''}${i === outgoing ? ' is-prev' : ''}`}
            >
              <div
                className={`spotlight-art${art ? '' : ' spotlight-art-poster'}${!url || loadedArt.has(url) ? ' is-loaded' : ''}`}
                style={{ backgroundImage: `url(${url})` }}
              />
            </div>
          )
        })}
      </div>
      <div className="spotlight-scrim" aria-hidden="true" />
      {/* Projector-beam sweep, blended over the art (see marquee.css) */}
      <div className="spotlight-beam" aria-hidden="true" />

      {/* Keyed so the copy replays its entrance as the spotlight advances */}
      <div className="spotlight-body" key={current}>
        <p className="spotlight-eyebrow">
          <span className="spotlight-rule" aria-hidden="true" />
          {t('Top pick for you')}
        </p>
        <h1 className="spotlight-title">{item.title}</h1>

        <div className="spotlight-meta">
          {d.rating > 0 && <span className="spotlight-score">★ {Number(d.rating).toFixed(1)}</span>}
          {item.year && <span>{item.year}</span>}
          {d.genres.map(g => <span key={g}>{g}</span>)}
          {d.length && <span>{d.length}</span>}
          {d.contentRating && <span className="spotlight-cert">{d.contentRating}</span>}
        </div>

        {d.overview && <p className="spotlight-overview">{d.overview}</p>}
        {d.reason && <p className="spotlight-reason">{d.reason}</p>}

        <div className="spotlight-actions">
          {canCast(item) && (
            <div className="spotlight-cast-wrap">
              <button
                className="spotlight-btn spotlight-btn-play"
                onClick={() => handleCastClick(item)}
                disabled={castLoading}
              >
                {CAST_ICON}{castLoading ? t('Loading…') : t('Play')}
              </button>
              {castOpen && !castLoading && (
                <div className="spotlight-cast-picker">
                  {clients.length === 0 && (
                    <span className="cast-no-clients">{noClientsMessage}</span>
                  )}
                  {clients.map(client => (
                    <button
                      key={client.machineIdentifier}
                      className="cast-client-btn"
                      onClick={() => handleCastMedia(item, client)}
                      disabled={!!castingId}
                    >
                      {castingId === client.machineIdentifier
                        ? t('Casting…')
                        : client.name + (client.product ? ' · ' + client.product : '')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {item.ratingKey && onToggleWatchlist && (
            <button
              className={`spotlight-btn spotlight-btn-ghost${isInWatchlist?.(item) ? ' active' : ''}`}
              onClick={() => onToggleWatchlist(item)}
            >
              {isInWatchlist?.(item) ? '✓ ' + t('In Watchlist') : '+ ' + t('Watchlist')}
            </button>
          )}
          {/* Not for a title held only in a library this user can't access */}
          {!item.ratingKey && !item.restricted && onRequest && (
            <button
              className="spotlight-btn spotlight-btn-play"
              onClick={() => (item.isRequested ? onNotify?.(item) : onRequest(item))}
              disabled={item.isMyRequest}
            >
              {item.isMyRequest
                ? t('Requested') + ' ✓'
                : item.isRequested ? t('Notify Me') : t('Request')}
            </button>
          )}
          {!item.ratingKey && item.restricted && (
            <span className="spotlight-btn spotlight-btn-ghost is-restricted" role="note" title={t('Ask the server owner for access')}>
              {t('In a library you don\'t have access to')}
            </span>
          )}
          <button className="spotlight-btn spotlight-btn-ghost" onClick={() => onOpenModal(item)}>
            {t('Details')}
          </button>
        </div>
      </div>

      {count > 1 && (
        <div className="spotlight-dots" role="tablist" aria-label={t('Choose a top pick')}>
          {slides.map((s, i) => (
            <button
              key={s.tmdbId ? `${s.tmdbId}:${s.mediaType || ''}` : (s.ratingKey || i)}
              className={`spotlight-dot${i === current ? ' is-active' : ''}`}
              onClick={() => go(i)}
              role="tab"
              aria-selected={i === current}
              aria-label={s.title}
            />
          ))}
        </div>
      )}
    </section>
  )
}
