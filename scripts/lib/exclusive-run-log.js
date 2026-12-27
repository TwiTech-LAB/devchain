const fs = require("node:fs");
const { join } = require("node:path");

function logPath(root, id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid shared test ID.");
  return join(root, `jest-${id}.log`);
}

function pruneTestLogs(root, active) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(root)) {
    const match = /^jest-([a-f0-9]{64})\.log$/.exec(name);
    if (!match || active.has(match[1])) continue;
    const path = join(root, name);
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (
      stat?.isFile() &&
      stat.uid === process.getuid() &&
      stat.mtimeMs < cutoff
    )
      fs.unlinkSync(path);
  }
}

function openTestLog(root, id, queue) {
  // Logs are for people inspecting a run. Admission never reads them.
  try {
    pruneTestLogs(root, queue.activeLogIds());
  } catch {
    // Housekeeping must not block a test or a concurrent cleanup.
  }
  const path = logPath(root, id);
  const fd = fs.openSync(path, "wx", 0o600);
  let failed = false;
  const record = (chunk) => {
    if (failed) return;
    try {
      fs.writeFileSync(fd, chunk);
    } catch {
      failed = true;
      process.stderr.write(
        'Queue "full-tests" could not finish the shared log.\n',
      );
    }
  };
  return {
    capture(child) {
      child.stdout?.on("data", record).pipe(process.stdout, { end: false });
      child.stderr?.on("data", record).pipe(process.stderr, { end: false });
    },
    close() {
      fs.closeSync(fd);
    },
  };
}

function reportTestLog(root, id, code) {
  process.stderr.write(
    `Queue "full-tests" finished with exit code ${code}. Log ${logPath(root, id)}\n`,
  );
}

function reportJoin(root, id, waiting) {
  const action = waiting
    ? "waiting for the shared test run"
    : "joined an identical test run";
  process.stderr.write(
    `Queue "full-tests" ${action}. Log ${logPath(root, id)}\n`,
  );
}

module.exports = { openTestLog, reportTestLog, reportJoin };
