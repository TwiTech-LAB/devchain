import { presetNameKey, type ExportData } from '@devchain/shared';
import {
  buildProviderConfigLookupKey,
  planStoredProfileConfigs,
  templateProfileKey,
} from './template-agent-binding.helpers';

/**
 * Plans how a replace import moves track agents and track team links from the project's live
 * profiles to the profiles that the import creates. Track rows share Main's profile and
 * provider-config rows, and the import replaces those rows.
 */

interface LiveProfile {
  id: string;
  name: string;
  familySlug?: string | null;
}

interface LiveConfig {
  id: string;
  profileId: string;
  name: string;
  providerId: string;
}

interface TrackAgentRow {
  id: string;
  name: string;
  trackId: string | null;
  profileId: string;
  providerConfigId: string;
  modelOverride: string | null;
  effortOverride: string | null;
}

interface TrackTeamRow {
  id: string;
  profileIds: string[];
  profileConfigSelections: Array<{ profileId: string; configIds: string[] }>;
}

interface TargetProfile {
  /** The profile's key in `profileIdMap`. It identifies the target; the name only finds it. */
  key: string;
  name: string;
  familySlug: string | null;
  configs: Array<{ name: string; providerName: string; eligible: boolean }>;
}

export interface TrackRebindInput {
  trackNames: ReadonlyMap<string, string>;
  agents: readonly TrackAgentRow[];
  teams: readonly TrackTeamRow[];
  profiles: readonly LiveProfile[];
  configs: readonly LiveConfig[];
  providers: ReadonlyArray<{ id: string; name: string }>;
  targets: readonly TargetProfile[];
}

export interface UnmatchedTrackAgent {
  trackName: string;
  agentName: string;
  profileName: string | null;
}

/**
 * Targets are identified by the `profileIdMap` key of the matched profile and by the config name
 * of the created rows. A profile name is not an identity: two created profiles can share a name key.
 */
export interface TrackRebindPlan {
  agents: Array<{
    agentId: string;
    profileKey: string;
    configName: string;
    clearOverrides: boolean;
  }>;
  /** `configNames: null` is an unrestricted link. */
  teams: Array<{
    teamId: string;
    links: Array<{ profileKey: string; configNames: string[] | null }>;
  }>;
  unmatched: UnmatchedTrackAgent[];
}

export function planTrackRebind(input: TrackRebindInput): TrackRebindPlan {
  const profiles = new Map(input.profiles.map((profile) => [profile.id, profile]));
  const configs = new Map(input.configs.map((config) => [config.id, config]));
  const providerNames = new Map(input.providers.map(({ id, name }) => [id, presetNameKey(name)]));
  // Two targets can share a name key. The exact stored name then selects between them.
  const targetsByExactName = new Map(input.targets.map((target) => [target.name.trim(), target]));
  const targetsByName = new Map(
    input.targets.map((target) => [presetNameKey(target.name), target]),
  );
  const targetsByFamily = new Map(
    input.targets.flatMap((target) =>
      target.familySlug ? [[presetNameKey(target.familySlug), target] as const] : [],
    ),
  );
  const targetFor = (profileId: string): TargetProfile | undefined => {
    const profile = profiles.get(profileId);
    if (!profile) return undefined;
    return (
      targetsByExactName.get(profile.name.trim()) ??
      targetsByName.get(presetNameKey(profile.name)) ??
      (profile.familySlug ? targetsByFamily.get(presetNameKey(profile.familySlug)) : undefined)
    );
  };

  const plan: TrackRebindPlan = { agents: [], teams: [], unmatched: [] };
  for (const agent of input.agents) {
    const target = targetFor(agent.profileId);
    const current = configs.get(agent.providerConfigId);
    const eligible = target?.configs.filter((config) => config.eligible) ?? [];
    const config =
      (current &&
        eligible.find(({ name }) => presetNameKey(name) === presetNameKey(current.name))) ??
      eligible[0];
    if (!target || !config) {
      plan.unmatched.push({
        trackName: (agent.trackId && input.trackNames.get(agent.trackId)) ?? '',
        agentName: agent.name,
        profileName: profiles.get(agent.profileId)?.name ?? null,
      });
      continue;
    }
    const sameOption =
      current !== undefined &&
      presetNameKey(current.name) === presetNameKey(config.name) &&
      providerNames.get(current.providerId) === presetNameKey(config.providerName);
    plan.agents.push({
      agentId: agent.id,
      profileKey: target.key,
      configName: config.name,
      clearOverrides:
        !sameOption && (agent.modelOverride !== null || agent.effortOverride !== null),
    });
  }

  for (const team of input.teams) {
    const restricted = new Map(
      team.profileConfigSelections
        .filter(({ configIds }) => configIds.length > 0)
        .map(({ profileId, configIds }) => [profileId, configIds]),
    );
    const links = new Map<string, Set<string> | null>();
    for (const profileId of new Set(team.profileIds)) {
      const target = targetFor(profileId);
      if (!target) continue;
      const configIds = restricted.get(profileId);
      if (!configIds) {
        links.set(target.key, null);
        continue;
      }
      const names = new Set<string>();
      for (const configId of configIds) {
        const config = configs.get(configId);
        const match =
          config &&
          target.configs.find(({ name }) => presetNameKey(name) === presetNameKey(config.name));
        if (match) names.add(match.name);
      }
      if (names.size === 0) continue;
      const merged = links.get(target.key);
      if (merged === null) continue;
      links.set(target.key, new Set([...(merged ?? []), ...names]));
    }
    plan.teams.push({
      teamId: team.id,
      links: [...links].map(([profileKey, names]) => ({
        profileKey,
        configNames: names ? [...names] : null,
      })),
    });
  }
  return plan;
}

