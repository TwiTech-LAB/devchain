import { createTestDatabase } from '../../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { ConflictError } from '../../../common/errors/error-types';
import type {
  CreateExternalManagedSubtaskLink,
  Epic,
  ExternalManagedSubtaskLink,
  ExternalTaskLink,
  IntegrationConnection,
} from '../models/domain.models';
import { CommittedEventStore } from '../../events/services/committed-event.store';
import { DurableEventRegistryService } from '../../events/services/durable-event-registry.service';
import { IntegrationCredentialCipher } from './integration-credential-cipher';
import { LocalStorageService } from './local-storage.service';

// Layer: backend integration. The ownership snapshots, cascade behavior,
// recognition join, and atomic multi-table transitions require real SQLite.
describe('LocalStorageService managed subtasks', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let storage: LocalStorageService;
  let secretDirectory: string;
  let connection: IntegrationConnection;
  let parent: Epic;
  let child: Epic;
  let parentSource: ExternalTaskLink;

  beforeEach(async () => {
    sqlite = createTestDatabase().sqlite;
    db = drizzle(sqlite);
    sqlite.pragma('foreign_keys = ON');
    const registry = new DurableEventRegistryService();
    registry.register({
      deliveryKey: 'managed-subtask-sync',
      eventNames: ['integration.connection.updated'],
      handle: async () => undefined,
    });
    secretDirectory = mkdtempSync(join(tmpdir(), 'devchain-managed-subtask-'));
    storage = new LocalStorageService(
      db,
      new IntegrationCredentialCipher({
        secretDirectory,
        machineIdentity: 'managed-subtask-test:test-user',
      }),
      new CommittedEventStore(db, registry),
    );
    const project = await storage.createProject({
      name: 'Managed subtasks',
      rootPath: '/tmp/managed-subtasks',
      description: null,
      isTemplate: false,
    });
    const statusId = (await storage.listStatuses(project.id)).items[0]!.id;
    parent = await storage.createEpic({
      projectId: project.id,
      statusId,
      title: 'Parent',
      description: null,
      data: null,
      tags: [],
    });
    child = await storage.createEpic({
      projectId: project.id,
      statusId,
      title: 'Child',
      parentId: parent.id,
      description: null,
      data: null,
      tags: [],
    });
    connection = await storage.replaceIntegrationConnection(
      {
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'test-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    parentSource = await storage.createExternalTaskLink({
      epicId: parent.id,
      connectionId: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-1',
      remoteTaskId: 'parent-task',
      sourceSnapshot: {
        remoteKey: 'PARENT-1',
        workAreaId: 'list-1',
      },
    });
  });

  afterEach(() => {
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
  });

  function projectionInput(
    overrides: Partial<CreateExternalManagedSubtaskLink> = {},
  ): CreateExternalManagedSubtaskLink {
    return {
      epicId: child.id,
      epicIdSnapshot: child.id,
      parentEpicIdSnapshot: parent.id,
      parentSourceLinkIdSnapshot: parentSource.id,
      connectionIdSnapshot: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-1',
      workAreaRemoteId: 'list-1',
      parentRemoteTaskId: 'parent-task',
      connectionGeneration: connection.generation,
      syncSettingRevision: connection.syncSettingRevision,
      ownershipToken: 'ownership-token-1',
      desiredVersion: child.version,
      desiredFingerprint: 'desired-fingerprint-1',
      ...overrides,
    };
  }

  async function createProjection(
    overrides: Partial<CreateExternalManagedSubtaskLink> = {},
  ): Promise<ExternalManagedSubtaskLink> {
    return storage.createExternalManagedSubtaskLink(projectionInput(overrides));
  }

  it('defaults settings off, preserves omission, and increments revision only on transitions', async () => {
    const jira = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'first-token',
        },
      },
      async () => undefined,
    );
    expect(jira).toMatchObject({ subtaskSyncEnabled: false, syncSettingRevision: 1 });

    const preserved = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'second-token',
        },
      },
      async () => undefined,
    );
    expect(preserved).toMatchObject({
      generation: 2,
      subtaskSyncEnabled: false,
      syncSettingRevision: 1,
    });

    const enabled = await storage.replaceIntegrationConnection(
      {
        provider: 'jira',
        credentials: {
          provider: 'jira',
          siteUrl: 'https://acme.atlassian.net',
          email: 'user@example.com',
          token: 'third-token',
        },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    expect(enabled).toMatchObject({
      generation: 3,
      subtaskSyncEnabled: true,
      syncSettingRevision: 2,
    });
  });

  it('atomically persists a credential-free settings fact and pending delivery', async () => {
    const rawCredentialBefore = sqlite
      .prepare('SELECT credential_ciphertext FROM integration_connections WHERE id = ?')
      .get(connection.id);
    const eventId = randomUUID();

    const updated = await storage.updateIntegrationConnectionSyncSetting(
      'clickup',
      false,
      (current, previous) => ({
        id: eventId,
        name: 'integration.connection.updated',
        payload: {
          connectionId: current.id,
          projectId: current.projectId!,
          provider: current.provider,
          previousGeneration: previous.generation,
          generation: current.generation,
          previousSubtaskSyncEnabled: previous.subtaskSyncEnabled,
          subtaskSyncEnabled: current.subtaskSyncEnabled,
          previousSyncSettingRevision: previous.syncSettingRevision,
          syncSettingRevision: current.syncSettingRevision,
          createdAt: current.createdAt,
          updatedAt: current.updatedAt,
        },
        requestId: null,
        publishedAt: new Date().toISOString(),
      }),
    );

    expect(updated).toMatchObject({
      generation: connection.generation,
      subtaskSyncEnabled: false,
      syncSettingRevision: connection.syncSettingRevision + 1,
    });
    expect(
      sqlite
        .prepare('SELECT credential_ciphertext FROM integration_connections WHERE id = ?')
        .get(connection.id),
    ).toEqual(rawCredentialBefore);
    expect(
      sqlite
        .prepare('SELECT status, delivery_key FROM event_handlers WHERE event_id = ?')
        .get(eventId),
    ).toEqual({ status: 'pending', delivery_key: 'managed-subtask-sync' });
  });

  it('rolls back credential and setting replacement when factual append fails after verification', async () => {
    const before = await storage.getIntegrationConnection('clickup');
    const credentialsBefore = await storage.getIntegrationConnectionCredentials('clickup');
    sqlite
      .prepare(
        `INSERT INTO events (id, name, payload_json, request_id, published_at)
         VALUES ('duplicate-connection-event', 'integration.connection.updated', '{}', NULL, ?)`,
      )
      .run(new Date().toISOString());
    let verified = false;

    await expect(
      storage.replaceIntegrationConnection(
        {
          provider: 'clickup',
          credentials: { provider: 'clickup', token: 'must-roll-back' },
          subtaskSyncEnabled: false,
        },
        async () => {
          verified = true;
        },
        (current, previous) => {
          expect(verified).toBe(true);
          return {
            id: 'duplicate-connection-event',
            name: 'integration.connection.updated',
            payload: {
              connectionId: current.id,
              projectId: current.projectId!,
              provider: current.provider,
              previousGeneration: previous!.generation,
              generation: current.generation,
              previousSubtaskSyncEnabled: previous!.subtaskSyncEnabled,
              subtaskSyncEnabled: current.subtaskSyncEnabled,
              previousSyncSettingRevision: previous!.syncSettingRevision,
              syncSettingRevision: current.syncSettingRevision,
              createdAt: current.createdAt,
              updatedAt: current.updatedAt,
            },
            requestId: null,
            publishedAt: new Date().toISOString(),
          };
        },
      ),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    expect(verified).toBe(true);
    expect(await storage.getIntegrationConnection('clickup')).toEqual(before);
    expect(await storage.getIntegrationConnectionCredentials('clickup')).toEqual(credentialsBefore);
  });

  it('keeps immutable ownership and parent proof after root cascade deletion', async () => {
    const managed = await createProjection();

    await storage.deleteEpic(parent.id);

    expect(await storage.getExternalManagedSubtaskLink(managed.id)).toMatchObject({
      epicId: null,
      epicIdSnapshot: child.id,
      parentEpicIdSnapshot: parent.id,
      parentSourceLinkIdSnapshot: parentSource.id,
      connectionIdSnapshot: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-1',
      workAreaRemoteId: 'list-1',
      parentRemoteTaskId: 'parent-task',
      ownershipToken: 'ownership-token-1',
    });
  });

  it('rejects a managed projection fenced to another project connection', async () => {
    const otherProject = await storage.createProject({
      name: 'Mismatched connection project',
      rootPath: '/tmp/mismatched-managed-connection',
      description: null,
      isTemplate: false,
    });
    const otherConnection = await storage.replaceIntegrationConnection(
      {
        projectId: otherProject.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'other-project-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );

    await expect(
      createProjection({
        connectionIdSnapshot: otherConnection.id,
        connectionGeneration: otherConnection.generation,
        syncSettingRevision: otherConnection.syncSettingRevision,
      }),
    ).rejects.toThrow('Managed subtask connection fence does not match current state.');
  });

  it('enforces one projection per Epic and parent source snapshot', async () => {
    await createProjection();

    await expect(createProjection({ ownershipToken: 'other-token' })).rejects.toMatchObject<
      Partial<ConflictError>
    >({
      code: 'conflict',
      details: { epicIdSnapshot: child.id, parentSourceLinkIdSnapshot: parentSource.id },
    });
  });

  it('persists only metadata from a plain update', async () => {
    const managed = await createProjection();
    const rawState = { operationPhase: 'confirmed', safeErrorCode: 'provider_timeout' } as const;
    void (() => {
      storage.updateExternalManagedSubtaskLink(managed.id, {
        // @ts-expect-error Raw state must go through a transition.
        operationPhase: 'confirmed',
      });
      storage.updateExternalManagedSubtaskLink(managed.id, {
        remoteKey: 'example-key',
        // @ts-expect-error Adding metadata does not make a state field writable.
        operationPhase: 'confirmed',
      });
    });

    // A structurally wider variable can still reach the runtime allowlist.
    const mixed = { remoteKey: ' example-key ', ...rawState };
    await expect(
      storage.updateExternalManagedSubtaskLink(managed.id, mixed),
    ).resolves.toMatchObject({
      remoteKey: 'example-key',
      operationPhase: 'pre_dispatch',
      safeErrorCode: null,
    });
  });

  it('accepts only bounded error codes in managed state', async () => {
    const managed = await createProjection();

    await expect(
      storage.transitionExternalManagedSubtaskLink(managed.id, {
        type: 'pre_dispatch_deferred',
        reason: 'token=plaintext-secret',
        retryable: true,
        retryAt: null,
      }),
    ).rejects.toThrow('bounded error code');
    await expect(
      storage.transitionExternalManagedSubtaskLink(managed.id, {
        type: 'pre_dispatch_deferred',
        reason: 'provider_timeout',
        retryable: true,
        retryAt: null,
      }),
    ).resolves.toMatchObject({ safeErrorCode: 'provider_timeout' });
  });

  it('refuses proof on a changed connection fence without writing state or metadata', async () => {
    const projection = await createProjection();
    const admitted = await storage.transitionExternalManagedSubtaskLink(
      projection.id,
      { type: 'dispatch_admitted', operation: 'create' },
      { remoteKey: ' pending-key ' },
    );
    expect(admitted).toMatchObject({
      operationPhase: 'dispatch_admitted',
      remoteKey: 'pending-key',
    });

    const current = await storage.transitionExternalManagedSubtaskLink(
      projection.id,
      { type: 'connection_fence_refreshed' },
      { connectionGeneration: admitted.connectionGeneration + 1 },
    );
    await expect(
      storage.transitionExternalManagedSubtaskLink(
        projection.id,
        { type: 'verification_proved_dispatch_safe', observedFence: admitted },
        { remoteTaskId: 'unproved-task', remoteKey: null },
      ),
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'connection_generation_changed' },
    });
    await expect(storage.getExternalManagedSubtaskLink(projection.id)).resolves.toEqual(current);

    await expect(
      storage.transitionExternalManagedSubtaskLink(
        projection.id,
        { type: 'verification_proved_dispatch_safe', observedFence: current },
        { connectionGeneration: current.connectionGeneration + 1 },
      ),
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'connection_generation_changed' },
    });
    await expect(storage.getExternalManagedSubtaskLink(projection.id)).resolves.toEqual(current);
  });

  it.each([
    ['pre-dispatch state', 'pre_dispatch', {}, 'confirmation_not_available'],
    ['needs-attention state', 'needs_attention', {}, 'confirmation_not_available'],
    [
      'stale connection ID',
      'dispatch_admitted',
      { connectionIdSnapshot: 'old-id' },
      'connection_generation_changed',
    ],
    [
      'stale generation',
      'outcome_unknown',
      { connectionGeneration: 0 },
      'connection_generation_changed',
    ],
  ] as const)(
    'refuses confirmation with %s before writing either row',
    async (_, phase, fenceOverride, reason) => {
      const managed = await createProjection();
      sqlite
        .prepare(
          'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ? WHERE id = ?',
        )
        .run(phase, 'ownership_scan_incomplete', managed.id);
      const before = await storage.getExternalManagedSubtaskLink(managed.id);

      await expect(
        storage.confirmExternalManagedSubtaskLink({
          managedLinkId: managed.id,
          observedFence: { ...managed, ...fenceOverride },
          remoteTaskId: 'unproved-task',
          remoteKey: 'UNPROVED-1',
          confirmedVersion: child.version,
          confirmedFingerprint: 'unproved-fingerprint',
          sourceSnapshot: {
            ownershipToken: managed.ownershipToken,
            parentRemoteTaskId: managed.parentRemoteTaskId,
            workAreaRemoteId: managed.workAreaRemoteId,
          },
        }),
      ).rejects.toMatchObject({ code: 'conflict', details: { event: 'confirmed', reason } });
      await expect(storage.getExternalManagedSubtaskLink(managed.id)).resolves.toEqual(before);
      await expect(
        storage.listExternalTaskLinksByRemoteTask('clickup', 'unproved-task'),
      ).resolves.toEqual([]);
    },
  );

  it('recognizes only an exact confirmed managed tuple and leaves imports unmanaged', async () => {
    const managed = await createProjection();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('dispatch_admitted', managed.id);
    await storage.createExternalTaskLink({
      epicId: child.id,
      connectionId: connection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-1',
      remoteTaskId: 'imported-task',
      sourceSnapshot: { remoteKey: 'IMPORTED-1', workAreaId: 'list-1' },
    });
    await expect(
      storage.findRecognizedManagedSubtask(child.id, 'clickup', 'workspace-1', 'imported-task'),
    ).resolves.toBeNull();

    await expect(
      storage.confirmExternalManagedSubtaskLink({
        managedLinkId: managed.id,
        observedFence: managed,
        remoteTaskId: 'managed-task',
        remoteKey: 'MANAGED-1',
        confirmedVersion: child.version,
        confirmedFingerprint: 'confirmed-fingerprint-1',
        sourceSnapshot: {
          ownershipToken: 'wrong-token',
          parentRemoteTaskId: 'parent-task',
          workAreaRemoteId: 'list-1',
        },
      }),
    ).rejects.toMatchObject<Partial<ConflictError>>({ details: { reason: 'ownership_mismatch' } });

    const confirmed = await storage.confirmExternalManagedSubtaskLink({
      managedLinkId: managed.id,
      observedFence: managed,
      remoteTaskId: 'managed-task',
      remoteKey: 'MANAGED-1',
      confirmedVersion: child.version,
      confirmedFingerprint: 'confirmed-fingerprint-1',
      sourceSnapshot: {
        ownershipToken: 'ownership-token-1',
        parentRemoteTaskId: 'parent-task',
        workAreaRemoteId: 'list-1',
        remoteKey: 'MANAGED-1',
      },
    });
    expect(confirmed.managedLink).toMatchObject({
      operationPhase: 'confirmed',
      remoteTaskId: 'managed-task',
    });
    await expect(
      storage.findRecognizedManagedSubtask(child.id, 'clickup', 'workspace-1', 'managed-task'),
    ).resolves.toMatchObject({ id: managed.id });
  });

  it('scopes managed confirmation to its local project when another project links the same child', async () => {
    const managed = await createProjection();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('dispatch_admitted', managed.id);

    // Project B independently links the same remote child identity; that
    // link must neither block A's managed confirmation nor be reused by it.
    const otherProject = await storage.createProject({
      name: 'Other managed project',
      rootPath: '/tmp/other-managed-project',
      description: null,
      isTemplate: false,
    });
    const otherStatusId = (await storage.listStatuses(otherProject.id)).items[0]!.id;
    const otherEpic = await storage.createEpic({
      projectId: otherProject.id,
      statusId: otherStatusId,
      title: 'Other project child',
      description: null,
      data: null,
      tags: [],
    });
    const otherConnection = await storage.replaceIntegrationConnection(
      {
        projectId: otherProject.id,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'other-project-token' },
      },
      async () => undefined,
    );
    const otherLink = await storage.createExternalTaskLink({
      epicId: otherEpic.id,
      connectionId: otherConnection.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-1',
      remoteTaskId: 'managed-task',
      sourceSnapshot: { remoteKey: 'MANAGED-1', workAreaId: 'list-1' },
    });

    const confirmed = await storage.confirmExternalManagedSubtaskLink({
      managedLinkId: managed.id,
      observedFence: managed,
      remoteTaskId: 'managed-task',
      remoteKey: 'MANAGED-1',
      confirmedVersion: child.version,
      confirmedFingerprint: 'confirmed-fingerprint-1',
      sourceSnapshot: {
        ownershipToken: 'ownership-token-1',
        parentRemoteTaskId: 'parent-task',
        workAreaRemoteId: 'list-1',
      },
    });
    expect(confirmed.externalTaskLink).toMatchObject({
      id: expect.not.stringMatching(otherLink.id),
      epicId: child.id,
      projectId: child.projectId,
      remoteTaskId: 'managed-task',
    });

    // Both projects keep their own ordinary link for the same remote child.
    const links = await storage.listExternalTaskLinksByRemoteTask('clickup', 'managed-task');
    expect(links).toHaveLength(2);
    expect(new Set(links.map((link) => link.projectId))).toEqual(
      new Set([child.projectId, otherProject.id]),
    );

    // A same-project ordinary link to a different Epic still conflicts.
    const sibling = await storage.createEpic({
      projectId: child.projectId,
      statusId: (await storage.listStatuses(child.projectId)).items[0]!.id,
      title: 'Sibling child',
      parentId: parent.id,
      description: null,
      data: null,
      tags: [],
    });
    const siblingManaged = await createProjection({
      epicId: sibling.id,
      epicIdSnapshot: sibling.id,
      ownershipToken: 'ownership-token-2',
      desiredVersion: sibling.version,
    });
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('outcome_unknown', siblingManaged.id);
    await expect(
      storage.confirmExternalManagedSubtaskLink({
        managedLinkId: siblingManaged.id,
        observedFence: siblingManaged,
        remoteTaskId: 'managed-task',
        remoteKey: 'MANAGED-1',
        confirmedVersion: sibling.version,
        confirmedFingerprint: 'confirmed-fingerprint-2',
        sourceSnapshot: {
          ownershipToken: 'ownership-token-2',
          parentRemoteTaskId: 'parent-task',
          workAreaRemoteId: 'list-1',
        },
      }),
    ).rejects.toMatchObject<Partial<ConflictError>>({ details: { linkedEpicId: child.id } });
  });

  it('rolls back managed confirmation when ordinary recognition insertion fails', async () => {
    const managed = await createProjection();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('dispatch_admitted', managed.id);
    sqlite.exec(`
      CREATE TRIGGER fail_managed_recognition_insert
      BEFORE INSERT ON external_task_links
      WHEN NEW.remote_task_id = 'managed-task'
      BEGIN SELECT RAISE(ABORT, 'recognition insert failed'); END;
    `);

    await expect(
      storage.confirmExternalManagedSubtaskLink({
        managedLinkId: managed.id,
        observedFence: managed,
        remoteTaskId: 'managed-task',
        remoteKey: 'MANAGED-1',
        confirmedVersion: child.version,
        confirmedFingerprint: 'confirmed-fingerprint-1',
        sourceSnapshot: {
          ownershipToken: 'ownership-token-1',
          parentRemoteTaskId: 'parent-task',
          workAreaRemoteId: 'list-1',
        },
      }),
    ).rejects.toThrow('recognition insert failed');
    expect(await storage.getExternalManagedSubtaskLink(managed.id)).toMatchObject({
      operationPhase: 'dispatch_admitted',
      remoteTaskId: null,
      confirmedVersion: null,
    });
  });

  it('atomically preserves an actual confirmed fingerprint distinct from desired state', async () => {
    const managed = await createProjection();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('dispatch_admitted', managed.id);
    const confirmed = await storage.confirmExternalManagedSubtaskLink({
      managedLinkId: managed.id,
      observedFence: managed,
      remoteTaskId: 'adopted-task',
      remoteKey: 'ADOPTED-1',
      confirmedVersion: child.version,
      confirmedFingerprint: 'actual-remote-fingerprint',
      sourceSnapshot: {
        ownershipToken: 'ownership-token-1',
        parentRemoteTaskId: 'parent-task',
        workAreaRemoteId: 'list-1',
        title: 'Remote title',
        description: 'Remote description',
      },
    });

    expect(confirmed.managedLink).toMatchObject({
      desiredFingerprint: 'desired-fingerprint-1',
      confirmedFingerprint: 'actual-remote-fingerprint',
      operationPhase: 'confirmed',
      remoteTaskId: 'adopted-task',
    });
    expect(confirmed.externalTaskLink.sourceSnapshot).toMatchObject({
      title: 'Remote title',
      description: 'Remote description',
      managedProjectionId: managed.id,
      ownershipToken: 'ownership-token-1',
    });
  });

  it('removes exact recognition and managed state atomically, accepting a cascaded link', async () => {
    const managed = await createProjection();
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('dispatch_admitted', managed.id);
    await storage.confirmExternalManagedSubtaskLink({
      managedLinkId: managed.id,
      observedFence: managed,
      remoteTaskId: 'managed-task',
      remoteKey: 'MANAGED-1',
      confirmedVersion: child.version,
      confirmedFingerprint: 'confirmed-fingerprint-1',
      sourceSnapshot: {
        ownershipToken: 'ownership-token-1',
        parentRemoteTaskId: 'parent-task',
        workAreaRemoteId: 'list-1',
      },
    });
    await storage.deleteEpic(child.id);

    await expect(storage.removeExternalManagedSubtaskLink(managed.id)).resolves.toBe(true);
    await expect(storage.removeExternalManagedSubtaskLink(managed.id)).resolves.toBe(false);
  });

  it('scopes replacement and disconnect orphan-risk acknowledgement to the exact connection', async () => {
    const managed = await createProjection();
    sqlite
      .prepare(
        'UPDATE external_managed_subtask_links SET operation_phase = ?, safe_error_code = ? WHERE id = ?',
      )
      .run('dispatch_admitted', 'ownership_scan_incomplete', managed.id);
    const projectB = await storage.createProject({
      name: 'Other managed subtasks',
      rootPath: '/tmp/other-managed-subtasks',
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
        credentials: { provider: 'clickup', token: 'other-token' },
        subtaskSyncEnabled: true,
      },
      async () => undefined,
    );
    const parentSourceB = await storage.createExternalTaskLink({
      epicId: parentB.id,
      connectionId: connectionB.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-2',
      remoteTaskId: 'parent-task-2',
      sourceSnapshot: { remoteKey: 'PARENT-2', workAreaId: 'list-2' },
    });
    const managedB = await storage.createExternalManagedSubtaskLink({
      epicId: childB.id,
      epicIdSnapshot: childB.id,
      parentEpicIdSnapshot: parentB.id,
      parentSourceLinkIdSnapshot: parentSourceB.id,
      connectionIdSnapshot: connectionB.id,
      provider: 'clickup',
      remoteScopeKey: 'workspace-2',
      workAreaRemoteId: 'list-2',
      parentRemoteTaskId: 'parent-task-2',
      connectionGeneration: connectionB.generation,
      syncSettingRevision: connectionB.syncSettingRevision,
      ownershipToken: 'ownership-token-2',
      desiredVersion: childB.version,
      desiredFingerprint: 'desired-fingerprint-2',
    });
    sqlite
      .prepare('UPDATE external_managed_subtask_links SET operation_phase = ? WHERE id = ?')
      .run('outcome_unknown', managedB.id);

    await expect(
      storage.listExternalManagedSubtaskLinksByConnection(connection.id),
    ).resolves.toEqual([expect.objectContaining({ id: managed.id })]);
    await expect(
      storage.listExternalManagedSubtaskLinksByConnection(connectionB.id),
    ).resolves.toEqual([expect.objectContaining({ id: managedB.id })]);

    await expect(
      storage.replaceIntegrationConnection(
        {
          projectId: parent.projectId,
          provider: 'clickup',
          credentials: { provider: 'clickup', token: 'replacement-token' },
        },
        async () => undefined,
      ),
    ).rejects.toMatchObject<Partial<ConflictError>>({
      details: {
        connectionId: connection.id,
        reason: 'orphan_risk_ack_required',
        affectedCount: 1,
      },
    });
    expect(
      (
        await storage.getIntegrationConnection({
          projectId: parent.projectId,
          provider: 'clickup',
        })
      )?.generation,
    ).toBe(connection.generation);

    connection = await storage.replaceIntegrationConnection(
      {
        projectId: parent.projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'replacement-token' },
        acknowledgeOrphanRisk: true,
      },
      async () => undefined,
    );
    const acknowledged = await storage.getExternalManagedSubtaskLink(managed.id);
    expect(acknowledged).toMatchObject({
      tombstoneState: 'orphan_risk',
      safeErrorCode: 'ownership_scan_incomplete',
    });

    sqlite.exec(`
      CREATE TRIGGER fail_duplicate_orphan_acknowledgement
      BEFORE UPDATE ON external_managed_subtask_links
      WHEN OLD.tombstone_state = 'orphan_risk'
      BEGIN SELECT RAISE(ABORT, 'projection was already acknowledged'); END;
    `);
    connection = await storage.replaceIntegrationConnection(
      {
        projectId: parent.projectId,
        provider: 'clickup',
        credentials: { provider: 'clickup', token: 'second-replacement-token' },
        acknowledgeOrphanRisk: true,
      },
      async () => undefined,
    );
    await expect(storage.getExternalManagedSubtaskLink(managed.id)).resolves.toEqual(acknowledged);
    sqlite.exec('DROP TRIGGER fail_duplicate_orphan_acknowledgement');
    expect(await storage.getExternalManagedSubtaskLink(managedB.id)).toMatchObject({
      connectionIdSnapshot: connectionB.id,
      tombstoneState: 'active',
      safeErrorCode: null,
      operationPhase: 'outcome_unknown',
    });

    await expect(
      storage.disconnectIntegrationConnection({ connectionId: connectionB.id }),
    ).rejects.toMatchObject<Partial<ConflictError>>({
      details: { connectionId: connectionB.id, reason: 'orphan_risk_ack_required' },
    });
    await expect(
      storage.disconnectIntegrationConnection({ connectionId: connectionB.id }, undefined, {
        acknowledgeOrphanRisk: true,
      }),
    ).resolves.toBe(true);
    await expect(storage.getIntegrationConnectionById(connection.id)).resolves.toMatchObject({
      projectId: parent.projectId,
      provider: 'clickup',
    });

    sqlite
      .prepare('UPDATE integration_connections SET project_id = NULL WHERE id = ?')
      .run(connection.id);
    sqlite
      .prepare(
        `UPDATE external_managed_subtask_links
                SET operation_phase = ?, tombstone_state = 'active', tombstoned_at = NULL, safe_error_code = ?
                WHERE id = ?`,
      )
      .run('outcome_unknown', 'parent_mismatch', managed.id);
    await expect(
      storage.disconnectUnassignedIntegrationConnection(connection.id),
    ).rejects.toMatchObject<Partial<ConflictError>>({
      details: { connectionId: connection.id, reason: 'orphan_risk_ack_required' },
    });
    await expect(
      storage.disconnectUnassignedIntegrationConnection(connection.id, undefined, {
        acknowledgeOrphanRisk: true,
      }),
    ).resolves.toBe(true);
    expect(await storage.getExternalManagedSubtaskLink(managed.id)).toMatchObject({
      tombstoneState: 'orphan_risk',
      safeErrorCode: 'parent_mismatch',
    });
    await expect(storage.getIntegrationConnectionById(connection.id)).resolves.toBeNull();
  });
});
