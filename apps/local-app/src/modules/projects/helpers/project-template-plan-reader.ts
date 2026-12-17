import { createHash } from 'node:crypto';
import type { SettingsService } from '../../settings/services/settings.service';
import type { TransactionalStorage } from '../../storage/interfaces/storage.interface';
import type { TeamsService } from '../../teams/services/teams.service';
import {
  readScheduleParentTitles,
  scheduleParentIdResolver,
} from '../template-codec/scheduled-epic-matching';
import { ALL_PROJECT_ROWS } from './project-list-options';

export interface ProjectTemplatePlanReaderDeps {
  storage: Pick<
    TransactionalStorage,
    | 'listPromptsSync'
    | 'listAgentProfilesSync'
    | 'listProjectProfilePromptLinksSync'
    | 'listProfileProviderConfigsByProfileSync'
    | 'listProfileProviderConfigsByIdsSync'
    | 'listAgentsSync'
    | 'listStatusesSync'
    | 'listWatchersSync'
    | 'listSubscribersSync'
    | 'listScheduledEpicsSync'
    | 'listProjectOpenScheduledEpicRunsSync'
    | 'listEpicsSync'
    | 'getEpicSync'
    | 'listProvidersSync'
    | 'listVaultFamilyAccessSync'
  >;
  teams: Pick<TeamsService, 'listTeamsSync' | 'getTeamSync'>;
  settings: Pick<SettingsService, 'readTemplatePlanSettings'>;
}

interface ProjectTemplatePlanReadOptions {
  incomingSchedules?: ReadonlyArray<{ templateParentEpicTitle?: string | null }>;
  mappedStatusIds?: ReadonlySet<string>;
  plannedEpicIds?: ReadonlySet<string>;
}

function withoutUpdatedAt<Row extends { updatedAt: string }>(rows: readonly Row[]) {
  return rows.map(({ updatedAt: _updatedAt, ...row }) => row);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

/** The provider config ids that the agents and the team profile selections use, once each. */
export function referencedConfigIds(
  agents: readonly { providerConfigId: string }[],
  teams: readonly { profileConfigSelections: readonly { configIds: readonly string[] }[] }[],
): string[] {
  return [
    ...new Set([
      ...agents.map(({ providerConfigId }) => providerConfigId),
      ...teams.flatMap(({ profileConfigSelections }) =>
        profileConfigSelections.flatMap(({ configIds }) => configIds),
      ),
    ]),
  ];
}

/** Read the same project inputs before planning and inside the owning apply transaction. */
export function readProjectTemplatePlanInputs(
  projectId: string,
  { storage, teams, settings }: ProjectTemplatePlanReaderDeps,
  { incomingSchedules = [], mappedStatusIds, plannedEpicIds }: ProjectTemplatePlanReadOptions = {},
) {
  const prompts = storage.listPromptsSync({ projectId, ...ALL_PROJECT_ROWS });
  const profiles = storage.listAgentProfilesSync({ projectId, ...ALL_PROJECT_ROWS });
  const agents = storage.listAgentsSync(projectId, 'main', ALL_PROJECT_ROWS);
  const statuses = storage.listStatusesSync(projectId, ALL_PROJECT_ROWS);
  const watchers = storage.listWatchersSync(projectId);
  const subscribers = storage.listSubscribersSync(projectId);
  const scheduledEpics = storage.listScheduledEpicsSync(projectId, ALL_PROJECT_ROWS);
  const epics = storage.listEpicsSync(projectId, ALL_PROJECT_ROWS);
  const teamDetails = teams
    .listTeamsSync(projectId, 'main', ALL_PROJECT_ROWS)
    .items.flatMap(({ id }) => {
      const team = teams.getTeamSync(id);
      return team ? [team] : [];
    });

  const configIds = referencedConfigIds(agents.items, teamDetails);
  const configsByProfile = profiles.items.map(({ id }) => ({
    profileId: id,
    configs: storage.listProfileProviderConfigsByProfileSync(id),
  }));
  const referencedConfigs = storage.listProfileProviderConfigsByIdsSync(configIds);
  const providers = storage
    .listProvidersSync(ALL_PROJECT_ROWS)
    .items.map(({ id, name }) => ({ id, name }));
  const projectSettings = settings.readTemplatePlanSettings(projectId);
  const parentEpicId = scheduleParentIdResolver(incomingSchedules.length ? epics.items : []);
  const scheduleParentTitles = readScheduleParentTitles(
    incomingSchedules.length ? scheduledEpics.items : [],
    storage.getEpicSync,
  );
  const epicWriteInputs = epics.items
    .filter(({ id }) => !plannedEpicIds || plannedEpicIds.has(id))
    .map(({ id, agentId, statusId }) => ({
      id,
      agentId,
      statusId: mappedStatusIds?.has(statusId) ? statusId : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const data = {
    prompts,
    profiles,
    agents,
    statuses,
    watchers,
    subscribers,
    scheduledEpics,
    scheduleParentTitles,
    epics,
    teams: teamDetails,
    referencedConfigs,
    providers,
  };
  const fingerprint = createHash('sha256')
    .update(
      canonicalJson({
        prompts: withoutUpdatedAt(prompts.items),
        profiles: withoutUpdatedAt(profiles.items),
        profilePromptLinks: storage.listProjectProfilePromptLinksSync(projectId),
        agents: withoutUpdatedAt(agents.items),
        statuses: withoutUpdatedAt(statuses.items),
        watchers: withoutUpdatedAt(watchers),
        subscribers: withoutUpdatedAt(subscribers),
        scheduledEpics: scheduledEpics.items.map(
          ({
            updatedAt: _updatedAt,
            nextRunAt: _cursor,
            lastRunAt: _lastRunAt,
            lastRunStatus: _lastRunStatus,
            lastError: _lastError,
            ...row
          }) => row,
        ),
        storedScheduleParentTitles: [...scheduleParentTitles],
        incomingScheduleParentIds: incomingSchedules.map(({ templateParentEpicTitle }) =>
          parentEpicId(templateParentEpicTitle),
        ),
        epicWriteInputs,
        teams: withoutUpdatedAt(teamDetails),
        configsByProfile: configsByProfile.map(({ profileId, configs }) => ({
          profileId,
          configs: withoutUpdatedAt(configs),
        })),
        referencedConfigs: withoutUpdatedAt(referencedConfigs),
        providers,
        settings: projectSettings,
        vaultAccess: storage.listVaultFamilyAccessSync({ projectId }),
      }),
    )
    .digest('hex');
  const openScheduledEpicRuns = storage.listProjectOpenScheduledEpicRunsSync(projectId);
  return { data, fingerprint, openScheduledEpicRuns };
}
