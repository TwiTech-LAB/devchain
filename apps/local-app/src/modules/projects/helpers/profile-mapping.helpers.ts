import type { ExportData } from '@devchain/shared';
import type {
  FamilyAlternative,
  TemplateAgentBindingFailure,
} from '../../../common/project-preservation.contract';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import {
  describeTemplateOptionNameCollision,
  findTemplateOptionNameCollisions,
} from '../../../common/template-option-names';
import { agentNameKey } from '../../storage/models/agent-name-key';
import {
  agentProviderOption,
  profileOptionProviderNames,
  resolveFamilyVariants,
  type FamilyTemplateAgent,
  type FamilyTemplateProfile,
} from '../../../common/template-family-variants';
import {
  buildProviderConfigLookupKey,
  planStoredProfileConfigs,
  resolveTemplateAgentBinding,
} from './template-agent-binding.helpers';

export {
  buildProviderConfigLookupKey,
  preserveImportedEnv,
} from './template-agent-binding.helpers';

export type { FamilyAlternative } from '../../../common/project-preservation.contract';

export interface FamilyAlternativesResult {
  alternatives: FamilyAlternative[];
  missingProviders: string[];
  canImport: boolean;
}

export interface ProjectSettingsTemplateInput {
  initialPromptTitle?: string;
  autoCleanStatusLabels?: string[];
  epicAssignedTemplate?: string;
  messagePoolSettings?: {
    enabled?: boolean;
    delayMs?: number;
    maxWaitMs?: number;
    maxMessages?: number;
    separator?: string;
  };
}

interface LoggerLike {
  warn?: (obj: Record<string, unknown>, msg: string) => void;
}

export function hasAvailableProfileOption(
  profile: FamilyTemplateProfile,
  providers: { has(name: string): boolean },
): boolean {
  return profileOptionProviderNames(profile).some((name) => providers.has(name));
}

export function inspectProfileAdmission(
  profiles: readonly ExportData['profiles'][number][],
  installedProviders: ReadonlyMap<string, string>,
  options: {
    agents: readonly FamilyTemplateAgent[];
    agentProfileMap: ReadonlyMap<string, string>;
    selectedProviders: ReadonlyMap<string, string>;
    applyPreservedRoster?: boolean;
    diagnosedAgentNames?: ReadonlySet<string>;
    diagnosedProfileNames?: ReadonlySet<string>;
  },
) {
  const unavailableProfiles: Array<{ profileName: string; missingProviders: string[] }> = [];
  const ambiguousOptions: Array<{ profileName: string; configNames: string[] }> = [];
  const seenFamilies = new Set<string>();
  const duplicateFamilies = new Set<string>();
  const storedProfiles = new Map<string, { profileName: string; providerNames: string[] }>();
  const eligibleConfigs = new Map<string, string>();
  for (const profile of profiles) {
    const { familySlug } = profile;
    if (familySlug != null) {
      if (seenFamilies.has(familySlug)) duplicateFamilies.add(familySlug);
      seenFamilies.add(familySlug);
    }
    const { configs } = planStoredProfileConfigs(
      profile,
      installedProviders,
      options.selectedProviders,
    );
    if (!options.diagnosedProfileNames?.has(profile.name)) {
      const configNames = findTemplateOptionNameCollisions(
        configs.map(({ data }) => data.name),
      ).flat();
      if (configNames.length) ambiguousOptions.push({ profileName: profile.name, configNames });
    }
    const providerNames = [
      ...new Set(
        configs.length
          ? configs.map(({ providerName }) => providerName)
          : profileOptionProviderNames(profile),
      ),
    ].sort();
    if (!configs.length) {
      unavailableProfiles.push({
        profileName: profile.name,
        missingProviders: providerNames,
      });
    }
    if (!profile.id) continue;
    storedProfiles.set(profile.id, { profileName: profile.name, providerNames });
    for (const { data, eligible } of configs) {
      if (eligible)
        eligibleConfigs.set(buildProviderConfigLookupKey(profile.id, data.name), data.name);
    }
  }

  const storedProfileIds = Object.fromEntries(Array.from(storedProfiles.keys(), (id) => [id, id]));
  const unavailableAgents: TemplateAgentBindingFailure[] = [];
  for (const agent of options.agents) {
    if (options.diagnosedAgentNames?.has(agentNameKey(agent.name))) continue;
    const binding = resolveTemplateAgentBinding(
      agent,
      options.agentProfileMap,
      storedProfileIds,
      eligibleConfigs,
      options.applyPreservedRoster,
    );
    if (binding.status === 'bound') continue;
    const profile = binding.sourceProfileId
      ? storedProfiles.get(binding.sourceProfileId)
      : undefined;
    unavailableAgents.push({
      agentName: agent.name,
      profileId: binding.sourceProfileId,
      profileName: profile?.profileName ?? null,
      reason: binding.status,
      providerNames: profile?.providerNames ?? [],
    });
  }

  const familySlugs = [...duplicateFamilies].sort();
  return {
    unavailableProfiles,
    ambiguousOptionNames: ambiguousOptions.length
      ? {
          message: ambiguousOptions
            .map(({ profileName, configNames }) =>
              describeTemplateOptionNameCollision(profileName, configNames),
            )
            .join(' '),
          details: { profiles: ambiguousOptions },
        }
      : null,
    duplicateFamilies: familySlugs.length
      ? {
          message: `Template selects more than one profile for each of these families: ${familySlugs.map((slug) => JSON.stringify(slug)).join(', ')}.`,
          details: { familySlugs },
        }
      : null,
    agentBindingIssue: unavailableAgents.length
      ? {
          message: unavailableAgents
            .map(({ agentName, profileId, profileName, providerNames, reason }) => {
              const name = JSON.stringify(agentName);
              if (reason === 'profile_not_stored') {
                return profileId
                  ? `${name} references missing template profile ${JSON.stringify(profileId)}.`
                  : `${name} needs a template profile.`;
              }
              return `${name} needs a selectable config on ${JSON.stringify(profileName)}. Select a supported provider (${providerNames.join(', ')}).`;
            })
            .join(' '),
          details: { agents: unavailableAgents },
        }
      : null,
  };
}

