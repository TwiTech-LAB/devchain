import type { TrackScope } from '../../../storage/models/track-scope';
/**
 * Teams codec — owns the `teams` section.
 *
 * Apply composes the three legacy steps that the orchestrator used to run inline:
 *  1. `applyTeamOverrides` (the shared Task-2 pure helper) — merge `teamOverrides` onto the
 *     exported teams and remap profile names through the family-selection map;
 *  2. drop config selections whose provider was filtered out, keeping genuine template typos
 *     so strict import still surfaces them. Replace planning does this against the planned
 *     provider configs and checks each team's references and limits; other paths run
 *     `pruneUnavailableTeamProfileSelections` at write time;
 *  3. create each team, resolving member/lead/profile/config references against current
 *     storage. ImportContext supplies the remap and provider-filter inputs used before
 *     creation; current storage remains the source of truth for name and config resolution.
 * A preserved roster arrives with its permissions resolved and skips the first two steps.
 *
 * Failure (matrix row 13): replace is fatal, and the replace transaction rolls back. Create
 * is non-fatal (`onFailure: { replace: 'fatal', create: 'swallow' }`): the section
 * transaction rolls back, and create continues.
 */
import { presetNameKey } from '@devchain/shared';
import { ValidationError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import {
  buildProviderConfigLookupKey,
  planStoredProfileConfigs,
} from '../../helpers/template-agent-binding.helpers';
import { ALL_PROJECT_ROWS } from '../../helpers/project-list-options';
import { agentNameKey } from '../../../storage/models/agent-name-key';
import { applyTeamOverrides, type RemappableTeam } from '../../helpers/team-overrides.helpers';
import type {
  AgentProfileStorage,
  AgentStorage,
  ProfileProviderConfigStorage,
} from '../../../storage/interfaces/storage.interface';
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecPlanRuntime,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import {
  dedupeProfileConfigSelections,
  validateConcurrentTasksCap,
  validateLeadInMembers,
  validateMemberCapacity,
  validateMemberNonEmpty,
  validateSelectionsAgainstProfiles,
} from '../../../teams/services/teams.validators';
import type { ImportContext } from '../import-context';
import type {
  CodecApplyResult,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

const logger = createLogger('TeamsCodec');

type TeamsSection = ParsedTemplatePayload['teams'];
type TeamsPlan = { teams: RemappableTeam[]; pruned: boolean };

/** Teams-service slice the export builder reads (list + detail). */
export interface TeamsExportService {
  listTeams: (
    projectId: string,
    scope: TrackScope,
    options?: { limit?: number },
  ) => Promise<{
    items: Array<{
      id: string;
      name: string;
      description: string | null;
      teamLeadAgentId: string | null;
      memberCount: number;
    }>;
  }>;
  getTeam: (id: string) => Promise<{
    id: string;
    name: string;
    description: string | null;
    teamLeadAgentId: string | null;
    maxMembers: number;
    maxConcurrentTasks: number;
    allowTeamLeadCreateAgents: boolean;
    members: Array<{ agentId: string }>;
    profileIds: string[];
    profileConfigSelections: Array<{ profileId: string; configIds: string[] }>;
  } | null>;
}

// --- Export build (moved from project-export.ts `buildExportTeams`). -----------------
export async function buildExportTeams(
  project: { id: string },
  teamsService: TeamsExportService,
  storage: AgentProfileStorage & AgentStorage & ProfileProviderConfigStorage,
) {
  const { items: teamList } = await teamsService.listTeams(project.id, 'main', ALL_PROJECT_ROWS);
  const result: Array<{
    name: string;
    description: string | null;
    teamLeadAgentName: string | null;
    memberAgentNames: string[];
    maxMembers?: number;
    maxConcurrentTasks?: number;
    allowTeamLeadCreateAgents?: boolean;
    profileNames: string[];
    profileSelections?: Array<{ profileName: string; configNames: string[] }>;
  }> = [];

  for (const teamSummary of teamList) {
    const team = await teamsService.getTeam(teamSummary.id);
    if (!team) continue;

    // Resolve member agent names
    const memberAgentNames: string[] = [];
    let teamLeadAgentName: string | null = null;
    for (const member of team.members) {
      try {
        const agent = await storage.getAgent(member.agentId);
        memberAgentNames.push(agent.name);
        if (member.agentId === team.teamLeadAgentId) {
          teamLeadAgentName = agent.name;
        }
      } catch {
        // Agent may have been deleted; skip
      }
    }

    // Resolve profile names
    const profileNames: string[] = [];
    for (const profileId of team.profileIds) {
      try {
        const profile = await storage.getAgentProfile(profileId);
        profileNames.push(profile.name);
      } catch {
        // Profile may have been deleted; skip
      }
    }

    // Resolve profileConfigSelections → profileSelections (name-based)
    const profileSelections: Array<{ profileName: string; configNames: string[] }> = [];
    if (team.profileConfigSelections && team.profileConfigSelections.length > 0) {
      const profileIdToName = new Map<string, string>();
      for (let i = 0; i < team.profileIds.length; i++) {
        try {
          const profile = await storage.getAgentProfile(team.profileIds[i]);
          profileIdToName.set(profile.id, profile.name);
        } catch {
          // already resolved above; skip deleted profiles
        }
      }

      for (const sel of team.profileConfigSelections) {
        const pName = profileIdToName.get(sel.profileId);
        if (!pName) continue;
        const configNames: string[] = [];
        for (const configId of sel.configIds) {
          try {
            const config = await storage.getProfileProviderConfig(configId);
            configNames.push(config.name);
          } catch {
            // config may have been deleted; skip
          }
        }
        if (configNames.length > 0) {
          profileSelections.push({ profileName: pName, configNames });
        }
      }
    }

    result.push({
      name: team.name,
      description: team.description,
      teamLeadAgentName,
      memberAgentNames,
      ...(team.maxMembers !== 5 ? { maxMembers: team.maxMembers } : {}),
      // Import uses the member limit when the concurrency limit is omitted.
      ...(team.maxConcurrentTasks !== 5 || team.maxMembers !== 5
        ? { maxConcurrentTasks: team.maxConcurrentTasks }
        : {}),
      ...(team.allowTeamLeadCreateAgents ? { allowTeamLeadCreateAgents: true } : {}),
      profileNames,
      ...(profileSelections.length > 0 ? { profileSelections } : {}),
    });
  }

  return result;
}

// --- Prune (moved from project-import.ts `pruneUnavailableTeamProfileSelections`). -----
export function pruneUnavailableTeamProfileSelections<
  TTeam extends {
    name: string;
    profileNames?: string[];
    profileSelections?: Array<{ profileName: string; configNames: string[] }>;
  },
>(
  exportedTeams: TTeam[],
  profiles: Array<{
    id?: string;
    name: string;
    providerConfigs?: Array<{ name: string }>;
  }>,
  profileIdMap: Record<string, string>,
  configLookupMap: Map<string, string>,
): TTeam[] {
  const profileNameToNewId = new Map<string, string>();
  const knownConfigNamesByNewProfileId = new Map<string, Set<string>>();

  for (const profile of profiles) {
    if (!profile.id) continue;
    const newProfileId = profileIdMap[profile.id];
    if (!newProfileId) continue;

    profileNameToNewId.set(profile.name.trim().toLowerCase(), newProfileId);
    knownConfigNamesByNewProfileId.set(
      newProfileId,
      new Set((profile.providerConfigs ?? []).map((config) => config.name.trim().toLowerCase())),
    );
  }

  return pruneTeamSelections(exportedTeams, (profileName, configName) => {
    const profileId = profileNameToNewId.get(presetNameKey(profileName));
    return (
      profileId !== undefined &&
      knownConfigNamesByNewProfileId.get(profileId)?.has(presetNameKey(configName)) === true &&
      !configLookupMap.has(buildProviderConfigLookupKey(profileId, configName))
    );
  });
}

function pruneTeamSelections<
  TTeam extends {
    name: string;
    profileNames?: string[];
    profileSelections?: Array<{ profileName: string; configNames: string[] }>;
  },
>(teams: TTeam[], isUnavailable: (profileName: string, configName: string) => boolean): TTeam[] {
  return teams.map((team) => {
    if (!team.profileSelections || team.profileSelections.length === 0) {
      return team;
    }

    const profileSelections: Array<{ profileName: string; configNames: string[] }> = [];
    const profilesWithNoAvailableConfigs = new Set<string>();
    for (const selection of team.profileSelections) {
      if (selection.configNames.length === 0) {
        profileSelections.push(selection);
        continue;
      }

      const availableConfigNames: string[] = [];
      for (const configName of selection.configNames) {
        if (isUnavailable(selection.profileName, configName)) {
          logger.warn(
            {
              teamName: team.name,
              profileName: selection.profileName,
              configName,
            },
            'Team profile config unavailable after provider filtering; skipping config',
          );
          continue;
        }

        availableConfigNames.push(configName);
      }

      if (availableConfigNames.length > 0) {
        profileSelections.push({ ...selection, configNames: availableConfigNames });
      } else {
        profilesWithNoAvailableConfigs.add(selection.profileName.trim().toLowerCase());
        logger.warn(
          {
            teamName: team.name,
            profileName: selection.profileName,
          },
          'Team profile selection has no available configs after provider filtering; skipping selection',
        );
      }
    }

    const profileNames =
      profilesWithNoAvailableConfigs.size > 0
        ? team.profileNames?.filter(
            (profileName) => !profilesWithNoAvailableConfigs.has(profileName.trim().toLowerCase()),
          )
        : team.profileNames;

    const nextTeam =
      profileNames !== team.profileNames
        ? ({
            ...team,
            ...(profileNames !== undefined ? { profileNames } : {}),
          } as TTeam)
        : team;

    if (profileSelections.length > 0) {
      return { ...nextTeam, profileSelections };
    }

    const { profileSelections: _profileSelections, ...teamWithoutSelections } = nextTeam;
    return teamWithoutSelections as TTeam;
  });
}

function requireTeamReference<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new ValidationError(message);
  return value;
}

function resolveTeamRoster(team: RemappableTeam, findAgent: (name: string) => string | undefined) {
  const members = team.memberAgentNames.map((name) =>
    requireTeamReference(
      findAgent(agentNameKey(name)),
      `Team "${team.name}" references agent "${name}" which was not found in the project`,
    ),
  );
  const leadName = team.teamLeadAgentName;
  const lead = leadName
    ? requireTeamReference(
        findAgent(agentNameKey(leadName)),
        `Team "${team.name}" references team lead "${leadName}" which was not found in the project`,
      )
    : null;
  return { members, lead };
}

function resolveTeamProfiles(
  team: RemappableTeam,
  findProfile: (name: string) => string | undefined,
) {
  return (team.profileNames ?? []).map((name) =>
    requireTeamReference(
      findProfile(presetNameKey(name)),
      `Team "${team.name}" references profile "${name}" which was not found in the project`,
    ),
  );
}

function resolveSelectionProfile(
  teamName: string,
  profileName: string,
  findProfile: (name: string) => string | undefined,
) {
  return requireTeamReference(
    findProfile(presetNameKey(profileName)),
    `Team "${teamName}" references profile "${profileName}" in profileSelections which was not found in the project`,
  );
}

function resolveSelectionConfigs(
  teamName: string,
  selection: NonNullable<RemappableTeam['profileSelections']>[number],
  findConfig: (name: string) => string | undefined,
) {
  return selection.configNames.map((name) =>
    requireTeamReference(
      findConfig(presetNameKey(name)),
      `Team "${teamName}" references config "${name}" for profile "${selection.profileName}" which was not found`,
    ),
  );
}

class TeamsCodec extends PlannedTemplateCodec<TeamsSection, TeamsPlan> {
  readonly declaration = {
    // `selectedProfilesByFamily` (applyTeamOverrides + prune), `profileIdMap` +
    // `configLookupMap` (prune) come from the ImportContext. Agent/profile name→id
    // resolution queries live storage (verbatim from createImportedTeams) — see apply.
    section: 'teams',
    reads: ['selectedProfilesByFamily', 'profileIdMap', 'configLookupMap'],
    writes: [],
    requiresState: ['agentsPersisted'],
    modes: ['replace', 'create'],
    // Matrix row 13: replace is fatal; create is non-fatal (logged).
    onFailure: { replace: 'fatal', create: 'swallow' } as const,
  } as const;

  pick(payload: ParsedTemplatePayload): TeamsSection {
    return payload.teams;
  }

  build() {
    // Export build is invoked directly by project-export via `buildExportTeams`.
    return [];
  }

  protected prepare(
    teams: RemappableTeam[],
    ctx: ImportContext,
    mode: PipelineMode,
    rt: CodecPlanRuntime,
  ): TeamsPlan {
    if (!teams?.length || !ctx.has('selectedProfilesByFamily')) {
      return { teams: teams ?? [], pruned: false };
    }

    const selected = ctx.get('selectedProfilesByFamily');
    if (!rt.applyPreservedRoster) {
      for (const override of rt.teamOverrides ?? []) {
        if (!teams.some((team) => presetNameKey(team.name) === presetNameKey(override.teamName))) {
          logger.warn(
            { teamName: override.teamName },
            'teamOverrides references unknown team; skipping',
          );
        }
      }
      teams = applyTeamOverrides(
        teams,
        rt.teamOverrides,
        selected.profileNameRemapMap,
        selected.profilesToCreate,
      );
    }
    const agentNames = rt.plannedAgentNames;
    if (mode !== 'replace' || !agentNames) return { teams, pruned: false };

    const installed = rt.installedProviders ?? new Map<string, string>();
    const selectedProviders = rt.selectedProviders ?? installed;
    const profiles = new Map(
      selected.profilesToCreate.map((profile) => {
        const { configs } = planStoredProfileConfigs(profile, installed, selectedProviders);
        return [
          presetNameKey(profile.name),
          {
            knownConfigs: new Set(
              profile.id ? profile.providerConfigs?.map(({ name }) => presetNameKey(name)) : [],
            ),
            availableConfigs: new Set(configs.map(({ data }) => presetNameKey(data.name))),
          },
        ];
      }),
    );
    const effectiveTeams = rt.applyPreservedRoster
      ? teams
      : pruneTeamSelections(teams, (profileName, configName) => {
          const profile = profiles.get(presetNameKey(profileName));
          const config = presetNameKey(configName);
          return (
            profile?.knownConfigs.has(config) === true && !profile.availableConfigs.has(config)
          );
        });

    const findProfile = (name: string) => (profiles.has(name) ? name : undefined);
    for (const team of effectiveTeams) {
      try {
        const { members, lead } = resolveTeamRoster(team, (name) =>
          agentNames.has(name) ? name : undefined,
        );
        const uniqueMembers = [...new Set(members)];
        validateMemberNonEmpty(uniqueMembers);
        validateLeadInMembers(lead, uniqueMembers);

        const profileIds = resolveTeamProfiles(team, findProfile);
        const selections = (team.profileSelections ?? []).flatMap((selection) => {
          const profileId = resolveSelectionProfile(team.name, selection.profileName, findProfile);
          const configIds = resolveSelectionConfigs(team.name, selection, (name) =>
            profiles.get(profileId)?.availableConfigs.has(name) ? name : undefined,
          );
          return configIds.length ? [{ profileId, configIds }] : [];
        });
        validateSelectionsAgainstProfiles(
          dedupeProfileConfigSelections(selections) ?? [],
          profileIds,
        );

        const maxMembers = team.maxMembers ?? 5;
        validateConcurrentTasksCap(team.maxConcurrentTasks ?? maxMembers, maxMembers);
        validateMemberCapacity(uniqueMembers, lead, maxMembers, 'Initial team exceeds maxMembers');
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        throw new ValidationError(error.message, { ...error.details, teamName: team.name });
      }
    }
    return { teams: effectiveTeams, pruned: true };
  }

  protected *write(
    { teams, pruned }: TeamsPlan,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    if (!rt.teamsService || !teams.length) return { section: 'teams', log: { teams: 0 } };

    const { projectId } = rt;
    const selectedProfilesByFamily = ctx.get('selectedProfilesByFamily');
    const profileIdMap = ctx.get('profileIdMap');
    const teamsToImport =
      pruned || rt.applyPreservedRoster
        ? teams
        : pruneUnavailableTeamProfileSelections(
            teams,
            selectedProfilesByFamily.profilesToCreate,
            profileIdMap,
            ctx.get('configLookupMap'),
          );

    // Ordinary imports can reference profiles already in storage. The preserved roster
    // uses the selected profiles created by this import.
    const { storage } = rt;
    const { items: agents } = yield* sectionResult(
      storage.listAgents(projectId, 'main', ALL_PROJECT_ROWS),
    );
    const agentNameToId = new Map<string, string>();
    for (const agent of agents) {
      agentNameToId.set(agentNameKey(agent.name), agent.id);
    }

    const profileNameToId = new Map<string, string>();
    if (rt.applyPreservedRoster) {
      for (const profile of selectedProfilesByFamily.profilesToCreate) {
        const name = profile.name.trim().toLowerCase();
        const id = profileIdMap[profile.id ?? `name:${name}`];
        if (id) profileNameToId.set(name, id);
      }
    } else {
      const { items: profiles } = yield* sectionResult(
        storage.listAgentProfiles({ projectId, ...ALL_PROJECT_ROWS }),
      );
      for (const profile of profiles) {
        profileNameToId.set(profile.name.trim().toLowerCase(), profile.id);
      }
    }

    const createdTeamIds: string[] = [];

    try {
      for (const exportedTeam of teamsToImport) {
        const created = yield* this.createTeam(
          projectId,
          exportedTeam,
          agentNameToId,
          profileNameToId,
          storage,
          rt,
        );
        createdTeamIds.push(created.id);
      }

      return { section: 'teams', log: { teams: createdTeamIds.length } };
    } catch (error) {
      // Outside a transaction (`atomic` unset), delete only the teams created in this run.
      // Inside one, the owner's rollback removes them.
      if (!rt.atomic && createdTeamIds.length > 0) {
        logger.warn(
          { createdTeamIds, error },
          'Teams import failed; cleaning up partially created teams',
        );
        try {
          yield* sectionResult(rt.teamsService.deleteTeamsByIds(createdTeamIds));
        } catch (cleanupError) {
          logger.error({ cleanupError }, 'Failed to clean up partially imported teams');
        }
      }
      throw error;
    }
  }

  /** Resolve one team's name-based refs to ids and persist it (verbatim createImportedTeams). */
  private *createTeam(
    projectId: string,
    exportedTeam: RemappableTeam,
    agentNameToId: Map<string, string>,
    profileNameToId: Map<string, string>,
    storage: CodecProgramRuntime['storage'],
    rt: CodecProgramRuntime,
  ): SectionProgram<{ id: string }> {
    const { members: memberAgentIds, lead: teamLeadAgentId } = resolveTeamRoster(
      exportedTeam,
      (name) => agentNameToId.get(name),
    );
    const findProfile = (name: string) => profileNameToId.get(name);
    const profileIds = resolveTeamProfiles(exportedTeam, findProfile);

    let profileConfigSelections: Array<{ profileId: string; configIds: string[] }> | undefined;
    if (exportedTeam.profileSelections?.length) {
      profileConfigSelections = [];
      for (const selection of exportedTeam.profileSelections) {
        const profileId = resolveSelectionProfile(
          exportedTeam.name,
          selection.profileName,
          findProfile,
        );
        const configs = yield* sectionResult(
          storage.listProfileProviderConfigsByProfile(profileId),
        );
        const configNameToId = new Map(configs.map(({ name, id }) => [presetNameKey(name), id]));
        const configIds = resolveSelectionConfigs(exportedTeam.name, selection, (name) =>
          configNameToId.get(name),
        );
        if (configIds.length > 0) profileConfigSelections.push({ profileId, configIds });
      }
    }

    return yield* sectionResult(
      rt.teamsService!.createTeam({
        projectId,
        name: exportedTeam.name,
        description: exportedTeam.description ?? null,
        teamLeadAgentId,
        memberAgentIds,
        ...(exportedTeam.maxMembers !== undefined ? { maxMembers: exportedTeam.maxMembers } : {}),
        ...(exportedTeam.maxConcurrentTasks !== undefined
          ? { maxConcurrentTasks: exportedTeam.maxConcurrentTasks }
          : {}),
        ...(exportedTeam.allowTeamLeadCreateAgents !== undefined
          ? { allowTeamLeadCreateAgents: exportedTeam.allowTeamLeadCreateAgents }
          : {}),
        profileIds,
        ...(profileConfigSelections ? { profileConfigSelections } : {}),
      }),
    );
  }
}

export const teamsCodec = new TeamsCodec();
