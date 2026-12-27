// Module unit: the copy rules and binding order are observable with an in-memory adapter and
// mocked storage, transcript validation, and CLI probing. The session history suite owns SQLite.
import { Test, type TestingModule } from '@nestjs/testing';
import { access, stat } from 'node:fs/promises';
import { createTrackCheckoutFixture } from '../../../../../test/factories/track';
import {
  NotFoundError,
  ProjectFrozenError,
  ValidationError,
} from '../../../../common/errors/error-types';
import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import { ProviderAdapterFactory } from '../../../providers/adapters/provider-adapter.factory';
import type {
  CreateSessionSavePointInput,
  SessionForkCapability,
} from '../../../providers/adapters/capabilities/session-fork.capability';
import { ProviderCliVersionProbe } from '../../../providers/services/provider-cli-version-probe.service';
import { TranscriptPathValidator } from '../../../session-reader/services/transcript-path-validator.service';
import { STORAGE_SERVICE } from '../../../storage/interfaces/storage.interface';
import type { TrackStatus } from '../../../storage/models/domain.models';
import {
  beforeRollbackRecordId,
  SessionRowStore,
  type RestoreSourceRow,
  type SessionTreeRow,
} from '../../../storage/sessions/session-row.store';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { TeamsStore } from '../../../teams/storage/teams.store';
import type { SessionDto } from '../../dtos/sessions.dto';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { SessionsService } from '../sessions.service';
import { ProviderRuntimePreparationService } from '../provider-runtime-preparation/provider-runtime-preparation.service';
import type { ForkProviderRuntimePlanInput } from '../provider-runtime-preparation/provider-runtime-preparation.types';
import {
  fakeAgent,
  fakeProfileProviderConfig,
  fakeProject,
  fakeProvider,
} from '../session-runtime/__test-utils__/pipeline-harness';
import { ConversationCopyService } from './conversation-copy.service';

jest.mock('node:fs/promises', () => ({
  ...jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises'),
  access: jest.fn(),
  stat: jest.fn(),
}));

const agent = { ...fakeAgent(), isProjectOwner: false, disabled: false };
const project = { ...fakeProject(), workspaceId: 'workspace-1' };
const provider = fakeProvider({ name: 'claude' });
const sourcePath = '/transcripts/source.jsonl';
const copyPath = '/transcripts/copy.jsonl';
const time = '2026-01-01T00:00:00.000Z';
const source: SessionDto & { agentId: string } = {
  id: 'source',
  agentId: agent.id,
  epicId: null,
  tmuxSessionId: 'session',
  status: 'running',
  providerNameAtLaunch: 'Claude',
  providerSessionId: 'native-source',
  transcriptPath: sourcePath,
  activityState: 'idle',
  busySince: time,
  startedAt: time,
  endedAt: null,
  createdAt: time,
  updatedAt: time,
};

function createAdapter() {
  const copies = new Map<string, CreateSessionSavePointInput>();
  const discard = jest.fn(async (id: string) => {
    copies.delete(id);
  });
  const adapter = {
    providerName: provider.name,
    buildLaunchArgs: jest.fn(),
    createSavePoint: jest.fn(async (input: CreateSessionSavePointInput) => {
      copies.set(input.sessionId, input);
      return {
        transcriptPath: copyPath,
        providerSessionId: 'native-copy',
        discardUnboundTranscript: () => discard(input.sessionId),
      };
    }),
    prepareForkLaunch: jest.fn(),
  } satisfies ProviderAdapter & SessionForkCapability;
  return { adapter, copies, discard };
}

