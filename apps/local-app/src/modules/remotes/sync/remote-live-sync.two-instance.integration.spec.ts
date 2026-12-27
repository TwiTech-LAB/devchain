import { ProjectReplicaBuilder } from '../replica/project-replica.builder';
import { SessionUsageCaptureService } from '../../session-usage/session-usage-capture.service';
import { SessionUsageCoordinator } from '../../session-usage/session-usage-coordinator';
import { SessionUsageDrainService } from '../../session-usage/session-usage-drain.service';
import {
  UsageExtractorRegistry,
  usageSourceKey,
} from '../../session-usage/usage-extractor.registry';
/**
 * Live sync between two real DevChain apps: home mirrors a connected project
 * by polling the host's changes feed.
 * Test layer: two-instance integration. The contract spans the host feed over
 * HTTP, the home applier and binding writes, and the home realtime output,
 * which only booted apps exercise.
 */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ReplicaApplyError } from '../../../common/errors/error-types';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../../common/test/two-instance.fixture';
import type { RemoteBindingChangedEventPayload } from '../../events/catalog/remote.binding.changed';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import type { Remote, RemoteOperation } from '../../storage/models/domain.models';
import { RemoteHostClient } from '../operations/remote-host.client';
import { ProjectReplicaApplier } from '../replica/project-replica.applier';
import {
  T,
  ensureProvider,
  replicaSeeder,
  seedReplicaSource,
} from '../replica/__fixtures__/replica-seed';
import { RemoteLiveSyncService } from './remote-live-sync.service';

const WORKSPACE = '0defa017-0000-4000-8000-0000000000aa';
const SYNC_INTERVAL_MS = 150;
/** Two intervals plus room for the HTTP round trip and the apply. */
const TWO_INTERVALS_MS = 2 * SYNC_INTERVAL_MS + 700;

type Json = Record<string, unknown>;

