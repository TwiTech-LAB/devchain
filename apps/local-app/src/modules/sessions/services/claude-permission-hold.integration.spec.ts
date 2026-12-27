import type { TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SESSION_HOOK_SIGNAL } from '../../events/signals/session-turn-signals';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { LaunchedProviderCliStore } from '../../runtime-context-capture/launched-provider-cli.store';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { HumanPromptInputService } from '../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../terminal/services/human-prompt-state.service';
import type { ProcessExecutorOptions } from '../../terminal/services/process-executor/process-executor.port';
import { PermissionPromptWatchService } from '../../terminal/services/provider-prompt/permission-prompt-watch.service';
import { ProviderPromptPort } from '../../terminal/services/provider-prompt/provider-prompt.port';
import { ProviderPromptService } from '../../terminal/services/provider-prompt/provider-prompt.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
} from './__test-utils__/prompt-hold-harness';
import { SessionsMessagePoolService } from './sessions-message-pool.service';

class ClaudePane extends FakePane {
  state: 'permission' | 'clear' | 'unknown' = 'permission';
  afterPaste?: () => Promise<void>;
  override async run(options: ProcessExecutorOptions) {
    if (!options.argv.includes('agents')) {
      const result = await super.run(options);
      if (options.argv[1] === 'paste-buffer') await this.afterPaste?.();
      return result;
    }
    const status =
      this.state === 'permission'
        ? { status: 'waiting', waitingFor: 'permission prompt' }
        : { status: 'idle' };
    return {
      success: this.state !== 'unknown',
      exitCode: 0,
      stdout: JSON.stringify([{ pid: 2345, ...status }]),
      stderr: '',
      timedOut: false,
      truncated: false,
    };
  }
}

