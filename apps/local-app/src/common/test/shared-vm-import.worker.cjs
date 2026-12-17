// A real second SQLite writer pauses the production import after fence admission.
// Only the machine-wide fence filename is mapped into the test VM's filesystem.
const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
require('ts-node').register({
  project: path.join(workerData.appRoot, 'tsconfig.json'),
  transpileOnly: true,
  compilerOptions: { module: 'commonjs' },
});
const Database = require('better-sqlite3');
const { drizzle } = require('drizzle-orm/better-sqlite3');
const { LocalStorageService } = require(
  path.join(workerData.appRoot, 'src/modules/storage/local/local-storage.service.ts'),
);
const sqlite = new Database(workerData.database);
const storage = new LocalStorageService(drizzle(sqlite));
const gate = new Int32Array(workerData.gate);
const originalRead = fs.readFileSync;
let gateFailure;
fs.readFileSync = function (file, ...args) {
  if (file !== '/etc/devchain-host/fence.json') return originalRead.call(fs, file, ...args);
  try {
    return originalRead.call(fs, workerData.fenceFile, ...args);
  } catch (error) {
    if (!workerData.pause || error.code !== 'ENOENT') throw error;
    // assertVmImportAllowed maps every non-ENOENT read failure to VM_FENCE_UNREADABLE.
    if (!sqlite.inTransaction) {
      gateFailure = {
        code: 'NO_TRANSACTION',
        message: 'Admission ran outside the write transaction',
      };
    } else {
      parentPort.postMessage({ phase: 'admitted' });
      if (Atomics.wait(gate, 0, 0, 10000) === 'timed-out') {
        gateFailure = {
          code: 'GATE_TIMEOUT',
          message: 'Roster did not release the admitted writer',
        };
      }
    }
    if (gateFailure) throw new Error(gateFailure.message);
    throw error;
  }
};

parentPort.once('message', async () => {
  let result;
  try {
    const now = new Date().toISOString();
    await storage.applyProjectReplica(
      workerData.replica,
      'full',
      (summary) => ({
        id: randomUUID(),
        name: 'remote.project.synced',
        requestId: null,
        publishedAt: now,
        payload: {
          projectId: summary.projectId,
          changedEpicIds: summary.changedEpicIds,
          deletedEpicIds: summary.deletedEpicIds,
          workspaceId: workerData.replica.workspace.id,
          remoteId: null,
          cursor: now,
        },
      }),
      { frozenAt: now, requireNewProjects: true },
    );
    result = { committed: true };
  } catch (error) {
    result = { committed: false, ...(gateFailure ?? errorDetails(error)) };
  } finally {
    sqlite.close();
  }
  parentPort.postMessage({ phase: 'done', ...result });
});
parentPort.postMessage({ phase: 'ready' });

// Replica errors can include row contents and local paths. Only forward known-safe messages.
function errorDetails(error) {
  const code = error.code ?? 'IMPORT_ERROR';
  if (code === 'replica_apply_error' && error.table === 'payload') {
    return { code, message: 'Invalid replica payload' };
  }
  const safe = [
    'database is locked',
    'Cannot read the VM destroy fence.',
    'The VM destroy fence is invalid.',
    'Project already exists on this instance.',
    'This VM is being reset or destroyed by alice. Try again after they finish.',
  ];
  return {
    code,
    message: safe.includes(error.message)
      ? error.message
      : 'Storage import failed (details withheld)',
  };
}
