import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createOwner, openTestCapacity } from "../../../scripts/lib/test-capacity.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(repo, "scripts/cli.js");
const pnpm = ["pnpm", "--filter", "local-app"];
const queued = [process.execPath, cli, "queue", "full-tests", "--"];
const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Only actual package and CLI processes exercise cwd changes, version detection and exit propagation.
function checkout(t, legacy = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "queue-app-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "apps/local-app");
  const locks = join(root, "locks");
  const probe = join(root, "probe.cjs");
  const report = join(root, "report.json");
  const body = join(root, "ran");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(root, "node_modules"));
  for (const dir of ["node_modules/jest", "node_modules/better-sqlite3", "packages", "scripts"])
    symlinkSync(join(repo, dir), join(root, dir), "dir");
  for (const file of ["test-args.mjs", "test-queue.mjs", "test-affected.mjs", "test-inputs.mjs"])
    copyFileSync(new URL(file, import.meta.url), join(app, "scripts", file));
  writeFileSync(
    join(root, "pnpm-workspace.yaml"),
    "verifyDepsBeforeRun: false\npackages: ['apps/*']\n",
  );
  writeFileSync(join(root, "package.json"), '{"private":true}');
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({
      name: "local-app",
      private: true,
      scripts: {
        test: legacy ? "node ../../legacy.cjs node probe-legacy.cjs" : scripts.test,
        "test:affected": scripts["test:affected"],
        "test:full": scripts["test:full"],
        "test:lowmem": scripts["test:lowmem"],
      },
      jest: { displayName: "cli-helpers", transform: {} },
    }),
  );
  writeFileSync(
    join(app, "case.test.js"),
    `
    test("selected", () => {
      require("node:fs").writeFileSync(process.env.TEST_BODY, "ran");
      expect(process.env.TEST_FAIL).toBeUndefined();
    });
  `,
  );
  writeFileSync(
    join(root, "legacy.cjs"),
    `
    const { runExclusive } = require("./scripts/lib/exclusive-run");
    runExclusive({ name: "full-tests", command: process.argv[2], args: process.argv.slice(3) })
      .then(code => process.exitCode = code);
  `,
  );
  writeFileSync(join(app, "probe-legacy.cjs"), "");
  // Supply a reproducible host size and observe the actual Jest argv before any test body.
  writeFileSync(
    probe,
    `
    const os = require("node:os");
    if (process.argv[1]?.endsWith("test-queue.mjs") || process.argv[1]?.endsWith("cli.js")) {
      os.availableParallelism = () => 18;
      os.freemem = () => 32 * 1024 ** 3;
      require("node:module").syncBuiltinESMExports();
    }
    if (/\\/(jest\\/bin\\/jest.js|probe-legacy.cjs)$/.test(process.argv[1])) {
      const fs = require("node:fs");
      const root = process.env.DEVCHAIN_QUEUE_DIR;
      function claims() {
        if (!fs.existsSync(root + "/full-tests.sqlite")) return [];
        const db = new (require("better-sqlite3"))(root + "/full-tests.sqlite", { readonly: true });
        const jobs = db.prepare("SELECT mode,workers,automaticWorkers,capacity FROM jobs").all();
        db.close();
        return jobs;
      }
      const summary = ({ mode, workers }) => ({ mode, workers });
      const grants = claims();
      const jobs = grants.map(summary);
      if (process.argv.includes("--listTests")) {
        fs.writeFileSync(process.env.TEST_REPORT + ".list", JSON.stringify({ jobs, args: process.argv.slice(2) }));
      }
      if (process.env.TEST_COVERAGE) process.on("exit", () => {
        if (fs.existsSync(process.env.TEST_COVERAGE)) {
          fs.writeFileSync(process.env.TEST_REPORT + ".coverage", JSON.stringify(claims().map(summary)));
        }
      });
      fs.writeFileSync(process.env.TEST_REPORT, JSON.stringify({
        root, jobs, grants, args: process.argv.slice(2), directory: fs.existsSync(root + "/full-tests")
      }));
    }
  `,
  );
  const env = {
    ...process.env,
    DEVCHAIN_QUEUE_DIR: locks,
    TEST_REPORT: report,
    TEST_BODY: body,
    NODE_OPTIONS: "--require=" + JSON.stringify(probe),
  };
  for (const key of [
    "CI",
    "GITHUB_ACTIONS",
    "DEVCHAIN_QUEUE_HELD",
    "DEVCHAIN_TEST_QUEUE_TOKEN",
    "DEVCHAIN_ALLOW_LOW_WORKERS",
  ])
    delete env[key];
  function run([command, ...args], status = 0, overrides = {}, cwd = root) {
    const result = spawnSync(command, args, {
      cwd,
      env: { ...env, ...overrides },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, status, result.error?.message ?? result.stderr + result.stdout);
    assert.equal(existsSync(join(locks, "full-tests")), false);
    if (!existsSync(join(locks, "full-tests.sqlite"))) return result;
    const db = new Database(join(locks, "full-tests.sqlite"), { readonly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) FROM jobs").pluck().get(), 0);
    } finally {
      db.close();
    }
    return result;
  }
  return {
    run,
    root,
    app,
    env,
    locks,
    report,
    body,
    read: (suffix = "") => JSON.parse(readFileSync(report + suffix, "utf8")),
  };
}

