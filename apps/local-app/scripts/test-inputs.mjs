import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

// Different agents and the two pnpm entry points can launch the same Jest command.
// Keep other environment differences, including unknown test switches, in the digest.
const transport = new Set([
  "_",
  "SHLVL",
  "INVOCATION_ID",
  "TMUX_PANE",
  "CODEX_THREAD_ID",
  "DEVCHAIN_QUEUE_DIR",
  "DEVCHAIN_AGENT_ID",
  "DEVCHAIN_SESSION_ID",
  "DEVCHAIN_TMUX_SESSION_NAME",
  "npm_lifecycle_event",
  "npm_lifecycle_script",
]);

export function testInputs(env, args, lockRoot, root = repo) {
  try {
    const cwd = realpathSync(root);
    const git = (...argv) =>
      execFileSync("git", argv, {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 8 << 20,
        timeout: 5000,
      });
    if (git("rev-parse", "--show-toplevel").toString().trimEnd() !== cwd) return null;
    const hash = createHash("sha256");
    const add = (value) => hash.update(JSON.stringify(value)).update("\0");
    add([cwd, process.cwd(), process.execPath, process.version, args]);
    for (const key of Object.keys(env).sort()) {
      if (!transport.has(key)) add([key, env[key]]);
    }
    hash.update(git("rev-parse", "HEAD"));
    hash.update(git("ls-files", "-z", "--stage"));
    // Install and dotenv files can change outside Git. Only observe their metadata.
    for (const name of [
      ".env",
      ".env.local",
      "apps/local-app/.env",
      "apps/local-app/.env.local",
      "node_modules/.modules.yaml",
      "node_modules/.pnpm/lock.yaml",
    ]) {
      const stat = lstatSync(join(cwd, name), { bigint: true, throwIfNoEntry: false });
      add([name, String(stat?.ctimeNs)]);
    }
    const paths = git("ls-files", "-z", "--cached", "--others", "--exclude-standard");
    const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(paths)
      .split("\0");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (const name of names) {
      if (!name) continue;
      const file = join(cwd, name);
      if (
        dirname(file) === lockRoot &&
        /^(full-tests\.sqlite(-journal)?|jest-[a-f0-9]{64}\.log)$/.test(basename(file))
      )
        continue;
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) {
        add([name, "deleted"]);
        continue;
      }
      if (!stat.isFile()) return null;
      // Include ctime so an edit followed by a revert also invalidates a run.
      add([name, String(stat.ctimeNs), String(stat.size)]);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        let length;
        while ((length = readSync(fd, buffer))) hash.update(buffer.subarray(0, length));
      } finally {
        closeSync(fd);
      }
    }
    return hash.digest("hex");
  } catch {
    // Unknown inputs only disable sharing. Never print filenames or environment values.
    return null;
  }
}