// Only the watch, store and live queue together can prove that a late permission end
// wakes a held delivery and that its Enter still checks the current state.
describe('Claude permission holds across unreadable state', () => {
  let module: TestingModule;
  let pane: ClaudePane;
  let configuredMarker: string;
  let pool: SessionsMessagePoolService;
  let store: PendingAskUserQuestionService;
  let reads: jest.SpiedFunction<ProviderPromptPort['read']>;
  const session = makeSession();
  const { id: sessionId, agentId } = session;
  const request = (id: string | null = 'sub', tool = 'Bash') =>
    store.requestPermission({
      sessionId,
      subagent: id ? { id, type: 'Explore' } : null,
      tool,
    })!;
  const signal = () => module.get(EventEmitter2).emit(SESSION_HOOK_SIGNAL, { sessionId });
  const output = () => module.get(TerminalSessionRegistry).get(sessionId)!.pushFrame('working');
  const marks = () => pool.getPoolDetails()[0]?.permissionMarks;
  const send = (text = 'first') =>
    pool.enqueue(agentId, text, { source: 'peer', immediate: true, deferWhileHumanTyping: true });
  const release = (permissionMarks = marks()) =>
    pool.releaseHumanHeldMessages(agentId, PROJECT, {
      permissionWarningShown: true,
      permissionMarks,
    });
  const sent = () => pane.writes.join('').match(/first|second/g) ?? [];
  async function advance(ms: number) {
    // The real CLI adapter prepares a private cwd outside the fake timer clock.
    for (let left = ms; left > 0; left -= 500) {
      await jest.advanceTimersByTimeAsync(Math.min(left, 500));
      while (reads.mock.results.length) {
        const pending = reads.mock.results.map((result) => result.value);
        reads.mockClear();
        await Promise.all(pending);
        await jest.advanceTimersByTimeAsync(0);
      }
    }
  }
  beforeEach(async () => {
    jest.useFakeTimers();
    pane = new ClaudePane();
    configuredMarker = '❯';
    const rows = {
      getSession: () => session,
      getRunningTerminalSession: () => ({ sessionId, agentId, providerNameAtLaunch: 'claude' }),
      getSessionProjectScope: () => ({ sessionId, agentId, projectId: PROJECT, trackId: null }),
    };
    const launched = new LaunchedProviderCliStore();
    launched.set(sessionId, { binPath: '/fixture/claude', env: {} });
    module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => configuredMarker,
      getPoolDelayMs: () => 1000,
      providers: [
        { provide: SessionRowStore, useValue: rows },
        PermissionPromptWatchService,
        {
          provide: ProviderPromptPort,
          inject: [PendingAskUserQuestionService],
          useFactory: (questions: PendingAskUserQuestionService) =>
            new ProviderPromptService(pane, rows as never, launched, {} as never, questions),
        },
      ],
    });
    module.get(TerminalSessionRegistry).create(sessionId, session.tmuxSessionId);
    await module.init();
    pool = module.get(SessionsMessagePoolService);
    store = module.get(PendingAskUserQuestionService);
    reads = jest.spyOn(module.get(ProviderPromptPort), 'read');
  });
  afterEach(async () => {
    const closed = module.close();
    await advance(6000);
    await closed;
    jest.useRealTimers();
  });

  const human = () => module.get(HumanPromptInputService);
  const target = { name: session.tmuxSessionId };
  const typeDraft = (text: string) =>
    human().run(
      module.get(TerminalSessionRegistry).get(sessionId)!,
      { kind: 'text', characterCount: text.length },
      () => module.get(TerminalIOService).sendLiteralText(target, text),
    );
  const pressDraftKey = (tmuxKey: string) =>
    human().run(
      module.get(TerminalSessionRegistry).get(sessionId)!,
      {
        kind: 'control',
        tmuxKey,
        expectedGeneration: human().observe(target.name),
        providerName: 'claude',
      },
      () => module.get(TerminalIOService).sendControl(target, [tmuxKey]),
    );
  // Only the queue and the permission watch together cover a permission that took the key before discovery.
  it.each(
    [true, false].flatMap((known) =>
      [['Enter'], ['Escape', 'Escape'], ['BSpace', 'Enter']].map((keys) => ({ known, keys })),
    ),
  )('checks a private Claude draft after $keys (known=$known)', async ({ known, keys }) => {
    await typeDraft('z');
    pane.boxText = 'z';
    request(null);
    if (known) await advance(1100);
    for (const key of keys) await pressDraftKey(key);
    pane.state = 'clear';
    store.endMainTurn(sessionId, 'hook', Date.now());
    await send();
    await advance(5000);
    expect(sent()).toEqual([]);
    expect(pool.getPoolDetails()[0]).toMatchObject({ holdReason: 'unsent_text' });
    pane.boxText = undefined;
    await pressDraftKey('Enter');
    await advance(5000);
    expect(sent()).toEqual(['first']);
  });
  it('uses the launched Claude box after the configuration switches to Codex', async () => {
    pane.state = 'clear';
    await typeDraft('z');
    await pressDraftKey('Enter');
    configuredMarker = '›';
    await send();
    await advance(5000);
    expect(sent()).toEqual(['first']);
    expect(pane.screenReadings).toBe(1);
  });

  async function confirmedThenUnknown() {
    request();
    await advance(1100);
    pane.state = 'unknown';
    await advance(1200);
    expect(store.getOpenPermissions(sessionId)).toMatchObject([{ uncertain: true }]);
  }

  it.each(['hook', 'transcript', 'clear', 'subagent'] as const)(
    'holds existing and late messages until a proven end by %s',
    async (end) => {
      request(end === 'subagent' ? 'sub' : null);
      await advance(1100);
      expect(await send()).toMatchObject({ status: 'queued' });
      pane.state = 'unknown';
      await advance(2100);
      expect(store.getOpenPermissions(sessionId)).toMatchObject([{ uncertain: true }]);
      await send('second');
      output();
      signal();
      await advance(601000);
      expect(pane.writes).toEqual([]);
      if (end === 'clear') {
        pane.state = 'clear';
        output();
        await advance(5000);
      } else if (end === 'subagent') store.endSubagentPermission(sessionId, 'sub');
      else store.endMainTurn(sessionId, end, Date.now());
      await advance(1500);
      expect(sent()).toEqual(['first', 'second']);
    },
  );

  it('retires the marks and the queued receipts with the terminal run', async () => {
    await confirmedThenUnknown();
    await send();
    await send('second');
    expect(marks()).toHaveLength(1);
    const registry = module.get(TerminalSessionRegistry);
    try {
      session.status = 'stopped';
      const stopped = module.get(EventEmitter2).emitAsync('session.stopped', { sessionId });
      await advance(1000);
      await stopped;
      registry.dispose(sessionId);
      expect(store.permissionMarks(sessionId)).toEqual([]);
      expect(pool.getMessageLog().map((item) => item.status)).toEqual(['failed', 'failed']);
      expect(pane.writes).toEqual([]);
    } finally {
      session.status = 'running';
    }
  });

  it('keeps a late message behind two uncertain permissions and a question in front', async () => {
    request('one');
    request('two');
    await advance(1100);
    pane.state = 'unknown';
    store.set({
      sessionId,
      agentId,
      projectId: PROJECT,
      claudeSessionId: 'claude',
      toolUseId: 'question',
      questions: [],
    });
    await advance(2000);
    store.clearByToolUseId(sessionId, 'question', 'answered');
    expect(await send()).toMatchObject({ status: 'queued' });
    expect(marks()).toHaveLength(2);
    store.endSubagentPermission(sessionId, 'unrelated');
    store.endSubagentPermission(sessionId, 'one');
    await advance(32000);
    expect(pane.writes).toEqual([]);
    store.endSubagentPermission(sessionId, 'two');
    await advance(1500);
    expect(sent()).toEqual(['first']);
  });

  it('keeps a confirmed main permission when a question opens and is answered', async () => {
    request(null);
    await advance(1100);
    pane.state = 'unknown';
    store.set({
      sessionId,
      agentId,
      projectId: PROJECT,
      claudeSessionId: 'claude',
      toolUseId: 'question',
      questions: [],
    });
    store.clearByToolUseId(sessionId, 'question', 'answered');
    expect(await send()).toMatchObject({ status: 'queued' });
    await advance(31000);
    expect(pane.writes).toEqual([]);
  });

  it('holds a new delivery immediately after a delayed turn end splits Read off Bash', async () => {
    const start = Date.now();
    pane.state = 'clear';
    request(null);
    await advance(1400);
    pane.state = 'permission';
    request(null, 'Read');
    await advance(3600);
    output();
    await advance(10400);
    pane.state = 'unknown';
    store.endMainTurn(sessionId, 'transcript', start + 400);
    expect(store.getOpenPermissions(sessionId)).toEqual([]);
    expect(await send()).toMatchObject({ status: 'queued' });
    await advance(32000);
    expect(pane.writes).toEqual([]);
    expect(store.getOpenPermissions(sessionId)).toMatchObject([{ tool: 'Read', uncertain: true }]);
  });

  it('rejects the old warning after another request joins, including across a late sub-agent end', async () => {
    await confirmedThenUnknown();
    await send();
    await advance(31000);
    const before = marks()!;
    // Keep requests close by starting another confirmed prompt while the original hold ages.
    pane.state = 'permission';
    request('new');
    await advance(1100);
    pane.state = 'unknown';
    const shown = marks()!;
    const between = Date.now();
    await advance(50);
    request('new', 'Read');
    expect(await release(shown)).toEqual({ status: 'prompt_open' });
    store.endSubagentPermission(sessionId, 'new', between);
    expect(await release(shown)).toEqual({ status: 'prompt_open' });
    expect(await release(before)).toEqual({ status: 'prompt_open' });
    expect(marks()).toContainEqual({ requestId: shown[1].requestId, requests: 2 });
    expect(await release()).toEqual({ status: 'released' });
    await advance(5000);
    expect(sent()).toEqual(['first']);
  });

  it('releases exactly the shown marks once, and a fresh confirmation protects the same entry again', async () => {
    await confirmedThenUnknown();
    expect(await send()).toMatchObject({ status: 'queued' });
    await advance(31000);
    const shown = marks();
    expect(shown).toHaveLength(1);
    expect(
      await pool.releaseHumanHeldMessages(agentId, PROJECT, { permissionMarks: shown }),
    ).toEqual({ status: 'prompt_open' });
    expect(await release([])).toEqual({ status: 'prompt_open' });
    pane.state = 'permission';
    expect(await release(shown)).toEqual({ status: 'prompt_open' });
    pane.state = 'unknown';
    expect(await release(shown)).toEqual({ status: 'released' });
    await advance(5000);
    expect(store.getOpenPermissions(sessionId)).toMatchObject([{ uncertain: true }]);
    const second = send('second');
    await advance(2000);
    expect(await second).toMatchObject({ status: 'delivered' });
    expect(sent()).toEqual(['first', 'second']);
    pane.state = 'permission';
    output();
    await advance(6000);
    pane.state = 'unknown';
    expect(await send()).toMatchObject({ status: 'queued' });
    expect(sent()).toEqual(['first', 'second']);
  });

  it.each(['delivery', 'watcher'])(
    'after release stops before Enter when the %s sees a new permission',
    async (source) => {
      await confirmedThenUnknown();
      await send();
      await advance(31000);
      expect(await release()).toEqual({ status: 'released' });
      if (source === 'delivery')
        pane.onPaste = () => {
          pane.state = 'permission';
        };
      else
        pane.afterPaste = async () => {
          pane.state = 'permission';
          const next = store.requestPermission({
            sessionId,
            subagent: { id: 'second', type: 'Explore' },
            tool: 'Read',
            firedAtMs: Date.now() - 1100,
          })!;
          await new Promise<void>((resolve) => {
            store.watchPermissions(() => {
              if (
                store.permissionMarks(sessionId).some((mark) => mark.requestId === next.requestId)
              )
                resolve();
            });
          });
          pane.state = 'unknown';
        };
      await advance(5000);
      if (source === 'watcher') expect(pane.state).toBe('unknown');
      expect(pool.getMessageLog()[0].status).toBe('unconfirmed');
      expect(pane.writes).toEqual([expect.stringContaining('first')]);
    },
  );

  it('rechecks Enter after releasing marks when only a human draft delayed the first write', async () => {
    await confirmedThenUnknown();
    module.get(HumanPromptStateService).recordPromptText(session.tmuxSessionId);
    expect(await send()).toMatchObject({ status: 'queued' });
    await advance(31000);
    expect(marks()).toHaveLength(1);
    expect(await release()).toEqual({ status: 'released' });
    pane.onPaste = () => {
      pane.state = 'permission';
    };
    await advance(6000);
    expect(pane.writes).toEqual([expect.stringContaining('first')]);
  });

  it('rechecks the marked entry when a readable pre-paste state fails before Enter', async () => {
    request();
    await advance(1100);
    request();
    pane.state = 'clear';
    pane.onPaste = () => {
      pane.state = 'unknown';
    };
    const sent = send();
    await advance(3000);
    expect(await sent).toMatchObject({ status: 'unconfirmed' });
    expect(pane.writes).toEqual([expect.stringContaining('first')]);
  });

  it.each(['timer', 'refused chat', 'operator key', 'guarded key', 'unsent text'])(
    'never attaches a later permission to an unnamed wait during a %s',
    async (mode) => {
      expect(await send()).toMatchObject({ status: 'queued' });
      const io = module.get(TerminalIOService);
      const target = { name: session.tmuxSessionId };
      if (mode === 'unsent text') {
        module.get(HumanPromptStateService).findTerminalInput(target.name)!.recordUnsentText();
      }
      request();
      await advance(1200);
      if (mode === 'refused chat') {
        expect(
          await pool.enqueue(agentId, 'chat', {
            source: 'mobile',
            immediate: true,
            humanPromptSubmit: true,
          }),
        ).toMatchObject({ error: 'PROMPT_OPEN' });
      } else if (mode === 'operator key') {
        await expect(
          io.sendControl(target, ['Enter'], undefined, { fromOperator: true }),
        ).rejects.toThrow();
      } else if (mode === 'guarded key') {
        const terminal = module.get(TerminalSessionRegistry).get(sessionId)!;
        const { screenToken } = (await io.readTokenScreen(terminal))!;
        expect(await io.sendGuardedKey(terminal, { key: 'Enter', screenToken })).toMatchObject({
          reason: 'prompt_open',
        });
      } else await advance(31000);
      pane.state = 'unknown';
      store.endSubagentPermission(sessionId, 'sub');
      await send('second');
      await advance(65000);
      expect(pane.writes).toEqual([]);
      if (mode === 'refused chat')
        expect(await pool.releaseHumanHeldMessages(agentId, PROJECT)).toEqual({
          status: 'released',
        });
      else pane.state = 'clear';
      await advance(35000);
      expect(sent()).toEqual(['first', 'second']);
    },
  );

  it.each([true, false])(
    'ends a delivery-reported hold on sub-agent stop only with its hook (known %s)',
    async (known) => {
      if (known) request();
      await advance(100);
      expect(await send()).toMatchObject({ status: 'queued' });
      pane.state = 'unknown';
      await advance(50);
      store.endSubagentPermission(sessionId, 'sub');
      await advance(1500);
      expect(sent()).toEqual(known ? ['first'] : []);
      if (!known) {
        await advance(31000);
        expect(pane.writes).toEqual([]);
      }
    },
  );
});
