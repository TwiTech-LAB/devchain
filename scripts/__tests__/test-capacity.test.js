const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const Database = require("better-sqlite3");
const { openTestCapacity, createOwner } = require("../lib/test-capacity");

const GiB = 1024 ** 3;
const host = { cpus: 18, freeBytes: 32 * GiB };
const shared = (options) => ({
  mode: "shared",
  owner: createOwner(),
  ...options,
});

// A real queue file exercises admission across transactions and connection restarts.
describe("full-tests admission", () => {
  let root, queue, file;
  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), "capacity-"));
    file = join(root, "full-tests.sqlite");
    queue = openTestCapacity(root);
  });
  afterEach(() => {
    queue.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    [13, 3, { ci: true }, "refused"],
    [13, 6, { ci: true }, "refused"],
    [13, 7, { ci: true }, "granted"],
    [13, 10, { ci: true }, "granted"],
    [9, 10, { ci: true, automaticCeiling: 9 }, "granted"],
    [9, 4, { mode: "exclusive", automaticCeiling: 9 }, "refused"],
    [
      9,
      4,
      { mode: "exclusive", automaticCeiling: 9, directoryWaited: true },
      "granted",
    ],
    [5, 3, { mode: "exclusive", automaticCeiling: 9, fileCount: 5 }, "granted"],
    [7, 3, {}, "refused"],
    [7, 6, {}, "granted"],
    [7, 10, {}, "granted"],
    [5, 3, { fileCount: 5 }, "granted"],
    [6, 3, { fileCount: 6 }, "refused"],
    [7, 1, { allowLowWorkers: true }, "granted"],
  ])(
    "compares A=%i with R=%i for %j",
    (automaticWorkers, explicitWorkers, options, status) => {
      const request = shared({ explicitWorkers, ...options });
      const result = queue.admit(request, host);
      expect(result).toMatchObject({ status, automaticWorkers });
      if (status === "granted") {
        expect(result).toMatchObject({
          workers: explicitWorkers,
          token: request.owner.token,
        });
      } else {
        expect(queue.release(request.owner)).toBe(false);
        expect(queue.admit(shared({ ci: true }), host).workers).toBe(13);
      }
    },
  );

  it("persists the memory-limited script grant until release", () => {
    const request = shared({ mode: "exclusive", automaticCeiling: 9 });
    const limited = { ...host, freeBytes: 16 * GiB };
    const grant = queue.admit(request, limited);
    expect(grant).toMatchObject({ workers: 7, automaticWorkers: 7 });
    expect(queue.admit(request, host)).toEqual(grant);
    expect(queue.release(request.owner)).toBe(true);
    expect(queue.admit(request, host)).toMatchObject({
      workers: 9,
      automaticWorkers: 9,
    });
  });

  it("joins an active run from a full queue and delivers only to existing followers", () => {
    const key = "a".repeat(64);
    const leader = shared({ shareKey: key, ci: true });
    const first = shared({ shareKey: key });
    const second = shared({ shareKey: key });
    const unrelated = shared({ shareKey: "b".repeat(64) });
    const active = queue.admit(leader, host);
    expect(active.workers).toBe(13);
    expect(queue.admit(unrelated, host).status).toBe("wait");
    for (const request of [first, second]) {
      expect(queue.admit(request, host)).toEqual({
        status: "joined",
        leader: active.runId,
      });
    }
    expect(queue.release(first.owner)).toBe(true);
    expect(queue.release(leader.owner, 7)).toBe(true);
    expect(queue.admit(unrelated, host).workers).toBe(7);
    const fresh = queue.admit(first, host);
    expect(fresh.workers).toBe(6);
    expect(fresh.runId).not.toBe(active.runId);
    queue.close();
    queue = openTestCapacity(root);
    expect(queue.admit(second, host)).toEqual({
      status: "finished",
      leader: active.runId,
      code: 7,
    });
    expect(queue.release(second.owner)).toBe(true);
  });

  it("removes a waiting job when it joins and refuses a missing result", () => {
    const blocker = shared({ mode: "exclusive" });
    const leader = shared({ shareKey: "a".repeat(64) });
    const follower = shared({ shareKey: leader.shareKey });
    queue.admit(blocker, host);
    expect(queue.admit(leader, host).status).toBe("wait");
    expect(queue.admit(follower, host).status).toBe("wait");
    queue.release(blocker.owner);
    expect(queue.admit(leader, host).workers).toBe(7);
    expect(queue.admit(follower, host).status).toBe("joined");
    expect(queue.admit(shared(), host).workers).toBe(6);
    queue.release(leader.owner);
    expect(queue.admit(follower, host).status).toBe("lost");
  });

  it("never joins a nested or exclusive request to its parent", async () => {
    const shareKey = "f".repeat(64);
    const parent = shared({ shareKey, ci: true });
    queue.admit(parent, host);
    await withPublishedGroup(parent.owner, () => {
      const nested = shared({ shareKey, parentToken: parent.owner.token });
      expect(queue.admit(nested, host).status).toBe("nested");
      expect(
        queue.admit(shared({ shareKey, mode: "exclusive" }), host).status,
      ).toBe("wait");
    });
  });

  it("limits both manual and automatic counts by the idle pool and the selected files", () => {
    const first = shared({ explicitWorkers: 50, fileCount: 4 });
    expect(queue.admit(first, host)).toMatchObject({
      workers: 4,
      automaticWorkers: 4,
    });
    expect(queue.admit(shared({ explicitWorkers: 50 }), host)).toMatchObject({
      workers: 9,
      automaticWorkers: 9,
    });
  });

  it.each([
    { mode: "utility" },
    { explicitWorkers: 0 },
    { automaticCeiling: 0 },
    { fileCount: -1 },
    { owner: { pid: 2 ** 32, token: "invalid" } },
  ])("rejects invalid input %j before it can block later jobs", (options) => {
    expect(() => queue.admit(shared(options), host)).toThrow(TypeError);
    expect(queue.admit(shared({ ci: true }), host).workers).toBe(13);
  });

  it("fixes capacity until drain, samples incremental memory, and never resizes a grant", () => {
    const first = shared();
    const second = shared();
    const third = shared({ explicitWorkers: 1 });
    expect(queue.admit(first, host).workers).toBe(7);
    expect(queue.admit(second, { ...host, freeBytes: 9 * GiB }).workers).toBe(
      3,
    );
    const low = { cpus: 1, freeBytes: GiB };
    expect(queue.admit(first, low).workers).toBe(7);
    expect(queue.admit(third, low).status).toBe("wait");
    queue.close();
    queue = openTestCapacity(root);
    expect(queue.admit(third, { cpus: 32, freeBytes: 64 * GiB })).toMatchObject(
      {
        workers: 1,
        automaticWorkers: 3,
      },
    );
    for (const { owner } of [first, second, third])
      expect(queue.release(owner)).toBe(true);
    expect(queue.admit(shared({ explicitWorkers: 10 }), low).workers).toBe(1);
    expect(queue.admit(shared(), host).status).toBe("wait");
  });

  it("uses the idle memory limit before splitting the pool", () => {
    const limited = { ...host, freeBytes: 13 * GiB };
    expect(queue.admit(shared(), limited).workers).toBe(3);
    expect(queue.admit(shared(), host).workers).toBe(2);
  });

  it("keeps FIFO order around an exclusive waiter and skips refusal after waiting", () => {
    const running = shared();
    const exclusive = shared({ mode: "exclusive" });
    const later = shared({ explicitWorkers: 2 });
    const last = shared();
    queue.admit(running, host);
    expect(queue.admit(exclusive, host).status).toBe("wait");
    expect(queue.admit(later, host).status).toBe("wait");
    queue.release(running.owner);
    expect(queue.admit(later, host).status).toBe("wait");
    expect(queue.admit(exclusive, host).workers).toBe(13);
    expect(queue.admit(later, host).status).toBe("wait");
    queue.release(exclusive.owner);
    expect(queue.admit(last, host).status).toBe("wait");
    expect(queue.admit(later, host)).toMatchObject({
      workers: 2,
      automaticWorkers: 7,
    });
    expect(queue.admit(last, host).workers).toBe(11);
  });

  async function withPublishedGroup(owner, check) {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
    });
    const exited = once(child, "exit");
    try {
      await once(child, "spawn");
      expect(queue.publishGroup(owner, child.pid)).toBe(true);
      check();
    } finally {
      child.stdin.end();
      await exited;
    }
  }

  it("binds publication and cancellation to the owner, and only reuses a live exclusive grant", async () => {
    const outer = shared({ mode: "exclusive" });
    const nested = shared({ parentToken: outer.owner.token });
    const stranger = shared({ parentToken: createOwner().token });
    queue.admit(outer, host);
    expect(queue.publishGroup(stranger.owner, process.pid)).toBe(false);
    expect(queue.release(stranger.owner)).toBe(false);
    expect(queue.admit(stranger, host).status).toBe("wait");
    expect(queue.release(stranger.owner)).toBe(true);
    await withPublishedGroup(outer.owner, () => {
      expect(queue.publishGroup(outer.owner, process.pid)).toBe(false);
      expect(
        queue.admit({ ...nested, explicitWorkers: 6 }, host),
      ).toMatchObject({
        status: "refused",
        automaticWorkers: 13,
      });
      expect(queue.admit(nested, host)).toEqual({
        status: "granted",
        inherited: true,
        workers: 13,
        automaticWorkers: 13,
      });
      expect(queue.release(nested.owner)).toBe(false);
      expect(queue.release(outer.owner)).toBe(false);
    });
    expect(queue.release(outer.owner)).toBe(true);
    expect(queue.admit(nested, host)).toMatchObject({
      workers: 7,
      token: nested.owner.token,
    });
  });

  it("applies the child's automatic ceiling within a live exclusive reservation", async () => {
    const outer = shared({ mode: "exclusive" });
    const nested = shared({
      parentToken: outer.owner.token,
      automaticCeiling: 9,
    });
    queue.admit(outer, host);
    await withPublishedGroup(outer.owner, () => {
      expect(queue.admit(nested, host)).toEqual({
        status: "granted",
        inherited: true,
        workers: 9,
        automaticWorkers: 9,
      });
      expect(
        queue.admit({ ...nested, explicitWorkers: 7, fileCount: 5 }, host),
      ).toMatchObject({ workers: 5, automaticWorkers: 5 });
      expect(queue.release(nested.owner)).toBe(false);
    });
  });

  it("only lets a shared parent's child start when it can enter immediately", async () => {
    const parent = shared();
    const nested = shared({ parentToken: parent.owner.token });
    const older = shared({ mode: "exclusive" });
    queue.admit(parent, host);
    await withPublishedGroup(parent.owner, () => {
      expect(queue.admit({ ...nested, mode: "exclusive" }, host).status).toBe(
        "nested",
      );
      expect(queue.admit(nested, { ...host, freeBytes: GiB }).status).toBe(
        "nested",
      );
      expect(queue.admit(older, host).status).toBe("wait");
      expect(queue.admit(nested, host).status).toBe("nested");
      expect(queue.release(nested.owner)).toBe(false);
      expect(queue.release(older.owner)).toBe(true);
      expect(queue.admit(nested, host)).toMatchObject({
        workers: 6,
        token: nested.owner.token,
      });
      expect(queue.release(nested.owner)).toBe(true);
      expect(queue.admit(parent, host).workers).toBe(7);
    });
  });

  it("keeps a wait across a failed grant and a new connection, then forgets it on release", async () => {
    const first = shared();
    const outer = shared({ mode: "exclusive" });
    const nested = shared({
      parentToken: outer.owner.token,
      explicitWorkers: 1,
      fileCount: 6,
    });
    queue.admit(first, host);
    expect(queue.admit(outer, host).status).toBe("wait");
    queue.release(first.owner);
    abortGrant(outer);
    queue.close();
    queue = openTestCapacity(root);
    expect(queue.admit(outer, host).workers).toBe(13);
    await withPublishedGroup(outer.owner, () => {
      for (const mode of ["shared", "exclusive"]) {
        expect(queue.admit({ ...nested, mode }, host)).toEqual({
          status: "granted",
          inherited: true,
          workers: 1,
          automaticWorkers: 6,
        });
      }
    });
    expect(queue.release(outer.owner)).toBe(true);
    expect(queue.admit(nested, host).status).toBe("refused");
  });

  it("keeps command details and raw credentials out of the private rollback database", () => {
    const request = shared({ command: "secret-command", cwd: root });
    queue.admit(request, host);
    expect(fs.readdirSync(root)).toEqual(["full-tests.sqlite"]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const db = new Database(file);
    try {
      expect(db.pragma("journal_mode", { simple: true })).toBe("delete");
    } finally {
      db.close();
    }
    const bytes = fs.readFileSync(file);
    for (const value of [request.command, root, request.owner.token]) {
      expect(bytes.includes(value)).toBe(false);
    }
  });

  it("refuses a linked database without changing the target's permissions", () => {
    queue.close();
    const other = join(root, "other");
    fs.renameSync(file, other);
    fs.chmodSync(other, 0o644);
    fs.symlinkSync(other, file);
    expect(() => openTestCapacity(root)).toThrow(
      "Cannot secure the full-tests queue database.",
    );
    expect(fs.statSync(other).mode & 0o777).toBe(0o644);
  });

  function abortGrant(request) {
    const db = new Database(file);
    try {
      db.exec(`CREATE TRIGGER fail_grant AFTER UPDATE OF workers ON jobs
        BEGIN SELECT RAISE(ABORT, 'failed grant'); END`);
      expect(() => queue.admit(request, host)).toThrow("failed grant");
      db.exec("DROP TRIGGER fail_grant");
    } finally {
      db.close();
    }
  }

  it("rolls a failed decision back and retries against the committed queue", () => {
    const request = shared();
    abortGrant(request);
    expect(queue.admit(shared(), host).workers).toBe(7);
    expect(queue.admit(request, host).workers).toBe(6);
  });
});

