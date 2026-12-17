import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { EpicUpdatedEventPayload } from '../../events/catalog/epic.updated';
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
import { createTrackInput } from '../../../../test/factories/track';

type BulkRow = { id: string; version?: number; statusId?: string; agentId?: string | null };

// The route contract and preflight boundary require request parsing and real SQLite writes.
describe('Epic routes backed by SQLite', () => {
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
  let emitted: EpicUpdatedEventPayload[];

  async function createProject(name: string) {
    return storage.createProject({
      name,
      description: null,
      rootPath: `/tmp/bulk-update-${name}`,
      isTemplate: false,
    });
  }

  async function createAgent(projectId: string, name: string, trackId?: string) {
    const profile = await storage.createAgentProfile({
      projectId,
      name: trackId ? `${name} (track)` : name,
    });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'default',
      options: null,
      env: null,
    });
    return storage.createAgent({
      projectId,
      trackId,
      profileId: profile.id,
      providerConfigId: config.id,
      name,
    });
  }

  async function createTrack(
    projectId: string,
    slug: string,
    status: 'active' | 'creating' = 'active',
  ) {
    return storage.createTrack(createTrackInput(projectId, slug, { status }));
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
    emitted = [];
    emitter.on('epic.updated', (payload: EpicUpdatedEventPayload) => {
      expect(sqlite.inTransaction).toBe(false);
      emitted.push(payload);
    });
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

  describe('POST /api/epics/sub-epics/counts/batch', () => {
    function batch(parentIds: string[], projectId = parent.projectId) {
      return app.inject({
        method: 'POST',
        url: '/api/epics/sub-epics/counts/batch',
        payload: { projectId, parentIds },
      });
    }

    it('matches single-parent counts including archived children beyond the first page', async () => {
      const projectId = parent.projectId;
      const archived = await storage.createStatus({
        projectId,
        label: 'Archived',
        color: '#000000',
        position: 100,
      });
      await storage.createEpicForProject(projectId, {
        title: 'Archived child',
        parentId: parent.id,
        statusId: archived.id,
      });
      const page = await storage.listSubEpics(parent.id, { limit: 1 });
      expect(page.items).toHaveLength(1);
      const single = await app.get(EpicsService).countSubEpicsByStatus(parent.id);
      expect(single).toEqual({ [child.statusId]: 2, [archived.id]: 1 });

      const result = await batch([parent.id]);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ items: [{ parentId: parent.id, counts: single }] });
    });

    it('keeps empty roots and omits deleted, missing, foreign and non-root IDs', async () => {
      const empty = await storage.createEpicForProject(parent.projectId, { title: 'Empty' });
      const deleted = await storage.createEpicForProject(parent.projectId, { title: 'Deleted' });
      const other = await createProject('foreign');
      const foreign = await storage.createEpicForProject(other.id, { title: 'Foreign' });
      await storage.deleteEpic(deleted.id);
      const result = await batch([
        empty.id,
        child.id,
        deleted.id,
        'missing',
        foreign.id,
        parent.id,
      ]);
      expect(result.statusCode).toBe(200);
      expect(result.json().items).toHaveLength(2);
      expect(result.json().items).toEqual(
        expect.arrayContaining([
          { parentId: empty.id, counts: {} },
          { parentId: parent.id, counts: { [child.statusId]: 2 } },
        ]),
      );
    });

    it('returns all 1,000 requested roots with non-UUID IDs', async () => {
      const ids = Array.from({ length: 1000 }, (_, index) => `root-${index}`);
      const insert = sqlite.prepare(
        `INSERT INTO epics (id, project_id, title, status_id, created_at, updated_at)
         VALUES (?, ?, 'Root', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      );
      for (const id of ids) insert.run(id, parent.projectId, parent.statusId);
      const result = await batch(ids);
      expect(result.statusCode).toBe(200);
      const { items } = result.json<{ items: { parentId: string }[] }>();
      expect(items).toHaveLength(ids.length);
      expect(items.map(({ parentId }) => parentId).sort()).toEqual(ids.sort());
    });

    it.each([
      { parentIds: [] },
      { parentIds: [''] },
      { parentIds: ['a', 'a'] },
      { parentIds: ['a'], projectId: '' },
      { parentIds: Array.from({ length: 1001 }, (_, index) => String(index)) },
    ])('rejects invalid batch %#', async ({ parentIds, projectId }) => {
      expect((await batch(parentIds, projectId)).statusCode).toBe(400);
    });
  });

  function row(epic: Epic, changes: Partial<BulkRow> = {}): BulkRow {
    return { id: epic.id, version: epic.version, ...changes };
  }

  function post(
    updates: BulkRow[],
    options: { targetTrackId?: string | null; parentId?: string | null } = {},
  ) {
    return app.inject({
      method: 'POST',
      url: '/api/epics/bulk-update',
      payload: { parentId: parent.id, updates, ...options },
    });
  }

  function put(epic: Epic, changes: { statusId?: string; parentId?: string }) {
    return app.inject({
      method: 'PUT',
      url: `/api/epics/${epic.id}`,
      payload: { version: epic.version, ...changes },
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
    'group transfer',
    'leaf',
    'bulk leaf',
    'parent with unassigned children',
    'parent with assigned children',
  ])('refuses a queued %s update after freeze', async (target) => {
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

    const track =
      target === 'group transfer' ? await createTrack(parent.projectId, 'destination') : null;
    const write = storage.updateEpicAndClearSubEpicAgents.bind(storage);
    const response = await freezeBeforeQueuedWrite((queued) => {
      if (track) {
        const transfer = storage.transferEpicGroup.bind(storage);
        jest.spyOn(storage, 'transferEpicGroup').mockImplementationOnce((...args) => {
          const result = transfer(...args);
          queued();
          return result;
        });
        return post([parent, child, secondChild].map(unassign), { targetTrackId: track.id });
      }
      jest.spyOn(storage, 'updateEpicAndClearSubEpicAgents').mockImplementationOnce((...args) => {
        const result = write(...args);
        queued();
        return result;
      });
      return target === 'bulk leaf'
        ? post([row(epic, { statusId: doneId })])
        : put(epic, { statusId: doneId });
    });

    expect(response.statusCode).toBe(423);
    expect(response.json()).toMatchObject({ code: 'PROJECT_FROZEN' });
    expect(observeWrite).not.toHaveBeenCalled();
    await expectNoTransfer();
  });

  async function deletedAgentId() {
    const agent = await createAgent(parent.projectId, 'Deleted');
    await storage.deleteAgent(agent.id, { presets: 'keep' });
    return agent.id;
  }

  function storedUpdates(): EpicUpdatedEventPayload[] {
    const records = sqlite
      .prepare("SELECT payload_json FROM events WHERE name = 'epic.updated' ORDER BY rowid")
      .pluck()
      .all() as string[];
    return records.map((record) => JSON.parse(record));
  }

  function unassign({ id, version }: Epic) {
    return { id, version, agentId: null };
  }

  async function expectNoTransfer(
    original = [parent, child, secondChild],
    events: EpicUpdatedEventPayload[] = [],
  ) {
    expect(await Promise.all(original.map(({ id }) => storage.getEpic(id)))).toEqual(original);
    expect(storedUpdates()).toEqual(events);
    expect(emitted).toEqual(events);
  }

  it('moves the parent first, applying auto-clean and destination assignments once per row', async () => {
    const track = await createTrack(parent.projectId, 'destination');
    const agent = await createAgent(parent.projectId, 'Destination', track.id);
    const before = await storage.getStatus(parent.statusId);
    child = await storage.updateEpic(child.id, { statusId: doneId, tags: ['keep'] }, child.version);
    const response = await post(
      [
        row(child, { agentId: agent.id }),
        row(parent, { statusId: doneId, agentId: agent.id }),
        unassign(secondChild),
      ],
      { targetTrackId: track.id },
    );

    expect(response.statusCode).toBe(201);
    const expected = [parent, child, secondChild].map((epic) => ({
      ...epic,
      version: epic.version + 1,
      updatedAt: expect.any(String),
      trackId: track.id,
      statusId: epic === parent ? doneId : epic.statusId,
      agentId: epic === child ? agent.id : null,
    }));
    expect(response.json()).toEqual(expected);
    expect(await Promise.all(expected.map(({ id }) => storage.getEpic(id)))).toEqual(expected);
    expect(storedUpdates()).toEqual(emitted);
    expect(emitted.map((event) => event.epicId)).toEqual(expected.map(({ id }) => id));
    for (const [index, event] of emitted.entries()) {
      expect(event).toMatchObject({
        projectName: 'main',
        trackId: track.id,
        version: expected[index].version,
        recipientIds: event.epicId === child.id ? [agent.id] : [],
      });
      expect(event.changes).toEqual({
        trackId: { previous: null, current: track.id },
        agentId: {
          previous: parent.agentId,
          previousName: 'Assigned',
          current: expected[index].agentId,
          ...(event.epicId === child.id && { currentName: agent.name }),
        },
        ...(event.epicId === parent.id && {
          statusId: {
            previous: before.id,
            previousName: before.label,
            current: doneId,
            currentName: 'Done',
          },
        }),
      });
    }
  });

  it('moves unassigned epics between tracks and back to Main only on explicit null', async () => {
    const first = await createTrack(parent.projectId, 'first');
    const next = await createTrack(parent.projectId, 'next');
    let group = [parent, child, secondChild];
    for (const targetTrackId of [first.id, next.id, null]) {
      const source = group[0].trackId;
      const response = await post(group.map(unassign), { targetTrackId });
      expect(response.statusCode).toBe(201);
      group = response.json<Epic[]>();
      expect(group.map((epic) => epic.trackId)).toEqual([
        targetTrackId,
        targetTrackId,
        targetTrackId,
      ]);
      if (source !== null) {
        for (const event of emitted.slice(-3)) {
          expect(event.trackId).toBe(targetTrackId);
          expect(event.changes).toEqual({ trackId: { previous: source, current: targetTrackId } });
          expect(event.recipientIds).toEqual([]);
        }
      }
      if (targetTrackId === first.id) {
        const edit = await post([row(group[0], { statusId: activeId })]);
        expect(edit.statusCode).toBe(201);
        [group[0]] = edit.json<Epic[]>();
        expect(group[0].trackId).toBe(first.id);
      }
    }
    expect(emitted).toHaveLength(10);
    expect(storedUpdates()).toEqual(emitted);
  });

  it.each(['write', 'event'])(
    'rolls back the group after a later %s failure and permits retry',
    async (failure) => {
      const track = await createTrack(parent.projectId, 'destination');
      const attempt = () =>
        post([parent, child, secondChild].map(unassign), { targetTrackId: track.id });
      const operation = failure === 'write' ? 'BEFORE UPDATE ON epics' : 'BEFORE INSERT ON events';
      sqlite.exec(`
      CREATE TEMP TRIGGER fail_transfer ${operation}
      WHEN (SELECT count(*) FROM events WHERE name = 'epic.updated') = 1
      BEGIN SELECT RAISE(ABORT, 'later transfer failure'); END;
    `);
      expect((await attempt()).statusCode).toBe(500);
      await expectNoTransfer();
      sqlite.exec('DROP TRIGGER fail_transfer');
      expect((await attempt()).statusCode).toBe(201);
      expect(emitted).toHaveLength(3);
      expect(storedUpdates()).toEqual(emitted);
    },
  );

  it.each<[string, () => Promise<string | null>]>([
    ['the current track', async () => null],
    [
      'an inactive track',
      async () => (await createTrack(parent.projectId, 'pending', 'creating')).id,
    ],
    [
      'another project’s track',
      async () => (await createTrack((await createProject('peer')).id, 'other')).id,
    ],
    ['an invalid track id', async () => 'main'],
  ])('refuses a move to %s without applying ordinary edits', async (_label, target) => {
    const response = await post([parent, child, secondChild].map(unassign), {
      targetTrackId: await target(),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_error' });
    await expectNoTransfer();
  });

  it.each<[string, () => BulkRow[] | Promise<BulkRow[]>, number]>([
    ['a missing root row', () => [unassign(child), unassign(secondChild)], 400],
    ['duplicate ids', () => [parent, child, child].map(unassign), 400],
    ['an implicit assignment', () => [unassign(parent), unassign(child), row(secondChild)], 400],
    [
      'a missing version',
      () => [unassign(parent), unassign(child), { id: secondChild.id, agentId: null }],
      400,
    ],
    ['an incomplete child list', () => [parent, child].map(unassign), 409],
    [
      'a replaced child',
      async () => {
        const unrelated = await storage.createEpicForProject(parent.projectId, { title: 'Other' });
        return [parent, child, unrelated].map(unassign);
      },
      409,
    ],
    [
      'a stale child',
      () => [unassign(parent), unassign(child), { ...unassign(secondChild), version: 0 }],
      409,
    ],
    [
      'a source assignee',
      () => [unassign(parent), unassign(child), row(secondChild, { agentId: parent.agentId })],
      400,
    ],
    [
      'a foreign agent',
      async () => {
        const foreign = await createAgent((await createProject('peer')).id, 'Peer');
        return [unassign(parent), unassign(child), row(secondChild, { agentId: foreign.id })];
      },
      400,
    ],
    [
      'a foreign status',
      async () => {
        const { items } = await storage.listStatuses((await createProject('peer')).id);
        return [
          unassign(parent),
          unassign(child),
          { ...unassign(secondChild), statusId: items[0].id },
        ];
      },
      400,
    ],
  ])('leaves the group intact on a transfer with %s', async (_label, updates, status) => {
    const track = await createTrack(parent.projectId, 'destination');
    const response = await post(await updates(), { targetTrackId: track.id });
    expect(response.statusCode).toBe(status);
    await expectNoTransfer();
  });

  it('refuses a transfer without a parentId', async () => {
    const track = await createTrack(parent.projectId, 'destination');
    const response = await post([unassign(child)], {
      parentId: undefined,
      targetTrackId: track.id,
    });
    expect(response.statusCode).toBe(400);
    await expectNoTransfer();
  });

  it('reports a stale transfer before validating the reparented root as a child', async () => {
    const track = await createTrack(parent.projectId, 'destination');
    const root = await storage.createEpicForProject(parent.projectId, { title: 'Moving root' });
    const response = await put(root, { parentId: parent.id });
    expect(response.statusCode).toBe(200);
    const saved = await storage.getEpic(root.id);
    expect(saved).toMatchObject({ parentId: parent.id, version: root.version + 1 });
    const events = storedUpdates();
    expect(events).toHaveLength(1);

    for (const [epic, status] of [
      [root, 409],
      [saved, 400],
    ] as const) {
      const transfer = await post([unassign(epic)], { parentId: root.id, targetTrackId: track.id });
      expect(transfer.statusCode).toBe(status);
      await expectNoTransfer([parent, child, secondChild, saved], events);
    }
  });

  it('checks membership after admission, including children beyond the first page', async () => {
    const track = await createTrack(parent.projectId, 'destination');
    const group = [parent, child, secondChild];
    for (let index = 0; index < 98; index++) {
      group.push(
        await storage.createEpicForProject(parent.projectId, {
          title: String(index),
          parentId: parent.id,
        }),
      );
    }
    const attempt = () => post(group.map(unassign), { targetTrackId: track.id });
    const transfer = storage.transferEpicGroup.bind(storage);
    let added!: Promise<Epic>;
    jest.spyOn(storage, 'transferEpicGroup').mockImplementationOnce((...args) => {
      added = storage.createEpic({
        projectId: parent.projectId,
        title: 'Added',
        parentId: parent.id,
        statusId: activeId,
        description: null,
        tags: [],
        data: null,
      });
      return transfer(...args);
    });
    expect((await attempt()).statusCode).toBe(409);
    group.push(await added);
    await expectNoTransfer(group);
    const retry = await attempt();
    expect(retry.statusCode).toBe(201);
    expect(retry.json<Epic[]>()).toHaveLength(group.length);
  });

  it.each(['parent', 'child'])(
    'keeps a scheduled %s in Main until its template link is cleared',
    async (member) => {
      const { projectId } = parent;
      const track = await createTrack(projectId, 'destination');
      const peer = await storage.createEpicForProject(projectId, { title: 'Peer' });
      const relation = await storage.setEpicRelation({
        epicId: parent.id,
        relatedEpicId: peer.id,
        type: 'blocks',
      });
      const schedule = await storage.createScheduledEpic({
        projectId,
        name: 'Daily',
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        enabled: false,
        titleTemplate: 'Standup',
        descriptionTemplate: null,
        templateStatusId: null,
        templateParentEpicId: member === 'parent' ? parent.id : child.id,
        templateAgentId: null,
        templateTags: [],
        allowOverlap: false,
        missedRunPolicy: 'skip',
      });
      const move = () =>
        post([parent, child, secondChild].map(unassign), { targetTrackId: track.id });
      const refused = await move();
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/schedule/i),
      });
      expect(await storage.getScheduledEpic(schedule.id)).toEqual(schedule);
      await expectNoTransfer();

      await storage.updateScheduledEpic(
        schedule.id,
        { templateParentEpicId: null },
        schedule.configVersion,
      );
      expect((await move()).statusCode).toBe(201);
      expect(await storage.listEpicRelations(parent.id)).toMatchObject({
        items: [{ relationId: relation.id, epicId: peer.id }],
      });
    },
  );

  // Both writers must join the SQLite admission queue before either transaction runs.
  it.each(['lane', 'move'])(
    'prevents a lane from linking a moved child when the %s queues first',
    async (first) => {
      const { projectId } = parent;
      const track = await createTrack(projectId, 'destination');
      const reserve = () =>
        storage.createWorktreeAtomicCapped(
          {
            projectId,
            name: 'linked',
            path: '/tmp/linked',
            branch: 'devchain/linked',
            baseBranch: 'main',
            baseSha: 'deadbeef',
            createdByType: 'user',
            epicId: child.id,
          },
          5,
        );
      const move = () =>
        app.get(EpicsService).transferEpicGroup({
          parentId: parent.id,
          targetTrackId: track.id,
          updates: [parent, child, secondChild].map(unassign),
        });
      if (first === 'lane') {
        const [lane] = await Promise.all([
          reserve(),
          expect(move()).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/lane/i),
          }),
        ]);
        expect(await storage.getWorktree(lane.id)).toEqual(lane);
        await expectNoTransfer();
        await storage.deleteWorktree(lane.id);
        await move();
      } else {
        await Promise.all([
          move(),
          expect(reserve()).rejects.toMatchObject({
            code: 'WORKTREE_INVALID_EPIC',
            statusCode: 400,
          }),
        ]);
      }
      expect(await storage.listWorktrees(projectId)).toEqual([]);
      expect(await storage.getEpic(child.id)).toMatchObject({ trackId: track.id });
      expect(storedUpdates()).toHaveLength(3);
    },
  );

  it('creates track epics and filters every list mode with REST track scope', async () => {
    const { projectId } = parent;
    const track = await createTrack(projectId, 'feature');
    const pending = await createTrack(projectId, 'pending', 'creating');
    const foreign = await createTrack((await createProject('foreign')).id, 'foreign');
    const create = (trackId: string, title: string) =>
      app.inject({
        method: 'POST',
        url: '/api/epics',
        payload: { projectId, trackId, title, statusId: parent.statusId },
      });
    const result = await create(track.id, 'Feature work');
    expect(result.statusCode).toBe(201);
    const tracked = result.json<Epic>();
    expect(tracked.trackId).toBe(track.id);
    for (const invalid of [pending.id, foreign.id]) {
      const refused = await create(invalid, 'Refused');
      expect(refused.statusCode).toBe(400);
    }
    const inherited = await storage.createEpicForProject(projectId, {
      title: 'Feature child',
      parentId: tracked.id,
    });
    const list = async (query: string) => {
      const response = await app.inject({ method: 'GET', url: `/api/epics?${query}` });
      expect(response.statusCode).toBe(200);
      return response.json<{ items: Epic[]; total: number }>();
    };
    expect((await list(`projectId=${projectId}`)).items.map((e) => e.trackId)).toEqual(
      expect.arrayContaining([track.id, null]),
    );
    expect(await list(`projectId=${projectId}&track=${track.id}`)).toMatchObject({
      total: 2,
      items: expect.arrayContaining([{ ...tracked }, { ...inherited }]),
    });
    const main = await list(`statusId=${parent.statusId}&track=main`);
    expect(main.total).toBe(3);
    expect(main.items.map((e) => e.id)).toEqual(
      expect.arrayContaining([parent.id, child.id, secondChild.id]),
    );
    expect(await list(`parentId=${tracked.id}&track=main`)).toMatchObject({ total: 0, items: [] });
  });

  it('inherits the parent track and rejects cross-track parent and assignee changes in SQLite', async () => {
    const { projectId } = parent;
    const track = await createTrack(projectId, 'feature');
    const sameName = await createAgent(projectId, 'Assigned', track.id);
    const tracked = await storage.createEpicForProject(projectId, {
      title: 'Feature',
      trackId: track.id,
    });
    const inherited = await storage.createEpicForProject(projectId, {
      title: 'Feature child',
      parentId: tracked.id,
      agentName: sameName.name,
    });
    expect(inherited).toMatchObject({ trackId: track.id, agentId: sameName.id });
    await expect(
      storage.createEpicForProject(projectId, {
        title: 'Explicit Main child',
        parentId: tracked.id,
        trackId: null,
      }),
    ).rejects.toThrow('same track');
    await expect(
      storage.createEpicForProject(projectId, {
        title: 'Wrong assignee',
        trackId: track.id,
        agentId: parent.agentId,
      }),
    ).rejects.toThrow('same track');
    await expect(
      storage.updateEpic(inherited.id, { parentId: parent.id }, inherited.version),
    ).rejects.toThrow('same track');
    await expect(
      storage.updateEpic(inherited.id, { agentId: parent.agentId }, inherited.version),
    ).rejects.toThrow('same track');
    expect(await storage.getEpic(inherited.id)).toEqual(inherited);
  });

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
