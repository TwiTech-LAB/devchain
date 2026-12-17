import { callerOptions, scripts } from "./test-args.mjs";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATED_PATHS } from "../../../packages/shared/scripts/generate-mobile-rpc-contract.mjs";

const app = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(app, "../..");
const jestBin = resolve(root, "node_modules/jest/bin/jest.js");
const bootstrap = resolve(app, "src/common/app-root.bootstrap.integration.spec.ts");

// These imports make every service look related to whole-app tests, even
// providers that the shared helper replaces. Only prune them during discovery.
const wiring = ["src/app.module.ts", "src/common/test/app-bootstrap.helper.ts"]
  .map((file) => "^" + RegExp.escape(resolve(app, file)) + "$")
  .join("|");
const shared = new Set(["storage", "git", "remotes", "file-sync", "core"]);
const moduleName = (path) => /^apps\/local-app\/src\/modules\/([^/]+)\//.exec(path)?.[1];
const spec = /(?:\.spec\.tsx?|\.e2e-spec\.ts|\.test\.js)$/;

export function changedFiles(cwd = root) {
  // With rename detection off, the old path triggers the deletion fallback.
  // Porcelain v1 -z prints a two-character status, a space and the raw path.
  return execFileSync(
    "git",
    ["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"],
    { cwd, encoding: "utf8", maxBuffer: 8 << 20 },
  )
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
}

function repoPath(test) {
  return relative(root, test).split(sep).join("/");
}

const localPrefixes = [
  "apps/local-app/",
  "scripts/",
  "packages/shared/",
  "packages/proxmox-client/",
  "patches/",
];
const rootConfig = /^((package|turbo|tsconfig[^/]*)\.json|pnpm-(lock|workspace)\.yaml)$/;

function localInputs(files) {
  const inputs = new Set();
  for (const file of files) {
    // The Local App consumes the generated contract. Only use this mapping
    // when the updated output is part of the change as well.
    if (
      file.startsWith("packages/shared/src/mobile-rpc-contract/") &&
      files.includes(GENERATED_PATHS.local)
    )
      continue;
    if (file.startsWith("apps/notifications-service/src/modules/transform/")) {
      inputs.add(
        "apps/local-app/src/modules/cloud/services/event-mapper.notification-link.spec.ts",
      );
    } else if (rootConfig.test(file) || localPrefixes.some((prefix) => file.startsWith(prefix))) {
      if (!file.endsWith(".md") || file.startsWith("apps/local-app/templates")) inputs.add(file);
    }
  }
  return [...inputs];
}

// Check each input before combining Jest results. A changed spec can mask
// an invisible dependency such as a migration or a helper outside src.
function indexed(file) {
  if (file.startsWith("scripts/")) {
    return file.endsWith(".js") && !/^scripts\/lib\/(git-|exclusive-run|test-capacity)/.test(file);
  }
  if (!file.startsWith("apps/local-app/")) return false;
  const path = file.slice("apps/local-app/".length);
  return (
    /^src\/(modules|common|ui)\/.+\.tsx?$/.test(path) ||
    /^test\/(helpers\/.+\.spec\.ts|[^/]+\.e2e-spec\.ts)$/.test(path)
  );
}

function listTests(defaults, paths, narrow) {
  const output = execFileSync(
    process.execPath,
    [
      jestBin,
      "--runInBand",
      ...defaults,
      "--listTests",
      "--json",
      ...(narrow ? ["--modulePathIgnorePatterns=" + wiring] : []),
      "--findRelatedTests",
      "--",
      ...paths.map((file) => resolve(root, file)),
    ],
    {
      cwd: app,
      env: { ...process.env, NODE_ENV: "test" },
      encoding: "utf8",
      maxBuffer: 8 << 20,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(output);
}

export function selectTests(files, defaults) {
  const list = (files, narrow) => listTests(defaults, files, narrow);
  const paths = localInputs(files);
  if (!paths.length) return { reason: "no Local App changes, no tests run" };
  const full = (reason) => ({ args: [], reason: "full suite: " + reason });
  for (const file of paths) {
    if (!indexed(file)) return full("Jest cannot trace " + JSON.stringify(file));
    if (!existsSync(resolve(root, file))) return full("deleted or renamed " + JSON.stringify(file));
  }

  const sources = paths.filter((file) => !spec.test(file));
  const ordinary = list(paths, false);
  if (!ordinary.length && !sources.length)
    return { reason: "no changed default suites, no tests run" };
  if (!ordinary.length) return full("no related tests");
  const broad = { args: ["--runTestsByPath", ...ordinary], reason: "ordinary Jest selection" };
  if (!sources.length) return broad;
  // A changed spec may be the only test of a new source file. Confirm that
  // relationship separately before treating it as coverage for the source.
  if (ordinary.every((test) => paths.includes(repoPath(test))) && !list(sources, false).length) {
    return full("no related tests for the source changes");
  }
  const modules = new Set(sources.map(moduleName));
  if (
    [...modules].some((name) => !name || shared.has(name)) ||
    sources.some((file) => file.endsWith(".module.ts"))
  )
    return broad;

  // Ask about production files alone. An unrelated edited spec or the
  // bootstrap check must not turn an empty result into a narrowed run.
  const related = list(sources, true);
  if (!related.length) return broad;
  const selected = new Set(related);
  selected.add(bootstrap);
  for (const test of ordinary) {
    const file = repoPath(test);
    const owner = moduleName(file);
    if (!owner || modules.has(owner) || paths.includes(file)) selected.add(test);
  }
  const deferred = ordinary.filter((test) => !selected.has(test)).length;
  return {
    args: ["--runTestsByPath", ...selected],
    reason: selected.size + " selected, " + deferred + " deferred to full suite",
  };
}

export async function runAffected(raw, run, getFiles = changedFiles) {
  const { options: extra } = callerOptions(raw);
  // A path or name filter must never silently turn a full fallback into a subset.
  if (extra.some((arg) => !/^(--listTests|--json)$/.test(arg))) {
    throw new Error("test:affected accepts --listTests, --json and --maxWorkers=<n> only");
  }
  let selection;
  try {
    selection = selectTests(getFiles(), scripts.test.defaults);
  } catch (error) {
    selection = { args: [], reason: "full suite: discovery failed (" + error.name + ")" };
  }
  process.stderr.write("Affected tests: " + selection.reason + "\n");
  if (!selection.args) {
    if (extra.includes("--listTests") && extra.includes("--json")) console.log("[]");
    return 0;
  }
  return run("test:affected", raw, selection.args);
}