type NamedEntity = {
  id?: string;
  name: string;
};

/**
 * Build the transient selected-provider choice set in lowercase, or `undefined` when absent.
 */
function toProviderAllowlist(selectedProviderNames: string[] | undefined): Set<string> | undefined {
  if (!selectedProviderNames) return undefined;
  return new Set(selectedProviderNames.map((name) => name.trim().toLowerCase()));
}

/**
 * Collect every provider a template references (name(lowercased)), from BOTH profile default
 * providers (`profiles[].provider.name`) AND embedded provider configs
 * (`profiles[].providerConfigs[].providerName`). Missing-provider reporting is driven by this union,
 * so a provider referenced only by a config — never as a profile default — is still checked for
 * installation.
 */
export function collectReferencedProviderNames(
  profiles: Array<Pick<FamilyTemplateProfile, 'provider' | 'providerConfigs'>>,
): Set<string> {
  const referenced = new Set<string>();
  for (const profile of profiles) {
    referenced.add(profile.provider.name.trim().toLowerCase());
    for (const config of profile.providerConfigs ?? []) {
      referenced.add(config.providerName.trim().toLowerCase());
    }
  }
  return referenced;
}

export async function resolveProvidersFromStorage(
  storage: Pick<StorageService, 'listProviders'>,
  referencedProviderNames: Set<string>,
  selectedProviderNames?: string[],
) {
  const providers = await storage.listProviders();
  return resolveTemplateProviders(providers.items, referencedProviderNames, selectedProviderNames);
}

export function resolveTemplateProviders(
  providers: readonly { id: string; name: string }[],
  referencedProviderNames: Set<string>,
  selectedProviderNames?: string[],
): {
  /**
   * Every locally installed provider (name(lowercased) → id). Authoritative for persistence,
   * watcher/team restoration, and validation: an installed provider is available even when the
   * Step-1 wizard did not select it.
   */
  installed: Map<string, string>;
  /**
   * The installed map narrowed to the Step-1 wizard choices (identical to `installed` when no
   * selection is given). Drives family/wizard choices only — never persistence or missing reporting.
   */
  selected: Map<string, string>;
  /**
   * Referenced providers that are genuinely NOT installed. An installed-but-deselected provider is
   * NOT missing — deselection is a wizard-scope concern, not an availability one.
   */
  missing: string[];
} {
  const allow = toProviderAllowlist(selectedProviderNames);
  const installed = new Map<string, string>();
  const selected = new Map<string, string>();
  for (const prov of providers) {
    const key = prov.name.trim().toLowerCase();
    installed.set(key, prov.id);
    if (!allow || allow.has(key)) selected.set(key, prov.id);
  }
  const missing = Array.from(referencedProviderNames).filter((name) => !installed.has(name));
  return { installed, selected, missing };
}

