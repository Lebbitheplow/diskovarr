// Deletion profile runner. Modes per profile: dry_run records matches only,
// review queues matches for admin approval, auto deletes after the grace
// period (nightly, see schedule.js). With no enabled profiles the run is a no-op — the app never deletes
// anything unless the admin explicitly configured a profile.
const db = require('../../db/database');
const automation = require('../../db/automation');
const plexService = require('../plex');
const rivenClient = require('../rivenClient');
const evaluator = require('./evaluator');
const executor = require('./executor');
const plexCleanup = require('./plexCleanup');
const pendingTorrents = require('./pendingTorrents');
const rivenIndex = require('./rivenIndex');
const { buildContext, loadServerData, loadPlaying, refreshProtections, refreshLive, isRivenManaged } = require('./context');
const logger = require('../logger');

// A run that only reports may use a Riven index this old; deleting never does.
const REPORT_INDEX_AGE_MS = 6 * 3600 * 1000;
// Consecutive failures that mean a service is down rather than one odd title.
const MAX_CONSECUTIVE_FAILURES = 3;
// A run without a limit can take an hour: how often it looks again at what
// people watch and watchlist meanwhile.
const RECHECK_MS = 2 * 60 * 1000;

// Progress of the run in flight, for the admin page.
let activity = null;
const setPhase = (phase, extra = {}) => { if (activity) activity = { ...activity, phase, done: 0, total: 0, ...extra }; };
let lastApproval = null;

class BusyError extends Error {
  constructor() { super('A deletion run is already in progress'); this.name = 'BusyError'; }
}

// One run at a time: scheduled, manual and approval runs share the candidates.
async function exclusive(kind, fn) {
  if (activity) throw new BusyError();
  activity = { kind, phase: 'starting', startedAt: Math.floor(Date.now() / 1000), done: 0, total: 0 };
  try { return await fn(); } finally { activity = null; }
}

const getStatus = () => ({
  activity, lastApproval,
  plex: { busy: plexCleanup.isBusy(), pending: plexCleanup.pendingCount(), last: plexCleanup.lastResult() },
  pendingTorrents: pendingTorrents.read().length,
});

// Sections whose items may be deletion candidates. Jellyfin sections join the
// pool only while Jellyfin is enabled: their play stats come from the mirrored
// watch_history (source='jellyfin') and the fallback delete path is
// Jellyfin's own DELETE /Items/{id}. They follow the Jellyfin sync's own rule
// (jellyfin/library.js isFolderEnabled): every synced folder counts unless the
// admin explicitly disabled it, including folders never listed in settings.
function candidateSections() {
  const sectionIds = new Set([String(plexService.MOVIES_SECTION), String(plexService.TV_SECTION)]);
  try { for (const id of db.getEnabledSectionIds()) if (!String(id).startsWith('jf_')) sectionIds.add(String(id)); } catch {}
  const jellyfinEnabled = (() => { try { return require('../jellyfin').isEnabled(); } catch { return false; } })();
  if (jellyfinEnabled) {
    const library = require('../jellyfin/library');
    const synced = db.prepare("SELECT DISTINCT section_id FROM library_items WHERE source = 'jellyfin' AND section_id LIKE 'jf\\_%' ESCAPE '\\'").all();
    for (const { section_id: sid } of synced) {
      if (library.isFolderEnabled(String(sid).slice(library.SECTION_PREFIX.length))) sectionIds.add(String(sid));
    }
  }
  return [...sectionIds];
}

// An item belongs to its section's server (a stray cross-source row never does).
const matchesSectionSource = (item, sectionId) =>
  (item.source || 'plex') === (String(sectionId).startsWith('jf_') ? 'jellyfin' : 'plex');

function getAllLibraryItems() {
  const items = [];
  for (const sectionId of candidateSections()) {
    items.push(...db.getLibraryItemsFromDb(sectionId).filter(i => matchesSectionSource(i, sectionId)));
  }
  return items;
}

