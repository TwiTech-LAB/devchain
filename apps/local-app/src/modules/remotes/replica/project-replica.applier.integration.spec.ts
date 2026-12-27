import { createReviewInput } from '../../../../test/factories/review';
import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { BUILT_IN_SKILL_SOURCE_NAMES } from '../../../common/constants/built-in-skill-sources';
/**
 * ProjectReplicaApplier over two migrated in-memory SQLite databases.
 * Test layer: storage integration. The applier's contract is SQLite behavior
 * under real constraints (unique positions, RESTRICT/CASCADE foreign keys,
 * one transaction), which only a migrated schema exercises. Replicas are
 * built by the real builder so the round trip is covered end to end.
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { VM_DESTROY_FENCE_PATH } from '../../../common/config/vm-destroy-fence';
import { HostSharedVmStore } from '../host/host-shared-vm.store';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { readAbandonedProjects } from '../../storage/local/helpers/host-abandoned-projects';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
  ProjectReplicaV1Schema,
  type ProjectReplicaScope,
  type ProjectReplicaV1,
} from '@devchain/shared';
import { ReplicaApplyError } from '../../../common/errors/error-types';
import { remoteProjectSyncedEvent } from '../../events/catalog/remote.project.synced';
import type { PreparedEvent } from '../../events/services/durable-event-registry.service';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { TeamsStore } from '../../teams/storage/teams.store';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { ProjectReplicaApplier } from './project-replica.applier';
import { ProjectReplicaBuilder } from './project-replica.builder';
import { markLinkProjectsSeeded } from '../../storage/local/helpers/external-link-receipts';
import { wholeTablesHash } from '../sync/remote-live-sync.service';
import {
  INSTANCE_SETTING_KEYS,
  T,
  WORKSPACE_ID,
  createReplicaDb,
  replicaSeeder,
  seedReplicaSource,
  stamps,
} from './__fixtures__/replica-seed';

const builtInsOn = Object.fromEntries(
  Object.values(BUILT_IN_SKILL_SOURCE_NAMES).map((name) => [name, true]),
);

const MIRRORED_TABLES = [
  'project_workspaces',
  'paired_device_workspace_grants',
  'projects',
  'statuses',
  'tags',
  'prompts',
  'prompt_tags',
  'agent_profiles',
  'agent_profile_prompts',
  'profile_provider_configs',
  'providers',
  'provider_env_scopes',
  'provider_models',
  'provider_efforts',
  'provider_plugin_defaults',
  'project_provider_plugin_overrides',
  'skill_project_disabled',
  'source_project_enabled',
  'tracks',
  'agents',
  'teams',
  'team_members',
  'team_profiles',
  'team_profile_configs',
  'terminal_watchers',
  'automation_subscribers',
  'scheduled_epics',
  'settings',
  'epics',
  'epic_tags',
  'epic_comments',
  'epic_relations',
  'reviews',
  'review_comments',
  'epic_time_segments',
  'work_events',
  'gate_events',
  'sessions',
  'epic_time_session_watermarks',
  'external_task_links',
  'external_managed_subtask_links',
];

describe('ProjectReplicaApplier (integration)', () => {
  let home: Database.Database;
  let host: Database.Database;
  let homeBuilder: ProjectReplicaBuilder;
  let hostBuilder: ProjectReplicaBuilder;
  let hostStorage: LocalStorageService;
  let homeStorage: LocalStorageService;
  let hostJournal: ProjectChangeJournal;
  let applier: ProjectReplicaApplier;
  let homeApplier: ProjectReplicaApplier;
  let emitted: PreparedEvent[];
  let homeSeed: ReturnType<typeof replicaSeeder>;
  let hostSeed: ReturnType<typeof replicaSeeder>;

  beforeEach(() => {
    const homeDb = createReplicaDb();
    const hostDb = createReplicaDb();
    home = homeDb.sqlite;
    host = hostDb.sqlite;
    seedReplicaSource(home);
    homeSeed = replicaSeeder(home);
    hostSeed = replicaSeeder(host);
    homeSeed.insert('statuses', {
      id: 'A-status-2',
      project_id: 'A',
      label: 'Done',
      color: '#000',
      position: 1,
      mcp_hidden: 0,
      ...stamps,
    });
    // Same provider names under different IDs: configs must be remapped by name.
    for (const name of ['claude', 'codex']) {
      hostSeed.insert('providers', {
        id: `host-${name}`,
        name,
        mcp_configured: 0,
        env: JSON.stringify({ HOST_ONLY: 'h' }),
        ...stamps,
      });
    }

    homeStorage = new LocalStorageService(homeDb.db);
    hostJournal = new ProjectChangeJournal();
    hostStorage = new LocalStorageService(
      hostDb.db,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      hostJournal,
    );
    homeBuilder = new ProjectReplicaBuilder(homeStorage);
    hostBuilder = new ProjectReplicaBuilder(hostStorage);
    emitted = [];
    const events: ProjectReplicaApplierEvents = {
      prepareCommitted: (name, payload) => ({
        id: randomUUID(),
        name,
        payload: remoteProjectSyncedEvent.schema.parse(payload),
        requestId: null,
        publishedAt: T,
      }),
      emitCommitted: (event) => {
        emitted.push(event);
      },
    };
    applier = new ProjectReplicaApplier(hostStorage, events, new ManagedProjectionLock());
    homeApplier = new ProjectReplicaApplier(homeStorage, events, new ManagedProjectionLock());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    home.close();
    host.close();
  });

  type ProjectReplicaApplierEvents = ConstructorParameters<typeof ProjectReplicaApplier>[1];

  async function build<S extends ProjectReplicaScope>(
    scope: S,
    builder = homeBuilder,
  ): Promise<Extract<ProjectReplicaV1, { scope: S }>> {
    const result = await builder.build({ projectIds: ['A'], scope });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return result.replica;
  }

  // Storage integration retains real transaction admission and commit/rollback;
  // only the machine-wide root-owned fence file is substituted.
  function fenceFixture(): { set: (value: string | null) => void } {
    const read = fs.readFileSync;
    let value: string | null = null;
    jest.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...args: unknown[]
    ) => {
      if (file !== VM_DESTROY_FENCE_PATH) return Reflect.apply(read, fs, [file, ...args]);
      expect(host.inTransaction).toBe(true);
      if (value === null) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      return value;
    }) as typeof fs.readFileSync);
    return {
      set: (next) => {
        value = next;
      },
    };
  }

  const activeFence = () =>
    JSON.stringify({
      ownerUser: 'alice',
      operationId: 'destroy-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

  it('refuses an import queued before the fence when its write transaction starts after it', async () => {
    const replica = await build('attach');
    const fence = fenceFixture();
    const store = new HostSharedVmStore(drizzle(host), new ProjectChangeJournal());
    await store.abandon('A');
    const { held, release } = holdTransactionAdmission(host);
    const importing = applier.apply(replica, {
      mode: 'full',
      remoteId: null,
      cursor: T,
      frozenAt: T,
    });
    const refusal = expect(importing).rejects.toMatchObject({
      code: 'VM_DESTROY_PENDING',
      statusCode: 409,
      message: expect.stringContaining('alice'),
    });
    fence.set(activeFence());
    release();
    await held;
    await refusal;
    expect(store.connectedCount()).toBe(0);
    expect(host.prepare('SELECT id FROM projects').all()).toEqual([]);
    expect(readAbandonedProjects(host)).toEqual(['A']);
    expect(syncedEvents(host)).toEqual([]);
  });

  it('counts a committed frozen import after a fence is written and excludes templates and abandonment without deleting rows', async () => {
    const fence = fenceFixture();
    const store = new HostSharedVmStore(drizzle(host), new ProjectChangeJournal());
    await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: null,
      cursor: T,
      frozenAt: T,
    });
    fence.set(activeFence());
    hostSeed.seedProject('template');
    host.prepare('UPDATE projects SET is_template = 1 WHERE id = ?').run('template');
    expect(store.connectedCount()).toBe(1);
    await store.abandon('A');
    await store.abandon('A');
    expect(store.connectedCount()).toBe(0);
    expect(host.prepare('SELECT id, frozen_at FROM projects WHERE id = ?').get('A')).toEqual({
      id: 'A',
      frozen_at: T,
    });
    expect(readAbandonedProjects(host)).toEqual(['A']);
    const exported = await build('attach', hostBuilder);
    expect(exported.tables.project_settings?.map(({ key }) => key)).not.toContain(
      'host.abandonedProjects',
    );
    expect(exported.tables.instance_settings).not.toHaveProperty('host.abandonedProjects');
  });

  it('treats an expired fence as absent and atomically clears abandonment on reimport', async () => {
    const fence = fenceFixture();
    const store = new HostSharedVmStore(drizzle(host), new ProjectChangeJournal());
    await store.abandon('A');
    await store.abandon('unrelated');
    fence.set(
      JSON.stringify({
        ownerUser: 'alice',
        operationId: 'destroy-1',
        expiresAt: new Date(Date.now() - 1).toISOString(),
      }),
    );
    await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: null,
      cursor: T,
      frozenAt: T,
    });
    expect(readAbandonedProjects(host)).toEqual(['unrelated']);
    expect(store.connectedCount()).toBe(1);
    await hostStorage.releaseProject('A');
    expect(store.connectedCount()).toBe(0);
  });

  it('rolls back abandonment clearing when the imported transaction fails', async () => {
    fenceFixture();
    const store = new HostSharedVmStore(drizzle(host), new ProjectChangeJournal());
    await store.abandon('A');
    const replica = await build('attach');
    await expect(
      hostStorage.applyProjectReplica(
        replica,
        'full',
        () => {
          throw new Error('event failed');
        },
        { frozenAt: T },
      ),
    ).rejects.toThrow('event failed');
    expect(readAbandonedProjects(host)).toEqual(['A']);
    expect(host.prepare('SELECT id FROM projects').all()).toEqual([]);
  });

  it.each(['{}', 'not-json'])('refuses import with an invalid VM fence %s', async (value) => {
    const replica = await build('attach');
    fenceFixture().set(value);
    await expect(
      applier.apply(replica, { mode: 'full', remoteId: null, cursor: T, frozenAt: T }),
    ).rejects.toMatchObject({ code: 'VM_FENCE_INVALID' });
    expect(host.prepare('SELECT id FROM projects').all()).toEqual([]);
  });

  function snapshot(db: Database.Database): Record<string, unknown[]> {
    return Object.fromEntries(
      MIRRORED_TABLES.map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    );
  }

  function syncedEvents(db: Database.Database): Array<{ name: string; payload: unknown }> {
    return (
      db.prepare('SELECT name, payload_json FROM events ORDER BY rowid').all() as Array<{
        name: string;
        payload_json: string;
      }>
    ).map((row) => ({ name: row.name, payload: JSON.parse(row.payload_json) }));
  }

  const count = (db: Database.Database, sql: string, ...params: unknown[]): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).get(...params) as { n: number }).n;

  /**
   * The instance-level agent settings an attach replica carries, keyed by
   * setting key and JSON-decoded: the apply writes the canonical encoding, so
   * equality is on decoded values, not on the sender's raw spacing.
   */
  const keyPlaceholders = INSTANCE_SETTING_KEYS.map(() => '?').join(', ');
  const instanceSettingsRows = (db: Database.Database): Record<string, unknown> =>
    Object.fromEntries(
      (
        db
          .prepare(`SELECT key, value FROM settings WHERE key IN (${keyPlaceholders}) ORDER BY key`)
          .all(...INSTANCE_SETTING_KEYS) as Array<{ key: string; value: string }>
      ).map((row) => {
        let decoded: unknown = row.value;
        try {
          decoded = JSON.parse(row.value);
        } catch {
          // Plain string storage ('true', '25000', the raw input mode); compare it verbatim.
        }
        return [row.key, decoded];
      }),
    );

  it('applies an attach replica with preserved IDs and providers mapped by name', async () => {
    const replica = await build('attach');

    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });

    const copied = await build('attach', hostBuilder);
    const hostProviderName = new Map([
      ['host-claude', 'claude'],
      ['host-codex', 'codex'],
    ]);
    const homeProviderName = new Map(replica.tables.providers.map((p) => [p.id, p.name]));
    const byName = <T extends { provider_id: string }>(rows: T[], names: Map<string, string>) =>
      rows.map((row) => ({ ...row, provider_id: names.get(row.provider_id) }));
    const watcherByName = (
      rows: typeof replica.tables.terminal_watchers,
      names: Map<string, string>,
    ) =>
      rows.map((row) => ({
        ...row,
        scope_filter_id: row.scope_filter_id ? names.get(row.scope_filter_id) : null,
      }));

    const withoutProviderIds = ({
      providers: _providers,
      profile_provider_configs: _configs,
      terminal_watchers: _watchers,
      ...rest
    }: typeof replica.tables) => rest;
    const expected = replica.tables;
    expect(copied.tables.providers.map((p) => p.name)).toEqual(
      expected.providers.map((p) => p.name),
    );
    expect(byName(copied.tables.profile_provider_configs, hostProviderName)).toEqual(
      byName(expected.profile_provider_configs, homeProviderName),
    );
    expect(watcherByName(copied.tables.terminal_watchers, hostProviderName)).toEqual(
      watcherByName(expected.terminal_watchers, homeProviderName),
    );
    expected.provider_settings = expected.provider_settings.map((row) => {
      const envScopes: Record<string, string[]> =
        row.providerName === 'claude' ? { API_KEY: ['A'] } : {};
      return { ...row, envScopes };
    });
    expect(withoutProviderIds(copied.tables)).toEqual(withoutProviderIds(expected));
    expect(copied.workspace).toEqual(replica.workspace);

    const claude = host.prepare("SELECT env FROM providers WHERE id = 'host-claude'").get() as {
      env: string;
    };
    expect(JSON.parse(claude.env)).toEqual({ UNSCOPED: 'x', API_KEY: 'secret-a' });
  });

  it('round-trips disabled skill and source switches across attach and detach', async () => {
    homeSeed.seedSkill('home-skill', 'team/disabled-skill');
    hostSeed.seedSkill('host-skill', 'team/disabled-skill');
    homeSeed.insert('skill_project_disabled', {
      id: 'disabled-home',
      project_id: 'A',
      skill_id: 'home-skill',
      created_at: T,
    });
    homeSeed.insert('source_project_enabled', {
      id: 'team-source-home',
      project_id: 'A',
      source_name: 'team',
      enabled: 0,
      created_at: T,
    });
    homeSeed.insert('source_project_enabled', {
      id: 'home-only-source',
      project_id: 'A',
      source_name: 'home-only',
      enabled: 1,
      created_at: T,
    });
    const attach = await build('attach');
    expect(attach.tables.skill_project_disabled).toEqual([
      {
        id: 'disabled-home',
        project_id: 'A',
        skill_slug: 'team/disabled-skill',
        created_at: T,
      },
    ]);
    const [attachSummary] = await applier.apply(attach, {
      mode: 'full',
      remoteId: null,
      cursor: null,
    });

    expect(attachSummary.skippedUnknownSkillCount).toBe(0);
    expect(
      host.prepare('SELECT id, project_id, skill_id FROM skill_project_disabled').all(),
    ).toEqual([{ id: 'disabled-home', project_id: 'A', skill_id: 'host-skill' }]);
    expect(
      host
        .prepare(
          'SELECT id, project_id, source_name, enabled FROM source_project_enabled ORDER BY source_name',
        )
        .all(),
    ).toEqual([
      { id: 'home-only-source', project_id: 'A', source_name: 'home-only', enabled: 1 },
      { id: 'team-source-home', project_id: 'A', source_name: 'team', enabled: 0 },
    ]);

    host
      .prepare('UPDATE skill_project_disabled SET id = ? WHERE project_id = ?')
      .run('disabled-host', 'A');
    host
      .prepare('UPDATE source_project_enabled SET id = ? WHERE source_name = ?')
      .run('team-source-host', 'team');
    hostSeed.insert('source_project_enabled', {
      id: 'host-only-source',
      project_id: 'A',
      source_name: 'host-only',
      enabled: 1,
      created_at: T,
    });

    await applier.apply(attach, { mode: 'full', remoteId: null, cursor: null });

    expect(
      host.prepare('SELECT id, project_id, skill_id FROM skill_project_disabled').all(),
    ).toEqual([{ id: 'disabled-host', project_id: 'A', skill_id: 'host-skill' }]);
    expect(
      host
        .prepare(
          'SELECT id, project_id, source_name, enabled FROM source_project_enabled ORDER BY source_name',
        )
        .all(),
    ).toEqual([
      { id: 'home-only-source', project_id: 'A', source_name: 'home-only', enabled: 1 },
      { id: 'team-source-host', project_id: 'A', source_name: 'team', enabled: 0 },
    ]);

    host.prepare('DELETE FROM skill_project_disabled WHERE project_id = ?').run('A');
    host.prepare('UPDATE source_project_enabled SET enabled = 1 WHERE source_name = ?').run('team');
    host.prepare('DELETE FROM source_project_enabled WHERE source_name = ?').run('home-only');
    hostSeed.insert('source_project_enabled', {
      id: 'host-only-source',
      project_id: 'A',
      source_name: 'host-only',
      enabled: 1,
      created_at: T,
    });

    const detach = await build('detach', hostBuilder);
    const [detachSummary] = await homeApplier.apply(detach, {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(detachSummary.skippedUnknownSkillCount).toBe(0);
    expect(
      home.prepare('SELECT * FROM skill_project_disabled WHERE project_id = ?').all('A'),
    ).toEqual([]);
    expect(
      home
        .prepare(
          'SELECT id, project_id, source_name, enabled FROM source_project_enabled ORDER BY source_name',
        )
        .all(),
    ).toEqual([
      { id: 'host-only-source', project_id: 'A', source_name: 'host-only', enabled: 1 },
      { id: 'team-source-home', project_id: 'A', source_name: 'team', enabled: 1 },
    ]);
  });

  it('preserves a home switch across connect and disconnect when the host lacks its skill', async () => {
    homeSeed.seedSkill('home-only-skill', 'team/not-installed-on-host');
    homeSeed.insert('skill_project_disabled', {
      id: 'unknown-skill-switch',
      project_id: 'A',
      skill_id: 'home-only-skill',
      created_at: T,
    });
    homeSeed.insert('source_project_enabled', {
      id: 'source-still-applies',
      project_id: 'A',
      source_name: 'team',
      enabled: 0,
      created_at: T,
    });

    const [summary] = await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: null,
      cursor: null,
    });

    expect(summary.skippedUnknownSkillCount).toBe(1);
    expect(host.prepare('SELECT * FROM skill_project_disabled').all()).toEqual([]);
    expect(host.prepare('SELECT source_name, enabled FROM source_project_enabled').all()).toEqual([
      { source_name: 'team', enabled: 0 },
    ]);

    const detach = await build('detach', hostBuilder);
    const [detachSummary] = await homeApplier.apply(detach, {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(detachSummary.skippedUnknownSkillCount).toBe(0);
    expect(
      home.prepare('SELECT id, project_id, skill_id FROM skill_project_disabled').all(),
    ).toEqual([{ id: 'unknown-skill-switch', project_id: 'A', skill_id: 'home-only-skill' }]);
  });

  it('reconciles home-authoritative kids while preserving VM-only and other-workspace grants', async () => {
    const replica = await build('attach');
    replica.tables.authorityKids = ['home-phone', 'shared-phone', 'revoked-phone'];
    replica.tables.paired_device_workspace_grants = [
      { device_kid: 'home-phone', workspace_id: WORKSPACE_ID },
    ];
    hostSeed.insert('project_workspaces', {
      id: 'host-workspace',
      name: 'VM local',
      is_default: 0,
      position: 1,
      ...stamps,
    });
    for (const [device_kid, workspace_id] of [
      ['vm-only', WORKSPACE_ID],
      ['shared-phone', WORKSPACE_ID],
      ['revoked-phone', WORKSPACE_ID],
      ['home-phone', 'host-workspace'],
    ]) {
      hostSeed.insert('paired_device_workspace_grants', { device_kid, workspace_id });
    }
    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    expect(
      host
        .prepare('SELECT * FROM paired_device_workspace_grants ORDER BY device_kid, workspace_id')
        .all(),
    ).toEqual([
      { device_kid: 'home-phone', workspace_id: WORKSPACE_ID },
      { device_kid: 'home-phone', workspace_id: 'host-workspace' },
      { device_kid: 'vm-only', workspace_id: WORKSPACE_ID },
    ]);
    replica.tables.paired_device_workspace_grants = [];
    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    expect(
      host.prepare('SELECT * FROM paired_device_workspace_grants ORDER BY device_kid').all(),
    ).toEqual([
      { device_kid: 'home-phone', workspace_id: 'host-workspace' },
      { device_kid: 'vm-only', workspace_id: WORKSPACE_ID },
    ]);
  });

  it('keeps grants for an older attach, a home re-snapshot and a detach', async () => {
    const replica = await build('attach');
    hostSeed.insert('paired_device_workspace_grants', {
      device_kid: 'phone',
      workspace_id: WORKSPACE_ID,
    });
    delete replica.tables.authorityKids;
    delete replica.tables.paired_device_workspace_grants;
    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    replica.tables.authorityKids = ['phone'];
    replica.tables.paired_device_workspace_grants = [];
    await applier.apply(replica, {
      mode: 'full',
      remoteId: null,
      cursor: null,
      keepInstanceConfig: true,
    });
    homeSeed.insert('paired_device_workspace_grants', {
      device_kid: 'home-only',
      workspace_id: WORKSPACE_ID,
    });
    await homeApplier.apply(await build('detach', hostBuilder), {
      mode: 'full',
      remoteId: null,
      cursor: null,
    });
    expect(host.prepare('SELECT * FROM paired_device_workspace_grants').all()).toEqual([
      { device_kid: 'phone', workspace_id: WORKSPACE_ID },
    ]);
    expect(home.prepare('SELECT * FROM paired_device_workspace_grants').all()).toEqual([
      { device_kid: 'home-only', workspace_id: WORKSPACE_ID },
    ]);
  });

  it('rejects an out-of-workspace grant before any rows change', async () => {
    const replica = await build('attach');
    replica.tables.authorityKids = ['phone'];
    replica.tables.paired_device_workspace_grants = [
      { device_kid: 'phone', workspace_id: 'other' },
    ];
    const before = snapshot(host);
    await expect(
      applier.apply(replica, { mode: 'full', remoteId: null, cursor: null }),
    ).rejects.toBeInstanceOf(ReplicaApplyError);
    expect(snapshot(host)).toEqual(before);
  });

  // The revision is the only evidence the digest has that a model set arrived.
  it.each(['live', 'full'] as const)(
    'keeps an incomplete %s usage update retryable',
    async (mode) => {
      const run = {
        id: 'run',
        project_id: 'A',
        session_id: 'removed',
        ordinal: 0,
        kind: 'launch',
        started_at: T,
        updated_at: T,
      };
      homeSeed.insert('usage_runs', { ...run, revision: 1 });
      homeSeed.insert('usage_run_models', {
        run_id: 'run',
        observed_model: 'm',
        model_evidence: 'request',
        input: 10,
      });
      await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
      hostSeed.insert('usage_runs', { ...run, id: 'other', session_id: 'other' });
      home.exec('UPDATE usage_runs SET revision=2; UPDATE usage_run_models SET input=20');
      const payload = await build(mode === 'live' ? 'live' : 'detach');
      const apply = () => applier.apply(payload, { mode, remoteId: 'remote-1', cursor: T });
      const rows = () =>
        host
          .prepare(
            'SELECT id,revision,input FROM usage_runs LEFT JOIN usage_run_models ON run_id=id ORDER BY id',
          )
          .all();
      const before = rows();
      const { usage_runs, usage_run_models } = payload.tables;
      delete payload.tables.usage_runs;
      await apply();
      expect(rows()).toEqual(before);
      payload.tables.usage_runs = usage_runs;
      delete payload.tables.usage_run_models;
      await apply();
      expect(rows()).toEqual(before);
      payload.tables.usage_run_models = usage_run_models;
      await apply();
      expect(rows()).toEqual([
        ...(mode === 'live' ? [{ id: 'other', revision: 1, input: null }] : []),
        { id: 'run', revision: 2, input: 20 },
      ]);
    },
  );

  it('replaces only accepted usage revisions on live pulls and trusts a full owner snapshot', async () => {
    homeSeed.insert('usage_runs', {
      id: 'run',
      project_id: 'A',
      session_id: 'removed',
      ordinal: 0,
      kind: 'launch',
      started_at: T,
      updated_at: T,
      revision: 2,
    });
    homeSeed.insert('usage_run_models', {
      run_id: 'run',
      observed_model: 'initial',
      model_evidence: 'request',
      input: 12,
    });
    const full = { mode: 'full' as const, remoteId: null, cursor: null };
    const live = { mode: 'live' as const, remoteId: 'remote-1', cursor: T };
    const snapshot = await build('attach');
    await applier.apply(snapshot, full);
    const rows = () =>
      host
        .prepare(
          'SELECT revision,observed_model,input FROM usage_runs LEFT JOIN usage_run_models ON run_id=id',
        )
        .all();
    const delta = await build('live');
    const run = delta.tables.usage_runs![0];
    const model = delta.tables.usage_run_models![0];
    model.observed_model = 'updated';
    model.input = 30;
    for (const revision of [1, 2, 3]) {
      run.revision = revision;
      await applier.apply(delta, live);
      expect(rows()).toEqual([
        revision === 3
          ? { revision: 3, observed_model: 'updated', input: 30 }
          : { revision: 2, observed_model: 'initial', input: 12 },
      ]);
    }
    const legacy = await build('detach');
    delete legacy.tables.usage_runs;
    delete legacy.tables.usage_run_models;
    await applier.apply(legacy, full);
    expect(rows()).toEqual([{ revision: 3, observed_model: 'updated', input: 30 }]);
    snapshot.tables.usage_runs![0].revision = 3;
    await applier.apply(snapshot, full);
    expect(rows()).toEqual([{ revision: 3, observed_model: 'initial', input: 12 }]);
    run.revision = 4;
    delta.tables.usage_run_models = [];
    await applier.apply(delta, live);
    expect(rows()).toEqual([{ revision: 4, observed_model: null, input: null }]);
    snapshot.tables.usage_runs = [];
    snapshot.tables.usage_run_models = [];
    await applier.apply(snapshot, full);
    expect(rows()).toEqual([]);
  });

  it('applies a review request and its decision without a project change', async () => {
    const review = (storage: LocalStorageService) =>
      storage.runInSyncTransaction(() => {
        const actor = { projectId: 'A', agentId: 'agent-1' };
        const request = storage.appendGateRequestInTransaction({
          ...actor,
          epics: [],
          attemptId: 'one',
          recipientIds: ['agent-2'],
        });
        const requestId = request.id;
        storage.appendGateReplyInTransaction({ ...actor, requestId, decision: 'approved' });
        return request;
      });
    const applied = await review(homeStorage);
    const full = { mode: 'full' as const, remoteId: null, cursor: null };
    await applier.apply(await build('attach'), full);
    expect(hostStorage.getGateRequestByRef('A', applied.ref!)).toMatchObject({ id: applied.id });

    // The same journal does record a request that is written here.
    const written = await review(hostStorage);
    const { generation, floor } = hostJournal.readAfter('A', null, 0);
    const { entries } = hostJournal.readAfter('A', generation, floor);
    expect(
      entries.flatMap(({ kind, code, ref }) => (kind === 'review_request' ? [[code, ref]] : [])),
    ).toEqual([
      ['requested', written.id],
      ['decided', written.id],
    ]);
  });

  it('keeps attached history immutable across source and row ID conflicts and missing tables', async () => {
    homeSeed.insert('gate_events', {
      id: 'gate-finding',
      project_id: 'A',
      recorded_at: T,
      fact: 'finding',
      request_id: 'request',
      ref: 'C1',
      tier: 'critical',
    });
    const replica = await build('attach');
    const apply = () => applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    await apply();
    const rows = () => host.prepare('SELECT * FROM work_events').all();
    const gates = replica.tables.gate_events!;
    const gateRows = () => host.prepare('SELECT * FROM gate_events ORDER BY id').all();
    expect(gateRows()).toEqual(gates);
    expect(gates).toMatchObject([
      { id: 'gate-A' },
      { id: 'gate-finding', ref: 'C1', tier: 'critical' },
    ]);
    replica.tables.gate_events = gates.map((gate) => ({ ...gate, agent_name: 'changed' }));
    const [original] = replica.tables.work_events!;
    expect(rows()).toEqual([original]);
    replica.tables.work_events = [
      { ...original, actor_name: 'changed' },
      { ...original, id: 'different' },
    ];
    await apply();
    delete replica.tables.work_events;
    delete replica.tables.gate_events;
    await applier.apply(ProjectReplicaV1Schema.parse(replica), {
      mode: 'full',
      remoteId: null,
      cursor: null,
    });
    expect(gateRows()).toEqual(gates);
    expect(rows()).toEqual([original]);
  });

  it.each(['work_events', 'gate_events'] as const)(
    'refuses %s for another project before committing the replica',
    async (table) => {
      const replica = await build('attach');
      replica.tables[table]![0].project_id = 'B';
      await expect(
        applier.apply(replica, { mode: 'full', remoteId: null, cursor: null }),
      ).rejects.toBeInstanceOf(ReplicaApplyError);
      expect(host.prepare("SELECT id FROM projects WHERE id='A'").get()).toBeUndefined();
    },
  );

  it('is a no-op when the same payload is applied twice', async () => {
    const replica = await build('attach');
    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    const before = snapshot(host);

    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });

    expect(snapshot(host)).toEqual(before);
    const events = syncedEvents(host);
    expect(events).toHaveLength(2);
    expect(events[1].payload).toMatchObject({ changedEpicIds: [], deletedEpicIds: [] });
  });

  it('applies swapped positions and deletes sessions of a removed agent with no heir', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    hostSeed.insert('sessions', {
      id: 'host-session-agent-2',
      agent_id: 'agent-2',
      status: 'stopped',
      started_at: T,
      ...stamps,
    });
    hostSeed.insert('usage_runs', {
      id: 'retained',
      project_id: 'A',
      session_id: 'host-session-agent-2',
      ordinal: 0,
      kind: 'launch',
      started_at: T,
      updated_at: T,
      revision: 3,
    });
    hostSeed.insert('epic_time_session_watermarks', {
      session_id: 'host-session-agent-2',
      project_id: 'A',
      last_activity_at: T,
      ...stamps,
    });

    home.exec(`
      UPDATE statuses SET position = -1 WHERE id = 'A-status';
      UPDATE statuses SET position = 0 WHERE id = 'A-status-2';
      UPDATE statuses SET position = 1 WHERE id = 'A-status';
      DELETE FROM agents WHERE id = 'agent-2';
    `);
    homeSeed.seedProfile('profile-new', 'A', 'prov-claude');
    homeSeed.seedAgent('agent-3', 'A', 'profile-new');

    await applier.apply(await build('live'), {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(
      host
        .prepare("SELECT id, position FROM statuses WHERE project_id = 'A' ORDER BY position")
        .all(),
    ).toEqual([
      { id: 'A-status-2', position: 0 },
      { id: 'A-status', position: 1 },
    ]);
    expect(count(host, "SELECT 1 FROM agents WHERE id = 'agent-2'")).toBe(0);
    const retained = () =>
      host.prepare("SELECT revision,capture_state FROM usage_runs WHERE id='retained'").get();
    expect(retained()).toEqual({ revision: 3, capture_state: 'open' });
    homeSeed.insert('usage_runs', {
      id: 'retained',
      project_id: 'A',
      session_id: 'host-session-agent-2',
      ordinal: 0,
      kind: 'launch',
      started_at: T,
      updated_at: T,
      revision: 4,
      capture_state: 'complete',
    });
    await applier.apply(await build('live'), { mode: 'live', remoteId: 'remote-1', cursor: T });
    expect(retained()).toEqual({ revision: 4, capture_state: 'complete' });
    expect(count(host, "SELECT 1 FROM sessions WHERE id = 'host-session-agent-2'")).toBe(0);
    expect(
      host
        .prepare(
          `SELECT a.id, a.provider_config_id, c.provider_id FROM agents a
           JOIN profile_provider_configs c ON c.id = a.provider_config_id
           WHERE a.id = 'agent-3'`,
        )
        .get(),
    ).toEqual({
      id: 'agent-3',
      provider_config_id: 'profile-new-config',
      provider_id: 'host-claude',
    });
    expect(count(host, "SELECT 1 FROM agent_profiles WHERE id = 'profile-new'")).toBe(1);
  });

  it('stops and moves both stale home sessions to the kept family heir until the final pull', async () => {
    home
      .prepare('UPDATE agent_profiles SET family_slug = ? WHERE id IN (?, ?)')
      .run('\tÉQUIPE ', 'profile-a', 'profile-global');
    homeSeed.insert('sessions', {
      id: 'session-2',
      parent_session_id: 'session-1',
      agent_id: 'agent-2',
      status: 'stopped',
      started_at: T,
      ...stamps,
    });
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    home.exec("UPDATE sessions SET status = 'running' WHERE id IN ('session-1', 'session-2')");

    hostSeed.seedProfile('profile-new', 'A', 'host-claude');
    hostSeed.seedAgent('family-heir', 'A', 'profile-new');
    hostSeed.seedAgent('disabled-family-agent', 'A', 'profile-new');
    host.exec(`
      UPDATE agents SET name = 'Zulu' WHERE id = 'family-heir';
      UPDATE agents SET name = 'Alpha', disabled = 1 WHERE id = 'disabled-family-agent';
      UPDATE sessions SET agent_id = 'family-heir';
      DELETE FROM agents WHERE id IN ('agent-1', 'agent-2');
      DELETE FROM profile_provider_configs WHERE profile_id = 'profile-a';
      DELETE FROM agent_profiles WHERE id = 'profile-a';
      UPDATE agent_profiles SET family_slug = 'équipe' WHERE id = 'profile-new';
    `);

    const live = await build('live', hostBuilder);
    const applyLive = () =>
      homeApplier.apply(live, { mode: 'live', remoteId: 'remote-1', cursor: T });
    const readSessions = home.prepare(
      'SELECT id, agent_id, status, ended_at, parent_session_id FROM sessions ORDER BY id',
    );
    await applyLive();

    const moved = readSessions.all();
    expect(moved).toEqual([
      {
        id: 'session-1',
        agent_id: 'family-heir',
        status: 'stopped',
        ended_at: expect.any(String),
        parent_session_id: null,
      },
      {
        id: 'session-2',
        agent_id: 'family-heir',
        status: 'stopped',
        ended_at: expect.any(String),
        parent_session_id: 'session-1',
      },
    ]);
    expect(
      count(home, "SELECT 1 FROM epic_time_session_watermarks WHERE session_id = 'session-1'"),
    ).toBe(1);
    expect(count(home, "SELECT 1 FROM agents WHERE id IN ('agent-1', 'agent-2')")).toBe(0);
    expect(count(home, "SELECT 1 FROM agent_profiles WHERE id = 'profile-a'")).toBe(0);
    await applyLive();
    expect(readSessions.all()).toEqual(moved);

    host.exec(`
      UPDATE sessions SET agent_id = 'disabled-family-agent', ended_at = '${T}';
      UPDATE sessions SET status = 'failed' WHERE id = 'session-1';
    `);
    await homeApplier.apply(await build('detach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });
    expect(readSessions.all()).toEqual([
      {
        id: 'session-1',
        agent_id: 'disabled-family-agent',
        status: 'failed',
        ended_at: T,
        parent_session_id: null,
      },
      {
        id: 'session-2',
        agent_id: 'disabled-family-agent',
        status: 'stopped',
        ended_at: T,
        parent_session_id: 'session-1',
      },
    ]);
  });

  it.each([
    { familySlug: null, scenario: 'with slugless profiles' },
    { familySlug: 'writer', scenario: 'ahead of a family match' },
  ])(
    'moves a failed home session to the same normalized name $scenario',
    async ({ familySlug }) => {
      home.prepare('UPDATE agents SET name = ? WHERE id = ?').run('\tÉditeur ', 'agent-1');
      home
        .prepare("UPDATE agent_profiles SET family_slug = ? WHERE id = 'profile-a'")
        .run(familySlug);
      home
        .prepare('UPDATE sessions SET status = ?, ended_at = ? WHERE id = ?')
        .run('failed', T, 'session-1');
      await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

      hostSeed.seedProfile('profile-new', 'A', 'host-claude');
      hostSeed.seedAgent('same-name-agent', 'A', 'profile-new');
      hostSeed.seedAgent('different-name-agent', 'A', 'profile-a');
      host.exec(`
      UPDATE agents SET name = 'éditeur' WHERE id = 'same-name-agent';
      UPDATE sessions SET agent_id = 'same-name-agent' WHERE id = 'session-1';
      DELETE FROM agents WHERE id = 'agent-1';
    `);
      await homeApplier.apply(await build('live', hostBuilder), {
        mode: 'live',
        remoteId: 'remote-1',
        cursor: T,
      });

      expect(
        home
          .prepare('SELECT agent_id, status, ended_at FROM sessions WHERE id = ?')
          .get('session-1'),
      ).toEqual({ agent_id: 'same-name-agent', status: 'failed', ended_at: T });
    },
  );

  it('carries epic kinds, keeps the local kind for an absent key and writes an explicit null', async () => {
    const full = { mode: 'full', remoteId: null, cursor: null } as const;
    const epicOne = () =>
      host
        .prepare(
          "SELECT title, kind, remediates_epic_id, remediates_task_id FROM epics WHERE id = 'epic-1'",
        )
        .get();
    await applier.apply(await build('attach'), full);
    expect(epicOne()).toEqual({
      title: 'Epic epic-1',
      kind: 'remediation',
      remediates_epic_id: 'source-root',
      remediates_task_id: 'source-task',
    });

    home.prepare("UPDATE epics SET title = 'Renamed' WHERE id = 'epic-1'").run();
    const absent = await build('attach');
    for (const row of absent.tables.epics) {
      delete row.kind;
      delete row.remediates_epic_id;
      delete row.remediates_task_id;
    }
    await applier.apply(absent, full);
    expect(epicOne()).toEqual({
      title: 'Renamed',
      kind: 'remediation',
      remediates_epic_id: 'source-root',
      remediates_task_id: 'source-task',
    });

    home
      .prepare(
        "UPDATE epics SET kind = NULL, remediates_epic_id = NULL, remediates_task_id = NULL WHERE id = 'epic-1'",
      )
      .run();
    await applier.apply(await build('attach'), full);
    expect(epicOne()).toEqual({
      title: 'Renamed',
      kind: null,
      remediates_epic_id: null,
      remediates_task_id: null,
    });
  });

  it('applies a relation-only change without touching epics', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    const epicsBefore = host.prepare('SELECT * FROM epics ORDER BY id').all();
    home.exec(`
      DELETE FROM epic_relations WHERE id = 'relation-internal';
      INSERT INTO epic_relations (id, left_epic_id, right_epic_id, type, direction, created_by, created_at, updated_at)
      VALUES ('relation-recreated', 'epic-1', 'epic-2', 'blocks', 'left_to_right', 'agent', '${T}', '${T}');
    `);

    const [summary] = await applier.apply(await build('live'), {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(
      host.prepare("SELECT id, type FROM epic_relations WHERE left_epic_id = 'epic-1'").all(),
    ).toEqual([{ id: 'relation-recreated', type: 'blocks' }]);
    expect(host.prepare('SELECT * FROM epics ORDER BY id').all()).toEqual(epicsBefore);
    expect(summary).toEqual({
      projectId: 'A',
      changedEpicIds: [],
      deletedEpicIds: [],
      linkChangedEpicIds: [],
      skippedUnknownSkillCount: 0,
    });
  });

  it('keeps external task and managed subtask links of mirrored epics across live and full applies', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    hostSeed.insert('external_task_links', {
      id: 'link-1',
      epic_id: 'epic-1',
      project_id: 'A',
      provider: 'jira',
      remote_scope_key: 'site',
      remote_task_id: 'JIRA-1',
      source_snapshot: '{}',
      ...stamps,
    });
    hostSeed.insert('external_managed_subtask_links', {
      id: 'subtask-link-1',
      epic_id: 'epic-2',
      epic_id_snapshot: 'epic-2',
      parent_epic_id_snapshot: 'epic-1',
      parent_source_link_id_snapshot: 'link-1',
      connection_id_snapshot: 'connection-1',
      provider: 'jira',
      remote_scope_key: 'site',
      work_area_remote_id: 'area',
      parent_remote_task_id: 'JIRA-1',
      connection_generation: 1,
      sync_setting_revision: 1,
      ownership_token: 'token',
      desired_version: 1,
      desired_fingerprint: 'fp',
      ...stamps,
    });
    home.exec(`UPDATE epics SET title = 'Renamed', version = 2 WHERE id IN ('epic-1', 'epic-2')`);

    const [live] = await applier.apply(await build('live'), {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
    });
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(live.changedEpicIds).toEqual(['epic-1', 'epic-2']);
    expect(host.prepare('SELECT id, epic_id FROM external_task_links').all()).toEqual([
      { id: 'link-1', epic_id: 'epic-1' },
    ]);
    expect(host.prepare('SELECT id, epic_id FROM external_managed_subtask_links').all()).toEqual([
      { id: 'subtask-link-1', epic_id: 'epic-2' },
    ]);
    expect(host.prepare("SELECT title, version FROM epics WHERE id = 'epic-1'").get()).toEqual({
      title: 'Renamed',
      version: 2,
    });
  });

  it('appends exactly one remote.project.synced event with the deleted epic IDs and no epic events', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    home.exec(`DELETE FROM epics WHERE id = 'epic-2'`);

    const [summary] = await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    const events = syncedEvents(host);
    expect(events.map((event) => event.name)).toEqual([
      'remote.project.synced',
      'remote.project.synced',
    ]);
    expect(events[1].payload).toEqual({
      projectId: 'A',
      workspaceId: WORKSPACE_ID,
      remoteId: 'remote-1',
      changedEpicIds: [],
      deletedEpicIds: ['epic-2'],
      linkChangedEpicIds: [],
      cursor: T,
    });
    expect(summary.deletedEpicIds).toEqual(['epic-2']);
    expect(emitted.map((event) => event.payload)).toEqual(events.map((event) => event.payload));
    expect(count(host, "SELECT 1 FROM epics WHERE id = 'epic-2'")).toBe(0);
  });

  it('deletes on a live apply only what the host ID sets no longer contain', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    home.exec(`
      DELETE FROM epic_comments WHERE id = 'comment-1';
      DELETE FROM epics WHERE id = 'epic-2';
      DELETE FROM epic_time_segments WHERE id = 'segment-settled';
    `);
    const feed = await homeBuilder.build({
      projectIds: ['A'],
      scope: 'live',
      changedSince: '9999-12-31T00:00:00.000Z',
      includeIdSets: true,
    });
    if (!feed.ok) throw new Error(JSON.stringify(feed.errors));

    const [withoutSets] = await applier.apply(feed.replica, {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
    });
    expect(withoutSets.deletedEpicIds).toEqual([]);
    expect(count(host, "SELECT 1 FROM epics WHERE id = 'epic-2'")).toBe(1);

    const [withSets] = await applier.apply(feed.replica, {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
      idSets: feed.idSets,
    });

    expect(withSets.deletedEpicIds).toEqual(['epic-2']);
    expect(count(host, "SELECT 1 FROM epics WHERE id = 'epic-2'")).toBe(0);
    expect(count(host, "SELECT 1 FROM epic_comments WHERE id = 'comment-1'")).toBe(0);
    expect(count(host, "SELECT 1 FROM epic_time_segments WHERE id = 'segment-settled'")).toBe(0);
    expect(count(host, "SELECT 1 FROM epics WHERE id = 'epic-1'")).toBe(1);
  });

  describe('tracks', () => {
    const trackData = {
      projectId: 'A',
      name: 'Feature',
      slug: 'feature',
      branch: 'track/feature',
      baseBranch: 'main',
      baseSha: 'deadbeef',
      status: 'active' as const,
    };
    const full = { mode: 'full', remoteId: null, cursor: null } as const;
    const live = { mode: 'live', remoteId: 'remote-1', cursor: T } as const;
    const request = {
      projectId: 'A',
      name: 'Feature',
      requestId: 'request',
      sourceSessionId: 'session-1',
      expectedAgentId: 'agent-1',
      baseBranch: 'main',
    };

    it('carries fork identity before the child arrives and through both handoff directions', async () => {
      await applier.apply(await build('attach'), full);
      const { track } = await hostStorage.reserveTrackFork(request, { ...trackData, id: 'fork' });
      const copy = await hostStorage.createAgent({
        projectId: 'A',
        trackId: track.id,
        profileId: 'profile-a',
        providerConfigId: 'profile-a-config',
        name: 'Copy',
      });
      await hostStorage.runInSyncTransaction(() => {
        hostStorage.activateTrackInTransaction(track.id, {
          branch: track.branch,
          baseBranch: track.baseBranch,
          baseSha: track.baseSha,
          ownerAgentId: null,
          disabledAgentIds: [],
          agentCopies: new Map([[request.expectedAgentId, copy]]),
        });
        hostSeed.insert('sessions', {
          id: 'fork-child',
          agent_id: copy.id,
          parent_session_id: request.sourceSessionId,
          status: 'stopped',
          started_at: T,
          ...stamps,
        });
        hostStorage.bindTrackForkChildInTransaction(track.id, 'fork-child');
      });
      const state = await hostStorage.findTrackFork(request);
      const pull = await build('live', hostBuilder);
      expect(pull.tables).not.toHaveProperty('sessions');
      await homeApplier.apply(pull, live);
      expect(await homeStorage.isForkTrack(track.id)).toBe(true);
      expect(await homeStorage.findTrackFork(request)).toEqual(state);
      expect(count(home, "SELECT 1 FROM sessions WHERE id = 'fork-child'")).toBe(0);

      await homeApplier.apply(await build('detach', hostBuilder), full);
      expect(count(home, "SELECT 1 FROM sessions WHERE id = 'fork-child'")).toBe(1);
      await applier.apply(await build('attach'), full);
      expect(await hostStorage.findTrackFork(request)).toEqual(state);
    });

    it('allows a new track to reuse a removed fork request between live pulls', async () => {
      await applier.apply(await build('attach'), full);
      await hostStorage.reserveTrackFork(request, { ...trackData, id: 'first' });
      await homeApplier.apply(await build('live', hostBuilder), live);
      await hostStorage.deleteTrack('first');
      const replacement = await hostStorage.reserveTrackFork(request, { ...trackData, id: 'next' });
      await homeApplier.apply(await build('live', hostBuilder), live);
      expect(await homeStorage.findTrackFork(request)).toEqual(replacement);
    });

    it('treats a track from a sender without fork columns as ordinary', async () => {
      const { id } = await homeStorage.createTrack(trackData);
      const legacy = await build('attach');
      for (const row of legacy.tables.tracks ?? []) {
        delete row.fork_request_id;
        delete row.fork_source_session_id;
        delete row.fork_source_agent_id;
        delete row.fork_requested_name;
        delete row.fork_requested_base_branch;
        delete row.fork_copied_agent_id;
        delete row.fork_child_session_id;
      }
      await applier.apply(legacy, full);
      expect(await hostStorage.isForkTrack(id)).toBe(false);
    });

    it('round-trips track records and their members on attach and detach', async () => {
      const { id } = await homeStorage.createTrack(trackData);
      const agent = await homeStorage.createAgent({
        projectId: 'A',
        trackId: id,
        profileId: 'profile-a',
        providerConfigId: 'profile-a-config',
        name: 'Track owner',
      });
      await homeStorage.updateTrack(id, { ownerAgentId: agent.id });
      const team = await new TeamsStore(drizzle(home)).createTeam({
        projectId: 'A',
        trackId: id,
        name: 'Builders',
        teamLeadAgentId: agent.id,
        memberAgentIds: [agent.id],
      });
      const epic = await homeStorage.createEpic({
        projectId: 'A',
        trackId: id,
        title: 'Track issue',
        statusId: 'A-status',
        agentId: agent.id,
        description: null,
        data: null,
        tags: [],
      });
      await homeStorage.createWorktree({
        projectId: 'A',
        trackId: id,
        name: 'feature',
        path: '/tmp/track/feature',
        branch: trackData.branch,
        baseBranch: trackData.baseBranch,
        baseSha: trackData.baseSha,
        createdByType: 'user',
      });

      const review = await homeStorage.createReview(createReviewInput('A', { trackId: id }));
      const attach = await build('attach');
      expect(attach.tables).not.toHaveProperty('worktrees');
      await applier.apply(attach, full);
      expect(await hostStorage.getTrackBySlug('A', 'FeAtUrE')).toMatchObject({
        ...trackData,
        id,
        ownerAgentId: agent.id,
      });
      expect(await hostStorage.getAgent(agent.id)).toMatchObject({ trackId: id });
      expect(await new TeamsStore(drizzle(host)).getTeam(team.id)).toMatchObject({
        trackId: id,
        members: [expect.objectContaining({ agentId: agent.id })],
      });
      expect(await hostStorage.getEpic(epic.id)).toMatchObject({ trackId: id });
      expect(await hostStorage.listWorktrees('A')).toEqual([]);

      expect(await hostStorage.getActiveReview('A', id)).toMatchObject(review);
      host.exec("UPDATE reviews SET status = 'closed' WHERE project_id = 'A'");
      const main = await hostStorage.createReview(createReviewInput('A'));
      const next = await hostStorage.createReview(createReviewInput('A', { trackId: id }));
      await hostStorage.updateTrack(id, { baseSha: 'feedbeef' });
      const detach = await build('detach', hostBuilder);
      expect(detach.tables.agents).toContainEqual(
        expect.objectContaining({ id: agent.id, track_id: id }),
      );
      expect(detach.tables.teams).toContainEqual(
        expect.objectContaining({ id: team.id, track_id: id }),
      );
      expect(detach.tables.epics).toContainEqual(
        expect.objectContaining({ id: epic.id, track_id: id }),
      );
      await homeApplier.apply(detach, full);
      expect(await homeStorage.getActiveReview('A', null)).toMatchObject(main);
      expect(await homeStorage.getActiveReview('A', id)).toMatchObject(next);
      expect(await homeStorage.listTracks('A')).toMatchObject([
        { id, ownerAgentId: agent.id, baseSha: 'feedbeef' },
      ]);
    });

    it('keeps review history and comments when a live pull prunes a track', async () => {
      const { id } = await homeStorage.createTrack(trackData);
      const kept = await homeStorage.createTrack({
        ...trackData,
        name: 'Other',
        slug: 'other',
        branch: 'track/other',
      });
      const other = await homeStorage.createReview(createReviewInput('A', { trackId: kept.id }));
      home.prepare("UPDATE reviews SET track_id = ? WHERE id = 'review-1'").run(id);
      const closed = await homeStorage.createReview(
        createReviewInput('A', { trackId: id, status: 'closed' }),
      );
      const main = await homeStorage.createReview(createReviewInput('A'));
      await applier.apply(await build('attach'), full);
      await hostStorage.deleteTrack(id);

      const replica = await build('live', hostBuilder);
      expect(replica.tables).not.toHaveProperty('reviews');
      await homeApplier.apply(replica, live);

      expect(await homeStorage.listTracks('A')).toEqual([kept]);
      expect(await homeStorage.getActiveReview('A', kept.id)).toMatchObject(other);
      for (const reviewId of ['review-1', closed.id]) {
        expect(await homeStorage.getReview(reviewId)).toMatchObject({
          status: 'closed',
          trackId: null,
        });
      }
      expect(await homeStorage.getActiveReview('A', null)).toMatchObject(main);
      expect(home.prepare('SELECT review_id FROM review_comments').all()).toEqual([
        { review_id: 'review-1' },
      ]);
    });

    it('applies the first live pull of a track and assigns its owner after its agent', async () => {
      await applier.apply(await build('attach'), full);
      const { id } = await hostStorage.createTrack(trackData);
      const owner = await hostStorage.createAgent({
        projectId: 'A',
        trackId: id,
        profileId: 'profile-a',
        providerConfigId: 'profile-a-config',
        name: 'Track owner',
      });
      await hostStorage.updateTrack(id, { ownerAgentId: owner.id });
      host.prepare("UPDATE epics SET track_id = ? WHERE id = 'epic-1'").run(id);

      const replica = await build('live', hostBuilder);
      expect(replica.tables).not.toHaveProperty('teams');
      await homeApplier.apply(replica, live);
      expect(await homeStorage.getTrack(id)).toMatchObject({ ownerAgentId: owner.id });
      expect(await homeStorage.getAgent(owner.id)).toMatchObject({ trackId: id });
      expect(await homeStorage.getEpic('epic-1')).toMatchObject({ trackId: id });
    });

    it('replaces a track using the same slug, cascades its teams, and keeps omitted epics', async () => {
      const { id } = await homeStorage.createTrack(trackData);
      home.prepare("UPDATE agents SET track_id = ? WHERE id = 'agent-2'").run(id);
      await homeStorage.updateTrack(id, { ownerAgentId: 'agent-2' });
      home.prepare("UPDATE teams SET track_id = ? WHERE id = 'team-1'").run(id);
      home.prepare("UPDATE epics SET track_id = ? WHERE id = 'epic-1'").run(id);
      await applier.apply(await build('attach'), full);

      await expect(hostStorage.deleteTrack(id)).rejects.toThrow('FOREIGN KEY');
      host.prepare("DELETE FROM agents WHERE id = 'agent-2'").run();
      expect(await hostStorage.getTrack(id)).toMatchObject({ ownerAgentId: null });
      await hostStorage.deleteTrack(id);
      const replacement = await hostStorage.createTrack({ ...trackData, slug: 'FEATURE' });
      const feed = await hostBuilder.build({
        projectIds: ['A'],
        scope: 'live',
        changedSince: '9999-12-31T00:00:00.000Z',
      });
      if (!feed.ok) throw new Error(JSON.stringify(feed.errors));
      expect(feed.replica.tables.epics).toEqual([]);
      await homeApplier.apply(feed.replica, live);

      expect(await homeStorage.listTracks('A')).toEqual([replacement]);
      expect(count(home, "SELECT 1 FROM agents WHERE id = 'agent-2'")).toBe(0);
      expect(count(home, "SELECT 1 FROM teams WHERE id = 'team-1'")).toBe(0);
      expect(await homeStorage.getEpic('epic-1')).toMatchObject({ trackId: null });
    });

    it('does not reassign history to a Main agent with the same name when pruning a track agent', async () => {
      const { id } = await homeStorage.createTrack(trackData);
      home
        .prepare("UPDATE agents SET track_id = ?, name = 'Agent agent-1' WHERE id = 'agent-2'")
        .run(id);
      homeSeed.insert('sessions', {
        id: 'track-history',
        agent_id: 'agent-2',
        status: 'stopped',
        started_at: T,
        ended_at: T,
        ...stamps,
      });
      await applier.apply(await build('attach'), full);
      host.exec(
        "DELETE FROM sessions WHERE id = 'track-history'; DELETE FROM agents WHERE id = 'agent-2';",
      );

      await homeApplier.apply(await build('live', hostBuilder), live);

      expect(
        home.prepare("SELECT agent_id FROM sessions WHERE id = 'track-history'").get(),
      ).toBeUndefined();
    });

    it('accepts a legacy replica that omits the track table and columns', async () => {
      const legacy = await build('attach');
      delete legacy.tables.tracks;
      for (const row of [
        ...legacy.tables.agents,
        ...legacy.tables.teams,
        ...legacy.tables.epics,
        ...legacy.tables.reviews,
      ]) {
        delete row.track_id;
      }

      await applier.apply(legacy, full);
      expect(await build('attach', hostBuilder)).toMatchObject({
        tables: {
          tracks: [],
          reviews: [expect.objectContaining({ id: 'review-1', track_id: null })],
          agents: [
            expect.objectContaining({ id: 'agent-1', track_id: null }),
            expect.objectContaining({ id: 'agent-2', track_id: null }),
          ],
          teams: [expect.objectContaining({ id: 'team-1', track_id: null })],
          epics: [
            expect.objectContaining({ id: 'epic-1', track_id: null }),
            expect.objectContaining({ id: 'epic-2', track_id: null }),
          ],
        },
      });
    });
  });

  describe('project settings slices', () => {
    const v1 = { templateSlug: 'kit', installedVersion: '1.0.0' };
    const v2 = { templateSlug: 'kit', installedVersion: '2.0.0' };
    const setMap = (db: Database.Database, key: string, map: Record<string, unknown>) =>
      db
        .prepare(
          `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(randomUUID(), key, JSON.stringify(map), T, T);
    const settingMaps = (db: Database.Database): Record<string, unknown> =>
      Object.fromEntries(
        (
          db
            .prepare(
              `SELECT key, value FROM settings WHERE key IN (
                 'initialSessionPromptIds', 'autoClean.statusIds', 'messagePool.projects',
                 'registryTemplates', 'projectPresets', 'projectActivePresets') ORDER BY key`,
            )
            .all() as Array<{ key: string; value: string }>
        ).map((row) => [row.key, JSON.parse(row.value)]),
      );

    beforeEach(async () => {
      setMap(home, 'initialSessionPromptIds', { A: 'prompt-a' });
      setMap(home, 'registryTemplates', { A: v1, B: v1 });
      await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
      setMap(host, 'registryTemplates', { A: v2 });
      setMap(host, 'projectPresets', {});
      setMap(host, 'projectActivePresets', { A: 'Fast' });
      setMap(host, 'autoClean.statusIds', { A: ['A-status-2'] });
      setMap(host, 'initialSessionPromptIds', { A: 'prompt-global' });
      setMap(host, 'messagePool.projects', { A: { enabled: true } });
    });

    it('takes only the template slices on a live pull, and every slice on detach', async () => {
      await homeApplier.apply(await build('live', hostBuilder), {
        mode: 'live',
        remoteId: 'remote-1',
        cursor: T,
      });

      expect(settingMaps(home)).toEqual({
        registryTemplates: { A: v2, B: v1 },
        projectPresets: { B: [] },
        projectActivePresets: { A: 'Fast' },
        'autoClean.statusIds': { A: ['A-status'] },
        initialSessionPromptIds: { A: 'prompt-a' },
      });

      await homeApplier.apply(await build('detach', hostBuilder), {
        mode: 'full',
        remoteId: 'remote-1',
        cursor: T,
      });

      expect(settingMaps(home)).toEqual({
        registryTemplates: { A: v2, B: v1 },
        projectPresets: { B: [] },
        projectActivePresets: { A: 'Fast' },
        'autoClean.statusIds': { A: ['A-status-2'] },
        initialSessionPromptIds: { A: 'prompt-global' },
        'messagePool.projects': { A: { enabled: true } },
      });
    });

    it('leaves every slice alone on a live replica without project settings', async () => {
      const before = settingMaps(home);
      const replica = await build('live', hostBuilder);
      const { project_settings: _settings, ...tables } = replica.tables;

      await homeApplier.apply(
        { ...replica, tables },
        { mode: 'live', remoteId: 'remote-1', cursor: T },
      );

      expect(settingMaps(home)).toEqual(before);
    });
  });

  it('a home resnapshot ignores VM env and scope rows', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    const state = () => ({
      env: home.prepare('SELECT id, env FROM providers ORDER BY id').all(),
      scopes: home
        .prepare('SELECT * FROM provider_env_scopes ORDER BY provider_id, env_key, project_id')
        .all(),
    });
    const before = state();
    host.exec(`
      UPDATE providers SET env = json_set(env, '$.API_KEY', 'vm-rotated', '$.VM_ONLY', 'vm') WHERE name = 'claude';
      DELETE FROM provider_env_scopes;
    `);
    await homeApplier.apply(await build('attach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
      keepInstanceConfig: true,
    });
    expect(state()).toEqual(before);
  });

  it('leaves instance settings alone when asked to keep them', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    host.exec(`
      UPDATE settings SET value = 'true' WHERE key = 'messagePool.enabled';
      UPDATE settings SET value = '60000' WHERE key = 'activity.idleTimeoutMs';
      UPDATE settings SET value = '5000' WHERE key = 'terminal.scrollback.lines';
      UPDATE settings SET value = '131072' WHERE key = 'terminal.seeding.maxBytes';
      UPDATE settings SET value = 'tty' WHERE key = 'terminal.inputMode';
      UPDATE settings SET value = 'true' WHERE key = 'terminal.suppressCtrlCWithSelection';
      UPDATE settings SET value = 'true' WHERE key = 'skills.syncOnStartup';
      UPDATE settings SET value = 'true' WHERE key = 'messaging.followNote';
    `);
    const before = instanceSettingsRows(host);

    await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
      keepInstanceConfig: true,
    });

    expect(instanceSettingsRows(host)).toEqual(before);
  });

  it('merges effective registered switches at Connect and keeps VM-only switches across reconnect', async () => {
    host
      .prepare(
        "INSERT INTO settings (id, key, value, created_at, updated_at) VALUES ('host-switches', 'skills.sources', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify({ microsoft: false, 'host-only': false }), T, T);
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    // The stored encodings match what the settings writers produce, so the
    // host's readers decode the same effective values home operates on.
    expect(instanceSettingsRows(host)).toEqual({
      ...instanceSettingsRows(home),
      'skills.sources': {
        ...builtInsOn,
        'host-only': false,
      },
    });

    home.exec(`
      UPDATE settings SET value = 'true' WHERE key = 'messagePool.enabled';
      UPDATE settings SET value = '25000' WHERE key = 'messagePool.delayMs';
      UPDATE settings SET value = '60000' WHERE key = 'activity.idleTimeoutMs';
      UPDATE settings SET value = '"[Edited] {agent_name}: {epic_title}"' WHERE key = 'events.epicAssigned.template';
      UPDATE settings SET value = '{"community": true, "team": false}' WHERE key = 'skills.sources';
      UPDATE settings SET value = '1200' WHERE key = 'terminal.scrollback.lines';
      UPDATE settings SET value = '131072' WHERE key = 'terminal.seeding.maxBytes';
      UPDATE settings SET value = 'tty' WHERE key = 'terminal.inputMode';
      UPDATE settings SET value = 'true' WHERE key = 'terminal.suppressCtrlCWithSelection';
      UPDATE settings SET value = 'true' WHERE key = 'skills.syncOnStartup';
      UPDATE settings SET value = 'true' WHERE key = 'messaging.followNote';
    `);

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(instanceSettingsRows(host)).toEqual({
      ...instanceSettingsRows(home),
      'skills.sources': {
        ...builtInsOn,
        'host-only': false,
      },
    });
    expect(instanceSettingsRows(host)).toMatchObject({
      'messagePool.enabled': true,
      'messagePool.delayMs': 25000,
      'activity.idleTimeoutMs': 60000,
      'events.epicAssigned.template': '[Edited] {agent_name}: {epic_title}',
      'skills.sources': { microsoft: true, 'host-only': false },
      'terminal.scrollback.lines': 1200,
      'terminal.seeding.maxBytes': 131072,
      'terminal.inputMode': 'tty',
      'terminal.suppressCtrlCWithSelection': true,
      'skills.syncOnStartup': true,
      'messaging.followNote': true,
    });
  });

  it('never writes instance settings on a detach apply', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    const before = instanceSettingsRows(home);

    const detach = await build('detach', hostBuilder);
    expect(detach.tables).not.toHaveProperty('instance_settings');
    await homeApplier.apply(detach, { mode: 'full', remoteId: 'remote-1', cursor: T });

    expect(instanceSettingsRows(home)).toEqual(before);
  });

  it('merges provider catalogs additively, case-insensitively and idempotently', async () => {
    hostSeed.insert('provider_models', {
      id: 'host-model-opus',
      provider_id: 'host-claude',
      name: 'Opus-4',
      position: 0,
      ...stamps,
    });
    hostSeed.insert('provider_models', {
      id: 'host-model-sonnet',
      provider_id: 'host-claude',
      name: 'SONNET-4',
      position: 1,
      ...stamps,
    });
    hostSeed.insert('provider_efforts', {
      id: 'host-effort-high',
      provider_id: 'host-claude',
      name: 'high',
      position: 0,
      ...stamps,
    });
    homeSeed.insert('provider_models', {
      id: 'model-sonnet',
      provider_id: 'prov-claude',
      name: 'sonnet-4',
      position: 0,
      ...stamps,
    });
    homeSeed.insert('provider_models', {
      id: 'model-haiku',
      provider_id: 'prov-claude',
      name: 'haiku-4',
      position: 1,
      ...stamps,
    });
    homeSeed.insert('provider_efforts', {
      id: 'effort-low',
      provider_id: 'prov-claude',
      name: 'low',
      position: 0,
      ...stamps,
    });
    hostSeed.insert('provider_efforts', {
      id: 'host-effort-low',
      provider_id: 'host-claude',
      name: 'LOW',
      position: 1,
      ...stamps,
    });
    home.exec(
      "UPDATE agents SET model_override = 'sonnet-4', effort_override = 'low' WHERE id = 'agent-1'",
    );

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    // A host case-variant wins the catalog row; the copied agent keeps its exact
    // launch strings, which the agent pickers match case-insensitively.
    expect(
      host.prepare("SELECT model_override, effort_override FROM agents WHERE id = 'agent-1'").get(),
    ).toEqual({ model_override: 'sonnet-4', effort_override: 'low' });

    const models = () =>
      host
        .prepare(
          `SELECT pm.name, pm.position FROM provider_models pm
           JOIN providers p ON p.id = pm.provider_id WHERE p.name = 'claude' ORDER BY pm.position`,
        )
        .all();
    const efforts = () =>
      host
        .prepare(
          `SELECT pe.name, pe.position FROM provider_efforts pe
           JOIN providers p ON p.id = pe.provider_id WHERE p.name = 'claude' ORDER BY pe.position`,
        )
        .all();
    // The host's rows and positions survive; the case-variant is not
    // duplicated; new rows append in source order.
    expect(models()).toEqual([
      { name: 'Opus-4', position: 0 },
      { name: 'SONNET-4', position: 1 },
      { name: 'haiku-4', position: 2 },
    ]);
    expect(efforts()).toEqual([
      { name: 'high', position: 0 },
      { name: 'LOW', position: 1 },
    ]);

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(models()).toEqual([
      { name: 'Opus-4', position: 0 },
      { name: 'SONNET-4', position: 1 },
      { name: 'haiku-4', position: 2 },
    ]);
    expect(efforts()).toEqual([
      { name: 'high', position: 0 },
      { name: 'LOW', position: 1 },
    ]);
  });

  it('overwrites provider scalars from home, including null, and skips an invalid launch JSON', async () => {
    host.exec("UPDATE providers SET auto_compact_threshold = 85 WHERE name = 'claude'");
    home.exec(
      `UPDATE providers SET auto_compact_threshold = 42, claude_launch_settings_json = '{"tui":"default"}' WHERE name = 'claude'`,
    );
    const scalars = () =>
      host
        .prepare(
          "SELECT auto_compact_threshold, claude_launch_settings_json FROM providers WHERE name = 'claude'",
        )
        .get() as {
        auto_compact_threshold: number | null;
        claude_launch_settings_json: string | null;
      };

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(scalars()).toEqual({
      auto_compact_threshold: 42,
      claude_launch_settings_json: '{"tui":"default"}',
    });

    // A home edit reaches the host at the next connect.
    home.exec("UPDATE providers SET auto_compact_threshold = 55 WHERE name = 'claude'");
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(scalars()?.auto_compact_threshold).toBe(55);

    // An explicit null travels too.
    home.exec("UPDATE providers SET auto_compact_threshold = NULL WHERE name = 'claude'");
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(scalars()?.auto_compact_threshold).toBeNull();

    // An invalid launch JSON is skipped with a warning; the threshold still lands.
    home.exec(
      `UPDATE providers SET auto_compact_threshold = 66, claude_launch_settings_json = '{not json' WHERE name = 'claude'`,
    );
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(scalars()).toEqual({
      auto_compact_threshold: 66,
      claude_launch_settings_json: '{"tui":"default"}',
    });
  });

  it("reconciles provider plugin defaults to exactly home's set for referenced providers", async () => {
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-claude',
      plugin_id: 'plugin-keep',
      enabled: 1,
      ...stamps,
    });
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-claude',
      plugin_id: 'plugin-flip',
      enabled: 0,
      ...stamps,
    });
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-claude',
      plugin_id: 'plugin-remove',
      enabled: 1,
      ...stamps,
    });
    // Referenced with no home rows: the whole host set clears.
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-codex',
      plugin_id: 'plugin-codex-host-only',
      enabled: 1,
      ...stamps,
    });
    // A provider outside the payload keeps its policy.
    hostSeed.insert('providers', {
      id: 'host-other',
      name: 'other',
      mcp_configured: 0,
      env: null,
      ...stamps,
    });
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-other',
      plugin_id: 'plugin-other',
      enabled: 1,
      ...stamps,
    });
    homeSeed.insert('provider_plugin_defaults', {
      provider_id: 'prov-claude',
      plugin_id: 'plugin-keep',
      enabled: 1,
      ...stamps,
    });
    homeSeed.insert('provider_plugin_defaults', {
      provider_id: 'prov-claude',
      plugin_id: 'plugin-flip',
      enabled: 1,
      ...stamps,
    });

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(
      host
        .prepare(
          `SELECT p.name AS provider, d.plugin_id, d.enabled FROM provider_plugin_defaults d
           JOIN providers p ON p.id = d.provider_id ORDER BY p.name, d.plugin_id`,
        )
        .all(),
    ).toEqual([
      { provider: 'claude', plugin_id: 'plugin-flip', enabled: 1 },
      { provider: 'claude', plugin_id: 'plugin-keep', enabled: 1 },
      { provider: 'other', plugin_id: 'plugin-other', enabled: 1 },
    ]);
  });

  it('preserves VM-owned settings and defaults in a mixed-ownership attach', async () => {
    home.exec("UPDATE providers SET vm_owned = 1 WHERE id = 'prov-codex'");
    const vmEnv = (await hostStorage.getProvider('host-codex')).env;
    for (const providerId of ['host-claude', 'host-codex']) {
      hostSeed.insert('provider_plugin_defaults', {
        provider_id: providerId,
        plugin_id: 'vm-default',
        enabled: 1,
        ...stamps,
      });
    }
    homeSeed.insert('provider_plugin_defaults', {
      provider_id: 'prov-claude',
      plugin_id: 'home-default',
      enabled: 0,
      ...stamps,
    });
    const replica = await build('attach');
    // Even a stray default cannot grant authority without a provider_settings row.
    replica.tables.provider_plugin_defaults.push({
      providerName: 'codex',
      plugin_id: 'vm-default',
      enabled: 0,
      ...stamps,
    });

    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });

    expect((await hostStorage.getProvider('host-codex')).env).toEqual(vmEnv);
    expect((await hostStorage.getProvider('host-claude')).env).toEqual({
      API_KEY: 'secret-a',
      UNSCOPED: 'x',
    });
    expect(
      host
        .prepare(
          'SELECT provider_id, plugin_id, enabled FROM provider_plugin_defaults ORDER BY provider_id',
        )
        .all(),
    ).toEqual([
      { provider_id: 'host-claude', plugin_id: 'home-default', enabled: 0 },
      { provider_id: 'host-codex', plugin_id: 'vm-default', enabled: 1 },
    ]);
  });

  it('round-trips project plugin overrides, including a reset to inherit', async () => {
    homeSeed.insert('project_provider_plugin_overrides', {
      project_id: 'A',
      provider_id: 'prov-claude',
      plugin_id: 'plugin-x',
      enabled: 1,
      ...stamps,
    });

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(
      host
        .prepare(
          'SELECT project_id, provider_id, plugin_id, enabled FROM project_provider_plugin_overrides',
        )
        .all(),
    ).toEqual([{ project_id: 'A', provider_id: 'host-claude', plugin_id: 'plugin-x', enabled: 1 }]);

    // On the VM the user resets plugin-x to inherit and disables another plugin.
    host
      .prepare('DELETE FROM project_provider_plugin_overrides WHERE plugin_id = ?')
      .run('plugin-x');
    hostSeed.insert('project_provider_plugin_overrides', {
      project_id: 'A',
      provider_id: 'host-codex',
      plugin_id: 'plugin-y',
      enabled: 0,
      ...stamps,
    });

    await homeApplier.apply(await build('detach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(
      home
        .prepare(
          'SELECT project_id, provider_id, plugin_id, enabled FROM project_provider_plugin_overrides',
        )
        .all(),
    ).toEqual([{ project_id: 'A', provider_id: 'prov-codex', plugin_id: 'plugin-y', enabled: 0 }]);
  });

  it("leaves home's threshold, catalogs and plugin defaults untouched on a resnapshot", async () => {
    homeSeed.insert('provider_models', {
      id: 'model-home',
      provider_id: 'prov-claude',
      name: 'home-model',
      position: 0,
      ...stamps,
    });
    home.exec("UPDATE providers SET auto_compact_threshold = 42 WHERE name = 'claude'");
    homeSeed.insert('provider_plugin_defaults', {
      provider_id: 'prov-claude',
      plugin_id: 'plugin-home',
      enabled: 1,
      ...stamps,
    });
    const homeInstance = () => ({
      threshold: home
        .prepare("SELECT auto_compact_threshold FROM providers WHERE name = 'claude'")
        .get() as { auto_compact_threshold: number | null },
      models: home.prepare('SELECT name, position FROM provider_models ORDER BY position').all(),
      defaults: home
        .prepare('SELECT plugin_id, enabled FROM provider_plugin_defaults ORDER BY plugin_id')
        .all(),
    });

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    // The VM edits its own instance config after the connect.
    host.exec(`
      UPDATE providers SET auto_compact_threshold = 99 WHERE name = 'claude';
      UPDATE epics SET title = 'Host edited' WHERE id = 'epic-1';
    `);
    hostSeed.insert('provider_models', {
      id: 'host-model-extra',
      provider_id: 'host-claude',
      name: 'host-extra-model',
      position: 5,
      ...stamps,
    });
    hostSeed.insert('provider_plugin_defaults', {
      provider_id: 'host-claude',
      plugin_id: 'plugin-host',
      enabled: 1,
      ...stamps,
    });
    const before = homeInstance();

    await homeApplier.apply(await build('attach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
      keepInstanceConfig: true,
    });

    // The project data arrived; home's instance config did not move.
    expect(home.prepare("SELECT title FROM epics WHERE id = 'epic-1'").get()).toEqual({
      title: 'Host edited',
    });
    expect(homeInstance()).toEqual(before);
    expect(before.models.length).toBe(1);
    expect(before.threshold.auto_compact_threshold).toBe(42);
  });

  it('refuses a missing referenced provider leaving no catalog or policy writes', async () => {
    homeSeed.insert('provider_models', {
      id: 'model-sonnet',
      provider_id: 'prov-claude',
      name: 'sonnet-4',
      position: 0,
      ...stamps,
    });
    homeSeed.insert('provider_plugin_defaults', {
      provider_id: 'prov-claude',
      plugin_id: 'plugin-a',
      enabled: 1,
      ...stamps,
    });
    homeSeed.insert('project_provider_plugin_overrides', {
      project_id: 'A',
      provider_id: 'prov-claude',
      plugin_id: 'plugin-b',
      enabled: 1,
      ...stamps,
    });
    host.exec("DELETE FROM providers WHERE id = 'host-codex'");

    await expect(
      applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null }),
    ).rejects.toMatchObject({ table: 'providers', rowId: 'prov-codex' });
    expect(count(host, 'SELECT 1 FROM projects')).toBe(0);
    expect(count(host, 'SELECT 1 FROM provider_models')).toBe(0);
    expect(count(host, 'SELECT 1 FROM provider_efforts')).toBe(0);
    expect(count(host, 'SELECT 1 FROM provider_plugin_defaults')).toBe(0);
    expect(count(host, 'SELECT 1 FROM project_provider_plugin_overrides')).toBe(0);
  });

  it('a re-import matches home for the connecting project and projects outside the replica', async () => {
    hostSeed.seedProject('C');
    hostSeed.seedProject('D');
    homeSeed.seedProject('D');
    host.exec("UPDATE projects SET frozen_at = '2026-09-28T00:00:00.000Z' WHERE id = 'C'");
    home.exec(`
      UPDATE providers SET env = json_set(env,
        '$.SCOPED_TO_GLOBAL', 'sg', '$.GLOBAL_TO_SCOPED', 'gs',
        '$.ABSENT', 'absent', '$.CLAUDE_CODE_OAUTH_TOKEN', 'literal-login') WHERE name = 'claude';
      INSERT INTO provider_env_scopes (provider_id, env_key, project_id, created_at) VALUES
        ('prov-claude', 'SCOPED_TO_GLOBAL', 'A', '${T}'),
        ('prov-claude', 'SCOPED_TO_GLOBAL', 'C', '${T}'),
        ('prov-claude', 'ABSENT', 'B', '${T}');
    `);
    const assertMatchesHome = () => {
      for (const projectId of ['A', 'C', 'D']) {
        for (const name of ['claude', 'codex']) {
          expect(hostStorage.getProviderEnvForProject(`host-${name}`, projectId)).toEqual(
            homeStorage.getProviderEnvForProject(`prov-${name}`, projectId),
          );
        }
      }
    };
    const scopes = () =>
      host
        .prepare(
          'SELECT env_key, project_id FROM provider_env_scopes WHERE provider_id = ? ORDER BY env_key, project_id',
        )
        .all('host-claude');
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    assertMatchesHome();
    expect(scopes()).toEqual([
      { env_key: 'API_KEY', project_id: 'A' },
      { env_key: 'SCOPED_TO_GLOBAL', project_id: 'A' },
      { env_key: 'SCOPED_TO_GLOBAL', project_id: 'C' },
    ]);
    expect(hostStorage.getProviderEnvForProject('host-claude', 'A')).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: 'literal-login',
      GLOBAL_TO_SCOPED: 'gs',
      UNSCOPED: 'x',
    });
    host.exec(`
      UPDATE providers SET env = json_set(env, '$.VM_ONLY', 'vm', '$.VM_SCOPED', 'vm') WHERE name = 'claude';
      INSERT INTO provider_env_scopes (provider_id, env_key, project_id, created_at) VALUES
        ('host-claude', 'VM_SCOPED', 'D', '${T}');
    `);
    home.exec(`
      DELETE FROM provider_env_scopes WHERE env_key = 'SCOPED_TO_GLOBAL';
      INSERT INTO provider_env_scopes (provider_id, env_key, project_id, created_at) VALUES
        ('prov-claude', 'GLOBAL_TO_SCOPED', 'C', '${T}'),
        ('prov-claude', 'GLOBAL_TO_SCOPED', 'B', '${T}');
      UPDATE providers SET env = json_set(env, '$.API_KEY', 'rotated') WHERE name = 'claude';
    `);
    const replica = await build('attach');
    expect(replica.tables.projects.map((row) => row.id)).toEqual(['A']);
    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });
    assertMatchesHome();
    expect(scopes()).toEqual([
      { env_key: 'API_KEY', project_id: 'A' },
      { env_key: 'GLOBAL_TO_SCOPED', project_id: 'C' },
    ]);
    const stored = host.prepare("SELECT env FROM providers WHERE name = 'claude'").get() as {
      env: string;
    };
    expect(Object.keys(JSON.parse(stored.env)).sort()).toEqual([
      'API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'GLOBAL_TO_SCOPED',
      'SCOPED_TO_GLOBAL',
      'UNSCOPED',
    ]);
  });

  it.each([null, '{}'])('clears VM env and scopes when home env is %s', async (env) => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    home.prepare("UPDATE providers SET env = ? WHERE name = 'claude'").run(env);
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(host.prepare("SELECT env FROM providers WHERE name = 'claude'").get()).toEqual({
      env: null,
    });
    expect(host.prepare('SELECT * FROM provider_env_scopes').all()).toEqual([]);
  });

  it('overwrites malformed VM env and leaves unrelated provider env and scopes alone', async () => {
    hostSeed.seedProject('D');
    hostSeed.insert('providers', {
      id: 'unrelated',
      name: 'unrelated',
      env: '{"LOCAL":"keep"}',
      ...stamps,
    });
    hostSeed.insert('provider_env_scopes', {
      provider_id: 'unrelated',
      env_key: 'LOCAL',
      project_id: 'D',
      created_at: T,
    });
    host.exec("UPDATE providers SET env = 'malformed' WHERE name = 'claude'");
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(hostStorage.getProviderEnvForProject('host-claude', 'A')).toEqual(
      homeStorage.getProviderEnvForProject('prov-claude', 'A'),
    );
    expect(hostStorage.getProviderEnvForProject('unrelated', 'D')).toEqual({ LOCAL: 'keep' });
    expect(hostStorage.getProviderEnvForProject('unrelated', 'A')).toBeNull();
  });

  it('rolls back the scope cleanup and the env drop together when a later apply write fails', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    const hostEnvKeys = () =>
      Object.keys(
        JSON.parse(
          (
            host.prepare("SELECT env FROM providers WHERE id = 'host-claude'").get() as {
              env: string;
            }
          ).env,
        ),
      ).sort();
    const hostScopes = () =>
      host.prepare('SELECT env_key, project_id FROM provider_env_scopes').all();
    expect(hostEnvKeys()).toEqual(['API_KEY', 'UNSCOPED']);

    home.exec(`
      UPDATE providers SET env = NULL WHERE name = 'claude';
      DELETE FROM provider_env_scopes WHERE env_key = 'API_KEY';
    `);
    const replica = await build('attach');
    replica.tables.epics.push({
      ...replica.tables.epics[0],
      id: 'epic-env-rollback',
      status_id: 'no-such',
    });

    await expect(
      applier.apply(replica, { mode: 'full', remoteId: 'remote-1', cursor: T }),
    ).rejects.toBeInstanceOf(ReplicaApplyError);

    expect(hostEnvKeys()).toEqual(['API_KEY', 'UNSCOPED']);
    expect(hostScopes()).toEqual([{ env_key: 'API_KEY', project_id: 'A' }]);
  });

  it('rolls back everything and names the failing row when a write fails', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    const before = snapshot(host);
    const eventCount = syncedEvents(host).length;
    homeSeed.insert('providers', { id: 'prov-new', name: 'new-provider', ...stamps });
    homeSeed.seedProfile('profile-new', 'A', 'prov-new');
    const replica = await build('live');
    replica.tables.statuses = replica.tables.statuses.map((status) => ({
      ...status,
      label: 'Changed first',
    }));
    replica.tables.epics.push({ ...replica.tables.epics[0], id: 'epic-bad', status_id: 'no-such' });

    const failure = applier.apply(replica, {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
      createMissingProviders: true,
    });

    await expect(failure).rejects.toBeInstanceOf(ReplicaApplyError);
    await expect(failure).rejects.toMatchObject({ table: 'epics', rowId: 'epic-bad' });
    expect(snapshot(host)).toEqual(before);
    expect(syncedEvents(host)).toHaveLength(eventCount);
    expect(emitted).toHaveLength(1);
  });

  it('rolls back grant additions and revocations when later project data fails', async () => {
    hostSeed.insert('paired_device_workspace_grants', {
      device_kid: 'remove',
      workspace_id: WORKSPACE_ID,
    });
    const before = snapshot(host);
    const replica = await build('attach');
    replica.tables.authorityKids = ['remove', 'add'];
    replica.tables.paired_device_workspace_grants = [
      { device_kid: 'add', workspace_id: WORKSPACE_ID },
    ];
    replica.tables.epics.push({
      ...replica.tables.epics[0],
      id: 'bad-grant-apply',
      status_id: 'missing',
    });
    await expect(
      applier.apply(replica, { mode: 'full', remoteId: null, cursor: null }),
    ).rejects.toBeInstanceOf(ReplicaApplyError);
    expect(snapshot(host)).toEqual(before);
  });

  it('commits the payload project frozen when given frozenAt, and leaves frozen_at alone otherwise', async () => {
    const frozenAt = '2026-09-22T12:00:00.000Z';

    await applier.apply(await build('attach'), {
      mode: 'full',
      remoteId: null,
      cursor: frozenAt,
      frozenAt,
    });
    expect(host.prepare("SELECT frozen_at FROM projects WHERE id = 'A'").get()).toEqual({
      frozen_at: frozenAt,
    });

    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    expect(host.prepare("SELECT frozen_at FROM projects WHERE id = 'A'").get()).toEqual({
      frozen_at: frozenAt,
    });
  });

  it('rejects a payload whose provider is not installed on this instance', async () => {
    host.exec("DELETE FROM providers WHERE id = 'host-codex'");

    await expect(
      applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null }),
    ).rejects.toMatchObject({ table: 'providers', rowId: 'prov-codex' });
    expect(count(host, 'SELECT 1 FROM projects')).toBe(0);
  });

  // The migrated database enforces the foreign key and exposes the stored defaults.
  it('creates a VM-owned provider for a live config while preserving the existing provider', async () => {
    host.exec("DELETE FROM providers WHERE id = 'host-claude'");
    const existing = await hostStorage.getProvider('host-codex');

    await applier.apply(await build('live'), {
      mode: 'live',
      remoteId: 'remote-1',
      cursor: T,
      createMissingProviders: true,
    });

    const configs = host
      .prepare('SELECT id, provider_id FROM profile_provider_configs ORDER BY id')
      .all() as { id: string; provider_id: string }[];
    expect(configs).toEqual([
      { id: 'profile-a-config', provider_id: expect.any(String) },
      { id: 'profile-global-config', provider_id: 'host-codex' },
    ]);
    const created = await hostStorage.getProvider(configs[0].provider_id);
    expect(created.id).not.toBe('prov-claude');
    expect(created).toMatchObject({
      name: 'claude',
      vmOwned: true,
      binPath: null,
      env: null,
      autoCompactThreshold: 85,
      claudeLaunchSettingsJson: DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
    });
    expect(existing.vmOwned).toBe(false);
    expect(await hostStorage.getProvider(existing.id)).toEqual(existing);
  });

  // The builder and SQLite together verify the watcher and plugin override IDs are remapped.
  it('creates a provider referenced only by a detach watcher and project plugin override', async () => {
    homeSeed.insert('providers', { id: 'prov-watcher', name: 'watcher-provider', ...stamps });
    home.exec(
      "UPDATE terminal_watchers SET scope_filter_id = 'prov-watcher' WHERE id = 'watcher-1'",
    );
    homeSeed.insert('project_provider_plugin_overrides', {
      project_id: 'A',
      provider_id: 'prov-watcher',
      plugin_id: 'plugin-x',
      enabled: 1,
      ...stamps,
    });

    await applier.apply(await build('detach'), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
      createMissingProviders: true,
    });

    const created = host
      .prepare("SELECT id, vm_owned FROM providers WHERE name = 'watcher-provider'")
      .get() as { id: string; vm_owned: number };
    expect(created).toEqual({ id: expect.any(String), vm_owned: 1 });
    expect(created.id).not.toBe('prov-watcher');
    expect(
      host.prepare("SELECT scope_filter_id FROM terminal_watchers WHERE id = 'watcher-1'").get(),
    ).toEqual({ scope_filter_id: created.id });
    expect(host.prepare('SELECT provider_id FROM project_provider_plugin_overrides').all()).toEqual(
      [{ provider_id: created.id }],
    );
  });

  it('rejects a workspace whose name another workspace already uses', async () => {
    home.exec(`
      INSERT INTO project_workspaces (id, name, is_default, position, created_at, updated_at)
      VALUES ('workspace-home', 'Team', 0, 1, '${T}', '${T}');
      UPDATE projects SET workspace_id = 'workspace-home' WHERE id IN ('A', 'B', 'C');
    `);
    host.exec(`
      INSERT INTO project_workspaces (id, name, is_default, position, created_at, updated_at)
      VALUES ('workspace-host', 'team', 0, 1, '${T}', '${T}');
    `);

    await expect(
      applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null }),
    ).rejects.toMatchObject({ table: 'project_workspaces', rowId: 'workspace-home' });
  });

  it('drops a cross-project epic link at connect and restores it at home on disconnect', async () => {
    home.exec(`UPDATE sessions SET epic_id = 'epic-b' WHERE id = 'session-1'`);
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });

    expect(host.prepare('SELECT id, agent_id, epic_id FROM sessions').all()).toEqual([
      { id: 'session-1', agent_id: 'agent-1', epic_id: null },
    ]);
    expect(
      count(host, "SELECT 1 FROM epic_time_session_watermarks WHERE session_id = 'session-1'"),
    ).toBe(1);

    await homeApplier.apply(await build('detach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(home.prepare('SELECT epic_id FROM sessions WHERE id = ?').get('session-1')).toEqual({
      epic_id: 'epic-b',
    });
  });

  // The real SQLite foreign key checks both apply ordering and the missing-parent fallback.
  it.each([
    { name: 'preserves a link when the parent follows its child', present: true },
    { name: 'clears a link when the parent is absent', present: false },
  ])('$name', async ({ present }) => {
    // The replica schema accepts only full 36-character session ids in this list.
    const inheritedSessionIds = JSON.stringify(['00000000-0000-4000-8000-000000000001']);
    homeSeed.insert('sessions', {
      id: 'save-point',
      parent_session_id: 'session-1',
      inherited_session_ids: inheritedSessionIds,
      agent_id: 'agent-1',
      kind: 'save_point',
      status: 'stopped',
      started_at: T,
      provider_session_id: 'saved-conversation',
      transcript_path: '/tmp/saved-conversation.jsonl',
      provider_name_at_launch: 'claude',
      ...stamps,
    });
    const replica = await build('attach');
    expect(replica.tables.sessions.map(({ id }) => id)).toEqual(['save-point', 'session-1']);
    if (!present) {
      replica.tables.sessions[0].parent_session_id = 'missing-parent';
    }

    await applier.apply(replica, { mode: 'full', remoteId: null, cursor: null });

    expect(
      host
        .prepare('SELECT kind, parent_session_id, inherited_session_ids FROM sessions WHERE id = ?')
        .get('save-point'),
    ).toEqual({
      kind: 'save_point',
      parent_session_id: present ? 'session-1' : null,
      inherited_session_ids: inheritedSessionIds,
    });
  });

  it('lets a disconnect clear a session epic that lives inside the project', async () => {
    await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
    host.exec(`UPDATE sessions SET epic_id = NULL WHERE id = 'session-1'`);

    await homeApplier.apply(await build('detach', hostBuilder), {
      mode: 'full',
      remoteId: 'remote-1',
      cursor: T,
    });

    expect(home.prepare('SELECT epic_id FROM sessions WHERE id = ?').get('session-1')).toEqual({
      epic_id: null,
    });
  });
  // `home` plays the claimed VM that owns the links and `host` the home mirror of the project.
  describe('VM link tables', () => {
    const vm = () => home;
    const mirror = () => host;
    const vmSeed = () => homeSeed;
    const mirrorSeed = () => hostSeed;

    beforeEach(async () => {
      homeSeed.seedEpic('epic-3', 'A', { parent_id: 'epic-1' });
      homeSeed.seedEpic('epic-p', 'A');
      homeSeed.seedEpic('epic-c', 'A', { parent_id: 'epic-p' });
      await applier.apply(await build('attach'), { mode: 'full', remoteId: null, cursor: null });
      markLinkProjectsSeeded(vm(), ['A']);
    });

    const snapshot = (managedProjectionId?: string) =>
      JSON.stringify(managedProjectionId ? { managedProjectionId } : { remoteKey: 'K' });
    const ordinary = (
      id: string,
      epicId: string,
      task: string,
      connectionId: string | null = null,
      projectId = 'A',
    ) => ({
      id,
      epic_id: epicId,
      project_id: projectId,
      connection_id: connectionId,
      provider: 'jira',
      remote_scope_key: 'site',
      remote_task_id: task,
      source_snapshot: snapshot(),
      ...stamps,
    });
    const receipt = (
      id: string,
      seq: number,
      kind: 'set' | 'release',
      epicId: string,
      linkId: string,
      task: string,
    ) => ({
      id,
      seq,
      kind,
      project_id: 'A',
      epic_id: epicId,
      link_id: linkId,
      provider: 'jira',
      remote_scope_key: 'site',
      remote_task_id: task,
      created_at: T,
    });
    /**
     * A home-owned managed projection of `epicId` under `parentLinkId`, with its recognition
     * link; the parent epic and project are the mirrored epic's unless given.
     */
    function project(
      id: string,
      epicId: string,
      parentLinkId: string,
      task: string,
      options: { parentEpicId?: string; projectId?: string; connectionId?: string } = {},
    ): void {
      const epic = mirror()
        .prepare('SELECT parent_id, project_id FROM epics WHERE id = ?')
        .get(epicId) as { parent_id: string | null; project_id: string } | undefined;
      const projectId = options.projectId ?? epic?.project_id ?? 'A';
      mirrorSeed().insert('external_managed_subtask_links', {
        id,
        epic_id: epic ? epicId : null,
        epic_id_snapshot: epicId,
        parent_epic_id_snapshot: options.parentEpicId ?? epic?.parent_id ?? 'epic-1',
        parent_source_link_id_snapshot: parentLinkId,
        connection_id_snapshot: options.connectionId ?? 'conn-home',
        provider: 'jira',
        remote_scope_key: 'site',
        work_area_remote_id: 'area',
        parent_remote_task_id: 'P-1',
        connection_generation: 1,
        sync_setting_revision: 1,
        ownership_token: 'token',
        remote_task_id: task,
        desired_version: 1,
        desired_fingerprint: 'fp',
        ...stamps,
      });
      if (!epic) return;
      mirrorSeed().insert('external_task_links', {
        ...ordinary(`rec-${id}`, epicId, task, null, projectId),
        source_snapshot: snapshot(id),
      });
    }
    const connection = (
      seeder: ReturnType<typeof replicaSeeder>,
      id: string,
      projectId = 'A',
      provider = 'jira',
    ) =>
      seeder.insert('integration_connections', {
        id,
        project_id: projectId,
        provider,
        credential_ciphertext: '',
        ...stamps,
      });
    const links = (db: Database.Database) =>
      db.prepare('SELECT id, epic_id, connection_id FROM external_task_links ORDER BY id').all();
    const linkTasks = () =>
      mirror()
        .prepare(
          'SELECT id, connection_id, provider, remote_task_id FROM external_task_links ORDER BY id',
        )
        .all();
    const projections = () =>
      (
        mirror()
          .prepare('SELECT id FROM external_managed_subtask_links ORDER BY id')
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
    const receiptIds = () =>
      (
        mirror().prepare('SELECT id FROM external_link_receipts ORDER BY seq').all() as Array<{
          id: string;
        }>
      ).map((row) => row.id);

    async function pull(scope: 'live' | 'attach' | 'detach' = 'live') {
      const result = await homeBuilder.build({
        projectIds: ['A'],
        scope,
        includeExternalLinks: true,
      });
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      const [summary] = await applier.apply(result.replica, {
        mode: scope === 'live' ? 'live' : 'full',
        remoteId: 'remote-1',
        cursor: T,
        keepInstanceConfig: true,
      });
      return { replica: result.replica, summary };
    }
    it('leaves the mirror links untouched when the VM sends no link tables', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      project('proj-2', 'epic-2', 'link-p', 'S-2');
      vm().prepare('DELETE FROM settings').run();

      const { replica, summary } = await pull();

      expect(replica.tables.external_task_links).toBeUndefined();
      expect(replica.tables.external_link_receipts).toBeUndefined();
      expect(links(mirror())).toHaveLength(2);
      expect(projections()).toEqual(['proj-2']);
      expect(summary.linkChangedEpicIds).toEqual([]);
    });

    it('replays each receipt once, in seq order, releasing only the projections it names', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      project('proj-2', 'epic-2', 'link-p', 'S-2');
      project('proj-3', 'epic-3', 'link-other', 'S-3');
      // The VM unlinked the parent, then linked the child to a task of its own.
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-2', 2, 'set', 'epic-3', 'link-c', 'C-1'),
      );
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'release', 'epic-1', 'link-p', 'P-1'),
      );
      vmSeed().insert('external_task_links', ordinary('link-c', 'epic-3', 'C-1'));

      const first = await pull();
      // Home's sync projects epic-2 again before the VM learns of the ack.
      project('proj-4', 'epic-2', 'link-other', 'S-4');
      const second = await pull();

      expect(first.summary.linkChangedEpicIds).toEqual(['epic-1', 'epic-3']);
      expect(second.summary.linkChangedEpicIds).toEqual([]);
      expect(projections()).toEqual(['proj-4']);
      expect(links(mirror())).toEqual([
        { id: 'link-c', epic_id: 'epic-3', connection_id: null },
        { id: 'rec-proj-4', epic_id: 'epic-2', connection_id: null },
      ]);
      expect(receiptIds()).toEqual(['r-1', 'r-2']);
      expect(await hostStorage.listExternalLinkReceiptIds(['A'])).toEqual(['r-1', 'r-2']);
      expect(syncedEvents(host).at(-2)?.payload).toMatchObject({
        linkChangedEpicIds: ['epic-1', 'epic-3'],
      });
    });

    it('releases the children of a link the VM unlinked and then deleted with its epic', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-p', 'P-1'));
      project('proj-c', 'epic-c', 'link-p', 'S-c');
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'release', 'epic-p', 'link-p', 'P-1'),
      );
      vm().prepare("DELETE FROM epics WHERE id = 'epic-p'").run();

      // Recovery: the full copy deletes the epic, after the receipt released its children.
      const { summary } = await pull('attach');

      expect(summary.deletedEpicIds).toEqual(['epic-p']);
      expect(projections()).toEqual([]);
      expect(links(mirror())).toEqual([]);
      expect(summary.linkChangedEpicIds).toEqual([]);
    });

    it('releases an ordinary link the VM no longer has on an epic that stays', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      project('proj-2', 'epic-2', 'link-p', 'S-2');

      const { summary } = await pull();

      expect(links(mirror())).toEqual([]);
      expect(projections()).toEqual([]);
      expect(summary.linkChangedEpicIds).toEqual(['epic-1']);
    });

    it('applies a task relinked to another epic between pulls, and the owner wins a managed task', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-x', 'epic-1', 'T-1'));
      // Its parent source is no ordinary link here: only the collision can release it.
      project('proj-2', 'epic-2', 'link-elsewhere', 'S-2');
      // Without receipts: the identity rule alone has to clear both collisions.
      vmSeed().insert('external_task_links', ordinary('link-y', 'epic-2', 'T-1'));
      vmSeed().insert('external_task_links', ordinary('link-s', 'epic-3', 'S-2'));

      await pull();

      expect(links(mirror())).toEqual([
        { id: 'link-s', epic_id: 'epic-3', connection_id: null },
        { id: 'link-y', epic_id: 'epic-2', connection_id: null },
      ]);
      expect(projections()).toEqual([]);
    });

    it('relinks a task whose old epic the same pull deletes', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-x', 'epic-p', 'T-1'));
      project('proj-c', 'epic-c', 'link-x', 'S-c');
      vm().prepare("DELETE FROM epics WHERE id = 'epic-p'").run();
      vmSeed().insert('external_task_links', ordinary('link-y', 'epic-c', 'T-1'));
      // The child's own link stops its projection; the deleted parent's link releases nothing.
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'set', 'epic-c', 'link-y', 'T-1'),
      );

      const { summary } = await pull('attach');

      expect(summary.deletedEpicIds).toEqual(['epic-p']);
      expect(links(mirror())).toEqual([{ id: 'link-y', epic_id: 'epic-c', connection_id: null }]);
      expect(projections()).toEqual([]);
    });

    it('inserts a VM link without a connection when its hint names another provider', async () => {
      connection(mirrorSeed(), 'conn-jira');
      for (const seed of [mirrorSeed(), vmSeed()]) {
        connection(seed, 'conn-clickup', 'A', 'clickup');
      }
      vmSeed().insert('external_task_links', ordinary('link-a', 'epic-1', 'A-1', 'conn-clickup'));

      const { summary } = await pull();

      expect(links(mirror())).toEqual([{ id: 'link-a', epic_id: 'epic-1', connection_id: null }]);
      expect(summary.linkChangedEpicIds).toEqual(['epic-1']);
    });

    it.each([
      { change: 'provider and task', provider: 'jira', task: 'S-j' },
      { change: 'task', provider: 'clickup', task: 'S-j' },
    ])(
      'skips a VM row that changes the $change of an existing link before any takeover',
      async ({ provider, task }) => {
        for (const seed of [mirrorSeed(), vmSeed()]) {
          connection(seed, 'conn-home');
          connection(seed, 'conn-clickup', 'A', 'clickup');
        }
        const clickup = {
          ...ordinary('link-a', 'epic-1', 'A-1', 'conn-clickup'),
          provider: 'clickup',
        };
        mirrorSeed().insert('external_task_links', clickup);
        project('proj-j', 'epic-2', 'link-elsewhere', 'S-j');
        vmSeed().insert('external_task_links', {
          ...clickup,
          provider,
          remote_task_id: task,
          connection_id: 'conn-home',
        });

        const { summary } = await pull();

        expect(linkTasks()).toEqual([
          {
            id: 'link-a',
            connection_id: 'conn-clickup',
            provider: 'clickup',
            remote_task_id: 'A-1',
          },
          { id: 'rec-proj-j', connection_id: null, provider: 'jira', remote_task_id: 'S-j' },
        ]);
        expect(projections()).toEqual(['proj-j']);
        expect(summary.linkChangedEpicIds).toEqual([]);
      },
    );

    it.each(['link-0', 'link-z'])(
      'keeps a link the VM still sends when a new row %s claims its task, on every pull',
      async (freshId) => {
        for (const seed of [mirrorSeed(), vmSeed()]) {
          connection(seed, 'conn-home');
          connection(seed, 'conn-clickup', 'A', 'clickup');
        }
        const original = {
          ...ordinary('link-original', 'epic-1', '901', 'conn-clickup'),
          provider: 'clickup',
        };
        mirrorSeed().insert('external_task_links', original);
        project('proj-a1', 'epic-2', 'link-elsewhere', 'A-1');
        // Two contradicting rows: the old id moves to a managed task, a new id takes its task.
        vmSeed().insert('external_task_links', {
          ...original,
          provider: 'jira',
          remote_task_id: 'A-1',
          connection_id: 'conn-home',
        });
        vmSeed().insert('external_task_links', {
          ...original,
          id: freshId,
          epic_id: 'epic-3',
        });

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await pull();

          expect(linkTasks()).toEqual([
            {
              id: 'link-original',
              connection_id: 'conn-clickup',
              provider: 'clickup',
              remote_task_id: '901',
            },
            { id: 'rec-proj-a1', connection_id: null, provider: 'jira', remote_task_id: 'A-1' },
          ]);
          expect(projections()).toEqual(['proj-a1']);
        }
      },
    );

    it('replaces a recognition link whose projection is missing and marks both epics', async () => {
      mirrorSeed().insert('external_task_links', {
        ...ordinary('rec-missing', 'epic-2', 'S-missing'),
        source_snapshot: snapshot('proj-missing'),
      });
      vmSeed().insert('external_task_links', ordinary('link-takeover', 'epic-3', 'S-missing'));

      const { summary } = await pull();

      expect(links(mirror())).toEqual([
        { id: 'link-takeover', epic_id: 'epic-3', connection_id: null },
      ]);
      expect(summary.linkChangedEpicIds).toEqual(['epic-2', 'epic-3']);
    });

    it('keeps the recognition link of a projection with foreign ownership and applies unrelated links', async () => {
      mirrorSeed().seedProject('B');
      connection(mirrorSeed(), 'conn-foreign', 'B');
      project('proj-protected', 'epic-2', 'link-parent', 'S-protected', {
        connectionId: 'conn-foreign',
      });
      vmSeed().insert('external_task_links', ordinary('link-takeover', 'epic-3', 'S-protected'));
      vmSeed().insert('external_task_links', ordinary('link-unrelated', 'epic-1', 'P-1'));

      const { summary } = await pull();

      expect(projections()).toEqual(['proj-protected']);
      expect(links(mirror())).toEqual([
        { id: 'link-unrelated', epic_id: 'epic-1', connection_id: null },
        { id: 'rec-proj-protected', epic_id: 'epic-2', connection_id: null },
      ]);
      expect(summary.linkChangedEpicIds).toEqual(['epic-1']);
    });

    it('carries home connections from insert and receipt rebind through updates and detach', async () => {
      const bReplica = await homeBuilder.build({ projectIds: ['B'], scope: 'attach' });
      if (!bReplica.ok) throw new Error(JSON.stringify(bReplica.errors));
      await applier.apply(bReplica.replica, { mode: 'full', remoteId: null, cursor: null });
      connection(mirrorSeed(), 'conn-home');
      connection(mirrorSeed(), 'conn-other', 'B');
      connection(vmSeed(), 'conn-home');
      connection(vmSeed(), 'conn-vm-only', 'A', 'clickup');
      connection(vmSeed(), 'conn-other', 'B');
      vmSeed().insert('external_task_links', ordinary('link-a', 'epic-1', 'A-1', 'conn-home'));
      vmSeed().insert('external_task_links', ordinary('link-b', 'epic-2', 'B-1', 'conn-vm-only'));
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'set', 'epic-1', 'link-a', 'A-1'),
      );
      mirrorSeed().insert('external_task_links', ordinary('link-c', 'epic-3', 'C-1'));
      vmSeed().insert('external_task_links', ordinary('link-c', 'epic-3', 'C-1', 'conn-home'));
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-2', 2, 'set', 'epic-3', 'link-c', 'C-1'),
      );

      const { summary } = await pull();
      expect(summary.linkChangedEpicIds).toEqual(['epic-1', 'epic-2', 'epic-3']);
      vm()
        .prepare(
          `UPDATE external_task_links SET connection_id = 'conn-other', source_snapshot = ?, updated_at = ?
           WHERE id = 'link-a'`,
        )
        .run(JSON.stringify({ remoteKey: 'A-1 renamed' }), '2026-09-23T10:00:00.000Z');
      await pull();
      const afterUpdate = mirror()
        .prepare(
          "SELECT connection_id, source_snapshot FROM external_task_links WHERE id = 'link-a'",
        )
        .get();
      await pull('detach');

      expect(afterUpdate).toEqual({
        connection_id: 'conn-home',
        source_snapshot: JSON.stringify({ remoteKey: 'A-1 renamed' }),
      });
      expect(links(mirror())).toEqual([
        { id: 'link-a', epic_id: 'epic-1', connection_id: 'conn-home' },
        { id: 'link-b', epic_id: 'epic-2', connection_id: null },
        { id: 'link-c', epic_id: 'epic-3', connection_id: 'conn-home' },
      ]);
      expect(receiptIds()).toEqual(['r-1', 'r-2']);
    });

    it('keeps the receipt markers through a retried detach pull, until the binding goes', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      vmSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      project('proj-2', 'epic-2', 'link-p', 'S-2');
      // The VM linked epic-2 to a task of its own, then unlinked it again.
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'set', 'epic-2', 'link-e', 'E-1'),
      );
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-2', 2, 'release', 'epic-2', 'link-e', 'E-1'),
      );
      await pull('detach');
      expect(projections()).toEqual([]);
      // Home projects the unlinked sub-epic again before the detach finishes.
      project('proj-new', 'epic-2', 'link-p', 'S-new');

      await pull('detach');

      expect(projections()).toEqual(['proj-new']);
      expect(receiptIds()).toEqual(['r-1', 'r-2']);
      mirror().exec(`
        INSERT INTO remotes (id, name, base_url, kind, created_at, updated_at)
          VALUES ('remote-1', 'VM', 'https://vm.example:3000', 'address', '${T}', '${T}');
        INSERT INTO remote_project_bindings (project_id, remote_id, state, created_at, updated_at)
          VALUES ('A', 'remote-1', 'detaching', '${T}', '${T}');
      `);
      await hostStorage.deleteRemoteProjectBinding('A');
      expect(receiptIds()).toEqual([]);
    });

    it("never follows a reference into another project's links or projections", async () => {
      const bReplica = await homeBuilder.build({ projectIds: ['B'], scope: 'attach' });
      if (!bReplica.ok) throw new Error(JSON.stringify(bReplica.errors));
      await applier.apply(bReplica.replica, { mode: 'full', remoteId: null, cursor: null });
      mirrorSeed().seedEpic('epic-b2', 'B', { parent_id: 'epic-b' });
      connection(mirrorSeed(), 'conn-b', 'B');
      mirrorSeed().insert(
        'external_task_links',
        ordinary('link-b', 'epic-b', 'B-1', 'conn-b', 'B'),
      );
      project('proj-b', 'epic-b2', 'link-b', 'S-b', { connectionId: 'conn-b' });
      // The child is gone: only its parent and connection still place it in project B.
      project('proj-b-gone', 'epic-b-gone', 'link-b', 'S-b-gone', {
        parentEpicId: 'epic-b',
        connectionId: 'conn-b',
      });
      // Under a link already gone here, whose snapshot puts it on epic-1, not epic-3.
      project('proj-a3', 'epic-3', 'link-gone', 'S-a3');
      const bRows = () =>
        mirror()
          .prepare(
            `SELECT id, epic_id, project_id, connection_id, remote_task_id FROM external_task_links
             WHERE project_id = 'B' ORDER BY id`,
          )
          .all();
      const bBefore = bRows();
      connection(vmSeed(), 'conn-b', 'B');
      // Rows of project A whose references point into project B.
      vmSeed().insert('external_task_links', ordinary('link-x', 'epic-b', 'X-1'));
      vmSeed().insert('external_task_links', ordinary('link-b', 'epic-1', 'B-1'));
      vmSeed().insert('external_task_links', ordinary('link-ok', 'epic-2', 'OK-1', 'conn-b'));
      for (const [id, kind, epicId, linkId] of [
        ['r-1', 'set', 'epic-b2', 'link-x'],
        ['r-2', 'set', 'epic-b-gone', 'link-x'],
        ['r-3', 'release', 'epic-b', 'link-b'],
        ['r-4', 'release', 'epic-1', 'link-b'],
        ['r-5', 'release', 'epic-3', 'link-gone'],
        // Same project, but it names home's recognition link of a managed projection.
        ['r-6', 'release', 'epic-3', 'rec-proj-a3'],
      ] as const) {
        vmSeed().insert(
          'external_link_receipts',
          receipt(id, Number(id.slice(2)), kind, epicId, linkId, 'T-1'),
        );
      }

      await pull();

      expect(bRows()).toEqual(bBefore);
      expect(projections()).toEqual(['proj-a3', 'proj-b', 'proj-b-gone']);
      expect(links(mirror()).filter((row) => (row as { id: string }).id !== 'link-b')).toEqual([
        { id: 'link-ok', epic_id: 'epic-2', connection_id: null },
        { id: 'rec-proj-a3', epic_id: 'epic-3', connection_id: null },
        { id: 'rec-proj-b', epic_id: 'epic-b2', connection_id: null },
      ]);
      // r-2 and r-5 match nothing they may release; r-6 names a recognition link, and the
      // others point into B: those are skipped.
      expect(receiptIds()).toEqual(['r-2', 'r-5']);
    });

    it('forgets a receipt once the VM stops sending it, and never replays it', async () => {
      mirrorSeed().insert('external_task_links', ordinary('link-p', 'epic-1', 'P-1'));
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'release', 'epic-1', 'link-p', 'P-1'),
      );
      await pull();
      expect(receiptIds()).toEqual(['r-1']);

      vm().prepare('DELETE FROM external_link_receipts').run();
      await pull();

      expect(receiptIds()).toEqual([]);
    });

    it('changes the whole-table hash on a link or receipt change', async () => {
      const hashOf = async () => {
        const result = await homeBuilder.build({
          projectIds: ['A'],
          scope: 'live',
          changedSince: '9999-12-31T00:00:00.000Z',
          includeExternalLinks: true,
        });
        if (!result.ok) throw new Error('build failed');
        return wholeTablesHash({ cursor: T, replica: result.replica });
      };
      const before = await hashOf();
      vmSeed().insert('external_task_links', ordinary('link-a', 'epic-1', 'A-1'));
      const withLink = await hashOf();
      vmSeed().insert(
        'external_link_receipts',
        receipt('r-1', 1, 'set', 'epic-1', 'link-a', 'A-1'),
      );

      expect(new Set([before, withLink, await hashOf()]).size).toBe(3);
    });
  });
});
