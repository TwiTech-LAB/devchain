import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventsService } from '../../../events/services/events.service';
import type { SettingsService } from '../../../settings/services/settings.service';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { ChildProcessExecutor } from '../process-executor/child-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import { TerminalIOService } from './terminal-io.service';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;

// Only real tmux proves which limit a new pane gets and what a stopped server answers.
integration('History limit of new sessions with a private tmux server', () => {
  const LINES = 10_000;
  const USER_LIMIT = 3000;
  let root: string;
  let env: Record<string, string>;
  let io: TerminalIOService;

  /** Jest virtualizes process.env, so the private socket and home go into each command. */
  class PrivateTmux extends ChildProcessExecutor {
    override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
      return super.run({ ...options, env: { ...options.env, ...env } });
    }
  }
  const tmux = (...args: string[]) =>
    execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).trim();
  const limitOf = (name: string) =>
    Number(tmux('display-message', '-p', '-t', `=${name}:`, '#{history_limit}'));
  const globalLimit = () => Number(tmux('show-options', '-gv', 'history-limit'));
  async function until(done: () => boolean) {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      if (done()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Condition not reached');
  }
  const serverStopped = () => {
    try {
      tmux('list-sessions');
      return false;
    } catch {
      return true;
    }
  };
  const stopServer = async () => {
    if (serverStopped()) return;
    tmux('kill-server');
    await until(serverStopped);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tmux-limit-'));
    writeFileSync(join(root, '.tmux.conf'), `set -g history-limit ${USER_LIMIT}\n`);
    env = {
      ...{ PATH: process.env.PATH!, LANG: 'C.UTF-8', SHELL: '/bin/sh' },
      ...{ HOME: root, XDG_CONFIG_HOME: root, TMUX_TMPDIR: root },
    };
    io = new TerminalIOService(
      new PrivateTmux(),
      {} as EventsService,
      new HumanPromptStateService(),
      {
        getScrollbackLines: () => LINES,
      } as unknown as SettingsService,
    );
  });

  afterEach(async () => {
    await stopServer();
    rmSync(root, { recursive: true, force: true });
  });

  it('gives the first session of a stopped server the limit and keeps the value of the user', async () => {
    for (let round = 0; round < 20; round += 1) {
      await io.createEmptySession('devchain_first', { cwd: root });
      expect([limitOf('devchain_first'), globalLimit()]).toEqual([LINES, USER_LIMIT]);
      await stopServer();
    }
  }, 60_000);

  it('does the same on a running server, and only for its own sessions', async () => {
    tmux('new-session', '-d', '-s', 'before', 'sleep', '60');
    await Promise.all(
      ['devchain_a', 'devchain_b'].map((name) => io.createEmptySession(name, { cwd: root })),
    );
    tmux('new-session', '-d', '-s', 'after', 'sleep', '60');

    const names = ['before', 'devchain_a', 'devchain_b', 'after'];
    expect(names.map(limitOf)).toEqual([USER_LIMIT, LINES, LINES, USER_LIMIT]);
    expect(globalLimit()).toBe(USER_LIMIT);
  });

  it('keeps the value of the user after a failed creation', async () => {
    await io.createEmptySession('devchain_same', { cwd: root });
    await expect(io.createEmptySession('devchain_same', { cwd: root })).rejects.toThrow(
      'duplicate session',
    );
    expect(globalLimit()).toBe(USER_LIMIT);
  });

  it('leaves no helper session behind', async () => {
    await io.createEmptySession('devchain_first', { cwd: root });
    await until(() => tmux('list-sessions', '-F', '#{session_name}') === 'devchain_first');
  }, 10_000);

  it('still holds the first of 6,000 lines', async () => {
    await io.createEmptySession('devchain_lines', { cwd: root });
    const print = 'i=0; while [ $i -lt 6000 ]; do i=$((i+1)); echo "LINE$i."; done';
    tmux('send-keys', '-t', '=devchain_lines:', '-l', '--', print);
    tmux('send-keys', '-t', '=devchain_lines:', 'Enter');
    await until(() => /^LINE6000\.$/m.test(tmux('capture-pane', '-p', '-t', '=devchain_lines:')));

    const { output } = await io.captureHistory({ name: 'devchain_lines' }, LINES);

    expect(output).toMatch(/^LINE1\.$/m);
    expect(output).toMatch(/^LINE6000\.$/m);
  }, 15_000);
});
