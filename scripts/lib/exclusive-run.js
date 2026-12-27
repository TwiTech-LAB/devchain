const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { homedir, constants } = require("node:os");
const { delimiter, join, resolve } = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const {
  openTestLog,
  reportTestLog,
  reportJoin,
} = require("./exclusive-run-log");

const QUEUE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// systemd-run execs the command in place: pid, process group, stdio and exit
// code stay the same. systemd 258 and later expand $VAR in the arguments
// unless told not to.
const SCOPE_ARGS = [
  "--user",
  "--scope",
  "--quiet",
  "--collect",
  "--expand-environment=no",
  "--",
];
let scopeAvailable;

function isPid(value) {
  return Number.isInteger(value) && value > 0;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function readOwner(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function isStale(owner) {
  // Only a gated launcher guarantees that an unpublished child cannot run.
  return (
    owner &&
    isPid(owner.pid) &&
    !isAlive(owner.pid) &&
    ((owner.gated === true && owner.pgid === null) ||
      (isPid(owner.pgid) && !isAlive(-owner.pgid)))
  );
}

function removeReclaim(dir, file) {
  fs.rmSync(file, { force: true });
  try {
    fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function reclaim(dir, previousOwner) {
  const guard = `${dir}.reclaim`;
  const token = randomBytes(16).toString("hex");
  const guardFile = join(guard, `owner-${token}.json`);
  try {
    fs.mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    try {
      const files = fs.readdirSync(guard);
      if (files.length === 1 && /^owner-[a-f0-9]+\.json$/.test(files[0])) {
        const file = join(guard, files[0]);
        const owner = readOwner(file);
        if (
          owner &&
          isPid(owner.pid) &&
          Date.now() - Date.parse(owner.startedAt) > 60000 &&
          !isAlive(owner.pid)
        ) {
          // Token-specific unlink + nonrecursive rmdir cannot erase a new guard's owner.
          removeReclaim(guard, file);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return false;
  }

  try {
    const identity = fs.statSync(guard);
    fs.writeFileSync(
      guardFile,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      { flag: "wx", mode: 0o600 },
    );
    const current = fs.statSync(guard);
    if (identity.ino !== current.ino || identity.dev !== current.dev)
      return false;
    const owner = readOwner(join(dir, "owner.json"));
    if (owner && owner.token === previousOwner.token && isStale(owner)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    removeReclaim(guard, guardFile);
  }
}

function signalState() {
  const state = { signal: null, target: null, wake: null };
  const handlers = SIGNALS.map((signal) => {
    const handler = () => {
      state.signal = state.signal || signal;
      if (state.target) {
        try {
          process.kill(state.target, signal);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      if (state.wake) state.wake();
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  state.dispose = () =>
    handlers.forEach(([signal, handler]) =>
      process.removeListener(signal, handler),
    );
  return state;
}

function pause(ms, state) {
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      state.wake = null;
      done();
    };
    const timer = setTimeout(finish, ms);
    state.wake = finish;
  });
}

function signalCode(signal) {
  return 128 + constants.signals[signal];
}

function formatWait(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// Keep the wait summary in the log tail, after the command and any worker tip.
function reportWait(name, waited) {
  if (waited === null) return;
  process.stderr.write(
    `Queue "${name}" waited ${formatWait(waited)} before this run.\n`,
  );
}

function findExecutable(command, env) {
  const candidates = command.includes("/")
    ? [resolve(command)]
    : (env.PATH || "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, command));
  return candidates.find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

// In a user scope of its own, a command that systemd-oomd kills does not take
// the caller's scope down with it, e.g. an agent's tmux pane.
function scopedSpawnArgs(command, args, env) {
  if (process.platform !== "linux") return [command, args];
  const executable = findExecutable(command, env);
  // An unknown command spawns directly, so its start error still names it.
  if (!executable) return [command, args];
  scopeAvailable ??=
    spawnSync("systemd-run", [...SCOPE_ARGS, "true"], {
      env,
      stdio: "ignore",
      timeout: 5000,
    }).status === 0;
  return scopeAvailable
    ? ["systemd-run", [...SCOPE_ARGS, executable, ...args]]
    : [command, args];
}

async function spawnAndForward(
  { command, args, env, pollMs, name, gated, inherited, log },
  state,
  onSpawn,
) {
  if (state.signal) return signalCode(state.signal);
  const [file, argv] = scopedSpawnArgs(command, args, env);
  const child = gated
    ? spawn(
        process.execPath,
        [require.resolve("./exclusive-run-gate"), command, file, ...argv],
        {
          env,
          stdio: [
            "inherit",
            log ? "pipe" : "inherit",
            log ? "pipe" : "inherit",
            "pipe",
          ],
          detached: true,
        },
      )
    : spawn(file, argv, { env, stdio: "inherit", detached: !inherited });
  // An inherited command stays in its parent's already reserved group.
  const pgid = !inherited && child.pid;
  state.target = pgid ? -pgid : child.pid;
  log?.capture(child);
  const gate = child.stdio[3];
  // Cancellation can close the reader while permission is in flight.
  gate?.on("error", () => gate.destroy());
  const result = new Promise((done) => {
    child.once("error", (error) => {
      process.stderr.write(
        `${name ? `Queue "${name}"` : "Command"} cannot start "${command}": ${error.message}\n`,
      );
      done(1);
    });
    // The last output can arrive after exit. Drain it before publishing a result.
    child.once(log ? "close" : "exit", (code, signal) => {
      if (inherited) state.target = null;
      done(signal ? signalCode(signal) : code);
    });
  });
  let publishError;
  try {
    if (pgid && onSpawn) onSpawn(pgid);
    if (gate) {
      // Service signals queued during synchronous admission and publication.
      await nextTurn();
      if (state.signal || !pgid) gate.destroy();
      else gate.end(Buffer.from([1]));
    }
  } catch (error) {
    publishError = error;
    if (gate) gate.destroy();
    else process.kill(-pgid, "SIGTERM");
  }
  const code = await result;
  // The launcher may exit before its descendants; group liveness owns the lock.
  while (pgid && isAlive(-pgid)) await pause(pollMs, state);
  state.target = null;
  if (publishError) throw publishError;
  return state.signal ? signalCode(state.signal) : code;
}

async function runCommand({
  command,
  args = [],
  env = process.env,
  pollMs = 2000,
  inherited = false,
}) {
  const state = signalState();
  try {
    return await spawnAndForward(
      { command, args, env, pollMs, inherited },
      state,
    );
  } finally {
    state.dispose();
  }
}

function queueRoot(lockRoot, env) {
  return resolve(
    lockRoot || env.DEVCHAIN_QUEUE_DIR || join(homedir(), ".devchain", "locks"),
  );
}

function rejectNested() {
  process.stderr.write(
    "Cannot start a nested full-tests run that would wait for its shared parent.\n",
  );
  return 1;
}

async function runScheduled(options) {
  const state = signalState();
  try {
    return await schedule(options, state);
  } finally {
    state.dispose();
  }
}

async function schedule(
  {
    command,
    args = [],
    env = process.env,
    lockRoot,
    pollMs = 2000,
    onRefused,
    onComplete,
    fingerprint,
    parentToken = env.DEVCHAIN_TEST_QUEUE_TOKEN,
    ...request
  },
  state,
  publish,
) {
  if (!Number.isFinite(pollMs) || pollMs <= 0)
    throw new Error("Queue pollMs must be positive.");
  const { openTestCapacity, createOwner } = require("./test-capacity");
  const root = queueRoot(lockRoot, env);
  const owner = createOwner();
  const shareKey =
    !parentToken && request.mode === "shared" && fingerprint?.(root);
  const inputsMatch = () => fingerprint(root) === shareKey;
  const queue = openTestCapacity(root);
  let waitStart;
  let lastNotice;
  let completed;
  let log;
  try {
    while (!state.signal) {
      const decision = queue.admit({
        ...request,
        owner,
        parentToken,
        shareKey,
      });
      if (decision.status === "nested") return rejectNested();
      if (decision.status === "lost") {
        process.stderr.write(
          'Queue "full-tests" lost the shared run. Run the tests again.\n',
        );
        return 2;
      }
      if (decision.status === "finished") {
        const code =
          decision.code === 0 && !inputsMatch()
            ? changedInputs()
            : decision.code;
        if (decision.code === 2) {
          process.stderr.write(
            'Queue "full-tests" could not verify the shared result. Run the tests again.\n',
          );
        }
        reportTestLog(root, decision.leader, code);
        return code;
      }
      if (decision.status === "refused") {
        onRefused?.(decision);
        return 2;
      }
      if (decision.status === "wait" || decision.status === "joined") {
        const now = Date.now();
        if (decision.status === "wait") waitStart ??= now;
        if (
          lastNotice?.status !== decision.status ||
          now - lastNotice.at >= 60000
        ) {
          if (decision.status === "joined") {
            reportJoin(root, decision.leader, lastNotice?.status === "joined");
          } else {
            process.stderr.write('Queue "full-tests" waiting for capacity.\n');
          }
          lastNotice = { status: decision.status, at: now };
        }
        await pause(pollMs, state);
        continue;
      }

      const waited = waitStart === undefined ? null : Date.now() - waitStart;
      if (decision.runId) {
        if (waited !== null && !inputsMatch()) return changedInputs();
        log = openTestLog(root, decision.runId, queue);
      }
      const code = await spawnAndForward(
        {
          name: "full-tests",
          log,
          command,
          args: typeof args === "function" ? args(decision) : args,
          env: {
            ...env,
            DEVCHAIN_QUEUE_DIR: root,
            DEVCHAIN_TEST_QUEUE_TOKEN: decision.token ?? parentToken,
          },
          pollMs,
          gated: !decision.inherited,
          inherited: decision.inherited,
        },
        state,
        (pgid) => {
          if (!queue.publishGroup(owner, pgid))
            throw new Error("Lost full-tests reservation before launch.");
          publish?.(pgid);
        },
      );
      completed =
        decision.runId && code === 0 && !inputsMatch() ? changedInputs() : code;
      if (decision.runId) reportTestLog(root, decision.runId, completed);
      onComplete?.(decision, completed);
      reportWait("full-tests", waited);
      return completed;
    }
    return signalCode(state.signal);
  } finally {
    try {
      queue.release(owner, completed);
    } finally {
      queue.close();
      log?.close();
    }
  }
}

function changedInputs() {
  process.stderr.write(
    'Queue "full-tests" inputs changed. Run the tests again.\n',
  );
  return 2;
}

function delegatesAdmission(command, [filter, project, script]) {
  if (
    command !== "pnpm" ||
    filter !== "--filter" ||
    project !== "local-app" ||
    !["test", "test:affected"].includes(script)
  )
    return false;
  const manifest = readOwner(
    join(process.cwd(), "apps/local-app/package.json"),
  );
  return (
    manifest?.name === project &&
    manifest.scripts?.[script] === `node scripts/test-queue.mjs ${script}`
  );
}

async function runQueue(options) {
  if (options.name !== "full-tests") return runExclusive(options);
  const { command, args = [], env = process.env } = options;
  const root = queueRoot(options.lockRoot, env);
  const token = env.DEVCHAIN_TEST_QUEUE_TOKEN;
  let parent;
  if (token) {
    const queue = require("./test-capacity").openTestCapacity(root);
    try {
      parent = queue.parentMode(token);
    } finally {
      queue.close();
    }
  }
  if (parent === "exclusive" || delegatesAdmission(command, args)) {
    return runCommand({
      ...options,
      env: { ...env, DEVCHAIN_QUEUE_DIR: root },
      inherited: parent === "exclusive",
    });
  }
  if (parent === "shared") return rejectNested();
  // Older wrappers may acquire the directory themselves. Always take it
  // before requesting capacity so that they can reuse our directory token.
  return runExclusive({ ...options, scheduled: true });
}

async function runExclusive({
  name,
  command,
  args = [],
  env = process.env,
  lockRoot,
  pollMs = 2000,
  scheduled = false,
}) {
  if (!QUEUE_NAME.test(name))
    throw new Error(`Queue name must match ${QUEUE_NAME.source}.`);
  if (!Number.isFinite(pollMs) || pollMs <= 0)
    throw new Error("Queue pollMs must be positive.");
  const root = queueRoot(lockRoot, env);
  const dir = join(root, name);
  const file = join(dir, "owner.json");
  const markers = (env.DEVCHAIN_QUEUE_HELD || "").split(",").filter(Boolean);
  const inherited = markers.some((entry) => entry.startsWith(`${name}@`))
    ? readOwner(file)
    : null;
  if (
    inherited &&
    markers.includes(`${name}@${inherited.token}`) &&
    isPid(inherited.pid) &&
    isAlive(inherited.pid)
  ) {
    if (scheduled)
      return runScheduled({
        mode: "exclusive",
        command,
        args,
        env,
        lockRoot: root,
        pollMs,
      });
    return runCommand({ command, args, env, pollMs });
  }

  const state = signalState();
  const owner = {
    pid: process.pid,
    pgid: null,
    token: randomBytes(16).toString("hex"),
    name,
    gated: scheduled || undefined,
    command: scheduled
      ? name
      : [command, ...args]
          .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
          .join(" "),
    cwd: scheduled ? undefined : process.cwd(),
    startedAt: null,
  };
  let acquired = false;
  let waitStart = null;
  let lastNotice = null;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    while (!state.signal) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
        acquired = true;
        owner.startedAt = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(owner), { mode: 0o600 });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const holder = readOwner(file);
      if (isStale(holder) && reclaim(dir, holder)) continue;
      const now = Date.now();
      waitStart ??= now;
      if (lastNotice === null || now - lastNotice >= 60000) {
        const waited =
          now > waitStart ? ` Waited ${formatWait(now - waitStart)}.` : "";
        const description = scheduled
          ? name
          : (holder?.command ?? "unknown command");
        process.stderr.write(
          `Queue "${name}" waiting for pid ${holder?.pid ?? "unknown"}: ${description} (started ${holder?.startedAt ?? "unknown"}).${waited}\n`,
        );
        lastNotice = now;
      }
      await pause(pollMs, state);
    }
    if (state.signal) return signalCode(state.signal);
    const waited = waitStart === null ? null : Date.now() - waitStart;
    const childEnv = {
      ...env,
      DEVCHAIN_QUEUE_DIR: root,
      DEVCHAIN_QUEUE_HELD: [
        ...markers.filter((entry) => !entry.startsWith(`${name}@`)),
        `${name}@${owner.token}`,
      ].join(","),
    };
    const publish = (pgid) => {
      owner.pgid = pgid;
      const tempFile = join(dir, `owner-${owner.token}.tmp`);
      fs.writeFileSync(tempFile, JSON.stringify(owner), { mode: 0o600 });
      fs.renameSync(tempFile, file);
    };
    const launch = { command, args, env: childEnv, pollMs };
    const code = scheduled
      ? await schedule(
          { ...launch, mode: "exclusive", directoryWaited: waited !== null },
          state,
          publish,
        )
      : await spawnAndForward({ ...launch, name }, state, publish);
    reportWait(name, waited);
    return code;
  } finally {
    if (acquired) {
      const current = readOwner(file);
      if (!current || current.token === owner.token)
        fs.rmSync(dir, { recursive: true, force: true });
    }
    state.dispose();
  }
}

module.exports = {
  QUEUE_NAME,
  runQueue,
  runExclusive,
  runCommand,
  runScheduled,
  signalCode,
  isAlive,
};
