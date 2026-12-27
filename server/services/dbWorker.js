// Runs the few whole-table jobs (services/dbWorkerTasks.js) on a worker thread.
//
// node:sqlite is synchronous, so on the main thread these stop every request until
// they finish: reading the TMDB cache end to end takes seconds, and so does the
// nightly backup. The worker has its own read-only connection, streams rows instead
// of loading them all, and exits when idle so its memory goes back to the system.
const path = require('path');
const { Worker } = require('worker_threads');
const { dataPath } = require('../utils/dataDir');

const IDLE_MS = 30 * 1000;

let worker = null;
let idleTimer = null;
let seq = 0;
const pending = new Map();  // id -> { resolve, reject }
const inFlight = new Map(); // task + args -> promise, so identical reads share one run

function dropWorker(w, err) {
  if (worker !== w) return;
  worker = null;
  clearTimeout(idleTimer);
  for (const { reject } of pending.values()) reject(err);
  pending.clear();
}

function getWorker() {
  if (worker) return worker;
  const w = new Worker(path.join(__dirname, 'dbWorkerThread.js'), {
    workerData: { dbPath: dataPath('diskovarr.db') },
  });
  w.on('message', ({ id, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (pending.size === 0) {
      w.unref(); // an idle worker never keeps the process alive
      idleTimer = setTimeout(() => {
        if (worker !== w || pending.size) return;
        worker = null;
        w.terminate();
      }, IDLE_MS);
      idleTimer.unref();
    }
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  });
  w.on('error', (err) => dropWorker(w, err));
  w.on('exit', () => dropWorker(w, new Error('Database worker stopped')));
  worker = w;
  return w;
}

/** Runs one task from dbWorkerTasks.js and resolves with its result. */
function run(task, args = {}) {
  const key = `${task}:${JSON.stringify(args)}`;
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = new Promise((resolve, reject) => {
    const w = getWorker();
    clearTimeout(idleTimer);
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.ref();
    w.postMessage({ id, task, args });
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

module.exports = { run };
