import { createTrackInput } from '../../../../test/factories/track';
import type { EpicRelationInputOperation } from './epics.service';
import {
  createTestDatabase,
  observeIndependentWriteOnEpicInsert,
} from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import * as crypto from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  ForbiddenError,
  IndexedRelationError,
  NotFoundError,
  RelationRouteConflictError,
  ValidationError,
  type AppError,
} from '../../../common/errors/error-types';
import type { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import type { SettingsService } from '../../settings/services/settings.service';
import type { TransactionalStorage } from '../../storage/interfaces/storage.interface';
import type { Agent, Epic, Project } from '../../storage/models/domain.models';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { EpicRelationsService } from './epic-relations.service';
import { EpicsService } from './epics.service';

jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return { ...actual, randomUUID: jest.fn(actual.randomUUID) };
});

const LOWER_EPIC_ID = '00000000-0000-4000-8000-000000000010';
const HIGHER_EPIC_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff0';
const RELATION_ID = '99999999-9999-4999-8999-999999999999';
const realRandomUUID = jest.requireActual<typeof import('node:crypto')>('node:crypto').randomUUID;
const randomUUIDMock = crypto.randomUUID as jest.MockedFunction<typeof crypto.randomUUID>;

describe('EpicsService atomic relation creation', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let service: EpicsService;
  let events: EventsService;
  let emitted: jest.SpiedFunction<EventsService['emitCommitted']>;
  let timeHintListener: jest.Mock;
  let relationHintListener: jest.Mock;
  let project: Project;
  let actor: Agent;
  let target: Epic;
  let gate: ProjectWriteGate;

  beforeEach(async () => {
    resetRandomUUID();
    ({ sqlite } = createTestDatabase());
    sqlite.pragma('foreign_keys = ON');
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(drizzle(sqlite), undefined, undefined, gate);
    const emitter = new EventEmitter2();
    timeHintListener = jest.fn();
    relationHintListener = jest.fn();
    emitter.on('epic.time.scope.invalidated', timeHintListener);
    emitter.on('epic.relations.invalidated', relationHintListener);
    events = new EventsService(emitter, {
      announceCommitted: jest.fn(),
    } as unknown as EventLogService);
    const prepareCommitted = events.prepareCommitted.bind(events);
    jest.spyOn(events, 'prepareCommitted').mockImplementation((...args) => {
      expect(sqlite.inTransaction).toBe(true);
      if (args[0] === 'epic.created') {
        const relationCount = (
          sqlite.prepare('SELECT COUNT(*) AS count FROM epic_relations').get() as { count: number }
        ).count;
        expect(relationCount).toBeGreaterThan(0);
      }
      return prepareCommitted(...args);
    });
    emitted = jest.spyOn(events, 'emitCommitted');
    service = new EpicsService(
      storage,
      events,
      { getAutoCleanStatusIds: jest.fn().mockReturnValue([]) } as unknown as SettingsService,
      emitter,
      gate,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
    project = await createProject('Atomic Focal');
    actor = await createAgent(project.id, 'Atomic Agent', true);
    randomUUIDMock.mockReturnValueOnce('88888888-8888-4888-8888-888888888888');
    target = await storage.createEpicForProject(project.id, { title: 'Target' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    sqlite.close();
  });

  async function createProject(name: string): Promise<Project> {
    return storage.createProject({
      name,
      description: null,
      rootPath: `/tmp/${name.toLowerCase().replaceAll(' ', '-')}`,
      isTemplate: false,
    });
  }

  function resetRandomUUID(): void {
    randomUUIDMock.mockReset();
    randomUUIDMock.mockImplementation(realRandomUUID);
  }

  async function createAgent(
    projectId: string,
    name: string,
    isProjectOwner = false,
  ): Promise<Agent> {
    const key = name.toLowerCase().replaceAll(' ', '-');
    const provider = await storage.createProvider({ name: `provider-${key}` });
    const profile = await storage.createAgentProfile({ projectId, name: `profile-${name}` });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: `config-${name}`,
      options: null,
      env: null,
    });
    return storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name,
      isProjectOwner,
    });
  }

  function persistedCounts() {
    const count = (table: string): number =>
      (sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    return {
      epics: count('epics'),
      relations: count('epic_relations'),
      tags: count('tags'),
      epicTags: count('epic_tags'),
      events: count('events'),
      eventHandlers: count('event_handlers'),
    };
  }

  async function createWithRelation(
    relation: 'related' | 'blocks' | 'blocked_by',
    generatedEpicId: ReturnType<typeof crypto.randomUUID>,
    input: {
      relatedEpicId?: string;
      parentId?: string;
      tags?: string[];
      actor?: { type: 'agent' | 'guest'; id: string };
    } = {},
  ): Promise<Epic> {
    resetRandomUUID();
    randomUUIDMock.mockReturnValueOnce(generatedEpicId).mockReturnValueOnce(RELATION_ID);
    return service.createEpicForProject(
      project.id,
      {
        title: `Created ${relation}`,
        parentId: input.parentId,
        tags: input.tags,
        relation: {
          relatedEpicId: input.relatedEpicId ?? target.id,
          relation,
        },
      },
      {
        actor: input.actor ?? { type: 'agent', id: actor.id },
        creatorAgentName: actor.name,
      },
    );
  }

  async function createWithRelations(
    generatedEpicId: ReturnType<typeof crypto.randomUUID>,
    relations: Array<{ relatedEpicId: string; relation: 'related' | 'blocks' | 'blocked_by' }>,
    input: { parentId?: string; tags?: string[] } = {},
  ): Promise<Epic> {
    resetRandomUUID();
    randomUUIDMock.mockReturnValueOnce(generatedEpicId);
    return service.createEpicForProject(
      project.id,
      {
        title: 'Created multi-relation',
        parentId: input.parentId,
        tags: input.tags,
        relations,
      },
      {
        actor: { type: 'agent', id: actor.id },
        creatorAgentName: actor.name,
      },
    );
  }

  async function captureIndexedRelationError(
    work: Promise<unknown>,
  ): Promise<IndexedRelationError> {
    try {
      await work;
    } catch (error) {
      expect(error).toBeInstanceOf(IndexedRelationError);
      return error as IndexedRelationError;
    }
    throw new Error('Expected the composite create to fail');
  }

  // SQLite exercises the actual route direction, versioned writes and event rollback together.
  describe('epic kinds and remediation sources', () => {
    const related = (relatedEpicId: string) => ({ relatedEpicId, relation: 'related' as const });
    const human = { trustedLocalHuman: true } as const;
    const context = () => ({
      actor: { type: 'agent' as const, id: actor.id },
      sessionId: 'session',
    });

    async function phase() {
      return storage.createEpicForProject(project.id, { title: 'Delivery', kind: 'phase' });
    }

    async function remediate(id: string) {
      return service.createEpicForProject(project.id, {
        title: 'Fix',
        kind: 'remediation',
        relation: related(id),
      });
    }

    it.each([false, true])(
      'routes to the original root when addressing a child is %s',
      async (child) => {
        const root = await phase();
        const source = child
          ? await storage.createEpicForProject(project.id, { title: 'Task', parentId: root.id })
          : root;
        const data = { idempotencyKey: 'synthetic' };
        const created = await service.createEpicForProject(
          project.id,
          {
            title: 'Fix',
            kind: 'remediation',
            relation: related(source.id.slice(0, 12)),
            data,
          },
          context(),
        );
        const fields = {
          kind: 'remediation',
          remediatesEpicId: root.id,
          remediatesTaskId: child ? source.id : null,
        };
        expect(await storage.getEpic(created.id)).toMatchObject({ ...fields, data });
        expect(await storage.listEpicRelations(created.id)).toMatchObject({
          total: 1,
          items: [{ epicId: root.id, type: 'related' }],
        });
        expect(emitted).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'epic.created',
            payload: expect.objectContaining({
              ...fields,
              actor: { ...context().actor, sessionId: 'session' },
            }),
          }),
        );
      },
    );

    it('persists import data on the plain create path', async () => {
      jest.mocked(events.prepareCommitted).mockRestore();
      const data = { idempotencyKey: 'import' };
      const created = await service.createEpicForProject(project.id, { title: 'Import', data });
      expect((await storage.getEpic(created.id)).data).toEqual(data);
    });

    it.each([
      ['missing', ValidationError, null],
      ['two', ValidationError, null],
      ['backlog', ValidationError, 'REMEDIATION_SOURCE_NOT_DELIVERY'],
      ['deleted original', ValidationError, 'REMEDIATION_SOURCE_UNAVAILABLE'],
      ['track', IndexedRelationError, null],
      ['project', IndexedRelationError, null],
      ['duplicate root', IndexedRelationError, null],
      ['child', ValidationError, null],
      ['guest', IndexedRelationError, null],
    ] as const)('leaves no writes for %s', async (reason, errorType, code) => {
      const root = await phase();
      let source = root;
      if (reason === 'backlog')
        source = await storage.createEpicForProject(project.id, {
          title: 'Queue',
          kind: 'backlog',
        });
      if (reason === 'deleted original') {
        source = await remediate(root.id);
        await storage.deleteEpic(root.id);
      }
      if (reason === 'track')
        source = await storage.createEpicForProject(project.id, {
          title: 'Track',
          kind: 'phase',
          trackId: (await storage.createTrack(createTrackInput(project.id))).id,
        });
      if (reason === 'project')
        source = await storage.createEpicForProject((await createProject('Other')).id, {
          title: 'Other',
          kind: 'phase',
        });
      if (reason === 'duplicate root')
        source = await storage.createEpicForProject(project.id, {
          title: 'Child',
          parentId: root.id,
        });
      const relations: EpicRelationInputOperation[] =
        reason === 'missing' ? [] : [related(source.id)];
      if (reason === 'two') relations.push(related(target.id));
      if (reason === 'duplicate root')
        relations.push({ relatedEpicId: root.id, relation: 'blocks' });
      const before = persistedCounts();
      emitted.mockClear();
      const result = service.createEpicForProject(
        project.id,
        {
          title: 'Invalid',
          tags: ['rollback'],
          kind: reason === 'child' ? 'general' : 'remediation',
          parentId: reason === 'child' ? target.id : null,
          relations,
        },
        reason === 'guest' ? { actor: { type: 'guest', id: 'guest' } } : undefined,
      );
      await expect(result).rejects.toBeInstanceOf(errorType);
      if (code) await expect(result).rejects.toMatchObject({ details: { code } });
      if (reason === 'guest')
        await expect(result).rejects.toMatchObject({ cause: expect.any(ForbiddenError) });
      if (reason === 'duplicate root')
        await expect(result).rejects.toMatchObject({ cause: expect.any(ValidationError) });
      if (reason === 'track' || reason === 'project')
        await expect(result).rejects.toMatchObject({
          relationIndex: 0,
          cause: expect.any(NotFoundError),
        });
      expect(persistedCounts()).toEqual(before);
      expect(emitted).not.toHaveBeenCalled();
    });

    it.each([
      ['classify', null, { kind: 'phase' }, 'phase'],
      ['to remediation', null, { kind: 'remediation' }, 'invalid'],
      ['from remediation', 'remediation', { kind: 'general' }, 'invalid'],
      ['both', null, { kind: 'general', parentId: 'parent' }, 'invalid'],
      ['promote', null, { kind: 'backlog', parentId: null }, 'backlog'],
      ['demote', 'general', { parentId: 'parent' }, null],
      ['demote remediation', 'remediation', { parentId: 'parent' }, 'invalid'],
    ] as const)('%s in a single versioned edit', async (name, kind, patch, expected) => {
      const current =
        kind === 'remediation'
          ? await remediate((await phase()).id)
          : await storage.createEpicForProject(project.id, {
              title: 'Editable',
              kind: kind ?? undefined,
              parentId: name === 'promote' ? target.id : null,
            });
      const update = service.updateEpic(
        current.id,
        { ...patch, ...('parentId' in patch && patch.parentId && { parentId: target.id }) },
        current.version,
        context(),
      );
      if (expected === 'invalid') {
        await expect(update).rejects.toBeInstanceOf(ValidationError);
        expect(await storage.getEpic(current.id)).toEqual(current);
        return;
      }
      expect(await update).toMatchObject({
        kind: expected,
        version: current.version + 1,
        parentId: name === 'demote' ? target.id : null,
      });
      expect(emitted.mock.calls.at(-1)?.[0]).toMatchObject({
        name: 'epic.updated',
        payload: {
          actor: { sessionId: 'session' },
          changes: { kind: { previous: kind, current: expected } },
        },
      });
    });

    it('keeps the original source through route changes and deletion', async () => {
      const root = await phase();
      const fix = await remediate(root.id);
      const states = () => storage.getRemediationStates([fix.id, target.id]);
      expect(await states()).toEqual(new Map([[fix.id, 'linked']]));
      await storage.deleteEpicRelation(fix.id, root.id, human);
      expect((await states()).get(fix.id)).toBe('detached');
      await storage.setEpicRelation(
        { epicId: fix.id, relatedEpicId: target.id, type: 'related' },
        human,
      );
      expect((await states()).get(fix.id)).toBe('retargeted');
      await service.deleteEpic(root.id, context());
      expect(emitted.mock.calls.at(-1)?.[0]).toMatchObject({
        name: 'epic.deleted',
        payload: { actor: { sessionId: 'session' } },
      });
      expect((await states()).get(fix.id)).toBe('source_deleted');
      expect((await storage.getEpic(fix.id)).remediatesEpicId).toBe(root.id);
    });
  });

  it('requires a synchronous before-event hook', () => {
    type Hook = NonNullable<Parameters<TransactionalStorage['createEpicInTransaction']>[2]>;
    type AcceptsAsyncHook = (() => Promise<void>) extends Hook ? true : false;
    expect<AcceptsAsyncHook>(false).toBe(false);
  });

  it.each([
    ['related', LOWER_EPIC_ID],
    ['related', HIGHER_EPIC_ID],
    ['blocks', LOWER_EPIC_ID],
    ['blocks', HIGHER_EPIC_ID],
    ['blocked_by', LOWER_EPIC_ID],
    ['blocked_by', HIGHER_EPIC_ID],
  ] as const)(
    'commits %s relative to the generated Epic in UUID order %s',
    async (relation, id) => {
      const created = await createWithRelation(relation, id);

      expect(created.id).toBe(id);
      expect(await storage.listEpicRelations(id)).toMatchObject({
        items: [expect.objectContaining({ epicId: target.id, type: relation })],
        total: 1,
      });
      expect(persistedCounts()).toEqual({
        epics: 2,
        relations: 1,
        tags: 0,
        epicTags: 0,
        events: 1,
        eventHandlers: 0,
      });
      expect(emitted).toHaveBeenCalledTimes(1);
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(relationHintListener).toHaveBeenCalledWith({
        workspaceId: project.workspaceId,
      });
    },
  );

  describe('committed relation and hierarchy writes with failing hint listeners', () => {
    // The real SQLite writes establish that each hint runs after the state is committed.
    let inTransactionAtHint: boolean | undefined;

    beforeEach(() => {
      inTransactionAtHint = undefined;
    });

    function throwAfterCommit(): never {
      inTransactionAtHint = sqlite.inTransaction;
      throw new Error('refresh failed');
    }

    it('returns the epic when its create-with-relations hint fails', async () => {
      relationHintListener.mockImplementation(throwAfterCommit);

      const created = await createWithRelation('blocks', LOWER_EPIC_ID);

      await expect(storage.getEpic(created.id)).resolves.toEqual(created);
      await expect(storage.listEpicRelations(created.id)).resolves.toMatchObject({ total: 1 });
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(inTransactionAtHint).toBe(false);
    });

    it('returns the updated epic when its parent-change hint fails', async () => {
      const child = await storage.createEpicForProject(project.id, { title: 'New child' });
      timeHintListener.mockImplementation(throwAfterCommit);

      const updated = await service.updateEpic(child.id, { parentId: target.id }, child.version);

      expect(updated.parentId).toBe(target.id);
      await expect(storage.getEpic(child.id)).resolves.toEqual(updated);
      expect(timeHintListener).toHaveBeenCalledTimes(1);
      expect(inTransactionAtHint).toBe(false);
    });

    it('completes the epic deletion when its relation hint fails', async () => {
      relationHintListener.mockImplementation(throwAfterCommit);

      await expect(service.deleteEpic(target.id)).resolves.toBeUndefined();

      await expect(storage.getEpic(target.id)).rejects.toBeInstanceOf(NotFoundError);
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(inTransactionAtHint).toBe(false);
    });

    it('returns the set relation when its hint fails', async () => {
      const other = await storage.createEpicForProject(project.id, { title: 'Other epic' });
      const relations = new EpicRelationsService(storage, events);
      relationHintListener.mockImplementation(throwAfterCommit);

      await expect(relations.setRelation(target.id, other.id, 'blocks')).resolves.toMatchObject({
        type: 'blocks',
        relatedEpic: { id: other.id },
      });

      await expect(storage.listEpicRelations(target.id)).resolves.toMatchObject({ total: 1 });
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(inTransactionAtHint).toBe(false);
    });

    it('returns a successful relation deletion when its hint fails', async () => {
      const other = await storage.createEpicForProject(project.id, { title: 'Other epic' });
      const relations = new EpicRelationsService(storage, events);
      await relations.setRelation(target.id, other.id, 'blocks');
      relationHintListener.mockClear().mockImplementation(throwAfterCommit);

      await expect(relations.deleteRelation(target.id, other.id)).resolves.toBe(true);

      await expect(storage.listEpicRelations(target.id)).resolves.toMatchObject({ total: 0 });
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(inTransactionAtHint).toBe(false);
    });
  });

  it('allows the focal project current Project Owner to create a cross-project relation', async () => {
    resetRandomUUID();
    const peerProject = await createProject('Atomic Owner Peer');
    const peerTarget = await storage.createEpicForProject(peerProject.id, { title: 'Peer Target' });

    const created = await createWithRelation('blocks', LOWER_EPIC_ID, {
      relatedEpicId: peerTarget.id,
    });

    expect(await storage.listEpicRelations(created.id)).toMatchObject({
      items: [expect.objectContaining({ epicId: peerTarget.id, type: 'blocks' })],
      total: 1,
    });
  });

  it.each([
    ['missing', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', NotFoundError],
    ['cross-workspace', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', NotFoundError],
  ] as const)('rolls back a %s relation target', async (scenario, generatedId, ErrorType) => {
    let relatedEpicId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    if (scenario === 'cross-workspace') {
      const foreignWorkspace = await storage.createProjectWorkspace('Foreign');
      const foreignProject = await storage.createProject({
        name: 'Foreign',
        description: null,
        rootPath: '/tmp/foreign-atomic',
        workspaceId: foreignWorkspace.id,
        isTemplate: false,
      });
      relatedEpicId = (await storage.createEpicForProject(foreignProject.id, { title: 'Foreign' }))
        .id;
    }
    const before = persistedCounts();

    const indexed = await captureIndexedRelationError(
      createWithRelation('related', generatedId, { relatedEpicId }),
    );

    expect(indexed.cause).toBeInstanceOf(ErrorType);
    expect(indexed.relationIndex).toBe(0);
    expect(persistedCounts()).toEqual(before);
    expect(emitted).not.toHaveBeenCalled();
    expect(relationHintListener).not.toHaveBeenCalled();
  });

  it('rolls back ambiguous and direct-parent targets', async () => {
    randomUUIDMock.mockReturnValueOnce('dddddddd-dddd-4ddd-8ddd-dddddddd0001');
    await storage.createEpicForProject(project.id, { title: 'First prefix match' });
    randomUUIDMock.mockReturnValueOnce('dddddddd-dddd-4ddd-8ddd-dddddddd0002');
    await storage.createEpicForProject(project.id, { title: 'Second prefix match' });
    const before = persistedCounts();

    const ambiguous = await captureIndexedRelationError(
      createWithRelation('related', LOWER_EPIC_ID, { relatedEpicId: 'dddddddd' }),
    );
    expect(ambiguous.cause).toBeInstanceOf(ValidationError);
    expect(ambiguous.relationIndex).toBe(0);
    expect(persistedCounts()).toEqual(before);

    const parentLinked = await captureIndexedRelationError(
      createWithRelation('blocks', HIGHER_EPIC_ID, {
        relatedEpicId: target.id,
        parentId: target.id,
      }),
    );
    expect(parentLinked.cause).toBeInstanceOf(ValidationError);
    expect(parentLinked.relationIndex).toBe(0);
    expect(persistedCounts()).toEqual(before);
    expect(emitted).not.toHaveBeenCalled();
    expect(relationHintListener).not.toHaveBeenCalled();
  });

  it('links a target hidden from MCP reads by its exact ID but never by prefix', async () => {
    const hidden = await storage.createStatus({
      projectId: project.id,
      label: 'Draft',
      color: '#999',
      position: 99,
      mcpHidden: true,
    });
    const hiddenTarget = await storage.createEpicForProject(project.id, { title: 'Hidden Target' });
    await storage.updateEpic(hiddenTarget.id, { statusId: hidden.id }, hiddenTarget.version);
    const before = persistedCounts();

    // A prefix keeps the visible-only resolution: the hidden epic is not disclosed.
    const byPrefix = await captureIndexedRelationError(
      createWithRelation('related', LOWER_EPIC_ID, {
        relatedEpicId: hiddenTarget.id.slice(0, 8),
      }),
    );
    expect(byPrefix.cause).toBeInstanceOf(NotFoundError);
    expect(byPrefix.relationIndex).toBe(0);
    expect(persistedCounts()).toEqual(before);

    // The full ID is one the caller already holds, so the relation is written.
    const created = await createWithRelation('related', HIGHER_EPIC_ID, {
      relatedEpicId: hiddenTarget.id,
    });
    expect(created.id).toBe(HIGHER_EPIC_ID);
    expect(await storage.listEpicRelations(HIGHER_EPIC_ID)).toMatchObject({
      items: [expect.objectContaining({ epicId: hiddenTarget.id, type: 'related' })],
      total: 1,
    });
    expect(persistedCounts()).toEqual({
      ...before,
      epics: before.epics + 1,
      relations: before.relations + 1,
      events: before.events + 1,
    });
  });

  it('rolls back guest, unauthorized cross-project, and injected insert failures', async () => {
    const before = persistedCounts();
    const guest = await captureIndexedRelationError(
      createWithRelation('related', LOWER_EPIC_ID, {
        actor: { type: 'guest', id: 'guest-1' },
      }),
    );
    expect(guest.cause).toBeInstanceOf(ForbiddenError);
    expect(persistedCounts()).toEqual(before);

    resetRandomUUID();
    const peerProject = await createProject('Atomic Peer');
    const peerTarget = await storage.createEpicForProject(peerProject.id, { title: 'Peer Target' });
    const member = await createAgent(project.id, 'Atomic Member');
    const beforeUnauthorized = persistedCounts();
    const unauthorized = await captureIndexedRelationError(
      createWithRelation('blocks', HIGHER_EPIC_ID, {
        relatedEpicId: peerTarget.id,
        actor: { type: 'agent', id: member.id },
      }),
    );
    expect(unauthorized.cause).toBeInstanceOf(ForbiddenError);
    expect(unauthorized.relationIndex).toBe(0);
    expect(persistedCounts()).toEqual(beforeUnauthorized);

    resetRandomUUID();
    const beforeInjected = persistedCounts();
    sqlite.exec(`
      CREATE TEMP TRIGGER fail_relation_insert BEFORE INSERT ON epic_relations
      BEGIN
        SELECT RAISE(ABORT, 'injected relation insert');
      END;
    `);
    await expect(
      createWithRelation('related', LOWER_EPIC_ID, { tags: ['Atomic Rollback Tag'] }),
    ).rejects.toThrow('injected relation insert');
    expect(persistedCounts()).toEqual(beforeInjected);
    expect(emitted).not.toHaveBeenCalled();
    expect(relationHintListener).not.toHaveBeenCalled();
  });

  describe('multi-relation creation', () => {
    it('rolls back earlier relations when the next target project is frozen', async () => {
      const peer = await createProject('Frozen Peer');
      const peerTarget = await storage.createEpicForProject(peer.id, { title: 'Frozen target' });
      gate.markFrozen(peer.id, new Date().toISOString());
      const before = persistedCounts();
      const independent = observeIndependentWriteOnEpicInsert(sqlite);

      const indexed = await captureIndexedRelationError(
        createWithRelations(LOWER_EPIC_ID, [
          { relatedEpicId: target.id, relation: 'blocks' },
          { relatedEpicId: peerTarget.id, relation: 'blocks' },
        ]),
      );

      expect(indexed).toMatchObject({
        code: 'PROJECT_FROZEN',
        statusCode: 423,
        relationIndex: 1,
        details: { projectId: peer.id },
      });
      expect(persistedCounts()).toEqual(before);
      expect(independent.count()).toBe(1);
      expect(emitted).not.toHaveBeenCalled();
      expect(relationHintListener).not.toHaveBeenCalled();
    });

    it('creates the epic and every relation in one call and publishes one invalidation', async () => {
      const secondTarget = await storage.createEpicForProject(project.id, { title: 'Target 2' });
      const thirdTarget = await storage.createEpicForProject(project.id, { title: 'Target 3' });
      const before = persistedCounts();

      const created = await createWithRelations(LOWER_EPIC_ID, [
        { relatedEpicId: target.id, relation: 'related' },
        { relatedEpicId: secondTarget.id, relation: 'blocks' },
        { relatedEpicId: thirdTarget.id, relation: 'blocked_by' },
      ]);

      expect(created.id).toBe(LOWER_EPIC_ID);
      expect(persistedCounts()).toEqual({
        ...before,
        epics: before.epics + 1,
        relations: before.relations + 3,
        events: before.events + 1,
      });
      const relations = await storage.listEpicRelations(LOWER_EPIC_ID);
      expect(relations.total).toBe(3);
      expect(relations.items.map((item) => `${item.type}:${item.epicId}`).sort()).toEqual(
        [
          `related:${target.id}`,
          `blocks:${secondTarget.id}`,
          `blocked_by:${thirdTarget.id}`,
        ].sort(),
      );
      expect(emitted).toHaveBeenCalledTimes(1);
      expect(relationHintListener).toHaveBeenCalledTimes(1);
      expect(relationHintListener).toHaveBeenCalledWith({
        workspaceId: project.workspaceId,
      });
    });

    it('rejects two eligible Related routes from one new root with both indexes and no deletion hint', async () => {
      const secondTarget = await storage.createEpicForProject(project.id, { title: 'Route 2' });
      const before = persistedCounts();
      const independent = observeIndependentWriteOnEpicInsert(sqlite);

      let conflict: RelationRouteConflictError | null = null;
      try {
        await createWithRelations(HIGHER_EPIC_ID, [
          { relatedEpicId: target.id, relation: 'related' },
          { relatedEpicId: secondTarget.id, relation: 'related' },
        ]);
      } catch (error) {
        expect(error).toBeInstanceOf(RelationRouteConflictError);
        conflict = error as RelationRouteConflictError;
      }

      expect(conflict).not.toBeNull();
      expect(conflict!.message).toContain('Relations 0 and 1');
      expect(conflict!.message).not.toContain('Delete');
      expect(conflict!.details).toEqual({
        relationIndex: 1,
        conflictingRelationIndex: 0,
        currentEffect: { sourceEpicId: HIGHER_EPIC_ID, targetEpicId: target.id },
      });
      expect(persistedCounts()).toEqual(before);
      expect(independent.count()).toBe(1);
      expect(emitted).not.toHaveBeenCalled();
      expect(relationHintListener).not.toHaveBeenCalled();
    });

    it('allows several related entries when the new epic is a child', async () => {
      const secondTarget = await storage.createEpicForProject(project.id, { title: 'Child 2' });
      const parent = await storage.createEpicForProject(project.id, { title: 'Parent' });
      const before = persistedCounts();

      const created = await createWithRelations(
        LOWER_EPIC_ID,
        [
          { relatedEpicId: target.id, relation: 'related' },
          { relatedEpicId: secondTarget.id, relation: 'related' },
        ],
        { parentId: parent.id },
      );

      expect(created.parentId).toBe(parent.id);
      expect((await storage.listEpicRelations(LOWER_EPIC_ID)).total).toBe(2);
      expect(persistedCounts()).toEqual({
        ...before,
        epics: before.epics + 1,
        relations: before.relations + 2,
        events: before.events + 1,
      });
      expect(relationHintListener).toHaveBeenCalledTimes(1);
    });

    it('rejects a duplicate resolved target before any relation write', async () => {
      const before = persistedCounts();
      const independent = observeIndependentWriteOnEpicInsert(sqlite);

      const duplicate = await captureIndexedRelationError(
        createWithRelations(LOWER_EPIC_ID, [
          { relatedEpicId: target.id, relation: 'related' },
          { relatedEpicId: target.id.slice(0, 8), relation: 'blocks' },
        ]),
      );

      expect(duplicate.cause).toBeInstanceOf(ValidationError);
      expect(duplicate.relationIndex).toBe(1);
      expect((duplicate.cause as AppError).details).toMatchObject({
        duplicateRelatedEpicId: target.id,
      });
      expect(persistedCounts()).toEqual(before);
      expect(independent.count()).toBe(1);
      expect(emitted).not.toHaveBeenCalled();
      expect(relationHintListener).not.toHaveBeenCalled();
    });

    it('leaves no epic, relation, tags, durable event, or broadcast when the second relation fails', async () => {
      const before = persistedCounts();
      const independent = observeIndependentWriteOnEpicInsert(sqlite);

      const missing = await captureIndexedRelationError(
        createWithRelations(
          LOWER_EPIC_ID,
          [
            { relatedEpicId: target.id, relation: 'related' },
            { relatedEpicId: 'eeeeeeee', relation: 'related' },
          ],
          { tags: ['Multi Rollback Tag'] },
        ),
      );

      expect(missing.cause).toBeInstanceOf(NotFoundError);
      expect(missing.relationIndex).toBe(1);
      expect(persistedCounts()).toEqual(before);
      expect(independent.count()).toBe(1);
      expect(emitted).not.toHaveBeenCalled();
      expect(relationHintListener).not.toHaveBeenCalled();
    });
  });
});
