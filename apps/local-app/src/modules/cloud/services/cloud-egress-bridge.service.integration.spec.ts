import { createTestDatabase } from '../../../common/test/test-database.helper';
import { ensureProvider, replicaSeeder } from '../../remotes/replica/__fixtures__/replica-seed';
// Backend integration: real SQLite is the cheapest reliable proof of this persisted contract.
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { CloudEgressBridgeService } from './cloud-egress-bridge.service';
import { CloudSessionManagerService } from './cloud-session-manager.service';
import { EgressQueueService } from './egress-queue.service';
import { EventMapperService } from './event-mapper.service';
import { ProjectEgressConfigService } from './project-egress-config.service';
import { NotificationRecipientResolverService } from './notification-recipient-resolver.service';
import { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import { GUEST_SANDBOX_ROOT_PATH } from '../../guests/constants';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { SessionRowsModule } from '../../storage/sessions/session-rows.module';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';

const mockEventMetadata = new Map<unknown, { id: string }>();

jest.mock('../../events/services/events.service', () => {
  const actual = jest.requireActual<typeof import('../../events/services/events.service')>(
    '../../events/services/events.service',
  );
  return {
    ...actual,
    getEventMetadata: (payload: unknown) =>
      mockEventMetadata.get(payload) ?? actual.getEventMetadata(payload),
  };
});

const DEFAULT_ENABLED_KEY = 'cloud.egress.newProjectsDefaultEnabled';
const TS = '2026-07-31T00:00:00.000Z';
const TRACK_ID = 'track-1';

describe('CloudEgressBridgeService', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let module: TestingModule;
  let bridge: CloudEgressBridgeService;
  let events: EventsService;
  let cloudSession: jest.Mocked<CloudSessionManagerService>;
  let egressQueue: jest.Mocked<EgressQueueService>;
  let projectConfig: ProjectEgressConfigService;
  let workspaceMode: { getSnapshot: jest.Mock };
  let recipientResolver: { resolveProjectRecipientRoutingKids: jest.Mock };

  beforeEach(async () => {
    ({ sqlite, db } = createTestDatabase());
    upsertSetting(DEFAULT_ENABLED_KEY, true);
    insertProject('p1');

    cloudSession = {
      getStatus: jest.fn().mockReturnValue({
        connected: true,
        userId: 'user-1',
        identityServiceUrl: 'http://localhost:3002',
      }),
    } as unknown as jest.Mocked<CloudSessionManagerService>;

    egressQueue = {
      enqueue: jest.fn(),
    } as unknown as jest.Mocked<EgressQueueService>;

    projectConfig = new ProjectEgressConfigService(db);
    workspaceMode = {
      getSnapshot: jest
        .fn()
        .mockResolvedValue({ multiWorkspaceMode: false, failClosedPending: false }),
    };
    recipientResolver = {
      resolveProjectRecipientRoutingKids: jest.fn().mockResolvedValue([]),
    };

    module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot(), SessionRowsModule],
      providers: [
        ProjectWriteGate,
        CloudEgressBridgeService,
        EventMapperService,
        { provide: STORAGE_SERVICE, useValue: new LocalStorageService(db) },
        EventsService,
        {
          provide: EventLogService,
          useValue: { recordPublished: jest.fn().mockResolvedValue({ id: 'evt-published' }) },
        },
        { provide: CloudSessionManagerService, useValue: cloudSession },
        { provide: EgressQueueService, useValue: egressQueue },
        { provide: ProjectEgressConfigService, useValue: projectConfig },
        { provide: WorkspaceModeCoordinatorService, useValue: workspaceMode },
        { provide: NotificationRecipientResolverService, useValue: recipientResolver },
      ],
    })
      .overrideProvider(DB_CONNECTION)
      .useValue(db)
      .compile();
    module.get(ProjectWriteGate).bindStorage(module.get<LocalStorageService>(STORAGE_SERVICE));
    await module.init();
    bridge = module.get(CloudEgressBridgeService);
    events = module.get(EventsService);

    mockEventMetadata.clear();
  });

  afterEach(async () => {
    await module?.close();
    sqlite.close();
  });

  function insertProject(id: string, rootPath = `/tmp/${id}`): void {
    sqlite
      .prepare(
        `INSERT INTO projects
         (id, name, root_path, is_template, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
      .run(id, id, rootPath, TS, TS);
  }

  function upsertSetting(key: string, value: unknown): void {
    sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), key, JSON.stringify(value), TS, TS);
  }

  /** Session `s1` of agent `agent` in project `p1`. */
  function insertEndedSession(status: 'stopped' | 'failed', trackId?: string): void {
    const { insert, seedProfile, seedAgent } = replicaSeeder(sqlite);
    seedProfile('profile', 'p1', ensureProvider(sqlite, 'provider', 'codex', null));
    seedAgent('agent', 'p1', 'profile');
    if (trackId) {
      insert('tracks', {
        id: trackId,
        project_id: 'p1',
        name: 'Track',
        slug: 'track',
        branch: 'devchain/track',
        base_branch: 'main',
        base_sha: 'abc',
        status: 'active',
        created_at: TS,
        updated_at: TS,
      });
      sqlite.prepare('UPDATE agents SET track_id = ? WHERE id = ?').run(trackId, 'agent');
    }
    insert('sessions', {
      id: 's1',
      agent_id: 'agent',
      status,
      started_at: TS,
      ended_at: TS,
      created_at: TS,
      updated_at: TS,
    });
  }

  function withMetadata<T extends object>(payload: T, eventId: string): T {
    mockEventMetadata.set(payload, { id: eventId });
    return payload;
  }

  const trackEpic = { epicId: 'e1', projectId: 'p1', trackId: TRACK_ID };

  it.each([
    {
      name: 'epic.created',
      publish: () =>
        events.publish('epic.created', { ...trackEpic, title: 'Track', statusId: null }),
    },
    {
      name: 'epic.updated',
      publish: () =>
        events.publish('epic.updated', {
          ...trackEpic,
          parentId: null,
          version: 1,
          epicTitle: 'Track',
          changes: {},
        }),
    },
    {
      name: 'epic.deleted',
      publish: () => events.publish('epic.deleted', { ...trackEpic, title: 'Deleted' }),
    },
    {
      name: 'epic.comment.created',
      publish: () =>
        events.publish('epic.comment.created', {
          ...trackEpic,
          commentId: 'c1',
          parentId: null,
          authorName: 'Coder',
          content: 'Track comment',
        }),
    },
    {
      name: 'session.crashed',
      publish: () => {
        insertEndedSession('failed', TRACK_ID);
        sqlite.prepare("UPDATE tracks SET status = 'removing' WHERE id = ?").run(TRACK_ID);
        return events.publish('session.crashed', { sessionId: 's1', sessionName: 'Agent' });
      },
    },
    {
      name: 'session.stopped',
      publish: async () => {
        insertEndedSession('stopped', TRACK_ID);
        const eventId = await events.publish('session.stopped', {
          sessionId: 's1',
          source: 'team-management',
          reason: 'agent-deletion',
        });
        sqlite.prepare('DELETE FROM sessions WHERE id = ?').run('s1');
        sqlite.prepare('DELETE FROM agents WHERE id = ?').run('agent');
        return eventId;
      },
    },
  ])('forwards track $name to the phone queue and the event bus', async ({ name, publish }) => {
    const subscriber = jest.fn();
    module.get(EventEmitter2).once(name, subscriber);

    await expect(publish()).resolves.toBe('evt-published');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(egressQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceEventType: name,
        projectId: 'p1',
        payload: expect.objectContaining({ trackId: TRACK_ID }),
      }),
    );
  });

  it('suppresses Main session stops only while the project is being deleted', async () => {
    insertEndedSession('stopped');
    const publish = () =>
      bridge.onSessionStopped(
        withMetadata({ sessionId: 's1', source: 'web-api', reason: 'agent-deletion' }, 'evt-stop'),
      );
    await module.get(ProjectWriteGate).withProjectDeletion('p1', publish);
    expect(egressQueue.enqueue).not.toHaveBeenCalled();
    await publish();
    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(['removing', 'deleted'])('suppresses session stops for a %s track', async (state) => {
    insertEndedSession('stopped', TRACK_ID);
    if (state === 'removing') {
      sqlite.prepare("UPDATE tracks SET status = 'removing' WHERE id = ?").run(TRACK_ID);
    } else {
      // Finish deletion between the session snapshot and the track read.
      const storage = module.get<LocalStorageService>(STORAGE_SERVICE);
      const getTrack = storage.getTrack.bind(storage);
      jest.spyOn(storage, 'getTrack').mockImplementationOnce((id) => {
        sqlite.prepare('DELETE FROM sessions WHERE id = ?').run('s1');
        sqlite.prepare('DELETE FROM agents WHERE id = ?').run('agent');
        sqlite.prepare('DELETE FROM tracks WHERE id = ?').run(id);
        return getTrack(id);
      });
    }

    await bridge.onSessionStopped(
      withMetadata({ sessionId: 's1', source: 'web-api', reason: 'user-requested' }, 'evt-stop'),
    );
    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('enqueues a legacy epic event whose payload omits trackId', async () => {
    await events.publish('epic.deleted', { epicId: 'e1', projectId: 'p1', title: 'Legacy' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(egressQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ sourceEventType: 'epic.deleted', projectId: 'p1' }),
    );
  });

  it('should enqueue project events for a live project using the implicit enabled default', async () => {
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-1',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = egressQueue.enqueue.mock.calls[0][0];
    expect(enqueued.sourceEventType).toBe('epic.created');
    expect(enqueued.sourceEventId).toBe('evt-1');
    expect(enqueued.projectId).toBe('p1');
    expect(enqueued.payload).not.toHaveProperty('instanceId');
  });

  it('suppresses ALL egress while failClosedPending (hard stop)', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: false,
      failClosedPending: true,
    });
    const epic = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-scoped',
    );
    const session = withMetadata({ sessionId: 's1', sessionName: 'test' }, 'evt-session');

    await bridge.onEpicCreated(epic);
    await bridge.onSessionCrashed(session);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
    expect(recipientResolver.resolveProjectRecipientRoutingKids).not.toHaveBeenCalled();
  });

  it('multi-workspace: enqueues a project event with exactly the authorized recipient routing kids', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    recipientResolver.resolveProjectRecipientRoutingKids.mockResolvedValue(['kid-a', 'kid-b']);
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-mw-1',
    );

    await bridge.onEpicCreated(payload);

    expect(recipientResolver.resolveProjectRecipientRoutingKids).toHaveBeenCalledWith('p1');
    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = egressQueue.enqueue.mock.calls[0][0];
    expect(enqueued.recipientDeviceKids).toEqual(['kid-a', 'kid-b']);
  });

  it('multi-workspace: does NOT enqueue a project event with no authorized recipient', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    recipientResolver.resolveProjectRecipientRoutingKids.mockResolvedValue([]);
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-mw-2',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('multi-workspace: keeps projectless session events suppressed', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    recipientResolver.resolveProjectRecipientRoutingKids.mockResolvedValue(['kid-a']);
    const payload = withMetadata({ sessionId: 's1', sessionName: 'test' }, 'evt-mw-3');

    await bridge.onSessionCrashed(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
    expect(recipientResolver.resolveProjectRecipientRoutingKids).not.toHaveBeenCalled();
  });

  it('multi-workspace: the per-project forwarding switch still stops egress (no resolution)', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    projectConfig.setEnabled('p1', false);
    recipientResolver.resolveProjectRecipientRoutingKids.mockResolvedValue(['kid-a']);
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-mw-4',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
    expect(recipientResolver.resolveProjectRecipientRoutingKids).not.toHaveBeenCalled();
  });

  it('multi-workspace: a resolver failure skips the event (never enqueues untargeted)', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    recipientResolver.resolveProjectRecipientRoutingKids.mockRejectedValue(
      new Error('storage unavailable'),
    );
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-mw-5',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('single-workspace: events stay account-wide (no recipient target set)', async () => {
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-sw-1',
    );

    await bridge.onEpicCreated(payload);

    expect(recipientResolver.resolveProjectRecipientRoutingKids).not.toHaveBeenCalled();
    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = egressQueue.enqueue.mock.calls[0][0];
    expect('recipientDeviceKids' in enqueued).toBe(false);
    expect(enqueued.recipientHints).toEqual([]);
  });

  it('should skip events when not connected', async () => {
    cloudSession.getStatus.mockReturnValue({
      connected: false,
      identityServiceUrl: 'http://localhost:3002',
    });

    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-1',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('should skip events without metadata', async () => {
    const payload = { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null };

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('should skip events for disabled projects', async () => {
    projectConfig.setEnabled('p1', false);

    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Test', statusId: null },
      'evt-1',
    );

    await bridge.onEpicCreated(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('forwards a published session crash with its project and workspace recipients', async () => {
    insertEndedSession('failed');
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });
    recipientResolver.resolveProjectRecipientRoutingKids.mockImplementation(
      async (projectId: string) => (projectId === 'p1' ? ['project-recipient'] : []),
    );

    await events.publish('session.crashed', { sessionId: 's1', sessionName: 'Agent' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    expect(egressQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceEventType: 'session.crashed',
        sourceEventId: 'evt-published',
        projectId: 'p1',
        recipientDeviceKids: ['project-recipient'],
      }),
    );
  });

  it.each([true, false])(
    'uses the stopped session’s project after agent deletion (forwarding enabled: %s)',
    async (enabled) => {
      insertProject('p2');
      insertEndedSession('stopped');
      projectConfig.setEnabled('p1', enabled);
      let releaseSnapshot!: () => void;
      const snapshot = new Promise((resolve) => {
        releaseSnapshot = () => resolve({ multiWorkspaceMode: false, failClosedPending: false });
      });
      workspaceMode.getSnapshot.mockReturnValue(snapshot);

      await events.publish('session.stopped', {
        sessionId: 's1',
        source: 'team-management',
        reason: 'agent-deletion',
      });
      sqlite.prepare('DELETE FROM sessions WHERE id = ?').run('s1');
      sqlite.prepare('DELETE FROM agents WHERE id = ?').run('agent');
      releaseSnapshot();
      await new Promise<void>((flushed) => setImmediate(flushed));

      expect(
        egressQueue.enqueue.mock.calls.map(([event]) => [
          event.sourceEventType,
          event.projectId,
          event.payload.trackId,
        ]),
      ).toEqual(enabled ? [['session.stopped', 'p1', null]] : []);
    },
  );

  it('should forward session.crashed (no projectId) when any project is enabled', async () => {
    const payload = withMetadata({ sessionId: 's1', sessionName: 'test' }, 'evt-2');

    await bridge.onSessionCrashed(payload);

    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = egressQueue.enqueue.mock.calls[0][0];
    expect(enqueued.sourceEventType).toBe('session.crashed');
    expect(enqueued.projectId).toBeNull();
  });

  it('should forward a projectless event when an explicitly enabled Guest Sandbox is the only live row', async () => {
    sqlite.prepare('DELETE FROM projects').run();
    insertProject('guest-sandbox', GUEST_SANDBOX_ROOT_PATH);
    projectConfig.setEnabled('guest-sandbox', true);
    const payload = withMetadata({ sessionId: 's1', sessionName: 'test' }, 'evt-guest');

    await bridge.onSessionCrashed(payload);

    expect(egressQueue.enqueue).toHaveBeenCalledTimes(1);
    expect(egressQueue.enqueue.mock.calls[0][0].projectId).toBeNull();
  });

  it('should skip session events when no project has notifications enabled', async () => {
    projectConfig.setEnabled('p1', false);

    const payload = withMetadata({ sessionId: 's1', sessionName: 'test' }, 'evt-2');

    await bridge.onSessionCrashed(payload);

    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  it('should ignore an explicit stale override after its project row is deleted', async () => {
    projectConfig.setEnabled('p1', true);
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run('p1');
    const payload = withMetadata(
      { epicId: 'e1', projectId: 'p1', title: 'Deleted project event', statusId: null },
      'evt-stale',
    );

    await bridge.onEpicCreated(payload);

    expect(projectConfig.getAll()).toEqual({ p1: true });
    expect(egressQueue.enqueue).not.toHaveBeenCalled();
  });

  // The private event-mapper.notification-link.spec.ts maps these payloads into links.
  it('adds the instance ID to every forwarded epic and session event', async () => {
    bridge.setInstanceIdReader(() => 'home-1');
    const events = [
      {
        method: 'onEpicCreated' as const,
        payload: { epicId: 'e1', projectId: 'p1', title: 'T', statusId: null },
      },
      {
        method: 'onEpicUpdated' as const,
        payload: {
          epicId: 'e1',
          projectId: 'p1',
          parentId: null,
          version: 1,
          epicTitle: 'T',
          changes: {},
        },
      },
      {
        method: 'onEpicDeleted' as const,
        payload: {
          epicId: 'e1',
          projectId: 'p1',
          title: 'Deleted',
          parentId: null,
          actor: null,
        },
      },
      {
        method: 'onEpicCommentCreated' as const,
        payload: {
          commentId: 'c1',
          epicId: 'e1',
          projectId: 'p1',
          parentId: null,
          authorName: 'Coder',
          content: 'hello',
          actor: null,
        },
      },
      { method: 'onSessionCrashed' as const, payload: { sessionId: 's1', sessionName: 'n' } },
      {
        method: 'onSessionStopped' as const,
        payload: { sessionId: 's1', source: 'web-api', reason: 'user-requested' },
      },
    ];

    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      const payload = withMetadata(e.payload, `evt-${i}`);
      await (bridge[e.method] as (p: unknown) => Promise<void>)(payload);
    }

    expect(egressQueue.enqueue).toHaveBeenCalledTimes(6);
    for (const [event] of egressQueue.enqueue.mock.calls) {
      expect(event.payload.instanceId).toBe('home-1');
    }
  });
});
