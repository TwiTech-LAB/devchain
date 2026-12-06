import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { statusesCodec } from '../../projects/template-codec/codecs/statuses.codec';
import { ImportContext } from '../../projects/template-codec/import-context';
import { ProjectFreezeService } from '../../remotes/host/project-freeze.service';
import type { SettingsService } from '../../settings/services/settings.service';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { Epic } from '../../storage/models/domain.models';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { AgentLifecycleService } from '../../teams/services/agent-lifecycle.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { EpicRelationsService } from '../services/epic-relations.service';
import { EpicsService } from '../services/epics.service';
import { EpicsController } from './epics.controller';

type BulkRow = { id: string; version?: number; statusId?: string; agentId?: string | null };

// The route contract and preflight boundary require request parsing and real SQLite writes.
describe('POST /api/epics/bulk-update', () => {
  let app: NestFastifyApplication;
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let storage: LocalStorageService;
  let gate: ProjectWriteGate;
  let agentLifecycle: AgentLifecycleService;
  let getAutoCleanStatusIds: jest.Mock;
  let parent: Epic;
  let child: Epic;
  let secondChild: Epic;
  let activeId: string;
  let doneId: string;
  let providerId: string;

  async function createProject(name: string) {
    return storage.createProject({
      name,
      description: null,
      rootPath: `/tmp/bulk-update-${name}`,
      isTemplate: false,
    });
  }

  async function createAgent(projectId: string, name: string) {
    const profile = await storage.createAgentProfile({ projectId, name });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'default',
      options: null,
      env: null,
    });
    return storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name,
    });
  }

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(database.db, undefined, undefined, gate);
    const project = await createProject('main');
    const { items: statuses } = await storage.listStatuses(project.id);
    activeId = statuses.find(({ label }) => label === 'In Progress')!.id;
    doneId = statuses.find(({ label }) => label === 'Done')!.id;
    providerId = (await storage.createProvider({ name: 'bulk-update-provider' })).id;
    const agent = await createAgent(project.id, 'Assigned');
    parent = await storage.createEpicForProject(project.id, { title: 'Parent', agentId: agent.id });
    child = await storage.createEpicForProject(project.id, {
      title: 'Child',
      parentId: parent.id,
      agentId: agent.id,
    });
    secondChild = await storage.createEpicForProject(project.id, {
      title: 'Second child',
      parentId: parent.id,
      agentId: agent.id,
    });

    const emitter = new EventEmitter2();
    const events = new EventsService(emitter, {
      announceCommitted: jest.fn(),
      recordPublished: jest.fn().mockResolvedValue({
        id: 'event-id',
        publishedAt: new Date().toISOString(),
      }),
    } as unknown as EventLogService);
    agentLifecycle = new AgentLifecycleService(storage, new TeamsStore(database.db), events);
    getAutoCleanStatusIds = jest.fn().mockReturnValue([doneId]);
    const service = new EpicsService(
      storage,
      events,
      { getAutoCleanStatusIds } as unknown as SettingsService,
      emitter,
      gate,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [EpicsController],
      providers: [
        { provide: EpicsService, useValue: service },
        { provide: EpicRelationsService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app?.close();
    sqlite.close();
  });

  function row(epic: Epic, changes: Partial<BulkRow> = {}): BulkRow {
    return { id: epic.id, version: epic.version, ...changes };
  }

  function post(updates: BulkRow[]) {
    return app.inject({
      method: 'POST',
      url: '/api/epics/bulk-update',
      payload: { parentId: parent.id, updates },
    });
  }

  function put(epic: Epic, statusId: string) {
    return app.inject({
      method: 'PUT',
      url: `/api/epics/${epic.id}`,
      payload: { version: epic.version, statusId },
    });
  }

  async function freezeBeforeQueuedWrite<T>(startWrite: (queued: () => void) => Promise<T>) {
    let markQueued!: () => void;
    const queued = new Promise<void>((resolve) => {
      markQueued = resolve;
    });
    const { held, release } = holdTransactionAdmission(sqlite);
    const frozen = new ProjectFreezeService(storage, gate).freeze(parent.projectId);
    const request = startWrite(markQueued);
    try {
      await Promise.race([
        queued,
        request.then(() => {
          throw new Error('Request completed before it reached the write queue');
        }),
      ]);
      expect(gate.isWritable(parent.projectId)).toBe(true);
    } finally {
      release();
      await Promise.all([held, frozen, request]);
    }
    expect(gate.isFrozen(parent.projectId)).toBe(true);
    return request;
  }

  it.each([
    'leaf',
    'bulk leaf',
    'parent with unassigned children',
    'parent with assigned children',
  ])('refuses a queued auto-clean update of a %s after freeze', async (target) => {
    if (target === 'parent with unassigned children') {
      child = await storage.updateEpic(child.id, { agentId: null }, child.version);
      secondChild = await storage.updateEpic(
        secondChild.id,
        { agentId: null },
        secondChild.version,
      );
    }
    const epic = target === 'leaf' || target === 'bulk leaf' ? child : parent;
    const observeWrite = jest.fn();
    sqlite.function('observe_epic_write', () => {
      observeWrite();
      return null;
    });
    sqlite.exec(`
      CREATE TEMP TRIGGER observe_epic_update BEFORE UPDATE ON epics
      BEGIN
        SELECT observe_epic_write();
      END;
    `);

    const write = storage.updateEpicAndClearSubEpicAgents.bind(storage);
    const response = await freezeBeforeQueuedWrite((queued) => {
      jest.spyOn(storage, 'updateEpicAndClearSubEpicAgents').mockImplementationOnce((...args) => {
        const result = write(...args);
        queued();
        return result;
      });
      return target === 'bulk leaf' ? post([row(epic, { statusId: doneId })]) : put(epic, doneId);
    });

    expect(response.statusCode).toBe(423);
    expect(response.json()).toMatchObject({ code: 'PROJECT_FROZEN' });
    expect(observeWrite).not.toHaveBeenCalled();
    expect(
      await Promise.all([parent, child, secondChild].map(({ id }) => storage.getEpic(id))),
    ).toEqual([parent, child, secondChild]);
    expect(sqlite.prepare("SELECT id FROM events WHERE name = 'epic.updated'").all()).toEqual([]);
  });

  async function deletedAgentId() {
    const agent = await createAgent(parent.projectId, 'Deleted');
    await storage.deleteAgent(agent.id, { presets: 'keep' });
    return agent.id;
  }

  it('accepts the versions loaded by the board after the parent cascades to both children', async () => {
    const updates = [parent, child, secondChild].map((epic) => row(epic, { statusId: doneId }));
    const response = await post(updates);

    expect(response.statusCode).toBe(201);
    const expected = [
      { id: parent.id, statusId: doneId, agentId: null, version: 2 },
      { id: child.id, statusId: doneId, agentId: null, version: 3 },
      { id: secondChild.id, statusId: doneId, agentId: null, version: 3 },
    ];
    expect(response.json()).toMatchObject(expected);
    expect(await Promise.all(updates.map(({ id }) => storage.getEpic(id)))).toMatchObject(expected);
    expect(getAutoCleanStatusIds).toHaveBeenCalledTimes(1);
  });

  // Auto-clean acts when a row moves into the status, as a single epic update does. The route
  // with real storage shows what the board saves for a row that stays there and for one that enters.
  it.each([
    ['keeps an explicit assignee on a row that stays in an auto-clean status', true],
    ['clears an explicit assignee on a row that moves into an auto-clean status', false],
  ])('%s', async (_label, alreadyDone) => {
    const unassigned = await storage.updateEpic(
      child.id,
      { agentId: null, ...(alreadyDone ? { statusId: doneId } : {}) },
      child.version,
    );
    const agent = await createAgent(parent.projectId, 'Second');

    const response = await post([
      row(unassigned, { agentId: agent.id, ...(alreadyDone ? {} : { statusId: doneId }) }),
    ]);

    expect(response.statusCode).toBe(201);
    expect(await storage.getEpic(child.id)).toMatchObject({
      statusId: doneId,
      agentId: alreadyDone ? agent.id : null,
      version: unassigned.version + 1,
    });
  });

  it('refuses a deleted assignee on a row that stays in an auto-clean status', async () => {
    const doneChild = await storage.updateEpic(child.id, { statusId: doneId }, child.version);

    const response = await post([row(doneChild, { agentId: await deletedAgentId() })]);

    expect(response.statusCode).toBe(404);
    expect(await storage.getEpic(child.id)).toEqual(doneChild);
  });

  it.each<[string, () => BulkRow | Promise<BulkRow>, number, string]>([
    ['a duplicate id', () => row(parent, { statusId: doneId }), 400, 'validation_error'],
    [
      'another project',
      async () =>
        row(
          await storage.createEpicForProject((await createProject('peer')).id, { title: 'Peer' }),
        ),
      400,
      'validation_error',
    ],
    [
      'a wrong parent',
      async () => row(await storage.createEpicForProject(parent.projectId, { title: 'Outside' })),
      400,
      'validation_error',
    ],
    ['a missing version', () => ({ id: child.id, statusId: activeId }), 400, 'validation_error'],
    [
      'a stale version',
      () => row(child, { statusId: activeId, version: 0 }),
      409,
      'optimistic_lock_error',
    ],
    [
      'a deleted status',
      async () => {
        const status = await storage.createStatus({
          projectId: parent.projectId,
          label: 'Deleted',
          color: '#000000',
          position: 10,
        });
        await storage.deleteStatus(status.id);
        return row(child, { statusId: status.id });
      },
      404,
      'not_found',
    ],
    [
      'a status from another project',
      async () => {
        const peer = await createProject('peer');
        const { items } = await storage.listStatuses(peer.id);
        return row(child, { statusId: items[0].id });
      },
      400,
      'validation_error',
    ],
    [
      'a deleted assignee',
      async () => row(child, { agentId: await deletedAgentId() }),
      404,
      'not_found',
    ],
    [
      'an assignee from another project',
      async () =>
        row(child, { agentId: (await createAgent((await createProject('peer')).id, 'Peer')).id }),
      400,
      'validation_error',
    ],
  ])(
    'refuses a later row with %s before writing the parent',
    async (_label, later, status, code) => {
      const response = await post([row(parent, { statusId: activeId }), await later()]);

      expect(await storage.getEpic(parent.id)).toEqual(parent);
      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({ code });
    },
  );

  it('refuses a stale no-op row', async () => {
    const response = await post([row(child, { version: 0 })]);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'optimistic_lock_error' });
  });

  async function childWithEmptyTitle(): Promise<Epic> {
    sqlite.prepare("UPDATE epics SET title = '' WHERE id = ?").run(child.id);
    return storage.getEpic(child.id);
  }

  it.each<[string, (epic: Epic) => BulkRow]>([
    ['a status change', (epic) => row(epic, { statusId: activeId })],
    [
      'a same-assignee request after the parent cascade',
      (epic) => row(epic, { agentId: epic.agentId }),
    ],
  ])('rejects %s with an empty stored title before any write', async (_label, edit) => {
    const untitled = await childWithEmptyTitle();

    const response = await post([row(parent, { statusId: doneId }), edit(untitled)]);

    expect(response.statusCode).toBe(400);
    expect(
      await Promise.all([parent, untitled, secondChild].map(({ id }) => storage.getEpic(id))),
    ).toEqual([parent, untitled, secondChild]);
    expect(response.json()).toMatchObject({
      code: 'validation_error',
      details: { epicId: untitled.id, issues: [expect.objectContaining({ path: ['epicTitle'] })] },
    });
  });

  it('skips a no-op with an empty stored title and validates a later edit', async () => {
    const untitled = await childWithEmptyTitle();
    const project = await storage.getProject(parent.projectId);
    jest.spyOn(storage, 'getProject').mockRejectedValueOnce(new Error('preflight read failed'));

    const response = await post([row(untitled), row(parent, { statusId: activeId })]);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject([{ id: parent.id, statusId: activeId }]);
    await expect(storage.getEpic(untitled.id)).resolves.toEqual(untitled);

    const event = sqlite
      .prepare("SELECT payload_json FROM events WHERE name = 'epic.updated'")
      .get() as { payload_json: string };
    expect(JSON.parse(event.payload_json)).toMatchObject({
      epicId: parent.id,
      projectName: project.name,
    });
  });

  it('rejects a stored project name that cannot form an update event', async () => {
    sqlite.prepare("UPDATE projects SET name = '' WHERE id = ?").run(parent.projectId);

    const response = await post([row(parent, { statusId: doneId })]);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'validation_error',
      details: { epicId: parent.id, issues: [expect.objectContaining({ path: ['projectName'] })] },
    });
    await expect(storage.getEpic(parent.id)).resolves.toEqual(parent);
  });

  it('rejects a row whose stored version cannot form an update event before any write', async () => {
    // A detach replica admits any integer version.
    sqlite.prepare('UPDATE epics SET version = -2 WHERE id = ?').run(child.id);
    const negative = await storage.getEpic(child.id);

    const response = await post([
      row(parent, { statusId: doneId }),
      row(negative, { statusId: activeId }),
    ]);

    expect(response.statusCode).toBe(400);
    expect(
      await Promise.all([parent, negative, secondChild].map(({ id }) => storage.getEpic(id))),
    ).toEqual([parent, negative, secondChild]);
    expect(response.json()).toMatchObject({
      code: 'validation_error',
      details: { epicId: negative.id, issues: [expect.objectContaining({ path: ['version'] })] },
    });
  });

  it('refuses a stale row after template import maps the epic status', async () => {
    const orphan = await storage.createStatus({
      projectId: parent.projectId,
      label: 'Retired',
      color: '#000000',
      position: 10,
    });
    const loaded = await storage.updateEpic(child.id, { statusId: orphan.id }, child.version);
    const { items: existingStatuses } = await storage.listStatuses(parent.projectId);
    await statusesCodec.apply(
      existingStatuses.filter(({ id }) => id !== orphan.id),
      new ImportContext(),
      'replace',
      {
        projectId: parent.projectId,
        storage,
        existingStatuses,
        statusMappings: { [orphan.id]: 'Done' },
      },
    );

    const response = await post([row(loaded, { statusId: activeId })]);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'optimistic_lock_error' });
    await expect(storage.getEpic(child.id)).resolves.toMatchObject({
      statusId: doneId,
      version: loaded.version + 1,
    });
  });

  it('refuses a stale row after agent deletion clears the epic assignee', async () => {
    const replacement = await createAgent(parent.projectId, 'Replacement');
    await agentLifecycle.delete(child.agentId!, { actor: null });

    const response = await post([row(child, { agentId: replacement.id })]);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'optimistic_lock_error' });
    await expect(storage.getEpic(child.id)).resolves.toMatchObject({
      agentId: null,
      version: child.version + 1,
    });
  });

  it('refuses a later row changed by another writer after this request cascaded to it', async () => {
    const updateAndClear = storage.updateEpicAndClearSubEpicAgents.bind(storage);
    jest
      .spyOn(storage, 'updateEpicAndClearSubEpicAgents')
      .mockImplementationOnce(async (...args) => {
        const result = await updateAndClear(...args);
        await storage.updateEpic(child.id, { statusId: doneId }, child.version + 1);
        return result;
      });

    const response = await post([
      row(parent, { statusId: doneId }),
      row(child, { statusId: doneId }),
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: 'optimistic_lock_error',
      details: { expectedVersion: child.version + 1, actualVersion: child.version + 2 },
    });
    expect(await storage.getEpic(parent.id)).toMatchObject({ statusId: doneId, version: 2 });
    expect(await storage.getEpic(child.id)).toMatchObject({ statusId: doneId, version: 3 });
  });
});