export async function computeFamilyAlternativesFromStorage(
  storage: Pick<StorageService, 'listProviders'>,
  templateProfiles: FamilyTemplateProfile[],
  templateAgents: FamilyTemplateAgent[],
  logger?: LoggerLike,
  selectedProviderNames?: string[],
): Promise<FamilyAlternativesResult> {
  const localProviders = await storage.listProviders();
  const allow = toProviderAllowlist(selectedProviderNames);
  const installedProviderNames = new Set(
    localProviders.items.map((provider) => provider.name.trim().toLowerCase()),
  );
  const availableProviderNames = new Set(
    Array.from(installedProviderNames).filter((name) => !allow || allow.has(name)),
  );
  return computeFamilyAlternatives(
    templateProfiles,
    templateAgents,
    availableProviderNames,
    logger,
    installedProviderNames,
  );
}

/**
 * The selected provider set controls family choices. Missing-provider reporting uses the full
 * installed set so excluding a provider in the wizard never marks it as missing.
 */
export function computeFamilyAlternatives(
  templateProfiles: FamilyTemplateProfile[],
  templateAgents: FamilyTemplateAgent[],
  availableProviderNames: Set<string>,
  _logger?: LoggerLike,
  installedProviderNames?: Set<string>,
  preservedProfileIds?: ReadonlySet<string>,
): FamilyAlternativesResult {
  const installed = installedProviderNames ?? availableProviderNames;
  const alternatives: FamilyAlternative[] = [];
  const missingProviders = new Set<string>();

  for (const family of resolveFamilyVariants(templateProfiles, templateAgents, {
    selectedProviders: availableProviderNames,
  })) {
    const { familySlug, variants, availableVariants, referenced, selection } = family;
    const automatic = selection.status === 'selected' ? selection.variant : undefined;
    const preserved = variants.find(
      ({ profile }) => profile.id && preservedProfileIds?.has(profile.id),
    );
    if (!referenced && !preserved) continue;

    const declared = collectReferencedProviderNames(variants.map(({ profile }) => profile));
    for (const name of declared) {
      if (!installed.has(name)) missingProviders.add(name);
    }

    const availableProviders = [
      ...new Set(availableVariants.flatMap(({ providerNames }) => providerNames)),
    ].sort();
    const hasAlternatives = availableProviders.length > 0;
    const defaultProvider = automatic
      ? automatic.providerNames.includes(automatic.preferredProvider)
        ? automatic.preferredProvider
        : automatic.providerNames[0]
      : ((referenced ?? preserved)?.preferredProvider ?? '');
    alternatives.push({
      familySlug,
      defaultProvider,
      defaultProviderAvailable: automatic !== undefined,
      availableProviders,
      hasAlternatives,
      ...(!hasAlternatives && {
        installableProviders: [
          ...new Set(
            variants
              .filter(({ profile }) => profile.id)
              .flatMap(({ profile }) => profileOptionProviderNames(profile))
              .filter((name) => !installed.has(name)),
          ),
        ].sort(),
      }),
    });
  }

  return {
    alternatives,
    missingProviders: [...missingProviders].sort(),
    canImport: alternatives.every(({ hasAlternatives }) => hasAlternatives),
  };
}

export interface PresetProviderCoverage {
  /** Preset name (original case as declared in the template). */
  presetName: string;
  /** Agent name (lowercase) → resolved provider name (lowercase). */
  agentResolvedProviders: Map<string, string>;
  /** Agent names (lowercase) whose resolved provider is locally available. */
  coveredAgentNames: Set<string>;
  /** True when every template agent is covered by an available provider via this preset. */
  coversAllAgents: boolean;
  /** Sorted unique provider names this preset's agentConfigs resolve to. */
  referencedProviders: string[];
}

