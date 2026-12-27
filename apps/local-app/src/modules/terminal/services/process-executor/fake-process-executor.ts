import {
  ProcessExecutor,
  ProcessExecutorOptions,
  ExecutorResult,
  DaemonSpawnOptions,
  DaemonSpawnResult,
  failedStart,
} from './process-executor.port';

export interface RecordedCall {
  readonly argv: readonly string[];
  readonly mode: 'pipe' | 'pty';
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly outputLimits?: ProcessExecutorOptions['outputLimits'];
}

export interface RecordedDaemonCall {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly logPath: string;
}

export type CannedResponse =
  | { type: 'success'; stdout?: string; stderr?: string }
  | { type: 'failure'; exitCode?: number; stdout?: string; stderr?: string }
  | { type: 'timeout' }
  | { type: 'failed-start' }
  | { type: 'output-bytes'; stdout: string; stderr?: string };

/** Results of a tmux command that prove neither that a session lives nor that it is gone. */
export const UNCLEAR_TMUX_REPLIES: [string, CannedResponse][] = [
  ['a failed start', { type: 'failed-start' }],
  ['a timeout', { type: 'timeout' }],
  ['an unknown error text', { type: 'failure', stderr: 'server exited unexpectedly' }],
];

export class FakeProcessExecutor extends ProcessExecutor {
  readonly calls: RecordedCall[] = [];
  readonly daemonCalls: RecordedDaemonCall[] = [];
  private responses: CannedResponse[] = [];
  private defaultResponse: CannedResponse = { type: 'success' };
  private daemonPids: number[] = [];
  private defaultDaemonPid = 1234;

  setDefaultResponse(response: CannedResponse): void {
    this.defaultResponse = response;
  }

  enqueueResponse(...responses: CannedResponse[]): void {
    this.responses.push(...responses);
  }

  enqueueDaemonPid(...pids: number[]): void {
    this.daemonPids.push(...pids);
  }

  reset(): void {
    this.calls.length = 0;
    this.daemonCalls.length = 0;
    this.responses.length = 0;
    this.daemonPids.length = 0;
    this.defaultResponse = { type: 'success' };
  }

  async spawnDaemon(options: DaemonSpawnOptions): Promise<DaemonSpawnResult> {
    this.daemonCalls.push({
      argv: options.argv,
      cwd: options.cwd,
      env: options.env,
      logPath: options.logPath,
    });
    const pid = this.daemonPids.shift() ?? this.defaultDaemonPid;
    return { pid };
  }

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    this.calls.push({
      argv: options.argv,
      mode: options.mode,
      cwd: options.cwd,
      env: options.env,
      outputLimits: options.outputLimits,
    });

    const response = this.responses.shift() ?? this.defaultResponse;
    const maxBytes = options.outputLimits?.maxBytes;

    switch (response.type) {
      case 'success': {
        const stdout = this.maybeTruncate(response.stdout ?? '', maxBytes);
        const stderr = this.maybeTruncate(response.stderr ?? '', maxBytes);
        return {
          success: true,
          exitCode: 0,
          stdout: stdout.text,
          stderr: stderr.text,
          timedOut: false,
          truncated: stdout.truncated || stderr.truncated,
        };
      }
      case 'failure': {
        const stdout = this.maybeTruncate(response.stdout ?? '', maxBytes);
        const stderr = this.maybeTruncate(response.stderr ?? '', maxBytes);
        return {
          success: false,
          exitCode: response.exitCode ?? 1,
          stdout: stdout.text,
          stderr: stderr.text,
          timedOut: false,
          truncated: stdout.truncated || stderr.truncated,
        };
      }
      case 'failed-start':
        return failedStart();
      case 'timeout':
        return {
          success: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          truncated: false,
        };
      case 'output-bytes': {
        const stdout = this.maybeTruncate(response.stdout, maxBytes);
        const stderr = this.maybeTruncate(response.stderr ?? '', maxBytes);
        return {
          success: true,
          exitCode: 0,
          stdout: stdout.text,
          stderr: stderr.text,
          timedOut: false,
          truncated: stdout.truncated || stderr.truncated,
        };
      }
    }
  }

  private maybeTruncate(text: string, maxBytes?: number): { text: string; truncated: boolean } {
    if (maxBytes === undefined || text.length <= maxBytes) {
      return { text, truncated: false };
    }
    return { text: text.slice(0, maxBytes), truncated: true };
  }
}

/**
 * Answers the shell-guard reads as if the agent CLI is in front: `tmux display-message`
 * returns pane PID 1234 and `ps` returns `foregroundGroup`. Other commands use the
 * canned responses.
 */
export class CliForegroundExecutor extends FakeProcessExecutor {
  foregroundGroup = '2345';
  processStates = '1 S\n';

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    const stdout = this.foregroundRead(options.argv);
    if (stdout === undefined) return super.run(options);
    this.calls.push(options);
    return { success: true, exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false };
  }

  private foregroundRead(argv: readonly string[]): string | undefined {
    if (argv[0] === 'tmux' && argv[1] === 'display-message') {
      if (argv.at(-1) === '#{pane_pid}') return '1234';
      if (argv.at(-1) === '#{pane_pid} #{pane_id}') return '1234 %42';
    }
    if (argv[0] === 'ps' && argv[2] === 'tpgid=') return this.foregroundGroup;
    if (argv[0] === 'ps' && argv[3] === 'ppid=,stat=') return this.processStates;
    return undefined;
  }
}
