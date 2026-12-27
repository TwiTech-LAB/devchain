import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MetricsService } from '../../metrics/services/metrics.service';
import type { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { SettingsService } from '../../settings/services/settings.service';
import { ChildProcessExecutor } from './process-executor/child-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from './process-executor/process-executor.port';
import { PtyService } from './pty.service';
import type { SessionLogPromptsService } from './provider-prompt/session-log-prompts.service';
import type { TerminalActivityService } from './terminal-activity.service';
import { getWindowSize } from './terminal-io/capture';
import { checkSession } from './terminal-io/lifecycle';
import type { TerminalIOService } from './terminal-io/terminal-io.service';
import { TerminalRegistryRehydrator } from './terminal-registry-rehydrator.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;

// Only a real tmux client proves that the attach leaves the window of the agent as it is.
integration('TerminalRegistryRehydrator with a private tmux server', () => {
  const inherited = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
  let root: string;
  let env: Record<string, string>;
  let server: number | undefined;
  let pty: PtyService | undefined;

  /** Jest virtualizes process.env, so the private socket goes into each command. */
  class PrivateTmux extends ChildProcessExecutor {
    override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
      return super.run({ ...options, env });
    }
  }
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-f', '/dev/null', ...args], { env, encoding: 'utf8', timeout: 3000 });
  const windowSize = () =>
    tmux('display-message', '-p', '-t', '=agent:', '#{window_width}x#{window_height}').trim();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tmux-stream-'));
    env = { PATH: process.env.PATH!, LANG: 'C.UTF-8', HOME: root, TMUX_TMPDIR: root };
    // PtyService gives process.env to its tmux client. TMUX would send it to another server.
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = root;
    server = undefined;
  });

  afterEach(() => {
    pty?.onModuleDestroy();
    pty = undefined;
    if (server) process.kill(server, 'SIGKILL');
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('streams a detached agent and keeps its window size', async () => {
    const program = 'i=0; while :; do i=$((i+1)); echo "working $i"; sleep 0.1; done';
    tmux('new-session', '-d', '-s', 'agent', '-x', '180', '-y', '50', 'sh', '-c', program);
    server = Number(tmux('display-message', '-p', '#{pid}'));
    tmux('set-option', '-t', 'agent', 'status', 'off');

    const executor = new PrivateTmux();
    const io = {
      checkSession: (target: { name: string }) => checkSession(executor, target),
      getWindowSize: (target: { name: string }) => getWindowSize(executor, target),
      startHealthCheck: () => undefined,
    } as unknown as TerminalIOService;
    const runtime = {
      listStartupSessions: () => [{ sessionId: 's1', tmuxSessionName: 'agent' }],
      canRetire: () => true,
      reconcileProviderStartup: async () => undefined,
      getDescriptor: () => ({ usesAlternateScreen: false }),
    } as unknown as SessionTerminalRuntimeService;
    pty = new PtyService(
      {
        watchSession: () => undefined,
        clearSession: () => undefined,
      } as unknown as TerminalActivityService,
      { getSetting: () => undefined } as unknown as SettingsService,
      runtime,
      {} as MetricsService,
      executor,
    );
    // The number after the first repaint proves live output, not only the screen of the attach.
    const latest = { value: 0 };
    const reached = (target: number) =>
      new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => {
          clearInterval(poll);
          reject(new Error(`no live output: ${latest.value} of ${target}`));
        }, 5000);
        const poll = setInterval(() => {
          if (latest.value < target) return;
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }, 20);
      });
    pty.setOutputHandler((_id, data) => {
      for (const [, n] of data.matchAll(/working (\d+)/g)) {
        latest.value = Math.max(latest.value, Number(n));
      }
      return 0;
    });

    await new TerminalRegistryRehydrator(runtime, new TerminalSessionRegistry(), io, pty, {
      onLog: () => undefined,
    } as unknown as SessionLogPromptsService).onApplicationBootstrap();

    await reached(1);
    await reached(latest.value + 5);
    expect(
      tmux('list-clients', '-t', '=agent', '-F', '#{client_width}x#{client_height}').trim(),
    ).toBe('180x50');
    expect(windowSize()).toBe('180x50');
  }, 15_000);
});
