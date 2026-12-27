import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderUsageAccountsService } from '../../../provider-usage/services/provider-usage-accounts.service';
import {
  LAUNCH_SCRIPT_SHELL,
  launchScriptPath,
  writeLaunchScript,
} from '../../../sessions/services/provider-runtime-preparation/launch-script';
import type { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { ChildProcessExecutor } from '../process-executor/child-process-executor';
import { readForegroundState } from '../terminal-io/foreground';
import { TerminalIOService } from '../terminal-io/terminal-io.service';
import { LaunchedProviderCliStore } from '../../../runtime-context-capture/launched-provider-cli.store';
import { ProviderPromptService } from './provider-prompt.service';

const integration = process.env.TMUX_INTEGRATION === '1' ? describe : describe.skip;

// As a session it registers its process ID and its status in its config directory. It records its
// input, shows a paste and then opens a menu. `agents --json` prints the registered sessions with the
// recorded fields of Claude Code.
const STAND_IN = `#!${process.execPath}
const { appendFileSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const folder = process.env.CLAUDE_CONFIG_DIR;
if (process.argv.slice(2).join(' ') === 'agents --json') {
  console.log(JSON.stringify(readdirSync(folder).map((pid) => {
    const status = readFileSync(folder + '/' + pid, 'utf8');
    return {
      pid: Number(pid), kind: 'interactive', cwd: '/work', startedAt: 1798215591536,
      sessionId: 'aa69', name: 'agent', status,
      ...(status === 'waiting' && { waitingFor: 'permission prompt' }),
    };
  })));
} else {
  process.stdin.setRawMode(true);
  process.stdin.on('data', (data) => {
    appendFileSync(folder + '.input', data);
    if (!data.includes('\\x1b[201~')) return;
    writeFileSync(folder + '/' + process.pid, 'waiting');
    process.stdout.write(data.toString().replace(/\\x1b\\[20[01]~/g, '') + ' Allow? 1. Yes 2. No');
  });
  writeFileSync(folder + '/' + process.pid, 'idle');
}
`;

// Only a real tmux, shell and process table prove that the provider keeps the process ID that the
// foreground check reads.
integration('provider prompt state with a private tmux server', () => {
  let root: string;
  let io: TerminalIOService;
  let service: ProviderPromptService;
  let configDir: string;
  let foregroundGroup: number;
  const target = { name: 'agent' };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'provider-prompt-'));
    await startStandIn();
  });

  afterEach(async () => {
    await io.beforeApplicationShutdown();
    execFileSync('tmux', ['kill-server']);
    rmSync(root, { recursive: true, force: true });
  });

  async function startStandIn() {
    const binPath = join(root, 'claude');
    configDir = join(root, 'config');
    writeFileSync(binPath, STAND_IN);
    chmodSync(binPath, 0o700);
    mkdirSync(configDir);

    const executor = new ChildProcessExecutor();
    const launched = new LaunchedProviderCliStore();
    launched.set('session', {
      binPath,
      env: { PATH: process.env.PATH!, CLAUDE_CONFIG_DIR: configDir },
    });
    service = new ProviderPromptService(
      executor,
      {
        getRunningTerminalSession: () => ({
          sessionId: 'session',
          agentId: 'agent',
          providerNameAtLaunch: 'claude',
        }),
      } as unknown as SessionRowStore,
      launched,
      {} as ProviderUsageAccountsService,
    );
    io = new TerminalIOService(
      executor,
      {} as never,
      new HumanPromptStateService(),
      { getScrollbackLines: () => 1000, getFollowNoteEnabled: () => true } as never,
      undefined,
      service,
    );
    await io.createEmptySession(target.name, { cwd: root });
    const script = launchScriptPath(join(root, 'runtime'));
    await writeLaunchScript(script, ['env', `CLAUDE_CONFIG_DIR=${configDir}`, binPath]);
    await io.typeCommand(target, [LAUNCH_SCRIPT_SHELL, script]);

    const deadline = Date.now() + 5000;
    foregroundGroup = 0;
    while (!existsSync(join(configDir, String(foregroundGroup)))) {
      if (Date.now() > deadline) throw new Error('The stand-in is not in the foreground');
      await delay(20);
      const state = await readForegroundState(executor, target);
      if (state.kind === 'program') foregroundGroup = state.foregroundGroup;
    }
  }

  it('matches the process that the launch script started', async () => {
    writeFileSync(join(configDir, String(foregroundGroup)), 'waiting');
    await expect(service.read(target, foregroundGroup)).resolves.toEqual({
      kind: 'waiting',
      prompt: 'permission prompt',
    });
    await expect(service.read(target, foregroundGroup + 1)).resolves.toEqual({ kind: 'unknown' });
  });

  it('sends no Enter and no note into a menu that opens after the paste', async () => {
    const deliver = (text: string) =>
      io.deliver(target, text, { agentId: 'agent', followNote: true, inputPromptMarker: '❯' });
    await expect(deliver('first')).resolves.toMatchObject({ confirmed: false, retryCount: 0 });
    await expect(deliver('second')).rejects.toThrow('Nothing was sent');
    await delay(500);
    const input = readFileSync(`${configDir}.input`, 'utf8');
    expect(input).toMatch(/^\x1b\[200~first\r\[MsgId:\w+\]\x1b\[201~$/);
  });
});