/**
 * Derive, per template preset, the providers its agentConfigs resolve to by walking
 * agentConfig → agent → profile → providerConfig → providerName. SINGLE source of truth for
 * preset→provider derivation: consumed by BOTH the setup-preview endpoint (all presets) and
 * the create-path preset-coverage gate (selected preset) — do not fork this logic.
 *
 * Pure (no IO): pass `availableProviderNames` (lowercased) from storage. Pass
 * `options.selectedPresetName` to short-circuit to a single preset (create-path use).
 */
export function derivePresetProviderCoverage(
  presets: Array<{
    name: string;
    agentConfigs: Array<{ agentName: string; providerConfigName: string }>;
  }>,
  profiles: FamilyTemplateProfile[],
  agents: FamilyTemplateAgent[],
  availableProviderNames: Set<string>,
  options?: { selectedPresetName?: string },
): PresetProviderCoverage[] {
  // profileId → Map<configName(lower), providerName(lower)>
  const profileConfigsByProfileId = new Map<string, Map<string, string>>();
  for (const prof of profiles) {
    if (!prof.id) continue;
    const providerConfigs = prof.providerConfigs;
    if (!providerConfigs) continue;
    const configMap = new Map<string, string>();
    for (const pc of providerConfigs) {
      configMap.set(pc.name.trim().toLowerCase(), pc.providerName.trim().toLowerCase());
    }
    profileConfigsByProfileId.set(prof.id, configMap);
  }

  // agentName(lower) → profileId
  const agentNameToProfileId = new Map<string, string>();
  for (const agent of agents) {
    if (agent.profileId) {
      agentNameToProfileId.set(agentNameKey(agent.name), agent.profileId);
    }
  }

  const allTemplateAgentNames = new Set(agents.map((a) => agentNameKey(a.name)));

  const results: PresetProviderCoverage[] = [];
  for (const preset of presets) {
    if (options?.selectedPresetName && preset.name !== options.selectedPresetName) continue;

    const agentResolvedProviders = new Map<string, string>();
    const coveredAgentNames = new Set<string>();
    let allCovered = true;

    for (const ac of preset.agentConfigs) {
      const agentKey = agentNameKey(ac.agentName);
      const profileId = agentNameToProfileId.get(agentKey);
      if (!profileId) {
        allCovered = false;
        continue;
      }
      const configMap = profileConfigsByProfileId.get(profileId);
      const providerName = configMap?.get(ac.providerConfigName.trim().toLowerCase());
      if (providerName) {
        agentResolvedProviders.set(agentKey, providerName);
      }
      if (providerName && availableProviderNames.has(providerName)) {
        coveredAgentNames.add(agentKey);
      } else {
        allCovered = false;
      }
    }

    const coversAllAgents =
      allCovered && [...allTemplateAgentNames].every((n) => coveredAgentNames.has(n));

    results.push({
      presetName: preset.name,
      agentResolvedProviders,
      coveredAgentNames,
      coversAllAgents,
      referencedProviders: Array.from(new Set(agentResolvedProviders.values())).sort(),
    });
  }

  return results;
}

export interface ProviderSummaryEntry {
  /** Provider name (lowercase canonical). */
  name: string;
  /** Whether the provider is locally installed. */
  available: boolean;
  /** familySlugs that reference this provider (sorted). */
  families: string[];
  /** Number of agents whose profile's default provider is this provider. */
  agentCount: number;
}

/**
 * Summarize every provider referenced by a template — the union of profile default
 * providers (`profiles[].provider.name`) and profile providerConfig providers
 * (`profiles[].providerConfigs[].providerName`) — each annotated with its families, an
 * agent count (agents attributed via their profile's default provider), and local
 * availability. Pure: pass `availableProviderNames` (lowercased) from storage.
 */
