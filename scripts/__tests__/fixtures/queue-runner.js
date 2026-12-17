const fs = require("node:fs");

function waitForGate(path, timeoutMessage) {
  const deadline = Date.now() + 10000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path)) {
    if (Date.now() > deadline) throw new Error(timeoutMessage);
    Atomics.wait(signal, 0, 0, 10);
  }
}

const options = JSON.parse(process.argv[2]);
const clockFile = process.env.QUEUE_TEST_CLOCK_FILE;
if (clockFile) {
  const now = Date.now;
  Date.now = () => now() + (fs.existsSync(clockFile) ? 60001 : 0);
}
const gate = process.env.QUEUE_TEST_READ_GATE;
if (gate) {
  const readFileSync = fs.readFileSync;
  let intercepted = false;
  fs.readFileSync = function (file, ...args) {
    const data = readFileSync.call(this, file, ...args);
    if (!intercepted && file === process.env.QUEUE_TEST_OWNER_FILE) {
      intercepted = true;
      fs.writeFileSync(`${gate}.read`, data);
      waitForGate(gate, "Timed out waiting for the stale-owner read gate");
    }
    return data;
  };
}

const pauseGate = process.env.QUEUE_TEST_PAUSE_GATE;
if (pauseGate) {
  const processes = require("node:child_process");
  const spawn = processes.spawn;
  processes.spawn = function (...args) {
    const child = spawn(...args);
    fs.writeFileSync(pauseGate + ".pid", String(child.pid));
    waitForGate(pauseGate, "Launch gate timed out");
    return child;
  };
}

const {
  runExclusive,
  runCommand,
  runScheduled,
} = require("../../lib/exclusive-run");
let run = runExclusive;
if (options.mode) run = runScheduled;
else if (options.unlocked) run = runCommand;
run(options)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
