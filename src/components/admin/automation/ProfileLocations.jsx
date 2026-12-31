import React from 'react'
import { useTranslation } from 'react-i18next'

// Which Plex library folders a deletion profile may touch. `value` is a list of
// paths, [] for every folder, or null while nothing has been chosen.
export default function ProfileLocations({ locations, error, value, onChange }) {
  const { t } = useTranslation()
  if (error) return <div style={{ fontSize: 12, color: 'var(--error, #e57373)', marginBottom: 14 }}>{error}</div>

  const known = new Set(locations.map(l => l.path))
  // A saved folder Plex no longer lists stays visible, so it can be removed
  const rows = [
    ...locations,
    ...(value || []).filter(p => !known.has(p)).map(path => ({ path, title: t('no longer in Plex') })),
  ]
  if (rows.length === 0) return null
  const all = value !== null && value.length === 0
  const toggle = (path) => {
    const current = value || []
    const next = current.includes(path) ? current.filter(p => p !== path) : [...current, path]
    onChange(next.length > 0 ? next : null)
  }

  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, marginBottom: 14 }}>
      <label className="conn-field-label" style={{ marginBottom: 6, display: 'block' }}>{t('Delete only from these library folders')}</label>
      {rows.map(l => (
        <label key={l.path} style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 13, padding: '3px 0', cursor: 'pointer' }}>
          <input type="checkbox" className="themed-checkbox" checked={(value || []).includes(l.path)} onChange={() => toggle(l.path)} />
          <span style={{ minWidth: 0 }}>
            <span style={{ overflowWrap: 'anywhere' }}>{l.path}</span>
            <span style={{ color: 'var(--text-muted)' }}> · {l.title}{l.riven ? ` · ${t('Riven / debrid')}` : ''}</span>
          </span>
        </label>
      ))}
      <label style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 13, padding: '3px 0', cursor: 'pointer' }}>
        <input type="checkbox" className="themed-checkbox" checked={all} onChange={() => onChange(all ? null : [])} />
        <span>{t('Every folder')}</span>
      </label>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
        {t('A title that also has files outside the chosen folders is always kept.')}
      </div>
    </div>
  )
}