// Hold a real Jest test open until a second caller has joined it. Keep fixture
// outputs outside the set of inputs just as the real queue and test logs are.
function sharedCheckout(t) {
  const children = [];
  t.after(async () => {
    if (existsSync(locks)) release();
    await Promise.all(children.map((c) => c.done));
  });
  const { root, app, body, env, locks } = checkout(t);
  const stop = join(locks, "stop");
  writeFileSync(
    join(root, ".gitignore"),
    "/scripts\n/packages\n/node_modules\n/locks\n/ran\n/report.json\n",
  );
  writeFileSync(
    join(app, "case.test.js"),
    `
    const fs = require("node:fs");
    test("shared result", async () => {
      fs.appendFileSync(process.env.TEST_BODY, "x");
      while (!fs.existsSync(process.env.DEVCHAIN_QUEUE_DIR + "/stop")) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(process.env.TEST_FAIL).toBeUndefined();
    }, 20000);
  `,
  );
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
  // An uncommitted package change forces test:affected to choose all projects.
  writeFileSync(join(app, "package.json"), "\n", { flag: "a" });
  const release = () => writeFileSync(stop, "");
  function launch(command, extra = {}) {
    const [cmd, ...args] = command ?? [process.execPath, "scripts/test-queue.mjs", "test"];
    const proc = spawn(cmd, args, {
      cwd: command ? root : app,
      env: { ...env, ...extra },
      timeout: 30000,
    });
    const caller = { proc, stderr: "", done: once(proc, "close").then(([code]) => code) };
    proc.stderr.on("data", (chunk) => (caller.stderr += chunk));
    proc.stdout.resume();
    children.push(caller);
    return caller;
  }
  async function until(predicate) {
    const deadline = Date.now() + 12000;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(children.map((child) => child.stderr).join("\n"));
      await delay(20);
    }
  }
  return { launch, until, release, root, body, env, locks };
}

test("cancelling one follower leaves the leader and other followers running", async (t) => {
  const { launch, until, body } = sharedCheckout(t);
  const leader = launch();
  await until(() => existsSync(body));
  const a = launch();
  const b = launch();
  await until(() => [a, b].every((c) => c.stderr.includes("joined an identical test run")));
  a.proc.kill("SIGINT");
  assert.equal(await a.done, 130);
  assert.equal(leader.proc.exitCode, null);
  assert.equal(b.proc.exitCode, null);
  leader.proc.kill("SIGTERM");
  assert.deepEqual(await Promise.all([leader.done, b.done]), [143, 143]);
  assert.equal(readFileSync(body, "utf8"), "x");
});

test("a lost leader cannot leave a follower waiting or publish success", async (t) => {
  const { launch, until, release, body } = sharedCheckout(t);
  const leader = launch();
  await until(() => existsSync(body));
  const other = launch();
  await until(() => other.stderr.includes("joined an identical test run"));
  leader.proc.kill("SIGKILL");
  release();
  assert.equal(await other.done, 2);
  assert.match(other.stderr, /lost the shared run/);
});