function candidateDetails(match, ctx) {
  const stats = evaluator.statsFor(match.item, ctx);
  return {
    reasons: match.reasons,
    fileSize: match.item.fileSize || null,
    addedAt: match.item.addedAt || null,
    lastPlayedAt: evaluator.lastWatchedAt(match.item, ctx),
    plays: stats ? stats.plays : 0,
    thumb: match.item.thumb || null,
    year: match.item.year || null,
    ...(match.plan ? { torrents: match.plan.freeable } : {}),
  };
}

// Bell + every active provider; each provider relays it only when its
// "Media deletion notices" (deletion) type is selected.
function notifyAdmins(title, body) {
  try {
    const { enqueueForUser } = require('../notificationAgents');
    for (const adminId of db.getPrivilegedUserIds()) {
      const notifId = db.createOrBundleNotification({ userId: adminId, type: 'deletion', title, body, data: {} });
      enqueueForUser({ notificationId: notifId, userId: adminId, payload: { type: 'deletion', title, body } });
    }
  } catch (e) {
    logger.warn(`[deletion] admin notification failed: ${e.message}`);
  }
}

// Why Riven can't, or shouldn't, remove a title it stores; null when it may.
// slotsOnly: "only titles that free a slot in the debrid account".
function rivenObjection(profile, plan) {
  if (plan.blocked) return plan.blocked;
  if (profile.exclusions?.debridSlotsOnly && plan.freeable === 0) return 'has no torrent of its own in the debrid account';
  return null;
}

const planFor = (item, ctx, index) => rivenIndex.planRemoval({
  ratingKey: item.ratingKey, files: ctx.files.get(String(item.ratingKey)) || [], dirUsers: ctx.dirUsers, index,
});

// Second pass for titles Riven stores, once its index is available.
function applyRivenPlans(profile, { matches, excluded }, ctx, index) {
  const kept = [];
  for (const match of matches) {
    if (!isRivenManaged(match.item, ctx)) { kept.push(match); continue; }
    const plan = planFor(match.item, ctx, index);
    if (rivenObjection(profile, plan)) excluded++;
    else kept.push({ ...match, plan });
  }
  return { matches: kept, excluded };
}

// Evaluate one profile without side effects (used by the preview endpoint).
// The Riven index takes minutes to build, so the preview uses the last one, or
// starts a build and says that the count is still too high.
async function previewProfile(profile) {
  const ctx = buildContext();
  if (evaluator.usesWatchData(profile) && !ctx.watchHistoryAvailable) {
    return { error: 'This profile uses watch-history criteria but no watch history has synced yet (is Tautulli configured?)' };
  }
  try {
    await loadServerData(ctx, [profile]);
  } catch (e) {
    return { error: `Could not read library data: ${e.message}` };
  }
  let result = evaluator.evaluateProfile(profile, getAllLibraryItems(), ctx);
  let torrentsPending = false;
  if (result.matches.some(m => isRivenManaged(m.item, ctx))) {
    const index = rivenIndex.peek({ maxAgeMs: REPORT_INDEX_AGE_MS });
    if (index) {
      result = applyRivenPlans(profile, result, ctx, index);
    } else {
      torrentsPending = true;
      rivenIndex.load({ maxAgeMs: REPORT_INDEX_AGE_MS }).catch(e => logger.warn(`[deletion] Riven index failed: ${e.message}`));
    }
  }
  const { matches, excluded } = result;
  return {
    matches: matches.map(m => ({
      ratingKey: m.item.ratingKey,
      title: m.item.title,
      year: m.item.year,
      type: m.item.type,
      thumb: m.item.thumb,
      fileSize: m.item.fileSize || null,
      reasons: m.reasons,
      ...(m.plan ? { torrents: m.plan.freeable } : {}),
    })),
    excluded,
    torrentsPending,
  };
}

