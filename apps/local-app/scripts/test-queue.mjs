import { scripts, callerOptions } from "./test-args.mjs";
import { testInputs } from "./test-inputs.mjs";
import { buildArgv } from "jest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScheduled, runCommand } from "../../../scripts/lib/exclusive-run.js";
import { memorySlots } from "../../../scripts/lib/test-capacity.js";

const JEST_BIN = fileURLToPath(new URL("../../../node_modules/jest/bin/jest.js", import.meta.url));
// The hoisted jest-config can be a different major from the one used by Jest.
const jestRequire = createRequire(import.meta.resolve("jest"));
const coreRequire = createRequire(jestRequire.resolve("@jest/core"));
const {
  constants,
  normalize,
  readConfigs,
  readInitialOptions,
  isJSONString,
  replaceRootDirInPath,
} = coreRequire("jest-config");
const utilities = ["listTests", "collectTests", "showConfig", "clearCache", "watch", "watchAll"];

function workerCount(value, cpus) {
  const n = Number.parseInt(value, 10);
  // Match Jest's floating-point order, including rounding just below an integer.
  return Math.max(1, value.endsWith("%") && n <= 100 ? Math.floor((n / 100) * cpus) : n);
}

function selectedFiles(config, argv, args) {
  const paths = config.nonFlagArgs;
  if (!paths.length || config.onlyChanged) return;
  if (config.runTestsByPath && paths.length > 1) return paths;
  if (!config.runTestsByPath && (config.findRelatedTests || argv.testPathPatterns)) return;
  if (paths.length !== 1) return;
  try {
    if (!statSync(paths[0], { throwIfNoEntry: false })?.isFile()) return;
    if (config.runTestsByPath) return paths;
    if (config.outputFile || argv.listTests !== undefined || argv.json === false || argv.debug)
      return;
    // A bare filename is a pattern and can also match suites in other directories.
    const result = execFileSync(
      process.execPath,
      [JEST_BIN, "--listTests", ...(argv.json ? [] : ["--json"]), ...args],
      {
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, NODE_ENV: "test" },
      },
    );
    const files = JSON.parse(result);
    if (files.length === 1 && files[0] === resolve(paths[0])) return files;
  } catch {
    // Let the real invocation report errors under normal admission.
  }
}

// A worker flag can end a variadic option. With several such boundaries, group
// the patterns at the first one so the remaining worker flag protects them all.
// Jest determines which trailing tokens are patterns, including after -t values.
async function groupPatterns(options, boundaries) {
  const starts = new Set(boundaries.map(({ index }) => index));
  const start = boundaries[0].index;
  const last = boundaries.at(-1).index;
  const patterns = [];
  const flags = [];
  let i = start;
  while (i <= last) {
    const begin = i++;
    while (i < options.length && !options[i].startsWith("-") && !starts.has(i)) i++;
    const group = options.slice(begin, i);
    if (starts.has(begin)) {
      patterns.push(...group);
    } else {
      const parsed = await buildArgv([...patterns, ...group]);
      const split = group.length - (parsed._.length - patterns.length);
      flags.push(...group.slice(0, split));
      patterns.push(...group.slice(split));
    }
  }
  options.splice(start, i - start, ...patterns, ...flags);
}

// A config factory can return different settings on each call. Give Jest the
// same private snapshot for normalization, optional discovery and execution.
async function snapshotFile({ config, configPath }, resources, rootDir, projectIndex = 0) {
  const snapshot = JSON.parse(JSON.stringify(config));
  if (!isDeepStrictEqual(config, snapshot)) {
    throw new Error("Cannot safely reuse a non-JSON Jest configuration");
  }
  // Jest keys --onlyFailures by project ID. Derive it from the original path
  // before the per-run snapshot changes that path, without reloading the factory.
  if (!snapshot.id) {
    const { options } = await normalize(
      { rootDir: rootDir ?? snapshot.rootDir },
      { _: [] },
      configPath,
      projectIndex,
    );
    snapshot.id = options.id;
  }
  // Jest roots inline projects at their parent config's directory.
  for (const project of snapshot.projects ?? []) {
    if (typeof project === "object") {
      project.rootDir = replaceRootDirInPath(dirname(configPath), project.rootDir || "<rootDir>");
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "jest-queue-"));
  resources.defer(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "jest.config.json");
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  return file;
}

async function snapshotProjects(projects, resources, rootDir, keepStatic = false) {
  const seen = new Set();
  const skipMultipleConfigError = projects[0] === process.cwd();
  let ignored = 0;
  for (const [index, project] of projects.entries()) {
    if (typeof project !== "string") continue;
    // Jest ignores non-config files included by a project glob.
    if (
      statSync(project, { throwIfNoEntry: false })?.isFile() &&
      !constants.JEST_CONFIG_EXT_ORDER.some((ext) => project.endsWith(ext))
    ) {
      ignored++;
      continue;
    }
    const initial = await readInitialOptions(undefined, {
      packageRootOrConfig: project,
      skipMultipleConfigError,
    });
    if (keepStatic && initial.configPath.endsWith(".json")) continue;
    // Distinct temporary files must not conceal a duplicate project from Jest.
    if (seen.has(initial.configPath))
      throw new Error("Two projects resolved to the same config path");
    seen.add(initial.configPath);
    projects[index] = await snapshotFile(initial, resources, rootDir, index - ignored);
  }
  return seen.size > 0;
}

