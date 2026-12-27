import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import {
  exploreApi,
  watchlistApi,
  blacklistApi,
} from '../services/api'
import ExploreSection from '../components/ExploreSection'
import SpotlightHero from '../components/SpotlightHero'
import DetailModal from '../components/DetailModal'
import SkeletonLoader from '../components/SkeletonLoader'
import ToggleSwitch from '../components/ToggleSwitch'
import RequestModal from '../components/RequestModal'
import GenreTiles from '../components/GenreTiles'
import { useToast } from '../context/ToastContext'
import { useTranslation } from 'react-i18next'
import { withViewTransition } from '../utils/viewTransition'
import { capturePositions, restorePositions } from '../utils/listRestore'

const MATURE_RATINGS = new Set(['r', 'tv-ma', 'nc-17', 'x', 'nr'])

const genreLink = (genre) => `/search?genre=${encodeURIComponent(genre)}`

export default function Explore() {
  const { t } = useTranslation()
  const { error: toastError, success: toastSuccess, withAction: toastUndo } = useToast()

  const [recommendations, setRecommendations] = useState(null)
  const [loading, setLoading] = useState(true)
  const [matureEnabled, setMatureEnabled] = useState(() => localStorage.getItem('matureEnabled') === 'true')
  const [hideRequested, setHideRequested] = useState(() => localStorage.getItem('hideRequested') === 'true')
  const [services, setServices] = useState({})
  const [selectedItem, setSelectedItem] = useState(null)
  const [requestItem, setRequestItem] = useState(null)
  const [watchlistCache, setWatchlistCache] = useState({})
  const [building, setBuilding] = useState(false)
  const [, setPolling] = useState(false)
  const [buildProgress, setBuildProgress] = useState(0)
  const intervalRef = useRef(null)
  const pollingRef = useRef(false)
  const buildStartRef = useRef(null)
  // Invalidates older fetches/polls when filters change so a poll started with
  // old params can't overwrite results from the current ones.
  const fetchSeqRef = useRef(0)

  const loadWatchlist = useCallback(async () => {
    try {
      const { data } = await watchlistApi.getWatchlist()
      const cache = {}
      ;(data.items || []).forEach(item => {
        cache[item.ratingKey] = true
      })
      setWatchlistCache(cache)
    } catch { /* ignore */ }
  }, [])

  const loadServices = useCallback(async () => {
    try {
      const { data } = await exploreApi.getServices()
      setServices(data || {})
    } catch { /* ignore */ }
  }, [])

  const fetchRecommendations = useCallback(async (shuffle) => {
    if (shuffle) { setLoading(true); setRecommendations(null) }
    const params = new URLSearchParams()
    if (matureEnabled) params.set('mature', 'true')
    if (hideRequested) params.set('hideRequested', 'true')

    // A poll started under previous params must not survive a refetch
    const seq = ++fetchSeqRef.current
    if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null }
    pollingRef.current = false

    try {
      const { data } = await exploreApi.getRecommendations(params)
      if (seq !== fetchSeqRef.current) return
      if (data.status === 'building') {
        if (!buildStartRef.current) buildStartRef.current = Date.now()
        setBuilding(true)
        if (!pollingRef.current) {
          pollingRef.current = true
          setPolling(true)
          intervalRef.current = setInterval(async () => {
            try {
              const { data: pollData } = await exploreApi.getRecommendations(params)
              if (seq !== fetchSeqRef.current) return
              if (pollData.status !== 'building') {
                clearInterval(intervalRef.current)
                pollingRef.current = false
                buildStartRef.current = null
                setBuilding(false)
                setPolling(false)
                setRecommendations(pollData)
              }
            } catch { /* ignore */ }
          }, 5000)
        }
        return
      }
      buildStartRef.current = null
      setBuilding(false)
      setPolling(false)
      setRecommendations(data)
    } catch (e) {
      if (seq !== fetchSeqRef.current) return
      setBuilding(false)
      setPolling(false)
      toastError(t('Failed to load recommendations'))
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false)
    }
  }, [matureEnabled, hideRequested, toastError, t])

  useEffect(() => {
    ;(async () => {
      await Promise.all([loadServices(), loadWatchlist()])
    })()
  }, [loadServices, loadWatchlist])

  useEffect(() => {
    ;(async () => { await fetchRecommendations(false) })()
  }, [fetchRecommendations])

  // Clear polling interval on unmount to prevent state updates on dead component
  useEffect(() => {
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [])

  // Reset progress when a build finishes (render-phase adjustment, React's
  // recommended alternative to a state-resetting effect).
  const [prevBuilding, setPrevBuilding] = useState(building)
  if (building !== prevBuilding) {
    setPrevBuilding(building)
    if (!building) setBuildProgress(0)
  }

  // Animate progress bar while building — asymptotic curve toward 95%
  useEffect(() => {
    if (!building) return
    const tick = setInterval(() => {
      const elapsed = buildStartRef.current ? (Date.now() - buildStartRef.current) / 1000 : 0
      setBuildProgress(95 * (1 - Math.exp(-elapsed / 150)))
    }, 1000)
    return () => clearInterval(tick)
  }, [building])

  // Turns until the turn it is on completes after loading ends, so the glyph
  // comes to rest upright instead of unwinding (as Home's does)
  const [spinning, setSpinning] = useState(false)
  const handleShuffle = useCallback(async () => {
    setSpinning(true)
    await fetchRecommendations(true)
  }, [fetchRecommendations])

  // No explicit refetch here: changing the state changes fetchRecommendations'
  // identity, and the effect above refetches with the *new* params. Calling it
  // directly would double-fetch using the stale closure.
  const handleMatureChange = useCallback((checked) => {
    setMatureEnabled(checked)
    localStorage.setItem('matureEnabled', checked ? 'true' : 'false')
  }, [])

  const handleHideRequestedChange = useCallback((checked) => {
    setHideRequested(checked)
    localStorage.setItem('hideRequested', checked ? 'true' : 'false')
  }, [])

  // Morphs the clicked poster into the modal's poster where the browser
  // supports view transitions; a plain state update everywhere else.
  const handleOpenModal = useCallback((item) => {
    withViewTransition(() => setSelectedItem(item))
  }, [])

  const handleToggleWatchlist = useCallback(async (item) => {
    const ratingKey = item.ratingKey
    const isInWatchlist = watchlistCache[ratingKey] || false
    try {
      if (isInWatchlist) {
        await watchlistApi.removeFromWatchlist(ratingKey)
        setWatchlistCache(prev => { const next = { ...prev }; delete next[ratingKey]; return next })
        toastSuccess(t('Removed from watchlist'))
      } else {
        await watchlistApi.addToWatchlist(ratingKey)
        setWatchlistCache(prev => ({ ...prev, [ratingKey]: true }))
        toastSuccess(t('Added to watchlist'))
      }
    } catch (e) {
      toastError(e.message || t('Watchlist action failed'))
    }
  }, [watchlistCache, toastSuccess, toastError, t])

  const handleNotify = useCallback(async (item) => {
    try {
      await exploreApi.followRecommendation(item.tmdbId, item.mediaType)
      setRecommendations(prev => {
        if (!prev) return prev
        const updateItem = (items) => items.map(i => {
          if (i.tmdbId === item.tmdbId && i.mediaType === item.mediaType) {
            return { ...i, isMyRequest: true, badgeRequested: true }
          }
          return i
        })
        return {
          topPicks: updateItem(prev.topPicks || []),
          movies: updateItem(prev.movies || []),
          tvShows: updateItem(prev.tvShows || []),
          anime: updateItem(prev.anime || []),
          trendingMovies: updateItem(prev.trendingMovies || []),
          trendingTV: updateItem(prev.trendingTV || []),
          upcomingMovies: updateItem(prev.upcomingMovies || []),
          upcomingTV: updateItem(prev.upcomingTV || []),
        }
      })
      toastSuccess(t("You'll be notified when {{title}} is available", { title: item.title }))
    } catch (e) {
      // 409 requestable: nobody has a live request for it any more (the card
      // is stale) — open the request dialog instead of a dead end
      if (e.status === 409 && e.details?.requestable) setRequestItem(item)
      else toastError(e.message || t('Notify failed'))
    }
  }, [toastSuccess, toastError, t])

  // Offered back as an undo rather than guarded by a confirm — see Home.
  const handleDismiss = useCallback(async (item) => {
    const matches = (i) => i.tmdbId === item.tmdbId && i.mediaType === item.mediaType
    const positions = capturePositions(recommendations, matches)
    try {
      await exploreApi.dismissRecommendation(item.tmdbId, item.mediaType)
      setSelectedItem(prev => prev && prev.tmdbId === item.tmdbId ? null : prev)
      setRecommendations(prev => {
        if (!prev) return prev
        const filterItems = (items) => items.filter(i => !matches(i))
        return {
          topPicks: filterItems(prev.topPicks || []),
          movies: filterItems(prev.movies || []),
          tvShows: filterItems(prev.tvShows || []),
          anime: filterItems(prev.anime || []),
          trendingMovies: filterItems(prev.trendingMovies || []),
          trendingTV: filterItems(prev.trendingTV || []),
          upcomingMovies: filterItems(prev.upcomingMovies || []),
          upcomingTV: filterItems(prev.upcomingTV || []),
        }
      })
      toastUndo(t('Not interested'), t('Undo'), async () => {
        try {
          await blacklistApi.removeExploreFromBlacklist(item.tmdbId, item.mediaType)
          setRecommendations(prev => restorePositions(prev, positions, item, matches))
          toastSuccess(t('Restored'))
        } catch (e) {
          toastError(t('Restore failed'))
        }
      })
    } catch (e) {
      toastError(t('Dismiss failed'))
    }
  }, [recommendations, toastUndo, toastSuccess, toastError, t])

  const openRequestDialog = useCallback((item) => {
    setRequestItem(item)
    setSelectedItem(null)
  }, [])

  const handleRequestSubmitted = useCallback((item) => {
    setRecommendations(prev => {
      if (!prev) return prev
      const updateItem = (items) => items.map(i => {
        if (i.tmdbId === item.tmdbId && i.mediaType === item.mediaType) {
          return { ...i, isMyRequest: true, badgeRequested: true }
        }
        return i
      })
      return {
        topPicks: updateItem(prev.topPicks || []),
        movies: updateItem(prev.movies || []),
        tvShows: updateItem(prev.tvShows || []),
        anime: updateItem(prev.anime || []),
        trendingMovies: updateItem(prev.trendingMovies || []),
        trendingTV: updateItem(prev.trendingTV || []),
        upcomingMovies: updateItem(prev.upcomingMovies || []),
        upcomingTV: updateItem(prev.upcomingTV || []),
      }
    })
  }, [])

  const filteredRecommendations = useMemo(() => {
    if (!recommendations) return null
    if (matureEnabled) return recommendations
    const filterItems = (items) => items.filter(item => {
      return !item.contentRating || !MATURE_RATINGS.has(item.contentRating.toLowerCase())
    })
    return {
      topPicks: filterItems(recommendations.topPicks || []),
      movies: filterItems(recommendations.movies || []),
      tvShows: filterItems(recommendations.tvShows || []),
      anime: filterItems(recommendations.anime || []),
      trendingMovies: filterItems(recommendations.trendingMovies || []),
      trendingTV: filterItems(recommendations.trendingTV || []),
      upcomingMovies: filterItems(recommendations.upcomingMovies || []),
      upcomingTV: filterItems(recommendations.upcomingTV || []),
    }
  }, [recommendations, matureEnabled])

  // Second filter layer: the "hide requested" toggle on top of the mature
  // filter. Memoized so the array props passed to each ExploreSection stay
  // referentially stable and the memoized sections can skip re-rendering.
  const visibleRecs = useMemo(() => {
    const lists = filteredRecommendations || {}
    const hide = (items) => {
      if (!items) return []
      if (hideRequested) return items.filter(i => !i.isMyRequest && !i.badgeRequested)
      return items
    }
    return {
      topPicks: hide(lists.topPicks),
      movies: hide(lists.movies),
      tvShows: hide(lists.tvShows),
      anime: hide(lists.anime),
      trendingMovies: hide(lists.trendingMovies),
      trendingTV: hide(lists.trendingTV),
      upcomingMovies: hide(lists.upcomingMovies),
      upcomingTV: hide(lists.upcomingTV),
    }
  }, [filteredRecommendations, hideRequested])

  return (
    <>
      <SpotlightHero
        items={visibleRecs.topPicks}
        loading={loading}
        onOpenModal={handleOpenModal}
        onToggleWatchlist={handleToggleWatchlist}
        onRequest={openRequestDialog}
        onNotify={handleNotify}
        isInWatchlist={(it) => !!(it?.ratingKey && watchlistCache[it.ratingKey])}
      />
      <main className="main-content">
        {building && (
          <div style={{ padding: '28px 24px 20px', maxWidth: '480px', margin: '0 auto' }}>
            <p style={{ color: 'var(--text-primary)', fontWeight: 600, marginBottom: '6px' }}>{t('Building your recommendations…')}</p>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginBottom: '14px' }}>{t('Analyzing your watch history and preferences. This takes a few minutes on first run.')}</p>
            <div style={{ background: 'var(--bg-secondary)', borderRadius: '999px', height: '8px', overflow: 'hidden', border: '1px solid var(--border)' }}>
              <div style={{ height: '100%', width: `${buildProgress}%`, background: 'var(--accent)', borderRadius: '999px', transition: 'width 1s linear' }} />
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', marginTop: '6px', textAlign: 'right' }}>{Math.round(buildProgress)}%</p>
          </div>
        )}
        <div className="hero">
          <h1 className="hero-title">Diskovarr <span className="accent">{t('Requests')}</span></h1>
          <p className="hero-sub">{t('Everything here is')} <strong>{t('not yet in the library')}</strong> — {t('picked for your taste based on your watch history.')}</p>
          <div className="hero-controls hero-controls-split">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <ToggleSwitch
                checked={matureEnabled}
                onChange={handleMatureChange}
                label={t('Show mature content (R & TV-MA)')}
              />
              <ToggleSwitch
                checked={hideRequested}
                onChange={handleHideRequestedChange}
                label={t('Hide requested')}
              />
            </div>
            <button
              type="button"
              className="btn-shuffle-all"
              title={t('Refresh picks')}
              onClick={handleShuffle}
              disabled={loading}
              style={spinning ? { animation: 'spin 0.6s linear infinite' } : undefined}
              onAnimationIteration={() => { if (!loading) setSpinning(false) }}
              onAnimationEnd={() => setSpinning(false)}
            >
              ↺
            </button>
          </div>
        </div>

        {loading ? (
          <>
            <section className="section" id="section-top-picks">
              <div className="section-header">
                <h2 className="section-title">{t('Top Picks for You')}</h2>
                <span className="section-badge">{t('Outside Your Library')}</span>
              </div>
              <SkeletonLoader count={12} rows={2} />
            </section>
            <section className="section" id="section-movies">
              <div className="section-header">
                <h2 className="section-title">{t('Movies')}</h2>
              </div>
              <SkeletonLoader count={12} rows={2} />
            </section>
            <section className="section" id="section-tv">
              <div className="section-header">
                <h2 className="section-title">{t('TV Shows')}</h2>
              </div>
              <SkeletonLoader count={12} rows={2} />
            </section>
            <section className="section" id="section-anime">
              <div className="section-header">
                <h2 className="section-title">{t('Anime')}</h2>
              </div>
              <SkeletonLoader count={12} rows={2} />
            </section>
          </>
        ) : (
          <>
            <ExploreSection
                id="section-top-picks"
                title="Top Picks for You"
                badge="Outside Your Library"
                items={visibleRecs.topPicks}
                watchlistCache={watchlistCache}
                onOpenModal={handleOpenModal}
                onToggleWatchlist={handleToggleWatchlist}
                onNotify={handleNotify}
                onRequest={openRequestDialog}
                onDismiss={handleDismiss}
              />

            <ExploreSection
                id="section-movies"
                title="Movies"
                items={visibleRecs.movies}
                watchlistCache={watchlistCache}
                onOpenModal={handleOpenModal}
                onToggleWatchlist={handleToggleWatchlist}
                onNotify={handleNotify}
                onRequest={openRequestDialog}
                onDismiss={handleDismiss}
              />

            <ExploreSection
                id="section-tv"
                title="TV Shows"
                items={visibleRecs.tvShows}
                watchlistCache={watchlistCache}
                onOpenModal={handleOpenModal}
                onToggleWatchlist={handleToggleWatchlist}
                onNotify={handleNotify}
                onRequest={openRequestDialog}
                onDismiss={handleDismiss}
              />

            <ExploreSection
                id="section-anime"
                title="Anime"
                items={visibleRecs.anime}
                watchlistCache={watchlistCache}
                onOpenModal={handleOpenModal}
                onToggleWatchlist={handleToggleWatchlist}
                onNotify={handleNotify}
                onRequest={openRequestDialog}
                onDismiss={handleDismiss}
              />

            <section className="section" id="section-genre-browse">
              <div className="section-header">
                <h2 className="section-title">{t('Browse by Genre')}</h2>
              </div>
              <GenreTiles linkFor={genreLink} />
            </section>

            {(filteredRecommendations?.trendingMovies?.length || 0) >= 8 && (
              <ExploreSection
                  id="section-trending-movies"
                  title="Trending Movies"
                  badge="Outside Your Library"
                  items={visibleRecs.trendingMovies}
                  watchlistCache={watchlistCache}
                  onOpenModal={handleOpenModal}
                  onToggleWatchlist={handleToggleWatchlist}
                  onNotify={handleNotify}
                  onRequest={openRequestDialog}
                  onDismiss={handleDismiss}
              />
            )}

            {(filteredRecommendations?.trendingTV?.length || 0) >= 8 && (
              <ExploreSection
                  id="section-trending-tv"
                  title="Trending TV Shows"
                  badge="Outside Your Library"
                  items={visibleRecs.trendingTV}
                  watchlistCache={watchlistCache}
                  onOpenModal={handleOpenModal}
                  onToggleWatchlist={handleToggleWatchlist}
                  onNotify={handleNotify}
                  onRequest={openRequestDialog}
                  onDismiss={handleDismiss}
              />
            )}

            {(filteredRecommendations?.upcomingMovies?.length || 0) >= 8 && (
              <ExploreSection
                  id="section-upcoming-movies"
                  title="Upcoming Movies"
                  badge="Coming Soon"
                  badgeClass="badge-upcoming"
                  upcoming
                  items={visibleRecs.upcomingMovies}
                  watchlistCache={watchlistCache}
                  onOpenModal={handleOpenModal}
                  onToggleWatchlist={handleToggleWatchlist}
                  onNotify={handleNotify}
                  onRequest={openRequestDialog}
                  onDismiss={handleDismiss}
              />
            )}

            {(filteredRecommendations?.upcomingTV?.length || 0) >= 8 && (
              <ExploreSection
                  id="section-upcoming-tv"
                  title="Upcoming TV Shows"
                  badge="Coming Soon"
                  badgeClass="badge-upcoming"
                  upcoming
                  items={visibleRecs.upcomingTV}
                  watchlistCache={watchlistCache}
                  onOpenModal={handleOpenModal}
                  onToggleWatchlist={handleToggleWatchlist}
                  onNotify={handleNotify}
                  onRequest={openRequestDialog}
                  onDismiss={handleDismiss}
              />
            )}
          </>
        )}
      </main>

      {selectedItem && (
        <DetailModal
          item={{
            ...selectedItem,
            type: selectedItem.mediaType === 'tv' ? 'show' : 'movie',
            thumb: selectedItem.posterUrl,
            art: selectedItem.backdropUrl,
            mediaType: selectedItem.mediaType,
            inLibrary: !!selectedItem.ratingKey,
          }}
          onClose={() => setSelectedItem(null)}
          onRequest={openRequestDialog}
          onNotify={() => {
            setRequestItem(selectedItem)
            setSelectedItem(null)
          }}
        />
      )}

      <RequestModal
        item={requestItem}
        services={services}
        onClose={() => setRequestItem(null)}
        onSubmitted={handleRequestSubmitted}
      />
    </>
  )
}
