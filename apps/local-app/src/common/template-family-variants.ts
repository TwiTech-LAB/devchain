export type FamilyTemplateProfile = {
  id?: string;
  name: string;
  provider: { name: string };
  familySlug?: string | null;
  providerConfigs?: Array<{ name: string; providerName: string }>;
};

export type FamilyTemplateAgent = {
  id?: string;
  name: string;
  profileId?: string;
  providerConfigName?: string | null;
};

export function profileOptionProviderNames(profile: FamilyTemplateProfile): string[] {
  const names = profile.providerConfigs?.length
    ? profile.providerConfigs.map(({ providerName }) => providerName)
    : [profile.provider.name];
  return names.map((name) => name.trim().toLowerCase());
}

/**
 * The provider that a request maps to a family. The match ignores case and outer spaces, because
 * the controller lowercases the keys and the template keeps the family as written.
 */
export function familyMapping(
  mappings: Record<string, string> | undefined,
  familySlug: string,
): string | undefined {
  const key = familySlug.trim().toLowerCase();
  for (const [mappedFamily, providerName] of Object.entries(mappings ?? {})) {
    if (mappedFamily.trim().toLowerCase() === key) return providerName.trim().toLowerCase();
  }
  return undefined;
}

export function agentProviderOption(
  agent: FamilyTemplateAgent,
  profile: FamilyTemplateProfile | undefined,
): string | undefined {
  const configName = agent.providerConfigName?.trim().toLowerCase();
  if (!configName) return undefined;
  return profile?.providerConfigs
    ?.find((config) => config.name.trim().toLowerCase() === configName)
    ?.providerName.trim()
    .toLowerCase();
}

/** Provider eligibility and final variant for each family, in server selection order. */
export function resolveFamilyVariants<TProfile extends FamilyTemplateProfile>(
  profiles: readonly TProfile[],
  agents: readonly FamilyTemplateAgent[],
  options: {
    selectedProviders: { has(name: string): boolean };
    installedProviders?: { has(name: string): boolean };
    mappings?: Record<string, string>;
    keep?: boolean;
    presetCoversAllAgents?: boolean;
  },
) {
  const { selectedProviders, installedProviders = selectedProviders } = options;
  const agentsByProfile = new Map<string, FamilyTemplateAgent[]>();
  for (const agent of agents) {
    if (!agent.profileId) continue;
    const references = agentsByProfile.get(agent.profileId) ?? [];
    references.push(agent);
    agentsByProfile.set(agent.profileId, references);
  }

  const families = new Map<string, TProfile[]>();
  for (const profile of profiles) {
    if (!profile.familySlug) continue;
    const variants = families.get(profile.familySlug) ?? [];
    variants.push(profile);
    families.set(profile.familySlug, variants);
  }

  return Array.from(families, ([familySlug, profiles]) => {
    const variants = profiles
      .map((profile) => {
        const references = profile.id ? (agentsByProfile.get(profile.id) ?? []) : [];
        const providerNames = profile.id
          ? [...new Set(profileOptionProviderNames(profile))].filter((name) =>
              selectedProviders.has(name),
            )
          : [];
        const boundProviders = references
          .map((agent) => agentProviderOption(agent, profile))
          .filter((name): name is string => name !== undefined)
          .sort();
        const boundProvider = boundProviders.find((name) => providerNames.includes(name));
        return {
          profile,
          providerNames,
          referenced: references.length > 0,
          boundProvider,
          preferredProvider:
            boundProvider ?? boundProviders[0] ?? profile.provider.name.trim().toLowerCase(),
        };
      })
      .sort(
        (a, b) =>
          a.profile.name.localeCompare(b.profile.name) ||
          (a.profile.id ?? '').localeCompare(b.profile.id ?? ''),
      );
    const availableVariants = variants.filter((variant) => variant.providerNames.length > 0);
    const referenced =
      availableVariants.find((variant) => variant.boundProvider) ??
      availableVariants.find((variant) => variant.referenced) ??
      variants.find((variant) => variant.referenced);
    const automatic = referenced?.providerNames.length
      ? referenced
      : !referenced || availableVariants.length === 1
        ? availableVariants[0]
        : undefined;
    const mapping = familyMapping(options.mappings, familySlug);
    const mappedVariant = mapping
      ? ((referenced?.providerNames.includes(mapping) ? referenced : undefined) ??
        availableVariants.find(({ providerNames }) => providerNames.includes(mapping)))
      : undefined;

    // Keep and fully covered presets resolve individual agents separately. Team and watcher
    // profiles can use an installed option even when its provider is deselected.
    const fallback =
      options.keep || options.presetCoversAllAgents || !referenced
        ? (availableVariants[0] ??
          variants.find(
            ({ profile }) =>
              profile.id &&
              profileOptionProviderNames(profile).some((name) => installedProviders.has(name)),
          ))
        : undefined;
    const variant = mappedVariant ?? automatic ?? fallback;
    const selection = variant
      ? { status: 'selected' as const, variant }
      : { status: availableVariants.length > 0 ? ('needs-choice' as const) : ('blocked' as const) };
    return { familySlug, variants, availableVariants, referenced, selection };
  });
}
