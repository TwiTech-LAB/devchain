import { createTestDatabase } from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { LocalStorageService } from './local-storage.service';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import type { Epic, Project, Provider, AgentProfile, Agent, Status } from '../models/domain.models';
import {
  writeRawSettingValue,
  writeSettingValue,
} from '../../settings/local/project-settings-slices';

describe('LocalStorageService', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let service: LocalStorageService;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    db = drizzle(sqlite);
    sqlite.pragma('foreign_keys = ON');
    service = new LocalStorageService(db);
  });

  afterEach(() => {
    sqlite.close();
  });

  // --- Seed helpers ---

  async function seedProject(name = 'Test Project'): Promise<Project> {
    return service.createProject({
      name,
      rootPath: `/tmp/${name.toLowerCase().replace(/\s+/g, '-')}`,
      description: null,
      isTemplate: false,
    });
  }

  async function seedProvider(name = 'test-provider'): Promise<Provider> {
    return service.createProvider({ name });
  }

  async function seedProfile(projectId: string, name = 'Test Profile'): Promise<AgentProfile> {
    return service.createAgentProfile({ projectId, name });
  }

  async function seedFullAgent(
    projectId: string,
    agentName = 'Agent-1',
  ): Promise<{ agent: Agent; profile: AgentProfile; provider: Provider; configId: string }> {
    const provider = await seedProvider(`provider-${agentName}`);
    const profile = await seedProfile(projectId, `profile-${agentName}`);
    const config = await service.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: `config-${agentName}`,
      options: null,
      env: null,
    });
    const agent = await service.createAgent({
      projectId,
      profileId: profile.id,
      name: agentName,
      providerConfigId: config.id,
    });
    return { agent, profile, provider, configId: config.id };
  }

  function getStatuses(projectId: string): Promise<Status[]> {
    return service.listStatuses(projectId).then((r) => r.items);
  }

  function makeWatcherInput(
    projectId: string,
    overrides: Partial<import('../models/domain.models').CreateWatcher> = {},
  ): import('../models/domain.models').CreateWatcher {
    return {
      projectId,
      name: 'Test Watcher',
      description: null,
      enabled: true,
      scope: 'all',
      scopeFilterId: null,
      pollIntervalMs: 1000,
      viewportLines: 50,
      idleAfterSeconds: 0,
      condition: { type: 'contains', pattern: 'error' },
      cooldownMs: 5000,
      cooldownMode: 'time',
      eventName: 'watcher.match',
      ...overrides,
    };
  }

  function makeSubscriberInput(
    projectId: string,
    overrides: Partial<import('../models/domain.models').CreateSubscriber> = {},
  ): import('../models/domain.models').CreateSubscriber {
    return {
      projectId,
      name: 'Test Subscriber',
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
      ...overrides,
    };
  }

  // ==========================================
  // Projects
  // ==========================================

  describe('Projects', () => {
    it('creates a project with 5 default statuses', async () => {
      const project = await seedProject();

      expect(project.id).toBeDefined();
      expect(project.name).toBe('Test Project');
      expect(project.rootPath).toBe('/tmp/test-project');

      const statuses = await getStatuses(project.id);
      expect(statuses).toHaveLength(5);
      expect(statuses.map((s) => s.label).sort()).toEqual(
        ['Blocked', 'Done', 'In Progress', 'Proposed', 'Review'].sort(),
      );
    });

    it('gets a project by id', async () => {
      const created = await seedProject();

      const fetched = await service.getProject(created.id);

      expect(fetched.id).toBe(created.id);
      expect(fetched.name).toBe('Test Project');
    });

    it('throws NotFoundError for missing project', async () => {
      await expect(service.getProject('nonexistent-id')).rejects.toThrow(NotFoundError);
    });

    it('lists projects with pagination', async () => {
      await seedProject('Alpha');
      await seedProject('Beta');
      await seedProject('Gamma');

      const page1 = await service.listProjects({ limit: 2, offset: 0 });
      expect(page1.items).toHaveLength(2);
      expect(page1.total).toBe(3);
      expect(page1.limit).toBe(2);
      expect(page1.offset).toBe(0);

      const page2 = await service.listProjects({ limit: 2, offset: 2 });
      expect(page2.items).toHaveLength(1);
    });

    it('resolves full IDs and UUID prefixes case-insensitively without wildcard matching', async () => {
      const storedId = 'AbCdEf12-3456-4789-AbCd-0123456789ab';
      await service.createProjectShell(
        { name: 'Mixed Case', description: null, rootPath: '/tmp/mixed-case', isTemplate: false },
        { projectId: storedId },
      );

      const uniquePrefixMatches = await service.getProjectsByIdPrefix('abcdef12');
      expect(uniquePrefixMatches).toHaveLength(1);
      expect(uniquePrefixMatches[0].id).toBe(storedId);
      expect(uniquePrefixMatches[0].id.slice(0, 8)).toBe('AbCdEf12');

      const fullIdMatches = await service.getProjectsByIdPrefix(storedId.toUpperCase());
      expect(fullIdMatches.map((project) => project.id)).toEqual([storedId]);

      const caseCollisionId = 'c0ffee00-1111-4111-8111-111111111111';
      const caseCollisionVariant = 'C0fFeE00-1111-4111-8111-111111111111';
      await service.createProjectShell(
        {
          name: 'Case Collision A',
          description: null,
          rootPath: '/tmp/case-collision-a',
          isTemplate: false,
        },
        { projectId: caseCollisionId },
      );
      await service.createProjectShell(
        {
          name: 'Case Collision B',
          description: null,
          rootPath: '/tmp/case-collision-b',
          isTemplate: false,
        },
        { projectId: caseCollisionVariant },
      );
      expect(await service.getProjectsByIdPrefix(caseCollisionId.toUpperCase())).toHaveLength(2);

      await service.createProjectShell(
        {
          name: 'Prefix A',
          description: null,
          rootPath: '/tmp/prefix-a',
          isTemplate: false,
        },
        { projectId: 'aabbccdd-1111-4111-8111-111111111111' },
      );
      await service.createProjectShell(
        {
          name: 'Prefix B',
          description: null,
          rootPath: '/tmp/prefix-b',
          isTemplate: false,
        },
        { projectId: 'AABBCCDD-2222-4222-8222-222222222222' },
      );

      const ambiguousMatches = await service.getProjectsByIdPrefix('AABBCCDD');
      expect(ambiguousMatches.map((project) => project.name).sort()).toEqual([
        'Prefix A',
        'Prefix B',
      ]);

      expect(await service.getProjectsByIdPrefix('abc%def_')).toEqual([]);
      expect(await service.getProjectsByIdPrefix('not-a-project-id')).toEqual([]);
    });

    it('updates a project', async () => {
      const project = await seedProject();

      const updated = await service.updateProject(project.id, { name: 'Updated Name' });

      expect(updated.name).toBe('Updated Name');
      const fetched = await service.getProject(project.id);
      expect(fetched.name).toBe('Updated Name');
    });

    it('deletes a project', async () => {
      const project = await seedProject();

      await service.deleteProject(project.id);

      await expect(service.getProject(project.id)).rejects.toThrow(NotFoundError);
    });

    it('maps isTemplate boolean correctly', async () => {
      const project = await seedProject();
      const fetched = await service.getProject(project.id);
      expect(fetched.isTemplate).toBe(false);
    });
  });

  // ==========================================
  // Statuses
  // ==========================================

  describe('Statuses', () => {
    it('throws NotFoundError for missing status', async () => {
      await expect(service.getStatus('nonexistent-id')).rejects.toThrow(NotFoundError);
    });

    it('finds status by name case-insensitively', async () => {
      const project = await seedProject();
      const statuses = await getStatuses(project.id);
      const newStatus = statuses.find((s) => s.label === 'Proposed')!;

      const found = await service.findStatusByName(project.id, 'proposed');
      expect(found).not.toBeNull();
      expect(found!.id).toBe(newStatus.id);
    });

    it('returns null when status name does not match', async () => {
      const project = await seedProject();

      const found = await service.findStatusByName(project.id, 'Nonexistent');
      expect(found).toBeNull();
    });
  });

  // ==========================================
  // Epics
  // ==========================================

  describe('Epics', () => {
    let project: Project;
    let defaultStatusId: string;

    beforeEach(async () => {
      project = await seedProject();
      const statuses = await getStatuses(project.id);
      defaultStatusId = statuses.find((s) => s.label === 'Proposed')!.id;
    });

    // The storage facade on migrated SQLite exercises both read routing and SQL ranking.
    it('finds the latest open epic for each assignee independently of the recent list', async () => {
      const { agent: first } = await seedFullAgent(project.id, 'First');
      const { agent: second } = await seedFullAgent(project.id, 'Second');
      const done = await service.createStatus({
        projectId: project.id,
        label: ' dOnE ',
        color: '#000000',
        position: 100,
      });
      const archived = await service.createStatus({
        projectId: project.id,
        label: 'Archived',
        color: '#000000',
        position: 101,
      });
      const draft = await service.createStatus({
        projectId: project.id,
        label: 'Draft',
        color: '#000000',
        position: 102,
        mcpHidden: true,
      });
      const setUpdatedAt = sqlite.prepare('UPDATE epics SET updated_at = ? WHERE id = ?');
      const { firstTask, secondTask } = await service.runInSyncTransaction(() => {
        function createTask(
          title: string,
          seconds: number,
          agentId: string | null,
          statusId = defaultStatusId,
          parentId?: string,
        ) {
          const task = service.createEpicInTransaction({
            projectId: project.id,
            title,
            statusId,
            agentId,
            parentId,
            description: null,
            data: null,
            tags: [],
          });
          const updatedAt = new Date(seconds * 1000).toISOString();
          setUpdatedAt.run(updatedAt, task.id);
          return { ...task, updatedAt };
        }

        const phase = createTask('Draft phase', 0, null, draft.id);
        createTask('Older assignment', 1, first.id);
        const firstTask = createTask('Open sub-epic', 2, first.id, defaultStatusId, phase.id);
        for (let seconds = 3; seconds < 23; seconds++) {
          createTask(`Newer epic ${seconds}`, seconds, second.id);
        }
        const a = createTask('Tied assignment A', 23, second.id);
        const b = createTask('Tied assignment B', 23, second.id);
        createTask('Done assignment', 24, first.id, done.id);
        createTask('Archived assignment', 25, first.id, archived.id);
        createTask('Unassigned epic', 26, null);
        return { firstTask, secondTask: a.id > b.id ? a : b };
      });

      const { items } = await service.listRecentProjectEpics(project.id);
      expect(items).toHaveLength(20);
      expect(items.map(({ id }) => id)).not.toContain(firstTask.id);
      const current = await service.listAgentCurrentEpics(project.id);
      expect(current).toHaveLength(2);
      expect(current).toEqual(
        expect.arrayContaining(
          [firstTask, secondTask].map(({ agentId, id, title, updatedAt }) => ({
            agentId,
            id,
            title,
            statusLabel: 'Proposed',
            updatedAt,
          })),
        ),
      );
    });

    it('creates an epic with version 1 and tags', async () => {
      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Test Epic',
        description: 'A test epic',
        statusId: defaultStatusId,
        tags: ['feature', 'urgent'],
        data: null,
      });

      expect(epic.version).toBe(1);
      expect(epic.title).toBe('Test Epic');
      expect(epic.tags.sort()).toEqual(['feature', 'urgent']);
      expect(epic.createdBy).toBeNull();
    });

    it('persists creator attribution and rejects runtime update attempts', async () => {
      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Attributed Epic',
        statusId: defaultStatusId,
        createdBy: 'Original Creator',
        description: null,
        data: null,
        tags: [],
      });

      expect(epic.createdBy).toBe('Original Creator');
      expect((await service.getEpic(epic.id)).createdBy).toBe('Original Creator');

      const updated = await service.updateEpic(
        epic.id,
        { title: 'Updated', createdBy: 'Spoofed Creator' } as never,
        epic.version,
      );

      expect(updated.title).toBe('Updated');
      expect(updated.createdBy).toBe('Original Creator');
    });

    it('replaces, preserves, clears, and exactly deduplicates epic tags', async () => {
      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Tagged Epic',
        statusId: defaultStatusId,
        tags: ['Alpha', 'beta'],
        description: null,
        data: null,
      });

      const replaced = await service.updateEpic(
        epic.id,
        { tags: ['beta', 'Alpha', 'Alpha', 'alpha'] },
        epic.version,
      );
      expect(replaced.tags.sort()).toEqual(['Alpha', 'alpha', 'beta']);

      const preserved = await service.updateEpic(
        epic.id,
        { title: 'Still Tagged' },
        replaced.version,
      );
      expect(preserved.tags.sort()).toEqual(['Alpha', 'alpha', 'beta']);
      expect(preserved.title).toBe('Still Tagged');
      expect(preserved.version).toBe(replaced.version + 1);

      const cleared = await service.updateEpic(epic.id, { tags: [] }, preserved.version);
      expect(cleared.tags).toEqual([]);
    });

    it('throws NotFoundError for missing epic', async () => {
      await expect(service.getEpic('nonexistent-id')).rejects.toThrow(NotFoundError);
    });

    it('lists project epics with filters', async () => {
      const statuses = await getStatuses(project.id);
      const inProgressId = statuses.find((s) => s.label === 'In Progress')!.id;

      await service.createEpic({
        projectId: project.id,
        title: 'Active Epic',
        statusId: inProgressId,
        description: null,
        data: null,
        tags: [],
      });
      await service.createEpic({
        projectId: project.id,
        title: 'New Epic',
        statusId: defaultStatusId,
        description: null,
        data: null,
        tags: [],
      });

      const result = await service.listProjectEpics(project.id, {
        statusId: inProgressId,
      });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe('Active Epic');
    });

    it('lists assigned epics for an agent', async () => {
      const { agent } = await seedFullAgent(project.id);

      await service.createEpic({
        projectId: project.id,
        title: 'Assigned Epic',
        statusId: defaultStatusId,
        agentId: agent.id,
        description: null,
        data: null,
        tags: [],
      });
      await service.createEpic({
        projectId: project.id,
        title: 'Unassigned Epic',
        statusId: defaultStatusId,
        description: null,
        data: null,
        tags: [],
      });

      const result = await service.listAssignedEpics(project.id, {
        agentScope: 'main',
        agentName: agent.name,
      });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe('Assigned Epic');
    });

    it('throws ValidationError when agentName is blank', async () => {
      await expect(
        service.listAssignedEpics(project.id, { agentScope: 'main', agentName: '' }),
      ).rejects.toThrow(ValidationError);
    });

    it('propagates NotFoundError when agent does not exist', async () => {
      await expect(
        service.listAssignedEpics(project.id, { agentScope: 'main', agentName: 'Ghost' }),
      ).rejects.toThrow(NotFoundError);
    });

    it('creates epic for project using default status and agent resolution', async () => {
      const { agent } = await seedFullAgent(project.id);

      const epic = await service.createEpicForProject(project.id, {
        title: 'Auto-status Epic',
        agentName: agent.name,
      });

      expect(epic.title).toBe('Auto-status Epic');
      expect(epic.statusId).toBeDefined();
      expect(epic.agentId).toBe(agent.id);
      expect(epic.createdBy).toBeNull();
    });
  });

  // ==========================================
  // Project Epic external identifier search
  // ==========================================

  describe('Project Epic external identifier search', () => {
    let project: Project;
    let otherProject: Project;
    let statusId: string;

    beforeEach(async () => {
      project = await seedProject('Search Project');
      otherProject = await seedProject('Search Other');
      statusId = (await getStatuses(project.id)).find((s) => s.label === 'Proposed')!.id;
    });

    async function createLinkedEpic(
      link: {
        provider: 'jira' | 'clickup';
        remoteScopeKey: string;
        remoteTaskId: string;
        sourceSnapshot: Record<string, unknown>;
      },
      title = 'Imported Epic',
    ): Promise<Epic> {
      const epic = await service.createEpic({
        projectId: project.id,
        title,
        statusId,
        description: null,
        data: null,
        tags: [],
      });
      await service.createExternalTaskLink({ ...link, epicId: epic.id, connectionId: null });
      return epic;
    }

    function insertLegacyLinkRow(input: {
      id: string;
      epicId: string;
      projectId: string;
      provider: string;
      remoteScopeKey: string;
      remoteTaskId: string;
      sourceSnapshot: string;
    }): void {
      sqlite
        .prepare(
          `INSERT INTO external_task_links
            (id, epic_id, project_id, connection_id, provider, remote_scope_key, remote_task_id, source_snapshot, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.epicId,
          input.projectId,
          input.provider,
          input.remoteScopeKey,
          input.remoteTaskId,
          input.sourceSnapshot,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
        );
    }

    it('finds an Epic by linked Jira remote key case-insensitively', async () => {
      const epic = await createLinkedEpic({
        provider: 'jira',
        remoteScopeKey: 'acme.atlassian.net',
        remoteTaskId: '10001',
        sourceSnapshot: { title: 'Original Jira title', remoteKey: 'ENG-42' },
      });

      const byLowercaseKey = await service.listProjectEpics(project.id, { q: 'eng-42' });
      expect(byLowercaseKey.items.map((item) => item.id)).toEqual([epic.id]);
      expect(byLowercaseKey.total).toBe(1);

      const byUppercaseKey = await service.listProjectEpics(project.id, { q: 'ENG-42' });
      expect(byUppercaseKey.items.map((item) => item.id)).toEqual([epic.id]);
    });

    it('matches ClickUp IDs in both search branches: all-hex and non-hex terms', async () => {
      const hexEpic = await createLinkedEpic(
        {
          provider: 'clickup',
          remoteScopeKey: 'workspace-1',
          remoteTaskId: '86a1b2c3',
          sourceSnapshot: { title: 'Hex id task' },
        },
        'Hex-id Epic',
      );
      const nonHexEpic = await createLinkedEpic(
        {
          provider: 'clickup',
          remoteScopeKey: 'workspace-1',
          remoteTaskId: 'task-77xyz',
          sourceSnapshot: { title: 'Non-hex id task' },
        },
        'Non-hex Epic',
      );

      // '86a1b2c3' is 8+ hex chars, so the search takes the UUID-prefix branch.
      const hexResult = await service.listProjectEpics(project.id, { q: '86A1B2C3' });
      expect(hexResult.items.map((item) => item.id)).toEqual([hexEpic.id]);
      expect(hexResult.total).toBe(1);

      // 'task-77xyz' contains non-hex characters, so the search takes the standard branch.
      const nonHexResult = await service.listProjectEpics(project.id, { q: 'TASK-77XYZ' });
      expect(nonHexResult.items.map((item) => item.id)).toEqual([nonHexEpic.id]);
      expect(nonHexResult.total).toBe(1);
    });

    it('returns one Epic with a stable count when several link rows match', async () => {
      const epic = await createLinkedEpic({
        provider: 'jira',
        remoteScopeKey: 'site-a.atlassian.net',
        remoteTaskId: '20010',
        sourceSnapshot: { title: 'Doubly linked' },
      });
      await service.createExternalTaskLink({
        epicId: epic.id,
        connectionId: null,
        provider: 'jira',
        remoteScopeKey: 'site-b.atlassian.net',
        remoteTaskId: '20010',
        sourceSnapshot: { title: 'Doubly linked' },
      });

      const result = await service.listProjectEpics(project.id, { q: '20010' });
      expect(result.items).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.items[0].id).toBe(epic.id);
    });

    it('keeps external identifier matches inside the requested project', async () => {
      await createLinkedEpic({
        provider: 'jira',
        remoteScopeKey: 'acme.atlassian.net',
        remoteTaskId: '30011',
        sourceSnapshot: { title: 'Scoped task', remoteKey: 'SCOPE-1' },
      });

      expect(await service.listProjectEpics(otherProject.id, { q: '30011' })).toMatchObject({
        items: [],
        total: 0,
      });
      expect(await service.listProjectEpics(otherProject.id, { q: 'scope-1' })).toMatchObject({
        items: [],
        total: 0,
      });
    });

    it('does not fail when a legacy source snapshot holds malformed JSON', async () => {
      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Legacy snapshot Epic',
        statusId,
        description: null,
        data: null,
        tags: [],
      });
      insertLegacyLinkRow({
        id: 'legacy-link-1',
        epicId: epic.id,
        projectId: project.id,
        provider: 'jira',
        remoteScopeKey: 'legacy.atlassian.net',
        remoteTaskId: '40013',
        sourceSnapshot: 'not-json',
      });

      const byTaskId = await service.listProjectEpics(project.id, { q: '40013' });
      expect(byTaskId.items.map((item) => item.id)).toEqual([epic.id]);
      expect(byTaskId.total).toBe(1);

      const byRemoteKey = await service.listProjectEpics(project.id, { q: 'legacy-key' });
      expect(byRemoteKey.items).toHaveLength(0);
    });

    it('keeps title, description, and UUID-prefix matching unchanged', async () => {
      const titled = await service.createEpic({
        projectId: project.id,
        title: 'Alpha planning',
        statusId,
        description: null,
        data: null,
        tags: [],
      });
      await service.createEpic({
        projectId: project.id,
        title: 'Unrelated',
        description: 'covers budget review',
        statusId,
        data: null,
        tags: [],
      });

      const byTitle = await service.listProjectEpics(project.id, { q: 'alpha' });
      expect(byTitle.items.map((item) => item.id)).toEqual([titled.id]);
      expect((await service.listProjectEpics(project.id, { q: 'budget' })).items).toHaveLength(1);

      const byPrefix = await service.listProjectEpics(project.id, { q: titled.id.slice(0, 8) });
      expect(byPrefix.items.map((item) => item.id)).toEqual([titled.id]);
      expect(byPrefix.total).toBe(1);
    });

    it('paginates external identifier matches with matching totals', async () => {
      const first = await createLinkedEpic(
        {
          provider: 'clickup',
          remoteScopeKey: 'workspace-1',
          remoteTaskId: '50041',
          sourceSnapshot: { title: 'Batched A' },
        },
        'Batched A',
      );
      const second = await createLinkedEpic(
        {
          provider: 'clickup',
          remoteScopeKey: 'workspace-2',
          remoteTaskId: '50041',
          sourceSnapshot: { title: 'Batched B' },
        },
        'Batched B',
      );

      const page1 = await service.listProjectEpics(project.id, { q: '50041', limit: 1, offset: 0 });
      const page2 = await service.listProjectEpics(project.id, { q: '50041', limit: 1, offset: 1 });

      expect(page1.total).toBe(2);
      expect(page2.total).toBe(2);
      expect(page1.items).toHaveLength(1);
      expect(page2.items).toHaveLength(1);
      expect([page1.items[0].id, page2.items[0].id].sort()).toEqual([first.id, second.id].sort());
    });
  });

  // ==========================================
  // Epic Comments
  // ==========================================

  describe('Epic Comments', () => {
    it('creates and lists comments ordered by creation time', async () => {
      const project = await seedProject();
      const statuses = await getStatuses(project.id);
      const statusId = statuses[0].id;
      const { agent } = await seedFullAgent(project.id);

      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Commented Epic',
        statusId,
        description: null,
        data: null,
        tags: [],
      });

      const comment1 = await service.createEpicComment({
        epicId: epic.id,
        content: 'First comment',
        authorName: agent.name,
      });
      await service.createEpicComment({
        epicId: epic.id,
        content: 'Second comment',
        authorName: agent.name,
      });

      expect(comment1.id).toBeDefined();
      expect(comment1.content).toBe('First comment');

      const result = await service.listEpicComments(epic.id);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].content).toBe('First comment');
      expect(result.items[1].content).toBe('Second comment');
      expect(result.total).toBe(2);
    });
  });

  // ==========================================
  // Epic ID Prefix Resolution
  // ==========================================

  describe('Epic ID Prefix', () => {
    it('resolves epics by id prefix', async () => {
      const project = await seedProject();
      const statuses = await getStatuses(project.id);
      const statusId = statuses[0].id;

      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Prefix Test',
        statusId,
        description: null,
        data: null,
        tags: [],
      });

      const prefix = epic.id.slice(0, 8);
      const results = await service.getEpicsByIdPrefix(project.id, prefix);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((e) => e.id === epic.id)).toBe(true);
    });

    it('handles % and _ characters literally in prefix', async () => {
      const project = await seedProject();

      const statuses = await service.listStatuses(project.id);
      const lookalike = await service.createEpic({
        projectId: project.id,
        title: 'Wildcard lookalike',
        statusId: statuses.items[0].id,
        description: null,
        data: null,
        tags: [],
      });
      sqlite
        .prepare('UPDATE epics SET id = ? WHERE id = ?')
        .run('abc123def0-1111-4111-8111-111111111111', lookalike.id);
      expect(
        sqlite
          .prepare('SELECT id FROM epics WHERE project_id = ? AND id LIKE ?')
          .all(project.id, 'abc%def_%'),
      ).toHaveLength(1);
      const results = await service.getEpicsByIdPrefix(project.id, 'abc%def_');
      expect(results).toEqual([]);
    });
  });

  // ==========================================
  // Prompts
  // ==========================================

  describe('Prompts', () => {
    it('lists no prompts when the search term does not match', async () => {
      const project = await seedProject();
      await service.createPrompt({
        projectId: project.id,
        title: 'Hello World',
        content: '',
        tags: [],
      });

      await expect(
        service.listPrompts({ projectId: project.id, q: 'unmatched' }),
      ).resolves.toMatchObject({
        items: [],
        total: 0,
      });
    });

    it('lists only prompts for the selected project', async () => {
      const project = await seedProject('Included');
      const other = await seedProject('Excluded');
      const first = await service.createPrompt({
        projectId: project.id,
        title: 'First',
        content: '',
        tags: [],
      });
      const second = await service.createPrompt({
        projectId: project.id,
        title: 'Second',
        content: '',
        tags: [],
      });
      await service.createPrompt({
        projectId: other.id,
        title: 'Other project',
        content: '',
        tags: [],
      });

      const { items } = await service.listPrompts({ projectId: project.id });

      expect(items.map(({ id }) => id)).toEqual([first.id, second.id]);
    });

    it('filters prompts by title search within the selected project', async () => {
      const project = await seedProject('Included');
      const other = await seedProject('Excluded');
      await service.createPrompt({
        projectId: project.id,
        title: 'Hello World Prompt',
        content: '',
        tags: [],
      });
      await service.createPrompt({
        projectId: project.id,
        title: 'Goodbye World Prompt',
        content: '',
        tags: [],
      });
      await service.createPrompt({
        projectId: other.id,
        title: 'Hello Universe Prompt',
        content: '',
        tags: [],
      });

      const { items } = await service.listPrompts({ projectId: project.id, q: 'hello' });

      expect(items.map(({ title }) => title)).toEqual(['Hello World Prompt']);
    });

    it('paginates the global prompts in title order', async () => {
      const project = await seedProject();
      for (const title of ['Gamma', 'Alpha', 'Beta']) {
        await service.createPrompt({ projectId: null, title, content: '', tags: [] });
      }
      await service.createPrompt({
        projectId: project.id,
        title: 'Project prompt',
        content: '',
        tags: [],
      });

      const result = await service.listPrompts({ projectId: null, limit: 1, offset: 1 });

      expect(result.items.map(({ title }) => title)).toEqual(['Beta']);
      expect(result).toMatchObject({ total: 3, limit: 1, offset: 1 });
    });

    it('lists prompt tags and a content preview without the full content field', async () => {
      const project = await seedProject();
      const prompt = await service.createPrompt({
        projectId: project.id,
        title: 'Hello World Prompt',
        content: 'Test content',
        tags: ['test-tag'],
      });

      const { items } = await service.listPrompts({ projectId: project.id });

      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        id: prompt.id,
        title: prompt.title,
        tags: expect.arrayContaining(['test-tag']),
        contentPreview: 'Test content',
      });
      expect(items[0]).not.toHaveProperty('content');
    });

    it('defaults an untyped prompt to Custom and canonicalizes explicit types', async () => {
      const project = await seedProject();

      const custom = await service.createPrompt({
        projectId: project.id,
        title: 'Custom Prompt',
        content: 'Hello',
        tags: [],
      });
      const system = await service.createPrompt({
        projectId: project.id,
        title: 'System Prompt',
        content: 'Hello',
        tags: ['feature', ' TYPE : SYSTEM ', 'type:future'],
      });

      expect(custom.tags).toEqual(['type:custom']);
      expect(system.tags).toEqual(['feature', 'type:system']);
    });

    it('retains the current type when an update supplies only unrelated tags', async () => {
      const project = await seedProject();
      const prompt = await service.createPrompt({
        projectId: project.id,
        title: 'System Prompt',
        content: 'Hello',
        tags: ['type:system'],
      });

      const updated = await service.updatePrompt(
        prompt.id,
        { tags: ['feature', 'scope:local'] },
        prompt.version,
      );

      expect(updated.tags).toEqual(['feature', 'scope:local', 'type:system']);
    });

    it('uses Custom when adding tags to a legacy untyped prompt', async () => {
      const project = await seedProject();
      const now = new Date().toISOString();
      const { randomUUID } = await import('crypto');
      const promptId = randomUUID();
      sqlite
        .prepare(
          'INSERT INTO prompts (id, project_id, title, content, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(promptId, project.id, 'Legacy Prompt', 'Hello', 1, now, now);

      const updated = await service.updatePrompt(promptId, { tags: ['feature'] }, 1);

      expect(updated.tags).toEqual(['feature', 'type:custom']);
    });

    it('returns configured initial session prompt', async () => {
      const project = await seedProject();
      const prompt = await service.createPrompt({
        projectId: project.id,
        title: 'Init Prompt',
        content: 'Welcome',
        tags: [],
      });

      writeSettingValue(sqlite, 'initialSessionPromptIds', { [project.id]: prompt.id });

      const result = await service.getInitialSessionPrompt(project.id);
      expect(result).toMatchObject({ id: prompt.id });
    });

    it.each(['missing', 'null'])(
      'selects no initial prompt for a %s project entry despite a legacy default',
      async (entry) => {
        const project = await seedProject();
        const prompt = await service.createPrompt({
          projectId: project.id,
          title: 'Legacy default',
          content: 'Welcome',
          tags: [],
        });
        writeRawSettingValue(sqlite, 'initialSessionPromptId', prompt.id);
        writeSettingValue(
          sqlite,
          'initialSessionPromptIds',
          entry === 'null' ? { [project.id]: null } : {},
        );

        await expect(service.getInitialSessionPrompt(project.id)).resolves.toBeNull();
      },
    );
  });

  // ==========================================
  // Records
  // ==========================================

  describe('Records', () => {
    it('creates a record with version 1', async () => {
      const project = await seedProject();
      const statuses = await getStatuses(project.id);
      const epic = await service.createEpic({
        projectId: project.id,
        title: 'Record Epic',
        statusId: statuses[0].id,
        description: null,
        data: null,
        tags: [],
      });

      const record = await service.createRecord({
        epicId: epic.id,
        type: 'note',
        data: { title: 'Test Record' },
        tags: [],
      });

      expect(record.version).toBe(1);
      expect(record.type).toBe('note');
      expect(record.epicId).toBe(epic.id);
    });
  });

  // ==========================================
  // Tags
  // ==========================================

  describe('Tags', () => {
    it('creates a tag', async () => {
      const project = await seedProject();

      const tag = await service.createTag({ name: 'feature', projectId: project.id });

      expect(tag.id).toBeDefined();
      expect(tag.name).toBe('feature');
      expect(tag.projectId).toBe(project.id);
    });

    it('throws NotFoundError for missing tag', async () => {
      await expect(service.getTag('nonexistent-id')).rejects.toThrow(NotFoundError);
    });
  });

  // ==========================================
  // Agent Profiles
  // ==========================================

  describe('Agent Profiles', () => {
    it('creates profile with default fields', async () => {
      const project = await seedProject();

      const profile = await service.createAgentProfile({
        projectId: project.id,
        name: 'Coder Profile',
      });

      expect(profile.id).toBeDefined();
      expect(profile.name).toBe('Coder Profile');
      expect(profile.projectId).toBe(project.id);
    });

    it.each(['coder', undefined])('persists familySlug %s', async (familySlug) => {
      const project = await seedProject();

      const profile = await service.createAgentProfile({
        projectId: project.id,
        name: 'Family Profile',
        familySlug,
      });

      expect(profile.familySlug).toBe(familySlug ?? null);
    });

    it('throws NotFoundError for missing profile', async () => {
      await expect(service.getAgentProfile('nonexistent-id')).rejects.toThrow(NotFoundError);
    });
  });

  // ==========================================
  // Agents
  // ==========================================

  describe('Agents', () => {
    let project: Project;

    beforeEach(async () => {
      project = await seedProject();
    });

    it('throws NotFoundError for missing agent', async () => {
      await expect(service.getAgent('nonexistent-id')).rejects.toThrow(NotFoundError);
    });

    it('lists at most one current owner per requested project in one batch read', async () => {
      const otherProject = await seedProject('Other Owner Project');
      const ownerlessProject = await seedProject('Ownerless Project');
      const first = await seedFullAgent(project.id, 'Owner-A');
      const second = await seedFullAgent(project.id, 'Owner-B');
      const other = await seedFullAgent(otherProject.id, 'Other-Owner');

      await service.updateAgent(first.agent.id, { isProjectOwner: true });
      await service.updateAgent(other.agent.id, { isProjectOwner: true });

      let owners = await service.listProjectOwners(
        [project.id, otherProject.id, ownerlessProject.id],
        'main',
      );
      expect(owners.map((agent) => agent.id).sort()).toEqual(
        [first.agent.id, other.agent.id].sort(),
      );

      // Reassignment, explicit clearing, and deletion are all reflected by
      // the same batch read without exposing stale owner rows.
      await service.updateAgent(second.agent.id, { isProjectOwner: true });
      owners = await service.listProjectOwners([project.id, otherProject.id], 'main');
      expect(owners.map((agent) => agent.id).sort()).toEqual(
        [second.agent.id, other.agent.id].sort(),
      );

      await service.updateAgent(second.agent.id, { isProjectOwner: false });
      owners = await service.listProjectOwners([project.id, otherProject.id], 'main');
      expect(owners.map((agent) => agent.id)).toEqual([other.agent.id]);

      await service.updateAgent(first.agent.id, { isProjectOwner: true });
      await service.deleteAgent(first.agent.id, { presets: 'remove' });
      owners = await service.listProjectOwners([project.id, otherProject.id], 'main');
      expect(owners.map((agent) => agent.id)).toEqual([other.agent.id]);
      expect(await service.listProjectOwners([], 'main')).toEqual([]);
    });

    it('validates profile belongs to the same project on create', async () => {
      const otherProject = await seedProject('Other');
      const profile = await seedProfile(otherProject.id, 'Wrong Project Profile');

      await expect(
        service.createAgent({
          projectId: project.id,
          profileId: profile.id,
          name: 'Bad Agent',
          providerConfigId: 'missing-config',
        }),
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PROFILE_PROJECT_MISMATCH', profileId: profile.id, projectId: project.id },
      });
    });

    it('validates providerConfigId belongs to the profile on create', async () => {
      const provider = await seedProvider();
      const profileA = await seedProfile(project.id, 'Profile A');
      const otherProject = await seedProject('Other');
      const profileB = await seedProfile(otherProject.id, 'Profile B');
      const configB = await service.createProfileProviderConfig({
        profileId: profileB.id,
        providerId: provider.id,
        name: 'config-b',
        options: null,
        env: null,
      });

      await expect(
        service.createAgent({
          projectId: project.id,
          profileId: profileA.id,
          name: 'Mismatched Agent',
          providerConfigId: configB.id,
        }),
      ).rejects.toHaveProperty('details', {
        code: 'CONFIG_PROFILE_MISMATCH',
        configId: configB.id,
        expectedProfileId: profileA.id,
      });
    });

    it('validates providerConfigId on update when config changes', async () => {
      const { agent } = await seedFullAgent(project.id, 'Agent-X');
      const profileB = await seedProfile(project.id, 'Other Profile');
      const provider2 = await seedProvider('other-provider');
      const configB = await service.createProfileProviderConfig({
        profileId: profileB.id,
        providerId: provider2.id,
        name: 'config-other',
        options: null,
        env: null,
      });

      await expect(
        service.updateAgent(agent.id, { providerConfigId: configB.id }),
      ).rejects.toHaveProperty('details', {
        code: 'CONFIG_PROFILE_MISMATCH',
        configId: configB.id,
        expectedProfileId: agent.profileId,
      });
    });

    it('checks the destination name key when moving an agent to a different project', async () => {
      const otherProject = await seedProject('Name Conflict Destination');
      const { agent } = await seedFullAgent(project.id, 'Coder');
      const destination = await seedFullAgent(otherProject.id, 'CODER');

      await expect(
        service.updateAgent(agent.id, {
          projectId: otherProject.id,
          profileId: destination.profile.id,
          providerConfigId: destination.configId,
        }),
      ).rejects.toMatchObject({ details: { code: 'AGENT_NAME_EXISTS', agentName: 'Coder' } });
      await expect(service.getAgent(agent.id)).resolves.toMatchObject({ projectId: project.id });
    });

    it.each(['should-be-preserved', null])(
      'persists modelOverride %s when provider config changes',
      async (modelOverride) => {
        const provider = await seedProvider();
        const profile = await seedProfile(project.id);
        const config1 = await service.createProfileProviderConfig({
          profileId: profile.id,
          providerId: provider.id,
          name: 'config-1',
          options: null,
          env: null,
        });
        const config2 = await service.createProfileProviderConfig({
          profileId: profile.id,
          providerId: provider.id,
          name: 'config-2',
          options: null,
          env: null,
        });
        const agent = await service.createAgent({
          projectId: project.id,
          profileId: profile.id,
          name: 'Override Agent',
          providerConfigId: config1.id,
          modelOverride: 'custom-model',
        });

        const updated = await service.updateAgent(agent.id, {
          providerConfigId: config2.id,
          modelOverride,
        });

        expect(updated.modelOverride).toBe(modelOverride);
      },
    );

    it('deletes agent and auto-deletes completed sessions', async () => {
      const { agent } = await seedFullAgent(project.id);

      const { sessions } = await import('../db/schema');
      const now = new Date().toISOString();
      await db.insert(sessions).values({
        id: 'session-done',
        agentId: agent.id,
        tmuxSessionId: 'tmux-done',
        status: 'stopped',
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      await service.deleteAgent(agent.id, { presets: 'remove' });

      await expect(service.getAgent(agent.id)).rejects.toThrow(NotFoundError);
    });
  });

  // ==========================================
  // Providers
  // ==========================================

  describe('Providers', () => {
    it('creates a provider with binPath', async () => {
      const provider = await service.createProvider({
        name: 'claude',
        binPath: '/usr/bin/claude',
      });

      expect(provider.id).toBeDefined();
      expect(provider.name).toBe('claude');
      expect(provider.binPath).toBe('/usr/bin/claude');
      expect(provider.mcpConfigured).toBe(false);
    });

    it('creates a provider without binPath', async () => {
      const provider = await service.createProvider({ name: 'codex' });

      expect(provider.binPath).toBeNull();
    });

    it('gets a provider by id', async () => {
      const created = await service.createProvider({ name: 'agy' });

      const fetched = await service.getProvider(created.id);
      expect(fetched.name).toBe('agy');
    });

    it('throws NotFoundError for missing provider', async () => {
      await expect(service.getProvider('nonexistent-id')).rejects.toThrow(NotFoundError);
    });

    it('lists providers with pagination', async () => {
      await service.createProvider({ name: 'p1' });
      await service.createProvider({ name: 'p2' });
      await service.createProvider({ name: 'p3' });

      const result = await service.listProviders({ limit: 2, offset: 0 });
      expect(result.items).toHaveLength(2);
    });

    it('returns empty array for listProvidersByIds with no ids', async () => {
      const result = await service.listProvidersByIds([]);
      expect(result).toEqual([]);
    });

    it('updates and returns the provider', async () => {
      const provider = await service.createProvider({ name: 'update-me' });

      const updated = await service.updateProvider(provider.id, { name: 'updated-name' });

      expect(updated.name).toBe('updated-name');
    });

    it('deletes a provider', async () => {
      const provider = await service.createProvider({ name: 'delete-me' });

      await service.deleteProvider(provider.id);

      await expect(service.getProvider(provider.id)).rejects.toThrow(NotFoundError);
    });

    it('rejects empty model names', async () => {
      const provider = await service.createProvider({ name: 'empty-model' });

      await expect(service.bulkCreateProviderModels(provider.id, ['  ', ''])).rejects.toThrow(
        ValidationError,
      );
    });
  });

  // ==========================================
  // Provider MCP Metadata
  // ==========================================

  describe('Profile provider configs', () => {
    // SQLite's FAIL conflict policy can retain earlier changes within the failed statement.
    it('discards partial trigger writes before returning a skipped config insert', async () => {
      const project = await seedProject();
      const profile = await seedProfile(project.id);
      const provider = await seedProvider();
      sqlite.exec(`
        CREATE TABLE config_audit (name TEXT UNIQUE);
        INSERT INTO config_audit VALUES ('taken');
        CREATE TRIGGER record_config BEFORE INSERT ON profile_provider_configs
        BEGIN
          INSERT OR FAIL INTO config_audit VALUES (NEW.name), ('taken');
        END;
      `);

      await expect(
        service.createIfMissing({ profileId: profile.id, providerId: provider.id, name: 'new' }),
      ).resolves.toEqual({ inserted: false, reason: 'unknown_constraint' });
      expect(sqlite.prepare('SELECT name FROM config_audit').all()).toEqual([{ name: 'taken' }]);
      expect(await service.listProfileProviderConfigsByProfile(profile.id)).toEqual([]);
    });

    // The unique position index enforces the temporary and final positions during a reorder.
    it('swaps two configs with occupied positions', async () => {
      const project = await seedProject();
      const profile = await seedProfile(project.id);
      const provider = await seedProvider();
      const input = {
        profileId: profile.id,
        providerId: provider.id,
        options: null,
        env: null,
      };
      const first = await service.createProfileProviderConfig({ ...input, name: 'first' });
      const second = await service.createProfileProviderConfig({ ...input, name: 'second' });

      await service.reorderProfileProviderConfigs(profile.id, [second.id, first.id]);

      expect(
        (await service.listProfileProviderConfigsByProfile(profile.id)).map(({ id, position }) => ({
          id,
          position,
        })),
      ).toEqual([
        { id: second.id, position: 0 },
        { id: first.id, position: 1 },
      ]);
    });
  });

  describe('Provider MCP Metadata', () => {
    it('reads and updates metadata', async () => {
      const provider = await service.createProvider({ name: 'mcp-provider' });

      const initial = await service.getProviderMcpMetadata(provider.id);
      expect(initial.mcpConfigured).toBe(false);
      expect(initial.mcpEndpoint).toBeNull();

      await service.updateProviderMcpMetadata(provider.id, {
        mcpConfigured: true,
        mcpEndpoint: 'http://localhost:3000/mcp',
      });

      const updated = await service.getProviderMcpMetadata(provider.id);
      expect(updated.mcpConfigured).toBe(true);
      expect(updated.mcpEndpoint).toBe('http://localhost:3000/mcp');
    });
  });

  // ==========================================
  // Watchers
  // ==========================================

  describe('Watchers', () => {
    let project: Project;

    beforeEach(async () => {
      project = await seedProject();
    });

    it('allows creating multiple watchers with the same eventName in one project', async () => {
      const first = await service.createWatcher({
        projectId: project.id,
        name: 'Watcher One',
        description: null,
        enabled: false,
        scope: 'all',
        scopeFilterId: null,
        pollIntervalMs: 5000,
        viewportLines: 50,
        idleAfterSeconds: 0,
        condition: { type: 'contains', pattern: 'first' },
        cooldownMs: 60000,
        cooldownMode: 'time',
        eventName: 'watcher.conversation.compact_request',
      });

      const second = await service.createWatcher({
        projectId: project.id,
        name: 'Watcher Two',
        description: null,
        enabled: false,
        scope: 'all',
        scopeFilterId: null,
        pollIntervalMs: 5000,
        viewportLines: 50,
        idleAfterSeconds: 0,
        condition: { type: 'contains', pattern: 'second' },
        cooldownMs: 60000,
        cooldownMode: 'time',
        eventName: 'watcher.conversation.compact_request',
      });

      const watchers = await service.listWatchers(project.id);
      const sameEvent = watchers.filter(
        (watcher) => watcher.eventName === 'watcher.conversation.compact_request',
      );

      expect(first.id).not.toBe(second.id);
      expect(sameEvent).toHaveLength(2);
    });

    it('creates a watcher with UUID and timestamps', async () => {
      const watcher = await service.createWatcher(
        makeWatcherInput(project.id, { name: 'Build Watcher' }),
      );

      expect(watcher.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(watcher.name).toBe('Build Watcher');
      expect(watcher.createdAt).toBeDefined();
    });

    it('lists watchers for a project', async () => {
      await service.createWatcher(makeWatcherInput(project.id, { name: 'W1' }));

      const result = await service.listWatchers(project.id);
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('W1');
    });

    it('returns empty array when no watchers exist', async () => {
      const result = await service.listWatchers(project.id);
      expect(result).toEqual([]);
    });

    it('gets a watcher by id', async () => {
      const created = await service.createWatcher(
        makeWatcherInput(project.id, { name: 'Fetch Me' }),
      );

      const fetched = await service.getWatcher(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.name).toBe('Fetch Me');
    });

    it('returns null for missing watcher', async () => {
      const result = await service.getWatcher('nonexistent-id');
      expect(result).toBeNull();
    });

    it('updates a watcher', async () => {
      const watcher = await service.createWatcher(makeWatcherInput(project.id, { name: 'Before' }));

      const updated = await service.updateWatcher(watcher.id, { name: 'After' });
      expect(updated.name).toBe('After');
    });

    it('updates idleAfterSeconds', async () => {
      const watcher = await service.createWatcher(makeWatcherInput(project.id));

      const updated = await service.updateWatcher(watcher.id, { idleAfterSeconds: 300 });
      expect(updated.idleAfterSeconds).toBe(300);
    });

    it('throws NotFoundError when updating nonexistent watcher', async () => {
      await expect(service.updateWatcher('nonexistent-id', { name: 'Nope' })).rejects.toThrow(
        NotFoundError,
      );
    });

    it('deletes a watcher', async () => {
      const watcher = await service.createWatcher(
        makeWatcherInput(project.id, { name: 'Delete Me' }),
      );

      await service.deleteWatcher(watcher.id);

      const fetched = await service.getWatcher(watcher.id);
      expect(fetched).toBeNull();
    });

    it('lists all enabled watchers across projects', async () => {
      const project2 = await seedProject('Project 2');

      await service.createWatcher(makeWatcherInput(project.id, { name: 'Enabled1' }));
      await service.createWatcher(makeWatcherInput(project2.id, { name: 'Enabled2' }));
      await service.createWatcher(
        makeWatcherInput(project.id, { name: 'Disabled', enabled: false }),
      );

      const enabled = await service.listEnabledWatchers();
      expect(enabled).toHaveLength(2);
      expect(enabled.map((w) => w.name).sort()).toEqual(['Enabled1', 'Enabled2']);
    });
  });

  // ==========================================
  // Subscribers
  // ==========================================

  describe('Subscribers', () => {
    let project: Project;

    beforeEach(async () => {
      project = await seedProject();
    });

    it('creates a subscriber with UUID and JSON fields', async () => {
      const inputs = { msg: { source: 'custom' as const, customValue: 'Epic changed!' } };
      const sub = await service.createSubscriber(
        makeSubscriberInput(project.id, { name: 'Test Sub', actionInputs: inputs }),
      );

      expect(sub.id).toBeDefined();
      expect(sub.name).toBe('Test Sub');
      expect(sub.actionInputs).toEqual(inputs);
    });

    it('lists subscribers for a project', async () => {
      await service.createSubscriber(makeSubscriberInput(project.id, { name: 'Sub1' }));

      const result = await service.listSubscribers(project.id);
      expect(result).toHaveLength(1);
    });

    it('returns empty array when no subscribers exist', async () => {
      const result = await service.listSubscribers(project.id);
      expect(result).toEqual([]);
    });

    it('gets a subscriber by id', async () => {
      const created = await service.createSubscriber(
        makeSubscriberInput(project.id, { name: 'Fetch Sub' }),
      );

      const fetched = await service.getSubscriber(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.name).toBe('Fetch Sub');
    });

    it('returns null for missing subscriber', async () => {
      const result = await service.getSubscriber('nonexistent-id');
      expect(result).toBeNull();
    });

    it('updates a subscriber', async () => {
      const sub = await service.createSubscriber(
        makeSubscriberInput(project.id, { name: 'Before' }),
      );

      const updated = await service.updateSubscriber(sub.id, { name: 'After' });
      expect(updated.name).toBe('After');
    });

    it('throws NotFoundError when updating nonexistent subscriber', async () => {
      await expect(service.updateSubscriber('nonexistent-id', { name: 'Nope' })).rejects.toThrow(
        NotFoundError,
      );
    });

    it('deletes a subscriber', async () => {
      const sub = await service.createSubscriber(
        makeSubscriberInput(project.id, { name: 'Delete Me' }),
      );

      await service.deleteSubscriber(sub.id);

      const fetched = await service.getSubscriber(sub.id);
      expect(fetched).toBeNull();
    });

    it('finds enabled subscribers matching event name', async () => {
      await service.createSubscriber(
        makeSubscriberInput(project.id, {
          name: 'Matching',
          eventName: 'epic.created',
        }),
      );
      await service.createSubscriber(
        makeSubscriberInput(project.id, {
          name: 'Disabled',
          eventName: 'epic.created',
          enabled: false,
        }),
      );
      await service.createSubscriber(
        makeSubscriberInput(project.id, {
          name: 'Other Event',
          eventName: 'epic.deleted',
        }),
      );

      const result = await service.findSubscribersByEventName(project.id, 'epic.created');
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('Matching');
    });

    it('handles JSON fields round-trip correctly', async () => {
      const inputs = { nested: { source: 'custom' as const, customValue: 'value' } };
      const filter = { field: 'status', operator: 'equals' as const, value: 'active' };
      const sub = await service.createSubscriber(
        makeSubscriberInput(project.id, {
          name: 'JSON Sub',
          actionInputs: inputs,
          eventFilter: filter,
        }),
      );

      const fetched = await service.getSubscriber(sub.id);
      expect(fetched!.actionInputs).toEqual(inputs);
      expect(fetched!.eventFilter).toEqual(filter);
    });
  });
});