export function buildProviderSummary(
  profiles: FamilyTemplateProfile[],
  agents: FamilyTemplateAgent[],
  availableProviderNames: Set<string>,
): ProviderSummaryEntry[] {
  const providerFamilies = new Map<string, Set<string>>();
  const profileDefaultProvider = new Map<string, string>();

  const recordFamily = (providerName: string, familySlug: string | null | undefined) => {
    if (!familySlug) return;
    const key = providerName.trim().toLowerCase();
    let fams = providerFamilies.get(key);
    if (!fams) {
      fams = new Set();
      providerFamilies.set(key, fams);
    }
    fams.add(familySlug);
  };

  for (const prof of profiles) {
    const defaultProvider = prof.provider.name.trim().toLowerCase();
    if (prof.id) {
      profileDefaultProvider.set(prof.id, defaultProvider);
    }
    recordFamily(defaultProvider, prof.familySlug);
    if (prof.providerConfigs) {
      for (const config of prof.providerConfigs) {
        recordFamily(config.providerName, prof.familySlug);
      }
    }
  }

  const providerAgentCount = new Map<string, number>();
  for (const agent of agents) {
    if (!agent.profileId) continue;
    const providerName = profileDefaultProvider.get(agent.profileId);
    if (!providerName) continue;
    providerAgentCount.set(providerName, (providerAgentCount.get(providerName) ?? 0) + 1);
  }

  const allProviders = new Set<string>([...providerFamilies.keys(), ...providerAgentCount.keys()]);

  return Array.from(allProviders)
    .sort()
    .map((name) => ({
      name,
      available: availableProviderNames.has(name),
      families: Array.from(providerFamilies.get(name) ?? []).sort(),
      agentCount: providerAgentCount.get(name) ?? 0,
    }));
}

