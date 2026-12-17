import { ExportSchema } from '@devchain/shared';
import { DEFAULT_PROJECT_STATUSES } from '../../../common/constants/project-statuses';
import { ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import {
  buildPromptReferenceValidationFailure,
  findSkippedTemplatePromptReferences,
} from '../../../common/prompt-references';
import { PROMPT_TRANSFER_POLICY, type PromptTransferCounts } from '../../../common/prompt-transfer';
import type {
  ProjectStorage,
  TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { SettingsService } from '../../settings/services/settings.service';
import type {
  UnifiedTemplateContent,
  UnifiedTemplateService,
} from '../../registry/services/unified-template.service';
import {
  collectReferencedProviderNames,
  derivePresetProviderCoverage,
  inspectProfileAdmission,
  resolveProvidersFromStorage,
  selectProfilesForFamilies,
  type FamilyAlternativesResult,
} from './profile-mapping.helpers';
import { familyMapping } from '../../../common/template-family-variants';
import type { ApplyPresetFn, PresetAgentConfig } from './project-presets.helpers';
import { getPresetSkippedTeamNames } from './team-overrides.helpers';
import type { TeamsService } from '../../teams/services/teams.service';
import type { WatchersService } from '../../watchers/services/watchers.service';
import { ImportContext, type VaultAccessPolicy } from '../template-codec/import-context';
import { TemplatePipeline } from '../template-codec/template-pipeline';
import type { SyncCodecRuntime } from '../template-codec/section-program';
import {
  validateTemplateProviderCatalogNames,
  type CodecApplyRuntime,
} from '../template-codec/template-section-codec';
import { getTemplateProjectSettingsMapKeys } from '../template-codec/codecs/project-settings.codec';
import { ensureNoDuplicateAgentNames } from './project-import-sessions';

const logger = createLogger('TemplateLoader');

/**
 * Module-init-validated pipeline for the create-new flow (topology validated once at load).
 * Reused by every create-from-template call; there is no per-request validation cost.
 */
const CREATE_TEMPLATE_PIPELINE = new TemplatePipeline();

export interface CreateFromTemplateInputLike {
  name: string;
  vaultAccess: VaultAccessPolicy;
  description?: string | null;
  rootPath: string;
  workspaceId?: string;
  projectId?: string;
  slug?: string;
  version?: string | null;
  templatePath?: string;
  familyProviderMappings?: Record<string, string>;
  presetName?: string;
  /**
   * Wizard/API per-agent config overrides (preset-SHAPED but not a stored preset). Mutually
   * exclusive with `presetName` (enforced at the controller). Applied via `applyAgentConfigs`
   * and NEVER marks an active preset.
   */
  agentOverrides?: PresetAgentConfig[];
  /**
   * Transient Step-1 wizard choice metadata. When present (validated non-empty + lowercased at
   * the controller), it narrows family and agent selection eligibility without restricting
   * persistence or missing-provider reporting. Not persisted.
   */
  selectedProviderNames?: string[];
  teamOverrides?: Array<{
    teamName: string;
    allowTeamLeadCreateAgents?: boolean;
    maxMembers?: number;
    maxConcurrentTasks?: number;
    profileNames?: string[];
    profileSelections?: Array<{
      profileName: string;
      configNames: string[];
    }>;
  }>;
}

type ParsedTemplatePayload = ReturnType<typeof ExportSchema.parse>;

export interface AcquiredRegistryTemplate extends UnifiedTemplateContent {
  slug: string;
  source: 'registry';
  version: string;
}

interface CreateFromTemplateDeps {
  storage: CodecApplyRuntime['storage'] &
    SyncCodecRuntime['storage'] &
    Pick<ProjectStorage, 'runInSyncTransaction'> &
    Pick<TransactionalStorage, 'createProjectShellInTransaction'>;
  settings: SettingsService;
  unifiedTemplateService: UnifiedTemplateService;
  computeFamilyAlternatives: (
    profiles: ParsedTemplatePayload['profiles'],
    agents: ParsedTemplatePayload['agents'],
    selectedProviderNames?: string[],
  ) => Promise<FamilyAlternativesResult>;
  applyPreset: ApplyPresetFn;
  applyAgentConfigs: (
    projectId: string,
    agentConfigs: PresetAgentConfig[],
    nameMaps?: {
      agentNameToId: Map<string, string>;
      configLookupMap: Map<string, string>;
    },
  ) => Promise<{ applied: number; warnings: string[] }>;
  teamsService?: TeamsService;
  watchersService: Pick<WatchersService, 'createWatcher' | 'createWatcherInTransaction'>;
  scheduledEpicsRefresh?: {
    refreshScheduleWindow: () => void;
  };
  computeNextRunAt?: (cronExpression: string, timezone: string) => Date | null;
}

type FamilyMappingResolution =
  | {
      success: true;
      payload: ParsedTemplatePayload;
      templateResult: Awaited<ReturnType<UnifiedTemplateService['getTemplate']>>;
      /** Full installed-provider map (name(lowercased) → id) — for persistence + validation. */
      installedProviders: Map<string, string>;
      /** Installed map narrowed to the Step-1 allowlist (≡ installed when none) — binding eligibility. */
      selectedProviders: Map<string, string>;
      selectedProfilesByFamily: ReturnType<
        typeof selectProfilesForFamilies<ParsedTemplatePayload['profiles'][number]>
      >;
    }
  | {
      success: false;
      response: {
        success: false;
        providerMappingRequired: {
          missingProviders: string[];
          familyAlternatives: FamilyAlternativesResult['alternatives'];
          canImport: boolean;
        };
      };
    };

export async function createFromTemplateWithHelper(
  input: CreateFromTemplateInputLike,
  deps: CreateFromTemplateDeps,
  template?: AcquiredRegistryTemplate,
) {
  logger.info({ input }, 'createFromTemplate');

  const { payload, templateResult, templateSlug } = await loadTemplate(input, deps, template);
  ensureNoDuplicateAgentNames(payload.agents);
  validateTemplateProviderCatalogNames(payload);

  // When a preset is selected, resolve which agents are fully covered by it via the shared
  // preset→provider derivation (agentConfig → agent → profileId → profile.providerConfigs).
  const presetCoveredAgentNames = new Set<string>();
  const presetAgentResolvedProviders = new Map<string, string>();
  let presetCoversAllAgents = false;
  if (input.presetName) {
    const selectedPreset = (payload.presets ?? []).find(
      (p: { name: string }) => p.name === input.presetName,
    );
    if (selectedPreset) {
      const localProviders = await deps.storage.listProviders();
      // Preset coverage follows the Step-1 choice set: a preset targeting a deselected provider
      // must not count as covering that agent.
      const allow = input.selectedProviderNames
        ? new Set(input.selectedProviderNames.map((n) => n.trim().toLowerCase()))
        : undefined;
      const localProviderNames = new Set(
        localProviders.items
          .map((p) => p.name.trim().toLowerCase())
          .filter((name) => !allow || allow.has(name)),
      );
      const coverage = derivePresetProviderCoverage(
        payload.presets ?? [],
        payload.profiles ?? [],
        payload.agents ?? [],
        localProviderNames,
        { selectedPresetName: input.presetName },
      )[0];
      if (coverage) {
        for (const [k, v] of coverage.agentResolvedProviders) {
          presetAgentResolvedProviders.set(k, v);
        }
        for (const n of coverage.coveredAgentNames) {
          presetCoveredAgentNames.add(n);
        }
        presetCoversAllAgents = coverage.coversAllAgents;

        if (presetCoversAllAgents) {
          logger.info(
            { presetName: input.presetName, coveredAgents: [...presetCoveredAgentNames] },
            'Preset covers all agents with available providers — skipping family mapping',
          );
        } else if (presetCoveredAgentNames.size > 0) {
          logger.info(
            { presetName: input.presetName, coveredAgents: [...presetCoveredAgentNames] },
            'Preset partially covers agents — suppressing warnings for covered agents only',
          );
        }
      }
    }
  }

  const mappingResolution = await resolveFamilyMappings(input, payload, templateResult, deps, {
    presetCoveredAgentNames,
    presetAgentResolvedProviders,
    presetCoversAllAgents,
  });
  if (!mappingResolution.success) {
    return mappingResolution.response;
  }

  const {
    installedProviders,
    selectedProviders,
    selectedProfilesByFamily,
    payload: resolvedPayload,
    templateResult: resolvedTemplateResult,
  } = mappingResolution;

  const { unavailableProfiles, duplicateFamilies, agentBindingIssue, ambiguousOptionNames } =
    inspectProfileAdmission(selectedProfilesByFamily.profilesToCreate, installedProviders, {
      agents: resolvedPayload.agents,
      agentProfileMap: selectedProfilesByFamily.agentProfileMap,
      selectedProviders,
    });
  if (ambiguousOptionNames) {
    throw new ValidationError(ambiguousOptionNames.message, ambiguousOptionNames.details);
  }
  if (duplicateFamilies) {
    throw new ValidationError(duplicateFamilies.message, duplicateFamilies.details);
  }
  if (unavailableProfiles.length > 0) {
    const profiles = unavailableProfiles
      .map(({ profileName, missingProviders }) => `${profileName} (${missingProviders.join(', ')})`)
      .join(', ');
    const message = `Template profiles need an installed provider. ${profiles}.`;
    throw new ValidationError(
      agentBindingIssue ? `${message} ${agentBindingIssue.message}` : message,
      { profiles: unavailableProfiles, ...agentBindingIssue?.details },
    );
  }
  if (agentBindingIssue) {
    throw new ValidationError(agentBindingIssue.message, agentBindingIssue.details);
  }
  if (installedProviders.size === 0 && resolvedPayload.profiles.length > 0) {
    throw new ValidationError(
      'No providers are installed. At least one provider is required to create a project from a template.',
    );
  }

  const promptReferenceFailure = buildPromptReferenceValidationFailure(
    findSkippedTemplatePromptReferences(
      selectedProfilesByFamily.profilesToCreate,
      resolvedPayload.prompts,
    ),
  );
  if (promptReferenceFailure) {
    return promptReferenceFailure;
  }

  // Build warnings from provider substitutions (for frontend display)
  const warnings: Array<{
    type: 'provider_mismatch';
    originalProvider: string;
    substituteProvider: string;
    agentNames: string[];
  }> = [];
  for (const [, substitution] of selectedProfilesByFamily.providerSubstitutions) {
    warnings.push({
      type: 'provider_mismatch',
      originalProvider: substitution.originalProvider,
      substituteProvider: substitution.substituteProvider,
      agentNames: substitution.agentNames,
    });
  }

  const pipelineCtx = new ImportContext(
    { selectedProfilesByFamily },
    // Fresh project: nothing to clear, no epics to load — both preconditions trivially hold.
    ['existingDataCleared', 'epicsLoaded'],
    input.vaultAccess,
  );

  const buildRuntime = (projectId: string) => ({
    projectId,
    promptTransferPolicy: PROMPT_TRANSFER_POLICY.Template,
    storage: deps.storage,
    settings: deps.settings,
    watchersService: deps.watchersService,
    installedProviders,
    selectedProviders,
    existingStatuses: [] as const,
    teamsService: deps.teamsService,
    teamOverrides: input.teamOverrides,
    scheduledEpicsRefresh: deps.scheduledEpicsRefresh,
    computeNextRunAt: deps.computeNextRunAt,
  });

  const presetName = input.presetName;
  const selectedPreset = presetName
    ? resolvedPayload.presets.find((preset) => preset.name === presetName)
    : undefined;
  const corePayload =
    resolvedPayload.statuses.length > 0
      ? resolvedPayload
      : {
          ...resolvedPayload,
          statuses: DEFAULT_PROJECT_STATUSES.map((status) => ({ ...status, mcpHidden: false })),
        };
  const keys = getTemplateProjectSettingsMapKeys(corePayload, {
    mode: 'create',
    changesActivePreset: Boolean(selectedPreset),
  });

  const corePlans = CREATE_TEMPLATE_PIPELINE.planSections(
    ['statuses', 'prompts', 'profiles', 'agents'],
    corePayload,
    pipelineCtx,
    'create',
    buildRuntime(''),
  );
  const { project, coreResults } = await deps.storage.runInSyncTransaction(() => {
    deps.settings.assertProjectMapsReadable(keys);
    const created = deps.storage.createProjectShellInTransaction(
      {
        name: input.name,
        description: input.description ?? null,
        rootPath: input.rootPath,
        isTemplate: false,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      input.projectId ? { projectId: input.projectId } : undefined,
    );
    return {
      project: created,
      coreResults: CREATE_TEMPLATE_PIPELINE.applyPlannedSections(
        corePlans,
        pipelineCtx,
        buildRuntime(created.id),
      ),
    };
  });

  // Each target section owns its write so a non-fatal team failure rolls back before it is reported.
  const postResults = await CREATE_TEMPLATE_PIPELINE.applyCreateSections(
    [
      'watchers',
      'subscribers',
      'teams',
      'scheduledEpics',
      'projectSettings',
      'presets',
      'providerSettings',
      'providerModels',
      'providerEfforts',
      'vaultAccess',
    ],
    resolvedPayload,
    pipelineCtx,
    buildRuntime(project.id),
    deps.storage,
  );

  const logOf = (section: string): Record<string, unknown> =>
    postResults.find((r) => r.section === section)?.log ?? {};
  const watchersCreated = (logOf('watchers').watchers as number | undefined) ?? 0;
  const subscribersCreated = (logOf('subscribers').subscribers as number | undefined) ?? 0;
  const scheduledEpicsCreated = (logOf('scheduledEpics').scheduledEpics as number | undefined) ?? 0;
  const initialPromptSet =
    (logOf('projectSettings').initialPromptSet as boolean | undefined) ?? false;
  const promptApply = coreResults.find((result) => result.section === 'prompts')
    ?.promptTransfer ?? {
    imported: 0,
    skipped: 0,
  };
  const promptTransfer: PromptTransferCounts = {
    ...promptApply,
    deleted: 0,
    preserved: 0,
  };

  const statusIdMap = pipelineCtx.get('statusIdMap');
  const promptIdMap = pipelineCtx.get('promptIdMap');
  const profileIdMap = pipelineCtx.get('profileIdMap');
  const agentIdMap = pipelineCtx.get('agentIdMap');

  // Template metadata is a post-sections lifecycle step (needs slug + resolved source); not a codec.
  await applyTemplateMetadata(
    project.id,
    resolvedPayload,
    templateSlug,
    resolvedTemplateResult,
    deps.settings,
  );

  if (presetName) {
    if (!selectedPreset) {
      logger.warn({ projectId: project.id, presetName }, 'Selected preset not found in template');
    } else {
      await deps.applyPreset(
        project.id,
        presetName,
        {
          agentNameToId: new Map(Object.entries(pipelineCtx.get('agentNameToId'))),
          configLookupMap: pipelineCtx.get('selectionEligibleConfigLookupMap'),
        },
        getPresetSkippedTeamNames(input.teamOverrides),
      );
      logger.info({ projectId: project.id, presetName }, 'Applied preset to project');
    }
  }

  // An explicit per-agent override can use a config from any installed provider.
  const agentOverrides = input.agentOverrides;
  if (agentOverrides && agentOverrides.length > 0) {
    const { applied, warnings } = await deps.applyAgentConfigs(project.id, agentOverrides, {
      agentNameToId: new Map(Object.entries(pipelineCtx.get('agentNameToId'))),
      configLookupMap: pipelineCtx.get('configLookupMap'),
    });
    logger.info(
      { projectId: project.id, applied, warnings: warnings.length },
      'Applied agentOverrides to project',
    );
  }

  return {
    success: true as const,
    project,
    imported: {
      prompts: promptTransfer.imported,
      profiles: selectedProfilesByFamily.profilesToCreate.length,
      agents: resolvedPayload.agents.length,
      statuses: resolvedPayload.statuses.length,
      watchers: watchersCreated,
      subscribers: subscribersCreated,
      scheduledEpics: scheduledEpicsCreated,
    },
    promptTransfer,
    mappings: { promptIdMap, profileIdMap, agentIdMap, statusIdMap },
    initialPromptSet,
    message: 'Project created from template successfully.',
    ...(logOf('vaultAccess').skipped === 'operator' && { vaultAccessSkipped: 'operator' as const }),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function loadTemplate(
  input: CreateFromTemplateInputLike,
  deps: CreateFromTemplateDeps,
  template?: AcquiredRegistryTemplate,
) {
  let templateResult: UnifiedTemplateContent;
  let templateSlug: string;

  if (template) {
    templateResult = template;
    templateSlug = template.slug;
  } else if (input.templatePath) {
    templateResult = deps.unifiedTemplateService.getTemplateFromFilePath(input.templatePath);
    const manifest = templateResult.content._manifest as { slug: string };
    templateSlug = manifest.slug;
  } else if (input.slug) {
    templateResult = await deps.unifiedTemplateService.getTemplate(
      input.slug,
      input.version ?? undefined,
    );
    templateSlug = input.slug;
  } else {
    throw new ValidationError('Either slug or templatePath is required', {});
  }

  try {
    const payload = ExportSchema.parse(templateResult.content);
    return { payload, templateResult, templateSlug };
  } catch (error) {
    logger.error(
      { error, slug: templateSlug, version: template?.version ?? input.version },
      'Invalid template format',
    );
    throw new ValidationError('Invalid template format', {
      hint: 'Template file does not match expected export schema',
    });
  }
}

async function resolveFamilyMappings(
  input: CreateFromTemplateInputLike,
  payload: ParsedTemplatePayload,
  templateResult: Awaited<ReturnType<UnifiedTemplateService['getTemplate']>>,
  deps: CreateFromTemplateDeps,
  presetOptions?: {
    presetCoveredAgentNames: Set<string>;
    presetAgentResolvedProviders: Map<string, string>;
    presetCoversAllAgents: boolean;
  },
): Promise<FamilyMappingResolution> {
  const familyResult = await deps.computeFamilyAlternatives(
    payload.profiles,
    payload.agents,
    input.selectedProviderNames,
  );
  const needsMapping = familyResult.alternatives.some((family) => {
    const mapping = familyMapping(input.familyProviderMappings, family.familySlug);
    return (
      !family.defaultProviderAvailable && (!mapping || !family.availableProviders.includes(mapping))
    );
  });
  if (!presetOptions?.presetCoversAllAgents && (!familyResult.canImport || needsMapping)) {
    return {
      success: false,
      response: {
        success: false,
        providerMappingRequired: {
          missingProviders: familyResult.missingProviders,
          familyAlternatives: familyResult.alternatives,
          canImport: familyResult.canImport,
        },
      },
    };
  }

  const referencedProviderNames = collectReferencedProviderNames(payload.profiles);
  const { installed, selected } = await resolveProvidersFromStorage(
    deps.storage,
    referencedProviderNames,
    input.selectedProviderNames,
  );

  const selectedProfilesByFamily = selectProfilesForFamilies(
    payload.profiles,
    payload.agents,
    input.familyProviderMappings,
    installed,
    {
      familySelectionProviders: selected,
      presetCoveredAgentNames: presetOptions?.presetCoveredAgentNames,
      presetAgentResolvedProviders: presetOptions?.presetAgentResolvedProviders,
    },
  );

  return {
    success: true,
    payload,
    templateResult,
    installedProviders: installed,
    selectedProviders: selected,
    selectedProfilesByFamily,
  };
}

async function applyTemplateMetadata(
  projectId: string,
  payload: ParsedTemplatePayload,
  templateSlug: string,
  templateResult: Awaited<ReturnType<UnifiedTemplateService['getTemplate']>>,
  settings: SettingsService,
) {
  const manifestVersion = (payload._manifest as { version?: string } | undefined)?.version ?? null;
  const installedVersion = templateResult.version ?? manifestVersion;

  const registryConfig = settings.getRegistryConfig();
  await settings.setProjectTemplateMetadata(projectId, {
    templateSlug,
    source: templateResult.source,
    installedVersion,
    registryUrl: templateResult.source === 'registry' ? registryConfig.url : null,
    installedAt: new Date().toISOString(),
  });

  logger.info(
    {
      projectId,
      slug: templateSlug,
      source: templateResult.source,
      version: installedVersion,
    },
    'Template metadata set for project',
  );
}