/** The created profiles and their configs, as the profiles codec stores them. */
export function planTrackRebindTargets(
  profiles: ReadonlyArray<ExportData['profiles'][number]>,
  installedProviders: ReadonlyMap<string, string>,
  selectedProviders: ReadonlyMap<string, string>,
): TargetProfile[] {
  return profiles.map((profile) => ({
    key: templateProfileKey(profile),
    name: profile.name,
    familySlug: profile.familySlug ?? null,
    configs: planStoredProfileConfigs(profile, installedProviders, selectedProviders).configs.map(
      ({ data, providerName, eligible }) => ({ name: data.name, providerName, eligible }),
    ),
  }));
}

/** Resolves a plan to the ids that the profiles codec created. A missing id is a defect. */
export function resolveTrackRebindIds(
  plan: TrackRebindPlan,
  created: {
    profileIdMap: Readonly<Record<string, string>>;
    configLookupMap: ReadonlyMap<string, string>;
    selectionEligibleConfigLookupMap: ReadonlyMap<string, string>;
  },
) {
  const profileId = (profileKey: string) => {
    const id = Object.hasOwn(created.profileIdMap, profileKey)
      ? created.profileIdMap[profileKey]
      : undefined;
    if (!id) throw new Error(`The import did not create the profile "${profileKey}".`);
    return id;
  };
  const configId = (lookup: ReadonlyMap<string, string>, profile: string, name: string) => {
    const id = lookup.get(buildProviderConfigLookupKey(profile, name));
    if (!id) throw new Error(`The import did not create the config "${name}".`);
    return id;
  };
  return {
    agents: plan.agents.map(({ agentId, profileKey, configName, clearOverrides }) => {
      const id = profileId(profileKey);
      return {
        agentId,
        update: {
          profileId: id,
          providerConfigId: configId(created.selectionEligibleConfigLookupMap, id, configName),
          ...(clearOverrides ? { modelOverride: null, effortOverride: null } : {}),
        },
      };
    }),
    teams: plan.teams.map(({ teamId, links }) => {
      const resolved = links.map(({ profileKey, configNames }) => {
        const id = profileId(profileKey);
        return {
          profileId: id,
          configIds: (configNames ?? []).map((name) => configId(created.configLookupMap, id, name)),
        };
      });
      return {
        teamId,
        profileIds: resolved.map(({ profileId: id }) => id),
        profileConfigSelections: resolved.filter(({ configIds }) => configIds.length > 0),
      };
    }),
  };
}