async function snapshotProjectArgs({ projects, rootDir }, args, resources) {
  const original = [...projects];
  await snapshotProjects(projects, resources, rootDir);
  let index = 0;
  let reading = false;
  for (let i = 0; i < args.length && index < projects.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--projects") {
      reading = true;
      continue;
    }
    if (arg.startsWith("-")) reading = arg.startsWith("--projects=");
    if (!reading) continue;
    const prefix = arg.startsWith("--projects=") ? "--projects=" : "";
    if (arg !== prefix + original[index])
      throw new Error("Cannot safely identify Jest project paths");
    args[i] = prefix + projects[index++];
  }
  if (index !== projects.length) throw new Error("Cannot safely identify Jest project paths");
}

async function snapshotConfig(argv, args, resources, workerIndex) {
  if (isJSONString(argv.config)) return;
  const projects = argv.projects ?? [];
  // Jest uses --config for a single project, but takes global settings
  // from the first project when several are passed on the command line.
  if (projects.length > 1 || (projects.length && !argv.config)) {
    return snapshotProjectArgs(argv, args, resources);
  }
  if (projects.length && projects[0] !== process.cwd()) {
    await snapshotProjectArgs(argv, args, resources);
  }
  const initial = await readInitialOptions(argv.config);
  const implicitJson = !argv.config && initial.configPath.endsWith(".json");
  let changed = false;
  if (!projects.length && initial.config.projects?.some((project) => typeof project === "string")) {
    // Let Jest expand <rootDir> and project globs before replacing any child.
    const { options } = await normalize(
      { rootDir: initial.config.rootDir, projects: initial.config.projects },
      { _: [], rootDir: argv.rootDir },
      initial.configPath,
    );
    if (options.projects.length !== 1 || options.projects[0] !== process.cwd()) {
      changed = await snapshotProjects(options.projects, resources, argv.rootDir, implicitJson);
      initial.config = { ...initial.config, projects: options.projects };
    }
  }
  if (implicitJson && !changed) return;
  const file = await snapshotFile(initial, resources, argv.rootDir);
  if (argv.config) {
    const index = args.findIndex((arg) => /^(--config|-c)(=|$)/.test(arg));
    if (index < 0) throw new Error("Unsupported --config spelling");
    if (args[index].includes("=")) args[index] = "--config=" + file;
    else args[index + 1] = file;
  } else {
    args.splice(workerIndex + (argv.runInBand ? 0 : 1), 0, "--config=" + file);
  }
  argv.config = argv.c = file;
}

export async function prepareJest(
  kind,
  raw,
  selection = [],
  { cpus = availableParallelism(), freeBytes = freemem() } = {},
) {
  const { defaults, workers = "75%", shared } = scripts[kind];
  const { options, normalized, limits } = callerOptions(raw);
  const original = [...defaults, ...normalized, ...selection];
  const { maxWorkers, w, ...argv } = await buildArgv(original);
  const values = [maxWorkers].flat().filter((value) => value !== undefined);
  if (
    !isDeepStrictEqual(
      values,
      limits.map((limit) => limit.value),
    )
  )
    throw new Error("Unsupported --maxWorkers spelling");
  const explicit = values.at(-1);
  const explicitWorkers = explicit && workerCount(explicit, cpus);
  const boundaries = limits.filter(
    ({ index }) => options[index] && !options[index].startsWith("-"),
  );
  if (boundaries.length > 1) await groupPatterns(options, boundaries);
  const args = [...defaults, ...options, ...selection];
  const workerIndex = boundaries.length ? defaults.length + boundaries[0].index : 0;
  using resources = new DisposableStack();
  // Open-handle detection serializes test bodies but leaves indexing parallel.
  if (!argv.runInBand) args.splice(workerIndex, 0, "--maxWorkers=1");
  await snapshotConfig(argv, args, resources, workerIndex);
  const parsed = await buildArgv(args);
  const { maxWorkers: bound, w: alias, ...effective } = parsed;
  if ((!argv.runInBand && bound !== "1") || !isDeepStrictEqual(effective, argv))
    throw new Error("Cannot apply --maxWorkers without changing the Jest selection");

  const { globalConfig: config } = await readConfigs(
    parsed,
    argv.projects?.length ? argv.projects : [process.cwd()],
  );
  const utility = utilities.some((flag) => config[flag] ?? argv[flag]);
  const serial = config.runInBand || config.detectOpenHandles;
  const exclusive =
    !shared ||
    config.collectCoverage ||
    config.outputFile ||
    config.reporters?.length ||
    config.testResultsProcessor ||
    config.updateSnapshot === "all" ||
    serial;
  const defaultCeiling = serial ? 1 : workerCount(workers, cpus);
  const paths = utility && !config.runTestsByPath ? undefined : selectedFiles(config, argv, args);
  const fileCount = paths?.length;
  let mode = "shared";
  if (utility) mode = "utility";
  else if (exclusive) mode = "exclusive";
  else if (fileCount === 1) mode = "single";

  let notice;
  if (!serial) {
    const requested = explicitWorkers ?? defaultCeiling;
    const memory = (explicit ?? workers).endsWith("%")
      ? Math.max(1, memorySlots(freeBytes))
      : Infinity;
    const count = Math.min(requested, cpus, memory, fileCount ?? Infinity);
    if (count < requested && count !== fileCount) {
      const gib = freeBytes / 1024 ** 3;
      const reason = count === cpus ? cpus + " CPUs" : gib.toFixed(1) + " GB available";
      notice = "Jest workers: " + count + " (" + reason + ")";
    }
    args[workerIndex] = "--maxWorkers=" + count;
  }
  const cleanup = resources.move();
  return {
    [Symbol.dispose]: () => cleanup.dispose(),
    kind,
    defaults,
    defaultWorkers: workers,
    defaultCeiling,
    options,
    selection,
    explicitWorkers,
    fileCount,
    paths,
    mode,
    serial,
    args,
    notice,
    workerIndex: serial ? undefined : workerIndex,
  };
}

