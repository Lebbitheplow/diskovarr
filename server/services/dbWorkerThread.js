// Worker-thread side of services/dbWorker.js.
const { parentPort, workerData } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const tasks = require('./dbWorkerTasks');

const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
db.exec('PRAGMA busy_timeout=5000;');

parentPort.on('message', ({ id, task, args }) => {
  try {
    if (!Object.hasOwn(tasks, task)) throw new Error(`Unknown database task "${task}"`);
    parentPort.postMessage({ id, result: tasks[task](db, args) });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
