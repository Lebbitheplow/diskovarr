'use strict';

// Debrid torrents whose title is already gone from Riven but whose delete
// failed. Nothing else remembers them, so the names are kept in settings and
// retried by the next run.

const db = require('../../db/database');
const debridClient = require('../debridClient');
const logger = require('../logger');

const KEY = 'deletion_pending_torrents';

function read() {
  try {
    const rows = JSON.parse(db.getSetting(KEY, '[]'));
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

function add(provider, names) {
  const rows = read();
  for (const name of names) {
    if (!rows.some(r => r.provider === provider && r.name === name)) rows.push({ provider, name });
  }
  db.setSetting(KEY, JSON.stringify(rows));
}

/**
 * Retry the leftovers. `index` (rivenIndex) must be freshly built: a torrent a
 * title has started using again since is dropped from the list, not deleted.
 */
async function retry(index) {
  const rows = read();
  if (rows.length === 0 || !index?.account) return 0;
  const { account } = index;
  const keep = [];
  let deleted = 0;
  for (const row of rows) {
    if (row.provider !== account.provider) { keep.push(row); continue; }
    if (index.torrentUsers.has(row.name)) continue;
    try {
      for (const id of index.accountTorrents.get(row.name) || []) {
        await debridClient.deleteTorrent(account, id);
        deleted++;
      }
      index.accountTorrents.delete(row.name);
    } catch (e) {
      keep.push(row);
      logger.warn(`[deletion] retry failed for torrent "${row.name}": ${e.message}`);
    }
  }
  db.setSetting(KEY, JSON.stringify(keep));
  if (deleted) logger.info(`[deletion] deleted ${deleted} torrent(s) left over from an earlier run`);
  return deleted;
}

module.exports = { add, retry, read };