export async function runQueuedJest(
  kind,
  raw,
  selection = [],
  runners = { runScheduled, runCommand },
) {
  using plan = await prepareJest(kind, raw, selection);
  const launch = {
    command: process.execPath,
    env: { ...process.env, NODE_ENV: "test" },
  };
  const prefix = ["--expose-gc", JEST_BIN];
  if (plan.mode === "single" || plan.mode === "utility") {
    if (plan.notice) process.stderr.write(plan.notice + "\n");
    return await runners.runCommand({ ...launch, args: [...prefix, ...plan.args] });
  }

  const allowLowWorkers =
    plan.explicitWorkers === undefined ||
    plan.serial ||
    scripts[kind].allowLowWorkers ||
    plan.fileCount === 1 ||
    process.env.DEVCHAIN_ALLOW_LOW_WORKERS === "1";
  // pnpm changes cwd to the package before the wrapper sees a relative override.
  const root = process.env.DEVCHAIN_QUEUE_DIR;
  // Only the two unfiltered default suites can share. A full fallback from
  // test:affected has an empty selection and the same defaults as test.
  const share =
    plan.mode === "shared" &&
    !plan.options.length &&
    !selection.length &&
    plan.explicitWorkers === undefined &&
    !plan.args.some((arg) => arg.startsWith("--config="));
  return await runners.runScheduled({
    ...launch,
    fingerprint: share
      ? (locks) => testInputs(launch.env, [...prefix, ...plan.defaults], locks)
      : undefined,
    lockRoot: root && resolve(process.env.INIT_CWD || process.cwd(), root),
    mode: plan.mode,
    fileCount: plan.fileCount,
    automaticCeiling: plan.defaultCeiling,
    explicitWorkers: plan.serial ? undefined : plan.explicitWorkers,
    allowLowWorkers,
    ci: Boolean(process.env.CI && process.env.CI !== "false"),
    args({ workers }) {
      const args = [...plan.args];
      if (!plan.serial) args[plan.workerIndex] = "--maxWorkers=" + workers;
      return [...prefix, ...args];
    },
    onRefused({ automaticWorkers }) {
      // Filters and discovered paths may contain secrets. Describe the edit in place.
      const retry =
        kind === "test:affected"
          ? `Retry pnpm --filter local-app test:affected${plan.options.includes("--json") ? " --json" : ""}.`
          : `Retry pnpm --filter local-app ${kind} with the same paths and filters. Remove all worker flags (--maxWorkers, --max-workers, -w) and their values.`;
      process.stderr.write(
        `No tests ran. Requested ${plan.explicitWorkers} worker${plan.explicitWorkers === 1 ? "" : "s"}. Automatic allocation would use ${automaticWorkers}. ${retry}\n`,
      );
    },
    onComplete: !allowLowWorkers
      ? ({ workers, automaticWorkers }) => {
          process.stderr.write(
            `Tip — Jest used ${workers} worker${workers === 1 ? "" : "s"}. Omit worker flags for automatic allocation (${automaticWorkers} for this run).\n`,
          );
        }
      : undefined,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.env.NODE_ENV = "test";
    const [kind, ...raw] = process.argv.slice(2);
    if (!Object.hasOwn(scripts, kind)) throw new Error("Expected a Local App test script name");
    if (kind === "test:affected") {
      const { runAffected } = await import("./test-affected.mjs");
      process.exitCode = await runAffected(raw, runQueuedJest);
    } else {
      process.exitCode = await runQueuedJest(kind, raw);
    }
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