// Why a stored candidate may no longer be deleted, or null if it still may.
// A review can sit in the queue for days: since then the title may have been
// watchlisted, watched, labelled into an exclusion, or the profile edited,
// disabled or switched to dry-run. Re-runs the same evaluation as a scheduled
// run, against current data, for just this item.
function ineligibleReason(profile, item, ctx, sections) {
  if (!profile.enabled) return 'profile is disabled';
  if (profile.mode === 'dry_run') return 'profile is in dry-run mode';
  if (!sections.includes(String(item.sectionId)) || !matchesSectionSource(item, item.sectionId)) {
    return 'library section is no longer evaluated';
  }
  if (evaluator.usesWatchData(profile) && !ctx.watchHistoryAvailable) return 'watch history unavailable';
  const result = evaluator.evaluateItem(profile, item, ctx);
  if (!result) return 'no longer matches the profile criteria';
  return result.excluded ? `now protected (${result.excluded})` : null;
}

// Torrent sharing for items deleted the ordinary way that Riven may also hold.
// false = could not be checked, so their torrents are kept.
async function indexForOrdinaryDeletes() {
  if (!rivenClient.isRivenEnabled() || !rivenClient.getRivenApiKey()) return null;
  try {
    return await rivenIndex.load();
  } catch (e) {
    logger.warn(`[deletion] Riven index failed, debrid torrents are kept this time: ${e.message}`);
    return false;
  }
}

// Rescan and trash can take an hour: runs on its own, reports only trouble.
function cleanUpMediaServers(items) {
  executor.refreshAndEmptyTrash(items).then(results => {
    for (const r of results || []) {
      if (r.status === 'held') {
        notifyAdmins('Plex trash not emptied',
          `${r.foreign} other items in this library are marked missing, which can mean a storage mount is offline. Check it, then empty the trash in Plex.`);
      } else if (r.status === 'not_noticed' || r.status === 'error') {
        notifyAdmins('Plex cleanup unfinished', `${r.remaining} deleted title(s) are still listed in Plex${r.error ? `: ${r.error}` : ''}. The next nightly run tries again.`);
      } else if (r.remaining > 0) {
        const more = r.remaining > r.remainingTitles.length ? ' and others' : '';
        notifyAdmins('Deleted titles still in Plex',
          `${r.remainingTitles.join(', ')}${more}: Plex still finds their files, so something was left behind in the library folder. The next nightly run looks again.`);
      }
    }
  }).catch(e => logger.warn(`[deletion] Plex cleanup failed: ${e.message}`));
}

