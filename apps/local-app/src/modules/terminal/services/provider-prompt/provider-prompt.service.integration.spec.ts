import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionLogPromptsService } from './session-log-prompts.service';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { ProviderUsageAccountsService } from '../../../provider-usage/services/provider-usage-accounts.service';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import { SessionRowStore } from '../../../storage/sessions/session-row.store';
import {
  FakeProcessExecutor,
  type CannedResponse,
} from '../process-executor/fake-process-executor';
import type {
  ExecutorResult,
  ProcessExecutorOptions,
} from '../process-executor/process-executor.port';
import { LaunchedProviderCliStore } from '../../../runtime-context-capture/launched-provider-cli.store';
import { ProviderPromptService, PROVIDER_PROMPT_TIMEOUT_MS } from './provider-prompt.service';

jest.mock('../../../../common/logging/logger', () => {
  // Modules create their logger at import time, before a top-level const exists.
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return {
    ...jest.requireActual('../../../../common/logging/logger'),
    createLogger: () => logger,
  };
});

const mockLogger = jest
  .requireMock<{
    createLogger: () => Record<string, jest.Mock>;
  }>('../../../../common/logging/logger')
  .createLogger();

const PID = 958851;
const TMUX = 'devchain_secret-project_independent_agent_session';
const UNKNOWN = { kind: 'unknown' };
const CLEAR = { kind: 'clear', activity: 'idle' };
const waiting = (prompt: string) => ({ kind: 'waiting', prompt });

/** An entry as Claude Code 2.1.358 prints it. */
const entry = (fields: Record<string, unknown> = {}) => ({
  pid: PID,
  kind: 'interactive',
  cwd: '/secret-folder',
  startedAt: 1798215591536,
  sessionId: 'aa69cbb5-0000-4000-8000-000000000000',
  name: 'secret-name',
  status: 'waiting',
  waitingFor: 'permission prompt',
  ...fields,
});
const prints = (...entries: unknown[]): CannedResponse => ({
  type: 'success',
  stdout: JSON.stringify(entries),
});

/** A program that does not end before it is killed. */
class HangingExecutor extends FakeProcessExecutor {
  killed = false;
  override run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    void super.run(options);
    options.signal?.addEventListener('abort', () => (this.killed = true));
    return new Promise(() => undefined);
  }
}