export function selectProfilesForFamilies<TProfile extends FamilyTemplateProfile>(
  templateProfiles: TProfile[],
  templateAgents: FamilyTemplateAgent[],
  familyProviderMappings: Record<string, string> | undefined,
  availableProviders: Map<string, string>,
  options?: {
    familySelectionProviders?: Map<string, string>;
    requireInstalledOptions?: boolean;
    presetCoveredAgentNames?: Set<string>;
    /** Maps agent name (lowercase) → resolved provider name from the preset's providerConfig */
    presetAgentResolvedProviders?: Map<string, string>;
  },
): {
  profilesToCreate: TProfile[];
  agentProfileMap: Map<string, string>;
  profileNameRemapMap: Map<string, string>;
  /** Tracks profiles whose provider was substituted with a fallback provider */
  providerSubstitutions: Map<
    string,
    { originalProvider: string; substituteProvider: string; agentNames: string[] }
  >;
} {
  const profileById = new Map<string, TProfile>();
  for (const prof of templateProfiles) {
    if (prof.id) {
      profileById.set(prof.id, prof);
    }
  }

  const templateAgentResolvedProviders = new Map<string, string>();
  for (const agent of templateAgents) {
    const profile = agent.profileId ? profileById.get(agent.profileId) : undefined;
    const provider = agentProviderOption(agent, profile);
    if (provider) templateAgentResolvedProviders.set(agentNameKey(agent.name), provider);
  }

  const keep = options?.requireInstalledOptions === true;
  const persistableProfiles = keep
    ? templateProfiles.filter((profile) => hasAvailableProfileOption(profile, availableProviders))
    : templateProfiles;
  const familySelectionProviders = options?.familySelectionProviders ?? availableProviders;
  const coveredAgents = options?.presetCoveredAgentNames;
  const presetCoversAllAgents =
    coveredAgents && templateAgents.every(({ name }) => coveredAgents.has(agentNameKey(name)));
  const families = resolveFamilyVariants(persistableProfiles, templateAgents, {
    selectedProviders: familySelectionProviders,
    installedProviders: availableProviders,
    mappings: familyProviderMappings,
    keep,
    presetCoversAllAgents,
  });
  const fallbackProviderName = availableProviders.keys().next().value;
  const selectedProfileIdsByFamily = new Map<string, string>();
  for (const { familySlug, selection, variants } of families) {
    if (selection.status === 'selected' && selection.variant.profile.id) {
      selectedProfileIdsByFamily.set(familySlug, selection.variant.profile.id);
    } else if (
      selection.status === 'blocked' &&
      fallbackProviderName &&
      !variants.some(
        ({ profile }) => profile.id && hasAvailableProfileOption(profile, availableProviders),
      )
    ) {
      const legacyFallbackIds = variants.flatMap(({ profile }) =>
        profile.id && !profile.providerConfigs?.length ? [profile.id] : [],
      );
      if (legacyFallbackIds.length > 1) {
        selectedProfileIdsByFamily.set(familySlug, legacyFallbackIds[0]);
      }
    }
  }

  // Embedded configs can only use their declared providers. Legacy profiles can use a
  // substitute because the codec creates their default config from the profile provider.
  const profilesToCreate: TProfile[] = [];
  const usedProfileIds = new Set<string>();
  const providerSubstitutions = new Map<
    string,
    { originalProvider: string; substituteProvider: string; agentNames: string[] }
  >();
  // Collect which agents reference each profile (for warning context)
  const profileAgentNames = new Map<string, string[]>();
  for (const agent of templateAgents) {
    if (!agent.profileId) continue;
    const names = profileAgentNames.get(agent.profileId) ?? [];
    names.push(agent.name);
    profileAgentNames.set(agent.profileId, names);
  }

  for (const prof of persistableProfiles) {
    if (!prof.id || usedProfileIds.has(prof.id)) continue;

    // A selected family variant is the only profile persisted for that family.
    if (prof.familySlug) {
      const selectedId = selectedProfileIdsByFamily.get(prof.familySlug);
      if (selectedId && selectedId !== prof.id) continue;
    }
    usedProfileIds.add(prof.id);
    const providerName = prof.provider.name.trim().toLowerCase();
    if (keep || availableProviders.has(providerName)) {
      profilesToCreate.push(prof);
      continue;
    }

    const optionProviders = profileOptionProviderNames(prof);
    const substituteProvider = prof.providerConfigs?.length
      ? (optionProviders.find((name) => familySelectionProviders.has(name)) ??
        optionProviders.find((name) => availableProviders.has(name)))
      : fallbackProviderName;
    if (!substituteProvider) {
      profilesToCreate.push(prof);
      continue;
    }

    // Only warn about agents NOT covered by the preset and whose template
    // providerConfig does not already resolve to an available provider.
    const allAgents = profileAgentNames.get(prof.id) ?? [];
    const uncoveredAgents = allAgents.filter((name) => {
      const agentKey = agentNameKey(name);
      if (coveredAgents?.has(agentKey)) return false;
      const templateResolved = templateAgentResolvedProviders.get(agentKey);
      if (templateResolved && availableProviders.has(templateResolved)) return false;
      return true;
    });
    if (uncoveredAgents.length > 0) {
      // Resolve the actual provider each agent needs for accurate warnings.
      // Priority: preset resolution > template providerConfigName resolution > profile default.
      const presetResolved = options?.presetAgentResolvedProviders;
      const agentsByMissingProvider = new Map<string, string[]>();
      for (const agentName of uncoveredAgents) {
        const agentKey = agentNameKey(agentName);
        const missing =
          presetResolved?.get(agentKey) ??
          templateAgentResolvedProviders.get(agentKey) ??
          providerName;
        const list = agentsByMissingProvider.get(missing) ?? [];
        list.push(agentName);
        agentsByMissingProvider.set(missing, list);
      }
      for (const [missingProvider, agents] of agentsByMissingProvider) {
        const key =
          agentsByMissingProvider.size > 1 ? `${prof.name}:${missingProvider}` : prof.name;
        providerSubstitutions.set(key, {
          originalProvider: missingProvider,
          substituteProvider,
          agentNames: agents,
        });
      }
    }

    profilesToCreate.push({
      ...prof,
      provider: { name: substituteProvider },
      options: null,
    });
  }

  const agentProfileMap = new Map<string, string>();
  for (const agent of templateAgents) {
    if (!agent.profileId) continue;
    const familySlug = profileById.get(agent.profileId)?.familySlug;
    const selectedProfileId = familySlug ? selectedProfileIdsByFamily.get(familySlug) : undefined;
    agentProfileMap.set(agentNameKey(agent.name), selectedProfileId ?? agent.profileId);
  }

  const profileNameRemapMap = new Map<string, string>();
  for (const profile of templateProfiles) {
    const selectedId = profile.familySlug
      ? selectedProfileIdsByFamily.get(profile.familySlug)
      : undefined;
    const selected = selectedId ? profileById.get(selectedId) : undefined;
    if (selected && selected.id !== profile.id) {
      profileNameRemapMap.set(
        profile.name.trim().toLowerCase(),
        selected.name.trim().toLowerCase(),
      );
    }
  }

  return { profilesToCreate, agentProfileMap, profileNameRemapMap, providerSubstitutions };
}