test("a follower checks for edits before accepting a published pass", async (t) => {
  const { launch, until, release, root, body } = sharedCheckout(t);
  const leader = launch();
  await until(() => existsSync(body));
  const other = launch();
  await until(() => other.stderr.includes("joined an identical test run"));
  other.proc.kill("SIGSTOP");
  try {
    release();
    assert.equal(await leader.done, 0);
    writeFileSync(join(root, "new.js"), "export default 1");
  } finally {
    other.proc.kill("SIGCONT");
  }
  assert.equal(await other.done, 2);
  assert.match(other.stderr, /inputs changed/);
});

for (const [label, expected] of [
  ["pass", 0],
  ["fail", 1],
  ["changed", 2],
]) {
  test(`CLI full test and affected fallback share one run (${label})`, async (t) => {
    const { launch, until, release, root, body, env, locks } = sharedCheckout(t);
    if (expected === 1) env.TEST_FAIL = "1";
    const first = launch([...queued, ...pnpm, "test"], { DEVCHAIN_AGENT_ID: "first" });
    await until(() => existsSync(body));
    const second = launch([...pnpm, "test:affected"], { DEVCHAIN_AGENT_ID: "second" });
    await until(
      () =>
        second.stderr.includes("joined an identical test run") ||
        readFileSync(body, "utf8").length > 1,
    );
    if (label === "changed") writeFileSync(join(root, "new-source.js"), "export default 1");
    release();
    const codes = await Promise.all([first.done, second.done]);
    assert.match(second.stderr, /Affected tests: full suite:/);
    assert.match(second.stderr, /joined an identical test run/);
    assert.deepEqual(codes, [expected, expected], first.stderr + second.stderr);
    assert.equal(readFileSync(body, "utf8"), "x");
    const log = first.stderr.match(/Log (.+\.log)/)?.[1];
    assert.ok(log && second.stderr.includes(`joined an identical test run. Log ${log}`));
    assert.ok(second.stderr.includes(`finished with exit code ${expected}. Log ${log}`));
    if (expected === 2) assert.match(second.stderr, /Run the tests again/);
    assert.equal(statSync(log).mode & 0o777, 0o600);
    assert.match(readFileSync(log, "utf8"), expected === 1 ? /1 failed/ : /1 passed/);
    const db = new Database(join(locks, "full-tests.sqlite"), { readonly: true });
    try {
      for (const table of ["jobs", "followers"])
        assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0);
    } finally {
      db.close();
    }
    if (label === "pass") {
      utimesSync(log, 1, 1);
      assert.equal(await launch([...pnpm, "test"]).done, 0);
      assert.equal(readFileSync(body, "utf8"), "xx");
      assert.equal(existsSync(log), false);
    }
  });
}