// Layer: service integration over real rows. The answer for a terminal depends on its session row,
// the agent's configuration and the raw text of the command together; only the program is a fake.
describe('ProviderPromptService', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let rows: SessionRowStore;
  let executor: FakeProcessExecutor;
  let launched: LaunchedProviderCliStore;
  let profileId: string;
  let agentId: string;
  let configDirBefore: string | undefined;

  const service = (run = executor) =>
    new ProviderPromptService(run, rows, launched, new ProviderUsageAccountsService(storage));
  const read = () => service().read({ name: TMUX }, PID);

  const insertSession = (
    sessionId: string,
    tmuxSessionName: string,
    { providerName = 'claude', owner = agentId } = {},
  ) =>
    rows.insertSession({
      configuredModel: null,
      configuredEffort: null,
      sessionId,
      epicId: null,
      agentId: owner,
      tmuxSessionName,
      providerName,
      now: '2026-12-25T12:00:00.000Z',
      admit: () => undefined,
    });

  async function configure(providerName: string, env: Record<string, string> | null = null) {
    const provider = await storage.createProvider({
      name: providerName,
      binPath: `/configured/${providerName}`,
    });
    const config = await storage.createProfileProviderConfig({
      profileId,
      providerId: provider.id,
      name: providerName,
      options: null,
      env,
    });
    await storage.updateAgent(agentId, { providerConfigId: config.id });
    return config.id;
  }

  beforeEach(async () => {
    configDirBefore = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(database.db);
    rows = new SessionRowStore(database.db);
    executor = new FakeProcessExecutor();
    launched = new LaunchedProviderCliStore();
    const project = await storage.createProject({
      name: 'secret-project',
      description: null,
      rootPath: '/secret-folder',
      isTemplate: false,
    });
    profileId = (await storage.createAgentProfile({ projectId: project.id, name: 'Coder' })).id;
    const provider = await storage.createProvider({ name: 'opencode', binPath: null });
    const config = await storage.createProfileProviderConfig({
      profileId,
      providerId: provider.id,
      name: 'first',
      options: null,
      env: null,
    });
    agentId = (
      await storage.createAgent({
        projectId: project.id,
        profileId,
        providerConfigId: config.id,
        name: 'secret-agent',
        description: null,
      })
    ).id;
  });

  afterEach(() => {
    jest.useRealTimers();
    if (configDirBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configDirBefore;
    const logged = JSON.stringify(Object.values(mockLogger).flatMap((log) => log.mock.calls));
    expect(logged).not.toMatch(/secret|\/configured|\/launched/);
    jest.clearAllMocks();
    sqlite.close();
  });

  describe('for a launched Claude session', () => {
    beforeEach(async () => {
      await insertSession('session-1', TMUX);
      launched.set('session-1', { binPath: '/launched/claude', env: {} });
    });

    it.each<[string, CannedResponse, object]>([
      ...[
        'permission prompt',
        'input needed',
        'sandbox request',
        'worker request',
        'dialog open',
      ].map((kind): [string, CannedResponse, object] => [
        kind,
        prints(entry({ waitingFor: kind })),
        waiting(kind),
      ]),
      ['a new reason', prints(entry({ waitingFor: 'moon phase' })), waiting('other')],
      ['no reason', prints(entry({ waitingFor: undefined })), waiting('other')],
      ['idle', prints(entry({ status: 'idle', waitingFor: undefined })), CLEAR],
      [
        'busy',
        prints(entry({ status: 'busy', waitingFor: undefined })),
        { ...CLEAR, activity: 'busy' },
      ],
      ['a new status', prints(entry({ status: 'paused' })), UNKNOWN],
      ['no status', prints(entry({ status: undefined })), UNKNOWN],
      ['only another session that waits', prints(entry({ pid: PID + 1 })), UNKNOWN],
      [
        'another session that waits, and this one is idle',
        prints(entry({ pid: PID + 1 }), entry({ status: 'idle' })),
        CLEAR,
      ],
      [
        'entries without a process',
        prints(null, entry({ pid: undefined }), entry({ status: 'busy' })),
        { ...CLEAR, activity: 'busy' },
      ],
      ['two entries of the process', prints(entry(), entry({ status: 'idle' })), UNKNOWN],
      ['an empty list', prints(), UNKNOWN],
      ['an object', { type: 'success', stdout: JSON.stringify(entry()) }, UNKNOWN],
      ['wrong JSON', { type: 'success', stdout: '[{"cwd": secret-folder' }, UNKNOWN],
      [
        'an exit code that is not 0',
        { type: 'failure', exitCode: 1, stdout: JSON.stringify([entry()]) },
        UNKNOWN,
      ],
      ['a program that does not start', { type: 'failed-start' }, UNKNOWN],
    ])('reads %s', async (_name, response, expected) => {
      executor.enqueueResponse(response);
      await expect(read()).resolves.toEqual(expected);
      expect(executor.calls.map(({ argv }) => argv)).toEqual([
        ['/launched/claude', 'agents', '--json'],
      ]);
    });

    it('kills a program that needs longer than the limit and does not try again', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const hanging = new HangingExecutor();
      const state = service(hanging).read({ name: TMUX }, PID);
      while (hanging.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(PROVIDER_PROMPT_TIMEOUT_MS - 1);
      expect(hanging.killed).toBe(false);
      jest.advanceTimersByTime(1);
      await expect(state).resolves.toEqual(UNKNOWN);
      expect([hanging.killed, hanging.calls.length]).toEqual([true, 1]);
    });

    it('ends at once when the caller aborts, and starts nothing after an abort', async () => {
      const hanging = new HangingExecutor();
      const caller = new AbortController();
      const state = service(hanging).read({ name: TMUX }, PID, caller.signal);
      while (hanging.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      caller.abort();
      await expect(state).resolves.toEqual(UNKNOWN);
      expect(hanging.killed).toBe(true);

      await expect(service(hanging).read({ name: TMUX }, PID, caller.signal)).resolves.toEqual(
        UNKNOWN,
      );
      expect(hanging.calls).toHaveLength(1);
    });

    it('asks each session in its own config directory', async () => {
      const { projectId, providerConfigId } = await storage.getAgent(agentId);
      const second = await storage.createAgent({
        projectId,
        profileId,
        providerConfigId,
        name: 'second',
        description: null,
      });
      await insertSession('session-2', 'second', { owner: second.id });
      launched.set('session-2', {
        binPath: '/launched/claude',
        env: { CLAUDE_CONFIG_DIR: '/secret-folder/work', CLAUDECODE: '1' },
      });
      await service().read({ name: 'second' }, PID);
      await read();
      expect(executor.calls.map(({ env }) => env?.CLAUDE_CONFIG_DIR)).toEqual([
        '/secret-folder/work',
        undefined,
      ]);
      expect(executor.calls[0].env).not.toHaveProperty('CLAUDECODE');
    });
  });

  describe('after a restart of DevChain', () => {
    it('uses the present configuration, also for an account without usage data', async () => {
      await insertSession('session-1', TMUX);
      await configure('claude', { CLAUDE_CONFIG_DIR: '/secret-folder', ANTHROPIC_API_KEY: 'k' });
      executor.enqueueResponse(prints(entry()));

      await expect(read()).resolves.toEqual(waiting('permission prompt'));
      expect(executor.calls[0]).toMatchObject({
        argv: ['/configured/claude', 'agents', '--json'],
        env: { CLAUDE_CONFIG_DIR: '/secret-folder' },
      });
    });

    it.each<[string, () => unknown]>([
      ['the agent changed to another provider', () => configure('codex')],
      ['the provider has no binary', () => sqlite.exec('UPDATE providers SET bin_path = NULL')],
      [
        'the configuration cannot be read',
        () =>
          jest
            .spyOn(storage, 'listProfileProviderConfigsByProfile')
            .mockRejectedValue(new Error('/secret-folder')),
      ],
      [
        'the profile has no configuration',
        () => jest.spyOn(storage, 'listProfileProviderConfigsByProfile').mockResolvedValue([]),
      ],
    ])('starts nothing when %s', async (_name, change) => {
      await insertSession('session-1', TMUX);
      await configure('claude');
      await change();
      await expect(read()).resolves.toEqual(UNKNOWN);
      expect(executor.calls).toEqual([]);
    });
  });

  it('finds only its own Copilot log before discovery and keeps a permission after a failed tmux read', async () => {
    const directory = mkdtempDisposableSync(join(tmpdir(), 'copilot-home-'));
    const previous = process.env.HOME;
    const store = new PendingAskUserQuestionService(rows);
    const logs = new SessionLogPromptsService(rows, executor, store);
    try {
      process.env.HOME = directory.path;
      const sessionId = randomUUID();
      await insertSession(sessionId, TMUX, { providerName: 'copilot' });
      const port = new ProviderPromptService(
        executor,
        rows,
        launched,
        new ProviderUsageAccountsService(storage),
        store,
        logs,
      );
      const identity = () =>
        executor.enqueueResponse({ type: 'success', stdout: `1 $1 1 %42 1234 ${TMUX}` });
      const write = (id: string) => {
        const root = join(directory.path, '.copilot', 'session-state', id);
        mkdirSync(root, { recursive: true });
        writeFileSync(
          join(root, 'events.jsonl'),
          [
            { type: 'session.start', data: { sessionId: id } },
            {
              type: 'permission.requested',
              timestamp: '2026-01-02T00:00:00Z',
              data: {
                requestId: 'private',
                permissionRequest: { kind: 'shell', fullCommandText: 'secret' },
              },
            },
          ]
            .map((event) => JSON.stringify(event))
            .join('\n') + '\n',
        );
      };
      write(randomUUID());
      expect(await port.read({ name: TMUX }, PID)).toEqual({ kind: 'unknown', fromScreen: true });
      const root = join(directory.path, '.copilot', 'session-state', sessionId);
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(root, 'events.jsonl'),
        JSON.stringify({ type: 'session.start', data: { sessionId } }) + '\n',
      );
      expect(await port.read({ name: TMUX }, PID)).toEqual({
        kind: 'unknown',
        fromScreen: true,
        logComplete: true,
      });
      write(sessionId);
      expect(executor.calls).toEqual([]);
      identity();
      const state = await port.read({ name: TMUX }, PID);
      expect(state).toMatchObject({
        kind: 'waiting',
        prompt: 'permission prompt',
        fromScreen: true,
      });
      expect(JSON.stringify(state)).not.toMatch(/secret|private/);
      executor.enqueueResponse({ type: 'failure', exitCode: 1 });
      expect(state).toMatchObject({ logComplete: true });
      expect(await port.read({ name: TMUX }, PID)).toEqual({ ...state, logComplete: false });
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      logs.onModuleDestroy();
      directory.remove();
    }
  });

  it.each(['opencode', 'agy', 'other'])('starts nothing for a %s session', async (providerName) => {
    await insertSession('session-1', TMUX, { providerName });
    launched.set('session-1', { binPath: `/launched/${providerName}`, env: {} });
    await expect(read()).resolves.toEqual(
      providerName === 'opencode' || providerName === 'agy'
        ? { ...UNKNOWN, fromScreen: true }
        : UNKNOWN,
    );
    expect(executor.calls).toEqual([]);
  });

  describe('for a Codex session', () => {
    const screen = (row: string) =>
      `0 1 80 24 0 0000 0 [0] 1 $1 1 %42 1234 ${TMUX}\n\n${row}\n  2. No\n\n`;

    beforeEach(() => insertSession('session-1', TMUX, { providerName: 'codex' }));

    it.each<[string, CannedResponse, object]>([
      ['a menu', { type: 'success', stdout: screen('› 1. Yes') }, waiting('other')],
      ['another layout', { type: 'success', stdout: screen('> 1. Yes') }, UNKNOWN],
      ['an answer without a screen', { type: 'success', stdout: 'secret' }, UNKNOWN],
      ['a tmux that fails', { type: 'failure', exitCode: 1 }, UNKNOWN],
      ['a tmux that does not start', { type: 'failed-start' }, UNKNOWN],
    ])('reads the screen one time: %s', async (_name, response, expected) => {
      executor.enqueueResponse(response);
      // The foreground program could not be read.
      await expect(service().read({ name: TMUX }, undefined)).resolves.toEqual({
        ...expected,
        fromScreen: true,
      });
      expect(executor.calls.map(({ argv }) => argv.slice(0, 2))).toEqual([
        ['tmux', 'display-message'],
      ]);
    });

    it('still says that a reading over the limit was one of the screen', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const hanging = new HangingExecutor();
      const state = service(hanging).read({ name: TMUX }, PID);
      jest.advanceTimersByTime(PROVIDER_PROMPT_TIMEOUT_MS);
      await expect(state).resolves.toEqual({ ...UNKNOWN, fromScreen: true });
      expect([hanging.killed, hanging.calls.length]).toEqual([true, 1]);
    });
  });

  it('finds, closes and reports the question of the session in the terminal', async () => {
    await insertSession('session-1', TMUX, { providerName: 'codex' });
    const questions = new PendingAskUserQuestionService();
    const accounts = new ProviderUsageAccountsService(storage);
    const prompt = new ProviderPromptService(executor, rows, launched, accounts, questions);
    const ended: string[] = [];
    prompt.watchQuestionEnds((name) => ended.push(name));
    const target = { name: TMUX };
    expect(prompt.findOpenQuestion(target)).toBeUndefined();
    questions.set({
      projectId: 'project-1',
      agentId,
      sessionId: 'session-1',
      claudeSessionId: 'claude',
      toolUseId: 'question-1',
      questions: [],
      now: 1000,
    });
    // Its details expired long ago.
    const question = prompt.findOpenQuestion(target)!;
    expect(question).toEqual({ id: 'question-1', expiresAt: expect.any(Number) });
    expect(prompt.findOpenQuestion({ name: 'second' })).toBeUndefined();

    prompt.closeQuestion(target, { ...question, id: 'question-0' });
    expect(prompt.findOpenQuestion(target)).toBeDefined();
    prompt.closeQuestion(target, question);
    expect(prompt.findOpenQuestion(target)).toBeUndefined();
    expect(ended).toEqual([TMUX]);
  });

  it('gives no alert for a permission behind another dialog, but keeps its hold', async () => {
    await insertSession('session-1', TMUX);
    const questions = new PendingAskUserQuestionService(rows);
    const accounts = new ProviderUsageAccountsService(storage);
    const prompt = new ProviderPromptService(executor, rows, launched, accounts, questions);
    const permission = { kind: 'waiting', prompt: 'permission prompt' } as const;
    const dialog = { kind: 'waiting', prompt: 'input needed' } as const;
    const target = { name: TMUX };
    const { requestId } = questions.requestPermission({
      sessionId: 'session-1',
      subagent: null,
      tool: 'Bash',
      firedAtMs: Date.now() - 5000,
    })!;
    const now = performance.now();
    prompt.observePermissions(target, permission, now - 2);
    questions.openPermission('session-1', requestId);
    const due = () => questions.confirmedPermissions('session-1');
    prompt.observePermissions(target, dialog, now - 3);
    expect(due()).toEqual([requestId]);
    prompt.observePermissions(target, dialog, now - 1);
    expect(due()).toEqual([]);
    expect(prompt.permissionMarks(target)).toEqual([{ requestId, requests: 1 }]);
    prompt.observePermissions(target, permission, now);
    expect(due()).toEqual([requestId]);
  });

  it('starts nothing for a terminal without a running session', async () => {
    await insertSession('session-1', TMUX);
    launched.set('session-1', { binPath: '/launched/claude', env: {} });
    rows.stopSession('session-1', '2026-12-25T13:00:00.000Z', null);
    await expect(read()).resolves.toEqual(UNKNOWN);
    expect(executor.calls).toEqual([]);
  });
});
