import { presetNameKey, type ExportData } from '@devchain/shared';
import { agentNameKey } from '../../storage/models/agent-name-key';
import type { CreateProfileProviderConfig } from '../../storage/models/domain.models';

type TemplateProfile = ExportData['profiles'][number];
type TemplateAgent = Pick<
  ExportData['agents'][number],
  'name' | 'profileId' | 'providerConfigName'
>;

export function buildProviderConfigLookupKey(profileId: string, configName: string): string {
  return `${profileId}:${configName.trim().toLowerCase()}`;
}

/**
 * The key of a template profile in `profileIdMap`. Two profiles can have the same name key
 * (the stored names differ only by case or spaces), so a name does not identify a created row.
 */
export function templateProfileKey(profile: Pick<TemplateProfile, 'id' | 'name'>): string {
  return profile.id || `name:${presetNameKey(profile.name)}`;
}

/**
 * Preserve env entries from an imported template, including redacted ones
 * (value === '***'). Keeping redacted keys lets the user see which secrets the
 * config expects so they can fill in real values after import — stripping them
 * silently was confusing because the var would just disappear from the UI.
 *
 * This is the SINGLE definition of the config-level (`providerConfigs[].env`) import env
 * rule, shared by the import path, the create path, and the profiles codec. It is DISTINCT
 * from the provider-level (`providerSettings[].env`) non-destructive merge — never unified.
 */
export function preserveImportedEnv(
  env: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!env) return null;
  return Object.keys(env).length > 0 ? env : null;
}

export function planStoredProfileConfigs(
  profile: TemplateProfile,
  installedProviders: ReadonlyMap<string, string>,
  selectedProviders: ReadonlyMap<string, string>,
): {
  configs: Array<{
    data: Omit<CreateProfileProviderConfig, 'profileId'>;
    providerName: string;
    eligible: boolean;
  }>;
  skippedExplicitProviders: string[];
} {
  const configs: ReturnType<typeof planStoredProfileConfigs>['configs'] = [];
  const skippedExplicitProviders: string[] = [];
  if (profile.providerConfigs?.length) {
    for (const config of profile.providerConfigs) {
      const providerName = config.providerName.trim().toLowerCase();
      const providerId = installedProviders.get(providerName);
      if (!providerId) {
        skippedExplicitProviders.push(config.providerName);
        continue;
      }
      configs.push({
        providerName,
        eligible: selectedProviders.has(providerName),
        data: {
          providerId,
          name: config.name,
          description: config.description ?? null,
          options: config.options ?? null,
          env: preserveImportedEnv(config.env),
          model: config.model ?? null,
          effort: config.effort ?? null,
          position: config.position,
        },
      });
    }
  } else {
    const providerName = profile.provider.name.trim().toLowerCase();
    const providerId = installedProviders.get(providerName);
    if (providerId) {
      const options =
        profile.options == null
          ? null
          : typeof profile.options === 'string'
            ? profile.options
            : JSON.stringify(profile.options);
      configs.push({
        providerName,
        eligible: selectedProviders.has(providerName),
        data: { providerId, name: 'default', options, env: null },
      });
    }
  }
  return { configs, skippedExplicitProviders };
}

type AgentBinding<TConfig> =
  | { status: 'profile_not_stored'; sourceProfileId: string | null }
  | { status: 'no_selectable_config'; sourceProfileId: string; profileId: string }
  | { status: 'bound'; profileId: string; config: TConfig };

/** The eligible lookup preserves config order, which controls the ordinary same-profile fallback. */
export function resolveTemplateAgentBinding<TConfig>(
  agent: TemplateAgent,
  agentProfileMap: ReadonlyMap<string, string>,
  storedProfileIds: Readonly<Record<string, string>>,
  eligibleConfigs: ReadonlyMap<string, TConfig>,
  applyPreservedRoster = false,
): AgentBinding<TConfig> {
  const sourceProfileId = agentProfileMap.get(agentNameKey(agent.name)) ?? agent.profileId ?? null;
  const profileId =
    sourceProfileId && Object.hasOwn(storedProfileIds, sourceProfileId)
      ? storedProfileIds[sourceProfileId]
      : undefined;
  if (!sourceProfileId || !profileId) {
    return { status: 'profile_not_stored', sourceProfileId };
  }

  const prefix = `${profileId}:`;
  if (agent.providerConfigName) {
    const key = buildProviderConfigLookupKey(profileId, agent.providerConfigName);
    const config = eligibleConfigs.get(key);
    if (config !== undefined) {
      return { status: 'bound', profileId, config };
    }
  }
  if (!applyPreservedRoster) {
    for (const [key, config] of eligibleConfigs) {
      if (key.startsWith(prefix)) {
        return { status: 'bound', profileId, config };
      }
    }
  }
  return { status: 'no_selectable_config', sourceProfileId, profileId };
}
