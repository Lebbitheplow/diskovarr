import React from 'react'
import { useTranslation } from 'react-i18next'

const PHASES = {
  starting: 'Starting',
  syncing: 'Refreshing watchlists and watch history',
  evaluating: 'Checking titles',
  indexing: "Reading Riven's library (this can take several minutes)",
  deleting: 'Deleting',
}

const TRASH = {
  emptied: 'trash emptied',
  held: 'trash not emptied: too many other items are marked missing, check your storage mounts',
  not_noticed: 'Plex still lists the deleted titles, will retry tonight',
  empty_incomplete: 'trash partly emptied, will retry tonight',
  error: 'failed, will retry tonight',
}

// Progress of the current run and the state of the Plex rescan that follows it.
export default function DeletionStatus({ status }) {
  const { t } = useTranslation()
  if (!status) return null
  const { activity, plex, pendingTorrents } = status
  const last = plex?.last
  const line = { fontSize: 12, color: 'var(--text-muted)' }
  return (
    <div style={{ marginBottom: 12 }}>
      {activity && (
        <div style={{ ...line, color: 'var(--accent)' }}>
          {t(PHASES[activity.phase] || activity.phase)}
          {activity.total > 0 && ` (${activity.done}/${activity.total})`}…
        </div>
      )}
      {plex?.busy && (
        <div style={line}>{t('Waiting for Plex to rescan and drop {{n}} deleted title(s), then emptying its trash…', { n: plex.pending })}</div>
      )}
      {!plex?.busy && last && (
        <div style={line}>
          {t('Last Plex cleanup')} {new Date(last.at * 1000).toLocaleString()}: {last.sections.map(s =>
            `${t('library')} ${s.sectionId}, ${t(TRASH[s.status] || s.status)}`).join('; ')}
        </div>
      )}
      {pendingTorrents > 0 && <div style={line}>{t('{{n}} debrid torrent(s) could not be deleted yet, will retry tonight', { n: pendingTorrents })}</div>}
    </div>
  )
}