for (const [label, prefix, directory] of [
  ["direct", [], false],
  ["delegated", queued, false],
  ["legacy outer CLI", [process.execPath, "legacy.cjs"], true],
]) {
  test(`${label} pnpm runs with one shared grant and clean JSON`, (t) => {
    const { run, read, locks } = checkout(t);
    const output = run(
      [...prefix, ...pnpm, "test", "--", "-w1", "--max-workers=34%", "--json", "-t", "selected"],
      0,
      { DEVCHAIN_QUEUE_DIR: "./locks" },
    );
    assert.equal(JSON.parse(output.stdout).numPassedTests, 1);
    const snapshot = read();
    assert.equal(snapshot.root, locks);
    assert.equal(snapshot.directory, directory);
    assert.deepEqual(snapshot.jobs, [{ mode: "shared", workers: 6 }]);
    assert.deepEqual(
      snapshot.args.filter((arg) => arg.startsWith("--maxWorkers")),
      ["--maxWorkers=6"],
    );
    assert.equal(output.stderr.match(/Tip —/g)?.length, 1);
    assert.match(output.stderr, /Jest used 6 workers.*automatic allocation \(7 for/);
  });
}

// The Local App projects and a cold index exercise Jest discovery before any test runs.
const fixture = "test/helpers/fixture-pid.spec.ts";
for (const [option, jobs] of [
  ["--detectOpenHandles", [{ mode: "exclusive", workers: 1 }]],
  ["--testPathPatterns=never-matches", []],
  ["--findRelatedTests", []],
]) {
  test(`pnpm runs the exact named fixture with a single worker for ${option}`, (t) => {
    const { run, read } = checkout(t);
    const output = run(
      [
        ...pnpm,
        "test",
        "--runTestsByPath",
        fixture,
        option,
        "-w1",
        "--no-cache",
        "-t",
        "signals a valid PID once",
        "--json",
        "--debug",
      ],
      0,
      {},
      repo,
    );
    const results = JSON.parse(output.stdout);
    assert.equal(results.numPassedTests, 1);
    assert.deepEqual(
      results.testResults.map(({ name }) => name),
      [join(repo, "apps/local-app", fixture)],
    );
    assert.match(output.stderr, /"maxWorkers": 1,/);
    assert.deepEqual(read().jobs, jobs);
    assert.doesNotMatch(output.stderr, /No tests ran|Tip —/);
  });
}

for (const inline of [true, false]) {
  test(`coverage keeps exclusive ownership through report creation (${inline ? "inline" : "file"})`, (t) => {
    const { app, run, read } = checkout(t);
    const coverageDirectory = join(app, "coverage");
    const config = JSON.stringify({
      ...(inline ? { displayName: "cli-helpers" } : { projects: [{ displayName: "cli-helpers" }] }),
      collectCoverage: true,
      coverageDirectory,
      coverageReporters: ["json-summary"],
    });
    if (!inline) writeFileSync(join(app, "coverage.json"), config);
    const flags = inline
      ? ["--config=" + config, "--runTestsByPath", "case.test.js"]
      : ["-c", "coverage.json"];
    const output = run([...pnpm, "test", ...flags, "--json"], 0, {
      TEST_COVERAGE: join(coverageDirectory, "coverage-summary.json"),
    });
    assert.equal(JSON.parse(output.stdout).numPassedTests, 1);
    const jobs = [{ mode: "exclusive", workers: inline ? 1 : 13 }];
    assert.deepEqual(read().jobs, jobs);
    assert.deepEqual(read(".coverage"), jobs);
  });
}

test("a config factory runs once and bounds both a bare-path probe and execution", (t) => {
  const { app, run, read } = checkout(t);
  writeFileSync(
    join(app, "serial.cjs"),
    `
    module.exports = () => {
      require("node:fs").writeFileSync("evaluated", process.env.NODE_ENV, {flag: "wx"});
      return {displayName: "cli-helpers", detectOpenHandles: true};
    };
  `,
  );
  const result = run([...pnpm, "test", "--config=serial.cjs", "-w1", "case.test.js", "--json"]);
  assert.equal(JSON.parse(result.stdout).numPassedTests, 1);
  assert.equal(readFileSync(join(app, "evaluated"), "utf8"), "test");
  assert.deepEqual(read(".list").jobs, []);
  assert.deepEqual(read().jobs, [{ mode: "exclusive", workers: 1 }]);
  for (const { args } of [read(".list"), read()]) assert.ok(args.includes("--maxWorkers=1"));
  const snapshot = read()
    .args.find((arg) => arg.startsWith("--config="))
    .slice("--config=".length);
  assert.equal(existsSync(snapshot), false);
});

// Jest finds failed tests in a cache shared by separate invocations of the same project.
for (const source of ["--config", "--projects", "child project"]) {
  test(`onlyFailures reruns a failing suite from a ${source} factory`, (t) => {
    const { app, run } = checkout(t);
    const file = join(app, "jest.config.cjs");
    writeFileSync(file, 'module.exports = () => ({ displayName: "cli-helpers", transform: {} });');
    let flags = [source, file];
    if (source === "child project") {
      writeFileSync(join(app, "root.json"), JSON.stringify({ projects: [file] }));
      flags = ["--config=root.json"];
    }
    const args = [
      process.execPath,
      "scripts/test-queue.mjs",
      "test",
      ...flags,
      "--cacheDirectory",
      join(app, "cache"),
      "--runInBand",
      "--json",
    ];
    for (const extra of [[], ["--onlyFailures", "--passWithNoTests"]]) {
      const result = run([...args, ...extra], 1, { TEST_FAIL: "1" }, app);
      assert.equal(JSON.parse(result.stdout).numFailedTests, 1);
    }
  });
}

for (const source of ["--projects", "--config"]) {
  test(`project factories from ${source} run once across admission, discovery and execution`, (t) => {
    const { app, run, read } = checkout(t);
    const projects = ["a", "b"].map((name) => {
      const dir = join(app, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "case.test.js"), 'test("selected", () => {});');
      writeFileSync(
        join(dir, "jest.config.cjs"),
        `
      module.exports = () => {
        require("node:fs").appendFileSync("calls", "${name}");
        return { displayName: "cli-helpers", detectOpenHandles: ${name === "a"},
          ${name === "a" ? 'id: "explicit-project"' : ""} };
      };
    `,
      );
      return dir;
    });
    const calls = join(app, "calls");
    function checkCalls() {
      assert.deepEqual([...readFileSync(calls, "utf8")].sort(), ["a", "b"]);
      writeFileSync(calls, "");
    }
    const fromConfig = source === "--config";
    if (fromConfig) {
      writeFileSync(join(app, "root.cjs"), "module.exports = " + JSON.stringify({ projects }));
    }
    const flags = fromConfig ? ["--config=root.cjs"] : ["--projects", ...projects];
    function projectIds(command) {
      const { stdout } = run([...command, ...flags, "--showConfig"], 0, {}, app);
      checkCalls();
      return JSON.parse(stdout).configs.map(({ id }) => id);
    }
    const ids = projectIds([process.execPath, join(repo, "node_modules/jest/bin/jest.js")]);
    assert.deepEqual(projectIds([process.execPath, "scripts/test-queue.mjs", "test"]), ids);
    const list = [...flags, "--listTests", "--json", "--maxWorkers=1"];
    const direct = run(
      [
        process.execPath,
        join(repo, "node_modules/jest/bin/jest.js"),
        "--selectProjects",
        "cli-helpers",
        ...list,
      ],
      0,
      {},
      app,
    );
    const expected = JSON.parse(direct.stdout).sort();
    assert.deepEqual(
      expected,
      projects.map((dir) => join(dir, "case.test.js")),
    );
    checkCalls();
    const listed = run([...pnpm, "test", ...list]);
    assert.deepEqual(JSON.parse(listed.stdout).sort(), expected);
    assert.deepEqual(read().jobs, []);
    checkCalls();
    if (fromConfig) {
      writeFileSync(join(app, "root.cjs"), 'module.exports = {projects: ["<rootDir>/[ab]"]};');
    }
    const selection = fromConfig ? flags : ["--projects=a", "b"];
    const result = run([...pnpm, "test", ...selection, "-w1", "a/case.test.js", "--json"]);
    assert.deepEqual(
      JSON.parse(result.stdout).testResults.map(({ name }) => name),
      [expected[0]],
    );
    checkCalls();
    assert.deepEqual(read(".list").jobs, []);
    assert.ok(read(".list").args.includes("a/case.test.js"));
    // A root config supplies global settings even when its first child asks for serial execution.
    assert.deepEqual(read().jobs, fromConfig ? [] : [{ mode: "exclusive", workers: 1 }]);
    for (const { args } of [read(".list"), read()]) assert.ok(args.includes("--maxWorkers=1"));
  });
}