// Separate processes contend on SQLite's file locks and leave real dead owners.
it.each(["new", "legacy"])(
  "shares a %s queue across competing cold opens and reclaims dead owners",
  async (schema) => {
    const root = fs.mkdtempSync(join(tmpdir(), "checkouts-"));
    const lockRoot = join(root, "locks");
    if (schema === "legacy") {
      fs.mkdirSync(lockRoot);
      const db = new Database(join(lockRoot, "full-tests.sqlite"));
      db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY, tokenHash TEXT NOT NULL UNIQUE,
      pid INTEGER NOT NULL, pgid INTEGER, mode TEXT NOT NULL, workers INTEGER,
      automaticWorkers INTEGER, capacity INTEGER)`);
      db.close();
    }
    const code = `
    const { openTestCapacity, createOwner } = require(process.argv[1]);
    process.once("message", ({ root, host }) => {
      const queue = openTestCapacity(root);
      process.send(queue.admit({ mode: "shared", owner: createOwner() }, host));
      queue.close();
    });
    process.stdin.resume();
    process.send("ready");
  `;
    const callers = [];
    try {
      for (let i = 0; i < 4; i++) {
        const cwd = join(root, String(i));
        fs.mkdirSync(cwd);
        const child = spawn(
          process.execPath,
          ["-e", code, require.resolve("../lib/test-capacity")],
          {
            cwd,
            stdio: ["pipe", "ignore", "inherit", "ipc"],
          },
        );
        callers.push({
          child,
          ready: once(child, "message"),
          exited: once(child, "exit"),
        });
      }
      await Promise.all(callers.map((caller) => caller.ready));
      const claims = await Promise.all(
        callers.map(async ({ child }) => {
          const next = once(child, "message");
          child.send({ root: lockRoot, host });
          const [result] = await next;
          return result.status === "wait" ? 0 : result.workers;
        }),
      );
      expect(claims.sort()).toEqual([0, 0, 6, 7]);
      for (const { child } of callers) child.stdin.end();
      await Promise.all(callers.map((caller) => caller.exited));
      const queue = openTestCapacity(lockRoot);
      try {
        expect(queue.admit(shared({ ci: true }), host).workers).toBe(13);
        if (schema === "legacy") {
          const db = new Database(join(lockRoot, "full-tests.sqlite"));
          try {
            db.prepare(
              "INSERT INTO jobs (tokenHash, pid, mode) VALUES (?, ?, ?)",
            ).run("legacy", process.pid, "shared");
            expect(
              db
                .prepare("SELECT waited FROM jobs WHERE tokenHash = 'legacy'")
                .pluck()
                .get(),
            ).toBe(0);
          } finally {
            db.close();
          }
        }
      } finally {
        queue.close();
      }
    } finally {
      for (const { child } of callers) child.kill();
      await Promise.all(callers.map((caller) => caller.exited));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
