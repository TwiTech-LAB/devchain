/**
 * SessionLaunchPipeline — real mock-backed tests.
 *
 * Scenarios 1-4: Happy path, preflight failure, tmux create failure,
 * and typeCommand (paste) failure.
 */

// ── Module-level mocks (must precede imports) ──────────────────────────

jest.mock('../../../storage/db/sqlite-raw', () => ({
  getRawSqliteClient: (db: { session: { client: unknown } }) => db.session.client,
}));

jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => mockLogger,
}));

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

jest.mock('../../../../common/config/env.config', () => ({
  getEnvConfig: () => ({ HOST: '127.0.0.1', PORT: 3000 }),
}));

// Keep filesystem scheduling outside tests that drive prompt timing with a fake clock.
jest.mock('../../../providers/services/provider-cli-version-probe.service', () => ({
  ...jest.requireActual('../../../providers/services/provider-cli-version-probe.service'),
  resolveExecutableEntry: async (entry: string) => entry,
}));

jest.mock('@devchain/shared', () => ({
  ...jest.requireActual('@devchain/shared'),
  HostResolver: {
    buildInternalBaseUrl: () => 'http://127.0.0.1:3000',
  },
}));

jest.mock('../../../providers/adapters/capabilities', () => ({
  ...jest.requireActual('../../../providers/adapters/capabilities'),
  isAutoCompactCapable: jest.fn(() => false),
  isHookCapable: jest.fn(() => false),
  isProjectProvisioningCapable: jest.fn(() => false),
}));

jest.mock('../../utils/tmux-naming.util', () => ({
  buildTmuxSessionName: (...args: string[]) => `tmux-${args.join('-')}`,
}));

// ── Imports ────────────────────────────────────────────────────────────

