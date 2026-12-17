const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { signalCode } = require("./exclusive-run");

// Only the owner holds the other end. EOF means it died or abandoned launch.
// The separate descriptor leaves stdin untouched even for piped commands.
const permission = Buffer.alloc(1);
if (fs.readSync(3, permission) !== 1 || permission[0] !== 1) process.exit(1);
fs.closeSync(3);

// A non-detached spawn keeps the published group and native PATH lookup.
// Node's process.execve aborts on launch errors such as a missing interpreter.
const [command, file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { stdio: "inherit" });
child.once("error", (error) => {
  process.stderr.write(
    `Queue "full-tests" cannot start "${command}": ${error.code}\n`,
  );
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = signal ? signalCode(signal) : code;
});