test("disabled coverage and detection allow ordinary local sharing with the default snapshot mode", (t) => {
  const { run, read } = checkout(t);
  const config = JSON.stringify({
    displayName: "cli-helpers",
    collectCoverage: true,
    detectOpenHandles: true,
    coverageDirectory: "coverage",
  });
  const result = run([
    ...pnpm,
    "test",
    "-c",
    config,
    "--no-coverage",
    "--detect-open-handles=false",
    "--debug",
    "--json",
  ]);
  assert.equal(JSON.parse(result.stdout).numPassedTests, 1);
  assert.match(result.stderr, /"updateSnapshot": "new"/);
  assert.match(result.stderr, /"coverageDirectory": ".*coverage"/);
  assert.deepEqual(read().jobs, [{ mode: "shared", workers: 7 }]);
});

test("listing with a coverage config skips admission and never launches a test", (t) => {
  const { run, read, body } = checkout(t);
  const output = run([
    ...pnpm,
    "test",
    '--config={"displayName":"cli-helpers","collectCoverage":true}',
    "--listTests",
    "--json",
  ]);
  assert.equal(JSON.parse(output.stdout).length, 1);
  assert.deepEqual(read().jobs, []);
  assert.equal(existsSync(body), false);
});

for (const [label, args, error] of [
  ["missing config", ["--config=missing.cjs"], /Can't find a root directory|config file/i],
  ["non-JSON project", ["--projects", ".", "unsafe.cjs", "-w1"], /Cannot safely reuse/],
  ["non-JSON child", ["--config=root.json"], /Cannot safely reuse/],
]) {
  test(`${label} stops before probing or starting Jest`, (t) => {
    const { app, run, body, report } = checkout(t);
    writeFileSync(join(app, "unsafe.cjs"), "module.exports = { globals: { callback() {} } };");
    writeFileSync(join(app, "root.json"), '{"projects":["<rootDir>/unsafe.cjs"]}');
    const output = run([...pnpm, "test", ...args, "case.test.js"], 1);
    assert.match(output.stderr, error);
    assert.equal(existsSync(report), false);
    assert.equal(existsSync(body), false);
  });
}

// Jest exits from its parser on conflicting flags, so exercise the CLI in a child.
test("explicit serial and worker flags remain a Jest error", (t) => {
  const { run, body, report } = checkout(t);
  const output = run([...pnpm, "test", "--detectOpenHandles", "-i", "-w1"], 1);
  assert.match(output.stderr, /Both --runInBand and --maxWorkers/);
  assert.equal(existsSync(report), false);
  assert.equal(existsSync(body), false);
});

test("an older wrapper reuses the outer directory while the CLI reserves exclusive capacity", (t) => {
  const { run, read } = checkout(t, true);
  run([...queued, ...pnpm, "test"]);
  assert.equal(read().directory, true);
  assert.deepEqual(read().jobs, [{ mode: "exclusive", workers: 13 }]);
});

test("an unsupported outer command supplies its exclusive budget to the nested wrapper", (t) => {
  const { run, read } = checkout(t);
  const output = run([...queued, ...pnpm, "run", "test", "-w10"]);
  assert.deepEqual(read().jobs, [{ mode: "exclusive", workers: 13 }]);
  assert.ok(read().args.includes("--maxWorkers=10"));
  assert.match(output.stderr, /Jest used 10 workers.*automatic allocation \(13 for/);
});

// A nested wrapper uses the outer reservation, so only the launched argv and
// the tip expose its own grant. A direct run also persists the comparison.
for (const [label, prefix] of [
  ["direct", []],
  ["inherited", queued],
]) {
  for (const limit of [undefined, 6, 7, 4]) {
    test(`${label} test:full compares ${limit ?? "the default"} with the 50% script limit`, (t) => {
      const { run, read, report, body } = checkout(t);
      const args = [...prefix, ...pnpm, "test:full", "--testPathPatterns=case.test", "--json"];
      if (limit) args.push("-w" + limit);
      const result = run(args, limit === 4 ? 2 : 0);
      if (limit === 4) {
        assert.match(result.stderr, /No tests ran.*Requested 4 workers.*would use 9/);
        assert.equal(existsSync(report), false);
        assert.equal(existsSync(body), false);
        return;
      }
      const workers = limit ?? 9;
      assert.equal(JSON.parse(result.stdout).numPassedTests, 1);
      const snapshot = read();
      assert.deepEqual(snapshot.grants, [
        prefix.length
          ? { mode: "exclusive", workers: 13, automaticWorkers: 13, capacity: 13 }
          : { mode: "exclusive", workers, automaticWorkers: 9, capacity: 13 },
      ]);
      assert.ok(snapshot.args.includes("--maxWorkers=" + workers));
      if (limit)
        assert.ok(
          result.stderr.includes(
            `Jest used ${workers} workers. Omit worker flags for automatic allocation (9 for this run).`,
          ),
        );
      else assert.doesNotMatch(result.stderr, /Tip —/);
    });
  }
}

test("test:lowmem exempts a low override and preserves the default comparison", (t) => {
  const { run, read } = checkout(t);
  const output = run([...pnpm, "test:lowmem", "-w1"]);
  assert.deepEqual(read().grants, [
    { mode: "exclusive", workers: 1, automaticWorkers: 4, capacity: 13 },
  ]);
  assert.ok(read().args.includes("--maxWorkers=1"));
  assert.doesNotMatch(output.stderr, /Tip —/);
});

for (const kind of ["test", "test:affected"]) {
  test(`${kind} refuses a low final limit before Jest and suggests a safe retry`, (t) => {
    const { run, body, report } = checkout(t);
    const filters = kind === "test" ? ["-t", "sensitive-filter"] : [];
    const output = run([...queued, ...pnpm, kind, "--maxWorkers=10", "-w3", ...filters], 2);
    assert.equal(existsSync(body), false);
    assert.equal(existsSync(report), false);
    const messages = output.stderr.split("\n").filter((line) => line.includes("No tests ran"));
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Requested 3 workers.*Automatic allocation would use 7/);
    assert.ok(messages[0].includes("pnpm --filter local-app " + kind));
    assert.doesNotMatch(messages[0], /sensitive-filter|case.test.js|queue-app-/);
    assert.doesNotMatch(output.stderr, /Tip —/);
  });
}

for (const [kind, requested, granted] of [
  ["test", 999, 13],
  ["test:affected", 1, 1],
]) {
  test(`${kind} override suppresses refusal and tips within the pool`, (t) => {
    const { run, read } = checkout(t);
    const output = run([...queued, ...pnpm, kind, "-w" + requested], 0, {
      DEVCHAIN_ALLOW_LOW_WORKERS: "1",
    });
    assert.deepEqual(read().jobs, [{ mode: "shared", workers: granted }]);
    assert.ok(read().args.includes("--maxWorkers=" + granted));
    assert.doesNotMatch(output.stderr, /Tip —/);
  });
}

for (const failure of [false, true]) {
  test(`one tip follows ${failure ? "a failed test" : "an empty selection"}`, (t) => {
    const { run } = checkout(t);
    const args = failure ? [] : ["--testPathPatterns=nothing-matches", "--passWithNoTests"];
    const result = run(
      [...pnpm, "test", "-w6", ...args],
      failure ? 1 : 0,
      failure ? { TEST_FAIL: "1" } : {},
    );
    assert.equal(result.stderr.match(/Tip —/g)?.length, 1);
    if (failure) assert.match(result.stderr, /Tests:.*failed[\s\S]+Tip —/);
  });
}

for (const [kind, mode, automaticWorkers] of [
  ["test", "shared", 7],
  ["test:full", "exclusive", 9],
]) {
  test(`${kind} runs after waiting and prints one tip before the wait summary`, async (t) => {
    const { app, locks, env, read } = checkout(t);
    const db = openTestCapacity(locks);
    const owner = createOwner();
    t.after(() => db.close());
    assert.equal(db.admit({ mode: "exclusive", owner }).status, "granted");
    const child = spawn(process.execPath, ["scripts/test-queue.mjs", kind, "-w1"], {
      cwd: app,
      env,
      timeout: 20000,
    });
    let log = "";
    let released = false;
    child.stderr.on("data", (chunk) => {
      log += chunk;
      if (!released && log.includes("waiting for capacity")) released = db.release(owner);
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0, log);
    assert.equal(released, true);
    assert.deepEqual(read().grants, [{ mode, workers: 1, automaticWorkers, capacity: 13 }]);
    assert.ok(log.includes(`automatic allocation (${automaticWorkers} for this run)`));
    assert.equal(log.match(/Tip —/g)?.length, 1);
    assert.match(log, /Tests:.*passed[\s\S]*Tip —.*\nQueue "full-tests" waited .*\n$/);
  });
}
