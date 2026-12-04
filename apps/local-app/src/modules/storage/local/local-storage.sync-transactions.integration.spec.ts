import { ValidationError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type {
  Agent,
  CreateScheduledEpic,
  CreateSubscriber,
  CreateWatcher,
  Project,
} from '../models/domain.models';
import { TransactionRunner } from '../db/transaction-runner';
import { LocalStorageService } from './local-storage.service';

describe('LocalStorageService - synchronous transaction atomicity', () => {
  let sqlite: Database.Database;
  let service: LocalStorageService;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    const db = drizzle(sqlite);
    sqlite.pragma('foreign_keys = ON');
    service = new LocalStorageService(db);
  });

  afterEach(() => {
    sqlite.close();
  });

  async function createProject(name = `Project-${randomUUID()}`): Promise<Project> {
    return service.createProject({
      name,
      description: null,
      rootPath: `/tmp/${name}`,
      isTemplate: false,
    });
  }

  async function createAgent(projectId: string, name: string): Promise<Agent> {
    const provider = await service.createProvider({ name: `provider-${name}` });
    const profile = await service.createAgentProfile({
      projectId,
      name: `profile-${name}`,
    });
    const config = await service.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: `config-${name}`,
      options: null,
      env: null,
    });
    return service.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name,
    });
  }

  function insertSession(id: string, agentId: string, status: 'stopped' | 'failed'): void {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO sessions (
           id, agent_id, tmux_session_id, status, started_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, agentId, `tmux-${id}`, status, now, now, now);
  }

  function insertSkill(id: string, sourceName: string): void {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO skills (id, slug, name, display_name, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, `${sourceName}/${id}`, id, id, sourceName, now, now);
  }

  // Real SQLite is the cheapest layer that can observe each write before and after rollback.
  describe('replace participants', () => {
    async function seedParticipants() {
      const project = await createProject();
      const projectId = project.id;
      const statusInput = { projectId, label: 'Existing status', color: '#567890', position: 50 };
      const status = await service.createStatus(statusInput);
      const unusedStatus = await service.createStatus({
        ...statusInput,
        label: 'Unused',
        position: 51,
      });
      const epic = await service.createEpic({
        projectId,
        title: 'Existing epic',
        description: null,
        statusId: status.id,
        tags: ['planning'],
        data: null,
      });
      const promptInput = {
        projectId,
        title: 'Existing prompt',
        content: 'Steps',
        tags: ['planning'],
      };
      const prompt = await service.createPrompt(promptInput);
      const agent = await createAgent(projectId, 'Existing agent');
      const otherAgent = await createAgent(projectId, 'Other agent');
      const unusedProfile = await service.createAgentProfile({ projectId, name: 'Unused profile' });
      const provider = await service.getProfileProviderConfig(agent.providerConfigId);
      const agentInput = {
        projectId,
        name: 'New agent',
        profileId: agent.profileId,
        providerConfigId: agent.providerConfigId,
      };
      const configInput = {
        profileId: agent.profileId,
        providerId: provider.providerId,
        name: 'New config',
        options: null,
        env: null,
      };
      const watcherInput: CreateWatcher = {
        projectId,
        name: 'Existing watcher',
        description: null,
        enabled: true,
        scope: 'all',
        scopeFilterId: null,
        pollIntervalMs: 1000,
        viewportLines: 50,
        idleAfterSeconds: 0,
        condition: { type: 'contains', pattern: 'match' },
        cooldownMs: 1000,
        cooldownMode: 'time',
        eventName: 'watcher.match',
      };
      const watcher = await service.createWatcher(watcherInput);
      const subscriberInput: CreateSubscriber = {
        projectId,
        name: 'Existing subscriber',
        description: null,
        enabled: true,
        eventName: 'epic.updated',
        eventFilter: null,
        actionType: 'send_message',
        actionInputs: {},
        delayMs: 0,
        cooldownMs: 0,
        retryOnError: false,
        groupName: null,
        position: 0,
        priority: 0,
      };
      const subscriber = await service.createSubscriber(subscriberInput);
      const scheduleInput: CreateScheduledEpic = {
        projectId,
        name: 'Existing schedule',
        enabled: true,
        cronExpression: '0 * * * *',
        timezone: 'UTC',
        titleTemplate: 'Scheduled task',
        descriptionTemplate: null,
        templateStatusId: null,
        templateParentEpicId: null,
        templateAgentId: null,
        templateTags: [],
        allowOverlap: false,
        missedRunPolicy: 'skip',
      };
      const schedule = await service.createScheduledEpic(scheduleInput);
      insertSession('participant-session', otherAgent.id, 'stopped');
      return {
        projectId,
        statusInput,
        status,
        unusedStatus,
        epic,
        promptInput,
        prompt,
        agent,
        otherAgent,
        unusedProfile,
        agentInput,
        configInput,
        watcherInput,
        watcher,
        subscriberInput,
        subscriber,
        scheduleInput,
        schedule,
      };
    }

    function rowValues(select: string, id: string): () => unknown[] {
      return () => sqlite.prepare(select).pluck().all(id);
    }

    function mutation<Args extends unknown[]>(
      writeSync: (...args: Args) => unknown,
      args: Args,
      observe: () => unknown,
      changed: unknown,
    ) {
      return {
        sync: () => writeSync(...args),
        observe,
        changed,
      };
    }

    type Fixture = Awaited<ReturnType<typeof seedParticipants>>;
    const participants = {
      createProjectShell: () =>
        mutation(
          service.createProjectShellInTransaction,
          [
            {
              name: 'New project shell',
              rootPath: '/tmp/new-shell',
              description: null,
              isTemplate: false,
            },
          ],
          rowValues('SELECT name FROM projects WHERE root_path = ?', '/tmp/new-shell'),
          ['New project shell'],
        ),
      createStatus: (f: Fixture) =>
        mutation(
          service.createStatusInTransaction,
          [{ ...f.statusInput, label: 'New status', position: 52 }],
          rowValues('SELECT label FROM statuses WHERE label = ?', 'New status'),
          ['New status'],
        ),
      updateStatus: (f: Fixture) =>
        mutation(
          service.updateStatusInTransaction,
          [f.status.id, { label: 'Renamed status' }],
          rowValues('SELECT label FROM statuses WHERE id = ?', f.status.id),
          ['Renamed status'],
        ),
      deleteStatus: (f: Fixture) =>
        mutation(
          service.deleteStatusInTransaction,
          [f.unusedStatus.id],
          rowValues('SELECT id FROM statuses WHERE id = ?', f.unusedStatus.id),
          [],
        ),
      updateEpicsStatus: (f: Fixture) =>
        mutation(
          service.updateEpicsStatusInTransaction,
          [f.status.id, f.unusedStatus.id],
          rowValues('SELECT status_id FROM epics WHERE id = ?', f.epic.id),
          [f.unusedStatus.id],
        ),
      updateEpic: (f: Fixture) =>
        mutation(
          service.updateEpicInTransaction,
          [f.epic.id, { title: 'Renamed epic' }, f.epic.version],
          rowValues('SELECT title FROM epics WHERE id = ?', f.epic.id),
          ['Renamed epic'],
        ),
      createPrompt: (f: Fixture) =>
        mutation(
          service.createPromptInTransaction,
          [{ ...f.promptInput, title: 'New prompt', tags: ['new-tag'] }],
          () =>
            service
              .listPromptsSync({ projectId: f.projectId, q: 'New prompt' })
              .items.map((p) => [...p.tags].sort()),
          [['new-tag', 'type:custom']],
        ),
      createPromptFromSnapshot: (f: Fixture) =>
        mutation(
          service.createPromptFromSnapshotInTransaction,
          [
            {
              ...f.promptInput,
              title: 'Snapshot prompt',
              tags: ['CUSTOM', 'System', 'project-tag'],
            },
          ],
          () =>
            service
              .listPromptsSync({ projectId: f.projectId, q: 'Snapshot prompt' })
              .items.map((p) => [...p.tags].sort()),
          [['CUSTOM', 'System', 'project-tag']],
        ),
      deletePrompt: (f: Fixture) =>
        mutation(
          service.deletePromptInTransaction,
          [f.prompt.id],
          rowValues('SELECT id FROM prompts WHERE id = ?', f.prompt.id),
          [],
        ),
      createAgentProfile: (f: Fixture) =>
        mutation(
          service.createAgentProfileInTransaction,
          [{ projectId: f.projectId, name: 'New profile' }],
          rowValues('SELECT name FROM agent_profiles WHERE name = ?', 'New profile'),
          ['New profile'],
        ),
      deleteAgentProfile: (f: Fixture) =>
        mutation(
          service.deleteAgentProfileInTransaction,
          [f.unusedProfile.id],
          rowValues('SELECT id FROM agent_profiles WHERE id = ?', f.unusedProfile.id),
          [],
        ),
      createProfileProviderConfig: (f: Fixture) =>
        mutation(
          service.createProfileProviderConfigInTransaction,
          [f.configInput],
          rowValues(
            'SELECT position FROM profile_provider_configs WHERE name = ?',
            f.configInput.name,
          ),
          [1],
        ),
      createAgent: (f: Fixture) =>
        mutation(
          service.createAgentInTransaction,
          [f.agentInput],
          rowValues('SELECT name FROM agents WHERE name = ?', f.agentInput.name),
          [f.agentInput.name],
        ),
      updateAgent: (f: Fixture) =>
        mutation(
          service.updateAgentInTransaction,
          [f.agent.id, { name: 'Renamed agent' }],
          rowValues('SELECT name FROM agents WHERE id = ?', f.agent.id),
          ['Renamed agent'],
        ),
      deleteAgent: (f: Fixture) =>
        mutation(
          service.deleteAgentInTransaction,
          [f.agent.id, { presets: 'keep' }],
          rowValues('SELECT id FROM agents WHERE id = ?', f.agent.id),
          [],
        ),
      createWatcher: (f: Fixture) =>
        mutation(
          service.createWatcherInTransaction,
          [{ ...f.watcherInput, name: 'New watcher' }],
          rowValues('SELECT name FROM terminal_watchers WHERE name = ?', 'New watcher'),
          ['New watcher'],
        ),
      updateWatcher: (f: Fixture) =>
        mutation(
          service.updateWatcherInTransaction,
          [f.watcher.id, { name: 'Renamed watcher' }],
          rowValues('SELECT name FROM terminal_watchers WHERE id = ?', f.watcher.id),
          ['Renamed watcher'],
        ),
      deleteWatcher: (f: Fixture) =>
        mutation(
          service.deleteWatcherInTransaction,
          [f.watcher.id],
          rowValues('SELECT id FROM terminal_watchers WHERE id = ?', f.watcher.id),
          [],
        ),
      createSubscriber: (f: Fixture) =>
        mutation(
          service.createSubscriberInTransaction,
          [{ ...f.subscriberInput, name: 'New subscriber' }],
          rowValues('SELECT name FROM automation_subscribers WHERE name = ?', 'New subscriber'),
          ['New subscriber'],
        ),
      deleteSubscriber: (f: Fixture) =>
        mutation(
          service.deleteSubscriberInTransaction,
          [f.subscriber.id],
          rowValues('SELECT id FROM automation_subscribers WHERE id = ?', f.subscriber.id),
          [],
        ),
      createScheduledEpic: (f: Fixture) =>
        mutation(
          service.createScheduledEpicInTransaction,
          [{ ...f.scheduleInput, name: 'New schedule' }],
          rowValues('SELECT name FROM scheduled_epics WHERE name = ?', 'New schedule'),
          ['New schedule'],
        ),
      deleteScheduledEpic: (f: Fixture) =>
        mutation(
          service.deleteScheduledEpicInTransaction,
          [f.schedule.id],
          rowValues('SELECT id FROM scheduled_epics WHERE id = ?', f.schedule.id),
          [],
        ),
      parkSessionsFromAgents: (f: Fixture) =>
        mutation(
          service.parkSessionsFromAgentsInTransaction,
          [[f.otherAgent.id]],
          rowValues('SELECT agent_id FROM sessions WHERE id = ?', 'participant-session'),
          [null],
        ),
      applySessionPlan: (f: Fixture) =>
        mutation(
          service.applySessionPlanInTransaction,
          [[{ sessionId: 'participant-session', newAgentId: f.agent.id }], []],
          rowValues('SELECT agent_id FROM sessions WHERE id = ?', 'participant-session'),
          [f.agent.id],
        ),
    };

    describe.each(Object.entries(participants))('%s', (_name, setup) => {
      const rollback = new Error('Abort after observing the write');

      it('rolls the synchronous entry back with the queued owner', async () => {
        const operation = setup(await seedParticipants());
        const before = operation.observe();
        expect(before).not.toEqual(operation.changed);

        await expect(
          new TransactionRunner(sqlite).runImmediateQueued(() => {
            operation.sync();
            expect(operation.observe()).toEqual(operation.changed);
            throw rollback;
          }),
        ).rejects.toBe(rollback);
        expect(operation.observe()).toEqual(before);
      });
    });
  });

  it('rejects a thenable from the synchronous storage opener', async () => {
    if (false) {
      // @ts-expect-error Synchronous transaction callbacks cannot return promises.
      await service.runInSyncTransaction(async () => 1);
      // @ts-expect-error A promise in a union still makes the callback unsafe.
      await service.runInSyncTransaction(() => (Math.random() ? 1 : Promise.resolve(1)));
    }

    await expect(
      service.runInSyncTransaction<unknown>(() => ({ then: () => undefined })),
    ).rejects.toThrow('runImmediateQueuedOrJoin callback must be synchronous');
  });

  it('rolls back all create-core changes when its synchronous transaction fails', async () => {
    await expect(
      service.runInSyncTransaction(() => {
        const project = service.createProjectShellInTransaction({
          name: 'Rollback Test Project',
          description: 'Should not persist',
          rootPath: '/test/rollback',
          isTemplate: false,
        });
        service.createStatusInTransaction({
          projectId: project.id,
          label: 'Backlog',
          color: '#6c757d',
          position: 0,
        });
        service.createPromptInTransaction({
          projectId: project.id,
          title: 'Test Prompt',
          content: 'Test content',
          tags: [],
        });
        service.createAgentProfileInTransaction({
          projectId: project.id,
          name: 'Test Profile',
          familySlug: null,
          systemPrompt: null,
          instructions: null,
          temperature: null,
          maxTokens: null,
        });

        throw new ValidationError('Profile mapping missing for agent Test Agent');
      }),
    ).rejects.toThrow(ValidationError);

    const projects = sqlite.prepare('SELECT * FROM projects').all();
    expect(projects).toHaveLength(0);

    const statuses = sqlite.prepare('SELECT * FROM statuses').all();
    expect(statuses).toHaveLength(0);

    const prompts = sqlite.prepare('SELECT * FROM prompts').all();
    expect(prompts).toHaveLength(0);

    const profiles = sqlite.prepare('SELECT * FROM agent_profiles').all();
    expect(profiles).toHaveLength(0);

    const agents = sqlite.prepare('SELECT * FROM agents').all();
    expect(agents).toHaveLength(0);
  });

  it('rolls back a project and preceding default statuses when status creation fails', async () => {
    sqlite.exec(`
      CREATE TRIGGER fail_review_status_insert
      BEFORE INSERT ON statuses
      WHEN NEW.label = 'Review'
      BEGIN
        SELECT RAISE(FAIL, 'injected status failure');
      END;
    `);

    await expect(createProject('Failing-Project')).rejects.toThrow('injected status failure');

    expect(sqlite.prepare('SELECT * FROM projects').all()).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM statuses').all()).toEqual([]);
  });

  it('rolls back community source cleanup when enablement deletion fails', async () => {
    const source = await service.createCommunitySkillSource({
      name: 'community-source',
      repoOwner: 'owner',
      repoName: 'community-repo',
      branch: 'main',
    });
    await createProject('Community-Project');
    insertSkill('community-skill', source.name);

    sqlite.exec(`
      CREATE TRIGGER fail_community_enablement_delete
      BEFORE DELETE ON source_project_enabled
      WHEN OLD.source_name = 'community-source'
      BEGIN
        SELECT RAISE(FAIL, 'injected community enablement failure');
      END;
    `);

    await expect(service.deleteCommunitySkillSource(source.id)).rejects.toThrow(
      'injected community enablement failure',
    );

    expect(
      sqlite.prepare('SELECT id FROM community_skill_sources WHERE id = ?').get(source.id),
    ).toBeDefined();
    expect(
      sqlite.prepare('SELECT id FROM skills WHERE id = ?').get('community-skill'),
    ).toBeDefined();
    expect(
      sqlite
        .prepare('SELECT id FROM source_project_enabled WHERE source_name = ?')
        .get(source.name),
    ).toBeDefined();
  });

  it('rolls back local source cleanup when enablement deletion fails', async () => {
    const source = await service.createLocalSkillSource({
      name: 'local-source',
      folderPath: '/tmp/local-source',
    });
    await createProject('Local-Project');
    insertSkill('local-skill', source.name);

    sqlite.exec(`
      CREATE TRIGGER fail_local_enablement_delete
      BEFORE DELETE ON source_project_enabled
      WHEN OLD.source_name = 'local-source'
      BEGIN
        SELECT RAISE(FAIL, 'injected local enablement failure');
      END;
    `);

    await expect(service.deleteLocalSkillSource(source.id)).rejects.toThrow(
      'injected local enablement failure',
    );

    expect(
      sqlite.prepare('SELECT id FROM local_skill_sources WHERE id = ?').get(source.id),
    ).toBeDefined();
    expect(sqlite.prepare('SELECT id FROM skills WHERE id = ?').get('local-skill')).toBeDefined();
    expect(
      sqlite
        .prepare('SELECT id FROM source_project_enabled WHERE source_name = ?')
        .get(source.name),
    ).toBeDefined();
  });

  it('restores prior profile prompts when replacement insertion fails', async () => {
    const project = await createProject('Prompt-Project');
    const profile = await service.createAgentProfile({
      projectId: project.id,
      name: 'Prompt Profile',
    });
    const originalPrompt = await service.createPrompt({
      projectId: project.id,
      title: 'Original Prompt',
      content: 'original',
      tags: [],
    });
    const replacementPrompt = await service.createPrompt({
      projectId: project.id,
      title: 'Replacement Prompt',
      content: 'replacement',
      tags: [],
    });
    await service.setAgentProfilePrompts(profile.id, [originalPrompt.id]);

    sqlite.exec(`
      CREATE TRIGGER fail_replacement_prompt_insert
      BEFORE INSERT ON agent_profile_prompts
      WHEN NEW.prompt_id = '${replacementPrompt.id}'
      BEGIN
        SELECT RAISE(FAIL, 'injected prompt assignment failure');
      END;
    `);

    await expect(
      service.setAgentProfilePrompts(profile.id, [replacementPrompt.id]),
    ).rejects.toThrow('injected prompt assignment failure');

    const assignments = sqlite
      .prepare(
        'SELECT prompt_id FROM agent_profile_prompts WHERE profile_id = ? ORDER BY created_at',
      )
      .all(profile.id) as Array<{ prompt_id: string }>;
    expect(assignments).toEqual([{ prompt_id: originalPrompt.id }]);
  });

  // A SQLite trigger aborts the actual write so the test can verify transaction rollback.
  it.each(['name', 'family'])(
    'rolls back session deletion when a later %s move fails',
    async (match) => {
      const project = await createProject('Session-Project');
      const oldAgent = await createAgent(project.id, 'Old-Agent');
      const newAgent = await createAgent(project.id, 'New-Agent');
      const familySlug = 'family';
      sqlite
        .prepare('UPDATE agent_profiles SET family_slug = ? WHERE id = ?')
        .run(familySlug, newAgent.profileId);
      insertSession('delete-session', oldAgent.id, 'stopped');
      insertSession('keep-session', oldAgent.id, 'failed');
      await service.parkSessionsFromAgents([oldAgent.id]);

      sqlite.exec(`
      CREATE TRIGGER fail_session_reassignment
      BEFORE UPDATE ON sessions
      WHEN OLD.id = 'keep-session'
      BEGIN
        SELECT RAISE(FAIL, 'injected session reassignment failure');
      END;
    `);

      await expect(
        service.applySessionPlan(
          match === 'name' ? [{ sessionId: 'keep-session', newAgentId: newAgent.id }] : [],
          ['delete-session'],
          match === 'family'
            ? [{ projectId: project.id, familySlug, sessionIds: ['keep-session'] }]
            : [],
        ),
      ).rejects.toThrow('injected session reassignment failure');

      expect(
        sqlite.prepare('SELECT agent_id FROM sessions WHERE id = ?').get('delete-session'),
      ).toEqual({ agent_id: null });
      expect(
        sqlite.prepare('SELECT agent_id FROM sessions WHERE id = ?').get('keep-session'),
      ).toEqual({ agent_id: null });
    },
  );

  it('rolls back epic, team, and session cleanup when final agent deletion fails', async () => {
    const project = await createProject('Agent-Project');
    const agent = await createAgent(project.id, 'Delete-Agent');
    const epic = await service.createEpicForProject(project.id, {
      title: 'Assigned epic',
      agentId: agent.id,
    });
    const originalUpdatedAt = '2020-01-01T00:00:00.000Z';
    sqlite.prepare('UPDATE epics SET updated_at = ? WHERE id = ?').run(originalUpdatedAt, epic.id);
    insertSession('completed-session', agent.id, 'stopped');

    const teamId = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO teams (id, project_id, name, team_lead_agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(teamId, project.id, 'Solo Team', agent.id, now, now);
    sqlite
      .prepare('INSERT INTO team_members (team_id, agent_id, created_at) VALUES (?, ?, ?)')
      .run(teamId, agent.id, now);

    sqlite.exec(`
      CREATE TRIGGER fail_agent_delete
      BEFORE DELETE ON agents
      WHEN OLD.id = '${agent.id}'
      BEGIN
        SELECT RAISE(FAIL, 'injected agent delete failure');
      END;
    `);

    await expect(service.deleteAgent(agent.id, { presets: 'remove' })).rejects.toThrow(
      'injected agent delete failure',
    );

    expect(sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(agent.id)).toBeDefined();
    expect(
      sqlite.prepare('SELECT id FROM sessions WHERE id = ?').get('completed-session'),
    ).toBeDefined();
    expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toBeDefined();
    expect(
      sqlite
        .prepare('SELECT team_id FROM team_members WHERE team_id = ? AND agent_id = ?')
        .get(teamId, agent.id),
    ).toBeDefined();
    await expect(service.getEpic(epic.id)).resolves.toEqual({
      ...epic,
      updatedAt: originalUpdatedAt,
    });

    sqlite.exec('DROP TRIGGER fail_agent_delete');
    await service.deleteAgent(agent.id, { presets: 'remove' });
    const unassigned = await service.getEpic(epic.id);
    expect(unassigned).toMatchObject({ agentId: null, version: epic.version + 1 });
    expect(unassigned.updatedAt > originalUpdatedAt).toBe(true);
  });
});