describe('live sync between two instances', () => {
  let instances: TwoInstances;
  let remote: Remote;
  let home: TestInstance;
  let host: TestInstance;

  async function api<T = Json>(
    instance: TestInstance,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    const response = await fetch(`${instance.url}${path}`, {
      method,
      ...(body !== undefined && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }

  const homeRow = <T>(sql: string, ...params: unknown[]) =>
    home.sqlite.prepare(sql).get(...params) as T | undefined;

  const binding = () =>
    homeRow<{ state: string; host_cursor: string | null; sync_error: string | null }>(
      "SELECT state, host_cursor, sync_error FROM remote_project_bindings WHERE project_id = 'A'",
    );

  const liveSync = () => home.app.get(RemoteLiveSyncService);

  async function hostEpicVersion(epicId: string): Promise<number> {
    const { body } = await api<{ version: number }>(host, 'GET', `/api/epics/${epicId}`);
    return body.version;
  }

  beforeAll(async () => {
    instances = await startTwoInstances({
      syncIntervalMs: SYNC_INTERVAL_MS,
      reconcileIntervalMs: 600_000,
    });
    home = instances.home;
    host = instances.host;
    seedReplicaSource(home.sqlite);
    home.sqlite.exec(`
      INSERT INTO project_workspaces (id, name, is_default, position, created_at, updated_at)
      VALUES ('${WORKSPACE}', 'Team', 0, 1, '${T}', '${T}');
      UPDATE projects SET workspace_id = '${WORKSPACE}' WHERE id IN ('A', 'B', 'C');
    `);
    // A home-only integration link on an epic that stays on the host.
    home.sqlite
      .prepare(
        `INSERT INTO external_task_links
           (id, epic_id, project_id, provider, remote_scope_key, remote_task_id, source_snapshot,
            created_at, updated_at)
         VALUES ('link-1', 'epic-1', 'A', 'jira', 'scope', 'TASK-1', '{}', ?, ?)`,
      )
      .run(T, T);
    ensureProvider(host.sqlite, 'host-claude', 'claude', null);
    ensureProvider(host.sqlite, 'host-codex', 'codex', null);

    remote = await instances.registerRemote('vm-1');
    await waitForValue(async () => {
      const { body } = await api<{ items: { online: boolean }[] }>(home, 'GET', '/api/remotes');
      return body.items[0]?.online === true;
    }, 10_000);

    const { body: started } = await api<RemoteOperation>(
      home,
      'POST',
      `/api/remotes/${remote.id}/attach`,
      { projectId: 'A' },
    );
    await waitForValue(async () => {
      const { body } = await api<RemoteOperation>(
        home,
        'GET',
        `/api/remotes/operations/${started.id}`,
      );
      if (body.state === 'failed') throw new Error(JSON.stringify(body.steps));
      return body.state === 'done';
    }, 15_000);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await instances?.close();
  }, 30_000);

  it.each(['work_events', 'gate_events'] as const)(
    'applies %s alone, tolerates overlap and older feeds, and repairs a cursor gap',
    async (table) => {
      const prefix = table === 'work_events' ? 'work' : 'gate';
      const sync = liveSync();
      await sync.pullNow('A');
      const client = home.app.get(RemoteHostClient);
      const snapshot = jest.spyOn(client, 'exportReplica');
      const rows = () =>
        home.sqlite
          .prepare(`SELECT id FROM ${table} WHERE project_id='A' ORDER BY id`)
          .pluck()
          .all();
      expect(rows()).toEqual([`${prefix}-A`]);
      const recordedAt = new Date().toISOString();
      replicaSeeder(host.sqlite).insert(
        table,
        table === 'gate_events'
          ? {
              id: 'gate-new',
              project_id: 'A',
              fact: 'finding',
              request_id: 'req',
              ref: 'C1',
              tier: 'critical',
              agent_id: 'agent',
              recorded_at: recordedAt,
            }
          : {
              id: `${prefix}-new`,
              source_event_id: 'source-new',
              project_id: 'A',
              fact: 'epic_deleted',
              epic_id: 'gone',
              root_epic_id: 'gone',
              recorded_at: recordedAt,
              occurred_at: T,
            },
      );
      await sync.pullNow('A');
      expect(rows()).toEqual([`${prefix}-A`, `${prefix}-new`]);
      const received = (instance: typeof home) =>
        instance.sqlite.prepare(`SELECT * FROM ${table} WHERE id=?`).get(`${prefix}-new`);
      expect(received(home)).toEqual(received(host));
      await sync.pullNow('A');
      expect(binding()?.sync_error).toBeNull();
      expect(rows()).toEqual([`${prefix}-A`, `${prefix}-new`]);
      const changes = client.changes.bind(client);
      const older = jest.spyOn(client, 'changes').mockImplementation(async (...args) => {
        const feed = await changes(...args);
        delete feed.replica.tables[table];
        delete feed.gateEventCount;
        delete feed.workEventCount;
        return feed;
      });
      await sync.pullNow('A');
      older.mockRestore();
      expect(rows()).toEqual([`${prefix}-A`, `${prefix}-new`]);
      expect(snapshot).not.toHaveBeenCalled();

      home.sqlite.prepare(`DELETE FROM ${table} WHERE id=?`).run(`${prefix}-A`);
      sync.start('A', remote.id, { full: true });
      await sync.pullNow('A');
      expect(snapshot).toHaveBeenCalledWith(remote.id, 'A', 'attach');
      expect(rows()).toEqual([`${prefix}-A`, `${prefix}-new`]);
      expect(binding()?.sync_error).toBeNull();
    },
  );

  it('applies usage-only pulls, skips Home captures and repairs a dropped update at the same count', async () => {
    const sync = liveSync();
    await sync.stop('A');
    const client = home.app.get(RemoteHostClient);
    const snapshot = jest.spyOn(client, 'exportReplica');
    const build = jest.spyOn(home.app.get(ProjectReplicaBuilder), 'build');
    const source = { providerName: 'claude', transcriptPath: '/synthetic/session.jsonl' };
    const seed = replicaSeeder(host.sqlite);
    seed.insert('usage_runs', {
      id: 'usage-live',
      project_id: 'A',
      session_id: 'usage-session',
      ordinal: 0,
      kind: 'launch',
      provider_name: 'claude',
      started_at: T,
      updated_at: new Date().toISOString(),
      source_key: usageSourceKey(source),
    });
    seed.insert('usage_run_models', {
      run_id: 'usage-live',
      observed_model: 'm',
      model_evidence: 'request',
      input: 10,
    });
    const mirrored = () =>
      homeRow(
        "SELECT revision,input FROM usage_runs JOIN usage_run_models ON run_id=id WHERE id='usage-live'",
      );
    sync.start('A', remote.id, { full: true });
    await sync.pullNow('A');
    expect(mirrored()).toEqual({ revision: 1, input: 10 });
    expect(build).not.toHaveBeenCalled();
    const registry = jest.spyOn(home.app.get(UsageExtractorRegistry), 'read');
    home.app.get(SessionUsageCoordinator).changed('usage-session', source);
    await home.app.get(SessionUsageDrainService).pass();
    expect(await home.app.get(SessionUsageCaptureService).captureRun('usage-live', source)).toEqual(
      { status: 'stale' },
    );
    expect(registry).not.toHaveBeenCalled();
    const update = (revision: number, input: number) => {
      host.sqlite
        .prepare("UPDATE usage_runs SET revision=?,updated_at=? WHERE id='usage-live'")
        .run(revision, new Date().toISOString());
      host.sqlite
        .prepare("UPDATE usage_run_models SET input=? WHERE run_id='usage-live'")
        .run(input);
    };
    update(2, 20);
    await sync.pullNow('A');
    expect(mirrored()).toEqual({ revision: 2, input: 20 });
    expect(snapshot).not.toHaveBeenCalled();
    const changes = client.changes.bind(client);
    const legacy = jest.spyOn(client, 'changes').mockImplementation(async (...args) => {
      const feed = await changes(...args);
      delete feed.replica.tables.usage_runs;
      delete feed.replica.tables.usage_run_models;
      delete feed.usageRunCount;
      delete feed.usageRunDigest;
      return feed;
    });
    update(3, 30);
    await sync.pullNow('A');
    expect(mirrored()).toEqual({ revision: 2, input: 20 });
    legacy.mockImplementation(async (...args) => {
      const feed = await changes(...args);
      delete feed.replica.tables.usage_run_models;
      return feed;
    });
    await sync.pullNow('A');
    expect(snapshot).toHaveBeenCalledWith(remote.id, 'A', 'attach');
    expect(mirrored()).toEqual({ revision: 3, input: 30 });
  });

  it('mirrors host edits within two intervals and removes host-deleted epics on full reconcile', async () => {
    const broadcast = jest.spyOn(
      home.app.get<RealtimeBroadcaster>(REALTIME_BROADCASTER),
      'broadcastEvent',
    );
    const homeEpicUpdated = jest.fn();
    home.app.get(EventEmitter2).on('epic.updated', homeEpicUpdated);

    const edit = await api(host, 'PUT', '/api/epics/epic-2', {
      title: 'Edited on host',
      version: await hostEpicVersion('epic-2'),
    });
    expect(edit.status).toBe(200);
    await waitForValue(
      async () =>
        homeRow<{ title: string }>("SELECT title FROM epics WHERE id = 'epic-2'")?.title ===
        'Edited on host',
      TWO_INTERVALS_MS,
    );

    const comment = await api<{ id: string }>(host, 'POST', '/api/epics/epic-1/comments', {
      authorName: 'Host',
      content: 'Written on the host',
    });
    expect(comment.status).toBe(201);
    await waitForValue(
      async () => homeRow('SELECT 1 FROM epic_comments WHERE id = ?', comment.body.id),
      TWO_INTERVALS_MS,
    );

    host.sqlite
      .prepare(
        "UPDATE epic_relations SET type = 'blocks', direction = 'left_to_right' WHERE id = 'relation-internal'",
      )
      .run();
    await waitForValue(
      async () =>
        homeRow<{ type: string }>("SELECT type FROM epic_relations WHERE id = 'relation-internal'")
          ?.type === 'blocks',
      TWO_INTERVALS_MS,
    );

    const created = await api<{ id: string }>(host, 'POST', '/api/epics', {
      projectId: 'A',
      title: 'Doomed',
      statusId: 'A-status',
    });
    expect(created.status).toBe(201);
    await waitForValue(
      async () => homeRow('SELECT 1 FROM epics WHERE id = ?', created.body.id),
      TWO_INTERVALS_MS,
    );

    const deleted = await api(host, 'DELETE', `/api/epics/${created.body.id}`);
    expect(deleted.status).toBe(200);
    // Incremental pulls carry no deletes.
    await new Promise((resolve) => setTimeout(resolve, 3 * SYNC_INTERVAL_MS));
    expect(homeRow('SELECT 1 FROM epics WHERE id = ?', created.body.id)).toBeDefined();

    liveSync().start('A', remote.id, { full: true });
    await waitForValue(
      async () => !homeRow('SELECT 1 FROM epics WHERE id = ?', created.body.id),
      TWO_INTERVALS_MS,
    );
    expect(homeRow("SELECT epic_id FROM external_task_links WHERE id = 'link-1'")).toEqual({
      epic_id: 'epic-1',
    });

    expect(
      home.sqlite
        .prepare('SELECT fact FROM work_events WHERE epic_id = ? ORDER BY fact')
        .pluck()
        .all(created.body.id),
    ).toEqual(['epic_created', 'epic_deleted']);
    const topics = broadcast.mock.calls.map(([topic, type]) => `${topic}::${type}`);
    expect(topics).toContain('project/A/epics::remote-synced');
    expect(topics).toContain(`workspace/${WORKSPACE}/epic-relations::remote-synced`);
    expect(homeEpicUpdated).not.toHaveBeenCalled();
    home.app.get(EventEmitter2).off('epic.updated', homeEpicUpdated);
  });

  it('shows a failed apply as syncError while the project stays remote-owned, then heals by re-snapshot', async () => {
    const bindingEvents: RemoteBindingChangedEventPayload[] = [];
    const onBinding = (payload: RemoteBindingChangedEventPayload) => bindingEvents.push(payload);
    home.app.get(EventEmitter2).on('remote.binding.changed', onBinding);

    const applier = home.app.get(ProjectReplicaApplier);
    const realApply = applier.apply.bind(applier);
    jest.spyOn(applier, 'apply').mockImplementation(async (replica, options) => {
      if (options.mode === 'live') {
        throw new ReplicaApplyError('epics', 'epic-2', 'injected failure');
      }
      return realApply(replica, options);
    });
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => (releaseSnapshot = resolve));
    const client = home.app.get(RemoteHostClient);
    const realExport = client.exportReplica.bind(client);
    const exportSpy = jest
      .spyOn(client, 'exportReplica')
      .mockImplementation(async (remoteId, projectId, scope) => {
        await snapshotGate;
        return realExport(remoteId, projectId, scope);
      });
    // A host-side change to a provider env value must not reach home.
    const homeEnvBefore = homeRow<{ env: string }>(
      "SELECT env FROM providers WHERE name = 'claude'",
    );
    host.sqlite
      .prepare(
        "UPDATE providers SET env = json_set(COALESCE(env, '{}'), '$.API_KEY', 'host-value') WHERE name = 'claude'",
      )
      .run();

    const edit = await api(host, 'PUT', '/api/epics/epic-2', {
      title: 'Edited during the failure',
      version: await hostEpicVersion('epic-2'),
    });
    expect(edit.status).toBe(200);

    await waitForValue(async () => binding()?.sync_error, TWO_INTERVALS_MS);
    const { body: bindings } = await api<{ items: Json[] }>(home, 'GET', '/api/remotes/bindings');
    expect(bindings.items.find((item) => item.projectId === 'A')).toMatchObject({
      state: 'remote',
      syncError: 'Replica apply failed at epics row epic-2: injected failure',
    });
    const refused = await api(home, 'POST', '/api/epics', {
      projectId: 'A',
      title: 'At home',
      statusId: 'A-status',
    });
    expect(refused.status).toBe(423);
    expect(refused.body).toMatchObject({ code: 'PROJECT_REMOTE' });
    expect(exportSpy).toHaveBeenCalledWith(remote.id, 'A', 'attach');

    releaseSnapshot();
    await waitForValue(async () => binding()?.sync_error === null, TWO_INTERVALS_MS);

    expect(homeRow<{ title: string }>("SELECT title FROM epics WHERE id = 'epic-2'")?.title).toBe(
      'Edited during the failure',
    );
    expect(homeRow("SELECT 1 FROM external_task_links WHERE id = 'link-1'")).toBeDefined();
    expect(homeRow<{ env: string }>("SELECT env FROM providers WHERE name = 'claude'")).toEqual(
      homeEnvBefore,
    );
    expect(binding()?.state).toBe('remote');
    const errors = bindingEvents.map((event) => event.syncError);
    expect(errors[0]).toBe('Replica apply failed at epics row epic-2: injected failure');
    expect(errors[errors.length - 1]).toBeNull();
    expect(bindingEvents.every((event) => event.state === 'remote')).toBe(true);
    home.app.get(EventEmitter2).off('remote.binding.changed', onBinding);
  });

  // Two started apps prove the host feed names the provider and the live pull opts in.
  it('mirrors a new VM provider config without a sync error', async () => {
    const name = 'vm-only-provider';
    expect(homeRow('SELECT id FROM providers WHERE name = ?', name)).toBeUndefined();
    const emitter = home.app.get(EventEmitter2);
    const syncErrors: string[] = [];
    const onBinding = (event: RemoteBindingChangedEventPayload) => {
      if (event.projectId === 'A' && event.syncError) syncErrors.push(event.syncError);
    };
    emitter.on('remote.binding.changed', onBinding);
    try {
      const providerId = ensureProvider(host.sqlite, 'host-vm-only-provider', name, null);
      replicaSeeder(host.sqlite).seedProfile('vm-provider-profile', 'A', providerId);

      const mirrored = await waitForValue(
        async () =>
          homeRow<{ name: string; vm_owned: number }>(
            `SELECT p.name, p.vm_owned FROM profile_provider_configs c
             JOIN providers p ON p.id = c.provider_id WHERE c.id = 'vm-provider-profile-config'`,
          ),
        TWO_INTERVALS_MS,
      );
      expect(mirrored).toEqual({ name, vm_owned: 1 });
      expect(binding()?.sync_error).toBeNull();
      expect(syncErrors).toEqual([]);
    } finally {
      emitter.off('remote.binding.changed', onBinding);
    }
  });
});
