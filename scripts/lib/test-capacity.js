const fs = require("node:fs");
const { createHash, randomBytes } = require("node:crypto");
const { availableParallelism, freemem } = require("node:os");
const { resolve } = require("node:path");
const { isAlive } = require("./exclusive-run");

const WORKER_BYTES = 2 * 1024 ** 3;
const RESERVE_BYTES = 2 * 1024 ** 3;

function createOwner() {
  return { pid: process.pid, token: randomBytes(16).toString("hex") };
}

function digest(token) {
  return createHash("sha256").update(token).digest("hex");
}

function retryBusy(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (attempt >= 4 || !error.code?.startsWith("SQLITE_BUSY")) throw error;
      // Some cold-open lock upgrades bypass SQLite's busy timeout.
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        10 * (attempt + 1),
      );
    }
  }
}

function openTestCapacity(root) {
  const Database = require("better-sqlite3");
  const file = resolve(root, "full-tests.sqlite");
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1)
      throw new Error("Invalid queue file");
    if ((stat.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  } catch {
    throw new Error("Cannot secure the full-tests queue database.");
  }

  return retryBusy(() => {
    const db = new Database(file, { fileMustExist: true, timeout: 250 });
    try {
      db.pragma("journal_mode = DELETE");
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          tokenHash TEXT NOT NULL UNIQUE,
          pid INTEGER NOT NULL,
          pgid INTEGER,
          mode TEXT NOT NULL,
          workers INTEGER,
          automaticWorkers INTEGER,
          capacity INTEGER,
          waited INTEGER NOT NULL DEFAULT 0,
          shareKey TEXT
        )`);
        const columns = db.pragma("table_info(jobs)").map(({ name }) => name);
        if (!columns.includes("waited"))
          db.exec(
            "ALTER TABLE jobs ADD COLUMN waited INTEGER NOT NULL DEFAULT 0",
          );
        if (!columns.includes("shareKey"))
          db.exec("ALTER TABLE jobs ADD COLUMN shareKey TEXT");
        // Only callers already attached at completion can collect an exit code.
        db.exec(`CREATE TABLE IF NOT EXISTS followers (
          tokenHash TEXT PRIMARY KEY, pid INTEGER NOT NULL,
          leader TEXT NOT NULL, code INTEGER
        )`);
      }).immediate();
      return scheduler(db);
    } catch (error) {
      db.close();
      throw error;
    }
  });
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validPid(value) {
  return positive(value) && value <= 0x7fffffff;
}

function memorySlots(freeBytes) {
  return Math.floor((freeBytes - RESERVE_BYTES) / WORKER_BYTES);
}

function budget(
  active,
  { cpus = availableParallelism(), freeBytes = freemem() },
) {
  const memory = memorySlots(freeBytes);
  if (!active.length) {
    const capacity = Math.max(1, Math.min(Math.floor(cpus * 0.75), memory));
    return { capacity, available: capacity };
  }

  // Every active grant carries the same capacity until the last one drains.
  const { capacity } = active[0];
  const used = active.reduce((sum, job) => sum + job.workers, 0);
  // Free memory already reflects running workers. Subtract them only from slots.
  return { capacity, available: Math.min(capacity - used, memory) };
}

function decide(request, available, automatic, waited) {
  const {
    explicitWorkers,
    automaticCeiling = Infinity,
    fileCount = Infinity,
    allowLowWorkers,
  } = request;
  // A caller can replace the script default, but the comparison must still
  // describe the same invocation with its worker flags removed.
  const limit = Math.min(available, fileCount);
  const automaticWorkers = Math.min(automatic, automaticCeiling, limit);
  if (
    explicitWorkers !== undefined &&
    !waited &&
    !allowLowWorkers &&
    explicitWorkers * 2 <= automaticWorkers
  )
    return { status: "refused", automaticWorkers };
  return {
    status: "granted",
    workers: Math.min(explicitWorkers ?? automaticWorkers, limit),
    automaticWorkers,
  };
}

function scheduler(db) {
  const list = db.prepare("SELECT * FROM jobs ORDER BY id");
  const enqueue = db.prepare(
    "INSERT INTO jobs (tokenHash, pid, mode) VALUES (?, ?, ?)",
  );
  const grant =
    db.prepare(`UPDATE jobs SET workers = ?, automaticWorkers = ?, capacity = ?, waited = ?, shareKey = ?
    WHERE tokenHash = ? AND pid = ?`);
  const publish = db.prepare(`UPDATE jobs SET pgid = ?
    WHERE tokenHash = ? AND pid = ? AND workers IS NOT NULL AND pgid IS NULL`);
  const find = db.prepare(
    "SELECT pgid FROM jobs WHERE tokenHash = ? AND pid = ?",
  );
  const remove = db.prepare("DELETE FROM jobs WHERE tokenHash = ? AND pid = ?");
  const followers = db.prepare("SELECT tokenHash, pid FROM followers");
  const follow = db.prepare(
    "INSERT INTO followers (tokenHash, pid, leader) VALUES (?, ?, ?)",
  );
  const receipt = db.prepare(
    "SELECT leader, code FROM followers WHERE tokenHash = ? AND pid = ?",
  );
  const finish = db.prepare("UPDATE followers SET code = ? WHERE leader = ?");
  const detach = db.prepare(
    "DELETE FROM followers WHERE tokenHash = ? AND pid = ?",
  );
  const liveLogs = db
    .prepare(
      "SELECT tokenHash FROM jobs WHERE shareKey IS NOT NULL UNION SELECT leader FROM followers",
    )
    .pluck();

  function write(operation) {
    const run = db.transaction(operation).immediate;
    return (...args) => retryBusy(() => run(...args));
  }

  function liveJobs() {
    for (const { tokenHash, pid } of followers.all()) {
      if (!isAlive(pid)) detach.run(tokenHash, pid);
    }
    return list.all().filter((job) => {
      // The launch gate cannot start a command before its group is published.
      if (isAlive(job.pid) || (job.pgid && isAlive(-job.pgid))) return true;
      remove.run(job.tokenHash, job.pid);
      return false;
    });
  }

  function liveParent(jobs, token) {
    if (!token) return;
    const key = digest(token);
    const parent = jobs.find((job) => job.tokenHash === key);
    // A package runner can put the child in a different process group.
    if (parent?.workers && parent.pgid && isAlive(-parent.pgid)) return parent;
  }

  const admit = write((request, system = {}) => {
    const {
      owner,
      mode,
      explicitWorkers,
      automaticCeiling,
      fileCount,
      parentToken,
      ci,
    } = request;
    if (
      !["shared", "exclusive"].includes(mode) ||
      !validPid(owner?.pid) ||
      !owner.token ||
      (explicitWorkers !== undefined && !positive(explicitWorkers)) ||
      (automaticCeiling !== undefined && !positive(automaticCeiling)) ||
      (fileCount !== undefined && !positive(fileCount))
    )
      throw new TypeError("Invalid full-tests admission request.");

    const key = digest(owner.token);
    const jobs = liveJobs();
    const joined = receipt.get(key, owner.pid);
    if (joined) {
      if (joined.code !== null) return { status: "finished", ...joined };
      const leader = jobs.find((job) => job.tokenHash === joined.leader);
      if (!leader || !isAlive(leader.pid)) return { status: "lost" };
      return { status: "joined", leader: joined.leader };
    }
    const current = jobs.find((job) => job.tokenHash === key);
    if (current && (current.pid !== owner.pid || current.mode !== mode))
      throw new Error("Mismatched full-tests owner or mode.");
    if (current?.workers) {
      return {
        status: "granted",
        token: owner.token,
        workers: current.workers,
        automaticWorkers: current.automaticWorkers,
        ...(current.shareKey && { runId: key }),
      };
    }

    const parent = liveParent(jobs, parentToken);
    if (parent?.mode === "exclusive") {
      if (current) remove.run(key, owner.pid);
      const result = decide(
        request,
        parent.workers,
        parent.workers,
        parent.waited === 1 || !!current,
      );
      return result.status === "granted"
        ? { ...result, inherited: true }
        : result;
    }

    const active = jobs.filter((job) => job.workers !== null);
    // A follower consumes no slots. Join before checking capacity, even if a
    // full pool previously put this request in the FIFO.
    const shareKey =
      mode === "shared" &&
      !parentToken &&
      /^[a-f0-9]{64}$/.test(request.shareKey)
        ? request.shareKey
        : null;
    if (shareKey) {
      const match = active.find(
        (job) => job.shareKey === shareKey && isAlive(job.pid),
      );
      if (match) {
        if (current) remove.run(key, owner.pid);
        follow.run(key, owner.pid, match.tokenHash);
        return { status: "joined", leader: match.tokenHash };
      }
    }
    const head = jobs.find((job) => job.workers === null);
    const idle = active.length === 0;
    const { capacity, available } = budget(active, system);
    if (
      (head && head !== current) ||
      active.some((job) => job.mode === "exclusive") ||
      (!idle && mode === "exclusive") ||
      available < 1
    ) {
      // The parent may be waiting for this child, including behind an older waiter.
      if (parent) {
        if (current) remove.run(key, owner.pid);
        return { status: "nested" };
      }
      if (!current) enqueue.run(key, owner.pid, mode);
      return { status: "wait" };
    }

    const automatic =
      idle && mode === "shared" && !ci ? Math.ceil(capacity / 2) : available;
    const waited = !!current || request.directoryWaited === true;
    const result = decide(request, available, automatic, waited);
    if (result.status === "refused") return result;
    if (!current) enqueue.run(key, owner.pid, mode);
    grant.run(
      result.workers,
      result.automaticWorkers,
      capacity,
      Number(waited),
      shareKey,
      key,
      owner.pid,
    );
    return { ...result, token: owner.token, ...(shareKey && { runId: key }) };
  });

  return {
    admit,
    activeLogIds: () => retryBusy(() => new Set(liveLogs.all())),
    parentMode: write((token) => liveParent(liveJobs(), token)?.mode),
    publishGroup: write(({ token, pid }, pgid) => {
      if (!validPid(pgid)) throw new TypeError("Invalid process group.");
      return publish.run(pgid, digest(token), pid).changes === 1;
    }),
    release: write(({ token, pid }, code) => {
      const key = digest(token);
      if (detach.run(key, pid).changes) return true;
      const job = find.get(key, pid);
      if (!job || (job.pgid && isAlive(-job.pgid))) return false;
      if (Number.isInteger(code)) finish.run(code, key);
      return remove.run(key, pid).changes === 1;
    }),
    close: () => db.close(),
  };
}

module.exports = { openTestCapacity, createOwner, memorySlots };
