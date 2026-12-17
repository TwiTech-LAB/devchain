const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const Database = require("better-sqlite3");
const { createOwner, openTestCapacity } = require("../lib/test-capacity");
const { runExclusive } = require("../lib/exclusive-run");

const repo = join(__dirname, "../..");
const cli = [
  process.execPath,
  join(repo, "scripts/cli.js"),
  "queue",
  "full-tests",
  "--",
];
const direct = ["pnpm", "--filter", "local-app"];
const pnpm = [...cli, ...direct];
const selection = ["--testPathPatterns=probe.spec", "-t", "selected", "--json"];
const host = { cpus: 18, freeBytes: 32 * 1024 ** 3 };

// Only real processes exercise the delegated pnpm entry point and group inheritance.
describe("nested full-tests admission", () => {
  let root, env, queue, db, file, config;
  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), "nested-queue-"));
    file = join(root, "probe.spec.js");
    fs.writeFileSync(
      file,
      'test("selected", () => require("node:fs").writeFileSync(process.env.DEVCHAIN_QUEUE_DIR + "/ran", "ok"));',
    );
    fs.writeFileSync(
      join(root, "other.spec.js"),
      'test("excluded", () => { throw Error("wrong test") });',
    );
    config =
      "--config=" +
      JSON.stringify({
        rootDir: root,
        displayName: "cli-helpers",
        transform: {},
      });
    const preload = join(root, "host.cjs");
    fs.writeFileSync(
      preload,
      `
      if (process.argv[1]?.endsWith("cli.js") || process.argv[1]?.endsWith("test-queue.mjs")) {
        const os = require("node:os");
        os.availableParallelism = () => ${host.cpus};
        os.freemem = () => ${host.freeBytes};
        require("node:module").syncBuiltinESMExports();
      }
    `,
    );
    env = {
      ...process.env,
      DEVCHAIN_QUEUE_DIR: root,
      NODE_OPTIONS: "--require=" + JSON.stringify(preload),
      pnpm_config_verify_deps_before_run: "warn",
    };
    for (const key of [
      "CI",
      // pnpm skips the same lifecycle script in the invoking checkout.
      "PNPM_SCRIPT_SRC_DIR",
      "DEVCHAIN_QUEUE_HELD",
      "DEVCHAIN_TEST_QUEUE_TOKEN",
      "DEVCHAIN_ALLOW_LOW_WORKERS",
    ])
      delete env[key];
    queue = openTestCapacity(root);
    db = new Database(join(root, "full-tests.sqlite"), { readonly: true });
  });

  afterEach(() => {
    db.close();
    queue.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const jobs = () => db.prepare("SELECT * FROM jobs ORDER BY id").all();

  async function run([command, ...args], onWait) {
    if (args.includes("pnpm") || command === "pnpm") args.push(config);
    const child = spawn(command, args, {
      cwd: repo,
      env,
      detached: true,
    });
    const interrupt = () => {
      try {
        process.kill(-child.pid, "SIGINT");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    const timeout = setTimeout(interrupt, 25000);
    let stdout = "",
      stderr = "",
      notice;
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (!notice && stderr.includes('Queue "full-tests" waiting')) {
        notice = stderr;
        // Break a regression immediately instead of waiting for our own parent.
        if (onWait) onWait();
        else interrupt();
      }
    });
    try {
      const [code] = await once(child, "close");
      return { code, stdout, stderr, notice };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function withParent(mode, full, check) {
    const owner = createOwner();
    const group = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
    });
    const exited = once(group, "exit");
    try {
      await once(group, "spawn");
      queue.admit({ mode, owner, ci: full }, host);
      expect(queue.publishGroup(owner, group.pid)).toBe(true);
      env.DEVCHAIN_TEST_QUEUE_TOKEN = owner.token;
      await check();
    } finally {
      group.stdin.end();
      await exited;
      queue.release(owner);
    }
  }

  it.each(["shared", "exclusive"])(
    "reuses an exclusive grant across process groups for a %s child",
    async (mode) => {
      await withParent("exclusive", true, async () => {
        const before = jobs();
        const args =
          mode === "shared"
            ? [
                "run",
                "test",
                "--maxWorkers=2",
                "--runTestsByPath",
                file,
                join(root, "other.spec.js"),
              ]
            : ["test", "--runInBand", "--runTestsByPath", file];
        const result = await run([
          ...pnpm,
          ...args,
          "-t",
          "selected",
          "--json",
        ]);
        expect(result.stderr).not.toMatch(
          /waiting for|No tests ran|nested full-tests/,
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain('"numPassedTests":1');
        expect(jobs()).toEqual(before);
      });
      expect(jobs()).toEqual([]);
    },
    35000,
  );

  it.each(["utility", "single file"])(
    "keeps the %s bypass under a full shared parent",
    async (kind) => {
      await withParent("shared", true, async () => {
        const before = jobs();
        const flags = kind === "utility" ? ["--listTests"] : [];
        const result = await run([
          ...pnpm,
          "test",
          ...flags,
          "--json",
          "--runTestsByPath",
          file,
        ]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(
          kind === "utility" ? "probe.spec.js" : '"numPassedTests":1',
        );
        expect(result.stderr).not.toMatch(/waiting for|No tests ran|Tip —/);
        expect(jobs()).toEqual(before);
      });
    },
    35000,
  );

  it.each([
    [
      "delegated serial",
      () => [...pnpm, "test", "--runInBand", "--runTestsByPath", file],
      false,
      false,
    ],
    [
      "fallback",
      () => [...pnpm, "run", "test", "-w1", ...selection],
      false,
      false,
    ],
    [
      "direct wrapper at capacity",
      () => [...direct, "test", "-w1", ...selection],
      true,
      false,
    ],
    [
      "direct scheduler behind an exclusive waiter",
      () => [
        process.execPath,
        join(__dirname, "fixtures/queue-runner.js"),
        JSON.stringify({
          mode: "shared",
          command: process.execPath,
          args: ["-e", "process.exit(9)"],
          explicitWorkers: 1,
        }),
      ],
      false,
      true,
    ],
  ])(
    "rejects a dependent %s child without disturbing the queue",
    async (_, args, full, blocked) => {
      const older = { mode: "exclusive", owner: createOwner() };
      await withParent("shared", full, async () => {
        if (blocked) expect(queue.admit(older, host).status).toBe("wait");
        const before = jobs();
        const result = await run(args());
        expect(result.stderr).toMatch(/nested full-tests.*shared parent/i);
        expect(result.code).toBe(1);
        expect(result.stderr).not.toMatch(/waiting for|No tests ran|Tip —/);
        expect(jobs()).toEqual(before);
      });
      expect(queue.admit(older, host).workers).toBe(13);
      queue.release(older.owner);
      expect(jobs()).toEqual([]);
    },
    35000,
  );

  it.each([
    ["directory", ["test:full"]],
    ["capacity", ["run", "test"]],
    ["capacity", ["test"]],
  ])(
    "runs after a %s wait for pnpm %j, then refuses a fresh low limit",
    async (source, script) => {
      const args = [...pnpm, ...script, "-w1", ...selection];
      const blocker = createOwner();
      let holder, release;
      if (source === "directory") {
        const stop = join(root, "stop");
        holder = runExclusive({
          name: "full-tests",
          lockRoot: root,
          pollMs: 20,
          command: process.execPath,
          args: [
            "-e",
            `
          const stop = ${JSON.stringify(stop)};
          setInterval(() => { if (require("node:fs").existsSync(stop)) process.exit(0) }, 10);
          setTimeout(() => process.exit(1), 20000);
        `,
          ],
        });
        release = () => fs.writeFileSync(stop, "");
      } else {
        queue.admit({ mode: "shared", owner: blocker, ci: true }, host);
        release = () => queue.release(blocker);
      }
      let result;
      try {
        result = await run(args, release);
      } finally {
        release();
        await holder;
      }
      expect(result.notice).toContain(
        source === "directory" ? "waiting for pid" : "waiting for capacity",
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('"numPassedTests":1');
      expect(fs.readFileSync(join(root, "ran"), "utf8")).toBe("ok");
      expect(result.stderr.match(/Tip —/g)).toHaveLength(1);
      expect(result.stderr).toMatch(
        /Tip — Jest used 1 worker\..*\nQueue "full-tests" waited /,
      );
      if (script[0] === "test:full")
        expect(result.stderr).toContain(
          "automatic allocation (9 for this run)",
        );
      expect(result.stderr).not.toContain("No tests ran");
      expect(jobs()).toEqual([]);
      const fresh = await run(args);
      expect(fresh.code).toBe(2);
      expect(fresh.stderr).toContain("No tests ran");
      expect(fresh.stderr).not.toMatch(/Tip —|waiting for/);
      expect(jobs()).toEqual([]);
    },
    60000,
  );
});
