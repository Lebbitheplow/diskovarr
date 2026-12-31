'use strict';

// What Riven holds, indexed for deletion: which Riven title owns each library
// folder, and which titles use each debrid torrent. One torrent can serve
// several titles (a trilogy pack), so a torrent may only be deleted once no
// other title uses it. Riven has no bulk endpoint for this, so the index is
// built from every title's item tree, which takes minutes on a large library.

const rivenClient = require('../rivenClient');
const debridClient = require('../debridClient');
const logger = require('../logger');

const CONCURRENCY = 4;

let cached = null;   // { index, builtAt }
let building = null; // in-flight build

// "movies/Heat (1995) {imdb-tt…}": the title's folder inside Riven's library.
// Matched anywhere in the path, since Plex may see the library below another
// mount point (/home/me/docker/mnt/debrid/library vs /mnt/debrid/library).
function titleDir(file, libraryPath) {
  const marker = `${libraryPath}/`;
  const at = String(file).indexOf(marker);
  if (at < 0) return null;
  const parts = file.slice(at + marker.length).split('/');
  return parts.length >= 3 ? parts.slice(0, 2).join('/') : null;
}

const isRivenFile = (file, libraryPath) => !!libraryPath && String(file).includes(`${libraryPath}/`);

function addTitle(index, tree) {
  const title = {
    id: String(tree.id), title: tree.title || null,
    type: String(tree.type || '').toLowerCase() === 'movie' ? 'movie' : 'show',
    tmdbId: tree.tmdb_id || null, tvdbId: tree.tvdb_id || null,
    torrents: rivenClient.collectFolders(tree),
  };
  const dirs = new Set(rivenClient.collectSymlinkPaths(tree).map(p => titleDir(p, index.libraryPath)).filter(Boolean));
  if (dirs.size === 0 && title.torrents.length === 0) return;
  title.dirs = [...dirs];
  index.titles.set(title.id, title);
  for (const dir of dirs) {
    if (!index.byDir.has(dir)) index.byDir.set(dir, new Set());
    index.byDir.get(dir).add(title.id);
  }
  for (const name of title.torrents) {
    if (!index.torrentUsers.has(name)) index.torrentUsers.set(name, new Set());
    index.torrentUsers.get(name).add(title.id);
  }
}

// Any title that can't be read fails the build: an unread title could be the
// other user of a torrent about to be deleted.
async function build() {
  const startedAt = Date.now();
  const index = {
    libraryPath: await rivenClient.getLibraryPath(),
    titles: new Map(), byDir: new Map(), torrentUsers: new Map(),
    account: null, accountTorrents: new Map(),
  };
  if (!index.libraryPath) throw new Error('Riven did not report its library path');

  const ids = await rivenClient.listTitleIds();
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < ids.length) {
      const id = ids[next++];
      let tree;
      try {
        tree = await rivenClient.getItemById(id);
      } catch {
        tree = await rivenClient.getItemById(id); // one retry, then the build fails
      }
      if (tree) addTitle(index, tree); // null: removed since the listing
    }
  }).map(p => p.catch(e => { next = ids.length; throw e; })));

  index.account = await rivenClient.getDebridAccount();
  if (index.account) {
    for (const torrent of await debridClient.listTorrents(index.account)) {
      for (const name of torrent.names.filter(Boolean)) {
        if (!index.accountTorrents.has(name)) index.accountTorrents.set(name, new Set());
        index.accountTorrents.get(name).add(torrent.id);
      }
    }
  }
  logger.info(`[deletion] Riven index: ${index.titles.size} titles, ${index.torrentUsers.size} torrents in use,`
    + ` ${index.accountTorrents.size} in the debrid account (${Math.round((Date.now() - startedAt) / 1000)}s)`);
  return index;
}

/** The index, rebuilt when older than maxAgeMs. Concurrent callers share a build. */
async function load({ maxAgeMs = 0 } = {}) {
  if (cached && Date.now() - cached.builtAt < maxAgeMs) return cached.index;
  if (!building) {
    building = build()
      .then(index => { cached = { index, builtAt: Date.now() }; return index; })
      .finally(() => { building = null; });
  }
  return building;
}

/** The last built index if it is recent enough, without waiting for a build. */
function peek({ maxAgeMs }) {
  return cached && Date.now() - cached.builtAt < maxAgeMs ? cached.index : null;
}

/** folder -> Plex titles with files in it, from a libraryFiles map. */
function mapDirUsers(files, libraryPath) {
  const users = new Map();
  for (const [ratingKey, paths] of files) {
    for (const file of paths) {
      const dir = titleDir(file, libraryPath);
      if (!dir) continue;
      if (!users.has(dir)) users.set(dir, new Set());
      users.get(dir).add(ratingKey);
    }
  }
  return users;
}

/**
 * What removing one Plex title from Riven involves:
 * { titles, torrents, sharedTorrents, freeable } or { blocked: reason }.
 * `freeable` counts the torrents that would leave the debrid account.
 */
function planRemoval({ ratingKey, files, dirUsers, index }) {
  const dirs = new Set();
  for (const file of files) {
    if (!isRivenFile(file, index.libraryPath)) return { blocked: "has files outside Riven's library" };
    const dir = titleDir(file, index.libraryPath);
    if (!dir) return { blocked: 'has files loose in the library folder' };
    dirs.add(dir);
  }
  if (dirs.size === 0) return { blocked: 'has no files' };

  const ids = new Set();
  for (const dir of dirs) {
    const owners = index.byDir.get(dir);
    if (!owners) return { blocked: `Riven doesn't track its folder "${dir}"` };
    // Riven removes the whole folder, so nothing else may live in it
    if ([...(dirUsers.get(dir) || [])].some(key => key !== String(ratingKey))) {
      return { blocked: 'shares its folder with another Plex title' };
    }
    for (const id of owners) ids.add(id);
  }
  const titles = [...ids].map(id => index.titles.get(id));
  // Nor may a Riven title keep files in a folder that isn't this Plex title's
  if (titles.some(t => t.dirs.some(dir => !dirs.has(dir) && dirUsers.has(dir)))) {
    return { blocked: 'Riven also stores it as another Plex title' };
  }

  const torrents = [];
  const sharedTorrents = [];
  for (const name of new Set(titles.flatMap(t => t.torrents))) {
    const shared = [...index.torrentUsers.get(name)].some(id => !ids.has(id));
    (shared ? sharedTorrents : torrents).push(name);
  }
  const freeable = torrents.reduce((n, name) => n + (index.accountTorrents.get(name)?.size || 0), 0);
  return { titles, torrents, sharedTorrents, freeable };
}

/** Forget a removed title, so the last title using a shared pack frees it. */
function forgetTitle(index, id) {
  index.titles.delete(id);
  for (const map of [index.byDir, index.torrentUsers]) {
    for (const [key, users] of map) if (users.delete(id) && users.size === 0) map.delete(key);
  }
}

module.exports = { load, peek, planRemoval, mapDirUsers, forgetTitle, isRivenFile, titleDir, _reset: () => { cached = null; building = null; } };
