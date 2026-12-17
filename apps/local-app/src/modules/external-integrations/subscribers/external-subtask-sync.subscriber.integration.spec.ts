import { VaultUnavailableError } from '../../../common/errors/error-types';
import { IntegrationAdmissionGuard } from '../../../common/guards/integration-admission.guard';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { remoteProjectSyncedEvent } from '../../events/catalog/remote.project.synced';
import type { CommittedEvent } from '../../events/services/durable-event-registry.service';
import { EventsService } from '../../events/services/events.service';
import { EventLogService } from '../../events/services/event-log.service';
import { EventsStreamService } from '../../events/services/events-stream.service';
import { ProjectReplicaApplier } from '../../remotes/replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../../remotes/replica/project-replica.builder';
import type {
  ExternalManagedSubtaskLink,
  IntegrationConnection,
  IntegrationCredentials,
  IntegrationProvider,
} from '../../storage/models/domain.models';
import { REMOTE_SCOPE_MISMATCH } from '../../storage/models/managed-subtask-state';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { ExternalProviderError } from '../errors/external-provider.errors';
import { ManagedSubtaskSyncController } from '../connections/managed-subtask-sync.controller';
import { ExternalTaskProviderRegistry } from '../external-task-provider.registry';
import type { ExternalSubtaskSnapshot } from '../models/external-provider.models';
import { ProviderOperationGate } from '../sessions/provider-operation-gate';
import {
  ExternalSubtaskSyncSubscriber,
  MANAGED_SUBTASK_DELIVERY_KEY,
} from './external-subtask-sync.subscriber';
import {
  fakeSubtaskSyncProvider as fakeProvider,
  type FakeSubtaskSyncProvider as FakeProvider,
} from '../testing/fake-subtask-sync-provider.fixture';
import { ManagedProjectionLock } from './managed-projection-lock';
import { ManagedSubtaskSyncHealthService } from './managed-subtask-sync-health.service';
import { CommittedEventStore } from '../../events/services/committed-event.store';
import { DurableEventDispatcherService } from '../../events/services/durable-event-dispatcher.service';
import {
  DurableEventRegistryService,
  type DurableEventSubscriber,
} from '../../events/services/durable-event-registry.service';

jest.mock('node:os', () => {
  const actual = jest.requireActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: jest.fn(actual.homedir) };
});