// Delete specific candidate rows (admin-approved review items). Shared by the
// approve endpoint and the auto mode path. Each candidate is re-checked
// against current conditions first; one that no longer qualifies is skipped
// and recorded as dismissed with the reason (a later run re-queues it if it
// matches again). Pass the run's ctx and index to skip rebuilding them.
async function executeCandidates(candidateIds, { ctx = null, index = null } = {}) {
  const results = { deleted: 0, failed: 0, skipped: 0, freedBytes: 0, freedTorrents: 0, skippedItems: [] };
  // Only open candidates are executable — not deleted, dismissed or failed history
  const open = candidateIds.map(id => automation.getCandidateById(id))
    .filter(c => c && ['pending_review', 'matched'].includes(c.status));
  if (open.length === 0) return results;

  const profiles = new Map(open.map(c => [c.profileId, automation.getDeletionProfile(c.profileId)]));
  if (!ctx) {
    ctx = buildContext();
    await loadServerData(ctx, [...profiles.values()].filter(Boolean));
  }
  const sections = candidateSections();
  const items = new Map(open.map(c => [c.id, db.getLibraryItemByKey(c.ratingKey)]));
  const isRiven = (c) => items.get(c.id) && isRivenManaged(items.get(c.id), ctx);
  if (!index) {
    setPhase('indexing');
    // Required for Riven's own titles; advisory for the rest
    index = open.some(isRiven) ? await rivenIndex.load() : await indexForOrdinaryDeletes();
  }

  const removed = [];
  let failuresInARow = 0;
  setPhase('deleting', { total: open.length });
  let checkedAt = Date.now();
  for (const candidate of open) {
    if (Date.now() - checkedAt >= RECHECK_MS) {
      try {
        await refreshLive(ctx);
      } catch (e) {
        results.stopped = `Stopped: could not check what is playing (${e.message})`;
        logger.warn(`[deletion] ${results.stopped}`);
        break;
      }
      checkedAt = Date.now();
    }
    if (activity) activity.done++;
    const { id } = candidate;
    const profile = profiles.get(candidate.profileId);
    const item = items.get(id);
    if (!item || !profile) {
      automation.setCandidateStatus(id, 'failed', { error: !item ? 'item no longer in library' : 'profile missing' });
      results.failed++;
      continue;
    }
    const plan = isRiven(candidate) ? planFor(item, ctx, index) : null;
    const reason = ineligibleReason(profile, item, ctx, sections) || (plan && rivenObjection(profile, plan));
    if (reason) {
      automation.markCandidateIneligible(id, `Not deleted: ${reason}`);
      results.skipped++;
      results.skippedItems.push({ id, title: item.title, reason });
      logger.info(`[deletion] skipped "${item.title}" — ${reason}`);
      continue;
    }
    try {
      const { method, freedTorrents = 0 } = plan
        ? await executor.deleteViaRiven(item, plan, index)
        : await executor.deleteItem(item, profile, { index });
      automation.setCandidateStatus(id, 'deleted', { deleteMethod: method });
      results.deleted++;
      results.freedBytes += item.fileSize || 0;
      results.freedTorrents += freedTorrents;
      removed.push({ sectionId: item.sectionId, ratingKey: item.ratingKey, type: item.type });
      failuresInARow = 0;
    } catch (e) {
      automation.setCandidateStatus(id, 'failed', { error: e.message });
      results.failed++;
      logger.warn(`[deletion] failed to delete "${item.title}": ${e.message}`);
      if (++failuresInARow >= MAX_CONSECUTIVE_FAILURES) {
        results.stopped = `Stopped after ${failuresInARow} failures in a row: ${e.message}`;
        logger.warn(`[deletion] ${results.stopped}`);
        break;
      }
    }
  }
  if (removed.length > 0) cleanUpMediaServers(removed);
  return results;
}

/** Delete approved candidates in the background; progress is in getStatus(). */
function approveCandidates(ids) {
  if (activity) throw new BusyError();
  lastApproval = null;
  exclusive('approval', async () => {
    const ctx = buildContext();
    const profiles = [...new Set(ids.map(id => automation.getCandidateById(id)?.profileId).filter(Boolean))]
      .map(id => automation.getDeletionProfile(id)).filter(Boolean);
    await loadServerData(ctx, profiles);
    await loadPlaying(ctx);
    return executeCandidates(ids, { ctx });
  }).then(
    result => { lastApproval = { at: Date.now(), ...result }; },
    e => {
      logger.warn(`[deletion] approved deletion failed: ${e.message}`);
      lastApproval = { at: Date.now(), error: e.message };
    });
}

function summaryText(result) {
  const parts = [`Deleted ${result.deleted} title(s)`];
  if (result.freedTorrents) parts.push(`removed ${result.freedTorrents} debrid torrent(s)`);
  if (result.freedBytes) parts.push(`freed ${(result.freedBytes / 1e9).toFixed(1)} GB`);
  if (result.failed) parts.push(`${result.failed} failed`);
  return parts.join(', ') + (result.stopped ? `. ${result.stopped}` : '');
}

/**
 * Evaluate every enabled profile and, unless allowDelete is false, delete what
 * auto profiles have matched for longer than their grace period.
 */
async function runProfiles({ allowDelete = true } = {}) {
  const profiles = automation.getEnabledDeletionProfiles();
  if (profiles.length === 0) return { skipped: true };
  return exclusive('run', () => runEnabled(profiles, allowDelete));
}