import { readFileSync } from 'node:fs';
import { createTrackCheckoutFixture } from '../../../../../test/factories/track';
import { NotFoundError } from '../../../../common/errors/error-types';
import {
  createLaunchPipelineHarness,
  fakeAgent,
  fakeProfile,
  fakeProfileProviderConfig,
  fakeProject,
  fakeProvider,
} from './__test-utils__/pipeline-harness';
import {
  isHookCapable,
  isProjectProvisioningCapable,
} from '../../../providers/adapters/capabilities';
import type { PreparedForkLaunch } from './prepared-fork-launch';
import type { SessionDetailDto } from '../../dtos/sessions.dto';
import { createHash } from 'crypto';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ClaudeLaunchSettingsMaterializerService } from '../../../runtime-context-capture/claude-launch-settings-materializer.service';
import { CliForegroundExecutor } from '../../../terminal/services/process-executor/fake-process-executor';
import { HumanPromptStateService } from '../../../terminal/services/human-prompt-state.service';
import { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import {
  ShellForegroundError,
  InterruptedPasteError,
  PromptHeldError,
  ForegroundUnavailableError,
} from '../../../terminal/services/terminal-io/delivery';
import { vaultInstructionBlock } from '../../../vault/vault-instructions';

const SHIPPED_INITIAL_PROMPT = readFileSync(
  join(__dirname, '../../../../../templates-src/teams-dev/prompts/011-initialize-agent.md'),
  'utf8',
);

const mockIsProjectProvisioningCapable = isProjectProvisioningCapable as unknown as jest.Mock;

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Helper that runs the promise while advancing fake timers so the
 * 7-second MIN_LAUNCH_DELAY_MS inside pasteInitialPrompt resolves.
 */
async function runWithTimers<T>(promiseFn: () => Promise<T>): Promise<T> {
  const promise = promiseFn();
  // Keep flushing timers until the promise settles
  for (let i = 0; i < 50; i++) {
    jest.advanceTimersByTime(1000);
    // Yield microtasks so the awaiting code can resume
    await Promise.resolve();
  }
  return promise;
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('SessionLaunchPipeline', () => {
  const trackCheckout = createTrackCheckoutFixture();
  afterEach(trackCheckout.cleanup);

  const launchDto = {
    projectId: 'project-1',
    agentId: 'agent-1',
    epicId: 'epic-1',
  };

  const admit = () => undefined;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts the provider and installs hooks in the track checkout', async () => {
    const checkout = await trackCheckout.create();
    const { pipeline, mocks } = createLaunchPipelineHarness();
    const trackId = 'track-1';
    mocks.storage.getAgent.mockResolvedValue(fakeAgent({ trackId }));
    mocks.storage.getTrack.mockResolvedValue({
      id: trackId,
      projectId: launchDto.projectId,
      status: 'active',
    });
    mocks.storage.listWorktrees.mockResolvedValue([{ trackId, path: checkout }]);
    jest.mocked(isHookCapable).mockReturnValueOnce(true);
    mockIsProjectProvisioningCapable.mockReturnValueOnce(true);
    const promptReady = new Promise<void>((ready) =>
      mocks.terminalIO.waitForOutput.mockImplementationOnce(async () => ready()),
    );

    const launching = pipeline.launch(launchDto, admit);
    await Promise.race([promptReady, launching]);
    await jest.advanceTimersByTimeAsync(7000);
    await expect(launching).resolves.toMatchObject({ project: { rootPath: checkout } });
    expect(mocks.preflightService.runChecks).toHaveBeenCalledWith(
      checkout,
      expect.objectContaining({ session: expect.any(Object) }),
    );
    expect(mocks.mcpEnsureService.ensureProjectProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'provider-1' }),
      checkout,
      expect.objectContaining({ env: expect.any(Object) }),
    );
    expect(mocks.hooksConfigService.ensureHooksConfig).toHaveBeenCalledWith(checkout);
    expect(mocks.terminalIO.createEmptySession).toHaveBeenCalledWith(expect.any(String), {
      cwd: checkout,
    });
    expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
      expect.objectContaining({ projectRootPath: checkout }),
    );
  });

  it('returns the track checkout for a session already running', async () => {
    const checkout = await trackCheckout.create();
    const { pipeline, mocks } = createLaunchPipelineHarness();
    const trackId = 'track-1';
    mocks.storage.getAgent.mockResolvedValue(fakeAgent({ trackId }));
    mocks.storage.getTrack.mockResolvedValue({
      id: trackId,
      projectId: launchDto.projectId,
      status: 'active',
    });
    mocks.storage.listWorktrees.mockResolvedValue([{ trackId, path: checkout }]);
    mocks.sqliteMock.defaultStmt.all.mockReturnValue([
      {
        id: 'existing',
        agent_id: launchDto.agentId,
        tmux_session_id: 'running-tmux',
        status: 'running',
      },
    ]);
    mocks.terminalIO.checkSession.mockResolvedValue('alive');

    await expect(pipeline.launch(launchDto, admit)).resolves.toMatchObject({
      id: 'existing',
      project: { rootPath: checkout },
    });
    expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();
  });

  it.each([
    ['active', 'TRACK_CHECKOUT_MISSING'],
    ['removing', 'TRACK_NOT_ACTIVE'],
  ])('refuses launch for a %s track with no checkout', async (status, code) => {
    const { pipeline, mocks } = createLaunchPipelineHarness();
    const trackId = 'track-1';
    mocks.storage.getAgent.mockResolvedValue(fakeAgent({ trackId }));
    mocks.storage.getTrack.mockResolvedValue({
      id: trackId,
      projectId: launchDto.projectId,
      status,
    });

    await expect(pipeline.launch(launchDto, admit)).rejects.toMatchObject({ code });
    expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();
  });

  it('refuses an unregistered track folder before writing provider files or hooks', async () => {
    const checkout = await mkdtemp(join(tmpdir(), 'devchain-stray-track-'));
    try {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const trackId = 'track-1';
      mocks.storage.getAgent.mockResolvedValue(fakeAgent({ trackId }));
      mocks.storage.getTrack.mockResolvedValue({
        id: trackId,
        projectId: launchDto.projectId,
        status: 'active',
      });
      mocks.storage.listWorktrees.mockResolvedValue([{ trackId, path: checkout }]);
      mocks.providerRuntimePreparation.createPlan.mockRejectedValueOnce(
        new Error('Launch reached runtime preparation with a stray checkout'),
      );

      await expect(pipeline.launch(launchDto, admit)).rejects.toMatchObject({
        code: 'TRACK_CHECKOUT_MISSING',
      });
      expect(mocks.providerRuntimePreparation.createPlan).not.toHaveBeenCalled();
      expect(mocks.mcpEnsureService.ensureProjectProvisioning).not.toHaveBeenCalled();
      expect(mocks.hooksConfigService.ensureHooksConfig).not.toHaveBeenCalled();
      expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  });

  it('rejects an agent from another project before reading the launch target', async () => {
    const { pipeline, mocks } = createLaunchPipelineHarness();
    mocks.storage.getAgent.mockResolvedValue(
      fakeAgent({ projectId: 'other-project', disabled: true }),
    );

    await expect(pipeline.launch(launchDto, admit)).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
      details: {
        code: 'AGENT_PROJECT_MISMATCH',
        agentId: launchDto.agentId,
        projectId: launchDto.projectId,
      },
    });
    expect(mocks.storage.getProject).not.toHaveBeenCalled();
  });

  it('refuses an explicit missing epic before reading the provider config', async () => {
    const { pipeline, mocks } = createLaunchPipelineHarness();
    const missing = new NotFoundError('Epic', launchDto.epicId);
    mocks.storage.getEpic.mockRejectedValue(missing);

    await expect(pipeline.launch(launchDto, admit)).rejects.toBe(missing);
    expect(mocks.storage.listProfileProviderConfigsByProfile).not.toHaveBeenCalled();
  });

  const binding = { providerSessionId: 'child-native-id', transcriptPath: '/test/child.jsonl' };

  function setupPreparedFork() {
    const { pipeline, mocks } = createLaunchPipelineHarness();
    const discard = jest.fn().mockResolvedValue(undefined);
    const prepared: PreparedForkLaunch = {
      sessionId: 'child',
      tmuxSessionName: 'bound-tmux',
      startedAt: '2026-01-01T00:00:00Z',
      agent: { ...fakeAgent(), disabled: false, isProjectOwner: false },
      project: { ...fakeProject(), workspaceId: 'workspace-1' },
      provider: fakeProvider(),
      adapter: mocks.adapter,
      plan: {
        fork: binding,
        discardUnboundTranscript: discard,
      } as unknown as PreparedForkLaunch['plan'],
    };
    return { pipeline, mocks, prepared, discard };
  }

  // The pipeline's wiring is observable at the terminal and event boundaries.
  it('starts the bound fork without a prompt and publishes the four launch events in order', async () => {
    const { pipeline, mocks, prepared, discard } = setupPreparedFork();
    const { typeCommand, waitForOutput, deliver, deliverImmediate, checkSession } =
      mocks.terminalIO;
    const { afterCommand } = mocks.preparedProviderRuntime;
    const { publish } = mocks.eventsService;

    const launched: SessionDetailDto = await pipeline.launchPreparedFork(prepared);

    expect(launched).toMatchObject({ id: prepared.sessionId, ...binding });
    expect(checkSession).not.toHaveBeenCalled();
    expect(mocks.storage.getInitialSessionPrompt).not.toHaveBeenCalled();
    expect(mocks.vaultLaunch.hasAccess).not.toHaveBeenCalled();
    expect(waitForOutput).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(deliverImmediate).not.toHaveBeenCalled();
    expect(typeCommand).toHaveBeenCalledWith(
      { name: prepared.tmuxSessionName },
      mocks.preparedProviderRuntime.typedArgs,
    );
    expect(afterCommand).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls.map(([event]) => event)).toEqual([
      'session.starting',
      'session.started',
      'session.transcript.discovered',
      'session.presence.changed',
    ]);
    expect(publish).toHaveBeenCalledWith(
      'session.transcript.discovered',
      expect.objectContaining({ ...binding, sessionId: prepared.sessionId }),
    );
    expect(publish.mock.invocationCallOrder[0]).toBeLessThan(
      typeCommand.mock.invocationCallOrder[0],
    );
    expect(typeCommand.mock.invocationCallOrder[0]).toBeLessThan(
      afterCommand.mock.invocationCallOrder[0],
    );
    expect(afterCommand.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[1],
    );
    expect(discard).not.toHaveBeenCalled();
  });

  // A failed command exercises all registered cleanup callbacks without a tmux process.
  it('cleans up a failed prepared fork in reverse start order and preserves its copy', async () => {
    const { pipeline, mocks, prepared, discard } = setupPreparedFork();
    const error = new Error('typing failed');
    mocks.terminalIO.typeCommand.mockRejectedValueOnce(error);
    const markFailed = jest.spyOn(mocks.sessionRows, 'markLaunchFailed');

    await expect(pipeline.launchPreparedFork(prepared)).rejects.toBe(error);

    const cleanups = [
      mocks.terminalSessionRegistry.dispose,
      mocks.terminalIO.destroyExpectedSession,
      mocks.preparedProviderRuntime.rollback,
      markFailed,
    ];
    for (const cleanup of cleanups) expect(cleanup).toHaveBeenCalledTimes(1);
    const callOrder = cleanups.map((cleanup) => cleanup.mock.invocationCallOrder[0]);
    expect(callOrder).toEqual([...callOrder].sort((a, b) => a - b));
    expect(markFailed).toHaveBeenCalledWith(prepared.sessionId, expect.any(String));
    expect(discard).not.toHaveBeenCalled();
  });

  // Pipeline coverage keeps artifact orchestration and Claude filesystem cleanup real to catch orphan leaks.
  it('releases orphaned Claude files and launches successfully when Codex cleanup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devchain-orphan-cleanup-'));
    try {
      const orphanId = 'orphaned-session';
      const key = createHash('sha256').update(orphanId, 'utf8').digest('hex');
      const locatorPath = join(root, 'sessions', `${key}.json`);
      const counterPath = join(root, 'sessions', `${key}.sequence`);
      const lockPath = join(root, 'sessions', `${key}.lock`);
      await mkdir(lockPath, { recursive: true });
      await writeFile(locatorPath, '{}');
      await writeFile(counterPath, '1');
      const claudeOwner = new ClaudeLaunchSettingsMaterializerService(root);
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const stopOrphan = jest.fn();
      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT') && sql.includes("status = 'running'")) {
          return {
            all: jest
              .fn()
              .mockReturnValue([{ id: orphanId, tmux_session_id: 'dead-tmux', status: 'running' }]),
            get: jest.fn(),
          };
        }
        if (sql.includes("SET status = 'stopped'")) return { run: stopOrphan };
        return { run: jest.fn(), get: jest.fn(), all: jest.fn().mockReturnValue([]) };
      });
      mocks.claudeLaunchSettings.cleanupSessionSync.mockImplementation((sessionId: string) => {
        claudeOwner.cleanupSessionSync(sessionId);
      });
      mocks.codexPluginProfiles.cleanupSession.mockRejectedValue(new Error('cleanup failed'));

      const launched = await runWithTimers<SessionDetailDto>(() =>
        pipeline.launch(launchDto, admit),
      );

      expect(launched.status).toBe('running');
      expect(stopOrphan).toHaveBeenCalledWith(expect.any(String), expect.any(String), orphanId);
      for (const path of [locatorPath, counterPath, lockPath]) {
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { sessionId: orphanId, errorCode: 'CODEX_PROFILE_CLEANUP_FAILED' },
        'Failed to clean Codex profile lifecycle after session termination',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Scenario 1: Happy path
  describe('Scenario 1: happy path — all deps succeed', () => {
    it('emits session.started and inserts a DB row', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      // Ensure no existing running sessions
      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT') && sql.includes("status = 'running'")) {
          return {
            run: jest.fn(),
            get: jest.fn().mockReturnValue(undefined),
            all: jest.fn().mockReturnValue([]),
          };
        }
        // INSERT / UPDATE
        return { run: jest.fn().mockReturnValue({ changes: 1 }), get: jest.fn(), all: jest.fn() };
      });

      const result = await runWithTimers(() => pipeline.launch(launchDto, admit));

      // session.started event published
      expect(mocks.eventsService.publish).toHaveBeenCalledWith('session.started', {
        sessionId: expect.any(String),
        projectId: 'project-1',
        epicId: 'epic-1',
        agentId: 'agent-1',
        tmuxSessionName: expect.any(String),
      });

      // DB insert happened (prepare was called with INSERT)
      const insertCalls = mocks.sqliteMock.prepare.mock.calls.filter(([sql]: [string]) =>
        sql.includes('INSERT INTO sessions'),
      );
      expect(insertCalls.length).toBeGreaterThanOrEqual(1);

      // Returns a well-formed session detail
      expect(result).toEqual(
        expect.objectContaining({
          agentId: 'agent-1',
          status: 'running',
        }),
      );
    });

    // Layer: pipeline unit test with mocked terminal/event edges; this is the
    // cheapest layer that observes the launch-prompt and event call ordering.
    it('publishes session.started after prompt handling and before online presence', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello agent' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      const publishNames = mocks.eventsService.publish.mock.calls.map(([name]) => name);
      const startedIndex = publishNames.indexOf('session.started');
      const presenceIndex = publishNames.indexOf('session.presence.changed');

      expect(mocks.terminalIO.deliver).toHaveBeenCalled();
      expect(mocks.terminalIO.deliver.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.eventsService.publish.mock.invocationCallOrder[startedIndex],
      );
      expect(mocks.eventsService.publish.mock.invocationCallOrder[startedIndex]).toBeLessThan(
        mocks.eventsService.publish.mock.invocationCallOrder[presenceIndex],
      );
    });

    it('publishes session.starting before the provider command is typed', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello agent' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      const publishNames = mocks.eventsService.publish.mock.calls.map(([name]) => name);
      const startingIndex = publishNames.indexOf('session.starting');
      const startedIndex = publishNames.indexOf('session.started');

      expect(startingIndex).toBeGreaterThanOrEqual(0);
      expect(mocks.eventsService.publish).toHaveBeenCalledWith('session.starting', {
        sessionId: expect.any(String),
        projectId: 'project-1',
        agentId: 'agent-1',
      });
      // The whole point of this event: it must land BEFORE the CLI is launched, because
      // session.started only follows provider output plus the minimum launch delay and so
      // arrives seconds after the agent is visibly running.
      expect(mocks.eventsService.publish.mock.invocationCallOrder[startingIndex]).toBeLessThan(
        mocks.terminalIO.typeCommand.mock.invocationCallOrder[0],
      );
      expect(mocks.eventsService.publish.mock.invocationCallOrder[startingIndex]).toBeLessThan(
        mocks.eventsService.publish.mock.invocationCallOrder[startedIndex],
      );
    });

    it('threads the generated sessionId into provider runtime planning for mode:new', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT') && sql.includes("status = 'running'")) {
          return {
            run: jest.fn(),
            get: jest.fn().mockReturnValue(undefined),
            all: jest.fn().mockReturnValue([]),
          };
        }
        return { run: jest.fn().mockReturnValue({ changes: 1 }), get: jest.fn(), all: jest.fn() };
      });

      const result = await runWithTimers<SessionDetailDto>(() => pipeline.launch(launchDto, admit));

      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'new', sessionId: result.id }),
      );
    });

    it('plans before insert and materializes after insert but before tmux creation', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const startLaunch = jest.spyOn(mocks.runtimeStarter, 'startLaunch');
      const insertRun = jest.fn().mockReturnValue({ changes: 1 });
      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT') && sql.includes("status = 'running'")) {
          return { run: jest.fn(), get: jest.fn(), all: jest.fn().mockReturnValue([]) };
        }
        if (sql.includes('INSERT INTO sessions')) {
          return { run: insertRun, get: jest.fn(), all: jest.fn() };
        }
        return { run: jest.fn(), get: jest.fn(), all: jest.fn() };
      });

      const result = await runWithTimers<SessionDetailDto>(() => pipeline.launch(launchDto, admit));

      expect(startLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: result.id, plan: mocks.providerRuntimePlan }),
        expect.anything(),
      );

      expect(mocks.providerRuntimePreparation.createPlan.mock.invocationCallOrder[0]).toBeLessThan(
        insertRun.mock.invocationCallOrder[0],
      );
      expect(insertRun.mock.invocationCallOrder[0]).toBeLessThan(
        startLaunch.mock.invocationCallOrder[0],
      );
      expect(mocks.providerRuntimePreparation.materialize.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.terminalIO.createEmptySession.mock.invocationCallOrder[0],
      );
    });

    it('runs provider readiness after typeCommand and before output wait and success publication', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      const startedCall = mocks.eventsService.publish.mock.calls.findIndex(
        ([event]: [string]) => event === 'session.started',
      );
      expect(mocks.terminalIO.typeCommand.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.preparedProviderRuntime.afterCommand.mock.invocationCallOrder[0],
      );
      expect(mocks.preparedProviderRuntime.afterCommand.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.terminalIO.waitForOutput.mock.invocationCallOrder[0],
      );
      expect(mocks.preparedProviderRuntime.afterCommand.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.eventsService.publish.mock.invocationCallOrder[startedCall],
      );
    });
  });

  // Scenario 2: Provider verify fails
  describe('Scenario 2: preflight fails — no DB insert, no tmux create', () => {
    it('throws, never inserts a DB row, never creates tmux', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      // Make preflight fail
      mocks.preflightService.runChecks.mockResolvedValue({
        overall: 'fail',
        checks: [{ name: 'tmux', status: 'fail', message: 'tmux not found' }],
        providers: [],
      });

      // No existing running sessions
      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT') && sql.includes("status = 'running'")) {
          return { run: jest.fn(), get: jest.fn(), all: jest.fn().mockReturnValue([]) };
        }
        return { run: jest.fn().mockReturnValue({ changes: 1 }), get: jest.fn(), all: jest.fn() };
      });

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'Preflight checks failed',
      );

      // No INSERT call
      const insertCalls = mocks.sqliteMock.prepare.mock.calls.filter(([sql]: [string]) =>
        sql.includes('INSERT INTO sessions'),
      );
      expect(insertCalls).toHaveLength(0);

      // No tmux creation
      expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();

      // No session.started event
      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });

    it('creates no durable row, tmux session, or success event when planning fails', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.providerRuntimePreparation.createPlan.mockRejectedValue(new Error('planning failed'));

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'planning failed',
      );

      expect(
        mocks.sqliteMock.prepare.mock.calls.some(([sql]: [string]) =>
          sql.includes('INSERT INTO sessions'),
        ),
      ).toBe(false);
      expect(mocks.providerRuntimePreparation.materialize).not.toHaveBeenCalled();
      expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();
      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });
  });

  describe('Vault grants', () => {
    it('counts grants from the agent profile family and starts with no Vault value', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getAgentProfile.mockResolvedValue(fakeProfile({ familySlug: 'coder' }));
      mocks.vaultLaunch.hasAccess.mockResolvedValue(true);
      mocks.vaultLaunch.grantedEntryCount.mockResolvedValue(2);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.vaultLaunch.grantedEntryCount).toHaveBeenCalledWith('project-1', 'coder');
      const [planInput] = mocks.providerRuntimePreparation.createPlan.mock.calls[0];
      expect(Object.keys(planInput).filter((key) => /vault/i.test(key))).toEqual([]);
      expect(mocks.eventsService.publish).toHaveBeenCalledWith(
        'session.started',
        expect.objectContaining({ agentId: 'agent-1' }),
      );
    });
  });

  // Scenario 3: Tmux create fails after DB write
  describe('Scenario 3: tmux create fails after DB write — DB row updated to failed', () => {
    it('updates DB row to failed, no session.started', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      // Track what SQL is executed via run()
      const runCalls: { sql: string; args: unknown[] }[] = [];

      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        return {
          run: jest.fn((...args: unknown[]) => {
            runCalls.push({ sql, args });
            return { changes: 1 };
          }),
          get: jest.fn().mockReturnValue(undefined),
          all: jest.fn().mockReturnValue([]),
        };
      });

      // Make tmux creation fail
      mocks.terminalIO.createEmptySession.mockRejectedValue(new Error('tmux: server not found'));

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'tmux: server not found',
      );

      // An INSERT should have happened (session row created before tmux)
      const inserts = runCalls.filter((c) => c.sql.includes('INSERT INTO sessions'));
      expect(inserts.length).toBeGreaterThanOrEqual(1);

      // Compensator should have run UPDATE to 'failed'
      const failUpdates = runCalls.filter(
        (c) => c.sql.includes('UPDATE sessions') && c.args.includes('failed'),
      );
      expect(failUpdates.length).toBeGreaterThanOrEqual(1);

      // session.started not emitted
      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });

    it('runs the prepared provider-runtime rollback when tmux creation fails', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.terminalIO.createEmptySession.mockRejectedValue(new Error('tmux failed'));

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'tmux failed',
      );

      expect(mocks.preparedProviderRuntime.rollback).toHaveBeenCalledTimes(1);
    });

    it('marks the row failed without creating tmux when materialization fails', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const runCalls: { sql: string; args: unknown[] }[] = [];
      mocks.sqliteMock.prepare.mockImplementation((sql: string) => ({
        run: jest.fn((...args: unknown[]) => {
          runCalls.push({ sql, args });
          return { changes: 1 };
        }),
        get: jest.fn(),
        all: jest.fn().mockReturnValue([]),
      }));
      mocks.providerRuntimePreparation.materialize.mockRejectedValue(
        new Error('materialization failed'),
      );

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'materialization failed',
      );

      expect(runCalls.some(({ sql }) => sql.includes('INSERT INTO sessions'))).toBe(true);
      expect(
        runCalls.some(
          ({ sql, args }) => sql.includes('UPDATE sessions') && args.includes('failed'),
        ),
      ).toBe(true);
      expect(mocks.terminalIO.createEmptySession).not.toHaveBeenCalled();
      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });
  });

  // Additional: typeCommand fails after tmux created (phase 8 failure — valid coverage)
  describe('typeCommand fails after tmux created (phase 8)', () => {
    it('tmux destroyed via compensator, DB row marked failed', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      const runCalls: { sql: string; args: unknown[] }[] = [];

      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        return {
          run: jest.fn((...args: unknown[]) => {
            runCalls.push({ sql, args });
            return { changes: 1 };
          }),
          get: jest.fn().mockReturnValue(undefined),
          all: jest.fn().mockReturnValue([]),
        };
      });

      mocks.terminalIO.typeCommand.mockRejectedValue(
        new Error('send-keys failed: session not responsive'),
      );

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'send-keys failed',
      );

      expect(mocks.terminalIO.destroyExpectedSession).toHaveBeenCalledWith(expect.any(Object), {
        onUnknownError: 'retire',
      });

      const failUpdates = runCalls.filter(
        (c) => c.sql.includes('UPDATE sessions') && c.args.includes('failed'),
      );
      expect(failUpdates.length).toBeGreaterThanOrEqual(1);

      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });
  });

  // Scenario 4: deliver (initial prompt paste) fails after flipToRunning
  describe('Scenario 4: deliver (paste) fails after flipToRunning — R1 regression', () => {
    it('tmux destroyed, registry disposed, DB failed, no session.started', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();

      const runCalls: { sql: string; args: unknown[] }[] = [];

      mocks.sqliteMock.prepare.mockImplementation((sql: string) => {
        return {
          run: jest.fn((...args: unknown[]) => {
            runCalls.push({ sql, args });
            return { changes: 1 };
          }),
          get: jest.fn().mockReturnValue(undefined),
          all: jest.fn().mockReturnValue([]),
        };
      });

      // All phases succeed EXCEPT deliver (initial prompt paste)
      mocks.terminalIO.deliver.mockRejectedValue(new Error('paste confirmation timed out'));

      // Mock storage for initial prompt so deliver IS called
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({
        content: 'Hello agent',
      });

      await expect(runWithTimers(() => pipeline.launch(launchDto, admit))).rejects.toThrow(
        'paste confirmation timed out',
      );

      // tmux destroyed via createTmuxSession compensator
      expect(mocks.terminalIO.destroyExpectedSession).toHaveBeenCalledWith(expect.any(Object), {
        onUnknownError: 'retire',
      });

      // registry disposed via bindStreaming compensator
      expect(mocks.terminalSessionRegistry.dispose).toHaveBeenCalled();

      // DB row marked failed
      const failUpdates = runCalls.filter(
        (c) => c.sql.includes('UPDATE sessions') && c.args.includes('failed'),
      );
      expect(failUpdates.length).toBeGreaterThanOrEqual(1);

      // session.started NOT emitted
      expect(mocks.eventsService.publish).not.toHaveBeenCalledWith(
        'session.started',
        expect.anything(),
      );
    });
  });

  // ── Regression tests: team-context rendering ─────────────────────────
  describe('renderAndPasteInitialPrompt — team-context rendering', () => {
    it.each([
      ['agent-1', 'LEAD', 'MEMBER'],
      ['other-agent', 'MEMBER', 'LEAD'],
    ])('renders %s team lead as %s', async (teamLeadAgentId, expected, excluded) => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({
        content: '{{#if is_team_lead}}LEAD{{else}}MEMBER{{/if}}',
      });
      mocks.teamsService.listTeamsByAgent.mockResolvedValue([
        {
          id: 't1',
          name: 'Backend',
          teamLeadAgentId,
          projectId: 'project-1',
          createdAt: '',
          updatedAt: '',
        },
      ]);

      await runWithTimers(() =>
        pipeline.launch({ projectId: 'project-1', agentId: 'agent-1', epicId: 'epic-1' }, admit),
      );

      expect(mocks.terminalIO.deliver).toHaveBeenCalled();
      const deliveredText = mocks.terminalIO.deliver.mock.calls[0][1] as string;
      expect(deliveredText).toContain(expected);
      expect(deliveredText).not.toContain(excluded);
    });

    it('C: null prompt guard — no IO performed', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue(null);

      await runWithTimers(() =>
        pipeline.launch({ projectId: 'project-1', agentId: 'agent-1', epicId: 'epic-1' }, admit),
      );

      expect(mocks.teamsService.listTeamsByAgent).not.toHaveBeenCalled();
      expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
    });

    it('D: team-lookup failure resilience — launch succeeds with empty team context', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({
        content: '{{#if is_team_lead}}LEAD{{else}}MEMBER{{/if}}',
      });
      mocks.teamsService.listTeamsByAgent.mockRejectedValue(new Error('DB connection lost'));

      await runWithTimers(() =>
        pipeline.launch({ projectId: 'project-1', agentId: 'agent-1', epicId: 'epic-1' }, admit),
      );

      expect(mocks.terminalIO.deliver).toHaveBeenCalled();
      const deliveredText = mocks.terminalIO.deliver.mock.calls[0][1] as string;
      expect(deliveredText).toContain('MEMBER');
      expect(deliveredText).not.toContain('LEAD');
    });

    it('E: variable substitution', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({
        content: 'agent={{agent_name}} project={{project_name}} session_short={{session_id_short}}',
      });

      await runWithTimers(() =>
        pipeline.launch({ projectId: 'project-1', agentId: 'agent-1', epicId: 'epic-1' }, admit),
      );

      expect(mocks.terminalIO.deliver).toHaveBeenCalled();
      const deliveredText = mocks.terminalIO.deliver.mock.calls[0][1] as string;
      expect(deliveredText).toContain('agent=test-agent');
      expect(deliveredText).toContain('project=TestProject');
      expect(deliveredText).toMatch(/session_short=[a-f0-9]{8}/);
    });

    it.each([
      ['with Vault access', true],
      ['without Vault access', false],
    ])(
      'F: pastes the shipped prompt %s, with the Vault block only then',
      async (_label, access) => {
        const { pipeline, mocks } = createLaunchPipelineHarness();
        mocks.storage.getAgentProfile.mockResolvedValue(fakeProfile({ familySlug: 'coder' }));
        mocks.storage.getInitialSessionPrompt.mockResolvedValue({
          content: SHIPPED_INITIAL_PROMPT,
        });
        mocks.vaultLaunch.hasAccess.mockResolvedValue(access);
        mocks.vaultLaunch.grantedEntryCount.mockResolvedValue(2);

        await runWithTimers(() =>
          pipeline.launch({ projectId: 'project-1', agentId: 'agent-1', epicId: 'epic-1' }, admit),
        );

        expect(mocks.vaultLaunch.hasAccess).toHaveBeenCalledWith('project-1', 'coder');
        expect(mocks.terminalIO.deliver).toHaveBeenCalledTimes(1);
        const deliveredText = mocks.terminalIO.deliver.mock.calls[0][1] as string;
        expect(deliveredText).toContain('Get your profile (devchain_get_agent_by_name)');
        if (access) {
          expect(deliveredText.endsWith(`\n\n${vaultInstructionBlock(2)}`)).toBe(true);
          expect(deliveredText).toContain('You have 2 granted Vault entries now.');
          expect(deliveredText.split('Never print a Vault value')).toHaveLength(2);
        } else {
          expect(deliveredText).not.toContain('Vault');
        }
      },
    );

    it.each([
      ['no configured prompt', null],
      ['a prompt that renders empty', { content: '  \n' }],
    ])('sends nothing for %s, also with Vault access', async (_label, prompt) => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue(prompt);
      mocks.vaultLaunch.hasAccess.mockResolvedValue(true);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
      expect(mocks.terminalIO.deliverImmediate).not.toHaveBeenCalled();
    });
  });

  // ── Opt-in initial-prompt seeding (initialPromptSeedMode) ────────────────
  // For adapters that declare `initialPromptSeedMode`, the prompt is rendered
  // BEFORE provider runtime planning and threaded into buildLaunchArgs (argv) or piped
  // post-launch (stdin) — and the fragile post-launch paste is SKIPPED. Default
  // adapters (no seed mode) keep the existing paste path unchanged.
  describe('initial-prompt seeding (opt-in initialPromptSeedMode)', () => {
    // The full pipeline is the cheapest layer that can detect rollback and session-status regressions.
    const shell = new ShellForegroundError('agent-pane');
    const unavailable = new ForegroundUnavailableError({
      kind: 'unavailable',
      step: 'ps',
      reason: 'timeout',
      elapsedMs: 2000,
    });
    it.each([
      [undefined, shell],
      ['stdin', shell],
      [undefined, unavailable],
      ['stdin', unavailable],
    ] as const)(
      'keeps the session and pane when the %s prompt is refused by %s',
      async (seedMode, refusal) => {
        const { pipeline, mocks } = createLaunchPipelineHarness();
        (mocks.adapter as { initialPromptSeedMode?: 'stdin' }).initialPromptSeedMode = seedMode;
        mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello agent' });
        const { run } = mocks.sqliteMock.defaultStmt;
        mocks.terminalIO.deliver.mockRejectedValue(refusal);
        mocks.terminalIO.deliverImmediate.mockRejectedValue(refusal);

        const result = await runWithTimers<SessionDetailDto>(() =>
          pipeline.launch(launchDto, admit),
        );

        expect(result.status).toBe('running');
        expect(mocks.terminalIO.destroyExpectedSession).not.toHaveBeenCalled();
        expect(mocks.terminalSessionRegistry.dispose).not.toHaveBeenCalled();
        expect(mocks.preparedProviderRuntime.rollback).not.toHaveBeenCalled();
        expect(run.mock.calls.some((args) => args.includes('failed'))).toBe(false);
        expect(mocks.eventsService.publish).toHaveBeenCalledWith(
          'session.started',
          expect.objectContaining({ sessionId: result.id }),
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: result.id, error: refusal.message }),
          'Initial prompt refused; keeping session running and terminal pane available',
        );
      },
    );

    it('finishes the launch while the initial prompt waits after a key of the operator', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello agent' });
      mocks.terminalIO.deliver.mockRejectedValueOnce(new PromptHeldError());
      const deliverAfterHold = jest.fn(
        (_target: unknown, _attempt: () => Promise<unknown>) => new Promise(() => undefined),
      );
      Object.assign(mocks.terminalIO, { deliverAfterHold });

      const result = await runWithTimers<SessionDetailDto>(() => pipeline.launch(launchDto, admit));

      expect(result.status).toBe('running');
      expect(deliverAfterHold).toHaveBeenCalledTimes(1);
      const [, attempt] = deliverAfterHold.mock.calls[0];
      await attempt();
      expect(mocks.terminalIO.deliver).toHaveBeenCalledTimes(2);
      expect(mocks.terminalIO.deliver).toHaveBeenLastCalledWith(
        deliverAfterHold.mock.calls[0][0],
        expect.stringContaining('Hello agent'),
        expect.anything(),
      );
    });

    it.each([undefined, 'stdin'] as const)(
      'leaves interrupted pane input untouched on %s prompt launch',
      async (seedMode) => {
        const { pipeline, mocks } = createLaunchPipelineHarness();
        (mocks.adapter as { initialPromptSeedMode?: 'stdin' }).initialPromptSeedMode = seedMode;
        mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Initial prompt' });
        const executor = new CliForegroundExecutor();
        const terminal = new TerminalIOService(
          executor,
          {} as never,
          new HumanPromptStateService(),
          {} as never,
        );
        mocks.terminalIO.deliver.mockImplementation(terminal.deliver.bind(terminal));
        mocks.terminalIO.deliverImmediate.mockImplementation(
          terminal.deliverImmediate.bind(terminal),
        );
        mocks.terminalIO.createEmptySession.mockImplementation(async (name: string) => {
          executor.enqueueResponse({ type: 'success' }, { type: 'failure', exitCode: 1 });
          await expect(
            terminal.deliverImmediate({ name }, 'earlier', { postPasteDelayMs: 0 }),
          ).rejects.toThrow('paste');
        });
        try {
          const launch = pipeline.launch(launchDto, admit);
          await jest.advanceTimersByTimeAsync(30000);
          const result = await launch;
          expect(result.status).toBe('running');
          expect(mocks.terminalIO.destroyExpectedSession).not.toHaveBeenCalled();
          expect(mockLogger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
              sessionId: result.id,
              error: new InterruptedPasteError().message,
            }),
            'Initial prompt refused; keeping session running and terminal pane available',
          );
          expect(
            executor.calls.filter((c) => c.argv[1] === 'paste-buffer').map((c) => c.argv.at(-1)),
          ).toEqual(['%42']);
          expect(executor.calls.some((c) => c.argv[1] === 'send-keys')).toBe(false);
        } finally {
          await terminal.beforeApplicationShutdown();
        }
      },
    );

    it('argv mode: renders prompt before planning, passes it as initialPrompt, and SKIPS paste', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      (mocks.adapter as { initialPromptSeedMode?: 'argv' | 'stdin' }).initialPromptSeedMode =
        'argv';
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Seed {{agent_name}}' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({ initialPrompt: expect.stringContaining('Seed test-agent') }),
      );
      // Post-launch paste skipped entirely; argv mode pipes nothing
      expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
      expect(mocks.terminalIO.deliverImmediate).not.toHaveBeenCalled();
    });

    it.each(['argv', 'stdin'] as const)(
      '%s mode: seeds the prompt with the Vault block for an agent with Vault access',
      async (seedMode) => {
        const { pipeline, mocks } = createLaunchPipelineHarness();
        (mocks.adapter as { initialPromptSeedMode?: 'argv' | 'stdin' }).initialPromptSeedMode =
          seedMode;
        mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Seed {{agent_name}}' });
        mocks.vaultLaunch.hasAccess.mockResolvedValue(true);
        mocks.vaultLaunch.grantedEntryCount.mockResolvedValue(1);

        await runWithTimers(() => pipeline.launch(launchDto, admit));

        const seeded = `Seed test-agent\n\n${vaultInstructionBlock(1)}`;
        expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
          expect.objectContaining({ initialPrompt: seeded }),
        );
        if (seedMode === 'stdin') {
          expect(mocks.terminalIO.deliverImmediate).toHaveBeenCalledWith(
            { name: expect.any(String) },
            seeded,
            { bracketed: false, confirm: false },
          );
        }
        expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
      },
    );

    it('stdin mode: pipes the rendered prompt as literal input (no bracketed paste) and SKIPS paste', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      (mocks.adapter as { initialPromptSeedMode?: 'argv' | 'stdin' }).initialPromptSeedMode =
        'stdin';
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Seed {{agent_name}}' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({ initialPrompt: expect.stringContaining('Seed test-agent') }),
      );
      // Piped to the process after start, without bracketed-paste markers
      expect(mocks.terminalIO.deliverImmediate).toHaveBeenCalledWith(
        { name: expect.any(String) },
        expect.stringContaining('Seed test-agent'),
        { bracketed: false, confirm: false },
      );
      // Fragile paste path not used
      expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
    });

    it('seed adapter with NO configured prompt: initialPrompt undefined, no paste, no pipe', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      (mocks.adapter as { initialPromptSeedMode?: 'argv' | 'stdin' }).initialPromptSeedMode =
        'stdin';
      mocks.storage.getInitialSessionPrompt.mockResolvedValue(null);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({ initialPrompt: undefined }),
      );
      expect(mocks.terminalIO.deliver).not.toHaveBeenCalled();
      expect(mocks.terminalIO.deliverImmediate).not.toHaveBeenCalled();
    });

    it('default adapter (no seed mode): paste path preserved, initialPrompt stays undefined (regression)', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      // mocks.adapter.initialPromptSeedMode is undefined by default
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello {{agent_name}}' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      // No launch-time seeding for default providers
      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({ initialPrompt: undefined }),
      );
      // Existing out-of-band paste still happens
      expect(mocks.terminalIO.deliver).toHaveBeenCalledWith(
        { name: expect.any(String) },
        expect.stringContaining('Hello test-agent'),
        expect.objectContaining({ followNote: false }),
      );
      expect(mocks.terminalIO.deliverImmediate).not.toHaveBeenCalled();
    });

    it('types the follow note after the initial prompt when the adapter asks for it', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      (
        mocks.adapter as { runtimePromptBehavior?: { followNote?: boolean } }
      ).runtimePromptBehavior = { followNote: true };
      mocks.storage.getInitialSessionPrompt.mockResolvedValue({ content: 'Hello {{agent_name}}' });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.terminalIO.deliver).toHaveBeenCalledWith(
        { name: expect.any(String) },
        expect.stringContaining('Hello test-agent'),
        expect.objectContaining({ followNote: true }),
      );
    });
  });

  // ── Trust-only project provisioning + MCP drift repair ────────────────
  describe('launch readiness and project provisioning', () => {
    afterEach(() => {
      mockIsProjectProvisioningCapable.mockReturnValue(false);
    });

    it('provisioning-capable provider runs the trust-only path instead of a second full ensureMcp', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mockIsProjectProvisioningCapable.mockReturnValue(true);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      const provider = await mocks.storage.getProvider.mock.results[0].value;
      expect(mocks.mcpEnsureService.ensureProjectProvisioning).toHaveBeenCalledWith(
        provider,
        '/tmp/project',
        { env: {} },
      );
      // No MCP drift (preflight mcpStatus pass): the full ensureMcp must not run.
      expect(mocks.mcpEnsureService.ensureMcp).not.toHaveBeenCalled();
    });

    // A restart calls this before it stops the running session; the launch after the stop
    // provisions. A pre-check that provisioned would write the trust twice, and also for a refusal.
    it.each([
      { name: 'passes', overall: 'pass' as const, refused: false },
      { name: 'fails', overall: 'fail' as const, refused: true },
    ])(
      'verifyAgentProvider reads no epic or Vault grants and provisions no trust when preflight $name',
      async ({ overall, refused }) => {
        const { mocks } = createLaunchPipelineHarness();
        mockIsProjectProvisioningCapable.mockReturnValue(true);
        mocks.preflightService.runChecks.mockResolvedValue({
          overall,
          checks: [{ name: 'tmux', status: overall, message: 'checked' }],
          providers: [],
        });

        const verified = mocks.providerReadiness.verifyAgentProvider(
          launchDto.agentId,
          launchDto.projectId,
        );

        if (refused) await expect(verified).rejects.toThrow('Preflight checks failed');
        else await expect(verified).resolves.toBeUndefined();
        expect(mocks.preflightService.runChecks).toHaveBeenCalledTimes(1);
        expect(mocks.mcpEnsureService.ensureProjectProvisioning).not.toHaveBeenCalled();
        expect(mocks.storage.getEpic).not.toHaveBeenCalled();
        expect(mocks.vaultLaunch.hasAccess).not.toHaveBeenCalled();
        expect(mocks.vaultLaunch.grantedEntryCount).not.toHaveBeenCalled();
      },
    );

    it('completes provisioning before runtime planning and before the provider command is typed', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mockIsProjectProvisioningCapable.mockReturnValue(true);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      const provisionOrder =
        mocks.mcpEnsureService.ensureProjectProvisioning.mock.invocationCallOrder[0];
      expect(provisionOrder).toBeLessThan(
        mocks.providerRuntimePreparation.createPlan.mock.invocationCallOrder[0],
      );
      expect(provisionOrder).toBeLessThan(mocks.terminalIO.typeCommand.mock.invocationCallOrder[0]);
    });

    it('uses one provider environment snapshot for project provisioning and runtime planning', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mockIsProjectProvisioningCapable.mockReturnValue(true);
      mocks.storage.getProviderEnvForProject.mockReturnValue({
        CODEX_HOME: '/provider/codex-home',
        PROVIDER_ONLY: 'provider',
      });
      mocks.storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        fakeProfileProviderConfig({
          env: { CODEX_HOME: '/profile/codex-home', CONFIG_ONLY: 'profile' },
        }),
      ]);

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mocks.storage.getProviderEnvForProject).toHaveBeenCalledTimes(1);
      expect(mocks.providerRuntimePreparation.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'new',
          providerEnv: { CODEX_HOME: '/provider/codex-home', PROVIDER_ONLY: 'provider' },
        }),
      );
      const provider = await mocks.storage.getProvider.mock.results[0].value;
      expect(mocks.mcpEnsureService.ensureProjectProvisioning).toHaveBeenCalledWith(
        provider,
        '/tmp/project',
        {
          env: {
            CODEX_HOME: '/profile/codex-home',
            PROVIDER_ONLY: 'provider',
            CONFIG_ONLY: 'profile',
          },
        },
      );
    });

    it('logs provisioning warnings with their fixed code and startup continues', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      const secretSentinel = 'FAKE_SECRET_SENTINEL';
      mockIsProjectProvisioningCapable.mockReturnValue(true);
      mocks.mcpEnsureService.ensureProjectProvisioning.mockResolvedValue({
        success: false,
        warnings: [
          {
            source: 'claude_project_trust',
            level: 'warn',
            message: `Unexpected token near ${secretSentinel}`,
            code: 'CLAUDE_TRUST_PROVISION_FAILED',
          },
        ],
      });

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'CLAUDE_TRUST_PROVISION_FAILED',
          source: 'claude_project_trust',
        }),
        'Project provisioning warning (non-fatal)',
      );
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(secretSentinel);
      // Non-fatal: the session still starts and the CLI command is typed.
      expect(mocks.terminalIO.typeCommand).toHaveBeenCalled();
      expect(mocks.eventsService.publish).toHaveBeenCalledWith(
        'session.started',
        expect.objectContaining({ agentId: 'agent-1' }),
      );
    });

    it('a provisioning rejection stays non-fatal and startup continues', async () => {
      const { pipeline, mocks } = createLaunchPipelineHarness();
      mockIsProjectProvisioningCapable.mockReturnValue(true);
      mocks.mcpEnsureService.ensureProjectProvisioning.mockRejectedValue(
        new Error('provisioning exploded'),
      );

      await runWithTimers(() => pipeline.launch(launchDto, admit));

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ providerName: 'test-provider' }),
        'Project provisioning failed (non-fatal)',
      );
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('provisioning exploded');
      expect(mocks.terminalIO.typeCommand).toHaveBeenCalled();
    });
  });
});