// Layer: backend integration. Reconciliation correctness depends on real
// transaction hooks, cascade behavior, recognition joins, and persisted phases.
describe('ExternalSubtaskSyncSubscriber', () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof createTestDatabase>['db'];
  let storage: LocalStorageService;
  let secretDirectory: string;
  let cipher: IntegrationCredentialCipher;
  let clickup: FakeProvider;
  let jira: FakeProvider;
  let subscriber: ExternalSubtaskSyncSubscriber;
  let events: { registerDurableSubscriber: jest.Mock; publish: jest.Mock };
  let providerGate: ProviderOperationGate;
  let projectionLock: ManagedProjectionLock;
  let dispatcher: DurableEventDispatcherService;
  let projectId: string;
  let statusId: string;
  let parentId: string;
  let childId: string;

  beforeAll(() => {
    secretDirectory = mkdtempSync(join(os.tmpdir(), 'devchain-sync-subscriber-'));
    cipher = new IntegrationCredentialCipher({
      secretDirectory,
      machineIdentity: 'sync-subscriber-test:test-user',
    });
  });

  afterAll(() => {
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  function startInstance() {
    const registry = new DurableEventRegistryService();
    const store = new CommittedEventStore(db, registry);
    storage = new LocalStorageService(db, cipher, store);
    const eventsService = new EventsService(
      new EventEmitter2(),
      new EventLogService(db, new EventsStreamService({ broadcastEvent: jest.fn() }), store),
      registry,
    );
    events = {
      registerDurableSubscriber: jest.fn(
        eventsService.registerDurableSubscriber.bind(eventsService),
      ),
      publish: jest.fn().mockResolvedValue(null),
    };
    providerGate = new ProviderOperationGate();
    projectionLock = new ManagedProjectionLock();
    subscriber = new ExternalSubtaskSyncSubscriber(
      storage,
      Object.assign(eventsService, events),
      new ExternalTaskProviderRegistry([clickup.adapter, jira.adapter]),
      providerGate,
      projectionLock,
      { isClaimedHost: () => false },
    );
    dispatcher = new DurableEventDispatcherService(store, registry);
  }

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    db = database.db;
    sqlite.pragma('foreign_keys = ON');
    clickup = fakeProvider('clickup');
    jira = fakeProvider('jira');
    startInstance();

    const project = await storage.createProject({
      name: 'Subscriber project',
      rootPath: '/home/project-owner/subscriber-project',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
    statusId = (await storage.listStatuses(project.id)).items[0]!.id;
    const parent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Parent',
      description: null,
      data: null,
      tags: [],
    });
    parentId = parent.id;
    const child = await storage.createEpic({
      projectId,
      statusId,
      title: 'Child',
      description: 'Description',
      parentId,
      data: null,
      tags: [],
    });
    childId = child.id;
    const connection = await storage.replaceIntegrationConnection(
      {
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'clickup-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
  });

  let hostDisposals: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of hostDisposals) dispose();
    hostDisposals = [];
    sqlite.close();
  });

  async function managed(
    provider: IntegrationProvider = 'clickup',
  ): Promise<ExternalManagedSubtaskLink> {
    return (await storage.listExternalManagedSubtaskLinksByProvider(provider))[0]!;
  }

  /**
   * A second migrated instance playing the authoritative host of its own
   * project. Home receives the project through one full apply, then connects
   * and links the parent exactly as a bound project would be. `pull` mimics
   * one live-sync tick: apply the host's changes feed at home and hand the
   * committed `remote.project.synced` events to the durable subscriber.
   */
  async function hostedMirror(): Promise<{
    host: LocalStorageService;
    hostedProjectId: string;
    hostedStatusId: string;
    hostedParentId: string;
    pull: (since?: string) => Promise<void>;
  }> {
    const { sqlite: hostSqlite, db: hostDb } = createTestDatabase();
    hostSqlite.pragma('foreign_keys = ON');
    hostDisposals.push(() => hostSqlite.close());
    const host = new LocalStorageService(hostDb, cipher);

    const project = await host.createProject({
      name: 'Hosted project',
      rootPath: '/home/project-owner/hosted-project',
      description: null,
      isTemplate: false,
    });
    const hostedStatusId = (await host.listStatuses(project.id)).items[0]!.id;
    const parent = await host.createEpic({
      projectId: project.id,
      statusId: hostedStatusId,
      title: 'Hosted parent',
      description: null,
      data: null,
      tags: [],
    });

    type ApplierEvents = ConstructorParameters<typeof ProjectReplicaApplier>[1];
    const emitted: Array<Parameters<ApplierEvents['emitCommitted']>[0]> = [];
    const applier = new ProjectReplicaApplier(
      storage,
      {
        prepareCommitted: ((name, payload) => ({
          id: randomUUID(),
          name,
          payload: remoteProjectSyncedEvent.schema.parse(payload),
          requestId: null,
          publishedAt: new Date().toISOString(),
        })) as ApplierEvents['prepareCommitted'],
        emitCommitted: (event) => {
          emitted.push(event);
        },
      },
      new ManagedProjectionLock(),
    );
    const hostBuilder = new ProjectReplicaBuilder(host);
    const attach = await hostBuilder.build({ projectIds: [project.id], scope: 'attach' });
    if (!attach.ok) throw new Error(JSON.stringify(attach.errors));
    await applier.apply(attach.replica, { mode: 'full', remoteId: 'remote-host', cursor: null });

    const connection = await storage.replaceIntegrationConnection(
      {
        projectId: project.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'clickup-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parent.id,
      connectionId: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-hosted-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });

    return {
      host,
      hostedProjectId: project.id,
      hostedStatusId,
      hostedParentId: parent.id,
      pull: async (since = new Date(Date.now() - 60_000).toISOString()) => {
        emitted.length = 0;
        const live = await hostBuilder.build({
          projectIds: [project.id],
          scope: 'live',
          changedSince: since,
          includeIdSets: true,
          includeExternalLinks: true,
        });
        if (!live.ok) throw new Error(JSON.stringify(live.errors));
        await applier.apply(live.replica, {
          mode: 'live',
          remoteId: 'remote-host',
          cursor: new Date().toISOString(),
          idSets: live.idSets,
        });
        for (const event of emitted) {
          await subscriber.handleCommittedEvent(event as CommittedEvent);
        }
      },
    };
  }

  it('creates exactly one managed subtask at home for a sub-epic created on the host', async () => {
    const mirror = await hostedMirror();
    const child = await mirror.host.createEpic({
      projectId: mirror.hostedProjectId,
      statusId: mirror.hostedStatusId,
      title: 'Hosted child',
      description: 'Mirrored description',
      parentId: mirror.hostedParentId,
      data: null,
      tags: [],
    });

    await mirror.pull();

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.create.mock.calls[0]![2]).toMatchObject({
      parentRemoteTaskId: 'clickup-hosted-parent',
      title: 'Hosted child',
      description: 'Mirrored description',
    });
    const rows = await storage.listExternalManagedSubtaskLinksByProvider('clickup');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      epicIdSnapshot: child.id,
      parentRemoteTaskId: 'clickup-hosted-parent',
      operationPhase: 'confirmed',
    });
    expect(await storage.getEpic(child.id)).toMatchObject({ title: 'Hosted child' });

    // The next mirror pull with no host change leaves the projection alone.
    await mirror.pull();
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('runs the deleted-epic path for a sub-epic deleted on the host', async () => {
    const mirror = await hostedMirror();
    const child = await mirror.host.createEpic({
      projectId: mirror.hostedProjectId,
      statusId: mirror.hostedStatusId,
      title: 'Hosted child',
      parentId: mirror.hostedParentId,
      description: null,
      data: null,
      tags: [],
    });
    await mirror.pull();
    const row = (await storage.listExternalManagedSubtaskLinksByProvider('clickup'))[0]!;
    expect(row.operationPhase).toBe('confirmed');

    await mirror.host.deleteEpic(child.id);
    await mirror.pull();

    expect(clickup.delete).toHaveBeenCalledTimes(1);
    expect(clickup.delete.mock.calls[0]![2]).toMatchObject({
      remoteTaskId: row.remoteTaskId,
      expectedParentRemoteTaskId: 'clickup-hosted-parent',
    });
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it('reconciles the children of a parent the VM relinked, releasing the old projection without a vendor call', async () => {
    const mirror = await hostedMirror();
    const child = await mirror.host.createEpic({
      projectId: mirror.hostedProjectId,
      statusId: mirror.hostedStatusId,
      title: 'Hosted child',
      parentId: mirror.hostedParentId,
      description: null,
      data: null,
      tags: [],
    });
    await mirror.pull();
    const [connection] = await storage.listIntegrationConnections(mirror.hostedProjectId);
    await mirror.host.replaceDeliveredIntegrationConnections(
      [
        {
          id: connection!.id,
          projectId: mirror.hostedProjectId,
          provider: 'clickup',
          generation: connection!.generation,
        },
      ],
      {
        seed: [
          {
            projectId: mirror.hostedProjectId,
            links: await storage.listOrdinaryExternalTaskLinkRows(mirror.hostedProjectId),
          },
        ],
      },
    );
    const vmHosted = { vmHosted: true };
    await mirror.host.deleteExternalTaskLink(mirror.hostedParentId, null, undefined, vmHosted);
    await mirror.host.setEpicExternalTaskLink(
      mirror.hostedParentId,
      {
        connectionId: connection!.id,
        connectionGeneration: connection!.generation,
        provider: 'clickup',
        remoteScopeKey: 'workspace-clickup',
        remoteTaskId: 'clickup-hosted-parent-2',
        sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
      },
      undefined,
      vmHosted,
    );

    // No epic changed on the VM: only the link tables move.
    await mirror.pull('9999-12-31T00:00:00.000Z');

    expect(clickup.delete).not.toHaveBeenCalled();
    expect(clickup.create).toHaveBeenCalledTimes(2);
    expect(clickup.create.mock.calls[1]![2]).toMatchObject({
      parentRemoteTaskId: 'clickup-hosted-parent-2',
    });
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([
      expect.objectContaining({
        epicIdSnapshot: child.id,
        parentRemoteTaskId: 'clickup-hosted-parent-2',
        operationPhase: 'confirmed',
      }),
    ]);
  });

  it('ignores remote.project.synced when the instance is the host receiving an attach', async () => {
    const reconcile = jest.spyOn(subscriber, 'reconcileEpic');

    await subscriber.handleCommittedEvent({
      id: 'attach-synced',
      name: 'remote.project.synced',
      payload: {
        projectId,
        workspaceId: (await storage.getProject(projectId)).workspaceId,
        remoteId: null,
        changedEpicIds: [childId],
        deletedEpicIds: [parentId],
        cursor: null,
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    expect(reconcile).not.toHaveBeenCalled();
    expect(clickup.create).not.toHaveBeenCalled();
    expect(clickup.delete).not.toHaveBeenCalled();
  });

  it('sends no vendor call on a claimed VM host, where home delivered the connection', async () => {
    let claimed = true;
    const vmSubscriber = new ExternalSubtaskSyncSubscriber(
      storage,
      events as unknown as EventsService,
      new ExternalTaskProviderRegistry([clickup.adapter, jira.adapter]),
      providerGate,
      new ManagedProjectionLock(),
      { isClaimedHost: () => claimed },
    );
    const event: CommittedEvent = {
      id: 'child-updated',
      name: 'epic.updated',
      payload: { epicId: childId },
      requestId: null,
      publishedAt: new Date().toISOString(),
    } as CommittedEvent;

    await vmSubscriber.handleCommittedEvent(event);
    expect(clickup.create).not.toHaveBeenCalled();
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);

    // The check runs on each event: the same event projects once the instance is home.
    claimed = false;
    await vmSubscriber.handleCommittedEvent(event);
    expect(clickup.create).toHaveBeenCalledTimes(1);
  });

  it('registers exactly one durable identity for factual Epic, link, connection and mirror-sync events', () => {
    subscriber.onModuleInit();

    expect(events.registerDurableSubscriber).toHaveBeenCalledTimes(1);
    expect(events.registerDurableSubscriber).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryKey: MANAGED_SUBTASK_DELIVERY_KEY,
        ordered: false,
        eventNames: [
          'epic.created',
          'epic.updated',
          'epic.deleted',
          'epic.external_link.changed',
          'integration.connection.created',
          'integration.connection.updated',
          'integration.connection.deleted',
          'integration.managed_subtask.removed',
          'remote.project.synced',
        ],
      }),
    );
  });

  it('publishes an Epic-time scope hint after managed confirm and living-Epic removal', async () => {
    const workspaceId = (await storage.getProject(projectId)).workspaceId;

    await subscriber.reconcileEpic(childId);
    expect(await managed()).toMatchObject({ operationPhase: 'confirmed' });
    expect(events.publish).toHaveBeenCalledWith('epic.time.scope.invalidated', {
      workspaceId,
      externalLinks: true,
    });

    events.publish.mockClear();
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Second Parent',
      description: null,
      data: null,
      tags: [],
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);

    await subscriber.reconcileEpic(childId);

    expect(await managed()).toBeUndefined();
    expect(events.publish).toHaveBeenCalledWith('epic.time.scope.invalidated', {
      workspaceId,
      externalLinks: true,
    });
  });

  it('uses a factual event only as a wake-up and reconciles current local state', async () => {
    await subscriber.handleCommittedEvent({
      id: 'event-1',
      name: 'epic.created',
      payload: {
        epicId: childId,
        projectId,
        title: 'Stale event title',
        statusId,
        parentId,
      },
      requestId: null,
      publishedAt: '2026-08-23T00:00:00.000Z',
    });

    expect([...clickup.remotes.values()][0]).toMatchObject({
      title: 'Child',
      description: 'Description',
    });
  });

  it('issues each new managed projection one eight-character lowercase hex source id', async () => {
    await subscriber.reconcileEpic(childId);

    const row = await managed();
    expect(row.ownershipToken).toMatch(/^[0-9a-f]{8}$/);
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.create.mock.calls[0]![2].ownershipToken).toBe(row.ownershipToken);
  });

  it('routes legacy connection replay through provenance and exact deleted snapshots', async () => {
    const connectionA = (await storage.getIntegrationConnection('clickup'))!;
    sqlite
      .prepare('UPDATE integration_connections SET legacy_source_connection_id = ? WHERE id = ?')
      .run('legacy-clickup', connectionA.id);
    const projectB = await storage.createProject({
      name: 'Unrelated subscriber project',
      rootPath: '/tmp/unrelated-subscriber-project',
      description: null,
      isTemplate: false,
    });
    const statusB = (await storage.listStatuses(projectB.id)).items[0]!.id;
    const parentB = await storage.createEpic({
      projectId: projectB.id,
      statusId: statusB,
      title: 'Other parent',
      description: null,
      data: null,
      tags: [],
    });
    const childB = await storage.createEpic({
      projectId: projectB.id,
      statusId: statusB,
      title: 'Other child',
      parentId: parentB.id,
      description: null,
      data: null,
      tags: [],
    });
    const connectionB = await storage.replaceIntegrationConnection(
      {
        projectId: projectB.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'other-clickup-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentB.id,
      connectionId: connectionB.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-other',
      remoteTaskId: 'clickup-parent-other',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'Other ClickUp List' },
    });

    await subscriber.handleCommittedEvent({
      id: 'legacy-update',
      name: 'integration.connection.updated',
      payload: {
        connectionId: 'legacy-clickup',
        provider: 'clickup',
        previousGeneration: 1,
        generation: 1,
        previousSubtaskSyncEnabled: false,
        subtaskSyncEnabled: true,
        previousSyncSettingRevision: 1,
        syncSettingRevision: 1,
        createdAt: connectionA.createdAt,
        updatedAt: connectionA.updatedAt,
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    let rows = await storage.listExternalManagedSubtaskLinksByProvider('clickup');
    expect(rows.map((row) => row.epicIdSnapshot)).toEqual([childId]);
    await subscriber.reconcileEpic(childB.id);
    rows = await storage.listExternalManagedSubtaskLinksByProvider('clickup');
    expect(rows.map((row) => row.epicIdSnapshot).sort()).toEqual([childB.id, childId].sort());

    const projectARow = rows.find((row) => row.epicIdSnapshot === childId)!;
    const projectBRow = rows.find((row) => row.epicIdSnapshot === childB.id)!;
    await storage.updateExternalManagedSubtaskLink(projectARow.id, {
      connectionIdSnapshot: 'legacy-deleted-connection',
    });
    await subscriber.handleCommittedEvent({
      id: 'legacy-delete',
      name: 'integration.connection.deleted',
      payload: {
        connectionId: 'legacy-deleted-connection',
        provider: 'clickup',
        generation: 1,
        subtaskSyncEnabled: true,
        syncSettingRevision: 1,
        deletedAt: new Date().toISOString(),
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    expect(await storage.getExternalManagedSubtaskLink(projectARow.id)).toMatchObject({
      safeErrorCode: 'connection_missing',
    });
    expect(await storage.getExternalManagedSubtaskLink(projectBRow.id)).toMatchObject({
      connectionIdSnapshot: connectionB.id,
      safeErrorCode: null,
      operationPhase: 'confirmed',
    });
  });

  it('verifies an unassigned legacy row through its exact connection credentials only', async () => {
    await subscriber.reconcileEpic(childId);
    const managedRow = await managed();
    const connection = (await storage.getIntegrationConnection({
      projectId,
      provider: 'clickup',
    }))!;
    sqlite
      .prepare('UPDATE integration_connections SET project_id = NULL WHERE id = ?')
      .run(connection.id);
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ?, retry_at = NULL WHERE id = ?',
      )
      .run('outcome_unknown', 'provider_timeout', managedRow.id);

    await expect(
      subscriber.verifyManagedLink(managedRow.id, 'different-legacy-connection'),
    ).rejects.toThrow('Managed subtask link');
    expect(await storage.getExternalManagedSubtaskLink(managedRow.id)).toMatchObject({
      operationPhase: 'outcome_unknown',
      connectionIdSnapshot: connection.id,
    });

    await expect(subscriber.verifyManagedLink(managedRow.id, connection.id)).resolves.toMatchObject(
      {
        outcome: 'confirmed',
        managedLinkId: managedRow.id,
      },
    );
    expect(await storage.getExternalManagedSubtaskLink(managedRow.id)).toMatchObject({
      operationPhase: 'confirmed',
      connectionIdSnapshot: connection.id,
    });
  });

  it('reconciles and pauses only the project connection named by current lifecycle events', async () => {
    await subscriber.reconcileEpic(childId);
    const projectB = await storage.createProject({
      name: 'Current-event project B',
      rootPath: '/tmp/current-event-project-b',
      description: null,
      isTemplate: false,
    });
    const statusB = (await storage.listStatuses(projectB.id)).items[0]!.id;
    const parentB = await storage.createEpic({
      projectId: projectB.id,
      statusId: statusB,
      title: 'Project B parent',
      description: null,
      data: null,
      tags: [],
    });
    const childB = await storage.createEpic({
      projectId: projectB.id,
      statusId: statusB,
      title: 'Project B child',
      parentId: parentB.id,
      description: null,
      data: null,
      tags: [],
    });
    const connectionB = await storage.replaceIntegrationConnection(
      {
        projectId: projectB.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'project-b-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentB.id,
      connectionId: connectionB.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-project-b',
      remoteTaskId: 'clickup-parent-project-b',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'Project B list' },
    });
    await subscriber.reconcileEpic(childB.id);

    const connectionA = (await storage.getIntegrationConnection({
      projectId,
      provider: 'clickup',
    }))!;
    expect(clickup.create.mock.calls.map(([, context]) => context.connectionId)).toEqual(
      expect.arrayContaining([connectionA.id, connectionB.id]),
    );
    const rowsBefore = await storage.listExternalManagedSubtaskLinksByProvider('clickup');
    const rowABefore = rowsBefore.find((row) => row.epicIdSnapshot === childId)!;
    const rowBBefore = rowsBefore.find((row) => row.epicIdSnapshot === childB.id)!;
    const childAUpdated = await storage.updateEpic(
      childId,
      { title: 'Project A updated' },
      (await storage.getEpic(childId)).version,
    );
    await storage.updateEpic(
      childB.id,
      { title: 'Project B should remain pending' },
      childB.version,
    );
    clickup.update.mockClear();

    await subscriber.handleCommittedEvent({
      id: 'current-project-a-update',
      name: 'integration.connection.updated',
      payload: {
        connectionId: connectionA.id,
        projectId,
        provider: 'clickup',
        previousGeneration: connectionA.generation,
        generation: connectionA.generation,
        previousSubtaskSyncEnabled: true,
        subtaskSyncEnabled: true,
        previousSyncSettingRevision: connectionA.syncSettingRevision,
        syncSettingRevision: connectionA.syncSettingRevision,
        createdAt: connectionA.createdAt,
        updatedAt: connectionA.updatedAt,
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(await storage.getExternalManagedSubtaskLink(rowABefore.id)).toMatchObject({
      desiredVersion: childAUpdated.version,
      operationPhase: 'confirmed',
    });
    expect(await storage.getExternalManagedSubtaskLink(rowBBefore.id)).toMatchObject({
      desiredVersion: rowBBefore.desiredVersion,
      connectionIdSnapshot: connectionB.id,
      safeErrorCode: null,
      operationPhase: 'confirmed',
    });
    expect(
      await storage.getIntegrationConnection({ projectId: projectB.id, provider: 'clickup' }),
    ).toMatchObject({
      id: connectionB.id,
      subtaskSyncEnabled: true,
      syncSettingRevision: connectionB.syncSettingRevision,
    });

    await subscriber.handleCommittedEvent({
      id: 'current-project-a-delete',
      name: 'integration.connection.deleted',
      payload: {
        connectionId: connectionA.id,
        projectId,
        provider: 'clickup',
        generation: connectionA.generation,
        subtaskSyncEnabled: true,
        syncSettingRevision: connectionA.syncSettingRevision,
        deletedAt: new Date().toISOString(),
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    expect(await storage.getExternalManagedSubtaskLink(rowABefore.id)).toMatchObject({
      safeErrorCode: 'connection_missing',
    });
    expect(await storage.getExternalManagedSubtaskLink(rowBBefore.id)).toMatchObject({
      connectionIdSnapshot: connectionB.id,
      safeErrorCode: null,
      operationPhase: 'confirmed',
    });
  });

  it('creates once, repairs recognition from persisted state, and updates title and description', async () => {
    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'confirmed' }),
    ]);
    expect(clickup.create).toHaveBeenCalledTimes(1);
    const first = await managed();
    expect(
      await storage.findRecognizedManagedSubtask(
        childId,
        'clickup',
        first.remoteScopeKey,
        first.remoteTaskId!,
      ),
    ).toMatchObject({ id: first.id });

    await subscriber.reconcileEpic(childId);
    expect(clickup.create).toHaveBeenCalledTimes(1);

    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      { title: 'Changed title', description: 'Changed description' },
      child.version,
    );
    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.remotes.get(first.remoteTaskId!)).toMatchObject({
      title: 'Changed title',
      description: 'Changed description',
    });
  });

  it('aliases same-workspace paths for provider creates and updates without changing local content', async () => {
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    await storage.createProject({
      name: 'Shared [Library]',
      rootPath: '/home/project-owner/shared-library',
      description: null,
      isTemplate: false,
    });
    const otherWorkspace = await storage.createProjectWorkspace('Other workspace');
    await storage.createProject({
      workspaceId: otherWorkspace.id,
      name: 'Other Workspace Secret',
      rootPath: '/home/project-owner/private-other',
      description: null,
      isTemplate: false,
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      {
        title:
          'Open /home/project-owner/subscriber-project/src/main.ts and /home/project-owner/shared-library/index.ts',
        description:
          'Other /home/project-owner/private-other/secret.ts; home /home/project-owner/Documents/note.md',
      },
      child.version,
    );

    await subscriber.reconcileEpic(childId);

    for (const provider of [clickup, jira]) {
      expect(provider.create.mock.calls[0]?.[2]).toMatchObject({
        title:
          'Open {project:Subscriber project}/src/main.ts and {project:Shared [Library]}/index.ts',
        description: 'Other {home}/private-other/secret.ts; home {home}/Documents/note.md',
      });
      expect(JSON.stringify(provider.create.mock.calls[0]?.[2])).not.toContain(
        'Other Workspace Secret',
      );
    }
    expect(await storage.getEpic(childId)).toMatchObject({
      title:
        'Open /home/project-owner/subscriber-project/src/main.ts and /home/project-owner/shared-library/index.ts',
      description:
        'Other /home/project-owner/private-other/secret.ts; home /home/project-owner/Documents/note.md',
    });

    const current = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      {
        title:
          'Edit /home/project-owner/subscriber-project/src/next.ts and /home/project-owner/shared-library/next.ts',
        description: null,
      },
      current.version,
    );
    await subscriber.reconcileEpic(childId);

    for (const provider of [clickup, jira]) {
      expect(provider.update).toHaveBeenCalledTimes(1);
      expect(provider.update.mock.calls[0]?.[2]).toMatchObject({
        title:
          'Edit {project:Subscriber project}/src/next.ts and {project:Shared [Library]}/next.ts',
        description: null,
      });
    }
    expect(await managed('clickup')).toMatchObject({ operationPhase: 'confirmed' });
    expect(await managed('jira')).toMatchObject({ operationPhase: 'confirmed' });
  });

  it('updates a historical home-redacted fingerprint once and confirms the project alias', async () => {
    const child = await storage.getEpic(childId);
    const rawTitle = 'Open /home/project-owner/subscriber-project/src/main.ts';
    const rawDescription = `See /home/project-owner/.devchain/worktrees/${projectId}/topic/README.md`;
    const updated = await storage.updateEpic(
      childId,
      { title: rawTitle, description: rawDescription },
      child.version,
    );
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    const remote = clickup.remotes.get(row.remoteTaskId!)!;
    const historicalTitle = 'Open {project:Subscriber project}/src/main.ts';
    const historicalDescription = `See {home}/.devchain/worktrees/${projectId}/topic/README.md`;
    clickup.remotes.set(row.remoteTaskId!, {
      ...remote,
      title: historicalTitle,
      description: historicalDescription,
    });
    const historicalFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          title: historicalTitle,
          description: historicalDescription,
          parentSourceLinkId: row.parentSourceLinkIdSnapshot,
          parentRemoteTaskId: row.parentRemoteTaskId,
        }),
      )
      .digest('hex');
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET desired_version = ?, confirmed_version = ?, desired_fingerprint = ?, confirmed_fingerprint = ?, operation_phase = ? WHERE id = ?',
      )
      .run(
        updated.version,
        updated.version,
        historicalFingerprint,
        historicalFingerprint,
        'confirmed',
        row.id,
      );

    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.remotes.get(row.remoteTaskId!)).toMatchObject({
      title: 'Open {project:Subscriber project}/src/main.ts',
      description: 'See {project:Subscriber project}/README.md',
    });
    const redacted = await managed();
    expect(redacted.confirmedFingerprint).toBe(redacted.desiredFingerprint);
    expect(redacted.desiredFingerprint).not.toBe(historicalFingerprint);

    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect((await managed()).confirmedFingerprint).toBe(redacted.desiredFingerprint);
  });

  it('updates once after a project rename and then converges', async () => {
    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      { title: 'Open /home/project-owner/subscriber-project/src/main.ts' },
      child.version,
    );
    await subscriber.reconcileEpic(childId);

    expect(clickup.create.mock.calls[0]?.[2]).toMatchObject({
      title: 'Open {project:Subscriber project}/src/main.ts',
    });

    await storage.updateProject(projectId, { name: 'Renamed $& [Project]' });
    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.update.mock.calls[0]?.[2]).toMatchObject({
      title: 'Open {project:Renamed $& [Project]}/src/main.ts',
    });

    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it('manual Retry recomputes the current project alias before dispatch', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      { title: 'Retry /home/project-owner/subscriber-project/src/retry.ts' },
      child.version,
    );
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ?, retry_at = NULL WHERE id = ?',
      )
      .run('pre_dispatch', 'provider_operation_busy', row.id);

    await subscriber.retryManagedLink(row.id);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.update.mock.calls[0]?.[2]).toMatchObject({
      title: 'Retry {project:Subscriber project}/src/retry.ts',
    });
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it('keeps the row state when manual Retry meets a locked Vault', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ?, retry_at = NULL WHERE id = ?',
      )
      .run('needs_attention', 'provider_request_rejected', row.id);
    jest
      .spyOn(storage, 'getIntegrationConnectionCredentialsById')
      .mockRejectedValueOnce(new VaultUnavailableError('locked'));

    await expect(subscriber.retryManagedLink(row.id)).rejects.toBeInstanceOf(VaultUnavailableError);

    expect(await managed()).toMatchObject({
      operationPhase: 'needs_attention',
      safeErrorCode: 'provider_request_rejected',
    });
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('fails closed before provider writes when the owning project cannot be resolved', async () => {
    jest
      .spyOn(storage, 'getProjectWorkspaceSnapshot')
      .mockRejectedValueOnce(new Error('project unavailable'));

    await expect(subscriber.reconcileEpic(childId)).rejects.toThrow('project unavailable');

    expect(clickup.create).not.toHaveBeenCalled();
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('fails closed before provider writes when system-home resolution fails', async () => {
    jest.mocked(os.homedir).mockImplementationOnce(() => {
      throw new Error('home unavailable');
    });

    await expect(subscriber.reconcileEpic(childId)).rejects.toThrow('home unavailable');

    expect(clickup.create).not.toHaveBeenCalled();
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('fails closed before provider writes when every home candidate is invalid', async () => {
    const project = await storage.getProject(projectId);
    jest.spyOn(storage, 'getProjectWorkspaceSnapshot').mockResolvedValueOnce([
      {
        ...project,
        rootPath: 'relative/project',
      },
    ]);
    const previousHome = process.env.HOME;
    process.env.HOME = '/';
    jest.mocked(os.homedir).mockReturnValueOnce('/');

    try {
      await expect(subscriber.reconcileEpic(childId)).rejects.toThrow(
        'Managed subtask home candidates could not be resolved',
      );

      expect(clickup.create).not.toHaveBeenCalled();
      expect(clickup.update).not.toHaveBeenCalled();
      expect(await storage.getEpic(childId)).toMatchObject({
        title: 'Child',
        description: 'Description',
      });
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it('keeps Jira confirmed across same-site token rotations and a title update with trailing description newlines', async () => {
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    const rotateToken = (token: string) =>
      storage.replaceIntegrationConnection(
        {
          provider: 'jira',
          credentials: {
            provider: 'jira',
            siteUrl: 'https://ACME.atlassian.net/',
            email: 'user@example.com',
            token,
          },
        },
        async () => undefined,
      );
    await rotateToken('rotated-before-create');
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { description: 'Line\n\n' }, child.version);
    await subscriber.reconcileEpic(childId);

    const created = await managed('jira');
    expect(created.operationPhase).toBe('confirmed');
    expect(jira.remotes.get(created.remoteTaskId!)).toMatchObject({ description: 'Line\n\n' });

    const rotated = await rotateToken('rotated-before-update');
    const current = await storage.getEpic(childId);
    await storage.updateEpic(childId, { title: 'Changed title' }, current.version);
    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ provider: 'jira', outcome: 'confirmed' })]),
    );

    expect(jira.update).toHaveBeenCalledTimes(1);
    expect(await managed('jira')).toMatchObject({
      operationPhase: 'confirmed',
      connectionGeneration: rotated.generation,
    });
    expect(jira.remotes.get(created.remoteTaskId!)).toMatchObject({
      title: 'Changed title',
      description: 'Line\n\n',
    });
  });

  it('advances a version-only change without dispatching a remote update', async () => {
    await subscriber.reconcileEpic(childId);
    const nextStatus = await storage.createStatus({
      projectId,
      label: 'Review',
      color: '#64748b',
      position: 10,
    });
    const child = await storage.getEpic(childId);
    const updated = await storage.updateEpic(childId, { statusId: nextStatus.id }, child.version);

    await subscriber.reconcileEpic(childId);

    expect(clickup.update).not.toHaveBeenCalled();
    expect(await managed()).toMatchObject({
      operationPhase: 'confirmed',
      desiredVersion: updated.version,
      confirmedVersion: updated.version,
    });
  });

  it('serializes concurrent reconciliation behind an unresolved create', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const originalCreate = clickup.create.getMockImplementation()!;
    clickup.create.mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return originalCreate(...args);
    });

    const first = subscriber.reconcileEpic(childId);
    await createEntered;
    const second = subscriber.reconcileEpic(childId);
    release();
    await Promise.all([first, second]);

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).not.toHaveBeenCalled();
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it('releases provider admission before network I/O and records a disable race as unknown', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const originalCreate = clickup.create.getMockImplementation()!;
    clickup.create.mockImplementationOnce(async (...args) => {
      expect(providerGate.isHeld('clickup')).toBe(false);
      entered();
      await gate;
      return originalCreate(...args);
    });

    const reconciliation = subscriber.reconcileEpic(childId);
    await createEntered;
    await providerGate.run('clickup', () =>
      storage.updateIntegrationConnectionSyncSetting('clickup', false).then(() => undefined),
    );
    release();

    await expect(reconciliation).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry', reason: 'connection_changed_after_dispatch' }),
    ]);
    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: 'connection_changed_after_dispatch',
    });
  });

  it('preserves the orphan diagnosis when credentials are replaced during create', async () => {
    const create = clickup.create.getMockImplementation()!;
    clickup.create.mockImplementationOnce(async (...args) => {
      await providerGate.run({ projectId, provider: 'clickup' }, () =>
        storage.replaceIntegrationConnection(
          {
            provider: 'clickup',
            credentials: { provider: 'clickup', token: 'replacement-token' },
            acknowledgeOrphanRisk: true,
          },
          async () => undefined,
        ),
      );
      return create(...args);
    });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'needs_attention' }),
    ]);
    expect(await managed()).toMatchObject({
      operationPhase: 'dispatch_admitted',
      tombstoneState: 'orphan_risk',
      safeErrorCode: 'connection_changed_with_unresolved_outcome',
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);
  });

  it('skips an unmatched imported child and never duplicates it', async () => {
    const connection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: childId,
      connectionId: connection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'imported-child',
      sourceSnapshot: { workAreaId: 'list-clickup' },
    });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'already_remote_unmanaged' }),
    ]);
    expect(clickup.create).not.toHaveBeenCalled();
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it('keeps ClickUp import classification global during Jira enable catch-up', async () => {
    const clickupConnection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: childId,
      connectionId: clickupConnection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'imported-clickup-child',
      sourceSnapshot: { workAreaId: 'list-clickup' },
    });
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: false,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    await storage.updateIntegrationConnectionSyncSetting('jira', true);

    await expect(subscriber.reconcileProvider('jira')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'clickup',
          outcome: 'already_remote_unmanaged',
        }),
      ]),
    );

    expect(jira.create).not.toHaveBeenCalled();
    expect(await storage.listExternalManagedSubtaskLinksByProvider('jira')).toEqual([]);
  });

  it('verifies an admitted failed create before dropping it after local deletion', async () => {
    clickup.create.mockRejectedValueOnce(new ExternalProviderError('clickup', 'request_rejected'));
    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    expect(unknown.operationPhase).toBe('outcome_unknown');
    await storage.deleteEpic(childId);

    await expect(subscriber.retryManagedLink(unknown.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });
    await subscriber.verifyManagedLink(unknown.id);

    expect(clickup.delete).not.toHaveBeenCalled();
    expect(clickup.listOwned).toHaveBeenCalledTimes(1);
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it('deletes the old owned projection before creating under a newly linked parent', async () => {
    await subscriber.reconcileEpic(childId);
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Second parent',
      description: null,
      data: null,
      tags: [],
    });
    const connection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: connection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-parent-2',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);
    clickup.calls.length = 0;

    await subscriber.reconcileEpic(childId);

    expect(clickup.calls).toEqual(['clickup:delete', 'clickup:create']);
    expect((await managed()).parentEpicIdSnapshot).toBe(secondParent.id);

    const moved = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: null }, moved.version);
    await subscriber.reconcileEpic(childId);
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it.each(['delivery', 'Retry', 'Verify'] as const)(
    'finishes a failed move-out delete and recreates on the original parent in the same %s',
    async (trigger) => {
      await subscriber.reconcileEpic(childId);
      const original = await managed();
      const child = await storage.getEpic(childId);
      const moved = await storage.updateEpic(childId, { parentId: null }, child.version);
      if (trigger !== 'Retry') {
        clickup.delete.mockRejectedValueOnce(
          new ExternalProviderError('clickup', 'timeout', {
            dispatched: true,
            retryAt: '2000-01-01T00:00:00.000Z',
          }),
        );
      } else {
        const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
        readExact.mockRejectedValueOnce(new ExternalProviderError('clickup', 'permission_denied'));
      }
      await subscriber.reconcileEpic(childId);
      expect(await managed()).toMatchObject({ id: original.id, tombstoneState: 'move_out' });
      const returned = await storage.updateEpic(childId, { parentId }, moved.version);
      clickup.calls.length = 0;

      if (trigger === 'delivery') {
        await subscriber.handleCommittedEvent({
          id: 'child-returned',
          name: 'epic.updated',
          payload: {
            epicId: childId,
            projectId,
            parentId: returned.parentId ?? null,
            version: returned.version,
            epicTitle: returned.title,
            changes: { parentId: { previous: null, current: parentId } },
          },
          requestId: null,
          publishedAt: '2026-11-28T00:00:00.000Z',
        });
      } else {
        const recovery =
          trigger === 'Retry'
            ? subscriber.retryManagedLink(original.id)
            : subscriber.verifyManagedLink(original.id);
        await expect(recovery).resolves.toMatchObject({
          outcome: 'deleted',
        });
      }

      expect(clickup.calls).toEqual(['clickup:delete', 'clickup:create']);
      expect(clickup.remotes.has(original.remoteTaskId!)).toBe(false);
      expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([
        expect.objectContaining({
          parentEpicIdSnapshot: parentId,
          tombstoneState: 'active',
          operationPhase: 'confirmed',
        }),
      ]);
    },
  );

  it('blocks replacement while the old-parent delete retries, then creates exactly once', async () => {
    await subscriber.reconcileEpic(childId);
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Retry destination',
      description: null,
      data: null,
      tags: [],
    });
    const connection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: connection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-retry-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);
    clickup.delete.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ outcome: 'retry', provider: 'clickup' })]),
    );

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.remotes.size).toBe(1);
    const unresolved = await managed();
    expect(unresolved).toMatchObject({
      parentEpicIdSnapshot: parentId,
      operationPhase: 'outcome_unknown',
    });

    sqlite
      .prepare('UPDATE external_managed_subtask_links SET retry_at = NULL WHERE id = ?')
      .run(unresolved.id);
    await subscriber.reconcileEpic(childId);
    await subscriber.reconcileEpic(childId);

    expect(clickup.delete).toHaveBeenCalledTimes(2);
    expect(clickup.create).toHaveBeenCalledTimes(2);
    expect(clickup.remotes.size).toBe(1);
    expect((await managed()).parentEpicIdSnapshot).toBe(secondParent.id);
  });

  it('blocks replacement while an old-parent delete needs attention', async () => {
    await subscriber.reconcileEpic(childId);
    const old = await managed();
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Blocked destination',
      description: null,
      data: null,
      tags: [],
    });
    const connection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: connection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-blocked-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
    clickup.remotes.set(old.remoteTaskId!, {
      ...clickup.remotes.get(old.remoteTaskId!)!,
      ownershipToken: null,
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: 'needs_attention', provider: 'clickup' }),
      ]),
    );

    expect(clickup.delete).not.toHaveBeenCalled();
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(await managed()).toMatchObject({
      parentEpicIdSnapshot: parentId,
      operationPhase: 'needs_attention',
    });
  });

  it('lets Jira replace after its old delete while ClickUp deletion remains unresolved', async () => {
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    await subscriber.reconcileEpic(childId);
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Fan-out destination',
      description: null,
      data: null,
      tags: [],
    });
    const clickupConnection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: clickupConnection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-fanout-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-DESTINATION',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);
    clickup.delete.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );
    clickup.calls.length = 0;
    jira.calls.length = 0;

    const results = await subscriber.reconcileEpic(childId);

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'clickup', outcome: 'retry' }),
        expect.objectContaining({ provider: 'jira', outcome: 'deleted' }),
        expect.objectContaining({ provider: 'jira', outcome: 'confirmed' }),
      ]),
    );
    expect(clickup.calls).toEqual([]);
    expect(clickup.delete).toHaveBeenCalledTimes(1);
    expect(jira.calls).toEqual(['jira:delete', 'jira:create']);
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(jira.create).toHaveBeenCalledTimes(2);
  });

  it('recognizes unresolved ClickUp ownership during provider-filtered Jira move fan-out', async () => {
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    await subscriber.reconcileEpic(childId);
    const clickupOld = await managed('clickup');
    const secondParent = await storage.createEpic({
      projectId,
      statusId,
      title: 'Filtered fan-out destination',
      description: null,
      data: null,
      tags: [],
    });
    const clickupConnection = await storage.getIntegrationConnection('clickup');
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: clickupConnection!.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-clickup',
      remoteTaskId: 'clickup-filtered-parent',
      sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
    });
    await storage.createExternalTaskLink({
      epicId: secondParent.id,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-FILTERED-DESTINATION',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: secondParent.id }, child.version);
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ?, retry_at = NULL WHERE id = ?',
      )
      .run('outcome_unknown', 'provider_timeout', clickupOld.id);
    clickup.calls.length = 0;
    jira.calls.length = 0;

    const results = await subscriber.reconcileEpic(childId, 'jira');

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'jira', outcome: 'deleted' }),
        expect.objectContaining({ provider: 'jira', outcome: 'confirmed' }),
      ]),
    );
    expect(results).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ outcome: 'already_remote_unmanaged' })]),
    );
    expect(clickup.calls).toEqual([]);
    expect(jira.calls).toEqual(['jira:delete', 'jira:create']);
    expect(await storage.getExternalManagedSubtaskLink(clickupOld.id)).toMatchObject({
      operationPhase: 'outcome_unknown',
      parentEpicIdSnapshot: parentId,
    });
  });

  it('isolates fan-out failure so another provider still confirms', async () => {
    const jiraConnection = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'jira-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.createExternalTaskLink({
      epicId: parentId,
      connectionId: jiraConnection.id,
      provider: 'jira',
      remoteScopeKey: 'acme.atlassian.net',
      remoteTaskId: 'JIRA-PARENT',
      sourceSnapshot: { workAreaId: 'board-jira', workAreaName: 'Jira Board' },
    });
    clickup.create.mockRejectedValueOnce(new ExternalProviderError('clickup', 'request_rejected'));

    const results = await subscriber.reconcileEpic(childId);

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'clickup', outcome: 'retry' }),
        expect.objectContaining({ provider: 'jira', outcome: 'confirmed' }),
      ]),
    );
    expect(jira.create).toHaveBeenCalledTimes(1);
    const clickupRow = await managed('clickup');
    await expect(subscriber.retryManagedLink(clickupRow.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });
    await expect(subscriber.verifyManagedLink(clickupRow.id)).resolves.toMatchObject({
      outcome: 'confirmed',
    });
  });

  it('pauses without dispatch and catches up after the connection is enabled', async () => {
    await storage.updateIntegrationConnectionSyncSetting('clickup', false);
    await subscriber.reconcileProvider('clickup');
    expect(clickup.create).not.toHaveBeenCalled();

    const enabled = await storage.updateIntegrationConnectionSyncSetting('clickup', true);
    await subscriber.handleCommittedEvent({
      id: 'connection-event',
      name: 'integration.connection.updated',
      payload: {
        connectionId: enabled.id,
        projectId,
        provider: 'clickup',
        previousGeneration: enabled.generation,
        generation: enabled.generation,
        previousSubtaskSyncEnabled: true,
        subtaskSyncEnabled: false,
        previousSyncSettingRevision: enabled.syncSettingRevision - 1,
        syncSettingRevision: enabled.syncSettingRevision,
        createdAt: enabled.createdAt,
        updatedAt: enabled.updatedAt,
      },
      requestId: null,
      publishedAt: new Date().toISOString(),
    });

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it('adopts one proven unknown create and never blindly creates twice', async () => {
    clickup.create.mockImplementationOnce(async (_credentials, _context, input) => {
      clickup.calls.push('clickup:create');
      const snapshot: ExternalSubtaskSnapshot = {
        remoteTaskId: 'unknown-created-child',
        remoteKey: 'UNKNOWN-CHILD',
        parentRemoteTaskId: input.parentRemoteTaskId,
        workAreaRemoteId: 'list-clickup',
        ownershipToken: input.ownershipToken,
        title: input.title,
        description: input.description,
      };
      clickup.remotes.set(snapshot.remoteTaskId, snapshot);
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry' }),
    ]);
    const unknown = await managed();
    expect(unknown.operationPhase).toBe('outcome_unknown');
    await expect(subscriber.retryManagedLink(unknown.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });
    await subscriber.verifyManagedLink(unknown.id);

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).not.toHaveBeenCalled();
    expect((await managed()).remoteTaskId).toBe('unknown-created-child');
    expect(await managed()).toMatchObject({
      operationPhase: 'confirmed',
      confirmedFingerprint: unknown.desiredFingerprint,
    });
  });

  it('adopts actual stale create content and performs one owned update to current content', async () => {
    clickup.create.mockImplementationOnce(async (_credentials, _context, input) => {
      clickup.calls.push('clickup:create');
      const snapshot: ExternalSubtaskSnapshot = {
        remoteTaskId: 'stale-created-child',
        remoteKey: 'STALE-CHILD',
        parentRemoteTaskId: input.parentRemoteTaskId,
        workAreaRemoteId: 'list-clickup',
        ownershipToken: input.ownershipToken,
        title: input.title,
        description: input.description,
      };
      clickup.remotes.set(snapshot.remoteTaskId, snapshot);
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });
    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      { title: 'Current title', description: 'Current description' },
      child.version,
    );
    const confirm = jest.spyOn(storage, 'confirmExternalManagedSubtaskLink');

    await subscriber.verifyManagedLink(unknown.id);

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      sourceSnapshot: { title: 'Child', description: 'Description' },
    });
    expect(confirm.mock.calls[0]?.[0].confirmedFingerprint).not.toBe(
      confirm.mock.calls[1]?.[0].confirmedFingerprint,
    );
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.remotes.get('stale-created-child')).toMatchObject({
      title: 'Current title',
      description: 'Current description',
    });
    const converged = await managed();
    expect(converged).toMatchObject({
      operationPhase: 'confirmed',
      confirmedFingerprint: converged.desiredFingerprint,
    });
  });

  it('replays a persisted adopted-content mismatch after a crash before update', async () => {
    clickup.create.mockImplementationOnce(async (_credentials, _context, input) => {
      clickup.calls.push('clickup:create');
      const snapshot: ExternalSubtaskSnapshot = {
        remoteTaskId: 'crash-adopted-child',
        remoteKey: 'CRASH-CHILD',
        parentRemoteTaskId: input.parentRemoteTaskId,
        workAreaRemoteId: 'list-clickup',
        ownershipToken: input.ownershipToken,
        title: input.title,
        description: input.description,
      };
      clickup.remotes.set(snapshot.remoteTaskId, snapshot);
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });
    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    const child = await storage.getEpic(childId);
    const updated = await storage.updateEpic(
      childId,
      { title: 'Replay title', description: 'Replay description' },
      child.version,
    );
    const desiredFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          title: updated.title,
          description: updated.description,
          parentSourceLinkId: unknown.parentSourceLinkIdSnapshot,
          parentRemoteTaskId: unknown.parentRemoteTaskId,
        }),
      )
      .digest('hex');
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET desired_version = ?, desired_fingerprint = ?, retry_at = NULL WHERE id = ?',
      )
      .run(updated.version, desiredFingerprint, unknown.id);
    const current = await storage.getExternalManagedSubtaskLink(unknown.id);
    const snapshot = clickup.remotes.get('crash-adopted-child')!;
    const adoptedFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          title: snapshot.title,
          description: snapshot.description,
          parentSourceLinkId: current.parentSourceLinkIdSnapshot,
          parentRemoteTaskId: current.parentRemoteTaskId,
        }),
      )
      .digest('hex');
    await storage.confirmExternalManagedSubtaskLink({
      managedLinkId: current.id,
      observedFence: current,
      remoteTaskId: snapshot.remoteTaskId,
      remoteKey: snapshot.remoteKey,
      confirmedVersion: current.desiredVersion,
      confirmedFingerprint: adoptedFingerprint,
      sourceSnapshot: {
        remoteKey: snapshot.remoteKey,
        title: snapshot.title,
        description: snapshot.description,
        ownershipToken: current.ownershipToken,
        parentRemoteTaskId: current.parentRemoteTaskId,
        workAreaRemoteId: current.workAreaRemoteId,
      },
    });
    const afterCrash = await managed();
    expect(afterCrash).toMatchObject({
      operationPhase: 'confirmed',
      confirmedFingerprint: adoptedFingerprint,
    });
    expect(afterCrash.confirmedFingerprint).not.toBe(afterCrash.desiredFingerprint);

    await subscriber.reconcileEpic(childId);

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(clickup.remotes.get('crash-adopted-child')).toMatchObject({
      title: 'Replay title',
      description: 'Replay description',
    });
    const replayed = await managed();
    expect(replayed.confirmedFingerprint).toBe(replayed.desiredFingerprint);
  });

  it('verifies ownership before retrying when create succeeds but local confirmation fails', async () => {
    jest
      .spyOn(storage, 'confirmExternalManagedSubtaskLink')
      .mockRejectedValueOnce(new Error('local confirmation failed'));

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: 'retry', reason: 'post_dispatch_local_failure' }),
      ]),
    );
    const unknown = await managed();
    expect(unknown).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: 'post_dispatch_local_failure',
      remoteTaskId: null,
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);

    await expect(subscriber.retryManagedLink(unknown.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.listOwned).not.toHaveBeenCalled();

    await subscriber.verifyManagedLink(unknown.id);

    expect(clickup.listOwned).toHaveBeenCalledTimes(1);
    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(await managed()).toMatchObject({
      operationPhase: 'confirmed',
      remoteTaskId: 'clickup-child-1',
    });
  });

  it('checks Verify eligibility after acquiring the projection lock, before vendor work', async () => {
    await subscriber.reconcileEpic(childId);
    const original = await managed();
    const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
    readExact.mockClear();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('outcome_unknown', original.id);
    const lockHeld = await projectionLock.run(original.id, async () => {
      const verification = subscriber.verifyManagedLink(original.id);
      sqlite
        .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
        .run('confirmed', original.id);
      const settled = await storage.getExternalManagedSubtaskLink(original.id);
      return { verification, settled };
    });

    await expect(lockHeld.verification).rejects.toMatchObject({
      code: 'conflict',
    });

    expect(readExact).not.toHaveBeenCalled();
    expect(clickup.listOwned).not.toHaveBeenCalled();
    expect(await managed()).toEqual(lockHeld.settled);
  });

  it('retries an unknown create only after a complete zero-match ownership scan', async () => {
    clickup.create.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );

    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET retry_at = NULL WHERE id = ?')
      .run(unknown.id);
    await subscriber.reconcileEpic(childId);

    expect(clickup.create).toHaveBeenCalledTimes(2);
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it.each([
    ['multiple_owned_children', 'multiple'] as const,
    ['ownership_scan_incomplete', 'incomplete'] as const,
  ])('requires attention for unknown create verification: %s', async (expectedCode, mode) => {
    clickup.create.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );
    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    if (mode === 'multiple') {
      for (const suffix of ['a', 'b']) {
        clickup.remotes.set(`ambiguous-${suffix}`, {
          remoteTaskId: `ambiguous-${suffix}`,
          remoteKey: `AMBIGUOUS-${suffix}`,
          parentRemoteTaskId: unknown.parentRemoteTaskId,
          workAreaRemoteId: unknown.workAreaRemoteId,
          ownershipToken: unknown.ownershipToken,
          title: 'Child',
          description: 'Description',
        });
      }
    } else {
      clickup.listOwned.mockResolvedValueOnce({ items: [], complete: false });
    }

    await subscriber.verifyManagedLink(unknown.id);

    expect(await managed()).toMatchObject({
      operationPhase: 'needs_attention',
      safeErrorCode: expectedCode,
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);
  });

  it.each(['active', 'removal'] as const)(
    'blocks %s recovery when an incomplete ownership scan has one match',
    async (recovery) => {
      clickup.create.mockRejectedValueOnce(
        new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
      );
      await subscriber.reconcileEpic(childId);
      const unknown = await managed();
      const match: ExternalSubtaskSnapshot = {
        remoteTaskId: 'partial-match',
        remoteKey: 'MATCH-1',
        parentRemoteTaskId: unknown.parentRemoteTaskId,
        workAreaRemoteId: unknown.workAreaRemoteId,
        ownershipToken: unknown.ownershipToken,
        title: 'Child',
        description: 'Description',
      };
      clickup.remotes.set(match.remoteTaskId, match);
      clickup.listOwned.mockResolvedValueOnce({ items: [match], complete: false });
      if (recovery === 'removal') {
        await storage.deleteEpic(childId);
      }
      const confirm = jest.spyOn(storage, 'confirmExternalManagedSubtaskLink');

      await expect(subscriber.verifyManagedLink(unknown.id)).resolves.toMatchObject({
        outcome: 'needs_attention',
        reason: 'ownership_scan_incomplete',
      });

      expect(await managed()).toMatchObject({
        operationPhase: 'needs_attention',
        safeErrorCode: 'ownership_scan_incomplete',
        remoteTaskId: null,
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(clickup.create).toHaveBeenCalledTimes(1);
      expect(clickup.update).not.toHaveBeenCalled();
      expect(clickup.delete).not.toHaveBeenCalled();
    },
  );

  it('keeps an unknown create unknown when its ownership scan fails for a reason that does not clear by itself', async () => {
    clickup.create.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );
    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    clickup.listOwned.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'authentication_failed'),
    );

    await subscriber.verifyManagedLink(unknown.id);

    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: 'provider_authentication_failed',
    });
    await expect(subscriber.retryManagedLink(unknown.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });

    // The first create may have reached the vendor, so a deleted child does not drop the row.
    await storage.deleteEpic(childId);
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET retry_at = NULL WHERE id = ?')
      .run(unknown.id);
    clickup.listOwned.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'authentication_failed'),
    );
    await subscriber.reconcileEpic(childId);

    expect(await managed()).toMatchObject({ id: unknown.id, operationPhase: 'outcome_unknown' });
    expect(clickup.create).toHaveBeenCalledTimes(1);
  });

  it('recovers dispatch admission and repairs a missing ordinary recognition link', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    sqlite.prepare('DELETE FROM external_task_links WHERE epic_id = ?').run(childId);
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = NULL WHERE id = ?',
      )
      .run('dispatch_admitted', row.id);

    await subscriber.reconcileEpic(childId);

    expect(clickup.create).toHaveBeenCalledTimes(1);
    expect(clickup.update).not.toHaveBeenCalled();
    expect(
      await storage.findRecognizedManagedSubtask(
        childId,
        'clickup',
        row.remoteScopeKey,
        row.remoteTaskId!,
      ),
    ).toMatchObject({ id: row.id, operationPhase: 'confirmed' });
  });

  it('verifies an unknown update exactly instead of dispatching it twice', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { title: 'Unknown update landed' }, child.version);
    clickup.update.mockImplementationOnce(async (_credentials, _context, input) => {
      clickup.calls.push('clickup:update');
      const current = clickup.remotes.get(input.remoteTaskId)!;
      clickup.remotes.set(input.remoteTaskId, { ...current, title: input.title! });
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });

    await subscriber.reconcileEpic(childId);
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET retry_at = NULL WHERE id = ?')
      .run(row.id);
    await subscriber.reconcileEpic(childId);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(await managed()).toMatchObject({
      operationPhase: 'confirmed',
      confirmedVersion: child.version + 1,
    });
  });

  it('manual Verify confirms the aliased projection with ClickUp canonical Markdown', async () => {
    await subscriber.reconcileEpic(childId);
    const child = await storage.getEpic(childId);
    await storage.updateEpic(
      childId,
      {
        description:
          '### Context\n- Rationale: use devchain_get_prompt at /home/project-owner/subscriber-project/README.md',
      },
      child.version,
    );
    clickup.update.mockImplementationOnce(async (_credentials, _context, input) => {
      clickup.calls.push('clickup:update');
      expect(input.description).toBe(
        '### Context\n- Rationale: use devchain_get_prompt at {project:Subscriber project}/README.md',
      );
      const current = clickup.remotes.get(input.remoteTaskId)!;
      clickup.remotes.set(input.remoteTaskId, {
        ...current,
        description:
          '### Context\n*   Rationale: use devchain\\_get\\_prompt at {project:Subscriber project}/README.md',
      });
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });

    await subscriber.reconcileEpic(childId);
    const unknown = await managed();
    expect(unknown.operationPhase).toBe('outcome_unknown');

    await subscriber.verifyManagedLink(unknown.id);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect(await managed()).toMatchObject({
      operationPhase: 'confirmed',
      safeErrorCode: null,
    });
  });

  it('verifies an update before retrying when local confirmation fails after dispatch', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { title: 'Confirmed remotely only' }, child.version);
    jest
      .spyOn(storage, 'confirmExternalManagedSubtaskLink')
      .mockRejectedValueOnce(new Error('local confirmation failed'));

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: 'retry', reason: 'post_dispatch_local_failure' }),
      ]),
    );
    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      remoteTaskId: row.remoteTaskId,
    });
    await expect(subscriber.retryManagedLink(row.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });

    await subscriber.verifyManagedLink(row.id);

    expect(clickup.update).toHaveBeenCalledTimes(1);
    expect((await managed()).operationPhase).toBe('confirmed');
  });

  it('re-fences a confirmed projection after credential generation changes only with exact proof', async () => {
    await subscriber.reconcileEpic(childId);
    const before = await managed();
    const replacement = await storage.replaceIntegrationConnection(
      {
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'replacement-token' },
      },
      async () => undefined,
    );

    await subscriber.reconcileProvider('clickup');

    expect(await managed()).toMatchObject({
      id: before.id,
      connectionGeneration: replacement.generation,
      operationPhase: 'confirmed',
    });
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('leaves a remote create unconfirmed when the stored fence changes during dispatch', async () => {
    const create = clickup.create.getMockImplementation()!;
    clickup.create.mockImplementationOnce(async (credentials, context, input) => {
      const snapshot: ExternalSubtaskSnapshot = await create(credentials, context, input);
      const row = await managed();
      await storage.updateExternalManagedSubtaskLink(row.id, {
        connectionGeneration: row.connectionGeneration + 1,
      });
      return snapshot;
    });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry' }),
    ]);
    expect(await managed()).toMatchObject({
      operationPhase: 'dispatch_admitted',
      remoteTaskId: null,
      confirmedVersion: null,
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);
    await expect(
      storage.listExternalTaskLinksByRemoteTask('clickup', 'clickup-child-1'),
    ).resolves.toEqual([]);
  });

  it('refuses dispatch proof when the stored fence changes after the vendor read', async () => {
    clickup.create.mockRejectedValueOnce(
      new ExternalProviderError('clickup', 'timeout', { dispatched: true }),
    );
    await subscriber.reconcileEpic(childId);
    const original = await managed();
    const transition = storage.transitionExternalManagedSubtaskLink.bind(storage);
    jest
      .spyOn(storage, 'transitionExternalManagedSubtaskLink')
      .mockImplementation(async (id, event, fields) => {
        if (event.type === 'verification_proved_dispatch_safe') {
          await storage.updateExternalManagedSubtaskLink(id, {
            connectionGeneration: original.connectionGeneration + 1,
          });
        }
        return transition(id, event, fields);
      });

    await expect(subscriber.verifyManagedLink(original.id)).resolves.toMatchObject({
      outcome: 'retry',
    });

    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: 'provider_timeout',
      connectionGeneration: original.connectionGeneration + 1,
    });
    expect(clickup.create).toHaveBeenCalledTimes(1);
  });

  it('keeps a blocking reason through credential refresh, desired changes, and failed or interrupted verification', async () => {
    await subscriber.reconcileEpic(childId);
    const original = await managed();
    const replacement = await storage.replaceIntegrationConnection(
      { provider: 'clickup', credentials: { provider: 'clickup', token: 'replacement-token' } },
      async () => undefined,
    );
    const blockingReason = 'ownership_scan_incomplete';
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ? WHERE id = ?',
      )
      .run('outcome_unknown', blockingReason, original.id);
    const child = await storage.getEpic(childId);
    const edited = await storage.updateEpic(childId, { title: 'New desired title' }, child.version);
    const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
    const read = readExact.getMockImplementation()!;
    readExact
      .mockImplementationOnce(read)
      .mockRejectedValueOnce(new ExternalProviderError('clickup', 'permission_denied'));

    await subscriber.reconcileEpic(childId);

    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: blockingReason,
      connectionGeneration: replacement.generation,
      desiredVersion: edited.version,
    });

    readExact.mockImplementationOnce(async (...args) => {
      const snapshot = await read(...args);
      await storage.updateIntegrationConnectionSyncSetting('clickup', false);
      return snapshot;
    });
    await expect(subscriber.verifyManagedLink(original.id)).resolves.toMatchObject({
      outcome: 'retry',
      reason: 'connection_changed_during_verification',
    });
    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: blockingReason,
    });
    expect(clickup.update).not.toHaveBeenCalled();
  });

  it('keeps an unknown outcome on its generation when the re-fence read fails permanently', async () => {
    await subscriber.reconcileEpic(childId);
    const before = await managed();
    await storage.replaceIntegrationConnection(
      {
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'replacement-token' },
      },
      async () => undefined,
    );
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ? WHERE id = ?',
      )
      .run('outcome_unknown', 'provider_timeout', before.id);
    const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
    readExact.mockClear();
    readExact.mockRejectedValueOnce(new ExternalProviderError('clickup', 'permission_denied'));

    await subscriber.reconcileEpic(childId);

    expect(readExact).toHaveBeenCalledTimes(1);
    expect(clickup.update).not.toHaveBeenCalled();
    expect(await managed()).toMatchObject({
      operationPhase: 'outcome_unknown',
      connectionGeneration: before.connectionGeneration,
    });
  });

  it('blocks writes when the ownership marker disappears', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    clickup.remotes.set(row.remoteTaskId!, {
      ...clickup.remotes.get(row.remoteTaskId!)!,
      ownershipToken: null,
    });
    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { title: 'Must not dispatch' }, child.version);

    await subscriber.reconcileEpic(childId);

    expect(clickup.update).not.toHaveBeenCalled();
    expect(await managed()).toMatchObject({
      operationPhase: 'needs_attention',
      safeErrorCode: 'ownership_marker_missing',
    });
  });

  it('converges an unknown delete and a linked-root cascade through exact absence', async () => {
    await subscriber.reconcileEpic(childId);
    clickup.delete.mockImplementationOnce(async (_credentials, _context, proof) => {
      clickup.calls.push('clickup:delete');
      clickup.remotes.delete(proof.remoteTaskId);
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });
    await storage.deleteEpic(parentId);

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry' }),
    ]);
    const unknown = await managed();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET retry_at = NULL WHERE id = ?')
      .run(unknown.id);
    await subscriber.reconcileEpic(childId);

    expect(clickup.delete).toHaveBeenCalledTimes(1);
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it('verifies exact absence before retrying when local cleanup fails after delete', async () => {
    await subscriber.reconcileEpic(childId);
    const row = await managed();
    await storage.deleteEpic(childId);
    jest
      .spyOn(storage, 'removeExternalManagedSubtaskLink')
      .mockRejectedValueOnce(new Error('local cleanup failed'));

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry', reason: 'post_dispatch_local_failure' }),
    ]);
    expect((await managed()).operationPhase).toBe('outcome_unknown');
    await expect(subscriber.retryManagedLink(row.id)).rejects.toMatchObject({
      details: { reason: 'verification_required' },
    });

    await subscriber.verifyManagedLink(row.id);

    expect(clickup.delete).toHaveBeenCalledTimes(1);
    expect(await storage.listExternalManagedSubtaskLinksByProvider('clickup')).toEqual([]);
  });

  it('refuses exact-absence proof when the stored fence changes during Verify', async () => {
    await subscriber.reconcileEpic(childId);
    const original = await managed();
    const recognitionLinks = await storage.listExternalTaskLinksForEpic(childId);
    expect(recognitionLinks).toEqual([
      expect.objectContaining({ remoteTaskId: original.remoteTaskId }),
    ]);

    const child = await storage.getEpic(childId);
    await storage.updateEpic(childId, { parentId: null }, child.version);
    clickup.delete.mockImplementationOnce(async (_credentials, _context, proof) => {
      clickup.remotes.delete(proof.remoteTaskId);
      throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
    });
    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry' }),
    ]);
    expect(await managed()).toMatchObject({ operationPhase: 'outcome_unknown' });

    const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
    let storedAtProof: ExternalManagedSubtaskLink | undefined;
    readExact.mockImplementationOnce(async (_credentials, _context, remoteTaskId: string) => {
      storedAtProof = await storage.updateExternalManagedSubtaskLink(original.id, {
        connectionGeneration: original.connectionGeneration + 1,
      });
      return clickup.remotes.get(remoteTaskId) ?? null;
    });

    await expect(subscriber.verifyManagedLink(original.id)).resolves.toMatchObject({
      outcome: 'retry',
      reason: 'connection_changed_during_verification',
    });
    expect(await managed()).toEqual(storedAtProof);
    expect(await storage.listExternalTaskLinksForEpic(childId)).toEqual(recognitionLinks);
    expect(await storage.getIntegrationConnectionById(original.connectionIdSnapshot)).toMatchObject(
      {
        generation: original.connectionGeneration,
      },
    );
    expect(clickup.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps credential replacement outside the final fenced removal', async () => {
    await subscriber.reconcileEpic(childId);
    await storage.deleteEpic(childId);
    const remove = storage.removeExternalManagedSubtaskLink.bind(storage);
    jest
      .spyOn(storage, 'removeExternalManagedSubtaskLink')
      .mockImplementationOnce(async (id, observedFence, removalEvent) => {
        await expect(
          providerGate.run({ projectId, provider: 'clickup' }, () =>
            storage.replaceIntegrationConnection(
              {
                provider: 'clickup',
                credentials: { provider: 'clickup', token: 'replacement-token' },
                acknowledgeOrphanRisk: true,
              },
              async () => undefined,
            ),
          ),
        ).rejects.toMatchObject({ details: { reason: 'operation_in_progress' } });
        return remove(id, observedFence, removalEvent);
      });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'deleted' }),
    ]);
    expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([]);
  });

  it('keeps a delete unknown for retry when the gate is busy after dispatch', async () => {
    await subscriber.reconcileEpic(childId);
    await storage.deleteEpic(childId);
    let release!: () => void;
    let held: Promise<unknown> | undefined;
    const remove = clickup.delete.getMockImplementation()!;
    clickup.delete.mockImplementationOnce(async (...args) => {
      const deleted = await remove(...args);
      held = providerGate.run(
        { projectId, provider: 'clickup' },
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      return deleted;
    });

    await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
      expect.objectContaining({ outcome: 'retry', reason: 'provider_operation_busy' }),
    ]);
    release();
    await held;
    const [unknown] = await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId);
    expect(unknown).toMatchObject({
      operationPhase: 'outcome_unknown',
      safeErrorCode: 'provider_operation_busy',
      tombstoneState: 'local_deleted',
    });
    expect(unknown.retryAt).not.toBeNull();

    await expect(subscriber.verifyManagedLink(unknown.id)).resolves.toMatchObject({
      outcome: 'deleted',
    });
    expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([]);
    expect(clickup.delete).toHaveBeenCalledTimes(1);
  });

  describe('settings-only fence revalidation', () => {
    const scope = () => ({ projectId, provider: 'clickup' as const });

    beforeEach(async () => {
      await subscriber.reconcileEpic(childId);
    });

    async function changeParent(parent: string | null) {
      const child = await storage.getEpic(childId);
      await storage.updateEpic(childId, { parentId: parent }, child.version);
    }

    async function loseDeleteReply(tombstone: 'move_out' | 'local_deleted' = 'move_out') {
      if (tombstone === 'local_deleted') {
        await storage.deleteEpic(childId);
      } else {
        await changeParent(null);
      }
      const remove = clickup.delete.getMockImplementation()!;
      clickup.delete.mockImplementationOnce(async (...args) => {
        await remove(...args);
        throw new ExternalProviderError('clickup', 'timeout', { dispatched: true });
      });
      await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
        expect.objectContaining({ outcome: 'retry' }),
      ]);
      const unknown = await managed();
      expect(unknown).toMatchObject({
        operationPhase: 'outcome_unknown',
        tombstoneState: tombstone,
      });
      expect(clickup.remotes.has(unknown.remoteTaskId!)).toBe(false);
      return unknown;
    }

    async function pauseAndResume(row: ExternalManagedSubtaskLink) {
      await storage.updateIntegrationConnectionSyncSetting(scope(), false);
      const resumed = await storage.updateIntegrationConnectionSyncSetting(scope(), true);
      expect(resumed).toMatchObject({
        id: row.connectionIdSnapshot,
        generation: row.connectionGeneration,
      });
      expect(resumed.syncSettingRevision).toBeGreaterThan(row.syncSettingRevision);
      return resumed;
    }

    it.each(['move_out', 'local_deleted'] as const)(
      'settles an unknown %s after pause and resume on exact absence',
      async (tombstone) => {
        const unknown = await loseDeleteReply(tombstone);
        await pauseAndResume(unknown);
        if (tombstone === 'move_out') {
          await changeParent(parentId);
        }
        const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
        readExact.mockClear();
        const transition = storage.transitionExternalManagedSubtaskLink.bind(storage);
        jest
          .spyOn(storage, 'transitionExternalManagedSubtaskLink')
          .mockImplementation(async (id, event, fields) => {
            if (event.type === 'settings_fence_refreshed') {
              expect(providerGate.isHeld(scope())).toBe(true);
            }
            return transition(id, event, fields);
          });

        await expect(
          subscriber.verifyManagedLink(unknown.id, unknown.connectionIdSnapshot),
        ).resolves.toMatchObject({ outcome: 'deleted' });

        expect(readExact).toHaveBeenCalledTimes(2);
        expect(clickup.delete).toHaveBeenCalledTimes(1);
        const projections = await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId);
        if (tombstone === 'move_out') {
          expect(projections).toEqual([
            expect.objectContaining({
              parentEpicIdSnapshot: parentId,
              operationPhase: 'confirmed',
            }),
          ]);
          expect(clickup.calls).toEqual(['clickup:create', 'clickup:delete', 'clickup:create']);
        } else {
          expect(projections).toEqual([]);
          expect(clickup.calls).toEqual(['clickup:create', 'clickup:delete']);
        }
      },
    );

    it.each(['connection ID', 'credential generation'] as const)(
      'keeps an absent unknown removal on the old fence after changing the %s',
      async (changed) => {
        const original = await managed();
        if (changed === 'connection ID') {
          await storage.disconnectIntegrationConnection(scope());
        }
        const connection = await storage.replaceIntegrationConnection(
          {
            ...scope(),
            credentials: { provider: 'clickup', token: 'replacement-token' },
            subtaskSyncEnabled: true,
          },
          async () => undefined,
        );
        if (changed === 'connection ID') {
          await storage.setEpicExternalTaskLink(parentId, {
            connectionId: connection.id,
            connectionGeneration: connection.generation,
            provider: 'clickup',
            remoteScopeKey: original.remoteScopeKey,
            remoteTaskId: original.parentRemoteTaskId,
            sourceSnapshot: { workAreaId: original.workAreaRemoteId },
          });
        }
        sqlite
          .prepare(
            `UPDATE external_managed_subtask_links
          SET operation_phase = 'outcome_unknown', tombstone_state = 'move_out' WHERE id = ?`,
          )
          .run(original.id);
        clickup.remotes.delete(original.remoteTaskId!);

        await expect(subscriber.verifyManagedLink(original.id)).resolves.toMatchObject({
          outcome: 'needs_attention',
          reason: 'connection_generation_changed',
        });

        expect(await managed()).toMatchObject({
          id: original.id,
          tombstoneState: 'move_out',
          connectionIdSnapshot: original.connectionIdSnapshot,
          connectionGeneration: original.connectionGeneration,
          syncSettingRevision: original.syncSettingRevision,
        });
        expect(clickup.calls).toEqual(['clickup:create']);
      },
    );

    it('keeps an acknowledged orphan at its stored revision without contacting the vendor', async () => {
      const unknown = await loseDeleteReply();
      const orphan = await storage.transitionExternalManagedSubtaskLink(unknown.id, {
        type: 'orphan_risk_acknowledged',
      });
      await pauseAndResume(orphan);
      const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
      readExact.mockClear();

      await subscriber.reconcileEpic(childId);
      await expect(subscriber.verifyManagedLink(unknown.id)).rejects.toMatchObject({
        details: { reason: 'orphan_risk' },
      });

      expect(await managed()).toEqual(orphan);
      expect(readExact).not.toHaveBeenCalled();
      expect(clickup.delete).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['outcome_unknown', 'active'],
      ['pre_dispatch', 'move_out'],
      ['confirmed', 'move_out'],
      ['needs_attention', 'move_out'],
    ] as const)('stops absent %s / %s before verification', async (phase, tombstone) => {
      const row = await managed();
      sqlite
        .prepare(
          `UPDATE external_managed_subtask_links SET operation_phase = ?, tombstone_state = ? WHERE id = ?`,
        )
        .run(phase, tombstone, row.id);
      clickup.remotes.delete(row.remoteTaskId!);
      await pauseAndResume(row);

      await expect(subscriber.reconcileEpic(childId)).resolves.toEqual([
        expect.objectContaining({
          outcome: 'needs_attention',
          reason: 'connection_generation_changed',
        }),
      ]);
      expect(await managed()).toMatchObject({
        id: row.id,
        tombstoneState: tombstone,
        syncSettingRevision: row.syncSettingRevision,
      });
      expect(clickup.calls).toEqual(['clickup:create']);
      if (phase === 'needs_attention') {
        await expect(subscriber.verifyManagedLink(row.id)).resolves.toMatchObject({
          outcome: 'deleted',
        });
      }
    });

    it('leaves the exact read outside the gate and defers when the commit gate is busy', async () => {
      const unknown = await loseDeleteReply();
      await pauseAndResume(unknown);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const competing: Array<Promise<unknown>> = [];
      const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
      readExact.mockImplementationOnce(async () => {
        competing.push(providerGate.run(scope(), () => held).catch((error: unknown) => error));
        return null;
      });

      try {
        await expect(subscriber.verifyManagedLink(unknown.id)).resolves.toMatchObject({
          outcome: 'retry',
          reason: 'connection_fence_verification_pending',
        });
      } finally {
        release();
        expect(await Promise.all(competing)).toEqual([undefined]);
      }
      expect(await managed()).toMatchObject({
        operationPhase: 'outcome_unknown',
        syncSettingRevision: unknown.syncSettingRevision,
      });
      expect(clickup.delete).toHaveBeenCalledTimes(1);
    });

    it('keeps the stored revision when credentials are replaced before the refresh commit', async () => {
      const unknown = await loseDeleteReply();
      await pauseAndResume(unknown);
      const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
      readExact.mockImplementationOnce(() => {
        const run = providerGate.run.bind(providerGate);
        jest.spyOn(providerGate, 'run').mockImplementationOnce(async (gateScope, operation) => {
          await run(scope(), () =>
            storage.replaceIntegrationConnection(
              {
                ...scope(),
                credentials: { provider: 'clickup', token: 'replacement-token' },
                acknowledgeOrphanRisk: true,
              },
              async () => undefined,
            ),
          );
          return run(gateScope, operation);
        });
        return null;
      });

      await expect(subscriber.verifyManagedLink(unknown.id)).resolves.toMatchObject({
        outcome: 'needs_attention',
      });

      expect(await managed()).toMatchObject({
        operationPhase: 'outcome_unknown',
        tombstoneState: 'orphan_risk',
        connectionGeneration: unknown.connectionGeneration,
        syncSettingRevision: unknown.syncSettingRevision,
      });
      expect(clickup.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('durable reconciliation after manual removal', () => {
    const followUpName = 'integration.managed_subtask.removed';

    beforeEach(async () => {
      subscriber.onModuleInit();
      await subscriber.reconcileEpic(childId);
    });

    function followUps() {
      return sqlite
        .prepare(
          `
        SELECT events.payload_json AS payload, event_handlers.status AS status
        FROM events JOIN event_handlers ON event_handlers.event_id = events.id
        WHERE events.name = ?
      `,
        )
        .all(followUpName);
    }

    async function moveChild(destination: string | null) {
      const child = await storage.getEpic(childId);
      await storage.updateEpic(
        childId,
        { parentId: destination },
        child.version,
        (current, previous) => ({
          id: randomUUID(),
          name: 'epic.updated',
          payload: {
            epicId: current.id,
            projectId: current.projectId,
            parentId: current.parentId ?? null,
            version: current.version,
            epicTitle: current.title,
            changes: { parentId: { previous: previous.parentId ?? null, current: destination } },
          },
          requestId: null,
          publishedAt: new Date().toISOString(),
        }),
      );
    }

    async function linkToClickUp(epicId: string, remoteTaskId: string) {
      const connection = (await storage.getIntegrationConnection({
        projectId,
        provider: 'clickup',
      }))!;
      return storage.setEpicExternalTaskLink(epicId, {
        connectionId: connection.id,
        connectionGeneration: connection.generation,
        provider: 'clickup',
        remoteScopeKey: 'workspace-clickup',
        remoteTaskId,
        sourceSnapshot: { workAreaId: 'list-clickup' },
      });
    }

    async function denyRemoval(destination: string | null) {
      const row = await managed();
      await moveChild(destination);
      const readExact = clickup.adapter.subtaskSync!.readExact as jest.Mock;
      readExact.mockRejectedValueOnce(new ExternalProviderError('clickup', 'permission_denied'));
      expect(await dispatcher.dispatchAvailable()).toBe(1);
      expect(await managed()).toMatchObject({ id: row.id, operationPhase: 'needs_attention' });
      return row;
    }

    async function otherLinkedParent() {
      const parent = await storage.createEpic({
        projectId,
        statusId,
        title: 'New parent',
        description: null,
        data: null,
        tags: [],
      });
      await linkToClickUp(parent.id, 'other-remote-parent');
      return parent.id;
    }

    function nextLockAttempt() {
      return new Promise<string>((resolve) => {
        const run = projectionLock.run.bind(projectionLock);
        jest.spyOn(projectionLock, 'run').mockImplementationOnce((id, operation) => {
          const queued = run(id, operation);
          resolve(id);
          return queued;
        });
      });
    }

    async function expectReplacement(destination: string) {
      expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([
        expect.objectContaining({ parentEpicIdSnapshot: destination, operationPhase: 'confirmed' }),
      ]);
      expect(clickup.calls).toEqual(['clickup:create', 'clickup:delete', 'clickup:create']);
      expect(clickup.remotes.size).toBe(1);
    }

    it.each(['retryManagedLink', 'verifyManagedLink'] as const)(
      '%s replaces a projection on the new parent using the authorized connection',
      async (action) => {
        const destination = await otherLinkedParent();
        const old = await denyRemoval(destination);
        const jiraConnection = await storage.replaceIntegrationConnection(
          {
            projectId,
            provider: 'jira',
            credentials: {
              provider: 'jira',
              siteUrl: 'https://acme.atlassian.net',
              email: 'user@example.com',
              token: 'test-token',
            },
            subtaskSyncEnabled: true,
          },
          async () => undefined,
        );
        await storage.createExternalTaskLink({
          epicId: destination,
          connectionId: jiraConnection.id,
          provider: 'jira',
          remoteScopeKey: 'acme.atlassian.net',
          remoteTaskId: 'ENG-1',
          sourceSnapshot: { workAreaId: 'board-jira' },
        });

        await expect(subscriber[action](old.id, old.connectionIdSnapshot)).resolves.toMatchObject({
          outcome: 'deleted',
        });
        await dispatcher.dispatchAvailable();

        await expectReplacement(destination);
        expect(jira.create).not.toHaveBeenCalled();
        expect(followUps()).toEqual([
          {
            payload: JSON.stringify({
              epicId: childId,
              provider: 'clickup',
              connectionId: old.connectionIdSnapshot,
            }),
            status: 'delivered',
          },
        ]);
      },
    );

    it('replaces a projection when the child returns during the in-flight manual delete', async () => {
      const old = await denyRemoval(null);
      let entered!: () => void;
      let release!: () => void;
      const deleting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const remove = clickup.delete.getMockImplementation()!;
      clickup.delete.mockImplementationOnce(async (...args) => {
        entered();
        await blocked;
        return remove(...args);
      });
      const recovery = subscriber.retryManagedLink(old.id, old.connectionIdSnapshot);
      await deleting;
      await moveChild(parentId);
      const queued = nextLockAttempt();
      const delivery = dispatcher.dispatchAvailable();
      await queued;
      release();

      await expect(recovery).resolves.toMatchObject({ outcome: 'deleted' });
      await delivery;
      await dispatcher.dispatchAvailable();
      await expectReplacement(parentId);
      expect(followUps()).toEqual([expect.objectContaining({ status: 'delivered' })]);
    });

    it('waits for the old projection lock when the dispatcher claims the follow-up immediately', async () => {
      const destination = await otherLinkedParent();
      const old = await denyRemoval(destination);
      let entered!: () => void;
      let release!: () => void;
      const committed = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      events.publish.mockImplementationOnce(async () => {
        entered();
        await blocked;
        return null;
      });
      const recovery = subscriber.retryManagedLink(old.id, old.connectionIdSnapshot);
      await committed;
      const queued = nextLockAttempt();
      const delivery = dispatcher.dispatchAvailable();
      try {
        expect(await queued).toBe(old.id);
        expect(clickup.calls).toEqual(['clickup:create', 'clickup:delete']);
      } finally {
        release();
      }
      await expect(recovery).resolves.toMatchObject({ outcome: 'deleted' });
      await expect(delivery).resolves.toBe(1);
      await expectReplacement(destination);
    });

    it.each(['parent unlink', 'ordinary child link'] as const)(
      'honors an explicit %s while an epic delivery is waiting on a released row',
      async (release) => {
        const row = await managed();
        await moveChild(parentId);
        const pending = await projectionLock.run(row.id, async () => {
          const queued = nextLockAttempt();
          const delivery = dispatcher.dispatchAvailable();
          await queued;
          if (release === 'parent unlink') {
            await storage.deleteExternalTaskLink(parentId, row.parentSourceLinkIdSnapshot);
          } else {
            await linkToClickUp(childId, 'ordinary-remote-task');
          }
          return { delivery };
        });
        await expect(pending.delivery).resolves.toBe(1);
        expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([]);
        expect(followUps()).toEqual([]);
        expect(clickup.calls).toEqual(['clickup:create']);
      },
    );

    it('replaces a projection in an ordinary move delivery without recording a manual follow-up', async () => {
      const destination = await otherLinkedParent();
      await moveChild(destination);

      expect(await dispatcher.dispatchAvailable()).toBe(1);

      await expectReplacement(destination);
      expect(followUps()).toEqual([]);
    });

    it('resumes after restart and retries a transient create without failing the committed manual action', async () => {
      const destination = await otherLinkedParent();
      const old = await denyRemoval(destination);
      jest
        .spyOn(subscriber, 'reconcileEpic')
        .mockRejectedValueOnce(new Error('immediate pass failed'));

      const module = await Test.createTestingModule({
        controllers: [ManagedSubtaskSyncController],
        providers: [
          {
            provide: ManagedSubtaskSyncHealthService,
            useValue: new ManagedSubtaskSyncHealthService(storage, subscriber),
          },
        ],
      })
        .overrideGuard(IntegrationAdmissionGuard)
        .useValue({ canActivate: () => true })
        .compile();
      const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
        logger: false,
      });
      try {
        await app.init();
        const response = await app.inject({
          method: 'POST',
          url: `/api/integrations/connections/clickup/managed-subtasks/${old.id}/retry?projectId=${projectId}`,
          payload: {},
        });
        expect(response.statusCode).toBe(201);
        expect(response.json()).toMatchObject({ outcome: 'deleted' });
      } finally {
        await app.close();
      }
      expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([]);
      expect(followUps()).toEqual([expect.objectContaining({ status: 'pending' })]);

      subscriber.onModuleDestroy();
      startInstance();
      subscriber.onModuleInit();
      jest.useFakeTimers();
      try {
        await providerGate.run({ projectId, provider: 'clickup' }, () =>
          dispatcher.dispatchAvailable(),
        );
        expect(followUps()).toEqual([expect.objectContaining({ status: 'retry' })]);
        expect(clickup.calls).toEqual(['clickup:create', 'clickup:delete']);

        jest.setSystemTime(Date.now() + 31_000);
        expect(await dispatcher.dispatchAvailable()).toBe(1);
      } finally {
        jest.useRealTimers();
      }
      await expectReplacement(destination);
      expect(followUps()).toEqual([expect.objectContaining({ status: 'delivered' })]);
    });

    it('commits the manual removal and its delivery atomically', async () => {
      const old = await denyRemoval(null);
      sqlite.exec(`CREATE TEMP TRIGGER reject_removal_event BEFORE INSERT ON events
        WHEN NEW.name = '${followUpName}' BEGIN SELECT RAISE(ABORT, 'follow-up insert failed'); END;`);

      await expect(
        subscriber.retryManagedLink(old.id, old.connectionIdSnapshot),
      ).resolves.toMatchObject({ outcome: 'retry' });

      expect(await managed()).toMatchObject({ id: old.id, operationPhase: 'outcome_unknown' });
      expect(await storage.listExternalTaskLinksForEpic(childId)).toEqual([
        expect.objectContaining({ remoteTaskId: old.remoteTaskId }),
      ]);
      expect(followUps()).toEqual([]);
    });

    it('removes a projection from legacy credentials without a follow-up event', async () => {
      const old = await denyRemoval(null);
      sqlite
        .prepare('UPDATE integration_connections SET project_id = NULL WHERE id = ?')
        .run(old.connectionIdSnapshot);

      await expect(
        subscriber.retryManagedLink(old.id, old.connectionIdSnapshot),
      ).resolves.toMatchObject({ outcome: 'deleted' });

      expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(childId)).toEqual([]);
      expect(followUps()).toEqual([]);
    });
  });
});

