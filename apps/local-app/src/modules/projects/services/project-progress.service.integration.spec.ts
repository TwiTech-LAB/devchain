import { HOW_IT_WORKS_TAG } from '@devchain/shared';
import { Test, type TestingModule } from '@nestjs/testing';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createTrackInput } from '../../../../test/factories/track';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import {
  PendingAskUserQuestionService,
  PENDING_ASK_QUESTION_TTL_MS,
} from '../../hooks/services/pending-ask-user-question.service';
import * as hostApiKey from '../../remotes/host-api-key';
import { SessionStepStore } from '../../sessions/services/session-step.store';
import { SessionsService } from '../../sessions/services/sessions.service';
import {
  PROVIDER_USAGE_CHECKERS,
  type ProviderUsageCheckResult,
} from '../../provider-usage/provider-usage.types';
import { ProviderUsageAccountsService } from '../../provider-usage/services/provider-usage-accounts.service';
import { ProviderUsageService } from '../../provider-usage/services/provider-usage.service';
import { SettingsService } from '../../settings/services/settings.service';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE, type StorageService } from '../../storage/interfaces/storage.interface';
import { writeAbandonedProjects } from '../../storage/local/helpers/host-abandoned-projects';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { TeamsService } from '../../teams/services/teams.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import type {
  ActivityState,
  TerminalSession,
} from '../../terminal/services/terminal-session/terminal-session';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { VaultRequestStore } from '../../vault-requests/vault-request.store';
import { ProjectsModule } from '../projects.module';
import { ProjectProgressService } from './project-progress.service';

