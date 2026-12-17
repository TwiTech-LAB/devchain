import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { buildArgv } from "jest";
import { prepareJest, runQueuedJest } from "./test-queue.mjs";
import { scripts } from "./test-args.mjs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const file = "test/helpers/fixture-pid.spec.ts";
const roomy = { cpus: 100, freeBytes: 300 * 1024 ** 3 };
const prepare = (args, kind = "test") => prepareJest(kind, args, [], roomy);

// Only Jest's parser can tell whether a value was consumed by an option.
for (const args of [
  ["--maxWorkers", "3"],
  ["--max-workers=3"],
  ["-w3"],
  ["-w=3"],
  ["-w", "3"],
  ["--maxWorkers=75%", "-w4", "--max-workers", "3"],
]) {
  test(`last caller limit wins for ${args.join(" ")}`, async () => {
    const plan = await prepare(["--", ...args, "-t", "name", "--", "-w9", "--maxWorkers=8"]);
    assert.equal(plan.explicitWorkers, 3);
    const argv = await buildArgv(plan.args);
    assert.equal(argv.maxWorkers, "3");
    assert.equal(argv.testNamePattern, "name");
    assert.deepEqual(argv._, ["-w9", "--maxWorkers=8"]);
    assert.deepEqual(argv.selectProjects, [
      "backend-unit",
      "backend-integration",
      "ui",
      "cli-helpers",
      "e2e",
    ]);
  });
}

test("worker flags separate multiple variadic options from positional patterns", async () => {
  const raw = [
    "--listTests",
    "--json",
    "--selectProjects",
    "ui",
    "-w3",
    "Button",
    "--reporters",
    "default",
    "-w4",
    "Dialog",
  ];
  const plan = await prepare(raw);
  const argv = await buildArgv(plan.args);
  assert.deepEqual(argv._, ["Button", "Dialog"]);
  assert.deepEqual(argv.reporters, ["default"]);
  assert.deepEqual(argv.selectProjects, [
    "backend-unit",
    "backend-integration",
    "ui",
    "cli-helpers",
    "e2e",
    "ui",
  ]);
  assert.equal(argv.maxWorkers, "4");
  assert.equal(plan.mode, "utility");
});

test("CPU and memory bounds apply without turning defaults into caller limits", async () => {
  const plan = await prepareJest("test", [], [], { cpus: 16, freeBytes: 9.9 * 1024 ** 3 });
  assert.equal((await buildArgv(plan.args)).maxWorkers, "3");
  assert.equal(plan.explicitWorkers, undefined);
  const explicit = await prepare(["-w120"]);
  assert.equal((await buildArgv(explicit.args)).maxWorkers, "100");
  assert.equal(explicit.explicitWorkers, 120);
});

test("percentages use Jest's integer parsing and division before flooring", async () => {
  assert.equal((await prepare(["-w29%"])).explicitWorkers, 28);
  // On 16 CPUs, Jest truncates 12.5% to 12% before multiplying, yielding one worker.
  const plan = await prepareJest("test", ["--maxWorkers=12.5%"], [], { ...roomy, cpus: 16 });
  assert.equal(plan.explicitWorkers, 1);
  assert.equal((await buildArgv(plan.args)).maxWorkers, "1");
  await assert.rejects(prepare(["--maxWorkers=12.5"]), /count or percentage/);
});

test("a second separator keeps worker-like paths literal", async () => {
  const plan = await prepare(["--", "--", "-w4", "--listTests"]);
  assert.equal(plan.explicitWorkers, undefined);
  assert.equal(plan.mode, "shared");
  assert.deepEqual((await buildArgv(plan.args))._, ["-w4", "--listTests"]);
});

test("rejects unknown options and keeps flag-like filter text", async () => {
  await assert.rejects(prepare(["--maxWorkersExtra"]), /Unrecognized/);
  const plan = await prepare(["--testNamePattern=-w3", "--maxWorkers=5"]);
  assert.equal((await buildArgv(plan.args)).testNamePattern, "-w3");
});

for (const flag of [
  "--listTests",
  "--showConfig",
  "--clearCache",
  "--watch",
  "--watchAll",
  "--collectTests",
]) {
  test(`${flag} bypasses admission even with a path`, async () => {
    assert.equal((await prepare(["--", flag, file])).mode, "utility");
  });
}

for (const flag of ["--runInBand", "-i"]) {
  test(`${flag} suppresses the package worker default`, async () => {
    const plan = await prepare([flag]);
    assert.equal(plan.mode, "exclusive");
    assert.equal((await buildArgv(plan.args)).maxWorkers, undefined);
  });
}

test("open-handle detection preserves patterns separated from project names by a limit", async () => {
  const plan = await prepare(["--detectOpenHandles", "--selectProjects", "ui", "-w1", "Button"]);
  const argv = await buildArgv(plan.args);
  assert.equal(argv.detectOpenHandles, true);
  assert.equal(argv.maxWorkers, "1");
  assert.deepEqual(argv._, ["Button"]);
});

