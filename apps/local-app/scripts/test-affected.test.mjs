import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { scripts as commands } from "./test-args.mjs";
import { prepareJest } from "./test-queue.mjs";
import { changedFiles, runAffected, selectTests } from "./test-affected.mjs";

const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const { defaults } = commands.test;
const app = "apps/local-app/";
const chat = app + "src/modules/cloud-tunnel/services/mobile-chat-rpc.service.ts";
const boardSpec = app + "src/modules/cloud-tunnel/services/mobile-board-rpc.service.spec.ts";

// The entry point dynamically imports affected discovery before validating filters.
test("affected CLI rejects path filters before discovery", () => {
  const [, script, kind] = scripts["test:affected"].split(" ");
  const result = spawnSync(process.execPath, [script, kind, "--", "-w3", "-t", "name"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test:affected accepts/);
});

test("collects staged, unstaged, deleted and nested untracked files without splitting names", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "affected-tests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "no-global-config") },
    });
  git("init", "--quiet");
  for (const file of ["edited", "old", "new name"]) writeFileSync(join(dir, file), "original");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
  writeFileSync(join(dir, "edited"), "modified");
  git("mv", "old", "renamed");
  rmSync(join(dir, "new name"));
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "new test.ts"), "");
  assert.deepEqual(changedFiles(dir).sort(), [
    "edited",
    "nested/new test.ts",
    "new name",
    "old",
    "renamed",
  ]);
});

test("unindexed inputs force an unfiltered queued run even alongside a changed spec", () => {
  for (const file of [
    "scripts/lib/test-capacity.js",
    "scripts/lib/git-shim.js",
    "scripts/lib/git-supervisor.js",
    "pnpm-lock.yaml",
    "turbo.json",
    "packages/shared/src/schemas/env-vars.ts",
    "packages/shared/src/mobile-rpc-contract/index.ts",
    "packages/proxmox-client/src/index.ts",
    ...[
      "test/factories/track.ts",
      "test/helpers/fixture-pid.ts",
      "test/mocks/devchain-shared.ts",
      "src/app.module.ts",
      "src/main.ts",
      "src/test-setup.ts",
      "drizzle/meta/_journal.json",
      "templates/teams-dev.json",
      "templates-src/teams-dev/prompts/006-development-standards.md",
      "package.json",
      "src/modules/cloud/deleted.ts",
    ].map((path) => app + path),
  ])
    assert.deepEqual(selectTests([boardSpec, file], defaults).args, [], file);
  assert.equal(selectTests(["docs/testing.md"], defaults).args, undefined);
});

test("discovery failure queues the whole default suite and preserves its exit status", async () => {
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    return 7;
  };
  const failed = () => {
    throw new Error("Git unavailable");
  };
  assert.equal(await runAffected([], run, failed), 7);
  assert.equal(await runAffected([], run, () => []), 0);
  await assert.rejects(runAffected(["--onlyChanged"], run, failed), /accepts/);
  assert.deepEqual(calls, [["test:affected", [], []]]);
  const plan = await runAffected(
    ["--", "--max-workers", "3", "-w12.5%", "--listTests"],
    (kind, raw, selection) =>
      prepareJest(kind, raw, selection, { cpus: 24, freeBytes: 64 * 1024 ** 3 }),
    failed,
  );
  assert.equal(plan.explicitWorkers, 2);
  assert.equal(plan.mode, "utility");
  assert.deepEqual(plan.selection, []);
  assert.deepEqual(plan.defaults, defaults);
});

test("changed CLI, UI helper and e2e specs use their default projects", () => {
  const files = [
    "scripts/__tests__/cli-queue.test.js",
    app + "test/helpers/fixture-pid.spec.ts",
    app + "test/app.e2e-spec.ts",
  ];
  const { args } = selectTests(files, defaults);
  assert.equal(args[0], "--runTestsByPath");
  assert.deepEqual(
    args
      .slice(1)
      .map((path) => basename(path))
      .sort(),
    files.map((path) => basename(path)).sort(),
  );
});

// Exercise Jest itself: file-name heuristics cannot tell a real handler from
// the same provider imported only through the bootstrap mock.
test("phone edits keep real RPC, module, bootstrap and explicitly changed tests without Git recovery", () => {
  const edited = app + "src/modules/storage/local/storage-routes.spec.ts";
  const { args } = selectTests(
    [
      chat,
      boardSpec,
      edited,
      app + "src/modules/cloud/services/event-mapper.service.ts",
      app + "src/modules/cloud-tunnel/services/mobile-rpc-contract.generated.ts",
      "packages/shared/src/mobile-rpc-contract/index.ts",
      "apps/notifications-service/src/modules/transform/mappers/project-deep-link.ts",
    ],
    defaults,
  );
  assert.equal(args[0], "--runTestsByPath");
  const names = args.slice(1).map((path) => basename(path));
  assert.equal(new Set(args).size, args.length);
  for (const name of [
    "mobile-tracks.integration.spec.ts",
    "mobile-chat-rpc.service.spec.ts",
    basename(boardSpec),
    basename(edited),
    "app-root.bootstrap.integration.spec.ts",
    "event-mapper.notification-link.spec.ts",
    "api-contract-coverage.integration.spec.ts",
    "remotes.workspace-grants.two-instance.integration.spec.ts",
    "cloud-signin.two-instance.integration.spec.ts",
  ])
    assert.ok(names.includes(name), name);
  assert.ok(!names.includes("git-ownership.recovery.two-instance.integration.spec.ts"));
});

test("a shared fixture in a mixed change retains the real ownership tests", () => {
  const { args } = selectTests([chat, app + "src/common/test/git-ownership.fixture.ts"], defaults);
  assert.ok(
    args.some((path) => path.endsWith("git-ownership.recovery.two-instance.integration.spec.ts")),
  );
});
