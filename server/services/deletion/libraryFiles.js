'use strict';

// Where Plex titles are stored on disk. A library section can span several
// folders (a NAS share next to a debrid mount), and deletion profiles can be
// limited to some of them, so evaluation needs the real file paths rather than
// the section id. Plex is asked at run time: paths change when a title is
// re-downloaded, and nothing is deleted on remembered ones.

const plexService = require('../plex');

const PLEX_HEADERS = {
  'Accept': 'application/json',
  'X-Plex-Client-Identifier': 'diskovarr-app',
  'X-Plex-Product': 'Diskovarr',
};
const PAGE_SIZE = 2000;

async function plexRequest(path, { method = 'GET' } = {}) {
  const res = await fetch(`${plexService.getPlexUrl()}${path}`, {
    method,
    headers: { ...PLEX_HEADERS, 'X-Plex-Token': plexService.getPlexToken() },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const err = new Error(`Plex API error ${res.status} for ${method} ${path}`);
    err.status = res.status;
    throw err;
  }
  const text = await res.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

const trimSlash = (p) => String(p || '').replace(/[\\/]+$/, '');

// True when `file` sits inside `dir` (whole path segments, not a prefix match).
function isUnder(file, dir) {
  const base = trimSlash(dir);
  return !!base && (file.startsWith(`${base}/`) || file.startsWith(`${base}\\`));
}

// Every folder of the movie and show sections: [{ sectionId, title, type, path }]
async function getLocations() {
  const json = await plexRequest('/library/sections');
  return (json?.MediaContainer?.Directory || [])
    .filter(s => s.type === 'movie' || s.type === 'show')
    .flatMap(s => (s.Location || []).map(l => ({
      sectionId: String(s.key), title: s.title, type: s.type, path: trimSlash(l.path),
    })));
}

/**
 * Read the file paths of every title in the given sections.
 * sections: [{ sectionId, type: 'movie'|'show' }]. Returns
 * { files: Map ratingKey -> string[], newestEpisodeAt: Map showKey -> ts }.
 * Throws when any page fails: a partial answer could hide a file that
 * protects a title.
 */
async function loadFiles(sections) {
  const files = new Map();
  const newestEpisodeAt = new Map();
  for (const { sectionId, type } of sections) {
    for (let start = 0; ;) {
      const json = await plexRequest(
        `/library/sections/${sectionId}/all?type=${type === 'show' ? 4 : 1}`
        + `&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`);
      const container = json?.MediaContainer;
      if (!container) throw new Error(`Plex returned no listing for section ${sectionId}`);
      const rows = container.Metadata || [];
      for (const row of rows) {
        const key = String((type === 'show' ? row.grandparentRatingKey : row.ratingKey) || '');
        if (!key) continue;
        if (!files.has(key)) files.set(key, []);
        for (const media of row.Media || []) {
          for (const part of media.Part || []) if (part.file) files.get(key).push(part.file);
        }
        if (type === 'show') newestEpisodeAt.set(key, Math.max(newestEpisodeAt.get(key) || 0, row.addedAt || 0));
      }
      start += rows.length;
      const total = Number(container.totalSize ?? container.size ?? 0);
      if (start >= total) break;
      if (rows.length === 0) throw new Error(`Plex listing for section ${sectionId} stopped at ${start} of ${total}`);
    }
  }
  return { files, newestEpisodeAt };
}

// Files of the sections that own any of `paths` (a profile's folders).
async function loadFilesForPaths(paths) {
  const wanted = new Set(paths.map(trimSlash));
  const sections = new Map();
  for (const loc of await getLocations()) {
    if (wanted.has(loc.path)) sections.set(loc.sectionId, { sectionId: loc.sectionId, type: loc.type });
  }
  return loadFiles([...sections.values()]);
}

module.exports = { plexRequest, isUnder, trimSlash, getLocations, loadFiles, loadFilesForPaths };