async function runEnabled(profiles, allowDelete) {
  const deleting = allowDelete && profiles.some(p => p.mode === 'auto');
  let holdDeletes = null; // reason auto profiles only report this time
  if (deleting) {
    setPhase('syncing');
    try {
      await refreshProtections();
    } catch (e) {
      holdDeletes = `could not refresh watch history: ${e.message}`;
    }
  }

  setPhase('evaluating');
  const ctx = buildContext();
  let serverDataError = null;
  try {
    await loadServerData(ctx, profiles);
    if (deleting) await loadPlaying(ctx);
  } catch (e) {
    serverDataError = `could not read library data: ${e.message}`;
    holdDeletes = holdDeletes || serverDataError;
  }

  const items = getAllLibraryItems();
  const runSummary = {};
  const evaluated = [];
  for (const profile of profiles) {
    let error = null;
    if (evaluator.usesWatchData(profile) && !ctx.watchHistoryAvailable) error = 'watch history unavailable — profile skipped';
    else if (serverDataError && (profile.locations.length > 0 || evaluator.usesWatchDates(profile))) error = serverDataError;
    if (error) {
      runSummary[profile.id] = { error };
      logger.warn(`[deletion] profile "${profile.name}" skipped: ${error}`);
      continue;
    }
    evaluated.push({ profile, result: evaluator.evaluateProfile(profile, items, ctx) });
  }

  // Riven's index is slow to build, so only when a matched title needs it
  const usesRiven = ({ result }) => result.matches.some(m => isRivenManaged(m.item, ctx));
  let index = null;
  let indexError = null;
  if (evaluated.some(usesRiven) || (deleting && pendingTorrents.read().length > 0)) {
    setPhase('indexing');
    try {
      index = await rivenIndex.load({ maxAgeMs: deleting ? 0 : REPORT_INDEX_AGE_MS });
      if (deleting) await pendingTorrents.retry(index);
    } catch (e) {
      indexError = `could not read Riven's library: ${e.message}`;
      logger.warn(`[deletion] ${indexError}`);
    }
  }

  for (const entry of evaluated) {
    const { profile } = entry;
    if (indexError && usesRiven(entry)) {
      runSummary[profile.id] = { error: indexError };
      continue;
    }
    const { matches, excluded } = index ? applyRivenPlans(profile, entry.result, ctx, index) : entry.result;
    const summary = recordMatches(profile, matches, excluded, ctx);
    runSummary[profile.id] = summary;

    if (allowDelete && profile.mode === 'auto') {
      if (holdDeletes) summary.error = `nothing deleted: ${holdDeletes}`;
      else await deleteDue(profile, summary, ctx, index);
    }
    logger.info(`[deletion] profile "${profile.name}" (${profile.mode}): ${JSON.stringify(summary)}`);
  }

  db.setSetting('deletion_last_run', JSON.stringify({ at: ctx.now, profiles: runSummary }));
  return runSummary;
}

function recordMatches(profile, matches, excluded, ctx) {
  const status = profile.mode === 'review' ? 'pending_review' : 'matched';
  let pruned;
  db.withTransaction(() => {
    for (const match of matches) {
      automation.upsertCandidate({
        profileId: profile.id,
        ratingKey: match.item.ratingKey,
        tmdbId: match.item.tmdbId,
        title: match.item.title,
        mediaType: match.item.type,
        status,
        details: candidateDetails(match, ctx),
      });
    }
    pruned = automation.pruneStaleCandidates(profile.id, matches.map(m => m.item.ratingKey));
  });
  return {
    matched: matches.length, excluded, pruned, deleted: 0, failed: 0,
    torrents: matches.reduce((n, m) => n + (m.plan?.freeable || 0), 0),
  };
}

async function deleteDue(profile, summary, ctx, index) {
  const graceCutoff = ctx.now - profile.gracePeriodDays * 86400;
  const due = automation.getDueCandidates(profile.id, graceCutoff, profile.maxDeletionsPerRun);
  if (due.length === 0) return;
  const result = await executeCandidates(due.map(c => c.id), { ctx, index });
  Object.assign(summary, {
    deleted: result.deleted, failed: result.failed, freedBytes: result.freedBytes, freedTorrents: result.freedTorrents,
    ...(result.stopped ? { error: result.stopped } : {}),
  });
  if (result.deleted > 0 || result.failed > 0) notifyAdmins(`Auto-deletion: ${profile.name}`, summaryText(result));
}

module.exports = { runProfiles, previewProfile, executeCandidates, approveCandidates, getStatus, notifyAdmins, BusyError };
