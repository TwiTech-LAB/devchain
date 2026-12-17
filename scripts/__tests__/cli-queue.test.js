const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, rmSync, readdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const Database = require("better-sqlite3");
const { openTestCapacity, createOwner } = require("../lib/test-capacity");

// A CLI subprocess is the cheapest reliable layer for Commander parsing and exit status.
describe("devchain queue CLI", () => {
  let root;
  let env;
  const cli = join(__dirname, "..", "cli.js");
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      env,
      encoding: "utf8",
      timeout: 8000,
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devchain-queue-cli-"));
    env = { ...process.env, DEVCHAIN_QUEUE_DIR: root };
    delete env.DEVCHAIN_QUEUE_HELD;
    delete env.DEVCHAIN_TEST_QUEUE_TOKEN;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs a command through PATH and returns its exit code", () => {
    const result = run(
      "queue",
      "full-tests",
      "--",
      "node",
      "-e",
      'console.log("queued"); process.exit(7)',
    );
    expect(result.stdout.trim()).toBe("queued");
    expect(result.status).toBe(7);
    expect(result.stderr).toBe("");
    expect(readdirSync(root)).toEqual(["full-tests.sqlite"]);
    const db = new Database(join(root, "full-tests.sqlite"), {
      readonly: true,
    });
    try {
      expect(db.prepare("SELECT count(*) FROM jobs").pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it("holds the directory while waiting for capacity and recovers a dead waiter", async () => {
    const queue = openTestCapacity(root);
    const owner = createOwner();
    const args = [
      "queue",
      "full-tests",
      "--",
      process.execPath,
      "-e",
      "process.exit(7)",
    ];
    queue.admit({ mode: "shared", owner });
    const child = spawn(process.execPath, [cli, ...args], { env });
    const closed = once(child, "close");
    try {
      const notice = await Promise.race([once(child.stderr, "data"), closed]);
      expect(String(notice[0])).toContain("waiting for capacity");
      const record = JSON.parse(
        readFileSync(join(root, "full-tests/owner.json"), "utf8"),
      );
      expect(record).toMatchObject({ pid: child.pid, pgid: null });
      expect(JSON.stringify(record)).not.toContain("process.exit");
    } finally {
      child.kill("SIGKILL");
      await closed;
      queue.release(owner);
      queue.close();
    }
    expect(run(...args).status).toBe(7);
    expect(readdirSync(root)).toEqual(["full-tests.sqlite"]);
  });

  it("passes nested --, --version, -h, and shell metacharacters as literal arguments", () => {
    const args = [
      "--",
      "--version",
      "-h",
      "space separated",
      "$(exit 8)",
      ";exit 9",
      "*",
    ];
    const result = run(
      "queue",
      "args",
      "--",
      process.execPath,
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      "--",
      ...args,
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it.each(["inherited", "foreign", "stale"])(
    "validates the %s exclusive marker before a nested CLI command",
    (kind) => {
      const nested = `
        const { spawnSync } = require("node:child_process");
        const env = { ...process.env };
        if (process.argv[1] !== "inherited") env.DEVCHAIN_QUEUE_DIR += "/other";
        if (process.argv[1] === "stale") env.DEVCHAIN_TEST_QUEUE_TOKEN = "old";
        env.EXPECTED_TOKEN = env.DEVCHAIN_TEST_QUEUE_TOKEN;
        const inner = spawnSync(process.execPath, [process.argv[2], "queue", "full-tests", "--",
          process.execPath, "-e", "process.stdout.write(String(process.env.DEVCHAIN_TEST_QUEUE_TOKEN === process.env.EXPECTED_TOKEN))"],
          { env, encoding: "utf8", timeout: 5000 });
        if (inner.status !== 0) process.exit(1);
        const db = new (require("better-sqlite3"))(process.env.DEVCHAIN_QUEUE_DIR + "/full-tests.sqlite");
        console.log(JSON.stringify({ reused: inner.stdout === "true", claims: db.prepare("SELECT count(*) FROM jobs").pluck().get() }));
        db.close();
      `;
      const result = run(
        "queue",
        "full-tests",
        "--",
        process.execPath,
        "-e",
        nested,
        kind,
        cli,
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        reused: kind === "inherited",
        claims: 1,
      });
    },
  );

  it.each([
    ["queue", "empty"],
    ["queue", "empty", "--"],
    ["queue", "missing-separator", "node"],
    ["queue", "late-separator", "node", "--", "-h"],
  ])("requires a command after the required separator: %j", (...args) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "usage: devchain queue <name> -- <command>",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it.each(["../escape", "UPPER", "has space", "x".repeat(65)])(
    "rejects invalid queue name %s",
    (name) => {
      const result = run(
        "queue",
        name,
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("queue name must match");
      expect(readdirSync(root)).toEqual([]);
    },
  );

  it("names the queue and missing command in an ENOENT error and releases the lock", () => {
    const result = run(
      "queue",
      "missing",
      "--",
      "devchain-no-such-queue-command",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Queue "missing"');
    expect(result.stderr).toContain("devchain-no-such-queue-command");
    expect(result.stderr).toContain("ENOENT");
    expect(readdirSync(root)).toEqual([]);
  });

  it("returns 128 plus the command signal number", () => {
    const result = run(
      "queue",
      "signal-code",
      "--",
      process.execPath,
      "-e",
      "process.kill(process.pid, 'SIGTERM')",
    );
    expect(result.status).toBe(143);
  });

  it("documents the required separator in help while preserving start and host options", () => {
    expect(run("queue", "--help").stdout).toContain(
      "devchain queue <name> -- <command> [args…]",
    );
    expect(run("start", "--help").stdout).toContain("--no-open");
    expect(run("host", "install", "--help").stdout).toContain(
      "--password-stdin",
    );
    expect(run("--version").status).toBe(0);
  });
});