test("exact files cap the pool and only one existing file bypasses it", async () => {
  const one = await prepare(["--", "--runTestsByPath", file, "-t", "signals"]);
  assert.equal(one.mode, "single");
  assert.equal((await buildArgv(one.args)).maxWorkers, "1");
  const many = await prepare(["--runTestsByPath", file, "test/app.e2e-spec.ts"]);
  assert.equal(many.fileCount, 2);
  assert.equal(many.mode, "shared");
  assert.equal((await buildArgv(many.args)).maxWorkers, "2");
  assert.equal((await prepare(["--runTestsByPath", "missing"])).mode, "shared");
});

// Use Jest normalization here because a positional pattern can clear onlyChanged.
test("changed selection takes precedence only when it remains enabled", async () => {
  // An invalid pattern leaves onlyChanged active even with a positional path.
  const changed = await prepare([
    "--onlyChanged",
    "--runTestsByPath",
    file,
    "--testPathPatterns=[",
  ]);
  assert.equal(changed.mode, "shared");
  assert.equal(changed.fileCount, undefined);
  const exact = await prepare(["--changedSince=HEAD", "--runTestsByPath", file]);
  assert.equal(exact.mode, "single");
  const many = await prepare([
    "--runTestsByPath",
    file,
    "test/app.e2e-spec.ts",
    "--findRelatedTests",
    "--testPathPatterns=never",
  ]);
  assert.equal(many.fileCount, 2);
  assert.equal((await buildArgv(many.args)).maxWorkers, "2");
});

// A bare path is a regular expression. Exercise real Jest discovery.
test("only a verified bare file bypasses the pool", async () => {
  assert.equal((await prepare([file])).mode, "single");
  assert.equal((await prepare(["src/modules"])).mode, "shared");
  assert.equal((await prepare(["-t", "signals"])).mode, "shared");
});

test("a Jest pattern longer than a filename keeps its selection", async () => {
  const pattern = `fixture-pid|${"x".repeat(256)}`;
  const plan = await prepare([pattern]);
  assert.equal(plan.mode, "shared");
  assert.deepEqual((await buildArgv(plan.args))._, [pattern]);
});

test("the launcher applies exactly one granted count at the parsed boundary", async () => {
  const status = await runQueuedJest("test", ["--selectProjects", "ui", "-w10", "Button"], [], {
    async runScheduled({ mode, command, args: buildArgs, env, explicitWorkers }) {
      assert.equal(mode, "shared");
      assert.equal(explicitWorkers, 10);
      const args = buildArgs({ workers: 4 });
      assert.equal(command, process.execPath);
      assert.equal(args[0], "--expose-gc");
      assert.match(args[1], /node_modules\/jest\/bin\/jest.js$/);
      assert.equal(env.NODE_ENV, "test");
      const argv = await buildArgv(args.slice(2));
      assert.equal(argv.maxWorkers, "4");
      assert.deepEqual(argv._, ["Button"]);
      return 3;
    },
  });
  assert.equal(status, 3);
});

for (const [kind, flags, ceiling, serial] of [
  ["test:lowmem", [], 4, false],
  ["test:full", [], Math.max(1, Math.floor(availableParallelism() / 2)), false],
  ["test:cov:full", [], 1, true],
  ["test", ["-i"], 1, true],
  ["test", ["--detectOpenHandles", "-w1"], 1, true],
  ["test:health-report:generate", [], undefined, false],
  ["test", ["--coverage"], undefined, false],
  ["test", ['--config={"detectOpenHandles":true}', "-w1"], 1, true],
  ["test", ['--config={"reporters":["summary"]}'], undefined, false],
  [
    "test",
    ["--config=" + JSON.stringify({ testResultsProcessor: import.meta.filename })],
    undefined,
    false,
  ],
  ["test", ["--outputFile=out.json"], undefined, false],
  ["test", ["--reporters=default"], undefined, false],
  ["test", ["-u"], undefined, false],
  ["test", ["--testResultsProcessor=" + import.meta.filename], undefined, false],
]) {
  test(`${kind} ${flags} keeps exclusive access and respects serial runs`, async () => {
    await runQueuedJest(kind, flags, [], {
      async runScheduled(request) {
        assert.equal(request.mode, "exclusive");
        assert.equal(request.explicitWorkers, undefined);
        assert.equal(
          request.automaticCeiling,
          ceiling ?? Math.max(1, Math.floor(availableParallelism() * 0.75)),
        );
        assert.equal(request.allowLowWorkers, true);
        assert.equal(request.onComplete, undefined);
        const argv = await buildArgv(request.args({ workers: 2 }).slice(2));
        assert.equal(argv.maxWorkers, serial ? (argv.runInBand ? undefined : "1") : "2");
      },
    });
  });
}

for (const kind of Object.keys(scripts)) {
  test(`package script ${kind} identifies its defaults separately`, async () => {
    assert.equal(packageJson.scripts[kind], "node scripts/test-queue.mjs " + kind);
    const plan = await prepare([], kind);
    assert.equal(plan.explicitWorkers, undefined);
    assert.equal(plan.mode, ["test", "test:affected"].includes(kind) ? "shared" : "exclusive");
  });
}