// The service, its stores and the presence read run together on migrated SQLite.
// HTTP and process startup add no coverage for the read model's joins and filters.
describe('ProjectProgressService', () => {
  let sqlite: Database.Database;
  let module: TestingModule;
  let storage: StorageService;
  let progress: ProjectProgressService;
  let checkUsage: jest.Mock<Promise<ProviderUsageCheckResult>, []>;
  let claimed: jest.SpiedFunction<typeof hostApiKey.isClaimedHost>;

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(false);
    checkUsage = jest.fn();
    module = await Test.createTestingModule({ imports: [ProjectsModule] })
      .overrideProvider(PROVIDER_USAGE_CHECKERS)
      .useValue([{ kind: 'codex', check: checkUsage }])
      .overrideProvider(DB_CONNECTION)
      .useValue(database.db)
      .overrideProvider(ProcessExecutor)
      .useValue(new FakeProcessExecutor())
      .compile();
    storage = module.get<StorageService>(STORAGE_SERVICE);
    progress = module.get(ProjectProgressService);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    try {
      await module?.close();
    } finally {
      sqlite.close();
    }
  });

  function createProject(
    name: string,
    options: { workspaceId?: string; isTemplate?: boolean } = {},
  ) {
    return storage.createProject({
      name,
      rootPath: `/projects/${name}`,
      description: 'Project description',
      isTemplate: false,
      ...options,
    });
  }

  async function createAgentConfig(projectId: string, providerName = 'claude') {
    const { id: providerId } = await storage.createProvider({ name: providerName });
    const { id: profileId } = await storage.createAgentProfile({ projectId, name: 'Coder' });
    const { id: providerConfigId } = await storage.createProfileProviderConfig({
      profileId,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    return { projectId, profileId, providerConfigId };
  }

  async function createTrackRoster() {
    const { id: projectId } = await createProject('Scoped roster');
    const config = await createAgentConfig(projectId);
    const track = await storage.createTrack(
      createTrackInput(projectId, 'inbox', { name: 'Inbox' }),
    );
    const inactive = await storage.createTrack(
      createTrackInput(projectId, 'setup', { status: 'failed' }),
    );
    const names = ['Builder', 'Lead', 'Planner', 'Reviewer'];
    const { main, copies, offline } = await storage.runInSyncTransaction(() => ({
      main: names.map((name) =>
        storage.createAgentInTransaction({ ...config, name, isProjectOwner: name === 'Lead' }),
      ),
      copies: names.map((name) =>
        storage.createAgentInTransaction({
          ...config,
          trackId: track.id,
          name,
          description: 'Inbox agent',
        }),
      ),
      offline: storage.createAgentInTransaction({ ...config, trackId: inactive.id, name: 'Lead' }),
    }));
    await storage.updateTrack(track.id, { ownerAgentId: copies[1].id });
    return { projectId, main, copies, track, inactive, offline };
  }

  async function startSession(agentId: string, startedAt: string) {
    const sessionId = randomUUID();
    const records = module.get(SessionRowStore);
    await records.insertSession({
      sessionId,
      agentId,
      epicId: null,
      tmuxSessionName: agentId,
      providerName: 'claude',
      now: startedAt,
      admit: () => undefined,
    });
    records.markBusy(sessionId, startedAt);
    module.get(TerminalSessionRegistry, { strict: false }).create(sessionId, agentId);
    return sessionId;
  }

  it('counts hidden and empty statuses in board order and splits root and child epics', async () => {
    const project = await createProject('Status counts');
    const board = (await storage.listStatuses(project.id)).items;
    const closed = await storage.createStatus({
      projectId: project.id,
      label: 'Closed to agents',
      color: '#000000',
      position: 100,
      mcpHidden: true,
    });
    const first = board[0];
    await storage.runInSyncTransaction(() => {
      const parent = storage.createEpicInTransaction({
        projectId: project.id,
        title: 'Root',
        statusId: closed.id,
        description: null,
        data: null,
        tags: [],
      });
      storage.createEpicInTransaction({
        projectId: project.id,
        title: 'Child',
        statusId: first.id,
        parentId: parent.id,
        description: null,
        data: null,
        tags: [],
      });
      for (let position = 101; position < 201; position++) {
        storage.createStatusInTransaction({
          projectId: project.id,
          label: `Empty ${position}`,
          color: '#000000',
          position,
        });
      }
    });

    const result = await progress.getProgress(project.id);
    expect(result.statuses).toHaveLength(board.length + 101);
    expect(result.statuses[0]).toEqual({
      id: first.id,
      label: first.label,
      position: first.position,
      hidden: false,
      topLevel: 0,
      subEpics: 1,
    });
    expect(result.statuses[board.length]).toEqual({
      id: closed.id,
      label: closed.label,
      position: 100,
      hidden: true,
      topLevel: 1,
      subEpics: 0,
    });
    expect(result.statuses.at(-1)).toMatchObject({
      label: 'Empty 200',
      position: 200,
      topLevel: 0,
      subEpics: 0,
    });
  });

  it('returns a capped recent page with exact totals, title projections and no archive statuses', async () => {
    const project = await createProject('Recent epics');
    const track = await storage.createTrack(createTrackInput(project.id));
    const [active] = (await storage.listStatuses(project.id)).items;
    const archive = await storage.createStatus({
      projectId: project.id,
      label: 'In ARCHIVes',
      color: '#000000',
      position: 100,
    });
    const setUpdatedAt = sqlite.prepare('UPDATE epics SET updated_at = ? WHERE id = ?');
    const latest = await storage.runInSyncTransaction(() => {
      const rows = Array.from({ length: 51 }, (_, index) => {
        const epic = storage.createEpicInTransaction({
          projectId: project.id,
          title: `Epic ${index}`,
          trackId: index === 49 ? track.id : null,
          statusId: active.id,
          description: 'Long details',
          data: { internal: true },
          tags: [],
        });
        const updatedAt = new Date(index * 1000).toISOString();
        setUpdatedAt.run(updatedAt, epic.id);
        return { ...epic, updatedAt };
      });
      const archived = storage.createEpicInTransaction({
        projectId: project.id,
        title: 'Archived epic',
        statusId: archive.id,
        description: null,
        data: null,
        tags: [],
      });
      setUpdatedAt.run(new Date(100_000).toISOString(), archived.id);
      return rows[50];
    });

    const defaults = await progress.getProgress(project.id);
    expect(defaults.recentEpics.items).toHaveLength(20);
    const result = await progress.getProgress(project.id, 1000);
    expect(result.recentEpics.total).toBe(51);
    expect(result.recentEpics.items.map(({ title }) => title)).toEqual(
      Array.from({ length: 50 }, (_, index) => `Epic ${50 - index}`),
    );
    expect(result.recentEpics.items[0]).toEqual({
      id: latest.id,
      trackId: null,
      parentId: null,
      title: latest.title,
      statusId: active.id,
      statusLabel: active.label,
      agentId: null,
      agentName: null,
      updatedAt: latest.updatedAt,
    });
    expect(result.recentEpics.items[1]).toMatchObject({ trackId: track.id, agentId: null });
  });

  it('keeps same-named agents and teams in their own scope, including an empty team', async () => {
    const { projectId, main, copies, track, inactive, offline } = await createTrackRoster();
    const teams = module.get(TeamsService);
    const mainTeam = await teams.createTeam({
      projectId,
      name: 'Builders',
      teamLeadAgentId: main[0].id,
      memberAgentIds: [main[0].id],
    });
    const copyTeam = await teams.createTeam({
      projectId,
      trackId: track.id,
      name: mainTeam.name,
      teamLeadAgentId: copies[0].id,
      memberAgentIds: [copies[0].id, copies[1].id],
    });
    const empty = await module.get(TeamsStore).createTeam({
      projectId,
      trackId: track.id,
      name: 'Empty',
      memberAgentIds: [],
    });

    const context = await progress.getContext(projectId);
    expect(context.agents).toEqual(
      main.map(({ id, name, description, isProjectOwner, disabled }) => ({
        id,
        name,
        description,
        isProjectOwner,
        disabled,
      })),
    );
    expect(context.teams).toEqual([
      {
        id: mainTeam.id,
        name: mainTeam.name,
        leadAgentId: main[0].id,
        memberAgentIds: [main[0].id],
      },
    ]);
    expect(context.tracks).toEqual([
      {
        id: track.id,
        name: 'Inbox',
        slug: 'inbox',
        status: 'active',
        ownerAgentId: copies[1].id,
        agents: copies.map(({ id, name }) => ({
          id,
          name,
          description: 'Inbox agent',
          disabled: false,
        })),
        teams: [
          {
            id: copyTeam.id,
            name: mainTeam.name,
            leadAgentId: copies[0].id,
            memberAgentIds: expect.arrayContaining([copies[0].id, copies[1].id]),
          },
          { id: empty.id, name: empty.name, leadAgentId: null, memberAgentIds: [] },
        ],
      },
      {
        id: inactive.id,
        name: 'setup',
        slug: 'setup',
        status: 'failed',
        ownerAgentId: null,
        agents: [{ id: offline.id, name: 'Lead', description: null, disabled: false }],
        teams: [],
      },
    ]);
    expect(context.tracks[0].teams[0].memberAgentIds).toHaveLength(2);
  });

  it('joins tasks and live sessions by copy ID and counts long waits across Main and tracks', async () => {
    const { projectId, main, copies, track, inactive, offline } = await createTrackRoster();
    const [status] = (await storage.listStatuses(projectId)).items;
    const task = { projectId, statusId: status.id, description: null, data: null, tags: [] };
    const mainTask = await storage.createEpic({ ...task, agentId: main[1].id, title: 'Main work' });
    const copyTask = await storage.createEpic({
      ...task,
      trackId: track.id,
      agentId: copies[1].id,
      title: 'Inbox work',
    });
    const age = PENDING_ASK_QUESTION_TTL_MS * 2;
    const now = 2_000_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const startedAt = new Date(now - age).toISOString();
    const sessions = await Promise.all(copies.map(({ id }) => startSession(id, startedAt)));
    module.get(SessionRowStore).markIdle(sessions[0], startedAt);
    const questions = module.get(PendingAskUserQuestionService);
    const pending = {
      projectId,
      sessionId: sessions[1],
      agentId: copies[1].id,
      claudeSessionId: 'claude-copy',
      toolUseId: 'ask',
      questions: [],
      now: now - age,
    };
    questions.set(pending);
    // A missed close must not inflate the age of the replacement, even past detail expiry.
    const currentAge = age - 60_000;
    questions.set({ ...pending, toolUseId: 'another', now: now - currentAge });

    const detail = await progress.getProgress(projectId);
    expect(detail.agents).toMatchObject(
      main.map(({ id, isProjectOwner }) => ({
        id,
        isProjectOwner,
        online: false,
        sessionId: null,
        waitingQuestion: false,
      })),
    );
    expect(detail.agents[1].currentTask?.id).toBe(mainTask.id);
    expect(detail.tracks).toMatchObject([
      {
        id: track.id,
        name: 'Inbox',
        slug: 'inbox',
        status: 'active',
        ownerAgentId: copies[1].id,
        agents: copies.map(({ id, name }, index) => ({
          id,
          name,
          online: true,
          sessionId: sessions[index],
          waitingQuestion: index === 1,
          currentTask: index === 1 ? { id: copyTask.id } : null,
        })),
      },
      {
        id: inactive.id,
        status: 'failed',
        ownerAgentId: null,
        agents: [{ id: offline.id, online: false, sessionId: null, currentTask: null }],
      },
    ]);
    expect(detail.tracks[0]).not.toHaveProperty('teams');
    expect(detail.tracks[0].agents[1]).not.toHaveProperty('isProjectOwner');
    expect(detail.recentEpics.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: copyTask.id, trackId: track.id, agentId: copies[1].id }),
        expect.objectContaining({ id: mainTask.id, trackId: null, agentId: main[1].id }),
      ]),
    );
    expect(detail.waitingOnUser).toMatchObject({ questions: 1, oldestQuestionAgeMs: currentAge });
    const live = async () => (await progress.listProgress()).items[0].live;
    expect(await live()).toMatchObject({ agentsOnline: 4, agentsBusy: 3, waitingQuestions: 1 });

    const mainSession = await startSession(main[1].id, startedAt);
    questions.set({ ...pending, sessionId: mainSession, agentId: main[1].id, now });
    expect(await live()).toMatchObject({ agentsOnline: 5, agentsBusy: 4, waitingQuestions: 2 });
    expect((await progress.getProgress(projectId)).waitingOnUser).toMatchObject({
      questions: 2,
      oldestQuestionAgeMs: currentAge,
    });
    questions.clearBySession(mainSession);
    questions.clearBySession(sessions[1]);
    expect(await live()).toMatchObject({ waitingQuestions: 0 });
    expect((await progress.getProgress(projectId)).waitingOnUser).toMatchObject({
      questions: 0,
      oldestQuestionAgeMs: null,
    });
  });

  it('joins a live session beyond the first 100 agents and keeps long waits until answered', async () => {
    const project = await createProject('Large roster');
    const config = await createAgentConfig(project.id);
    const agent = await storage.runInSyncTransaction(() => {
      const roster = Array.from({ length: 101 }, (_, index) =>
        storage.createAgentInTransaction({
          ...config,
          name: `Agent ${String(index).padStart(3, '0')}`,
          isProjectOwner: index === 100,
        }),
      );
      return roster[100];
    });
    const age = PENDING_ASK_QUESTION_TTL_MS * 2;
    const now = 2_000_000_000_000;
    const startedAt = new Date(now - age).toISOString();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const sessionId = await startSession(agent.id, startedAt);
    const questions = module.get(PendingAskUserQuestionService);
    questions.set({
      projectId: project.id,
      sessionId,
      agentId: agent.id,
      claudeSessionId: 'claude-100',
      toolUseId: 'ask',
      questions: [],
      now: now - age,
    });
    const sessions = module.get(SessionsService);
    const presence = jest.spyOn(sessions, 'getAgentPresence');

    const result = await progress.getProgress(project.id);
    expect(result.agents).toHaveLength(101);
    expect(result.agents[100]).toEqual({
      id: agent.id,
      name: agent.name,
      isProjectOwner: true,
      disabled: false,
      online: true,
      sessionId,
      activityState: 'busy',
      turnActivityState: 'busy',
      busySince: startedAt,
      turnBusySince: startedAt,
      idleSince: null,
      lastActivityAt: startedAt,
      waitingQuestion: true,
      currentTask: null,
      recentSteps: [],
    });
    expect(result.waitingOnUser).toEqual({
      questions: 1,
      oldestQuestionAgeMs: age,
      vaultRequests: 0,
      items: [
        {
          requestId: questions.getOpenQuestion(sessionId)!.requestId,
          revision: 1,
          agentId: agent.id,
          sessionId,
          kind: 'question',
          source: 'native',
          provider: 'claude',
          subagent: false,
          uncertain: false,
          ageMs: age,
          answerBy: 'terminal',
        },
      ],
    });

    const other = await createProject('Other local project');
    presence.mockClear();
    const list = await progress.listProgress();
    expect(list.items).toHaveLength(2);
    expect(list.items.find(({ id }) => id === project.id)?.live).toEqual({
      agentsOnline: 1,
      agentsBusy: 1,
      waitingQuestions: 1,
      vaultRequests: 0,
    });
    expect(list.items.find(({ id }) => id === other.id)?.live).toEqual({
      agentsOnline: 0,
      agentsBusy: 0,
      waitingQuestions: 0,
      vaultRequests: 0,
    });
    expect(presence.mock.calls).toEqual([[]]);

    const open = questions.getOpenQuestion(sessionId)!;
    questions.setHook(open, 'waiting');
    questions.setHook(open, 'lost');
    expect((await progress.getProgress(project.id)).waitingOnUser).toMatchObject({
      questions: 1,
      uncertain: 1,
      items: [{ uncertain: true, answerBy: 'terminal' }],
    });
    questions.clearBySession(sessionId);
    expect((await progress.getProgress(project.id)).waitingOnUser).toMatchObject({
      questions: 0,
      oldestQuestionAgeMs: null,
    });
  });

  it.each([
    ['a quiet tool run keeps the turn busy', 'busy', 'idle', 1],
    ['output after Stop does not make an idle turn busy', 'idle', 'busy', 0],
  ] as const)(
    'counts busy agents by the provider turn: %s',
    async (_case, turn, terminal, busy) => {
      const project = await createProject('Turn state');
      const config = await createAgentConfig(project.id);
      const agent = await storage.createAgent({ ...config, name: 'Worker' });
      const at = new Date().toISOString();
      const { items: statuses } = await storage.listStatuses(project.id);
      const [{ id: statusId, label: statusLabel }] = statuses;
      const task = await storage.createEpic({
        projectId: project.id,
        agentId: agent.id,
        title: 'Update the progress read',
        statusId,
        description: null,
        data: null,
        tags: [],
      });
      const sessionId = await startSession(agent.id, at);
      if (turn === 'idle') module.get(SessionRowStore).markIdle(sessionId, at);
      module.get(SessionStepStore).replace(sessionId, [
        { toolCallId: 'test', label: 'Bash: Run tests' },
        { toolCallId: 'read', label: 'Read: package.json' },
        { toolCallId: 'search', label: 'Grep' },
      ]);
      // The attached terminal's own activity, which follows output rather than the turn.
      const terminalAt = Date.now();
      const terminalSession = {
        getActivityState: (): ActivityState => ({
          lastDataAt: terminalAt,
          lastInputAt: null,
          busySince: terminal === 'busy' ? terminalAt : null,
          idleSince: terminal === 'idle' ? terminalAt : null,
          subscriberCount: 1,
          hasAuthority: true,
        }),
      } as unknown as TerminalSession;
      const registry = module.get(TerminalSessionRegistry, { strict: false });
      jest
        .spyOn(registry, 'get')
        .mockImplementation((id) => (id === sessionId ? terminalSession : undefined));

      const detail = await progress.getProgress(project.id);
      expect(detail.agents[0]).toMatchObject({
        activityState: terminal,
        turnActivityState: turn,
        currentTask: { id: task.id, title: task.title, statusLabel, updatedAt: task.updatedAt },
        recentSteps: turn === 'busy' ? ['Bash: Run tests', 'Read: package.json', 'Grep'] : [],
      });
      const list = await progress.listProgress();
      expect(list.items.find(({ id }) => id === project.id)?.live).toMatchObject({
        agentsOnline: 1,
        agentsBusy: busy,
      });
    },
  );

  it('names the enabled agents of the project, Main and tracks, whose account is at its limit', async () => {
    const project = await createProject('Limited');
    const other = await createProject('Same account');
    const config = await createAgentConfig(project.id, 'codex');
    const { providerId } = await storage.getProfileProviderConfig(config.providerConfigId);
    await storage.updateProvider(providerId, { binPath: '/usr/bin/codex' });
    const { id: claudeId } = await storage.createProvider({ name: 'claude' });
    const { id: claudeConfigId } = await storage.createProfileProviderConfig({
      profileId: config.profileId,
      providerId: claudeId,
      name: 'claude',
      options: null,
      env: null,
    });
    const track = await storage.createTrack(createTrackInput(project.id));
    const { id: otherProfileId } = await storage.createAgentProfile({
      projectId: other.id,
      name: 'Coder',
    });
    const { id: otherConfigId } = await storage.createProfileProviderConfig({
      profileId: otherProfileId,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const agents = await storage.runInSyncTransaction(() => {
      const create = (name: string, extra: { trackId?: string; providerConfigId?: string } = {}) =>
        storage.createAgentInTransaction({ ...config, ...extra, name });
      const main = Array.from({ length: 21 }, (_, index) => create(`Main ${index}`));
      const copy = create('Copy', { trackId: track.id });
      const disabled = create('Disabled');
      create('Other provider', { providerConfigId: claudeConfigId });
      storage.createAgentInTransaction({
        projectId: other.id,
        profileId: otherProfileId,
        providerConfigId: otherConfigId,
        name: 'Foreign',
      });
      return { enabled: [...main, copy].map(({ id }) => id), disabled };
    });
    sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(agents.disabled.id);

    const listAgents = jest.spyOn(storage, 'listAgents');
    const readConfig = jest.spyOn(module.get(SettingsService), 'getProviderUsageConfig');
    const quiet = await progress.getProgress(project.id);
    expect(quiet).not.toHaveProperty('providerLimits');
    expect(listAgents).not.toHaveBeenCalled();
    expect(readConfig).not.toHaveBeenCalled();

    checkUsage.mockResolvedValue({
      kind: 'ok',
      windows: [
        { id: 'weekly', label: 'Weekly limit', kind: 'weekly', usedPercent: 93, resetsAt: null },
      ],
      extras: [],
      plan: null,
      source: 'cli',
    });
    const resolved = await module
      .get(ProviderUsageAccountsService, { strict: false })
      .resolveForAgent(agents.enabled[0]);
    await module.get(ProviderUsageService, { strict: false }).requestCheck(resolved!);

    const { providerLimits, ...rest } = await progress.getProgress(project.id);
    expect({ ...rest, asOf: quiet.asOf }).toEqual(quiet);
    expect(providerLimits?.accounts).toMatchObject([
      {
        provider: 'codex',
        agentCount: 22,
        windows: [{ state: 'near_limit', remainingPercent: 7 }],
      },
    ]);
    const { agentIds } = providerLimits!.accounts[0];
    expect(agentIds).toHaveLength(20);
    expect(agents.enabled).toEqual(expect.arrayContaining(agentIds));
    expect((await progress.getProgress(other.id)).providerLimits?.accounts[0].agentCount).toBe(1);
    expect(checkUsage).toHaveBeenCalledTimes(1);
  });

  it('answers without an agent whose account cannot be resolved, and leaves an idle agent idle', async () => {
    const project = await createProject('Replaced profile');
    const config = await createAgentConfig(project.id, 'codex');
    const { providerId } = await storage.getProfileProviderConfig(config.providerConfigId);
    await storage.updateProvider(providerId, { binPath: '/usr/bin/codex' });
    const agent = await storage.createAgent({ ...config, name: 'Coder' });
    const { id: brokenProfileId } = await storage.createAgentProfile({
      projectId: project.id,
      name: 'Broken',
    });
    const { id: brokenConfigId } = await storage.createProfileProviderConfig({
      profileId: brokenProfileId,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    await storage.createAgent({
      projectId: project.id,
      profileId: brokenProfileId,
      providerConfigId: brokenConfigId,
      name: 'Broken',
    });
    const startedAt = new Date().toISOString();
    module.get(SessionRowStore).markIdle(await startSession(agent.id, startedAt), startedAt);
    const usage = module.get(ProviderUsageService, { strict: false });
    const resolved = await module
      .get(ProviderUsageAccountsService, { strict: false })
      .resolveForAgent(agent.id);
    const check = async (usedPercent: number) => {
      const window = { id: 'weekly', label: 'Weekly limit', kind: 'weekly' as const };
      checkUsage.mockResolvedValueOnce({
        kind: 'ok',
        windows: [{ ...window, usedPercent, resetsAt: null }],
        extras: [],
        plan: null,
        source: 'cli',
      });
      await usage.requestCheck(resolved!);
      return progress.getProgress(project.id);
    };
    const read = storage.listProfileProviderConfigsByProfile.bind(storage);
    jest
      .spyOn(storage, 'listProfileProviderConfigsByProfile')
      .mockImplementation((id) =>
        id === brokenProfileId ? Promise.reject(new Error('replaced')) : read(id),
      );

    const limited = await check(100);
    expect(limited.providerLimits?.accounts).toMatchObject([
      { agentIds: [agent.id], agentCount: 1 },
    ]);
    const cleared = await check(3);
    expect(cleared).not.toHaveProperty('providerLimits');
    expect(cleared.agents).toEqual(limited.agents);
    expect(cleared.agents).toContainEqual(
      expect.objectContaining({ id: agent.id, online: true, turnActivityState: 'idle' }),
    );
  });

  it('returns the original guide content from the first tagged import row even in the same millisecond', async () => {
    const project = await createProject('Guide');
    const config = await createAgentConfig(project.id, 'codex');
    const owner = await storage.createAgent({
      ...config,
      name: 'Owner',
      description: 'Project lead',
      isProjectOwner: true,
    });
    const team = await module.get(TeamsService).createTeam({
      projectId: project.id,
      name: 'Builders',
      teamLeadAgentId: owner.id,
      memberAgentIds: [owner.id],
    });
    expect((await progress.getContext(project.id)).howItWorks).toBeNull();
    jest.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
    const content = '  # How to work\n\n' + 'Long guide text. '.repeat(20);
    const [first, second] = await storage.runInSyncTransaction(() => {
      const guide = storage.createPromptInTransaction({
        projectId: project.id,
        title: 'Z First',
        content,
        tags: [HOW_IT_WORKS_TAG],
      });
      const laterGuide = storage.createPromptInTransaction({
        projectId: project.id,
        title: 'A Second',
        content: 'Different guide',
        tags: [HOW_IT_WORKS_TAG],
      });
      return [guide, laterGuide];
    });
    expect(Date.parse(second.createdAt)).toBeGreaterThan(Date.parse(first.createdAt));

    expect(await progress.getContext(project.id)).toMatchObject({
      howItWorks: { promptId: first.id, title: first.title, content },
      teams: [{ id: team.id, name: team.name, leadAgentId: owner.id, memberAgentIds: [owner.id] }],
      agents: [
        {
          id: owner.id,
          name: owner.name,
          description: 'Project lead',
          isProjectOwner: true,
          disabled: false,
        },
      ],
    });
    await storage.updatePrompt(first.id, { content: ' \n ' }, first.version);
    expect((await progress.getContext(project.id)).howItWorks).toBeNull();
  });

  it('filters abandoned and template projects before paging a claimed VM workspace', async () => {
    claimed.mockReturnValue(true);
    const workspace = await storage.createProjectWorkspace('Engineering');
    const options = { workspaceId: workspace.id };
    const owned = await createProject('Owned', options);
    const abandoned = await createProject('Abandoned', options);
    await createProject('Template', { ...options, isTemplate: true });
    await createProject('Another workspace');
    writeAbandonedProjects(sqlite, [abandoned.id]);

    const page = await progress.listProgress({ ...options, limit: 1 });
    expect(page).not.toHaveProperty('roster');
    expect(page.total).toBe(1);
    expect(page).toMatchObject({ limit: 1, offset: 0, items: [{ id: owned.id, remote: null }] });
    const empty = await progress.listProgress({ ...options, offset: 1 });
    expect(empty).not.toHaveProperty('roster');
    expect(empty).toMatchObject({
      total: 1,
      offset: 1,
      items: [],
    });
  });

  it.each(['remote', 'detaching'] as const)(
    'shows mirrored counts and no live values for a %s project at Home',
    async (state) => {
      const project = await createProject('Mirror');
      const remote = await storage.createRemote({
        name: 'VM',
        kind: 'address',
        baseUrl: 'https://vm.example',
      });
      const [status] = (await storage.listStatuses(project.id)).items;
      const parent = await storage.createEpic({
        projectId: project.id,
        title: 'Root epic',
        statusId: status.id,
        description: null,
        data: null,
        tags: [],
      });
      const child = await storage.createEpic({
        projectId: project.id,
        title: 'Child epic',
        statusId: status.id,
        parentId: parent.id,
        description: null,
        data: null,
        tags: [],
      });
      const latestEpicUpdateAt = '2099-12-01T10:00:00.000Z';
      sqlite
        .prepare('UPDATE epics SET updated_at = ? WHERE id = ?')
        .run(latestEpicUpdateAt, child.id);
      await module.get(SettingsService).setProjectTemplateMetadata(project.id, {
        templateSlug: 'mirrored-template',
        installedVersion: '1.2.3',
        registryUrl: 'https://registry.example',
        installedAt: parent.createdAt,
      });
      await storage.createRemoteProjectBinding({ projectId: project.id, remoteId: remote.id });
      await storage.updateRemoteProjectBinding(project.id, { state });

      expect(await progress.listProgress()).toMatchObject({
        total: 1,
        items: [
          {
            id: project.id,
            name: project.name,
            remote: { id: remote.id, name: remote.name },
            live: null,
            templateMetadata: { slug: 'mirrored-template', version: '1.2.3', source: 'registry' },
            statuses: [
              { id: status.id, label: status.label, topLevel: 1 },
              ...(await storage.listStatuses(project.id)).items
                .slice(1)
                .map(({ id, label }) => ({ id, label, topLevel: 0 })),
            ],
            latestEpicUpdateAt,
          },
        ],
      });
    },
  );

  it('counts locally raised Vault requests on a claimed VM and ignores mirrors on Home', async () => {
    const project = await createProject('Vault project');
    const other = await createProject('Other Vault project');
    const vault = module.get(VaultRequestStore);
    const { request } = await vault.add({
      projectId: project.id,
      sessionId: 'session',
      agentId: 'agent',
      agentName: 'Coder',
      familySlug: null,
      type: 'create',
      name: 'SECRET_NAME',
      description: 'Secret description',
      kind: 'secret',
      entryId: null,
    });

    claimed.mockReturnValue(true);
    expect(
      (await progress.listProgress()).items.find(({ id }) => id === project.id)?.live
        ?.vaultRequests,
    ).toBe(1);
    const owned = await progress.getProgress(project.id);
    expect(owned.waitingOnUser.vaultRequests).toBe(1);
    expect(JSON.stringify(owned)).not.toContain(request.name);

    claimed.mockReturnValue(false);
    await vault.syncRemote(
      'vm',
      [{ ...request, requestId: randomUUID(), projectId: other.id }],
      1000,
    );
    expect((await progress.getProgress(other.id)).waitingOnUser.vaultRequests).toBe(0);
  });
});