export function buildNameToIdMaps(
  payload: {
    agents: NamedEntity[];
    profiles: NamedEntity[];
  },
  mappings: {
    agentIdMap: Record<string, string>;
    profileIdMap: Record<string, string>;
  },
  logger?: LoggerLike,
): {
  agentNameToId: Map<string, string>;
  profileNameToId: Map<string, string>;
} {
  const agentNameToId = new Map<string, string>();
  for (const agent of payload.agents) {
    if (!agent.id || !mappings.agentIdMap[agent.id]) continue;
    const nameLower = agentNameKey(agent.name);
    if (agentNameToId.has(nameLower)) {
      logger?.warn?.(
        {
          name: agent.name,
          existingId: agentNameToId.get(nameLower),
          newId: mappings.agentIdMap[agent.id],
        },
        'Duplicate agent name detected, using last occurrence',
      );
    }
    agentNameToId.set(nameLower, mappings.agentIdMap[agent.id]);
  }

  const profileNameToId = new Map<string, string>();
  for (const profile of payload.profiles) {
    if (!profile.id || !mappings.profileIdMap[profile.id]) continue;
    const nameLower = profile.name.trim().toLowerCase();
    if (profileNameToId.has(nameLower)) {
      logger?.warn?.(
        {
          name: profile.name,
          existingId: profileNameToId.get(nameLower),
          newId: mappings.profileIdMap[profile.id],
        },
        'Duplicate profile name detected, using last occurrence',
      );
    }
    profileNameToId.set(nameLower, mappings.profileIdMap[profile.id]);
  }

  return { agentNameToId, profileNameToId };
}

export function mergeProjectSettingsWithInitialPrompt(
  prompts: Array<{ id?: string; title: string }>,
  initialPrompt:
    | {
        title?: string | null;
        promptId?: string | null;
      }
    | null
    | undefined,
  projectSettings: ProjectSettingsTemplateInput | undefined,
): ProjectSettingsTemplateInput | undefined {
  let mergedInitialPromptTitle: string | undefined;

  if (initialPrompt?.title) {
    mergedInitialPromptTitle = initialPrompt.title;
  } else if (initialPrompt?.promptId) {
    const matchingPrompt = prompts.find((prompt) => prompt.id === initialPrompt.promptId);
    if (matchingPrompt) {
      mergedInitialPromptTitle = matchingPrompt.title;
    }
  } else if (projectSettings?.initialPromptTitle) {
    mergedInitialPromptTitle = projectSettings.initialPromptTitle;
  }

  if (projectSettings) {
    return {
      ...projectSettings,
      initialPromptTitle: mergedInitialPromptTitle,
    };
  }
  return mergedInitialPromptTitle ? { initialPromptTitle: mergedInitialPromptTitle } : undefined;
}

export function buildPromptTitleToIdMap(
  prompts: Array<{ id?: string; title: string }>,
  promptIdMap?: Record<string, string>,
): Map<string, string> {
  const promptTitleToId = new Map<string, string>();
  for (const prompt of prompts) {
    if (prompt.id) {
      const resolvedId = promptIdMap?.[prompt.id] ?? prompt.id;
      promptTitleToId.set(prompt.title.toLowerCase(), resolvedId);
    }
  }
  return promptTitleToId;
}

export function resolveInitialPrompt<T>(
  title: string | undefined,
  promptById: T | undefined,
  findByTitle: (lowercaseTitle: string) => T | undefined,
): T | undefined {
  return title ? (promptById ?? findByTitle(title.toLowerCase())) : undefined;
}

export function extractTemplatePresets(payload: { presets?: unknown }): unknown[] {
  return Array.isArray(payload.presets) ? payload.presets : [];
}

export function resolveExportPresets<T>(
  presetsOverride: T[] | undefined,
  storedPresets: T[],
): T[] | undefined {
  if (presetsOverride !== undefined) {
    return presetsOverride;
  }
  return storedPresets.length > 0 ? storedPresets : undefined;
}