// Layer: backend integration with the real durable store and dispatcher, so a
// lost child or an acknowledged-but-unfinished delivery is observable.
describe('ExternalSubtaskSyncSubscriber direct-child enumeration after a link change', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let dispatcher: DurableEventDispatcherService;
  let vendor: FakeProvider;
  let secretDirectory: string;
  let projectId: string;
  let statusId: string;

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.pragma('foreign_keys = ON');
    secretDirectory = mkdtempSync(join(os.tmpdir(), 'devchain-child-enumeration-'));
    const registry = new DurableEventRegistryService();
    const store = new CommittedEventStore(database.db, registry);
    storage = new LocalStorageService(
      database.db,
      new IntegrationCredentialCipher({ secretDirectory, machineIdentity: 'children:test' }),
      store,
    );
    vendor = fakeProvider('clickup');
    new ExternalSubtaskSyncSubscriber(
      storage,
      {
        publish: jest.fn().mockResolvedValue(null),
        registerDurableSubscriber: (subscriber: DurableEventSubscriber) =>
          registry.register(subscriber),
      } as unknown as EventsService,
      new ExternalTaskProviderRegistry([vendor.adapter]),
      new ProviderOperationGate(),
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
    ).onModuleInit();
    dispatcher = new DurableEventDispatcherService(store, registry);

    const project = await storage.createProject({
      name: 'Children project',
      rootPath: '/home/project-owner/children-project',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
    statusId = (await storage.listStatuses(project.id)).items[0]!.id;
  });

  afterEach(() => {
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  function epic(title: string, parentId: string | null = null) {
    return storage.createEpic({
      projectId,
      statusId,
      title,
      description: null,
      parentId,
      data: null,
      tags: [],
    });
  }

  function pendingDeliveries(): number {
    return (
      sqlite
        .prepare(`SELECT COUNT(*) AS n FROM event_handlers WHERE status != 'delivered'`)
        .get() as { n: number }
    ).n;
  }

  it('projects the surviving child when a sibling is deleted after the child-id read', async () => {
    const parent = await epic('Parent');
    const [first, second] = [await epic('First', parent.id), await epic('Second', parent.id)];
    const [deleted, survivor] = [first, second].sort((a, b) => a.id.localeCompare(b.id));
    const connection = await storage.replaceIntegrationConnection(
      {
        projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'clickup-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    await storage.setEpicExternalTaskLink(
      parent.id,
      {
        connectionId: connection.id,
        connectionGeneration: connection.generation,
        provider: 'clickup',
        remoteScopeKey: 'workspace-clickup',
        remoteTaskId: 'clickup-parent',
        sourceSnapshot: { workAreaId: 'list-clickup', workAreaName: 'ClickUp List' },
      },
      (link) => ({
        id: randomUUID(),
        name: 'epic.external_link.changed',
        payload: { epicId: parent.id, projectId, linkId: link.id, change: 'set' },
        requestId: null,
        publishedAt: new Date().toISOString(),
      }),
    );
    const readIds = storage.listDirectChildEpicIds.bind(storage);
    jest.spyOn(storage, 'listDirectChildEpicIds').mockImplementationOnce(async (parentId) => {
      const ids = await readIds(parentId);
      await storage.deleteEpic(deleted.id);
      return ids;
    });

    await dispatcher.dispatchAvailable();

    expect(vendor.calls).toEqual(['clickup:create']);
    const rows = await storage.listExternalManagedSubtaskLinksByProvider('clickup');
    expect(rows).toEqual([
      expect.objectContaining({ epicIdSnapshot: survivor.id, operationPhase: 'confirmed' }),
    ]);
    expect(pendingDeliveries()).toBe(0);
  });

  it('reads every direct child id in one unpaged statement, ordered by id', async () => {
    const parent = await epic('Parent');
    const children = [await epic('A', parent.id), await epic('B', parent.id)];
    await epic('Other child', (await epic('Other parent')).id);
    await epic('Unrelated');
    const prepare = jest.spyOn(sqlite, 'prepare');

    const ids = await storage.listDirectChildEpicIds(parent.id);

    expect(ids).toEqual(children.map((child) => child.id).sort());
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]![0]).not.toMatch(/\b(limit|offset)\b/i);
    prepare.mockRestore();
    await expect(storage.listDirectChildEpicIds(randomUUID())).resolves.toEqual([]);
  });
});