describe('ConversationCopyService', () => {
  const trackCheckout = createTrackCheckoutFixture();
  afterEach(trackCheckout.cleanup);

  let module: TestingModule;
  let service: ConversationCopyService;
  let fake: ReturnType<typeof createAdapter>;
  let storage: ReturnType<typeof createStorage>;
  let rows: ReturnType<typeof createRows>;
  const sessions = { requireSessionWithAgent: jest.fn(), validateSessionInProject: jest.fn() };
  const adapters = { isSupported: jest.fn(), getAdapter: jest.fn() };
  const validator = { validateForRead: jest.fn() };
  const teams = { listTeamsByAgent: jest.fn() };
  const gate = { assertWritable: jest.fn() };
  const probe = { probeForFork: jest.fn() };
  const runtime = { createPlan: jest.fn() };

  function createStorage() {
    return {
      getAgent: jest.fn().mockResolvedValue(agent),
      getProject: jest.fn().mockResolvedValue(project),
      getTrack: jest.fn(),
      isForkTrack: jest.fn().mockResolvedValue(false),
      listWorktrees: jest.fn(),
      getEpic: jest.fn(),
      getAgentProfile: jest.fn().mockResolvedValue({ id: agent.profileId }),
      listProfileProviderConfigsByProfile: jest
        .fn()
        .mockResolvedValue([fakeProfileProviderConfig({ env: { SHARED_OPTION: 'profile' } })]),
      getProvider: jest.fn().mockResolvedValue(provider),
      listProviderSettingsSources: jest.fn(),
      getProviderEnvForProject: jest.fn().mockReturnValue({ SHARED_OPTION: 'provider' }),
    };
  }

  function createRows() {
    return {
      getSession: jest.fn().mockReturnValue(source),
      getActiveSessionForAgent: jest.fn().mockReturnValue(null),
      getRestoreSourceRow: jest.fn<RestoreSourceRow | undefined, [string]>(),
      findRunningLineage: jest.fn().mockReturnValue(null),
      commitRollback: jest
        .fn()
        .mockImplementation(async (input: Parameters<SessionRowStore['commitRollback']>[0]) => {
          input.admit();
          return { outcome: 'committed' };
        }),
      insertForkedSession: jest.fn(
        async (input: Parameters<SessionRowStore['insertForkedSession']>[0]) => {
          input.admit();
          return { outcome: 'inserted' };
        },
      ),
      bindForkTranscript: jest.fn(
        async (input: Parameters<SessionRowStore['bindForkTranscript']>[0]) => {
          input.admit();
          return 1;
        },
      ),
      markLaunchFailed: jest.fn(),
      insertSavePoint: jest
        .fn()
        .mockImplementation(async (input: Parameters<SessionRowStore['insertSavePoint']>[0]) => {
          input.admit();
          return 'inserted';
        }),
      getSessionTreeRow: jest.fn((id: string): SessionTreeRow | null => ({
        ...source,
        id,
        kind: 'save_point',
        parentSessionId: source.id,
        agentName: 'Agent',
        providerSessionId: 'native-copy',
        transcriptPath: copyPath,
        providerNameAtLaunch: provider.name,
        status: 'stopped',
        lastActivityAt: null,
        sizeBytes: 12,
        name: null,
      })),
    };
  }

  beforeEach(async () => {
    jest.resetAllMocks();
    fake = createAdapter();
    storage = createStorage();
    rows = createRows();
    sessions.requireSessionWithAgent.mockReturnValue(source);
    sessions.validateSessionInProject.mockResolvedValue(source);
    adapters.isSupported.mockReturnValue(true);
    adapters.getAdapter.mockReturnValue(fake.adapter);
    validator.validateForRead.mockImplementation(async (path: string) => path);
    teams.listTeamsByAgent.mockResolvedValue([]);
    jest.mocked(stat).mockResolvedValue({ size: 12 } as Awaited<ReturnType<typeof stat>>);

    module = await Test.createTestingModule({
      providers: [
        ConversationCopyService,
        SessionCoordinatorService,
        { provide: STORAGE_SERVICE, useValue: storage },
        { provide: SessionsService, useValue: sessions },
        { provide: SessionRowStore, useValue: rows },
        { provide: ProviderAdapterFactory, useValue: adapters },
        { provide: TranscriptPathValidator, useValue: validator },
        { provide: TeamsStore, useValue: teams },
        { provide: ProjectWriteGate, useValue: gate },
        { provide: ProviderCliVersionProbe, useValue: probe },
        { provide: ProviderRuntimePreparationService, useValue: runtime },
      ],
    }).compile();
    service = module.get(ConversationCopyService);
  });

  afterEach(() => module.close());

  function configureTrackAgent(status: TrackStatus, checkout?: string) {
    const trackId = 'track-1';
    const trackAgent = { ...agent, trackId };
    storage.getAgent.mockResolvedValue(trackAgent);
    storage.getTrack.mockResolvedValue({ id: trackId, projectId: project.id, status });
    storage.listWorktrees.mockResolvedValue(checkout ? [{ trackId, path: checkout }] : []);
    return trackAgent;
  }

  it.each([false, true])(
    'requires the registered adapter to be fork-capable (registered=%s)',
    async (registered) => {
      adapters.isSupported.mockReturnValue(registered);
      adapters.getAdapter.mockReturnValue({
        providerName: provider.name,
        buildLaunchArgs: jest.fn(),
      });

      await expect(
        service.getForkSupport(provider.name, provider.binPath, {}, project.rootPath),
      ).resolves.toBeNull();
    },
  );

  it('uses the effective helper environment, resolved binary and version for version-gated forks', async () => {
    adapters.getAdapter.mockReturnValue({
      ...fake.adapter,
      supportsForkForVersion: (version: string) => version === '2.0.0',
    });
    probe.probeForFork.mockResolvedValue({ providerBinPath: '/resolved/cli', cliVersion: '2.0.0' });

    const support = await service.requireForkSupport({
      provider,
      project,
      configEnv: { SHARED_OPTION: 'profile' },
      providerEnv: { SHARED_OPTION: 'provider' },
    });

    expect(support).toMatchObject({
      providerBinPath: '/resolved/cli',
      cliVersion: '2.0.0',
      helperEnv: { SHARED_OPTION: 'profile' },
    });
    expect(probe.probeForFork).toHaveBeenCalledWith(
      provider.name,
      provider.binPath,
      expect.objectContaining({ SHARED_OPTION: 'profile' }),
      project.rootPath,
    );
  });

  it.each([null, '1.0.0'])(
    'refuses an unavailable or unsupported CLI version (%s)',
    async (version) => {
      adapters.getAdapter.mockReturnValue({ ...fake.adapter, supportsForkForVersion: () => false });
      probe.probeForFork.mockResolvedValue(
        version ? { providerBinPath: provider.binPath, cliVersion: version } : null,
      );
      await expect(
        service.requireForkSupport({ provider, project, configEnv: null, providerEnv: null }),
      ).rejects.toMatchObject({
        details: { code: 'SAVE_POINTS_UNSUPPORTED_PROVIDER' },
      });
    },
  );

  it.each([false, true])(
    'rejects incompatible environment before provider work (versioned=%s)',
    async (versioned) => {
      adapters.getAdapter.mockReturnValue({
        ...fake.adapter,
        requiresCliVersion: versioned ? true : undefined,
        launchRejectEnv: ['TEST_CUSTOM_STORE'],
      });

      await expect(
        service.requireForkSupport({
          provider,
          project,
          configEnv: { TEST_CUSTOM_STORE: '/other/store' },
          providerEnv: null,
        }),
      ).rejects.toThrow(ValidationError);
      expect(probe.probeForFork).not.toHaveBeenCalled();
    },
  );

  // Save point, Fork and Roll back all get their helper environment here.
  it.each([false, true])(
    'keeps an inherited key that the configured environment may not set (versioned=%s)',
    async (versioned) => {
      adapters.getAdapter.mockReturnValue({
        ...fake.adapter,
        requiresCliVersion: versioned ? true : undefined,
        launchRejectEnv: ['TEST_CUSTOM_STORE'],
      });
      probe.probeForFork.mockResolvedValue({
        providerBinPath: provider.binPath,
        cliVersion: '1.0.0',
      });
      const processEnv = jest.replaceProperty(process, 'env', {
        ...process.env,
        TEST_CUSTOM_STORE: '/service/store',
      });
      try {
        const fork = await service.requireForkSupport({
          provider,
          project,
          configEnv: null,
          providerEnv: null,
        });

        expect(fork.helperEnv.TEST_CUSTOM_STORE).toBe('/service/store');
      } finally {
        processEnv.restore();
      }
    },
  );

  it.each([
    { role: 'member', support: 'throws', expected: { available: false, reason: 'TEAM_MEMBER' } },
    { role: 'lead and member', support: 'present', expected: { available: true } },
    { role: 'member of another project', support: 'present', expected: { available: true } },
    {
      role: 'ungrouped',
      support: 'absent',
      expected: { available: false, reason: 'PROVIDER_UNSUPPORTED' },
    },
    {
      role: 'ungrouped',
      support: 'throws',
      expected: { available: false, reason: 'PROVIDER_UNSUPPORTED' },
    },
  ])(
    'reports availability for $role when fork support is $support',
    async ({ role, support, expected }) => {
      const member = { projectId: project.id, teamLeadAgentId: 'another-agent' };
      if (role === 'member') teams.listTeamsByAgent.mockResolvedValue([member]);
      if (role === 'lead and member') {
        teams.listTeamsByAgent.mockResolvedValue([
          member,
          { ...member, teamLeadAgentId: agent.id },
        ]);
      }
      if (role === 'member of another project') {
        teams.listTeamsByAgent.mockResolvedValue([{ ...member, projectId: 'other-project' }]);
      }
      if (support === 'absent') adapters.isSupported.mockReturnValue(false);
      if (support === 'throws') {
        adapters.getAdapter.mockReturnValue({ ...fake.adapter, requiresCliVersion: true });
        probe.probeForFork.mockRejectedValue(new Error('probe failed'));
      }

      await expect(service.getAvailability(agent, project.id)).resolves.toEqual(expected);
      if (role === 'member') {
        expect(probe.probeForFork).not.toHaveBeenCalled();
        await expect(service.assertTeamEligibility(agent.id, project.id)).rejects.toMatchObject({
          details: { code: 'SAVE_POINTS_TEAM_MEMBER' },
        });
      }
    },
  );

  it('probes save-point availability in the track checkout', async () => {
    const checkout = await trackCheckout.create();
    const trackAgent = configureTrackAgent('active', checkout);
    adapters.getAdapter.mockReturnValue({ ...fake.adapter, requiresCliVersion: true });
    probe.probeForFork.mockResolvedValue({
      providerBinPath: provider.binPath,
      cliVersion: '1.0.0',
    });

    await expect(service.getAvailability(trackAgent, project.id)).resolves.toEqual({
      available: true,
    });
    expect(probe.probeForFork.mock.calls.length).toBe(1);
    expect(probe.probeForFork.mock.calls[0][3]).toBe(checkout);
  });

  it.each([
    ['active', 'TRACK_CHECKOUT_MISSING'],
    ['removing', 'TRACK_NOT_ACTIVE'],
  ] as const)(
    'reports unavailable save points and refuses creation for a %s track with no checkout',
    async (status, code) => {
      const trackAgent = configureTrackAgent(status);
      adapters.getAdapter.mockReturnValue({ ...fake.adapter, requiresCliVersion: true });
      probe.probeForFork.mockResolvedValue({
        providerBinPath: provider.binPath,
        cliVersion: '1.0.0',
      });

      await expect(service.getAvailability(trackAgent, project.id)).resolves.toEqual({
        available: false,
        reason: code,
      });
      await expect(service.createSavePoint(source.id, project.id)).rejects.toMatchObject({ code });
      expect(probe.probeForFork.mock.calls.length).toBe(0);
      expect(fake.adapter.createSavePoint.mock.calls.length).toBe(0);
      expect(rows.insertSavePoint).not.toHaveBeenCalled();
    },
  );

  it.each([
    { readsFile: false, expected: sourcePath },
    { readsFile: true, expected: '/transcripts/real-source.jsonl' },
  ])(
    'validates the runtime copy source only for a file-reading adapter ($readsFile)',
    async ({ readsFile, expected }) => {
      validator.validateForRead.mockResolvedValue('/transcripts/real-source.jsonl');

      await expect(
        service.readableForkSource(
          { transcriptPath: sourcePath },
          { forkReadsSavePointTranscript: readsFile },
          provider.name,
        ),
      ).resolves.toEqual({ transcriptPath: expected });
      expect(validator.validateForRead).toHaveBeenCalledTimes(readsFile ? 1 : 0);
    },
  );

  it('refuses a transcript when its validated path cannot be read', async () => {
    jest.mocked(access).mockRejectedValueOnce(new Error('cannot read'));

    await expect(service.readableTranscript(sourcePath, provider.name)).rejects.toThrow(
      ValidationError,
    );
  });

  it.each(['fork', 'rollback', 'restore'] as const)(
    'matches the recorded provider for %s',
    (operation) => {
      expect(() =>
        ConversationCopyService.assertProviderMatch('Claude', 'claude', operation),
      ).not.toThrow();
      expect(() =>
        ConversationCopyService.assertProviderMatch('codex', 'claude', operation),
      ).toThrow(expect.objectContaining({ details: { code: 'PROVIDER_MISMATCH' } }));
      const withoutLaunchProvider = () =>
        ConversationCopyService.assertProviderMatch(null, 'claude', operation);
      if (operation === 'fork') {
        expect(withoutLaunchProvider).toThrow(
          expect.objectContaining({ details: { code: 'PROVIDER_MISMATCH' } }),
        );
      } else {
        expect(withoutLaunchProvider).not.toThrow();
      }
    },
  );

  it('checks lineage using the IDs of the new fork or existing rollback session', () => {
    const running = { sessionId: 'related', agentId: 'agent-2', agentName: 'Other' };
    const sessionRows = {
      findRunningForkLineage: jest.fn().mockReturnValue(running),
      findRunningLineage: jest.fn().mockReturnValue(null),
    };
    expect(() =>
      ConversationCopyService.assertNoRunningLineage(sessionRows, source.id, 'replacement', 'fork'),
    ).toThrow(
      expect.objectContaining({ details: { code: 'SESSION_LINEAGE_RUNNING', ...running } }),
    );
    expect(() =>
      ConversationCopyService.assertNoRunningLineage(
        sessionRows,
        source.id,
        'replacement',
        'rollback',
      ),
    ).not.toThrow();
    expect(sessionRows.findRunningForkLineage).toHaveBeenCalledWith(source.id, 'replacement');
    expect(sessionRows.findRunningLineage).toHaveBeenCalledWith(source.id, 'replacement');
  });

  it.each([
    { config: 'current', expectedEnv: 'profile', expectedBin: provider.binPath, scope: 'Main' },
    {
      config: 'VM-owned historical',
      expectedEnv: 'provider',
      expectedBin: '/historical/cli',
      scope: 'Main',
    },
    {
      config: 'VM-owned historical',
      expectedEnv: 'provider',
      expectedBin: '/historical/cli',
      scope: 'track',
    },
  ])(
    'binds a validated $scope copy made with the launch-time provider ($config config)',
    async ({ config, expectedEnv, expectedBin, scope }) => {
      const expectedPath = scope === 'track' ? await trackCheckout.create() : project.rootPath;
      if (scope === 'track') {
        configureTrackAgent('active', expectedPath);
        adapters.getAdapter.mockReturnValue({ ...fake.adapter, requiresCliVersion: true });
        probe.probeForFork.mockResolvedValue({ providerBinPath: expectedBin, cliVersion: '1.0.0' });
      }
      if (config === 'VM-owned historical') {
        const historical = {
          ...provider,
          id: 'previous-provider',
          binPath: expectedBin,
          vmOwned: true,
          env: { SHARED_OPTION: 'provider' },
        };
        storage.getProvider.mockResolvedValueOnce({ ...provider, name: 'codex' });
        storage.listProviderSettingsSources.mockReturnValue([
          { ...historical, env: JSON.stringify(historical.env) },
        ]);
        storage.getProvider.mockResolvedValueOnce(historical);
        storage.getProviderEnvForProject.mockImplementation((providerId: string) =>
          providerId === historical.id ? historical.env : {},
        );
      }
      const validatedCopy = '/transcripts/real-copy.jsonl';
      validator.validateForRead
        .mockResolvedValueOnce(sourcePath)
        .mockResolvedValueOnce(validatedCopy);

      const node = await service.createSavePoint(source.id, project.id);

      expect(node).toMatchObject({ kind: 'save_point', providerSessionId: 'native-copy' });
      const copy = fake.copies.get(node.id);
      expect(copy?.projectPath).toBe(expectedPath);
      expect(copy).toMatchObject({
        providerSessionId: source.providerSessionId,
        transcriptPath: sourcePath,
        providerBinPath: expectedBin,
        env: { SHARED_OPTION: expectedEnv },
      });
      if (scope === 'track') {
        expect(probe.probeForFork.mock.calls.length).toBe(1);
        const [name, binPath, , workingFolder] = probe.probeForFork.mock.calls[0];
        expect([name, binPath, workingFolder]).toEqual([provider.name, expectedBin, expectedPath]);
      }
      expect(rows.insertSavePoint).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: node.id,
          sourceBusySince: time,
          transcriptPath: validatedCopy,
          sizeBytes: 12,
        }),
      );
      expect(validator.validateForRead).toHaveBeenLastCalledWith(copyPath, provider.name);
    },
  );

  it('admits a save point once, after acquiring the source agent lock', async () => {
    const coordinator = module.get(SessionCoordinatorService);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = coordinator.withAgentLock(agent.id, () => blocker);
    const saving = service.createSavePoint(source.id, project.id);

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sessions.validateSessionInProject).not.toHaveBeenCalled();
    } finally {
      release();
      await holder;
      await saving;
    }
    expect(sessions.validateSessionInProject).toHaveBeenCalledTimes(1);
  });

  it('refuses before copying when a turn starts during source validation', async () => {
    validator.validateForRead.mockImplementationOnce(async () => {
      rows.getSession.mockReturnValue({ ...source, activityState: 'busy' });
      return sourcePath;
    });

    await expect(service.createSavePoint(source.id, project.id)).rejects.toMatchObject({
      details: { code: 'SESSION_BUSY' },
    });
    expect(fake.copies.size).toBe(0);
    expect(rows.insertSavePoint).not.toHaveBeenCalled();
  });

  it('discards a copy that fails output validation before attempting to bind it', async () => {
    validator.validateForRead.mockImplementation(async (path: string) => {
      if (path === copyPath) throw new Error('copy is outside provider roots');
      return path;
    });

    await expect(service.createSavePoint(source.id, project.id)).rejects.toThrow(ValidationError);
    expect(fake.copies.size).toBe(0);
    expect(fake.discard).toHaveBeenCalledTimes(1);
    expect(rows.insertSavePoint).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'busy', code: 'SESSION_BUSY' },
    { outcome: 'notRunning', code: 'SESSION_NOT_RUNNING' },
  ])(
    'discards the copy when the insert refuses it because the source is $outcome',
    async ({ outcome, code }) => {
      rows.insertSavePoint.mockResolvedValueOnce(outcome);

      await expect(service.createSavePoint(source.id, project.id)).rejects.toMatchObject({
        details: { code },
      });
      expect(fake.copies.size).toBe(0);
      expect(fake.discard).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves the insert refusal when discarding the unbound copy fails', async () => {
    const refusal = new ProjectFrozenError(project.id);
    gate.assertWritable
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw refusal;
      });
    fake.discard.mockRejectedValueOnce(new Error('discard failed'));

    await expect(service.createSavePoint(source.id, project.id)).rejects.toBe(refusal);
    expect(fake.discard).toHaveBeenCalledTimes(1);
    expect(rows.getSessionTreeRow).not.toHaveBeenCalled();
  });

  it('keeps a bound copy when an error follows the successful insert', async () => {
    rows.getSessionTreeRow.mockReturnValueOnce(null);

    await expect(service.createSavePoint(source.id, project.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(fake.copies.size).toBe(1);
    expect(fake.discard).not.toHaveBeenCalled();
  });

  describe('fork', () => {
    const request = {
      sourceId: source.id,
      projectId: project.id,
      replaceRunningSessionId: source.id,
    };
    const binding = {
      providerSessionId: 'native-child',
      transcriptPath: '/transcripts/child.jsonl',
    };
    const discard = jest.fn();
    const commit = jest.fn();

    beforeEach(() => {
      const forkSource = rows.getSessionTreeRow(source.id)!;
      rows.getSessionTreeRow.mockReturnValue({
        ...forkSource,
        kind: 'session',
        parentSessionId: null,
        providerSessionId: source.providerSessionId!,
        transcriptPath: sourcePath,
      });
      adapters.getAdapter.mockReturnValue({ ...fake.adapter, forkReadsSavePointTranscript: true });
      runtime.createPlan.mockImplementation(async (input: ForkProviderRuntimePlanInput) => {
        await input.admitCopy?.();
        return {
          fork: binding,
          discardUnboundTranscript: discard,
          commitBoundTranscript: commit,
        };
      });
    });

    it('rejects an agent from another project before resolving the fork target', async () => {
      await expect(
        service.preflightFork({ ...request, projectId: 'other-project' }, agent.id),
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'AGENT_PROJECT_MISMATCH', agentId: agent.id, projectId: 'other-project' },
      });
      expect(storage.getProject).not.toHaveBeenCalled();
    });

    it('checks the readable fork source before readiness or any copy writes', async () => {
      validator.validateForRead.mockRejectedValueOnce(new Error('transcript missing'));

      await expect(service.preflightFork(request, agent.id)).rejects.toThrow(ValidationError);
      expect(rows.insertForkedSession).not.toHaveBeenCalled();
      expect(runtime.createPlan).not.toHaveBeenCalled();
    });

    it('rechecks team eligibility before stopping a replacement', async () => {
      await service.preflightFork(request, agent.id);
      teams.listTeamsByAgent.mockResolvedValueOnce([
        { projectId: project.id, teamLeadAgentId: 'other-agent' },
      ]);

      await expect(service.beforeForkStop(request, agent.id)).rejects.toMatchObject({
        details: { code: 'SAVE_POINTS_TEAM_MEMBER' },
      });
    });

    it('refuses a newly busy running source in the synchronous check before stopping', async () => {
      rows.getSessionTreeRow.mockReturnValue({
        ...rows.getSessionTreeRow(source.id)!,
        status: 'running',
      });
      await service.beforeForkStop(request, agent.id);
      rows.getSession.mockReturnValue({ ...source, activityState: 'busy' });

      expect(() => service.assertForkSourceIdle(request, agent.id)).toThrow(
        expect.objectContaining({ details: { code: 'SESSION_BUSY' } }),
      );
    });

    it('refuses when a row is still running after the stop', async () => {
      rows.getActiveSessionForAgent.mockReturnValue({ ...source, tmuxSessionId: null });

      await expect(service.afterForkStop(request, agent.id)).rejects.toMatchObject({
        details: { code: 'RUNNING_SESSION_CHANGED' },
      });
      expect(rows.insertForkedSession).not.toHaveBeenCalled();
    });

    it('accepts MCP status updates during readiness when the launch settings match', async () => {
      const snapshot = await service.afterForkStop(request, agent.id);
      storage.getProvider.mockResolvedValue({
        ...provider,
        mcpConfigured: false,
        mcpRegisteredAt: time,
        updatedAt: time,
      });

      await expect(service.assertCopySettingsUnchanged(snapshot)).resolves.toBeUndefined();
    });

    it('captures provider and config settings before the storage values change', async () => {
      const providerRecord = { ...provider, env: { SHARED_OPTION: 'stored' } };
      const providerEnv = { SHARED_OPTION: 'provider' };
      const configEnv = { SHARED_OPTION: 'profile' };
      storage.getProvider.mockResolvedValue(providerRecord);
      storage.getProviderEnvForProject.mockReturnValue(providerEnv);
      storage.listProfileProviderConfigsByProfile.mockResolvedValue([
        fakeProfileProviderConfig({ env: configEnv }),
      ]);

      const { target } = await service.afterForkStop(request, agent.id);
      providerRecord.binPath = '/other/cli';
      providerRecord.env.SHARED_OPTION = 'changed';
      providerEnv.SHARED_OPTION = 'changed';
      configEnv.SHARED_OPTION = 'changed';

      expect(target).toMatchObject({
        provider: { binPath: provider.binPath, env: { SHARED_OPTION: 'stored' } },
        providerEnv: { SHARED_OPTION: 'provider' },
        configEnv: { SHARED_OPTION: 'profile' },
      });
    });

    it('binds a track fork using its checkout, checked binary and environment snapshot', async () => {
      const checkout = await trackCheckout.create();
      const trackId = 'track-1';
      storage.getAgent.mockResolvedValue({ ...agent, trackId });
      storage.getTrack.mockResolvedValue({ id: trackId, projectId: project.id, status: 'active' });
      storage.listWorktrees.mockResolvedValue([{ trackId, path: checkout }]);
      storage.isForkTrack.mockResolvedValue(true);
      const providerBinPath = '/resolved/fork-cli';
      adapters.getAdapter.mockReturnValue({
        ...fake.adapter,
        forkReadsSavePointTranscript: true,
        requiresCliVersion: true,
      });
      probe.probeForFork.mockResolvedValue({ providerBinPath, cliVersion: '2.0.0' });
      const snapshot = await service.afterForkStop(request, agent.id);
      expect(storage.getProviderEnvForProject).toHaveBeenCalledTimes(1);
      await service.assertCopySettingsUnchanged(snapshot);
      const validated = '/transcripts/real-source.jsonl';
      validator.validateForRead.mockResolvedValueOnce(validated);

      const prepared = await service.prepareFork(snapshot, () => undefined);

      expect(prepared.project.rootPath).toBe(checkout);
      expect(prepared.plan.fork).toEqual(binding);
      expect(storage.getEpic).not.toHaveBeenCalled();
      expect(probe.probeForFork).toHaveBeenCalledTimes(1);
      expect(runtime.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'fork',
          projectRootPath: checkout,
          forkTrackId: trackId,
          providerBinPath,
          sessionId: prepared.sessionId,
          savePoint: { providerSessionId: source.providerSessionId, transcriptPath: validated },
          providerEnv: { SHARED_OPTION: 'provider' },
          configEnv: { SHARED_OPTION: 'profile' },
          helperEnv: expect.objectContaining({ SHARED_OPTION: 'profile' }),
          admitCopy: expect.any(Function),
        }),
      );
      expect(rows.bindForkTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: prepared.sessionId,
          ...binding,
        }),
      );
      expect(rows.insertForkedSession.mock.invocationCallOrder[0]).toBeLessThan(
        runtime.createPlan.mock.invocationCallOrder[0],
      );
      expect(rows.bindForkTranscript.mock.invocationCallOrder[0]).toBeLessThan(
        commit.mock.invocationCallOrder[0],
      );
      expect(discard).not.toHaveBeenCalled();
    });

    // The order is the contract: the child's run must be final before its reused file can grow.
    it('finishes the child run of a track fork retry before the provider plan', async () => {
      const snapshot = await service.afterForkStop(request, agent.id);
      const finishBeforeReuse = jest.fn().mockResolvedValue(undefined);
      Object.assign(rows, { usage: { finishBeforeReuse, readBaseline: jest.fn() } });
      runtime.createPlan.mockRejectedValueOnce(new Error('provider copy failed'));
      const retry: Parameters<ConversationCopyService['prepareTrackFork']>[0] = {
        ...snapshot,
        main: null,
        trackId: 'track-1',
        request: {
          projectId: project.id,
          sourceSessionId: 'main-session',
          expectedAgentId: 'main-agent',
          requestId: 'request-1',
          name: 'Track',
        },
      };

      await expect(service.prepareTrackFork(retry, () => undefined)).rejects.toThrow(
        'provider copy failed',
      );

      expect(finishBeforeReuse).toHaveBeenCalledWith(source.id, {
        providerName: provider.name,
        transcriptPath: sourcePath,
        providerSessionId: source.providerSessionId,
      });
      expect(finishBeforeReuse.mock.invocationCallOrder[0]).toBeLessThan(
        runtime.createPlan.mock.invocationCallOrder[0],
      );
    });

    it.each([
      'source validation',
      'plan creation',
      'missing binding',
      'bind refusal',
      'bind failure',
    ] as const)(
      'marks the inserted child failed when %s fails and discards only a returned plan',
      async (phase) => {
        const snapshot = await service.afterForkStop(request, agent.id);
        const error = new Error('provider copy failed');
        if (phase === 'source validation') validator.validateForRead.mockRejectedValueOnce(error);
        if (phase === 'plan creation') runtime.createPlan.mockRejectedValueOnce(error);
        if (phase === 'missing binding')
          runtime.createPlan.mockResolvedValueOnce({
            fork: null,
            discardUnboundTranscript: discard,
          });
        if (phase === 'bind refusal') rows.bindForkTranscript.mockResolvedValueOnce(0);
        if (phase === 'bind failure') rows.bindForkTranscript.mockRejectedValueOnce(error);

        await expect(service.prepareFork(snapshot, () => undefined)).rejects.toThrow();

        const [{ sessionId }] = rows.insertForkedSession.mock.calls[0];
        expect(rows.markLaunchFailed).toHaveBeenCalledWith(sessionId, expect.any(String));
        expect(discard).toHaveBeenCalledTimes(
          phase === 'source validation' || phase === 'plan creation' ? 0 : 1,
        );
        expect(commit).not.toHaveBeenCalled();
      },
    );
  });
  describe('rollback', () => {
    const savePointId = 'save-point-1';
    const savePointPath = '/transcripts/save-point.jsonl';
    const request = {
      sessionId: source.id,
      projectId: project.id,
      savePointId,
      keepCurrent: true,
      admit: jest.fn(),
    };
    const binding = {
      providerSessionId: 'rolled-native',
      transcriptPath: '/transcripts/rolled.jsonl',
    };
    const currentRecord = {
      providerSessionId: 'record-native',
      transcriptPath: '/transcripts/record.jsonl',
    };
    const discardRecord = jest.fn();
    const discardPlan = jest.fn();
    const finalize = jest.fn();
    let session: RestoreSourceRow;
    let savePoint: RestoreSourceRow;

    beforeEach(() => {
      session = {
        id: source.id,
        kind: 'session',
        parent_session_id: null,
        epic_id: null,
        agent_id: agent.id,
        tmux_session_id: null,
        status: 'stopped',
        started_at: time,
        ended_at: time,
        transcript_path: sourcePath,
        provider_session_id: source.providerSessionId!,
        provider_name_at_launch: provider.name,
        created_at: time,
        updated_at: time,
      };
      savePoint = {
        ...session,
        id: savePointId,
        kind: 'save_point',
        parent_session_id: session.id,
        provider_session_id: 'native-save-point',
        transcript_path: savePointPath,
      };
      rows.getRestoreSourceRow.mockImplementation((id) => (id === source.id ? session : savePoint));
      fake.adapter.createSavePoint.mockResolvedValue({
        ...currentRecord,
        discardUnboundTranscript: discardRecord,
      });
      adapters.getAdapter.mockReturnValue({ ...fake.adapter, forkReadsSavePointTranscript: true });
      storage.getProviderEnvForProject.mockReturnValue({
        SHARED_OPTION: 'provider',
        PROVIDER_ONLY: 'checked',
      });
      runtime.createPlan.mockResolvedValue({
        fork: binding,
        discardUnboundTranscript: discardPlan,
        commitBoundTranscript: finalize,
      });
    });

    it('forbids an agent from another project before looking up the save point', async () => {
      await expect(
        service.preflightRollback({ ...request, projectId: 'other-project' }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'forbidden' });
      expect(rows.getRestoreSourceRow).toHaveBeenCalledTimes(1);
      expect(storage.getProject).not.toHaveBeenCalled();
    });

    it('accepts the rollback target when its epic record is gone', async () => {
      const epicId = 'deleted-epic';
      session.epic_id = epicId;
      storage.getEpic.mockRejectedValue(new NotFoundError('Epic', epicId));

      await expect(service.afterRollbackStop(request, agent.id)).resolves.toMatchObject({
        session: { epic_id: epicId },
        target: { epic: null },
      });
      expect(storage.getEpic).toHaveBeenCalledWith(epicId);
    });

    it('preflights both transcripts before any copy or stored-state change', async () => {
      validator.validateForRead.mockResolvedValueOnce('/transcripts/real-save-point.jsonl');

      const checked = await service.preflightRollback(request);

      expect(checked.savePoint).toEqual({
        providerSessionId: savePoint.provider_session_id,
        transcriptPath: '/transcripts/real-save-point.jsonl',
      });
      expect(checked.current).toEqual({
        providerSessionId: session.provider_session_id,
        transcriptPath: sourcePath,
      });
      expect(fake.adapter.createSavePoint).not.toHaveBeenCalled();
      expect(runtime.createPlan).not.toHaveBeenCalled();
      expect(rows.commitRollback).not.toHaveBeenCalled();
    });

    it('admits a busy session before the stop when it is the confirmed replacement', async () => {
      session.status = 'running';
      rows.getActiveSessionForAgent.mockReturnValue({ ...source, activityState: 'busy' });

      await expect(
        service.beforeRollbackStop({ ...request, replaceRunningSessionId: session.id }, agent.id),
      ).resolves.toBeUndefined();
      expect(validator.validateForRead).not.toHaveBeenCalled();
    });

    it.each([
      {
        scenario: 'another owner',
        code: 'SESSION_OWNER_CHANGED',
        apply: (row: RestoreSourceRow) => {
          row.agent_id = 'other-agent';
        },
      },
      {
        scenario: 'a save point owned by another session',
        code: 'SAVE_POINT_NOT_OF_SESSION',
        apply: (_row: RestoreSourceRow, point: RestoreSourceRow) => {
          point.parent_session_id = 'other-session';
        },
      },
      {
        scenario: 'a save point with no native ID',
        code: 'NO_PROVIDER_SESSION_ID',
        apply: (_row: RestoreSourceRow, point: RestoreSourceRow) => {
          point.provider_session_id = null;
        },
      },
      {
        scenario: 'a different save point provider',
        code: 'PROVIDER_MISMATCH',
        apply: (_row: RestoreSourceRow, point: RestoreSourceRow) => {
          point.provider_name_at_launch = 'codex';
        },
      },
    ])('refuses $scenario before stopping the rollback replacement', async ({ code, apply }) => {
      apply(session, savePoint);

      await expect(service.beforeRollbackStop(request, agent.id)).rejects.toMatchObject({
        details: { code },
      });
      expect(storage.getProviderEnvForProject).not.toHaveBeenCalled();
    });

    it.each([
      { replacement: undefined, code: 'INVALID_SESSION_STATE' },
      { replacement: 'replacement', code: 'RUNNING_SESSION_CHANGED' },
    ])(
      'refuses a session that still runs after the stop with $code',
      async ({ replacement, code }) => {
        rows.getActiveSessionForAgent.mockReturnValue(source);

        await expect(
          service.afterRollbackStop({ ...request, replaceRunningSessionId: replacement }, agent.id),
        ).rejects.toMatchObject({ details: { code } });
        expect(rows.commitRollback).not.toHaveBeenCalled();
      },
    );

    it('refuses a running lineage member that appeared after the stop', async () => {
      const running = { sessionId: 'related', agentId: 'other-agent', agentName: 'Other' };
      rows.findRunningLineage.mockReturnValue(running);

      await expect(service.afterRollbackStop(request, agent.id)).rejects.toMatchObject({
        details: { code: 'SESSION_LINEAGE_RUNNING', ...running },
      });
      expect(runtime.createPlan).not.toHaveBeenCalled();
    });

    it('copies the current conversation first and finalizes the runtime transcript after commit', async () => {
      const snapshot = await service.afterRollbackStop(request, agent.id);
      storage.getProviderEnvForProject.mockClear();

      const prepared = await service.prepareRollback(snapshot, request.admit);

      const [{ sessionId: recordCopyId }] = fake.adapter.createSavePoint.mock.calls[0];
      expect(recordCopyId).toMatch(/^[0-9a-f-]{36}$/);
      expect(recordCopyId).not.toBe(beforeRollbackRecordId(session.id));
      expect(fake.adapter.createSavePoint).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: session.provider_session_id,
          transcriptPath: sourcePath,
          env: { PROVIDER_ONLY: 'checked', SHARED_OPTION: 'profile' },
        }),
      );
      expect(runtime.createPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'fork',
          sessionId: session.id,
          savePoint: snapshot.savePoint,
          providerEnv: { PROVIDER_ONLY: 'checked', SHARED_OPTION: 'provider' },
          configEnv: { SHARED_OPTION: 'profile' },
        }),
      );
      expect(rows.commitRollback).toHaveBeenCalledWith(
        expect.objectContaining({
          ...binding,
          sessionId: session.id,
          record: { ...currentRecord, sizeBytes: 12 },
        }),
      );
      const order = [
        fake.adapter.createSavePoint,
        runtime.createPlan,
        rows.commitRollback,
        finalize,
      ].map((step) => step.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(storage.getProviderEnvForProject).not.toHaveBeenCalled();
      expect(prepared.binding).toEqual(binding);
    });

    it.each(['record copy', 'runtime copy'] as const)(
      'discards both copies and keeps the lineage refusal when discarding the %s throws',
      async (failed) => {
        const snapshot = await service.afterRollbackStop(request, agent.id);
        const running = { sessionId: 'related', agentId: 'other-agent', agentName: 'Other' };
        rows.commitRollback.mockResolvedValueOnce({ outcome: 'lineageRunning', running });
        const discard = failed === 'record copy' ? discardRecord : discardPlan;
        discard.mockImplementationOnce(() => {
          throw new Error('discard failed');
        });

        await expect(service.prepareRollback(snapshot, request.admit)).rejects.toMatchObject({
          statusCode: 409,
          details: { code: 'SESSION_LINEAGE_RUNNING', ...running },
        });

        expect(discardRecord).toHaveBeenCalledTimes(1);
        expect(discardPlan).toHaveBeenCalledTimes(1);
        expect(finalize).not.toHaveBeenCalled();
      },
    );

    it('returns the committed binding when transcript finalization throws', async () => {
      const snapshot = await service.afterRollbackStop(request, agent.id);
      finalize.mockImplementationOnce(() => {
        throw new Error('cannot remove old export');
      });

      await expect(service.prepareRollback(snapshot, request.admit)).resolves.toMatchObject({
        binding,
      });

      expect(rows.commitRollback.mock.invocationCallOrder[0]).toBeLessThan(
        finalize.mock.invocationCallOrder[0],
      );
      expect(discardRecord).not.toHaveBeenCalled();
      expect(discardPlan).not.toHaveBeenCalled();
    });
  });
});
