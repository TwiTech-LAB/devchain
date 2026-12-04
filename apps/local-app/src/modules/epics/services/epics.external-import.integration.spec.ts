import {
  createTestDatabase,
  observeIndependentWriteOnEpicInsert,
} from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import type { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import type { SettingsService } from '../../settings/services/settings.service';
import type { CreateEpicWithExternalTaskLink } from '../../storage/models/domain.models';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { markLinkProjectsSeeded } from '../../storage/local/helpers/external-link-receipts';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { EpicsService } from './epics.service';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';

describe('EpicsService external task import', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let service: EpicsService;
  let hintListener: jest.Mock;
  let emitted: jest.SpiedFunction<EventsService['emitCommitted']>;
  let secretDirectory: string;
  let projectId: string;
  let workspaceId: string;
  let statusId: string;
  let statusName: string;

  beforeEach(async () => {
    ({ sqlite } = createTestDatabase());
    sqlite.pragma('foreign_keys = ON');
    secretDirectory = mkdtempSync(join(tmpdir(), 'devchain-external-import-'));
    storage = new LocalStorageService(
      drizzle(sqlite),
      new IntegrationCredentialCipher({
        secretDirectory,
        machineIdentity: 'test-host:test-user',
      }),
    );
    const emitter = new EventEmitter2();
    hintListener = jest.fn();
    emitter.on('epic.time.scope.invalidated', hintListener);
    const events = new EventsService(emitter, {
      announceCommitted: jest.fn(),
    } as unknown as EventLogService);
    const prepareCommitted = events.prepareCommitted.bind(events);
    jest.spyOn(events, 'prepareCommitted').mockImplementation((...args) => {
      expect(sqlite.inTransaction).toBe(true);
      return prepareCommitted(...args);
    });
    emitted = jest.spyOn(events, 'emitCommitted');
    service = new EpicsService(
      storage,
      events,
      { getAutoCleanStatusIds: jest.fn().mockReturnValue([]) } as unknown as SettingsService,
      emitter,
      createProjectWriteGateStub() as never,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );

    const project = await storage.createProject({
      name: 'External import project',
      description: null,
      rootPath: '/tmp/external-import-project',
      isTemplate: false,
    });
    projectId = project.id;
    workspaceId = project.workspaceId;
    const defaultStatus = (await storage.listStatuses(projectId)).items[0];
    statusId = defaultStatus.id;
    statusName = defaultStatus.label;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  function importInput(
    overrides: Partial<CreateEpicWithExternalTaskLink> = {},
  ): CreateEpicWithExternalTaskLink {
    return {
      epic: {
        projectId,
        title: 'Imported task',
        description: 'Remote task snapshot',
        statusId,
        data: { source: 'external' },
        tags: ['Imported'],
        skillsRequired: ['openai/review'],
      },
      externalTaskLink: {
        connectionId: null,
        provider: 'clickup',
        remoteScopeKey: 'workspace-1',
        remoteTaskId: 'task-1',
        sourceSnapshot: { title: 'Imported task', listId: 'list-a' },
      },
      ...overrides,
    };
  }

  function serviceImportInput(
    input: {
      projectId?: string;
      statusId?: string;
      taskId?: string;
      title?: string;
    } = {},
  ) {
    const taskId = input.taskId ?? 'task-service-import';
    return {
      projectId: input.projectId ?? projectId,
      statusId: input.statusId ?? statusId,
      title: input.title ?? 'Imported through service',
      description: 'Remote task snapshot',
      remote: {
        provider: 'clickup' as const,
        scopeKey: 'workspace-service-import',
        taskId,
        remoteKey: taskId,
        title: 'Remote service task',
        description: 'Remote description',
        webUrl: `https://app.clickup.com/t/${taskId}`,
        workAreaId: 'list-service-import',
        workAreaName: 'Delivery',
        statusName: 'In Progress',
      },
    };
  }

  async function connectClickUp(targetProjectId: string, token: string) {
    return storage.replaceIntegrationConnection(
      {
        projectId: targetProjectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token },
      },
      async () => undefined,
    );
  }

  function persistedEpicCreatedPayload(): Record<string, unknown> {
    const row = sqlite
      .prepare(
        "SELECT payload_json FROM events WHERE name = 'epic.created' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { payload_json: string } | undefined;
    expect(row).toBeDefined();
    return JSON.parse(row!.payload_json) as Record<string, unknown>;
  }

  function persistedEpicUpdatedPayload(): Record<string, unknown> {
    const row = sqlite
      .prepare(
        "SELECT payload_json FROM events WHERE name = 'epic.updated' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { payload_json: string } | undefined;
    expect(row).toBeDefined();
    return JSON.parse(row!.payload_json) as Record<string, unknown>;
  }

  describe('transactional epic.created status snapshot', () => {
    it('persists statusName through createEpic', async () => {
      await service.createEpic({
        projectId,
        title: 'Direct creation',
        description: null,
        statusId,
        data: null,
        tags: [],
      });

      expect(persistedEpicCreatedPayload()).toMatchObject({
        projectName: 'External import project',
        statusId,
        statusName,
      });
      expect(hintListener).not.toHaveBeenCalled();
      expect(emitted).toHaveBeenCalledTimes(1);
    });

    it('persists the resolved default statusName through createEpicForProject', async () => {
      await service.createEpicForProject(projectId, { title: 'Project creation' });

      expect(persistedEpicCreatedPayload()).toMatchObject({
        projectName: 'External import project',
        statusId,
        statusName,
      });
      expect(hintListener).not.toHaveBeenCalled();
      expect(emitted).toHaveBeenCalledTimes(1);
    });

    it('persists statusName through createEpicWithExternalTaskLink', async () => {
      await service.createEpicWithExternalTaskLink(importInput());

      expect(persistedEpicCreatedPayload()).toMatchObject({
        projectName: 'External import project',
        statusId,
        statusName,
      });
      // The link row reshapes linked-boundary rollups, so the scope hint rides
      // after commit as a transient publish — never inside the transaction.
      expect(hintListener).toHaveBeenCalledTimes(1);
      expect(hintListener).toHaveBeenCalledWith({
        workspaceId,
        externalLinks: true,
      });
      expect(emitted).toHaveBeenCalledTimes(1);
    });

    it('persists status names inside an epic.updated status change', async () => {
      const statuses = (await storage.listStatuses(projectId)).items;
      const previousStatus = statuses[0];
      const currentStatus = statuses[1];
      expect(currentStatus).toBeDefined();
      const epic = await service.createEpic({
        projectId,
        title: 'Status update',
        description: null,
        statusId: previousStatus.id,
        data: null,
        tags: [],
      });

      await service.updateEpic(epic.id, { statusId: currentStatus.id }, epic.version);

      expect(persistedEpicUpdatedPayload()).toMatchObject({
        changes: {
          statusId: {
            previous: previousStatus.id,
            current: currentStatus.id,
            previousName: previousStatus.label,
            currentName: currentStatus.label,
          },
        },
      });
      expect(hintListener).not.toHaveBeenCalled();
    });
  });

  it('commits the Epic and link in one outer transaction before emitting epic.created', async () => {
    emitted.mockImplementation(({ name, payload }) => {
      expect(name).toBe('epic.created');
      expect(sqlite.inTransaction).toBe(false);
      const epicId = 'epicId' in payload ? payload.epicId : null;
      expect(
        sqlite
          .prepare('SELECT COUNT(*) AS count FROM external_task_links WHERE epic_id = ?')
          .get(epicId),
      ).toEqual({ count: 1 });
    });

    const result = await service.createEpicWithExternalTaskLink(importInput());

    expect(result.created).toBe(true);
    expect(result.externalTaskLink.epicId).toBe(result.epic.id);
    expect(result.epic).toMatchObject({
      title: 'Imported task',
      data: { source: 'external' },
      tags: ['Imported'],
      skillsRequired: ['openai/review'],
    });
    expect(await storage.getEpic(result.epic.id)).toMatchObject({
      data: { source: 'external' },
      tags: ['Imported'],
      skillsRequired: ['openai/review'],
    });
    expect(hintListener).toHaveBeenCalledTimes(1);
    expect(hintListener).toHaveBeenCalledWith({
      workspaceId,
      externalLinks: true,
    });
    expect(emitted).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  // Integration exercises the actual import transaction and its post-commit hint.
  it.each([true, false])(
    'returns the import result despite a throwing hint listener (created=%s)',
    async (created) => {
      const existing = created
        ? undefined
        : await service.createEpicWithExternalTaskLink(importInput());
      hintListener.mockClear().mockImplementation(() => {
        throw new Error('refresh failed');
      });

      const result = await service.createEpicWithExternalTaskLink(importInput());

      expect(result.created).toBe(created);
      if (existing) expect(result.epic.id).toBe(existing.epic.id);
      await expect(storage.getEpic(result.epic.id)).resolves.toEqual(result.epic);
      expect(hintListener).toHaveBeenCalledTimes(1);
      expect(hintListener).toHaveBeenCalledWith({ workspaceId, externalLinks: true });
      expect(emitted).toHaveBeenCalledTimes(1);
    },
  );

  it('commits the import when the workspace lookup fails before the write', async () => {
    const getProject = jest
      .spyOn(storage, 'getProject')
      .mockRejectedValue(new Error('project read failed'));
    const write = jest.spyOn(storage, 'createEpicWithExternalTaskLink');

    const result = await service.createEpicWithExternalTaskLink(importInput());

    expect(result.created).toBe(true);
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(getProject.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
    expect(hintListener).not.toHaveBeenCalled();
  });

  it('rolls back the Epic when the external link cannot satisfy its connection FK', async () => {
    const input = importInput({
      externalTaskLink: {
        connectionId: 'missing-connection',
        provider: 'jira',
        remoteScopeKey: 'acme.atlassian.net',
        remoteTaskId: '10001',
        sourceSnapshot: { title: 'ENG-1' },
      },
    });
    const independent = observeIndependentWriteOnEpicInsert(sqlite);

    await expect(service.createEpicWithExternalTaskLink(input)).rejects.toBeInstanceOf(
      NotFoundError,
    );

    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 0,
    });
    expect(hintListener).not.toHaveBeenCalled();
    expect(emitted).not.toHaveBeenCalled();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE name = 'epic.created'").get(),
    ).toEqual({
      count: 0,
    });
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(independent.count()).toBe(1);
  });

  it('rolls back the hosted import on a connection generation mismatch', async () => {
    const connection = await connectClickUp(projectId, 'initial-token');
    await storage.runInSyncTransaction(() => markLinkProjectsSeeded(sqlite, [projectId]));
    const { epic, externalTaskLink } = importInput();
    const independent = observeIndependentWriteOnEpicInsert(sqlite);

    await expect(
      storage.importHostedExternalTask({
        idempotencyKey: 'import:clickup:workspace-1:task-1',
        epic,
        link: {
          ...externalTaskLink,
          connectionId: connection.id,
          connectionGeneration: connection.generation + 1,
        },
      }),
    ).rejects.toMatchObject({
      code: 'INTEGRATION_CONNECTION_CHANGED',
      statusCode: 409,
    });

    expect(sqlite.prepare('SELECT id FROM epics').all()).toEqual([]);
    expect(sqlite.prepare('SELECT id FROM external_task_links').all()).toEqual([]);
    expect(sqlite.prepare('SELECT id FROM external_link_receipts').all()).toEqual([]);
    expect(independent.count()).toBe(1);
  });

  it('rolls back an atomic import when the connection belongs to another project', async () => {
    const connectionProject = await storage.createProject({
      name: 'Connection owner',
      description: null,
      rootPath: '/tmp/connection-owner',
      isTemplate: false,
    });
    const connection = await storage.replaceIntegrationConnection(
      {
        projectId: connectionProject.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'project-a-token' },
      },
      async () => undefined,
    );
    const input = importInput({
      externalTaskLink: {
        connectionId: connection.id,
        provider: 'clickup',
        remoteScopeKey: 'workspace-ownership',
        remoteTaskId: 'task-cross-project',
        sourceSnapshot: { title: 'Cross-project task' },
      },
    });

    await expect(service.createEpicWithExternalTaskLink(input)).rejects.toMatchObject<
      Partial<ValidationError>
    >({
      message: 'External task link project must match its connection.',
    });

    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 0,
    });
    expect(emitted).not.toHaveBeenCalled();
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('binds a new import to the exact project connection', async () => {
    const connection = await connectClickUp(projectId, 'project-token');

    const result = await service.importExternalTask(serviceImportInput());

    expect(result).toMatchObject({
      created: true,
      epic: { projectId },
      externalTaskLink: { connectionId: connection.id },
    });
    expect(
      sqlite
        .prepare('SELECT connection_id AS connectionId FROM external_task_links WHERE id = ?')
        .get(result.externalTaskLink.id),
    ).toEqual({ connectionId: connection.id });
  });

  it('returns the same project Epic after disconnect and reconnect without rebinding', async () => {
    const originalConnection = await connectClickUp(projectId, 'original-token');
    const original = await service.importExternalTask(
      serviceImportInput({ taskId: 'task-reconnect' }),
    );

    await storage.disconnectIntegrationConnection({ projectId, provider: 'clickup' });
    const reconnected = await connectClickUp(projectId, 'fresh-token');
    expect(reconnected.id).not.toBe(originalConnection.id);

    const repeated = await service.importExternalTask(
      serviceImportInput({ taskId: 'task-reconnect' }),
    );

    // The project keeps its original Epic and link; the disconnected
    // snapshot's null connection id survives — reconnect never rebinds it.
    expect(repeated).toMatchObject({
      created: false,
      epic: { id: original.epic.id, projectId },
      externalTaskLink: { id: original.externalTaskLink.id, connectionId: null },
    });
    expect(
      sqlite
        .prepare('SELECT connection_id AS connectionId FROM external_task_links WHERE id = ?')
        .get(original.externalTaskLink.id),
    ).toEqual({ connectionId: null });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 1,
    });
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('imports one remote identity per project and keeps each project on reimport', async () => {
    const otherProject = await storage.createProject({
      name: 'Other import project',
      description: null,
      rootPath: '/tmp/other-import-project',
      isTemplate: false,
    });
    const otherStatus = (await storage.listStatuses(otherProject.id)).items[0]!;
    const [originalConnection, otherConnection] = await Promise.all([
      connectClickUp(projectId, 'original-project-token'),
      connectClickUp(otherProject.id, 'other-project-token'),
    ]);
    const original = await service.importExternalTask(
      serviceImportInput({ taskId: 'task-global-existing' }),
    );

    // Another project imports the same remote identity as its own Epic;
    // it never receives the first project's Epic or link.
    const otherImport = await service.importExternalTask(
      serviceImportInput({
        projectId: otherProject.id,
        statusId: otherStatus.id,
        taskId: 'task-global-existing',
        title: 'Same task in another project',
      }),
    );
    expect(otherImport).toMatchObject({
      created: true,
      epic: { id: expect.not.stringMatching(original.epic.id), projectId: otherProject.id },
      externalTaskLink: {
        id: expect.not.stringMatching(original.externalTaskLink.id),
        connectionId: otherConnection.id,
      },
    });

    // Each repeat import returns its own project's original Epic and link.
    const repeated = await service.importExternalTask(
      serviceImportInput({ taskId: 'task-global-existing' }),
    );
    expect(repeated).toMatchObject({
      created: false,
      epic: { id: original.epic.id, projectId },
      externalTaskLink: {
        id: original.externalTaskLink.id,
        connectionId: originalConnection.id,
      },
    });
    const repeatedOther = await service.importExternalTask(
      serviceImportInput({
        projectId: otherProject.id,
        statusId: otherStatus.id,
        taskId: 'task-global-existing',
        title: 'Same task in another project',
      }),
    );
    expect(repeatedOther).toMatchObject({
      created: false,
      epic: { id: otherImport.epic.id, projectId: otherProject.id },
      externalTaskLink: { id: otherImport.externalTaskLink.id },
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 2 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 2,
    });
  });

  it('lets concurrent cross-project imports create one Epic in each project', async () => {
    const otherProject = await storage.createProject({
      name: 'Concurrent import project',
      description: null,
      rootPath: '/tmp/concurrent-import-project',
      isTemplate: false,
    });
    const otherStatus = (await storage.listStatuses(otherProject.id)).items[0]!;
    await Promise.all([
      connectClickUp(projectId, 'first-concurrent-token'),
      connectClickUp(otherProject.id, 'second-concurrent-token'),
    ]);

    const results = await Promise.all([
      service.importExternalTask(serviceImportInput({ taskId: 'task-global-race' })),
      service.importExternalTask(
        serviceImportInput({
          projectId: otherProject.id,
          statusId: otherStatus.id,
          taskId: 'task-global-race',
        }),
      ),
    ]);

    expect(results.map((result) => result.created)).toEqual([true, true]);
    expect(results[0]!.epic.projectId).toBe(projectId);
    expect(results[1]!.epic.projectId).toBe(otherProject.id);
    expect(new Set(results.map((result) => result.epic.id)).size).toBe(2);
    expect(new Set(results.map((result) => result.externalTaskLink.id)).size).toBe(2);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 2 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 2,
    });
    expect(emitted).toHaveBeenCalledTimes(2);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('recovers a link uniqueness race after rollback and emits only for the winner', async () => {
    const firstInput = importInput();
    const movedTaskInput = importInput({
      epic: { ...firstInput.epic, title: 'Duplicate import attempt' },
      externalTaskLink: {
        ...firstInput.externalTaskLink,
        sourceSnapshot: { title: 'Imported task', listId: 'list-b' },
      },
    });
    const independent = observeIndependentWriteOnEpicInsert(sqlite);

    const results = await Promise.all([
      service.createEpicWithExternalTaskLink(firstInput),
      service.createEpicWithExternalTaskLink(movedTaskInput),
    ]);

    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(new Set(results.map((result) => result.epic.id)).size).toBe(1);
    expect(new Set(results.map((result) => result.externalTaskLink.id)).size).toBe(1);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get()).toEqual({ count: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM external_task_links').get()).toEqual({
      count: 1,
    });
    // Both racing callers resolve (one creates, one recovers), so both emit
    // the post-commit scope hint; only the winner emits epic.created.
    expect(hintListener).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 2; i += 1) {
      expect(hintListener).toHaveBeenNthCalledWith(i + 1, {
        workspaceId,
        externalLinks: true,
      });
    }
    expect(emitted).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(independent.count()).toBe(2);
  });
});