// Layer: backend integration with the real durable store and dispatcher: the
// fence must hold for a link-change delivery that runs after a site replacement.
describe('ExternalSubtaskSyncSubscriber Jira site fence', () => {
  const SITE_A = 'acme.atlassian.net';
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let dispatcher: DurableEventDispatcherService;
  let jira: FakeProvider;
  let subscriber: ExternalSubtaskSyncSubscriber;
  let providerGate: ProviderOperationGate;
  let secretDirectory: string;
  let projectId: string;
  let statusId: string;
  let connection: IntegrationConnection;
  let parentId: string;

  function jiraCredentials(site: string, token = 'jira-token'): IntegrationCredentials {
    return { provider: 'jira', siteUrl: `https://${site}`, email: 'user@example.com', token };
  }

  function replaceConnection(credentials: IntegrationCredentials) {
    return storage.replaceIntegrationConnection(
      { projectId, provider: 'jira', credentials, subtaskSyncEnabled: true },
      async () => undefined,
    );
  }

  function epic(title: string, parent: string | null = null) {
    return storage.createEpic({
      projectId,
      statusId,
      title,
      description: null,
      parentId: parent,
      data: null,
      tags: [],
    });
  }

  /** Links the parent to a site-A issue; the durable link-change delivery stays pending. */
  async function linkParentOnSiteA() {
    await storage.setEpicExternalTaskLink(
      parentId,
      {
        connectionId: connection.id,
        connectionGeneration: connection.generation,
        provider: 'jira',
        remoteScopeKey: SITE_A,
        remoteTaskId: 'ENG-1',
        sourceSnapshot: { remoteKey: 'ENG-1', workAreaId: 'board-jira', workAreaName: 'ENG' },
      },
      (link) => ({
        id: randomUUID(),
        name: 'epic.external_link.changed',
        payload: { epicId: parentId, projectId, linkId: link.id, change: 'set' },
        requestId: null,
        publishedAt: new Date().toISOString(),
      }),
    );
  }

  /** Every vendor request, reads included. */
  function jiraRequests(): number {
    const capability = jira.adapter.subtaskSync!;
    return [
      capability.create,
      capability.update,
      capability.delete,
      capability.readExact,
      capability.listOwnedDirectChildren,
      capability.assertOwned,
    ].reduce((total, fn) => total + (fn as jest.Mock).mock.calls.length, 0);
  }

  function pendingDeliveries(): number {
    return (
      sqlite
        .prepare(`SELECT COUNT(*) AS n FROM event_handlers WHERE status != 'delivered'`)
        .get() as { n: number }
    ).n;
  }

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    sqlite.pragma('foreign_keys = ON');
    secretDirectory = mkdtempSync(join(os.tmpdir(), 'devchain-jira-site-fence-'));
    const registry = new DurableEventRegistryService();
    const store = new CommittedEventStore(database.db, registry);
    storage = new LocalStorageService(
      database.db,
      new IntegrationCredentialCipher({ secretDirectory, machineIdentity: 'jira-site:test' }),
      store,
    );
    jira = fakeProvider('jira');
    providerGate = new ProviderOperationGate();
    subscriber = new ExternalSubtaskSyncSubscriber(
      storage,
      {
        publish: jest.fn().mockResolvedValue(null),
        registerDurableSubscriber: (subscriber: DurableEventSubscriber) =>
          registry.register(subscriber),
      } as unknown as EventsService,
      new ExternalTaskProviderRegistry([jira.adapter]),
      providerGate,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
    );
    subscriber.onModuleInit();
    dispatcher = new DurableEventDispatcherService(store, registry);

    const project = await storage.createProject({
      name: 'Jira site project',
      rootPath: '/home/project-owner/jira-site-project',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
    statusId = (await storage.listStatuses(project.id)).items[0]!.id;
    connection = await replaceConnection(jiraCredentials(SITE_A));
    parentId = (await epic('Parent')).id;
  });

  afterEach(() => {
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  it('sends nothing to a replacement site and stops the projection', async () => {
    const child = await epic('Child', parentId);
    await linkParentOnSiteA();
    const replacement = await replaceConnection(jiraCredentials('beta.atlassian.net'));
    expect(replacement).toMatchObject({ id: connection.id });
    const admissions = jest.spyOn(providerGate, 'run');

    await dispatcher.dispatchAvailable();

    expect(admissions).not.toHaveBeenCalled();
    expect(jiraRequests()).toBe(0);
    expect(await storage.listExternalManagedSubtaskLinksForEpicSnapshot(child.id)).toEqual([
      expect.objectContaining({
        operationPhase: 'needs_attention',
        safeErrorCode: REMOTE_SCOPE_MISMATCH,
        tombstoneState: 'active',
        retryAt: null,
      }),
    ]);
    expect(pendingDeliveries()).toBe(0);
  });

  it('leaves a row already stopped for a replacement site unchanged on a later pass', async () => {
    const child = await epic('Child', parentId);
    await linkParentOnSiteA();
    await replaceConnection(jiraCredentials('beta.atlassian.net'));
    await dispatcher.dispatchAvailable();
    const [stopped] = await storage.listExternalManagedSubtaskLinksForEpicSnapshot(child.id);
    expect(stopped).toMatchObject({ safeErrorCode: REMOTE_SCOPE_MISMATCH });
    const transitions = jest.spyOn(storage, 'transitionExternalManagedSubtaskLink');

    await expect(subscriber.reconcileEpic(child.id)).resolves.toEqual([
      expect.objectContaining({ outcome: 'needs_attention', reason: REMOTE_SCOPE_MISMATCH }),
    ]);

    expect(
      transitions.mock.calls.filter(([, event]) => event.type === 'remote_scope_mismatch'),
    ).toEqual([]);
    expect(await storage.getExternalManagedSubtaskLink(stopped.id)).toEqual(stopped);
    expect(jiraRequests()).toBe(0);
  });

  it('still refuses Retry after an incomplete ownership scan once the site is replaced and restored', async () => {
    const child = await epic('Child', parentId);
    jira.create.mockRejectedValueOnce(
      new ExternalProviderError('jira', 'timeout', { dispatched: true }),
    );
    await linkParentOnSiteA();
    await dispatcher.dispatchAvailable();
    const [unknown] = await storage.listExternalManagedSubtaskLinksForEpicSnapshot(child.id);
    expect(unknown).toMatchObject({ operationPhase: 'outcome_unknown' });
    jira.listOwned.mockResolvedValueOnce({ items: [], complete: false });
    await subscriber.verifyManagedLink(unknown!.id);

    await replaceConnection(jiraCredentials('beta.atlassian.net'));
    await subscriber.reconcileEpic(child.id);
    await replaceConnection(jiraCredentials(SITE_A));
    await subscriber.reconcileEpic(child.id);

    expect(await storage.getExternalManagedSubtaskLink(unknown!.id)).toMatchObject({
      operationPhase: 'needs_attention',
      safeErrorCode: 'ownership_scan_incomplete',
    });
    await expect(subscriber.retryManagedLink(unknown!.id)).rejects.toMatchObject({
      details: { reason: 'ownership_scan_incomplete' },
    });
    expect(jira.create).toHaveBeenCalledTimes(1);
  });

  // `during removal` replaces the site right after the removal tombstone is
  // written, so only the final read fence sees site B.
  it.each([
    ['edited', 'before the reconcile'],
    ['moved out', 'before the reconcile'],
    ['moved out', 'during removal'],
    ['deleted', 'during removal'],
  ] as const)(
    'keeps a confirmed subtask and its tombstone on its site when the child is %s and the site is replaced %s',
    async (change, replaced) => {
      const child = await epic('Child', parentId);
      await linkParentOnSiteA();
      await dispatcher.dispatchAvailable();
      const [confirmed] = await storage.listExternalManagedSubtaskLinksForEpicSnapshot(child.id);
      expect(confirmed).toMatchObject({ operationPhase: 'confirmed', tombstoneState: 'active' });
      const requests = jiraRequests();
      if (replaced === 'before the reconcile') {
        await replaceConnection(jiraCredentials('beta.atlassian.net'));
      } else {
        const transition = storage.transitionExternalManagedSubtaskLink.bind(storage);
        jest
          .spyOn(storage, 'transitionExternalManagedSubtaskLink')
          .mockImplementation(async (id, event, fields) => {
            const updated = await transition(id, event, fields);
            if (event.type === 'removal_tombstoned') {
              await replaceConnection(jiraCredentials('beta.atlassian.net'));
            }
            return updated;
          });
      }
      const current = await storage.getEpic(child.id);
      if (change === 'edited') {
        await storage.updateEpic(child.id, { title: 'Must stay local' }, current.version);
      } else if (change === 'moved out') {
        await storage.updateEpic(child.id, { parentId: null }, current.version);
      } else {
        await storage.deleteEpic(child.id);
      }

      await subscriber.reconcileEpic(child.id);

      expect(jiraRequests()).toBe(requests);
      expect(jira.remotes.get(confirmed!.remoteTaskId!)).toMatchObject({ title: 'Child' });
      expect(await storage.getExternalManagedSubtaskLink(confirmed!.id)).toMatchObject({
        operationPhase: 'needs_attention',
        safeErrorCode: REMOTE_SCOPE_MISMATCH,
        retryAt: null,
        tombstoneState: 'active',
        tombstonedAt: null,
      });
    },
  );
});
