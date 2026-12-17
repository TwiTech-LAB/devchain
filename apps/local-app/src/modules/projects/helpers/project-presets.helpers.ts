import { firstPresetTeamEntries, presetNameKey, type PresetTeamConfigs } from '@devchain/shared';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import type { EventsService } from '../../events/services/events.service';
import { publishAgentsUpdated } from '../../events/catalog/agent.updated';
import type { TemplatePresetDto } from '../../settings/dtos/settings.dto';
import type { SettingsService } from '../../settings/services/settings.service';
import type {
  AgentProfileStorage,
  AgentStorage,
  ProfileProviderConfigStorage,
  TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { TeamsService } from '../../teams/services/teams.service';
import {
  runSectionAsync,
  runSectionSync,
  sectionResult,
  type ImmediateOrAsync,
  type SectionProgram,
} from '../template-codec/section-program';
import { buildProviderConfigLookupKey } from './profile-mapping.helpers';
import { ALL_PROJECT_ROWS } from './project-list-options';

const logger = createLogger('ProjectsService');

export type ProjectPreset = TemplatePresetDto;
export type PresetAgentConfig = ProjectPreset['agentConfigs'][number];

export interface ApplyPresetNameMaps {
  agentNameToId: Map<string, string>;
  configLookupMap: Map<string, string>;
}

interface PresetMatchDeps {
  storage: AgentProfileStorage & AgentStorage & ProfileProviderConfigStorage;
  teamsService: Pick<TeamsService, 'listTeams' | 'getTeam'>;
}

interface PresetDeps extends PresetMatchDeps {
  settings: SettingsService;
  teamsService: Pick<TeamsService, 'listTeams' | 'getTeam' | 'updateTeam'>;
  eventsService?: Pick<EventsService, 'publish'>;
}

type PresetReader = {
  storage: ImmediateOrAsync<
    Pick<
      PresetMatchDeps['storage'],
      'listAgents' | 'listAgentProfiles' | 'listProfileProviderConfigsByProfile'
    >
  >;
  teamsService: {
    listTeams: TeamsService['listTeams'] | TeamsService['listTeamsSync'];
    getTeam: TeamsService['getTeam'] | TeamsService['getTeamSync'];
  };
};

interface SyncPresetDeps {
  storage: Pick<
    TransactionalStorage,
    | 'listAgentsSync'
    | 'listAgentProfilesSync'
    | 'listProfileProviderConfigsByProfileSync'
    | 'updateAgentInTransaction'
  >;
  teamsService: Pick<
    TeamsService,
    'listTeamsSync' | 'getTeamSync' | 'applyPresetTeamSelectionsInTransaction'
  >;
  settings: Pick<
    SettingsService,
    'getProjectPresets' | 'assertProjectMapsReadable' | 'setProjectActivePresetInTransaction'
  >;
}

function syncPresetStorage(storage: SyncPresetDeps['storage']) {
  return {
    listAgents: storage.listAgentsSync,
    listAgentProfiles: storage.listAgentProfilesSync,
    listProfileProviderConfigsByProfile: storage.listProfileProviderConfigsByProfileSync,
  };
}

export interface ApplyPresetResult {
  applied: number;
  warnings: string[];
  teamsApplied: number;
}

export type ApplyPresetFn = (
  projectId: string,
  presetName: string,
  nameMaps: ApplyPresetNameMaps,
  skipTeamNames: ReadonlySet<string>,
) => Promise<ApplyPresetResult>;

type TeamDetails = NonNullable<Awaited<ReturnType<TeamsService['getTeam']>>>;
type PresetTeamEntry = PresetTeamConfigs[number];

interface PlannedAgentUpdate {
  agentId: string;
  agentName: string;
  changes: {
    providerConfigId: string;
    modelOverride?: string | null;
    effortOverride?: string | null;
  };
}

interface PlannedTeamEntry {
  teamName: string;
  warnings: string[];
  update?: { teamId: string; profileConfigSelections: TeamDetails['profileConfigSelections'] };
}

function* loadPresetTeamLookups(
  projectId: string,
  deps: PresetReader,
): SectionProgram<{ teamIds: Map<string, string>; profileIds: Map<string, string> }> {
  const teams = yield* sectionResult(
    deps.teamsService.listTeams(projectId, 'main', ALL_PROJECT_ROWS),
  );
  const profiles = yield* sectionResult(
    deps.storage.listAgentProfiles({ projectId, ...ALL_PROJECT_ROWS }),
  );
  return {
    teamIds: buildNameToIdMap(teams.items),
    profileIds: buildNameToIdMap(profiles.items),
  };
}

function* resolveTeamSelections(
  entry: PresetTeamEntry,
  team: TeamDetails,
  profileIds: ReadonlyMap<string, string>,
  storage: Pick<PresetReader['storage'], 'listProfileProviderConfigsByProfile'>,
): SectionProgram<{
  selections: Map<string, Set<string>>;
  warnings: string[];
  currentSelections: Map<string, string[]>;
}> {
  const linkedProfileIds = new Set(team.profileIds);
  const selections = new Map<string, Set<string>>();
  const warnings: string[] = [];

  for (const { profileName, configNames } of entry.profileSelections) {
    const profileId = profileIds.get(presetNameKey(profileName));
    if (!profileId || !linkedProfileIds.has(profileId)) {
      warnings.push(
        `Profile "${profileName}" not found among linked profiles for team "${entry.teamName}"`,
      );
      continue;
    }

    const configs = yield* sectionResult(storage.listProfileProviderConfigsByProfile(profileId));
    const configIdsByName = new Map(
      configs.map((config) => [presetNameKey(config.name), config.id]),
    );
    const configIds = selections.get(profileId) ?? new Set<string>();
    for (const configName of configNames) {
      const configId = configIdsByName.get(presetNameKey(configName));
      if (configId) {
        configIds.add(configId);
      } else {
        warnings.push(
          `Provider config "${configName}" not found for profile "${profileName}" on team "${entry.teamName}"`,
        );
      }
    }
    selections.set(profileId, configIds);
  }

  const currentSelections = new Map(
    team.profileConfigSelections.map((row) => [row.profileId, row.configIds]),
  );
  return { selections, warnings, currentSelections };
}

export async function doesProjectMatchPresetWithHelper(
  projectId: string,
  preset: Pick<ProjectPreset, 'agentConfigs' | 'teamConfigs'>,
  deps: PresetMatchDeps,
): Promise<boolean> {
  const agentsRes = await deps.storage.listAgents(projectId, 'main', { limit: 1000, offset: 0 });
  const agentsByName = new Map(agentsRes.items.map((agent) => [presetNameKey(agent.name), agent]));

  const uniqueProviderConfigIds = new Set<string>();
  for (const agent of agentsRes.items) {
    if (agent.providerConfigId) {
      uniqueProviderConfigIds.add(agent.providerConfigId);
    }
  }

  const allProviderConfigs =
    uniqueProviderConfigIds.size > 0
      ? await deps.storage.listProfileProviderConfigsByIds(Array.from(uniqueProviderConfigIds))
      : [];

  const providerConfigNames = new Map(
    allProviderConfigs.map((config) => [config.id, presetNameKey(config.name)]),
  );

  for (const agentConfig of preset.agentConfigs) {
    const agent = agentsByName.get(presetNameKey(agentConfig.agentName));
    if (!agent) {
      return false;
    }

    const currentProviderConfigName = providerConfigNames.get(agent.providerConfigId ?? '');
    if (currentProviderConfigName !== presetNameKey(agentConfig.providerConfigName)) {
      return false;
    }

    // Omitted modelOverride means "don't care" for preset matching.
    if (agentConfig.modelOverride !== undefined) {
      const expectedModelOverride = agentConfig.modelOverride ?? null;
      const currentModelOverride = agent.modelOverride ?? null;
      if (currentModelOverride !== expectedModelOverride) {
        return false;
      }
    }

    // Omitted effortOverride means "don't care" for preset matching.
    if (agentConfig.effortOverride !== undefined) {
      const expectedEffortOverride = agentConfig.effortOverride ?? null;
      const currentEffortOverride = agent.effortOverride ?? null;
      if (currentEffortOverride !== expectedEffortOverride) {
        return false;
      }
    }
  }

  if (!preset.teamConfigs?.length) return true;

  const { teamIds, profileIds } = await runSectionAsync(loadPresetTeamLookups(projectId, deps));
  for (const [teamName, entry] of firstPresetTeamEntries(preset.teamConfigs)) {
    const teamId = teamIds.get(teamName);
    const team = teamId ? await deps.teamsService.getTeam(teamId) : null;
    if (!team) return false;

    const { selections, warnings, currentSelections } = await runSectionAsync(
      resolveTeamSelections(entry, team, profileIds, deps.storage),
    );
    if (warnings.length > 0) return false;

    for (const profileId of team.profileIds) {
      const currentIds = currentSelections.get(profileId) ?? [];
      const expectedIds = selections.get(profileId);
      if (
        currentIds.length !== (expectedIds?.size ?? 0) ||
        currentIds.some((id) => !expectedIds?.has(id))
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Apply the wizard/API's per-agent overrides using the same resolution as stored presets.
 * Override semantics: `undefined` = preserve existing, `null` = clear.
 */
export async function applyAgentConfigs(
  projectId: string,
  agentConfigs: PresetAgentConfig[],
  deps: Pick<PresetDeps, 'storage' | 'eventsService'>,
  nameMaps?: ApplyPresetNameMaps,
): Promise<{ applied: number; warnings: string[] }> {
  const { updates, warnings } = await runSectionAsync(
    planAgentUpdates(projectId, agentConfigs, deps.storage, nameMaps),
  );
  await applyPlannedAgentUpdates(projectId, updates, deps);
  return { applied: updates.length, warnings };
}

function* planAgentUpdates(
  projectId: string,
  agentConfigs: PresetAgentConfig[],
  storage: Pick<
    PresetReader['storage'],
    'listAgents' | 'listAgentProfiles' | 'listProfileProviderConfigsByProfile'
  >,
  nameMaps?: ApplyPresetNameMaps,
): SectionProgram<{ updates: PlannedAgentUpdate[]; warnings: string[] }> {
  const warnings: string[] = [];
  const updates: PlannedAgentUpdate[] = [];

  const agentsRes = yield* sectionResult(storage.listAgents(projectId, 'main', ALL_PROJECT_ROWS));
  const agentNameToId = nameMaps?.agentNameToId ?? buildNameToIdMap(agentsRes.items);
  const configLookupMap =
    nameMaps?.configLookupMap ?? (yield* buildProjectConfigLookupMap(projectId, storage));
  const agentsById = new Map(agentsRes.items.map((agent) => [agent.id, agent]));

  for (const { agentName, providerConfigName, modelOverride, effortOverride } of agentConfigs) {
    const agentId = agentNameToId.get(presetNameKey(agentName));
    if (!agentId) {
      warnings.push(`Agent "${agentName}" not found in project`);
      continue;
    }

    const agent = agentsById.get(agentId);
    if (!agent) continue;

    const providerConfigId = configLookupMap.get(
      buildProviderConfigLookupKey(agent.profileId, providerConfigName),
    );
    if (!providerConfigId) {
      warnings.push(`Provider config "${providerConfigName}" not found for agent "${agentName}"`);
      continue;
    }

    const changes: PlannedAgentUpdate['changes'] = { providerConfigId };
    if (modelOverride !== undefined) changes.modelOverride = modelOverride;
    if (effortOverride !== undefined) changes.effortOverride = effortOverride;
    updates.push({ agentId, agentName, changes });
  }

  return { updates, warnings };
}

async function applyPlannedAgentUpdates(
  projectId: string,
  updates: PlannedAgentUpdate[],
  deps: Pick<PresetDeps, 'storage' | 'eventsService'>,
): Promise<void> {
  // Repeated entries may name the same agent: one event per agent, sent after the loop so it
  // carries the final values. Writes that committed before a failed one still get theirs.
  const updatedAgentIds = new Set<string>();
  try {
    await runSectionAsync(
      writeAgentUpdates(
        projectId,
        updates,
        (agentId, changes) => deps.storage.updateAgent(agentId, changes),
        updatedAgentIds,
      ),
    );
  } finally {
    await publishAgentsUpdated(deps.eventsService, projectId, updatedAgentIds);
  }
}

/** Write each planned agent update in order, and add each written agent to `updatedAgentIds`. */
function* writeAgentUpdates(
  projectId: string,
  updates: PlannedAgentUpdate[],
  update: (agentId: string, changes: PlannedAgentUpdate['changes']) => unknown,
  updatedAgentIds: Set<string>,
): SectionProgram<void> {
  for (const { agentId, agentName, changes } of updates) {
    yield* sectionResult(update(agentId, changes));
    updatedAgentIds.add(agentId);
    logger.debug(
      { projectId, agentId, agentName, ...changes },
      'Applied agent config: updated agent provider config and overrides',
    );
  }
}

export async function applyPresetWithHelper(
  projectId: string,
  presetName: string,
  deps: PresetDeps,
  nameMaps?: ApplyPresetNameMaps,
  skipTeamNames?: ReadonlySet<string>,
): Promise<ApplyPresetResult> {
  logger.info({ projectId, presetName }, 'applyPreset');

  const selectedPreset = requirePreset(projectId, presetName, deps.settings);
  const { updates, warnings, teamEntries, fullMatch } = await runSectionAsync(
    preparePresetUpdate(projectId, selectedPreset, deps, nameMaps, skipTeamNames),
  );
  if (fullMatch) {
    deps.settings.assertProjectMapsReadable(['projectActivePresets']);
  }

  await applyPlannedAgentUpdates(projectId, updates, deps);
  const applied = updates.length;
  const teamsApplied = await runSectionAsync(
    applyPlannedTeamEntries(
      teamEntries,
      (id, data) => deps.teamsService.updateTeam(id, data),
      warnings,
    ),
  );
  if (fullMatch && warnings.length === 0) {
    await deps.settings.setProjectActivePreset(projectId, presetName);
    logger.info({ projectId, presetName }, 'Active preset set (full match)');
  }

  logger.info(
    { projectId, presetName, applied, teamsApplied, warnings: warnings.length },
    'Preset applied',
  );
  return { applied, warnings, teamsApplied };
}

function requirePreset(
  projectId: string,
  presetName: string,
  settings: Pick<SettingsService, 'getProjectPresets'>,
): ProjectPreset {
  const presets = settings.getProjectPresets(projectId);
  const selectedPreset = presets.find((preset) => preset.name === presetName);

  if (!selectedPreset) {
    throw new NotFoundError('Preset', presetName);
  }

  if (!selectedPreset.agentConfigs || !Array.isArray(selectedPreset.agentConfigs)) {
    throw new ValidationError(`Preset "${presetName}" has invalid or missing agentConfigs`, {
      presetName,
    });
  }

  return selectedPreset;
}

function* preparePresetUpdate(
  projectId: string,
  preset: ProjectPreset,
  deps: PresetReader,
  nameMaps?: ApplyPresetNameMaps,
  skipTeamNames?: ReadonlySet<string>,
): SectionProgram<{
  updates: PlannedAgentUpdate[];
  warnings: string[];
  teamEntries: PlannedTeamEntry[];
  fullMatch: boolean;
}> {
  const { updates, warnings } = yield* planAgentUpdates(
    projectId,
    preset.agentConfigs,
    deps.storage,
    nameMaps,
  );
  const teamEntries = preset.teamConfigs?.length
    ? yield* planTeamEntries(projectId, preset.teamConfigs, deps, skipTeamNames)
    : [];
  const fullMatch =
    updates.length === preset.agentConfigs.length &&
    warnings.length === 0 &&
    teamEntries.every((entry) => entry.warnings.length === 0);
  return { updates, warnings, teamEntries, fullMatch };
}

function writeAgentUpdatesInTransaction(
  projectId: string,
  updates: PlannedAgentUpdate[],
  storage: Pick<TransactionalStorage, 'updateAgentInTransaction'>,
): Set<string> {
  const updatedAgentIds = new Set<string>();
  runSectionSync(
    writeAgentUpdates(
      projectId,
      updates,
      (agentId, changes) => storage.updateAgentInTransaction(agentId, changes),
      updatedAgentIds,
    ),
  );
  return updatedAgentIds;
}

export function applyAgentConfigsInTransaction(
  projectId: string,
  agentConfigs: PresetAgentConfig[],
  storage: SyncPresetDeps['storage'],
  nameMaps?: ApplyPresetNameMaps,
) {
  const { updates, warnings } = runSectionSync(
    planAgentUpdates(projectId, agentConfigs, syncPresetStorage(storage), nameMaps),
  );
  const updatedAgentIds = writeAgentUpdatesInTransaction(projectId, updates, storage);
  return { applied: updates.length, warnings, updatedAgentIds };
}

export function applyPresetInTransaction(
  projectId: string,
  presetName: string,
  deps: SyncPresetDeps,
  nameMaps?: ApplyPresetNameMaps,
  skipTeamNames?: ReadonlySet<string>,
  shouldAbortTeamUpdate?: (error: unknown) => boolean,
) {
  const preset = requirePreset(projectId, presetName, deps.settings);
  const { updates, warnings, teamEntries, fullMatch } = runSectionSync(
    preparePresetUpdate(
      projectId,
      preset,
      {
        storage: syncPresetStorage(deps.storage),
        teamsService: {
          listTeams: deps.teamsService.listTeamsSync.bind(deps.teamsService),
          getTeam: deps.teamsService.getTeamSync.bind(deps.teamsService),
        },
      },
      nameMaps,
      skipTeamNames,
    ),
  );
  if (fullMatch) deps.settings.assertProjectMapsReadable(['projectActivePresets']);
  const updatedAgentIds = writeAgentUpdatesInTransaction(projectId, updates, deps.storage);
  const teamsApplied = runSectionSync(
    applyPlannedTeamEntries(
      teamEntries,
      (teamId, { profileConfigSelections }) =>
        deps.teamsService.applyPresetTeamSelectionsInTransaction(
          teamId,
          profileConfigSelections ?? [],
        ),
      warnings,
      shouldAbortTeamUpdate,
    ),
  );
  if (fullMatch && warnings.length === 0) {
    deps.settings.setProjectActivePresetInTransaction(projectId, presetName);
  }
  return { applied: updates.length, warnings, teamsApplied, updatedAgentIds };
}

function* planTeamEntries(
  projectId: string,
  teamConfigs: PresetTeamConfigs,
  deps: PresetReader,
  skipTeamNames?: ReadonlySet<string>,
): SectionProgram<PlannedTeamEntry[]> {
  const { teamIds, profileIds } = yield* loadPresetTeamLookups(projectId, deps);
  const skipped = new Set(Array.from(skipTeamNames ?? [], presetNameKey));
  const entries: PlannedTeamEntry[] = [];

  for (const [teamName, entry] of firstPresetTeamEntries(teamConfigs)) {
    const teamId = teamIds.get(teamName);
    if (teamId && skipped.has(teamName)) continue;

    const team = teamId ? yield* sectionResult(deps.teamsService.getTeam(teamId)) : null;
    if (!team) {
      entries.push({
        teamName: entry.teamName,
        warnings: [`Team "${entry.teamName}" not found in project`],
      });
      continue;
    }

    const resolved = yield* resolveTeamSelections(entry, team, profileIds, deps.storage);

    const profileConfigSelections: TeamDetails['profileConfigSelections'] = [];
    for (const [profileId, resolvedIds] of resolved.selections) {
      // Missing rows allow all configs, so stale names must preserve existing restrictions.
      const configIds =
        resolvedIds.size > 0 ? [...resolvedIds] : resolved.currentSelections.get(profileId);
      if (configIds?.length) profileConfigSelections.push({ profileId, configIds });
    }

    entries.push({
      teamName: entry.teamName,
      warnings: resolved.warnings,
      update: { teamId: team.id, profileConfigSelections },
    });
  }

  return entries;
}

function* applyPlannedTeamEntries(
  entries: PlannedTeamEntry[],
  updateTeam: ImmediateOrAsync<Pick<TeamsService, 'updateTeam'>>['updateTeam'],
  warnings: string[],
  shouldAbortTeamUpdate?: (error: unknown) => boolean,
): SectionProgram<number> {
  let applied = 0;
  for (const entry of entries) {
    warnings.push(...entry.warnings);
    if (!entry.update) continue;

    const { teamId, profileConfigSelections } = entry.update;
    try {
      yield* sectionResult(updateTeam(teamId, { profileConfigSelections }));
      applied++;
    } catch (error) {
      if (shouldAbortTeamUpdate?.(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Failed to apply preset to team "${entry.teamName}": ${message}`);
    }
  }

  return applied;
}

function buildNameToIdMap(items: ReadonlyArray<{ id: string; name: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    map.set(presetNameKey(item.name), item.id);
  }
  return map;
}

function* buildProjectConfigLookupMap(
  projectId: string,
  storage: Pick<
    PresetReader['storage'],
    'listAgentProfiles' | 'listProfileProviderConfigsByProfile'
  >,
): SectionProgram<Map<string, string>> {
  const configLookupMap = new Map<string, string>();

  const profilesRes = yield* sectionResult(
    storage.listAgentProfiles({ projectId, ...ALL_PROJECT_ROWS }),
  );

  for (const profile of profilesRes.items) {
    const configs = yield* sectionResult(storage.listProfileProviderConfigsByProfile(profile.id));
    for (const config of configs) {
      const lookupKey = buildProviderConfigLookupKey(profile.id, config.name);
      configLookupMap.set(lookupKey, config.id);
    }
  }

  return configLookupMap;
}
