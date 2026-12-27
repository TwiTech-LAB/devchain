import { createHash } from 'node:crypto';
import type {
  ProjectReplicaStorage,
  ReplicaReconciliation,
  ProjectReplicaSource,
  ReadProjectReplicaSourceOptions,
} from '../../interfaces/storage.interface';
import { effectiveSourceSwitches, registeredSourceNames } from '../helpers/skill-source-switches';
import { PROJECT_REPLICA_LIVE_SETTING_KEYS, PROJECT_REPLICA_SETTING_KEYS } from '@devchain/shared';
import type { ReplicaInstanceSettings } from '@devchain/shared';
import { readSettingValue } from '../../../settings/local/project-settings-slices';
import { settingsCodecs } from '../../../settings/local/settings-codecs';
import { readRevokedDeviceKids } from '../helpers/device-revocation-history';
import { readSeededLinkProjects } from '../helpers/external-link-receipts';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

// Stays well under SQLite's bound-parameter limit.
const ID_CHUNK_SIZE = 500;

// Every column except `frozen_at`: the freeze flag is local to each instance.
const PROJECT_COLUMNS =
  'id, workspace_id, name, description, root_path, is_template, is_private, owner_user_id, created_at, updated_at';

export class ProjectReplicaReadStorageDelegate
  extends BaseStorageDelegate
  implements Pick<ProjectReplicaStorage, 'readProjectReplicaSource' | 'readReplicaReconciliation'>
{
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async readReplicaReconciliation(
    projectId: string,
    includeEventCounts: boolean,
  ): Promise<ReplicaReconciliation> {
    return this.txRunner.runImmediateQueuedOrJoin(() => ({
      workEventCount: includeEventCounts ? this.eventCount('work_events', [projectId]) : undefined,
      gateEventCount: includeEventCounts ? this.eventCount('gate_events', [projectId]) : undefined,
      ...this.usageDigest([projectId]),
    }));
  }

  private eventCount(table: 'work_events' | 'gate_events', projectIds: string[]): number {
    return this.selectIn<{ total: number }>(
      `SELECT count(*) AS total FROM ${table} WHERE project_id IN`,
      projectIds,
    ).reduce((sum, row) => sum + row.total, 0);
  }

  private usageDigest(projectIds: string[]) {
    const pairs = this.selectIn<{ id: string; revision: number }>(
      'SELECT id, revision FROM usage_runs WHERE project_id IN',
      projectIds,
    )
      .map((row) => row.id + ':' + row.revision)
      .sort();
    return {
      usageRunCount: pairs.length,
      usageRunDigest: createHash('sha256').update(pairs.join('\n')).digest('hex'),
    };
  }

  async readProjectReplicaSource(
    projectIds: readonly string[],
    options: ReadProjectReplicaSourceOptions,
  ): Promise<ProjectReplicaSource> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.readSourceSync([...new Set(projectIds)], options),
    );
  }

  private readSourceSync(
    requestedIds: string[],
    options: ReadProjectReplicaSourceOptions,
  ): ProjectReplicaSource {
    // Inside the transaction no write can land between this instant and the reads below.
    const source = emptySource(new Date().toISOString());
    source.projects = this.selectIn(
      `SELECT ${PROJECT_COLUMNS} FROM projects WHERE id IN`,
      requestedIds,
    );
    const projectIds = source.projects.map((project) => project.id);
    if (projectIds.length === 0) {
      return source;
    }

    const byProject = <T>(table: string, orderBy = 'id'): T[] =>
      this.selectIn<T>(
        `SELECT * FROM ${table} WHERE project_id IN`,
        projectIds,
        `ORDER BY ${orderBy}`,
      );

    source.workspaces = this.selectIn(
      'SELECT id, name FROM project_workspaces WHERE id IN',
      unique(source.projects.map((project) => project.workspace_id)),
    );
    if (options.includeWorkspaceGrants) {
      const directory = this.rawClient
        .prepare('SELECT value FROM settings WHERE key = ?')
        .get('cloud.e2ee.devices') as { value: string } | undefined;
      const parsed = directory ? JSON.parse(directory.value) : { v: 1, devices: {} };
      if (
        parsed.v !== 1 ||
        !parsed.devices ||
        typeof parsed.devices !== 'object' ||
        Array.isArray(parsed.devices)
      ) {
        throw new Error('Invalid paired-device directory');
      }
      source.authorityKids = [
        ...new Set([...Object.keys(parsed.devices), ...readRevokedDeviceKids(this.rawClient)]),
      ].sort();
      source.paired_device_workspace_grants = this.selectIn(
        'SELECT device_kid, workspace_id FROM paired_device_workspace_grants WHERE workspace_id IN',
        source.workspaces.map((workspace) => workspace.id),
        'ORDER BY workspace_id, device_kid',
      );
    }
    source.statuses = byProject('statuses');
    source.tags = byProject('tags');
    source.tracks = this.selectIn(
      `SELECT id, project_id, name, slug, branch, base_branch, base_sha, status, owner_agent_id,
              fork_request_id, fork_source_session_id, fork_source_agent_id, fork_requested_name,
              fork_requested_base_branch, fork_copied_agent_id, fork_child_session_id, created_at, updated_at
       FROM tracks WHERE project_id IN`,
      projectIds,
      'ORDER BY id',
    );
    source.agents = byProject('agents');
    this.readEpicTier(source, projectIds, options.changedSince);
    source.epic_relations = this.readRelations(projectIds);
    const since = options.changedSince;
    source.usage_runs = this.selectIn(
      'SELECT * FROM usage_runs WHERE project_id IN',
      projectIds,
      since === undefined ? 'ORDER BY id' : 'AND updated_at > ? ORDER BY id',
      since === undefined ? [] : [since],
    );
    source.usage_run_models = this.selectIn(
      'SELECT * FROM usage_run_models WHERE run_id IN',
      source.usage_runs.map((run) => run.id),
      'ORDER BY run_id, observed_model, model_evidence',
    );
    if (!options.includeConfiguration) Object.assign(source, this.usageDigest(projectIds));
    if (options.includeIdSets) {
      source.workEventCount = this.eventCount('work_events', projectIds);
      source.gateEventCount = this.eventCount('gate_events', projectIds);
      source.idSets = {
        epics: this.selectIn<{ id: string }>(
          'SELECT id FROM epics WHERE project_id IN',
          projectIds,
          'ORDER BY id',
        ).map((row) => row.id),
        epic_comments: this.selectIn<{ id: string }>(
          'SELECT c.id FROM epic_comments c JOIN epics e ON e.id = c.epic_id WHERE e.project_id IN',
          projectIds,
          'ORDER BY c.id',
        ).map((row) => row.id),
        epic_time_segments: this.selectIn<{ id: string }>(
          `SELECT id FROM epic_time_segments
           WHERE closed_at IS NOT NULL AND team_batch_id IS NULL AND project_id IN`,
          projectIds,
          'ORDER BY id',
        ).map((row) => row.id),
      };
    }

    if (options.includeConfiguration) {
      source.prompts = byProject('prompts');
      source.teams = byProject('teams');
      const teamIds = source.teams.map((team) => team.id);
      source.team_members = this.selectIn(
        'SELECT * FROM team_members WHERE team_id IN',
        teamIds,
        'ORDER BY team_id, agent_id',
      );
      source.team_profiles = this.selectIn(
        'SELECT * FROM team_profiles WHERE team_id IN',
        teamIds,
        'ORDER BY team_id, profile_id',
      );
      source.team_profile_configs = this.selectIn(
        'SELECT * FROM team_profile_configs WHERE team_id IN',
        teamIds,
        'ORDER BY team_id, profile_id, provider_config_id',
      );
      source.terminal_watchers = byProject('terminal_watchers');
      source.automation_subscribers = byProject('automation_subscribers');
      source.scheduled_epics = byProject('scheduled_epics');
      source.reviews = byProject('reviews');
      source.review_comments = this.selectIn(
        'SELECT * FROM review_comments WHERE review_id IN',
        source.reviews.map((review) => review.id),
        'ORDER BY id',
      );
      source.provider_env_scopes = this.selectIn(
        'SELECT provider_id, env_key, project_id FROM provider_env_scopes WHERE project_id IN',
        projectIds,
        'ORDER BY provider_id, env_key, project_id',
      );
      source.project_provider_plugin_overrides = byProject(
        'project_provider_plugin_overrides',
        'project_id, provider_id, plugin_id',
      );
      source.skill_project_disabled = this.selectIn(
        `SELECT disabled.id, disabled.project_id, skill.slug AS skill_slug, disabled.created_at
         FROM skill_project_disabled disabled
         JOIN skills skill ON skill.id = disabled.skill_id
         WHERE disabled.project_id IN`,
        projectIds,
        'ORDER BY disabled.project_id, skill.slug',
      );
      source.sender_skill_slugs = (
        this.rawClient.prepare('SELECT slug FROM skills ORDER BY slug').all() as Array<{
          slug: string;
        }>
      ).map(({ slug }) => slug);
      source.source_project_enabled = byProject(
        'source_project_enabled',
        'project_id, source_name',
      );
      source.instanceSettings = this.readInstanceSettings();
    }

    source.settings = this.selectIn(
      'SELECT key, value FROM settings WHERE key IN',
      options.includeConfiguration
        ? [...PROJECT_REPLICA_SETTING_KEYS]
        : [...PROJECT_REPLICA_LIVE_SETTING_KEYS],
      'ORDER BY key',
    );

    if (options.includeSessions) {
      source.sessions = this.selectIn(
        'SELECT s.* FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE a.project_id IN',
        projectIds,
        'ORDER BY s.id',
      );
      source.epic_time_session_watermarks = byProject('epic_time_session_watermarks', 'session_id');
    }

    if (options.includeExternalLinks) this.readExternalLinks(source, projectIds);

    this.readReferencedConfiguration(source, projectIds, options.includeConfiguration);
    return source;
  }

  /**
   * Before home seeds a project, the VM may lack home's links: sending its table then
   * would read at home as unlinks.
   */
  private readExternalLinks(source: ProjectReplicaSource, projectIds: string[]): void {
    const seeded = readSeededLinkProjects(this.rawClient);
    if (!projectIds.every((projectId) => projectId in seeded)) return;
    source.external_task_links = this.selectIn(
      `SELECT id, epic_id, project_id, connection_id, provider, remote_scope_key, remote_task_id,
              source_snapshot, created_at, updated_at
       FROM external_task_links
       WHERE json_extract(source_snapshot, '$.managedProjectionId') IS NULL AND project_id IN`,
      projectIds,
      'ORDER BY id',
    );
    source.external_link_receipts = this.selectIn(
      'SELECT * FROM external_link_receipts WHERE project_id IN',
      projectIds,
      'ORDER BY seq, id',
    );
  }

  /**
   * The instance's effective global agent settings, resolved with the same
   * defaults, clamps and decodings the settings readers apply, so the replica
   * carries exactly what the sending instance operates on. The receiver stores
   * the values verbatim; its own readers then resolve them identically.
   */
  private readInstanceSettings(): ReplicaInstanceSettings {
    return decodeInstanceSettings(
      (key) => readSettingValue(this.rawClient, key),
      this.readSkillSources(),
    );
  }

  private readSkillSources(): Record<string, boolean> {
    const key = 'skills.sources';
    const switches = settingsCodecs[key].decode(readSettingValue(this.rawClient, key)) ?? {};
    const names = registeredSourceNames(
      (
        this.rawClient
          .prepare(
            'SELECT name FROM community_skill_sources UNION SELECT name FROM local_skill_sources',
          )
          .all() as Array<{ name: string }>
      ).map((source) => source.name),
    );
    return effectiveSourceSwitches(switches, names);
  }

  /**
   * Epics with their tags and comments, plus settled segments. With `changedSince`,
   * only epics whose row or any comment changed after it (comment writes do not
   * touch `epics.updated_at`), segments updated after it and work events
   * recorded after it. An event's occurrence may predate the write transaction.
   */
  private readEpicTier(
    source: ProjectReplicaSource,
    projectIds: string[],
    changedSince: string | undefined,
  ): void {
    source.work_events = this.selectIn(
      'SELECT * FROM work_events WHERE project_id IN',
      projectIds,
      changedSince === undefined ? 'ORDER BY id' : 'AND recorded_at > ? ORDER BY id',
      changedSince === undefined ? [] : [changedSince],
    );
    source.gate_events = this.selectIn(
      'SELECT * FROM gate_events WHERE project_id IN',
      projectIds,
      changedSince === undefined ? 'ORDER BY id' : 'AND recorded_at > ? ORDER BY id',
      changedSince === undefined ? [] : [changedSince],
    );
    const settled = 'closed_at IS NOT NULL AND team_batch_id IS NULL';
    if (changedSince === undefined) {
      source.epics = this.selectIn(
        'SELECT * FROM epics WHERE project_id IN',
        projectIds,
        'ORDER BY id',
      );
      source.epic_time_segments = this.selectIn(
        `SELECT * FROM epic_time_segments WHERE ${settled} AND project_id IN`,
        projectIds,
        'ORDER BY id',
      );
    } else {
      source.epics = this.selectIn(
        'SELECT e.* FROM epics e WHERE e.project_id IN',
        projectIds,
        `AND (e.updated_at > ? OR EXISTS (
           SELECT 1 FROM epic_comments c WHERE c.epic_id = e.id AND c.updated_at > ?))
         ORDER BY e.id`,
        [changedSince, changedSince],
      );
      source.epic_time_segments = this.selectIn(
        `SELECT * FROM epic_time_segments WHERE ${settled} AND project_id IN`,
        projectIds,
        'AND updated_at > ? ORDER BY id',
        [changedSince],
      );
    }

    const epicIds = source.epics.map((epic) => epic.id);
    source.epic_tags = this.selectIn(
      `SELECT et.epic_id, t.name AS tag_name, et.created_at
       FROM epic_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.epic_id IN`,
      epicIds,
      'ORDER BY et.epic_id, t.name',
    );
    source.epic_comments = this.selectIn(
      'SELECT * FROM epic_comments WHERE epic_id IN',
      epicIds,
      'ORDER BY id',
    );
  }

  private readRelations(projectIds: string[]): ProjectReplicaSource['epic_relations'] {
    const sql = `SELECT r.*, le.project_id AS left_project_id, re.project_id AS right_project_id
       FROM epic_relations r
       JOIN epics le ON le.id = r.left_epic_id
       JOIN epics re ON re.id = r.right_epic_id
       WHERE `;
    const rows = new Map<string, ProjectReplicaSource['epic_relations'][number]>();
    for (const side of ['le', 're']) {
      for (const row of this.selectIn<ProjectReplicaSource['epic_relations'][number]>(
        `${sql}${side}.project_id IN`,
        projectIds,
      )) {
        rows.set(row.id, row);
      }
    }
    return [...rows.values()].sort((a, b) => compare(a.id, b.id));
  }

  /**
   * Adds the profiles, provider configs, prompts, tags and providers that the
   * project rows point at, wherever they live.
   */
  private readReferencedConfiguration(
    source: ProjectReplicaSource,
    projectIds: string[],
    includeConfiguration: boolean,
  ): void {
    const profileIds = new Set<string>();
    const configIds = new Set<string>();
    for (const agent of source.agents) {
      profileIds.add(agent.profile_id);
      configIds.add(agent.provider_config_id);
    }
    for (const row of source.team_profiles) profileIds.add(row.profile_id);
    for (const row of source.team_profile_configs) {
      profileIds.add(row.profile_id);
      configIds.add(row.provider_config_id);
    }

    const referencedConfigs = this.selectIn<
      ProjectReplicaSource['profile_provider_configs'][number]
    >('SELECT * FROM profile_provider_configs WHERE id IN', [...configIds]);
    for (const config of referencedConfigs) profileIds.add(config.profile_id);

    const projectProfiles = this.selectIn<ProjectReplicaSource['agent_profiles'][number]>(
      'SELECT * FROM agent_profiles WHERE project_id IN',
      projectIds,
    );
    for (const profile of projectProfiles) profileIds.delete(profile.id);
    source.agent_profiles = sortById([
      ...projectProfiles,
      ...this.selectIn<ProjectReplicaSource['agent_profiles'][number]>(
        'SELECT * FROM agent_profiles WHERE id IN',
        [...profileIds],
      ),
    ]);

    const configsById = new Map(referencedConfigs.map((config) => [config.id, config]));
    for (const config of this.selectIn<ProjectReplicaSource['profile_provider_configs'][number]>(
      'SELECT * FROM profile_provider_configs WHERE profile_id IN',
      source.agent_profiles.map((profile) => profile.id),
    )) {
      configsById.set(config.id, config);
    }
    source.profile_provider_configs = sortById([...configsById.values()]);

    const providerIds = new Set(
      source.profile_provider_configs.map((config) => config.provider_id),
    );

    if (includeConfiguration) {
      source.agent_profile_prompts = this.selectIn(
        'SELECT * FROM agent_profile_prompts WHERE profile_id IN',
        source.agent_profiles.map((profile) => profile.id),
        'ORDER BY profile_id, created_at, prompt_id',
      );
      const projectPromptIds = new Set(source.prompts.map((prompt) => prompt.id));
      const foreignPromptIds = unique(
        source.agent_profile_prompts
          .map((row) => row.prompt_id)
          .filter((promptId) => !projectPromptIds.has(promptId)),
      );
      source.prompts = sortById([
        ...source.prompts,
        ...this.selectIn<ProjectReplicaSource['prompts'][number]>(
          'SELECT * FROM prompts WHERE id IN',
          foreignPromptIds,
        ),
      ]);

      source.prompt_tags = this.selectIn(
        'SELECT * FROM prompt_tags WHERE prompt_id IN',
        source.prompts.map((prompt) => prompt.id),
        'ORDER BY prompt_id, tag_id',
      );
      const projectTagIds = new Set(source.tags.map((tag) => tag.id));
      const foreignTagIds = unique(
        source.prompt_tags.map((row) => row.tag_id).filter((tagId) => !projectTagIds.has(tagId)),
      );
      source.tags = sortById([
        ...source.tags,
        ...this.selectIn<ProjectReplicaSource['tags'][number]>(
          'SELECT * FROM tags WHERE id IN',
          foreignTagIds,
        ),
      ]);

      for (const scope of source.provider_env_scopes) providerIds.add(scope.provider_id);
      for (const watcher of source.terminal_watchers) {
        if (watcher.scope === 'provider' && watcher.scope_filter_id) {
          providerIds.add(watcher.scope_filter_id);
        }
      }
      for (const override of source.project_provider_plugin_overrides) {
        providerIds.add(override.provider_id);
      }

      // Include the complete scope map and catalog candidates for the builder.
      const instanceProviderIds = [...providerIds];
      source.provider_env_scopes = this.selectIn(
        'SELECT provider_id, env_key, project_id FROM provider_env_scopes WHERE provider_id IN',
        instanceProviderIds,
        'ORDER BY provider_id, env_key, project_id',
      );
      source.provider_settings = this.selectIn(
        'SELECT id AS provider_id, auto_compact_threshold, claude_launch_settings_json FROM providers WHERE id IN',
        instanceProviderIds,
        'ORDER BY provider_id',
      );
      source.provider_models = this.selectIn(
        'SELECT * FROM provider_models WHERE provider_id IN',
        instanceProviderIds,
        'ORDER BY provider_id, position, id',
      );
      source.provider_efforts = this.selectIn(
        'SELECT * FROM provider_efforts WHERE provider_id IN',
        instanceProviderIds,
        'ORDER BY provider_id, position, id',
      );
      source.provider_plugin_defaults = this.selectIn(
        'SELECT * FROM provider_plugin_defaults WHERE provider_id IN',
        instanceProviderIds,
        'ORDER BY provider_id, plugin_id',
      );
    }

    source.providers = this.selectIn(
      'SELECT id, name, env, vm_owned FROM providers WHERE id IN',
      [...providerIds],
      'ORDER BY id',
    );
  }

  /**
   * Runs `<prefix> (?, ...) <suffix>` over `ids` in chunks and concatenates the
   * rows; `suffixParams` bind the suffix's placeholders.
   */
  private selectIn<T>(
    prefix: string,
    ids: readonly string[],
    suffix = '',
    suffixParams: readonly unknown[] = [],
  ): T[] {
    const rows: T[] = [];
    for (let start = 0; start < ids.length; start += ID_CHUNK_SIZE) {
      const chunk = ids.slice(start, start + ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const result = this.rawClient
        .prepare(`${prefix} (${placeholders}) ${suffix}`)
        .all(...chunk, ...suffixParams) as T[];
      // No argument spread: a history table can hold more rows than the call stack allows.
      for (const row of result) rows.push(row);
    }
    return rows;
  }
}

