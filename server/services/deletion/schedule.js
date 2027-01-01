'use strict';

// When deletion profiles run. Deleting happens once a night, in the hour the
// admin picked; a restart only re-evaluates, so it never deletes at noon.

const db = require('../../db/database');
const logger = require('../logger');
const plexCleanup = require('./plexCleanup');
const deletionService = require('.');

const HOUR_KEY = 'deletion_run_hour';
const LAST_KEY = 'deletion_last_nightly';
const DEFAULT_HOUR = 3;
const CHECK_MS = 5 * 60 * 1000;

function getRunHour() {
  const hour = Number(db.getSetting(HOUR_KEY, String(DEFAULT_HOUR)));
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_HOUR;
}

const setRunHour = (hour) => db.setSetting(HOUR_KEY, String(hour));

const dayOf = (date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;

/** Due when it's the chosen hour (server time) and today's run hasn't started. */
const isDue = (date, hour, lastDay) => date.getHours() === hour && dayOf(date) !== lastDay;

async function tick(now = new Date()) {
  if (!isDue(now, getRunHour(), db.getSetting(LAST_KEY, ''))) return false;
  // A manual run is in progress: try again at the next check
  if (deletionService.getStatus().activity) return false;
  db.setSetting(LAST_KEY, dayOf(now));
  await deletionService.runProfiles();
  // Titles a restart or a held trash left behind; a run with deletions already
  // started this, and it only runs once at a time
  if (plexCleanup.pendingCount() > 0) plexCleanup.processQueue().catch(e => logger.warn(`[deletion] Plex cleanup failed: ${e.message}`));
  return true;
}

function start() {
  const warn = (err) => logger.warn(`Deletion profile run failed: ${err.message}`);
  setTimeout(() => {
    deletionService.runProfiles({ allowDelete: false }).catch(warn);
    if (plexCleanup.pendingCount() > 0) plexCleanup.processQueue().catch(warn);
  }, 5 * 60 * 1000);
  setInterval(() => tick().catch(warn), CHECK_MS);
}

module.exports = { start, tick, isDue, getRunHour, setRunHour };
