/**
 * Profiles codec — owns the `profiles` section INCLUDING its embedded providerConfigs
 * (there is no standalone providerConfigs codec). Apply:
 *  - create each selected profile, recording `profileIdMap`;
 *  - create the provider config for EVERY config backed by an installed provider (env preserved
 *    verbatim via `preserveImportedEnv` — the config-level env rule, DISTINCT from the
 *    providerSettings merge — carrying model/effort/position); genuinely uninstalled providers
 *    are skipped (they cannot satisfy the provider foreign key).
 *
 * Publishes TWO config lookups, both keyed by `buildProviderConfigLookupKey(profileId, configName)`:
 *  - `configLookupMap` — every persisted config, for the teams codec + faithful restoration;
 *  - `selectionEligibleConfigLookupMap` — the subset whose provider is Step-1-selection-eligible,
 *    for initial agent binding. With no allowlist the two are identical.
 *
 * Declares reads `selectedProfilesByFamily` (seeded pre-pipeline) and writes `profileIdMap` +
 * `configLookupMap` + `selectionEligibleConfigLookupMap`; the agents codec reads the eligible map.
 */
import { createLogger } from '../../../../common/logging/logger';
import {
  buildProviderConfigLookupKey,
  planStoredProfileConfigs,
} from '../../helpers/template-agent-binding.helpers';
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecPlanRuntime,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext, SelectedProfilesByFamily } from '../import-context';
import type {
  CodecApplyResult,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

const logger = createLogger('ProfilesCodec');

type ProfilesSection = ParsedTemplatePayload['profiles'];
interface ProfilePlan {
  key: string;
  profile: SelectedProfilesByFamily['profilesToCreate'][number];
  configs: ReturnType<typeof planStoredProfileConfigs>['configs'];
}

// --- Export build (moved from project-export.ts `buildExportProfiles`). ------------
// `sanitizeEnv` is injected (rather than imported from project-export.ts) to keep the
// dependency one-way (project-export -> codec) and avoid an import cycle.
interface ExportProfileRow {
  id: string;
  name: string;
  familySlug?: string | null;
  instructions?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
}
interface ExportConfigRow {
  id: string;
  name: string;
  providerId: string;
  description: string | null;
  options: string | null;
  env: Record<string, string> | null | undefined;
  model: string | null;
  effort: string | null;
  position: number;
}
interface ProfileExportContext {
  allConfigsByProfile: ReadonlyMap<string, ReadonlyArray<ExportConfigRow>>;
  providersMap: ReadonlyMap<string, { id: string; name: string }>;
  configIdToInfo: Map<string, { name: string; profileId: string }>;
}

export function buildExportProfiles(
  profilesRes: { items: ReadonlyArray<ExportProfileRow> },
  context: ProfileExportContext,
  sanitizeEnv: (env: Record<string, string> | null | undefined) => Record<string, string> | null,
) {
  return profilesRes.items.map((profile) => {
    const configs = context.allConfigsByProfile.get(profile.id) || [];

    let primaryProvider: { id: string; name: string } | null = null;
    const providerConfigs = configs.map((config) => {
      const provider = context.providersMap.get(config.providerId);
      if (!primaryProvider && provider) {
        primaryProvider = { id: provider.id, name: provider.name };
      }

      context.configIdToInfo.set(config.id, { name: config.name, profileId: profile.id });

      return {
        name: config.name,
        providerName: provider?.name || 'unknown',
        description: config.description,
        options: config.options,
        env: sanitizeEnv(config.env),
        ...(config.model != null && { model: config.model }),
        ...(config.effort != null && { effort: config.effort }),
        position: config.position,
      };
    });

    return {
      id: profile.id,
      name: profile.name,
      provider: primaryProvider,
      familySlug: profile.familySlug,
      instructions: profile.instructions,
      temperature: profile.temperature,
      maxTokens: profile.maxTokens,
      ...(providerConfigs.length > 0 && { providerConfigs }),
    };
  });
}

class ProfilesCodec extends PlannedTemplateCodec<ProfilesSection, ProfilePlan[]> {
  readonly declaration = {
    section: 'profiles',
    reads: ['selectedProfilesByFamily'],
    writes: [
      'profileIdMap',
      'profileNameToId',
      'configLookupMap',
      'selectionEligibleConfigLookupMap',
    ],
    requiresState: ['existingDataCleared'],
    producesState: ['profilesPersisted'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): ProfilesSection {
    return payload.profiles;
  }

  build() {
    // Export build for profiles is invoked directly by project-export via
    // `buildExportProfiles` (needs the loaded profile/config/provider context).
    return [];
  }

  protected prepare(
    _section: ProfilesSection,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecPlanRuntime,
  ): ProfilePlan[] {
    const installed = rt.installedProviders ?? new Map<string, string>();
    const selected = rt.selectedProviders ?? installed;
    return ctx.get('selectedProfilesByFamily').profilesToCreate.map((profile) => {
      const { configs, skippedExplicitProviders } = planStoredProfileConfigs(
        profile,
        installed,
        selected,
      );
      for (const providerName of skippedExplicitProviders) {
        logger.warn(
          { profileName: profile.name, providerName },
          'Provider not found for config, skipping',
        );
      }
      return { key: profile.id || `name:${profile.name.trim().toLowerCase()}`, profile, configs };
    });
  }

  protected *write(
    plan: ProfilePlan[],
    ctx: ImportContext,
    _mode: PipelineMode,
    { projectId, storage }: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    const profileIdMap: Record<string, string> = {};
    const profileNameToId = new Map<string, string>();
    const configLookupMap = new Map<string, string>();
    const selectionEligibleConfigLookupMap = new Map<string, string>();

    for (const { key, profile } of plan) {
      const created = yield* sectionResult(
        storage.createAgentProfile({
          projectId,
          name: profile.name,
          familySlug: profile.familySlug ?? null,
          systemPrompt: null,
          instructions: profile.instructions ?? null,
          temperature: profile.temperature ?? null,
          maxTokens: profile.maxTokens ?? null,
        }),
      );
      profileIdMap[key] = created.id;
    }

    for (const { key, profile, configs } of plan) {
      const profileId = profileIdMap[key];
      profileNameToId.set(profile.name.trim().toLowerCase(), profileId);
      for (const { data, eligible } of configs) {
        const created = yield* sectionResult(
          storage.createProfileProviderConfig({ profileId, ...data }),
        );
        const lookupKey = buildProviderConfigLookupKey(profileId, data.name);
        configLookupMap.set(lookupKey, created.id);
        if (eligible) selectionEligibleConfigLookupMap.set(lookupKey, created.id);
      }
    }

    ctx.set('profileIdMap', profileIdMap);
    ctx.set('profileNameToId', profileNameToId);
    ctx.set('configLookupMap', configLookupMap);
    ctx.set('selectionEligibleConfigLookupMap', selectionEligibleConfigLookupMap);
    return {
      section: 'profiles',
      log: {
        profiles: plan.length,
        configs: configLookupMap.size,
        eligibleConfigs: selectionEligibleConfigLookupMap.size,
      },
    };
  }
}

export const profilesCodec = new ProfilesCodec();
