import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChildProcessExecutor } from '../process-executor/child-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import { checkSession } from './lifecycle';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;

// Only real tmux can prove which exact replies mean that a session is gone.
integration('checkSession with a private tmux server', () => {
  let root: string;
  let env: Record<string, string>;
  let server: number | undefined;

  /** Jest virtualizes process.env, so the private socket goes into each command. */
  class PrivateTmux extends ChildProcessExecutor {
    override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
      return super.run({ ...options, env });
    }
  }
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-f', '/dev/null', ...args], { env, encoding: 'utf8', timeout: 3000 });
  const start = (name: string) => {
    tmux('new-session', '-d', '-s', name, 'sleep', '60');
    server = Number(tmux('display-message', '-p', '#{pid}'));
  };
  const check = (name: string) => checkSession(new PrivateTmux(), { name });
  const checkUntilGone = async (name: string) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await check(name)) === 'gone') return 'gone';
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return check(name);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tmux-check-'));
    env = { PATH: process.env.PATH!, LANG: 'C.UTF-8', HOME: root, TMUX_TMPDIR: root };
    server = undefined;
  });

  afterEach(() => {
    if (server) process.kill(server, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  it('is alive only for the exact session', async () => {
    start('agent');
    await expect(check('agent')).resolves.toBe('alive');
    await expect(check('agen')).resolves.toBe('gone');
  });

  it('is gone without a socket, after the server ended, and on a server with no session', async () => {
    await expect(check('agent')).resolves.toBe('gone');

    start('agent');
    tmux('set-option', '-s', 'exit-empty', 'off');
    tmux('kill-session', '-t', '=agent');
    await expect(check('agent')).resolves.toBe('gone');
    expect(Number(tmux('display-message', '-p', '#{pid}'))).toBe(server);

    tmux('kill-server');
    server = undefined;
    await expect(checkUntilGone('agent')).resolves.toBe('gone');
  });

  it('is unknown while the server is stopped, and gone after that server is killed', async () => {
    start('agent');
    process.kill(server!, 'SIGSTOP');
    await expect(check('agent')).resolves.toBe('unknown');

    process.kill(server!, 'SIGKILL');
    server = undefined;
    await expect(checkUntilGone('agent')).resolves.toBe('gone');
  }, 20_000);
});
