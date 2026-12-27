const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, rmSync } = require('node:fs');
const os = require('node:os');
const { delimiter, join, sep } = require('node:path');
const { TestEnvironment } = require('jest-environment-node');

const realHomedir = os.homedir;

// A test inside a tmux session would otherwise talk to the developer's live server.
const TMUX_SESSION = ['TMUX', 'TMUX_PANE'];
// The XDG folders would lead back to the developer's home.
const XDG_HOMES = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];
const CHANGED = ['HOME', 'PATH', 'NODE_ENV', 'TMUX_TMPDIR', ...TMUX_SESSION, ...XDG_HOMES];
// A shell that DevChain starts puts its own `git` first; with another home it answers
// "DevChain is not running".
const GIT_SHIM = join('.devchain', 'git-shim', 'bin');

function isolate(env, testHome, tmuxFolder) {
  env.HOME = testHome;
  env.NODE_ENV = 'test';
  env.TMUX_TMPDIR = tmuxFolder;
  for (const key of [...TMUX_SESSION, ...XDG_HOMES]) delete env[key];
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(delimiter)
      .filter((folder) => !join(folder, '.').endsWith(sep + GIT_SHIM))
      .join(delimiter);
  }
}

// Ends the servers that a spec left running: without their sockets nobody could reach them.
function removeTmuxFolder(folder) {
  const sockets = join(folder, `tmux-${process.getuid?.()}`);
  for (const name of existsSync(sockets) ? readdirSync(sockets) : []) {
    spawnSync('tmux', ['-S', join(sockets, name), 'kill-server'], { stdio: 'ignore' });
  }
  rmSync(folder, { recursive: true, force: true });
}

// Jest loads this module once per worker, outside the individual test files.
// Retain only the migrated bytes. Never keep a spec's callback or connection.
let snapshot;
function copyDatabaseSnapshot(build) {
  snapshot ??= Buffer.from(build());
  return Buffer.from(snapshot);
}

module.exports = class LocalAppNodeEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    // A watch rerun can include edits to the migration files.
    if (!config.globalConfig.watch && !config.globalConfig.watchAll) {
      this.global.copyDatabaseSnapshot = copyDatabaseSnapshot;
    }
    // Test apps write provider settings, project trust and skills to the home folder, so each spec
    // file starts on an empty one. A worker thread and a child process inherit the environment of
    // the real process, not the copy that the spec file gets, so both are changed.
    this.testHome = mkdtempSync(join(os.tmpdir(), 'devchain-test-home-'));
    // Not under os.tmpdir(): a socket path over about 100 characters fails, and tmux uses /tmp too.
    this.tmuxFolder = mkdtempSync(
      join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'dc-tmux-'),
    );
    this.saved = CHANGED.map((key) => [key, process.env[key]]);
    isolate(process.env, this.testHome, this.tmuxFolder);
    isolate(this.global.process.env, this.testHome, this.tmuxFolder);
    // Follow the copy: a spec that sets its own HOME depends on it.
    os.homedir = () => this.global.process.env.HOME || this.testHome;
  }

  async teardown() {
    os.homedir = realHomedir;
    removeTmuxFolder(this.tmuxFolder);
    for (const [key, value] of this.saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(this.testHome, { recursive: true, force: true });
    await super.teardown();
  }
};
