import { eq } from 'drizzle-orm';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import {
  epics,
  externalEstimateLogStates,
  externalManagedSubtaskLinks,
  externalTaskLinks,
  integrationConnections,
  projects,
  statuses,
} from '../../db/schema';
import { TransactionRunner } from '../../db/transaction-runner';
import { externalImportIdempotencyKey } from './external-import-key';
import { ProjectLinkSet, ProjectLinkSetRefusal } from './project-link-set';

// Real SQLite exercises the selection predicates and rolls back refused compound writes.
describe('ProjectLinkSet', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let links: ProjectLinkSet;
  let tx: TransactionRunner;
  const stamp = { createdAt: '2026-11-23T10:00:00.000Z', updatedAt: '2026-11-23T10:00:00.000Z' };
  const identity = { provider: 'clickup' as const, remoteScopeKey: 'workspace' };
  const parent = { projectId: 'local', epicId: 'parent', id: 'parent-link' };
  const child = { projectId: parent.projectId, epicId: 'child' };
  const connectionId = 'local-clickup';
  const taskKey = (remoteTaskId: string) =>
    externalImportIdempotencyKey(identity.provider, identity.remoteScopeKey, remoteTaskId);

  function seedEpic(id: string, projectId = parent.projectId) {
    database.db
      .insert(epics)
      .values({ id, projectId, title: id, statusId: `status-${projectId}`, ...stamp })
      .run();
  }

  function seedLink(overrides: Partial<typeof externalTaskLinks.$inferInsert> = {}) {
    const row = {
      ...parent,
      ...identity,
      connectionId,
      remoteTaskId: 'parent-task',
      sourceSnapshot: {},
      ...stamp,
      ...overrides,
    };
    database.db.insert(externalTaskLinks).values(row).run();
    return row;
  }

  function seedProjection(
    id: string,
    overrides: Partial<typeof externalManagedSubtaskLinks.$inferInsert> = {},
  ) {
    const row = {
      id,
      epicIdSnapshot: child.epicId,
      parentEpicIdSnapshot: parent.epicId,
      parentSourceLinkIdSnapshot: parent.id,
      connectionIdSnapshot: connectionId,
      ...identity,
      workAreaRemoteId: 'list',
      parentRemoteTaskId: 'parent-task',
      connectionGeneration: 1,
      syncSettingRevision: 1,
      ownershipToken: id,
      remoteTaskId: id,
      desiredVersion: 1,
      desiredFingerprint: id,
      ...stamp,
      ...overrides,
    };
    database.db.insert(externalManagedSubtaskLinks).values(row).run();
    return row;
  }

  function recognize(projection: ReturnType<typeof seedProjection>, projectId = parent.projectId) {
    return seedLink({
      id: `link-${projection.id}`,
      epicId: projection.epicIdSnapshot,
      projectId,
      remoteTaskId: projection.remoteTaskId!,
      sourceSnapshot: { managedProjectionId: projection.id, remoteKey: `key-${projection.id}` },
    });
  }

  function seedEstimate(remoteTaskId: string, pending: boolean) {
    database.db
      .insert(externalEstimateLogStates)
      .values({
        ...identity,
        projectId: parent.projectId,
        remoteTaskId,
        loggedMinutes: 15,
        ...(pending
          ? {
              pendingOperationId: `operation-${remoteTaskId}`,
              pendingDeltaMinutes: 30,
              pendingEstimateTotalMinutes: 45,
              pendingStartedAt: stamp.createdAt,
              pendingConnectionId: connectionId,
              pendingConnectionGeneration: 1,
              pendingPhase: 'prepared' as const,
            }
          : {}),
        ...stamp,
      })
      .run();
  }

  const projectionIds = () =>
    database.db
      .select({ id: externalManagedSubtaskLinks.id })
      .from(externalManagedSubtaskLinks)
      .orderBy(externalManagedSubtaskLinks.id)
      .all()
      .map(({ id }) => id);
  const linkIds = () =>
    database.db
      .select({ id: externalTaskLinks.id })
      .from(externalTaskLinks)
      .orderBy(externalTaskLinks.id)
      .all()
      .map(({ id }) => id);
  const epicData = () =>
    database.db.select({ data: epics.data }).from(epics).where(eq(epics.id, parent.epicId)).get()
      ?.data;
  const persistedLinks = () => database.db.select().from(externalTaskLinks).all();

  beforeEach(() => {
    database = createTestDatabase();
    links = new ProjectLinkSet(database.sqlite);
    tx = new TransactionRunner(database.sqlite);
    const { db } = database;
    for (const projectId of ['local', 'foreign']) {
      db.insert(projects)
        .values({ id: projectId, name: projectId, rootPath: `/tmp/${projectId}`, ...stamp })
        .run();
      db.insert(statuses)
        .values({
          id: `status-${projectId}`,
          projectId,
          label: 'New',
          color: '#fff',
          position: 0,
          ...stamp,
        })
        .run();
      db.insert(integrationConnections)
        .values({
          id: `${projectId}-clickup`,
          projectId,
          provider: 'clickup',
          credentialCiphertext: '',
          ...stamp,
        })
        .run();
    }
    db.insert(integrationConnections)
      .values({
        id: 'local-jira',
        projectId: parent.projectId,
        provider: 'jira',
        credentialCiphertext: '',
        ...stamp,
      })
      .run();
    seedEpic(parent.epicId);
    seedEpic(child.epicId);
    seedEpic('other');
    seedEpic('foreign-epic', 'foreign');
  });

  afterEach(() => database.sqlite.close());

  it.each([
    { action: 'releaseByParentLink', removesParent: false, releasesChild: true },
    { action: 'releaseLink', removesParent: true, releasesChild: true },
    { action: 'deleteLink', removesParent: true, releasesChild: false },
  ] as const)(
    '$action uses the selected parent link scope',
    ({ action, removesParent, releasesChild }) => {
      const ordinary = seedLink();
      const recognized = recognize(seedProjection('match'));
      seedProjection('wrong-epic', { epicIdSnapshot: 'other', parentEpicIdSnapshot: 'other' });
      seedProjection('wrong-source', { parentSourceLinkIdSnapshot: 'other-link' });
      const data = { idempotencyKey: taskKey(ordinary.remoteTaskId) };
      database.db.update(epics).set({ data }).where(eq(epics.id, parent.epicId)).run();

      const result = tx.runImmediate(() => links[action](parent));

      expect(result).toEqual({
        releasedManagedLinkIds: releasesChild ? ['match'] : [],
        removedLinks: [
          ...(removesParent ? [ordinary] : []),
          ...(releasesChild ? [recognized] : []),
        ],
        changedEpicIds: [
          ...(removesParent ? [parent.epicId] : []),
          ...(releasesChild ? [child.epicId] : []),
        ],
      });
      expect(projectionIds()).toEqual([
        ...(releasesChild ? [] : ['match']),
        'wrong-epic',
        'wrong-source',
      ]);
      expect(linkIds()).toEqual([
        ...(releasesChild ? [] : [recognized.id]),
        ...(removesParent ? [] : [ordinary.id]),
      ]);
      expect(epicData()).toEqual(data);
    },
  );

  it('releases projections by child epic across parent snapshots', () => {
    seedProjection('first', { parentEpicIdSnapshot: 'other' });
    const recognized = recognize(
      seedProjection('second', { parentSourceLinkIdSnapshot: 'other-link' }),
    );
    seedProjection('sibling', { epicIdSnapshot: 'other' });

    expect(tx.runImmediate(() => links.releaseByChildEpic(child))).toEqual({
      releasedManagedLinkIds: ['first', 'second'],
      removedLinks: [recognized],
      changedEpicIds: [child.epicId],
    });
    expect(projectionIds()).toEqual(['sibling']);
    expect(linkIds()).toEqual([]);
  });

  it('releases one projection by id with its recognition link', () => {
    const recognized = recognize(seedProjection('selected', { parentEpicIdSnapshot: 'other' }));
    const sibling = recognize(
      seedProjection('sibling', { parentSourceLinkIdSnapshot: 'alternate' }),
    );

    expect(tx.runImmediate(() => links.releaseProjection(parent.projectId, 'selected'))).toEqual({
      releasedManagedLinkIds: ['selected'],
      removedLinks: [recognized],
      changedEpicIds: [child.epicId],
    });
    expect(projectionIds()).toEqual(['sibling']);
    expect(linkIds()).toEqual([sibling.id]);
  });

  it.each([
    { owner: 'child epic', overrides: { epicIdSnapshot: 'foreign-epic' } },
    { owner: 'parent epic', overrides: { parentEpicIdSnapshot: 'foreign-epic' } },
    { owner: 'connection', overrides: { connectionIdSnapshot: 'foreign-clickup' } },
    { owner: 'recognition link', overrides: {} },
    {
      owner: 'missing ownership evidence',
      overrides: {
        epicIdSnapshot: 'gone-child',
        parentEpicIdSnapshot: 'gone-parent',
        connectionIdSnapshot: 'gone-connection',
      },
    },
  ])('skips a projection with unverified ownership from $owner', ({ owner, overrides }) => {
    const projection = seedProjection('protected', overrides);
    const recognition = owner === 'recognition link' ? [recognize(projection, 'foreign').id] : [];

    expect(tx.runImmediate(() => links.releaseProjection(parent.projectId, projection.id))).toEqual(
      {
        releasedManagedLinkIds: [],
        removedLinks: [],
        changedEpicIds: [],
      },
    );
    expect(projectionIds()).toEqual(['protected']);
    expect(linkIds()).toEqual(recognition);
  });

  it.each([
    {
      name: 'detached link and matching connection',
      current: null,
      incoming: connectionId,
      accepted: true,
    },
    { name: 'attached link', current: connectionId, incoming: connectionId, accepted: false },
    { name: 'other provider connection', current: null, incoming: 'local-jira', accepted: false },
    {
      name: 'foreign project connection',
      current: null,
      incoming: 'foreign-clickup',
      accepted: false,
    },
  ])('rebind eligibility for $name', ({ current, incoming, accepted }) => {
    const original = seedLink({ connectionId: current });
    const result = tx.runImmediate(() => links.rebindDetachedLink(original, incoming));

    expect(result).toMatchObject({
      link: accepted ? { ...original, connectionId: incoming } : null,
      changedEpicIds: accepted ? [original.epicId] : [],
    });
    expect(persistedLinks()).toMatchObject([
      { ...original, connectionId: accepted ? incoming : current },
    ]);
    expect(links.resolveIncomingConnection(parent.projectId, identity.provider, incoming)).toBe(
      incoming === connectionId ? connectionId : null,
    );
  });

  it.each([true, false])('retires an import key on unlink when it matches (%s)', (matching) => {
    const data = { idempotencyKey: taskKey(matching ? 'parent-task' : 'other-task'), retained: 1 };
    database.db.update(epics).set({ data }).where(eq(epics.id, parent.epicId)).run();
    seedEstimate('parent-task', false);

    const { link } = tx.runImmediate(() =>
      links.set(parent, {
        ...identity,
        connectionId,
        remoteTaskId: 'parent-task',
        sourceSnapshot: {},
      }),
    );
    expect(epicData()).toEqual(data);
    tx.runImmediate(() => links.unlink(parent.epicId, link.id));

    expect(epicData()).toEqual(matching ? { retained: 1 } : data);
    expect(linkIds()).toEqual([]);
    expect(database.db.select().from(externalEstimateLogStates).all()).toMatchObject([
      { loggedMinutes: 15, pendingOperationId: null },
    ]);
  });

  it.each(['managed-task', 'different-task'])(
    'guards the release after setting %s',
    (remoteTaskId) => {
      const original = recognize(seedProjection('managed-task'));
      seedEstimate('managed-task', true);
      const write = () =>
        tx.runImmediate(() =>
          links.set(child, { ...identity, connectionId, remoteTaskId, sourceSnapshot: {} }),
        );

      if (remoteTaskId === original.remoteTaskId) {
        const result = write();
        expect(result).toMatchObject({
          link: { id: expect.any(String), epicId: child.epicId, remoteTaskId, sourceSnapshot: {} },
          releasedManagedLinkIds: ['managed-task'],
          removedLinks: [original],
        });
        expect(result.link.id).not.toBe(original.id);
        expect(linkIds()).toEqual([result.link.id]);
        expect(projectionIds()).toEqual([]);
      } else {
        expect(write).toThrow(ProjectLinkSetRefusal);
        expect(linkIds()).toEqual([original.id]);
        expect(projectionIds()).toEqual(['managed-task']);
      }
      expect(database.db.select().from(externalEstimateLogStates).all()).toMatchObject([
        { pendingOperationId: 'operation-managed-task' },
      ]);
    },
  );

  it('previews exactly what unlink would remove without writing rows', () => {
    const ordinary = seedLink();
    const recognition = recognize(seedProjection('child-task'));
    seedProjection('wrong-parent', { epicIdSnapshot: 'other', parentEpicIdSnapshot: 'other' });

    const preview = links.previewRelease(parent.epicId, parent.id);
    expect(preview).toEqual({
      releasedManagedLinkIds: ['child-task'],
      removedLinks: [ordinary, recognition],
      changedEpicIds: [parent.epicId, child.epicId],
    });
    expect(projectionIds()).toEqual(['child-task', 'wrong-parent']);
    expect(linkIds()).toEqual([recognition.id, ordinary.id]);
    expect(tx.runImmediate(() => links.unlink(parent.epicId, parent.id))).toEqual({
      ...preview,
      link: ordinary,
    });
  });

  it.each([
    ['previewRelease', 'parent-task'],
    ['previewRelease', 'child-task'],
    ['unlink', 'parent-task'],
    ['unlink', 'child-task'],
  ] as const)(
    '%s checks the pending estimate of %s among the links it would remove',
    (action, taskId) => {
      const ordinary = seedLink();
      const recognition = recognize(seedProjection('child-task'));
      seedEstimate(taskId, true);
      const data = { idempotencyKey: taskKey(ordinary.remoteTaskId) };
      database.db.update(epics).set({ data }).where(eq(epics.id, parent.epicId)).run();
      const before = persistedLinks();

      let error: unknown;
      try {
        tx.runImmediate(() => links[action](parent.epicId, parent.id));
      } catch (refusal) {
        error = refusal;
      }

      expect(error).toBeInstanceOf(ProjectLinkSetRefusal);
      expect(error).toMatchObject({
        code: 'EXTERNAL_TASK_ESTIMATE_PENDING',
        details: {
          epicId: taskId === ordinary.remoteTaskId ? ordinary.epicId : recognition.epicId,
          remoteKey: taskId === ordinary.remoteTaskId ? taskId : `key-${taskId}`,
          operationId: `operation-${taskId}`,
        },
      });
      expect(persistedLinks()).toEqual(before);
      expect(projectionIds()).toEqual(['child-task']);
      expect(epicData()).toEqual(data);
    },
  );
});