function emptySource(readAt: string): ProjectReplicaSource {
  return {
    readAt,
    projects: [],
    workspaces: [],
    paired_device_workspace_grants: [],
    authorityKids: [],
    statuses: [],
    tags: [],
    providers: [],
    agent_profiles: [],
    profile_provider_configs: [],
    tracks: [],
    agents: [],
    epics: [],
    work_events: [],
    gate_events: [],
    usage_runs: [],
    usage_run_models: [],
    epic_tags: [],
    epic_comments: [],
    epic_relations: [],
    epic_time_segments: [],
    prompts: [],
    prompt_tags: [],
    agent_profile_prompts: [],
    teams: [],
    team_members: [],
    team_profiles: [],
    team_profile_configs: [],
    terminal_watchers: [],
    automation_subscribers: [],
    scheduled_epics: [],
    reviews: [],
    review_comments: [],
    provider_env_scopes: [],
    provider_settings: [],
    provider_models: [],
    provider_efforts: [],
    provider_plugin_defaults: [],
    project_provider_plugin_overrides: [],
    sender_skill_slugs: [],
    skill_project_disabled: [],
    source_project_enabled: [],
    settings: [],
    instanceSettings: decodeInstanceSettings(() => undefined, {}),
    sessions: [],
    epic_time_session_watermarks: [],
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function decodeInstanceSettings(
  readSetting: (key: keyof typeof settingsCodecs) => string | undefined,
  skillsSources: Record<string, boolean>,
): ReplicaInstanceSettings {
  return {
    messagePool: {
      enabled: settingsCodecs['messagePool.enabled'].decode(readSetting('messagePool.enabled')),
      delayMs: settingsCodecs['messagePool.delayMs'].decode(readSetting('messagePool.delayMs')),
      maxWaitMs: settingsCodecs['messagePool.maxWaitMs'].decode(
        readSetting('messagePool.maxWaitMs'),
      ),
      maxMessages: settingsCodecs['messagePool.maxMessages'].decode(
        readSetting('messagePool.maxMessages'),
      ),
      separator: settingsCodecs['messagePool.separator'].decode(
        readSetting('messagePool.separator'),
      ),
    },
    eventsEpicAssignedTemplate: settingsCodecs['events.epicAssigned.template'].effective(
      readSetting('events.epicAssigned.template'),
    ),
    skillsSources,
    activityIdleTimeoutMs: settingsCodecs['activity.idleTimeoutMs'].decode(
      readSetting('activity.idleTimeoutMs'),
    ),
    terminal: {
      inputMode: settingsCodecs['terminal.inputMode'].decode(readSetting('terminal.inputMode')),
      scrollbackLines: settingsCodecs['terminal.scrollback.lines'].decode(
        readSetting('terminal.scrollback.lines'),
      ),
      seedingMaxBytes: settingsCodecs['terminal.seeding.maxBytes'].decode(
        readSetting('terminal.seeding.maxBytes'),
      ),
      suppressCtrlCWithSelection: settingsCodecs['terminal.suppressCtrlCWithSelection'].decode(
        readSetting('terminal.suppressCtrlCWithSelection'),
      ),
    },
    skillsSyncOnStartup: settingsCodecs['skills.syncOnStartup'].decode(
      readSetting('skills.syncOnStartup'),
    ),
    messagingFollowNote: settingsCodecs['messaging.followNote'].decode(
      readSetting('messaging.followNote'),
    ),
  };
}

function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortById<T extends { id: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => compare(a.id, b.id));
}
