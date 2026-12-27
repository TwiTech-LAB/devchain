import type { SessionUsageCoordinator } from '../../session-usage/session-usage-coordinator';
import { ExportSchema } from '@devchain/shared';
import { ZodError } from 'zod';
import { ALL_PROJECT_ROWS } from './project-list-options';
import { hasSqliteUniquenessCause } from './project-runtime.helpers';
import {
  AppError,
  ProjectFrozenError,
  ProjectRemoteError,
  StorageError,
  ValidationError,
} from '../../../common/errors/error-types';
import type {
  PreservationIssue,
  PreservationReview,
  PreserveTeamSetup,
  TemplateAgentBindingFailure,
} from '../../../common/project-preservation.contract';
import {
  SCHEDULE_DELETIONS_CHANGED,
  type ReviewedScheduleDeletions,
} from '../../../common/project-replace.contract';
import type { TeamsService } from '../../teams/services/teams.service';
import type { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { publishAgentsUpdated } from '../../events/catalog/agent.updated';
import type { EventsService } from '../../events/services/events.service';
import type { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import type { ProvisioningWarning } from '../services/project-provider-provisioning.service';
import type { WatchersService } from '../../watchers/services/watchers.service';
import {
  mixesPreserveTeamSetup,
  PRESERVE_SETUP_EXCLUSIVE_MESSAGE,
} from '../dtos/preserve-team-setup.schema';
import {
  composePreservedRoster,
  preservedProfileDependencyIds,
  resolvePreservedRoster,
} from './project-preservation';
import { createLogger } from '../../../common/logging/logger';
import {
  buildPromptReferenceValidationFailure,
  findSkippedTemplatePromptReferences,
  type PromptReferenceIssue,
  type PromptReferenceValidationFailure,
} from '../../../common/prompt-references';
import {
  PROMPT_TRANSFER_POLICY,
  partitionPromptsForTransfer,
  planPromptReplacement,
  type PromptTransferCounts,
  type PromptTransferPolicy,
  type PromptReplacementPlan,
} from '../../../common/prompt-transfer';
import type { SettingsService } from '../../settings/services/settings.service';
import type { RegistryTemplateMetadataDto } from '../../settings/dtos/settings.dto';
import { isUnreadableProjectMapError } from '../../settings/local/project-settings-slices';
import type {
  StorageService,
  AgentProfileStorage,
  AgentStorage,
  PromptStorage,
  ScheduledEpicStorage,
  ProjectStorage,
  StatusStorage,
  SubscriberStorage,
  TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { SnapshotPromptWriter } from '../../storage/interfaces/snapshot-prompt-writer.interface';
import type { UnifiedTemplateService } from '../../registry/services/unified-template.service';
import {
  collectReferencedProviderNames,
  computeFamilyAlternatives,
  derivePresetProviderCoverage,
  inspectProfileAdmission,
  resolveProvidersFromStorage,
  resolveTemplateProviders,
  selectProfilesForFamilies,
  type FamilyAlternative,
  type FamilyAlternativesResult,
} from './profile-mapping.helpers';
import {
  familyMapping,
  profileOptionProviderNames,
} from '../../../common/template-family-variants';
import {
  findDuplicateAgentNames,
  applySessionPreservationInTransaction,
} from './project-import-sessions';
import {
  applyAgentConfigsInTransaction,
  applyPresetInTransaction,
  type PresetAgentConfig,
} from './project-presets.helpers';
import { getPresetSkippedTeamNames } from './team-overrides.helpers';
import { agentNameKey } from '../../storage/models/agent-name-key';
import {
  restoreSnapshotEpicAssignmentsInTransaction,
  type SnapshotEpicAssignments,
} from './snapshot-epic-assignments';
import { ImportContext, type VaultAccessPolicy } from '../template-codec/import-context';
import { TemplatePipeline, type PlannedSection } from '../template-codec/template-pipeline';
import type { SyncCodecRuntime } from '../template-codec/section-program';
import {
  readProjectTemplatePlanInputs,
  referencedConfigIds,
  type ProjectTemplatePlanReaderDeps,
} from './project-template-plan-reader';
import {
  planTrackRebind,
  planTrackRebindTargets,
  resolveTrackRebindIds,
  type TrackRebindPlan,
  type UnmatchedTrackAgent,
} from './track-rebind';
import {
  validateTemplateProviderCatalogNames,
  type CodecApplyRuntime,
} from '../template-codec/template-section-codec';
import { getTemplateProjectSettingsMapKeys } from '../template-codec/codecs/project-settings.codec';
import { bindStatuses, createStatusReferenceResolver } from '../template-codec/status-matching';
import {
  matchScheduledEpics,
  readScheduleParentTitles,
} from '../template-codec/scheduled-epic-matching';

/**
 * Module-init-validated fallback pipeline. Constructed once when this module loads (so
 * its topological validation runs at module init, not per request), and reused by every
 * import that does not supply its own `deps.templatePipeline`. Production wires the
 * NestJS-provided `TemplatePipeline` through deps; tests and internal callers fall back
 * to this shared singleton. Either way there is no per-request validation cost.
 */
const DEFAULT_TEMPLATE_PIPELINE = new TemplatePipeline();

const logger = createLogger('ProjectImport');

type ParsedTemplatePayload = ReturnType<typeof ExportSchema.parse>;
type SelectedProfilesByFamily = ReturnType<
  typeof selectProfilesForFamilies<ParsedTemplatePayload['profiles'][number]>
>;

type ExistingProjectData = Awaited<ReturnType<typeof loadExistingProjectData>>;
type ProjectEpics = Awaited<ReturnType<StorageService['listEpics']>>;
type ScheduleMatches = ReturnType<typeof matchScheduledEpics>;
type ExistingSchedules = ExistingProjectData['scheduledEpics']['items'];
type UnmatchedStatus = {
  id: string;
  label: string;
  color: string;
  epicCount: number;
};

export type ActiveSessionSummary = { id: string; agentId: string | null };

export type ImportReadinessIssue =
  | PreservationIssue
  | {
      code: 'prompt_reference_validation';
      message: string;
      details: PromptReferenceValidationFailure['promptReferenceValidation'];
    }
  | {
      code: 'selected_providers_not_installed';
      message: string;
      details: { providerNames: string[] };
    }
  | {
      code: 'preset_not_found';
      message: string;
      details: { presetName: string };
    }
  | {
      code: 'provider_mapping_required';
      message: string;
      details: ReturnType<typeof buildProviderMappingRequired>;
    }
  | {
      code: 'selected_profiles_unavailable';
      message: string;
      details: {
        providerNames: string[];
        profiles: ReturnType<typeof inspectProfileAdmission>['unavailableProfiles'];
      };
    }
  | {
      code: 'duplicate_profile_families';
      message: string;
      details: { familySlugs: string[] };
    }
  | {
      code: 'ambiguous_profile_options';
      message: string;
      details: { profiles: Array<{ profileName: string; configNames: string[] }> };
    }
  | {
      code: 'agent_binding_unavailable';
      message: string;
      details: { agents: TemplateAgentBindingFailure[] };
    }
  | {
      code: 'active_sessions';
      message: string;
      details: { activeSessions: ActiveSessionSummary[] };
    }
  | {
      code: 'duplicate_agent_names';
      message: string;
      details: { agentNames: string[] };
    }
  | {
      code: 'template_plan_failed';
      message: string;
      details?: Record<string, unknown>;
    }
  | {
      code: 'track_agents_unmatched';
      message: string;
      details: UnmatchedTrackAgent[];
    };

export interface ImportReadiness {
  ready: boolean;
  issues: ImportReadinessIssue[];
}

type ImportPreparation = {
  promptTransferPolicy: PromptTransferPolicy;
  promptTransfer: PromptTransferCounts;
  promptReferenceIssues: PromptReferenceIssue[];
  payload: ParsedTemplatePayload;
  familyResult: FamilyAlternativesResult;
  providerMappingRequired: ReturnType<typeof buildProviderMappingRequired> | null;
  /** Full installed-provider map (name(lowercased) → id) — for persistence + validation. */
  installedProviders: Map<string, string>;
  /** Installed map narrowed to the Step-1 allowlist (≡ installed when none) — binding eligibility. */
  selectedProviders: Map<string, string>;
  missingProviders: string[];
  selectedProfilesByFamily: SelectedProfilesByFamily;
  existing: ExistingProjectData;
  scheduleMatches: ScheduleMatches;
  unmatchedStatuses: UnmatchedStatus[];
  readiness: ImportReadiness;
  preservationPlan?: PreservationReview;
  existingTeamCount?: number;
};

type PreMutationImportFailure = {
  success: false;
  mutationStarted: false;
  error: string;
  code: string | undefined;
  preservationPlan?: never;
};

type TemplateIdentity = Pick<
  RegistryTemplateMetadataDto,
  'templateSlug' | 'source' | 'installedVersion' | 'registryUrl'
>;

export function matchesTemplateIdentity(
  current: TemplateIdentity | null,
  expected: TemplateIdentity,
): boolean {
  return (
    current !== null &&
    current.templateSlug === expected.templateSlug &&
    current.source === expected.source &&
    current.installedVersion === expected.installedVersion &&
    current.registryUrl === expected.registryUrl
  );
}

export function importTargetChanged(): PreMutationImportFailure {
  return {
    success: false,
    mutationStarted: false,
    code: 'target_changed',
    error: 'The target project changed during import preparation. Retry the import.',
  };
}

export interface ImportProjectInputLike extends ReviewedScheduleDeletions {
  projectId: string;
  payload: unknown;
  vaultAccess: VaultAccessPolicy;
  dryRun?: boolean;
  /** Internal upgrade imports use this to discard the backup after a read-only failure. */
  reportPreMutationFailure?: boolean;
  /** Internal-only. Public import requests always use the default template policy. */
  promptTransferPolicy?: PromptTransferPolicy;
  /** Assignments from the internal upgrade backup, keyed by surviving epic ID. */
  snapshotEpicAssignments?: SnapshotEpicAssignments;
  /** Internal sidecars that replace the template-derived settings. */
  sidecars?:
    | {
        kind: 'upgrade';
        expectedMetadata: TemplateIdentity;
        installedVersion: string;
        installedAt: string;
        onCommitted: () => void;
      }
    | {
        kind: 'snapshot';
        metadata: RegistryTemplateMetadataDto;
        presets: unknown[] | undefined;
        activePreset: string | null;
      };
  preserveTeamSetup?: PreserveTeamSetup;
  statusMappings?: Record<string, string>;
  familyProviderMappings?: Record<string, string>;
  /** Template preset to apply after the imported presets have been persisted. */
  presetName?: string;
  /**
   * Wizard/API per-agent config overrides, applied after the agents section in the replace
   * transaction. They never set an active preset. A request with a preset too is refused (400).
   */
  agentOverrides?: PresetAgentConfig[];
  /**
   * Transient Step-1 wizard choice metadata. When present
   * (validated non-empty + lowercased at the controller), it narrows the SELECTION view used for
   * family/wizard choices — an installed provider outside it does not appear as a family
   * alternative. It does NOT affect persistence or missing reporting: installed-but-deselected
   * providers still have their configs created and never surface as missing (only genuinely
   * uninstalled providers do). Not persisted.
   */
  selectedProviderNames?: string[];
  teamOverrides?: Array<{
    teamName: string;
    allowTeamLeadCreateAgents?: boolean;
    maxMembers?: number;
    maxConcurrentTasks?: number;
    profileNames?: string[];
    profileSelections?: Array<{ profileName: string; configNames: string[] }>;
  }>;
}

type ReplaceSnapshot = ReturnType<typeof readProjectTemplatePlanInputs>;
type ReplaceData = ReplaceSnapshot['data'];

export type ReplaceImportStorage = CodecApplyRuntime['storage'] &
  ProjectTemplatePlanReaderDeps['storage'] &
  SyncCodecRuntime['storage'] &
  Pick<ProjectStorage, 'runInSyncTransaction' | 'runInTransactionSavepoint'> &
  Pick<TransactionalStorage, 'listWatchersSync' | 'listTracksSync'> &
  Pick<
    StorageService,
    | 'countEpicsByStatus'
    | 'deleteAgentInTransaction'
    | 'deleteAgentProfileInTransaction'
    | 'parkAgentProfilesInTransaction'
    | 'deletePromptInTransaction'
    | 'deleteSubscriberInTransaction'
    | 'deleteScheduledEpicInTransaction'
    | 'parkSessionsFromAgentsInTransaction'
    | 'applySessionPlanInTransaction'
    | 'updateEpicInTransaction'
    | 'updateAgentInTransaction'
  >;

type ReplaceTeamsService = NonNullable<CodecApplyRuntime['teamsService']> &
  Pick<
    TeamsService,
    | 'getTeam'
    | 'getTeamSync'
    | 'listTeamsSync'
    | 'createTeamInTransaction'
    | 'deleteTeamsByIdsInTransaction'
    | 'replaceTeamProfileLinksInTransaction'
    | 'applyPresetTeamSelectionsInTransaction'
  >;

interface ImportProjectDeps {
  usage?: Pick<SessionUsageCoordinator, 'drainPending'>;
  storage: ReplaceImportStorage;
  snapshotPromptWriter?: SnapshotPromptWriter;
  settings: SettingsService;
  gate: Pick<ProjectWriteGate, 'assertWritable'>;
  templatePipeline?: TemplatePipeline;
  watchersService: Pick<
    WatchersService,
    'createWatcherInTransaction' | 'deleteWatcherInTransaction'
  >;
  sessions: {
    getActiveSessionsForProject: (projectId: string) => ActiveSessionSummary[];
  };
  unifiedTemplateService: Pick<UnifiedTemplateService, 'getBundledTemplate' | 'hasVersion'>;
  computeFamilyAlternatives: (
    templateProfiles: ParsedTemplatePayload['profiles'],
    templateAgents: ParsedTemplatePayload['agents'],
    selectedProviderNames?: string[],
  ) => Promise<FamilyAlternativesResult>;
  getImportErrorMessage: (error: unknown) => string;
  teamsService: ReplaceTeamsService;
  journal: Pick<ProjectChangeJournal, 'append' | 'muteDuring'>;
  scheduledEpicsRefresh?: { refreshScheduleWindow: () => void };
  computeNextRunAt?: (cronExpression: string, timezone: string) => Date | null;
  eventsService?: Pick<EventsService, 'publish'>;
  provisionProject?: (projectId: string) => Promise<{ warnings: ProvisioningWarning[] }>;
}

const TARGET_SECTIONS = [
  'statuses',
  'prompts',
  'profiles',
  'agents',
  'watchers',
  'subscribers',
  'teams',
  'scheduledEpics',
  'projectSettings',
  'presets',
  'vaultAccess',
] as const;
const PROVIDER_SECTIONS = ['providerSettings', 'providerModels', 'providerEfforts'] as const;

type ReplaceEffect =
  | 'watcherRunner'
  | 'refreshScheduleWindow'
  | 'agent.updated'
  | 'provisioning'
  | (typeof PROVIDER_SECTIONS)[number];

export interface ImportEffectWarning {
  effect: ReplaceEffect;
  message: string;
}

export function preMutationFailure(error: unknown): PreMutationImportFailure {
  return {
    success: false,
    mutationStarted: false,
    error: error instanceof Error ? error.message : String(error),
    code:
      error instanceof AppError
        ? error.code
        : error instanceof ZodError
          ? 'validation_error'
          : undefined,
  };
}

function mapImportApplyError(
  error: unknown,
  getImportErrorMessage: ImportProjectDeps['getImportErrorMessage'],
): AppError {
  if (
    error instanceof ProjectFrozenError ||
    error instanceof ProjectRemoteError ||
    isUnreadableProjectMapError(error)
  ) {
    return error;
  }
  const message = getImportErrorMessage(error);
  if (error instanceof ValidationError || hasSqliteUniquenessCause(error)) {
    return new ValidationError(
      message,
      error instanceof ValidationError ? error.details : undefined,
    );
  }
  return new StorageError(message);
}

export async function importProjectWithHelper(
  input: ImportProjectInputLike,
  deps: ImportProjectDeps,
) {
  const { projectId } = input;
  logger.info(
    { projectId, dryRun: input.dryRun, promptTransferPolicy: input.promptTransferPolicy },
    'importProject',
  );

  const pipeline = deps.templatePipeline ?? DEFAULT_TEMPLATE_PIPELINE;
  const warnings: ImportEffectWarning[] = [];
  function warn(effect: ReplaceEffect, error: unknown): void {
    logger.warn({ projectId, effect, error }, 'Import after-commit effect failed');
    if (!warnings.some((warning) => warning.effect === effect)) {
      warnings.push({ effect, message: `Project imported, but ${effect} failed.` });
    }
  }
  const statusMappings = { ...input.statusMappings };
  const mappedStatusIds = new Set(Object.keys(statusMappings));
  const readTarget = (
    incomingSchedules: ParsedTemplatePayload['scheduledEpics'],
    plannedEpicIds?: ReadonlySet<string>,
  ) =>
    readProjectTemplatePlanInputs(
      projectId,
      { storage: deps.storage, teams: deps.teamsService, settings: deps.settings },
      { incomingSchedules, mappedStatusIds, plannedEpicIds },
    );

  let preparation: ImportPreparation;
  let snapshot: ReplaceSnapshot;
  let plans: ReadonlyMap<string, PlannedSection>;
  let plannedTemplateMetadata: RegistryTemplateMetadataDto | undefined;
  try {
    const template = parseImportTemplate(input);
    const target = input.dryRun ? undefined : readTarget(template.scheduledEpics);
    if (target) {
      const mappingRefusal = getStatusMappingRefusal(
        projectId,
        statusMappings,
        template.statuses,
        target.data.statuses.items,
      );
      if (mappingRefusal) return mappingRefusal;
    }
    preparation = await prepareImportContext(input, deps, template, target?.data);

    let planned: PlannedSection[] = [];
    if (preparation.readiness.ready) {
      try {
        validateTemplateProviderCatalogNames(template);
        const planContext = new ImportContext({
          selectedProfilesByFamily: preparation.selectedProfilesByFamily,
        });
        planned = pipeline.planSections(
          TARGET_SECTIONS,
          preparation.payload,
          planContext,
          'replace',
          {
            promptTransferPolicy: preparation.promptTransferPolicy,
            statusMappings,
            installedProviders: preparation.installedProviders,
            selectedProviders: preparation.selectedProviders,
            applyPreservedRoster: preparation.preservationPlan !== undefined,
            plannedAgentNames: new Set(
              preparation.payload.agents.map(({ name }) => agentNameKey(name)),
            ),
            teamOverrides: input.teamOverrides,
            computeNextRunAt: deps.computeNextRunAt,
          },
        );
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        preparation.readiness = {
          ready: false,
          issues: [
            {
              code: 'template_plan_failed',
              message: deps.getImportErrorMessage(error),
              ...(error.details ? { details: error.details } : {}),
            },
          ],
        };
      }
    }
    if (!target) return buildDryRunResponse(preparation);
    snapshot = target;
    if (!preparation.readiness.ready) {
      return buildReadinessFailure(
        preparation.readiness,
        preparation.providerMappingRequired,
        preparation.preservationPlan,
      );
    }

    plans = new Map(planned.map((plan) => [plan.codec.declaration.section, plan]));
    if (input.sidecars?.kind !== 'upgrade') {
      plannedTemplateMetadata =
        input.sidecars?.metadata ??
        planTemplateMetadata(preparation.payload, deps.unifiedTemplateService);
    }
  } catch (error) {
    if (input.reportPreMutationFailure) return preMutationFailure(error);
    throw error;
  }

  const plannedEpicIds = new Set(snapshot.data.epics.items.map(({ id }) => id));
  let outcome: ReplaceApplyOutcome;
  try {
    await deps.usage?.drainPending({
      agentIds: snapshot.data.agents.items.map((agent) => agent.id),
    });
    outcome = await deps.storage.runInSyncTransaction(() => {
      deps.gate.assertWritable(projectId);
      const live = readTarget(preparation.payload.scheduledEpics, plannedEpicIds);
      const matchedSchedules = matchScheduledEpics(preparation.payload.scheduledEpics, live.data);
      const deletedSchedules = schedulesToDelete(live.data.scheduledEpics.items, matchedSchedules);
      if (input.expectedDeletedScheduleIds !== undefined) {
        const reviewedIds = new Set(input.expectedDeletedScheduleIds);
        if (deletedSchedules.some(({ id }) => !reviewedIds.has(id))) {
          return {
            committed: false as const,
            failure: {
              success: false as const,
              mutationStarted: false as const,
              code: SCHEDULE_DELETIONS_CHANGED,
              error: 'The schedules to delete changed. Review the updated list before confirming.',
            },
          };
        }
      }
      const deletedIds = new Set(deletedSchedules.map(({ id }) => id));
      const plannedRunIds = new Set(snapshot.openScheduledEpicRuns.map(({ id }) => id));
      if (
        live.fingerprint !== snapshot.fingerprint ||
        matchedSchedules.size !== preparation.scheduleMatches.size ||
        [...matchedSchedules].some(
          ([index, { id }]) => preparation.scheduleMatches.get(index)?.id !== id,
        ) ||
        // An acknowledged run added during preparation must survive or make replace retry.
        live.openScheduledEpicRuns.some(
          ({ id, scheduleId }) => deletedIds.has(scheduleId) && !plannedRunIds.has(id),
        )
      ) {
        return { committed: false as const, failure: importTargetChanged() };
      }
      const { sidecars } = input;
      let upgradeMetadata: RegistryTemplateMetadataDto | undefined;
      if (sidecars?.kind === 'upgrade') {
        const current = deps.settings.getProjectTemplateMetadata(projectId);
        if (current === null || !matchesTemplateIdentity(current, sidecars.expectedMetadata)) {
          return { committed: false as const, failure: importTargetChanged() };
        }
        upgradeMetadata = {
          ...current,
          installedVersion: sidecars.installedVersion,
          installedAt: sidecars.installedAt,
        };
      }
      const activeSessions = getActiveSessions(projectId, deps);
      if (activeSessions.length > 0) {
        return {
          committed: false as const,
          failure: buildReadinessFailure(
            buildActiveSessionReadiness(activeSessions),
            null,
            preparation.preservationPlan,
          ),
        };
      }
      // Tracks can change after the dry-run; only the live rows decide the rebind.
      const trackRebind = planTrackRebindFromStorage(projectId, deps, preparation);
      if (trackRebind.unmatched.length > 0) {
        return {
          committed: false as const,
          failure: buildReadinessFailure(
            { ready: false, issues: [buildTrackAgentsUnmatchedIssue(trackRebind.unmatched)] },
            null,
            preparation.preservationPlan,
          ),
        };
      }
      return {
        committed: true as const,
        ...deps.journal.muteDuring(projectId, () =>
          applyReplace(
            input,
            deps,
            live.data,
            preparation,
            pipeline,
            plans,
            matchedSchedules,
            deletedSchedules,
            trackRebind,
            plannedTemplateMetadata ?? upgradeMetadata,
            (error) => warn('watcherRunner', error),
          ),
        ),
      };
    });
  } catch (error) {
    logger.error({ error, projectId }, 'Import transaction rolled back');
    const mapped = mapImportApplyError(error, deps.getImportErrorMessage);
    if (input.reportPreMutationFailure) return preMutationFailure(mapped);
    throw mapped;
  }
  if (!outcome.committed) return outcome.failure;
  // One entry for the whole replace: the reader reads the board and the roster again.
  deps.journal.append(projectId, {
    kind: 'track',
    code: 'board_and_roster_invalidated',
    reason: 'replaced',
    ref: projectId,
    trackId: null,
    counters: outcome.counts,
  });
  if (input.sidecars?.kind === 'upgrade') input.sidecars.onCommitted();

  async function effect<T>(name: ReplaceEffect, run: () => T): Promise<Awaited<T> | undefined> {
    try {
      return await run();
    } catch (error) {
      warn(name, error);
      return undefined;
    }
  }

  if (outcome.schedulesChanged) {
    await effect('refreshScheduleWindow', () =>
      deps.scheduledEpicsRefresh?.refreshScheduleWindow(),
    );
  }
  if (outcome.updatedAgentIds.size) {
    await effect('agent.updated', () =>
      publishAgentsUpdated(deps.eventsService, projectId, outcome.updatedAgentIds, (error) =>
        warn('agent.updated', error),
      ),
    );
  }

  const provision = deps.provisionProject;
  const provisioned = provision
    ? await effect('provisioning', () => provision(projectId))
    : undefined;
  const provisioningWarnings = provisioned?.warnings;
  // A 'warn' entry is a partial failure too (for example, an unreadable provider config), so the
  // upgrade and restore results report it. The write gate refuses a remote-owned project before
  // the commit, so the remote-owned 'info' skip does not get here.
  if (provisioningWarnings?.length) {
    warn('provisioning', provisioningWarnings);
  }

  const providerRuntime = { projectId, storage: deps.storage };
  for (const section of PROVIDER_SECTIONS) {
    await effect(section, () =>
      pipeline.applySections(
        [section],
        preparation.payload,
        new ImportContext(),
        'replace',
        providerRuntime,
      ),
    );
  }

  return {
    ...outcome.result,
    ...(warnings.length ? { warnings } : {}),
    ...(provisioningWarnings?.length ? { provisioningWarnings } : {}),
  };
}

type ReplaceApplyOutcome =
  | ({ committed: true } & ReturnType<typeof applyReplace>)
  | {
      committed: false;
      failure: PreMutationImportFailure | ReturnType<typeof buildReadinessFailure>;
    };

function applyReplace(
  input: ImportProjectInputLike,
  deps: ImportProjectDeps,
  live: ReplaceData,
  preparation: ImportPreparation,
  pipeline: TemplatePipeline,
  plans: ReadonlyMap<string, PlannedSection>,
  matchedSchedules: ScheduleMatches,
  deletedSchedules: ExistingSchedules,
  trackRebind: TrackRebindPlan,
  templateMetadata: RegistryTemplateMetadataDto | undefined,
  onWatcherFailure: (error: unknown) => void,
) {
  const { projectId } = input;
  const { storage, settings, teamsService, watchersService } = deps;
  const { payload, promptTransferPolicy, preservationPlan, selectedProfilesByFamily } = preparation;
  const previousAssignments = preservationPlan
    ? captureEpicAgentAssignments(live.epics)
    : undefined;
  const profileFamilies = new Map(
    live.profiles.items.map(({ id, familySlug }) => [id, familySlug]),
  );
  const oldAgents = live.agents.items.map(({ id, name, profileId }) => ({
    id,
    name,
    familySlug: profileFamilies.get(profileId) ?? null,
  }));
  const oldAgentIdToName = buildOldAgentIdToNameMap(live.agents.items);
  const parked = storage.parkSessionsFromAgentsInTransaction(oldAgents.map(({ id }) => id));
  // Track agents and team links still use the old profiles and configs until the rebind.
  const parkedProfileIds =
    trackRebind.agents.length > 0 || trackRebind.teams.length > 0
      ? live.profiles.items.map(({ id }) => id)
      : null;
  if (parkedProfileIds) storage.parkAgentProfilesInTransaction(projectId, parkedProfileIds);
  const clearedPrompts = clearExistingProjectData(
    projectId,
    live,
    planPromptReplacement(payload.prompts, live.prompts.items, promptTransferPolicy),
    deletedSchedules,
    deps,
    onWatcherFailure,
    { deleteProfiles: parkedProfileIds === null },
  );

  const context = new ImportContext(
    { selectedProfilesByFamily },
    ['existingDataCleared', 'epicsLoaded'],
    input.vaultAccess,
  );
  const runtime: SyncCodecRuntime = {
    projectId,
    storage,
    ...(promptTransferPolicy === PROMPT_TRANSFER_POLICY.Snapshot
      ? { snapshotPromptWriter: deps.snapshotPromptWriter }
      : {}),
    settings,
    watchersService: {
      createWatcherInTransaction: (watcher) =>
        watchersService.createWatcherInTransaction(watcher, onWatcherFailure),
    },
    existingStatuses: live.statuses.items,
    existingEpics: live.epics.items,
    matchedSchedules,
    installedProviders: preparation.installedProviders,
    applyPreservedRoster: preservationPlan !== undefined,
    teamsService,
  };
  const apply = (...sections: (typeof TARGET_SECTIONS)[number][]) =>
    pipeline.applyPlannedSections(
      sections.flatMap((id) => {
        const plan = plans.get(id);
        return plan ? [plan] : [];
      }),
      context,
      runtime,
    );

  const promptResults = apply('statuses', 'prompts');
  const statusesDeleted = Number(
    promptResults.find(({ section }) => section === 'statuses')?.log?.statusesDeleted ?? 0,
  );
  apply('profiles', 'agents');

  const agentNameToId = context.get('agentNameToId');
  const recreatedAgents = new Map(Object.entries(agentNameToId));
  const updatedAgentIds = new Set<string>();
  if (parkedProfileIds) {
    const rebind = resolveTrackRebindIds(trackRebind, {
      profileIdMap: context.get('profileIdMap'),
      configLookupMap: context.get('configLookupMap'),
      selectionEligibleConfigLookupMap: context.get('selectionEligibleConfigLookupMap'),
    });
    for (const { agentId, update } of rebind.agents) {
      storage.updateAgentInTransaction(agentId, update);
      updatedAgentIds.add(agentId);
    }
    for (const { teamId, ...links } of rebind.teams) {
      teamsService.replaceTeamProfileLinksInTransaction(teamId, links);
    }
    // A track agent left on an old config fails this delete (RESTRICT) and rolls back the import.
    for (const id of parkedProfileIds) storage.deleteAgentProfileInTransaction(id);
  }
  if (input.agentOverrides?.length) {
    const result = applyAgentConfigsInTransaction(projectId, input.agentOverrides, storage, {
      agentNameToId: recreatedAgents,
      configLookupMap: context.get('configLookupMap'),
    });
    for (const id of result.updatedAgentIds) updatedAgentIds.add(id);
  }

  const sessionPlan = applySessionPreservationInTransaction(
    projectId,
    parked,
    oldAgents,
    agentNameToId,
    storage,
  );
  apply('watchers', 'subscribers');
  const teamResults = apply('teams', 'scheduledEpics');
  const teamsImported = Number(
    teamResults.find(({ section }) => section === 'teams')?.log?.teams ?? 0,
  );
  const schedulesImported = Number(
    teamResults.find(({ section }) => section === 'scheduledEpics')?.log?.scheduledEpics ?? 0,
  );

  const epicResult = input.snapshotEpicAssignments
    ? restoreSnapshotEpicAssignmentsInTransaction(
        projectId,
        input.snapshotEpicAssignments,
        recreatedAgents,
        storage,
      )
    : remapEpicAgentAssignmentsInTransaction(
        projectId,
        oldAgentIdToName,
        recreatedAgents,
        storage,
        previousAssignments,
      );
  const [settingsResult] = apply('projectSettings');
  if (templateMetadata)
    settings.setProjectTemplateMetadataInTransaction(projectId, templateMetadata);
  if (input.sidecars?.kind !== 'snapshot') apply('presets');

  if (input.sidecars?.kind === 'snapshot') {
    settings.restoreStoredProjectPresetsInTransaction(projectId, input.sidecars.presets);
    settings.setProjectActivePresetInTransaction(projectId, input.sidecars.activePreset);
  } else if (preservationPlan) {
    settings.setProjectActivePresetInTransaction(projectId, null);
  } else if (input.presetName) {
    const result = applyPresetInTransaction(
      projectId,
      input.presetName,
      { storage, settings, teamsService },
      {
        agentNameToId: recreatedAgents,
        configLookupMap: context.get('selectionEligibleConfigLookupMap'),
      },
      getPresetSkippedTeamNames(input.teamOverrides),
      hasSqliteUniquenessCause,
    );
    for (const id of result.updatedAgentIds) updatedAgentIds.add(id);
  }

  let vaultAccessSkipped: 'operator' | undefined;
  if (plans.has('vaultAccess') && payload.vaultAccess) {
    try {
      const [vaultResult] = storage.runInTransactionSavepoint(() => apply('vaultAccess'));
      if (vaultResult?.log?.skipped === 'operator') vaultAccessSkipped = 'operator';
    } catch (error) {
      logger.warn({ projectId, error }, 'Vault access import failed; keeping previous access');
    }
  }

  const result = buildImportSuccessResponse({
    payload,
    existing: live,
    statusIdMap: context.get('statusIdMap'),
    promptIdMap: context.get('promptIdMap'),
    profileIdMap: context.get('profileIdMap'),
    agentIdMap: context.get('agentIdMap'),
    watcherIdMap: context.get('watcherIdMap'),
    subscriberIdMap: context.get('subscriberIdMap'),
    initialPromptSet: settingsResult?.log?.initialPromptSet === true,
    ...epicResult,
    profilesImported: preservationPlan
      ? selectedProfilesByFamily.profilesToCreate.length
      : payload.profiles.length,
    teamsImported,
    teamsDeleted: preservationPlan ? live.teams.length : undefined,
    scheduledEpicsImported: schedulesImported,
    scheduledEpicsDeleted: deletedSchedules.length,
    sessionPreservation: {
      preservedCount: sessionPlan.byName + sessionPlan.byFamily,
      removedCount: sessionPlan.deleted,
    },
    statusesDeleted,
    promptTransfer: { ...getPromptApplyCounts(promptResults), ...clearedPrompts },
  });
  return {
    result: {
      ...result,
      ...(preservationPlan ? { preservationPlan } : {}),
      ...(vaultAccessSkipped && { vaultAccessSkipped }),
    },
    counts: {
      // Every Main assignee is rewritten: the replace deletes all Main agents.
      epics: captureEpicAgentAssignments(live.epics).size,
      agents: recreatedAgents.size,
      teams: teamsImported,
    },
    schedulesChanged: live.scheduledEpics.items.length > 0 || schedulesImported > 0,
    updatedAgentIds,
  };
}

function parseImportTemplate(input: ImportProjectInputLike): ParsedTemplatePayload {
  const template = ExportSchema.parse(input.payload ?? {});
  if (mixesPreserveTeamSetup(input)) {
    throw new ValidationError(PRESERVE_SETUP_EXCLUSIVE_MESSAGE);
  }
  if (input.preserveTeamSetup && input.promptTransferPolicy === PROMPT_TRANSFER_POLICY.Snapshot) {
    throw new ValidationError('Snapshot restore cannot use preserveTeamSetup');
  }
  if (
    input.snapshotEpicAssignments &&
    input.promptTransferPolicy !== PROMPT_TRANSFER_POLICY.Snapshot
  ) {
    throw new ValidationError('Epic assignment recovery requires Snapshot restore');
  }
  if (
    input.sidecars?.kind === 'snapshot' &&
    input.promptTransferPolicy !== PROMPT_TRANSFER_POLICY.Snapshot
  ) {
    throw new ValidationError('Snapshot sidecars require Snapshot restore');
  }

  return template;
}

async function prepareImportContext(
  input: ImportProjectInputLike,
  deps: ImportProjectDeps,
  template: ParsedTemplatePayload,
  snapshot?: ReplaceData,
): Promise<ImportPreparation> {
  const isDryRun = input.dryRun ?? false;
  const promptTransferPolicy = input.promptTransferPolicy ?? PROMPT_TRANSFER_POLICY.Template;

  const preserved = input.preserveTeamSetup
    ? snapshot
      ? preparePreservedRosterFromSnapshot(template, input.preserveTeamSetup, snapshot)
      : await preparePreservedRoster(input.projectId, template, input.preserveTeamSetup, deps)
    : undefined;
  let payload = preserved
    ? { ...template, profiles: preserved.roster.profiles, agents: preserved.roster.agents }
    : template;

  const referencedProviderNames = collectReferencedProviderNames(payload.profiles);
  const { installed, selected, missing } = snapshot
    ? resolveTemplateProviders(
        snapshot.providers,
        referencedProviderNames,
        input.selectedProviderNames,
      )
    : await resolveProvidersFromStorage(
        deps.storage,
        referencedProviderNames,
        input.selectedProviderNames,
      );
  const familyResult = preserved
    ? computeFamilyAlternatives(
        payload.profiles,
        payload.agents,
        new Set(selected.keys()),
        logger,
        new Set(installed.keys()),
        preservedProfileDependencyIds(
          preserved.roster,
          preserved.current,
          preserved.choices,
          payload.watchers,
          selected,
        ),
      )
    : snapshot
      ? computeFamilyAlternatives(
          payload.profiles,
          payload.agents,
          new Set(selected.keys()),
          logger,
          new Set(installed.keys()),
        )
      : await deps.computeFamilyAlternatives(
          payload.profiles,
          payload.agents,
          input.selectedProviderNames,
        );

  const selectedPreset = input.presetName
    ? payload.presets.find((preset) => preset.name === input.presetName)
    : undefined;
  const presetCoverage = selectedPreset
    ? derivePresetProviderCoverage(
        payload.presets,
        payload.profiles,
        payload.agents,
        new Set(selected.keys()),
        { selectedPresetName: input.presetName },
      )[0]
    : undefined;
  const presetCoversAllAgents = presetCoverage?.coversAllAgents ?? false;

  const providerMappingRequired = hasUnresolvedFamilySelection(
    familyResult,
    input.familyProviderMappings,
    presetCoversAllAgents,
    !preserved,
  )
    ? buildProviderMappingRequired(familyResult)
    : null;

  // An installed but deselected provider can still supply options for persistence.
  const selectedProfilesByFamily = selectProfilesForFamilies(
    payload.profiles,
    payload.agents,
    input.familyProviderMappings,
    installed,
    preserved
      ? { familySelectionProviders: selected, requireInstalledOptions: true }
      : presetCoverage
        ? {
            familySelectionProviders: selected,
            presetCoveredAgentNames: presetCoverage.coveredAgentNames,
            presetAgentResolvedProviders: presetCoverage.agentResolvedProviders,
          }
        : { familySelectionProviders: selected },
  );

  const preservation =
    preserved &&
    resolvePreservedRoster({
      roster: preserved.roster,
      current: preserved.current,
      choices: preserved.choices,
      selectedProfiles: selectedProfilesByFamily,
      familyAlternatives: familyResult.alternatives,
      installedProviders: installed,
      selectedProviders: selected,
    });
  if (preservation) {
    payload = {
      ...payload,
      profiles: selectedProfilesByFamily.profilesToCreate,
      agents: preservation.agents,
      teams: preservation.teams,
    };
  }

  const existing =
    snapshot ??
    preserved?.existing ??
    (await loadExistingProjectData(input.projectId, deps.storage));
  const scheduleParentTitles =
    snapshot?.scheduleParentTitles ??
    readScheduleParentTitles(
      payload.scheduledEpics.length ? existing.scheduledEpics.items : [],
      deps.storage.getEpicSync,
    );
  const scheduleMatches = matchScheduledEpics(payload.scheduledEpics, {
    ...existing,
    scheduleParentTitles,
  });
  const incomingPromptPartition = partitionPromptsForTransfer(
    payload.prompts,
    promptTransferPolicy,
  );
  const promptReferenceIssues =
    promptTransferPolicy === PROMPT_TRANSFER_POLICY.Template
      ? findSkippedTemplatePromptReferences(
          selectedProfilesByFamily.profilesToCreate,
          payload.prompts,
        )
      : [];
  const promptReplacementPlan = planPromptReplacement(
    payload.prompts,
    existing.prompts.items,
    promptTransferPolicy,
  );
  const unmatchedStatuses = snapshot
    ? []
    : await collectUnmatchedStatuses(payload.statuses, existing.statuses.items, deps.storage);

  const activeSessions = getActiveSessions(input.projectId, deps);
  const unavailableSelectedProviderNames = (input.selectedProviderNames ?? []).filter(
    (name) => !installed.has(name.trim().toLowerCase()),
  );
  // Until required family mappings are resolved, the selected profiles are provisional.
  const profileAdmission = providerMappingRequired
    ? null
    : inspectProfileAdmission(selectedProfilesByFamily.profilesToCreate, installed, {
        agents: payload.agents,
        agentProfileMap: selectedProfilesByFamily.agentProfileMap,
        selectedProviders: selected,
        applyPreservedRoster: preservation !== undefined,
        diagnosedAgentNames: new Set(
          preservation?.issues.flatMap((issue) => {
            if (
              issue.code === 'preserve_profile_missing' ||
              issue.code === 'preserve_no_eligible_options' ||
              issue.code === 'preserve_option_unavailable' ||
              issue.code === 'preserve_option_required'
            ) {
              return [agentNameKey(issue.details.agentName)];
            }
            return [];
          }),
        ),
        diagnosedProfileNames: new Set(
          preservation?.issues.flatMap((issue) =>
            issue.code === 'preserve_ambiguous_options' ? [issue.details.profileName] : [],
          ),
        ),
      });
  const duplicateAgentNames = findDuplicateAgentNames(template.agents);
  // Until required family mappings are resolved, the created profiles are not known.
  const unmatchedTrackAgents = providerMappingRequired
    ? []
    : planTrackRebindFromStorage(input.projectId, deps, {
        selectedProfilesByFamily,
        installedProviders: installed,
        selectedProviders: selected,
      }).unmatched;
  const readiness = buildImportReadiness({
    promptReferenceIssues,
    unavailableSelectedProviderNames,
    presetName: input.presetName,
    presetFound: !input.presetName || Boolean(selectedPreset),
    providerMappingRequired,
    profileAdmission,
    activeSessions,
    duplicateAgentNames,
    unmatchedTrackAgents,
    preservationIssues: preservation
      ? [
          ...preservation.issues,
          ...checkPreservedReferences(payload, selectedProfilesByFamily.profileNameRemapMap),
        ]
      : [],
  });

  if (!isDryRun && readiness.ready) {
    deps.settings.assertProjectMapsReadable(
      getTemplateProjectSettingsMapKeys(payload, {
        mode: 'replace',
        existingStatuses: existing.statuses.items,
        changesActivePreset: Boolean(preservation || selectedPreset),
        deletesStatuses: Object.keys(input.statusMappings ?? {}).length > 0,
      }),
    );
    // The presets codec merges into the project's entry, which must be a list.
    deps.settings.readStoredProjectPresets(input.projectId);
  }

  return {
    promptTransferPolicy,
    promptReferenceIssues,
    promptTransfer: {
      imported: incomingPromptPartition.transfer.length,
      deleted: promptReplacementPlan.deleteIds.length,
      preserved: promptReplacementPlan.preserveIds.length,
      skipped: incomingPromptPartition.retain.length,
    },
    payload,
    familyResult,
    providerMappingRequired,
    installedProviders: installed,
    selectedProviders: selected,
    missingProviders: preserved
      ? [...new Set(payload.profiles.flatMap(profileOptionProviderNames))].filter(
          (name) => !installed.has(name),
        )
      : missing,
    selectedProfilesByFamily,
    existing,
    scheduleMatches,
    unmatchedStatuses,
    readiness,
    preservationPlan: preservation?.review,
    existingTeamCount: preserved?.current.teams.length,
  };
}

function preparePreservedRosterFromSnapshot(
  template: ParsedTemplatePayload,
  choices: PreserveTeamSetup,
  data: ReplaceData,
) {
  const current = {
    teams: data.teams,
    agents: data.agents.items,
    profiles: data.profiles.items,
    configs: data.referencedConfigs,
  };
  return {
    existing: data,
    current,
    choices,
    roster: composePreservedRoster(template, current, choices),
  };
}

async function preparePreservedRoster(
  projectId: string,
  template: ParsedTemplatePayload,
  choices: PreserveTeamSetup,
  deps: ImportProjectDeps,
) {
  const { storage, teamsService } = deps;
  if (!teamsService?.listTeams || !teamsService.getTeam) {
    throw new ValidationError('Current teams are unavailable for preservation');
  }
  const [existing, { items: teamSummaries }] = await Promise.all([
    loadExistingProjectData(projectId, storage),
    teamsService.listTeams(projectId, 'main', { limit: 10000 }),
  ]);
  const getTeam = teamsService.getTeam.bind(teamsService);
  const teams = (await Promise.all(teamSummaries.map(({ id }) => getTeam(id)))).filter(
    (team) => team !== null,
  );
  const agents = existing.agents.items;
  const configIds = referencedConfigIds(agents, teams);
  const configs = configIds.length ? await storage.listProfileProviderConfigsByIds(configIds) : [];
  const current = {
    teams,
    agents,
    profiles: existing.profiles.items,
    configs,
  };
  return { existing, current, choices, roster: composePreservedRoster(template, current, choices) };
}

function checkPreservedReferences(
  payload: ParsedTemplatePayload,
  profileNameRemapMap: ReadonlyMap<string, string>,
): PreservationIssue[] {
  const agentNames = new Set(payload.agents.map(({ name }) => agentNameKey(name)));
  const profileNames = new Set(payload.profiles.map(({ name }) => name.trim().toLowerCase()));
  const issues: PreservationIssue[] = [];
  const check = (
    section: 'watchers' | 'scheduledEpics',
    name: string,
    agentName: string | null | undefined,
  ) => {
    if (!agentName || agentNames.has(agentNameKey(agentName))) return;
    issues.push({
      code: 'preserve_agent_reference',
      message: `"${name}" references "${agentName}", an agent outside the roster. Select the addition or update the template reference.`,
      details: { agentName, section, name },
    });
  };
  for (const watcher of payload.watchers) {
    if (watcher.scope === 'agent') check('watchers', watcher.name, watcher.scopeFilterName);
    if (watcher.scope !== 'profile') continue;
    const original = watcher.scopeFilterName?.trim().toLowerCase();
    const remap = original ? profileNameRemapMap.get(original) : undefined;
    if ((!original || !profileNames.has(original)) && (!remap || !profileNames.has(remap))) {
      issues.push({
        code: 'preserve_profile_reference',
        message: `Watcher "${watcher.name}" needs an available profile${watcher.scopeFilterName ? ` for "${watcher.scopeFilterName}"` : ''}. Select an eligible provider or update the watcher in the template.`,
        details: { watcherName: watcher.name, profileName: watcher.scopeFilterName ?? null },
      });
    }
  }
  for (const schedule of payload.scheduledEpics ?? []) {
    check('scheduledEpics', schedule.name, schedule.templateAgentName);
  }
  return issues;
}

async function loadExistingProjectData(
  projectId: string,
  storage: AgentProfileStorage &
    AgentStorage &
    PromptStorage &
    ScheduledEpicStorage &
    StatusStorage &
    SubscriberStorage &
    Pick<TransactionalStorage, 'listWatchersSync'>,
) {
  const [prompts, profiles, agents, statuses, watchers, subscribers, scheduledEpics] =
    await Promise.all([
      storage.listPrompts({ projectId, limit: 10000, offset: 0 }),
      storage.listAgentProfiles({ projectId, limit: 10000, offset: 0 }),
      storage.listAgents(projectId, 'main', ALL_PROJECT_ROWS),
      storage.listStatuses(projectId, ALL_PROJECT_ROWS),
      // The sync read does not rewrite a legacy idle condition: a dry-run changes no row.
      storage.listWatchersSync(projectId),
      storage.listSubscribers(projectId),
      storage.listScheduledEpics(projectId, ALL_PROJECT_ROWS),
    ]);

  return { prompts, profiles, agents, statuses, watchers, subscribers, scheduledEpics };
}

function getStatusMappingRefusal(
  projectId: string,
  mappings: Record<string, string>,
  templateStatuses: ParsedTemplatePayload['statuses'],
  existingStatuses: ExistingProjectData['statuses']['items'],
): PreMutationImportFailure | undefined {
  const entries = Object.entries(mappings);
  if (entries.length === 0) return;

  const { unmatched } = bindStatuses(templateStatuses, existingStatuses);
  const unmatchedIds = new Set(unmatched.map(({ id }) => id));
  const { resolveIncoming } = createStatusReferenceResolver(templateStatuses);

  for (const [sourceId, destination] of entries) {
    let reason: string | undefined;
    if (!unmatchedIds.has(sourceId)) {
      reason = `The source must be an unmatched status of this project. Run the import dry-run again (POST /api/projects/${projectId}/import?dryRun=true).`;
    } else if (typeof destination !== 'string' || !resolveIncoming(destination)) {
      reason = 'The destination must match an incoming template status.';
    }
    if (reason) {
      return {
        success: false,
        mutationStarted: false,
        code: 'status_mapping_stale',
        error: `Status mapping from ${JSON.stringify(sourceId)} to ${JSON.stringify(destination)} is invalid. ${reason}`,
      };
    }
  }
  return undefined;
}

async function collectUnmatchedStatuses(
  templateStatuses: ParsedTemplatePayload['statuses'],
  existingStatuses: ExistingProjectData['statuses']['items'],
  storage: Pick<StorageService, 'countEpicsByStatus'>,
): Promise<UnmatchedStatus[]> {
  const { unmatched } = bindStatuses(templateStatuses, existingStatuses);
  const unmatchedStatuses: UnmatchedStatus[] = [];

  for (const status of unmatched) {
    const epicCount = await storage.countEpicsByStatus(status.id);
    if (epicCount > 0) {
      unmatchedStatuses.push({
        id: status.id,
        label: status.label,
        color: status.color,
        epicCount,
      });
    }
  }

  return unmatchedStatuses;
}

function buildDryRunResponse(context: ImportPreparation) {
  const deletedSchedules = schedulesToDelete(
    context.existing.scheduledEpics.items,
    context.scheduleMatches,
  ).map(({ id, name, titleTemplate }) => ({ id, name, titleTemplate }));
  const response: {
    dryRun: true;
    preservationPlan?: PreservationReview;
    success?: false;
    mutationStarted?: false;
    error?: string;
    readiness: ImportReadiness;
    promptReferenceValidation?: PromptReferenceValidationFailure['promptReferenceValidation'];
    missingProviders: string[];
    unmatchedStatuses: UnmatchedStatus[];
    deletedSchedules: Array<{ id: string; name: string; titleTemplate: string }>;
    templateStatuses: { label: string; color: string }[];
    providerMappingRequired?: {
      missingProviders: string[];
      familyAlternatives: FamilyAlternative[];
      canImport: boolean;
    };
    counts: {
      toImport: {
        prompts: number;
        profiles: number;
        agents: number;
        statuses: number;
        watchers: number;
        subscribers: number;
        scheduledEpics: number;
        teams?: number;
      };
      toDelete: {
        prompts: number;
        profiles: number;
        agents: number;
        statuses: number;
        watchers: number;
        subscribers: number;
        scheduledEpics: number;
        teams?: number;
      };
    };
    promptTransfer: PromptTransferCounts;
  } = {
    dryRun: true,
    ...(context.preservationPlan ? { preservationPlan: context.preservationPlan } : {}),
    readiness: context.readiness,
    missingProviders: context.missingProviders,
    unmatchedStatuses: context.unmatchedStatuses,
    deletedSchedules,
    templateStatuses: context.payload.statuses.map((status) => ({
      label: status.label,
      color: status.color,
    })),
    counts: {
      toImport: {
        prompts: context.promptTransfer.imported,
        profiles: context.selectedProfilesByFamily.profilesToCreate.length,
        agents: context.payload.agents.length,
        statuses: context.payload.statuses.length,
        watchers: context.payload.watchers.length,
        subscribers: context.payload.subscribers.length,
        scheduledEpics: context.payload.scheduledEpics?.length ?? 0,
        ...(context.preservationPlan ? { teams: context.payload.teams.length } : {}),
      },
      toDelete: {
        prompts: context.promptTransfer.deleted,
        profiles: context.existing.profiles.total,
        agents: context.existing.agents.total,
        statuses: context.unmatchedStatuses.length,
        watchers: context.existing.watchers.length,
        subscribers: context.existing.subscribers.length,
        scheduledEpics: deletedSchedules.length,
        ...(context.existingTeamCount !== undefined ? { teams: context.existingTeamCount } : {}),
      },
    },
    promptTransfer: context.promptTransfer,
  };

  if (context.providerMappingRequired) {
    response.providerMappingRequired = context.providerMappingRequired;
  }
  if (!context.readiness.ready) {
    Object.assign(
      response,
      buildReadinessFailureProperties(context.readiness, context.providerMappingRequired),
    );
  }

  return response;
}

function buildProviderMappingRequired(familyResult: FamilyAlternativesResult) {
  return {
    missingProviders: familyResult.missingProviders,
    familyAlternatives: familyResult.alternatives,
    canImport: familyResult.canImport,
  };
}

function hasUnresolvedFamilySelection(
  familyResult: FamilyAlternativesResult,
  mappings: Record<string, string> | undefined,
  presetCoversAllAgents: boolean,
  requireMappingForUnresolvedVariant: boolean,
): boolean {
  if (presetCoversAllAgents) return false;
  if (!familyResult.canImport) return true;

  const alternativesByFamily = new Map(
    familyResult.alternatives.map((alternative) => [
      alternative.familySlug.trim().toLowerCase(),
      alternative,
    ]),
  );

  for (const [familySlug, providerName] of Object.entries(mappings ?? {})) {
    const alternative = alternativesByFamily.get(familySlug.trim().toLowerCase());
    const normalizedProvider = providerName.trim().toLowerCase();
    if (!alternative || !alternative.availableProviders.includes(normalizedProvider)) {
      return true;
    }
  }

  return (
    requireMappingForUnresolvedVariant &&
    familyResult.alternatives.some(
      (family) =>
        !family.defaultProviderAvailable &&
        familyMapping(mappings, family.familySlug) === undefined,
    )
  );
}

function getActiveSessions(projectId: string, deps: ImportProjectDeps): ActiveSessionSummary[] {
  return deps.sessions.getActiveSessionsForProject(projectId).map((session) => ({
    id: session.id,
    agentId: session.agentId,
  }));
}

function buildImportReadiness(input: {
  promptReferenceIssues: PromptReferenceIssue[];
  unavailableSelectedProviderNames: string[];
  presetName?: string;
  presetFound: boolean;
  providerMappingRequired: ReturnType<typeof buildProviderMappingRequired> | null;
  profileAdmission: ReturnType<typeof inspectProfileAdmission> | null;
  activeSessions: ActiveSessionSummary[];
  duplicateAgentNames: string[];
  unmatchedTrackAgents: UnmatchedTrackAgent[];
  preservationIssues: PreservationIssue[];
}): ImportReadiness {
  const issues: ImportReadinessIssue[] = [];
  const promptFailure = buildPromptReferenceValidationFailure(input.promptReferenceIssues);
  if (promptFailure) {
    issues.push({
      code: 'prompt_reference_validation',
      message: promptFailure.error,
      details: promptFailure.promptReferenceValidation,
    });
  }
  if (input.unavailableSelectedProviderNames.length > 0) {
    issues.push({
      code: 'selected_providers_not_installed',
      message: `Selected providers are not installed: ${input.unavailableSelectedProviderNames.join(', ')}`,
      details: { providerNames: input.unavailableSelectedProviderNames },
    });
  }
  if (input.presetName && !input.presetFound) {
    issues.push({
      code: 'preset_not_found',
      message: `Selected preset "${input.presetName}" was not found in the template`,
      details: { presetName: input.presetName },
    });
  }
  if (input.providerMappingRequired) {
    issues.push({
      code: 'provider_mapping_required',
      message: input.providerMappingRequired.canImport
        ? 'Provider selection requires a complete family mapping'
        : 'Cannot import: some profile families have no available providers',
      details: input.providerMappingRequired,
    });
  }
  if (input.profileAdmission?.duplicateFamilies) {
    issues.push({
      code: 'duplicate_profile_families',
      ...input.profileAdmission.duplicateFamilies,
    });
  }
  const profiles = input.profileAdmission?.unavailableProfiles;
  if (profiles?.length) {
    const profileDescriptions = profiles
      .map(({ profileName, missingProviders }) => `${profileName} (${missingProviders.join(', ')})`)
      .join(', ');
    issues.push({
      code: 'selected_profiles_unavailable',
      message: `Template profiles need an installed provider. ${profileDescriptions}.`,
      details: {
        providerNames: [
          ...new Set(profiles.flatMap(({ missingProviders }) => missingProviders)),
        ].sort(),
        profiles,
      },
    });
  }
  if (input.profileAdmission?.agentBindingIssue) {
    issues.push({
      code: 'agent_binding_unavailable',
      ...input.profileAdmission.agentBindingIssue,
    });
  }
  if (input.profileAdmission?.ambiguousOptionNames) {
    issues.push({
      code: 'ambiguous_profile_options',
      ...input.profileAdmission.ambiguousOptionNames,
    });
  }
  if (input.activeSessions.length > 0) {
    issues.push(buildActiveSessionIssue(input.activeSessions));
  }
  if (input.duplicateAgentNames.length > 0) {
    issues.push({
      code: 'duplicate_agent_names',
      message: 'Template has duplicate agent names',
      details: { agentNames: input.duplicateAgentNames },
    });
  }
  if (input.unmatchedTrackAgents.length > 0) {
    issues.push(buildTrackAgentsUnmatchedIssue(input.unmatchedTrackAgents));
  }
  issues.push(...input.preservationIssues);
  return { ready: issues.length === 0, issues };
}

function buildActiveSessionIssue(activeSessions: ActiveSessionSummary[]): ImportReadinessIssue {
  return {
    code: 'active_sessions',
    message: 'Import aborted: active agent sessions detected',
    details: { activeSessions },
  };
}

export function buildActiveSessionReadiness(
  activeSessions: ActiveSessionSummary[],
): ImportReadiness {
  return { ready: false, issues: [buildActiveSessionIssue(activeSessions)] };
}

function buildReadinessFailure(
  readiness: ImportReadiness,
  providerMappingRequired: ReturnType<typeof buildProviderMappingRequired> | null,
  preservationPlan?: PreservationReview,
) {
  return {
    ...buildReadinessFailureProperties(readiness, providerMappingRequired),
    ...(preservationPlan ? { preservationPlan } : {}),
    readiness,
  };
}

function buildReadinessFailureProperties(
  readiness: ImportReadiness,
  providerMappingRequired: ReturnType<typeof buildProviderMappingRequired> | null,
) {
  const firstIssue = readiness.issues[0];
  const promptIssue = readiness.issues.find(
    (issue): issue is Extract<ImportReadinessIssue, { code: 'prompt_reference_validation' }> =>
      issue.code === 'prompt_reference_validation',
  );
  return {
    success: false as const,
    mutationStarted: false as const,
    error: firstIssue?.message ?? 'Import readiness check failed',
    ...(providerMappingRequired ? { providerMappingRequired } : {}),
    ...(promptIssue ? { promptReferenceValidation: promptIssue.details } : {}),
  };
}

const NO_TRACK_REBIND: TrackRebindPlan = { agents: [], teams: [], unmatched: [] };

/** Plans the rebind from the live track rows onto the profiles that this import creates. */
function planTrackRebindFromStorage(
  projectId: string,
  { storage, teamsService }: Pick<ImportProjectDeps, 'storage' | 'teamsService'>,
  {
    selectedProfilesByFamily,
    installedProviders,
    selectedProviders,
  }: Pick<
    ImportPreparation,
    'selectedProfilesByFamily' | 'installedProviders' | 'selectedProviders'
  >,
): TrackRebindPlan {
  const tracks = storage.listTracksSync(projectId);
  if (tracks.length === 0) return NO_TRACK_REBIND;
  const agents = storage
    .listAgentsSync(projectId, 'all', ALL_PROJECT_ROWS)
    .items.filter(({ trackId }) => trackId !== null);
  const teams = teamsService
    .listTeamsSync(projectId, 'all', ALL_PROJECT_ROWS)
    .items.flatMap(({ id, trackId }) => {
      const team = trackId ? teamsService.getTeamSync(id) : null;
      return team ? [team] : [];
    });
  return planTrackRebind({
    trackNames: new Map(tracks.map(({ id, name }) => [id, name])),
    agents,
    teams,
    profiles: storage.listAgentProfilesSync({ projectId, ...ALL_PROJECT_ROWS }).items,
    configs: storage.listProfileProviderConfigsByIdsSync(referencedConfigIds(agents, teams)),
    providers: storage.listProvidersSync(ALL_PROJECT_ROWS).items,
    targets: planTrackRebindTargets(
      selectedProfilesByFamily.profilesToCreate,
      installedProviders,
      selectedProviders,
    ),
  });
}

function buildTrackAgentsUnmatchedIssue(unmatched: UnmatchedTrackAgent[]): ImportReadinessIssue {
  const agents = unmatched
    .map(({ trackName, agentName, profileName }) =>
      profileName
        ? `"${agentName}" in track "${trackName}" (profile "${profileName}")`
        : `"${agentName}" in track "${trackName}"`,
    )
    .join(', ');
  return {
    code: 'track_agents_unmatched',
    message: `The template has no profile with a selectable option for track agents: ${agents}. Add a matching profile to the template or change these agents.`,
    details: unmatched,
  };
}

function buildOldAgentIdToNameMap(existingAgents: ExistingProjectData['agents']['items']) {
  const oldAgentIdToName = new Map<string, string>();
  for (const agent of existingAgents) {
    oldAgentIdToName.set(agent.id, agentNameKey(agent.name));
  }
  return oldAgentIdToName;
}

function clearExistingProjectData(
  projectId: string,
  existing: ReplaceData,
  promptReplacementPlan: PromptReplacementPlan,
  deletedSchedules: ExistingSchedules,
  deps: ImportProjectDeps,
  onWatcherFailure: (error: unknown) => void,
  { deleteProfiles }: { deleteProfiles: boolean },
): Pick<PromptTransferCounts, 'deleted' | 'preserved'> {
  // Clean up teams before deleting agents to avoid FK RESTRICT errors on team leads
  deps.teamsService.deleteTeamsByIdsInTransaction(existing.teams.map(({ id }) => id));

  // Bulk template-import cleanup intentionally does NOT emit agent.deleted — this is internal
  // data replacement, not a user action. Per-agent broadcasts here would spam the UI during
  // import. If a user-visible reset event is ever needed, emit a single project-level event instead.
  for (const agent of existing.agents.items) {
    deps.storage.deleteAgentInTransaction(agent.id, { presets: 'keep' });
  }
  if (deleteProfiles) {
    for (const profile of existing.profiles.items) {
      deps.storage.deleteAgentProfileInTransaction(profile.id);
    }
  }
  for (const promptId of promptReplacementPlan.deleteIds) {
    deps.storage.deletePromptInTransaction(promptId);
  }
  for (const watcher of existing.watchers) {
    deps.watchersService.deleteWatcherInTransaction(watcher.id, onWatcherFailure);
  }
  for (const subscriber of existing.subscribers) {
    deps.storage.deleteSubscriberInTransaction(subscriber.id);
  }
  for (const schedule of deletedSchedules) {
    deps.storage.deleteScheduledEpicInTransaction(schedule.id);
  }

  deps.settings.setProjectSettingsInTransaction(projectId, { initialSessionPromptId: null });

  return {
    deleted: promptReplacementPlan.deleteIds.length,
    preserved: promptReplacementPlan.preserveIds.length,
  };
}

function schedulesToDelete(
  existing: ExistingSchedules,
  matches: ScheduleMatches,
): ExistingSchedules {
  const matchedIds = new Set([...matches.values()].map(({ id }) => id));
  return existing.filter(({ id }) => !matchedIds.has(id));
}

function captureEpicAgentAssignments(epics: ProjectEpics): Map<string, string> {
  return new Map(
    epics.items.flatMap(({ id, agentId, trackId }) => (agentId && !trackId ? [[id, agentId]] : [])),
  );
}

export function remapEpicAgentAssignmentsInTransaction(
  projectId: string,
  oldAgentIdToName: Map<string, string>,
  agentNameToNewId: Map<string, string>,
  storage: Pick<StorageService, 'listEpicsSync' | 'updateEpicInTransaction'>,
  previousAssignments?: Map<string, string>,
) {
  // Track epics keep their assignee: oldAgentIdToName holds Main agents only.
  const mainEpics = storage
    .listEpicsSync(projectId, ALL_PROJECT_ROWS)
    .items.filter(({ trackId }) => !trackId);
  const { updates, epicsRemapped, epicsCleared } = planEpicAssignmentRemap(
    mainEpics,
    oldAgentIdToName,
    agentNameToNewId,
    previousAssignments,
  );
  for (const { id, agentId, version } of updates) {
    storage.updateEpicInTransaction(id, { agentId }, version);
  }
  return { epicsTotal: mainEpics.length, epicsRemapped, epicsCleared };
}

function planEpicAssignmentRemap(
  mainEpics: ProjectEpics['items'],
  oldAgentIdToName: Map<string, string>,
  agentNameToNewId: Map<string, string>,
  previousAssignments?: Map<string, string>,
) {
  const updates: Array<{ id: string; agentId: string | null; version: number }> = [];
  let epicsRemapped = 0;
  let epicsCleared = 0;

  for (const epic of mainEpics) {
    const previousAgentId = epic.agentId ?? previousAssignments?.get(epic.id);
    if (!previousAgentId) continue;

    const oldAgentName = oldAgentIdToName.get(previousAgentId);
    const newAgentId = oldAgentName !== undefined ? agentNameToNewId.get(oldAgentName) : undefined;
    if (newAgentId) {
      updates.push({ id: epic.id, agentId: newAgentId, version: epic.version });
      epicsRemapped++;
    } else {
      if (epic.agentId) updates.push({ id: epic.id, agentId: null, version: epic.version });
      epicsCleared++;
    }
  }

  return { updates, epicsRemapped, epicsCleared };
}

function planTemplateMetadata(
  payload: ParsedTemplatePayload,
  templates: ImportProjectDeps['unifiedTemplateService'],
) {
  const manifest = payload._manifest;
  if (!manifest?.slug) return undefined;
  const { slug, version } = manifest;
  return {
    templateSlug: slug,
    source: resolveImportedTemplateSource(templates, slug, version),
    installedVersion: version ?? null,
    registryUrl: null,
    installedAt: new Date().toISOString(),
  };
}

function resolveImportedTemplateSource(
  templates: ImportProjectDeps['unifiedTemplateService'],
  slug: string,
  version: string | undefined,
): 'bundled' | 'registry' {
  if (version !== undefined) {
    try {
      if (templates.hasVersion(slug, version)) {
        return 'registry';
      }
    } catch {
      // A cache failure does not rule out a bundled template.
    }
  }

  try {
    templates.getBundledTemplate(slug);
    return 'bundled';
  } catch {
    return 'registry';
  }
}

function buildImportSuccessResponse(args: {
  payload: ParsedTemplatePayload;
  existing: ExistingProjectData;
  statusIdMap: Record<string, string>;
  promptIdMap: Record<string, string>;
  profileIdMap: Record<string, string>;
  agentIdMap: Record<string, string>;
  watcherIdMap: Record<string, string>;
  subscriberIdMap: Record<string, string>;
  initialPromptSet: boolean;
  epicsTotal: number;
  epicsRemapped: number;
  epicsCleared: number;
  profilesImported: number;
  teamsImported?: number;
  teamsDeleted?: number;
  scheduledEpicsImported?: number;
  scheduledEpicsDeleted: number;
  sessionPreservation: { preservedCount: number; removedCount: number };
  statusesDeleted: number;
  promptTransfer: PromptTransferCounts;
}) {
  return {
    success: true,
    mode: 'replace',
    replaced: true,
    missingProviders: [],
    counts: {
      imported: {
        prompts: args.promptTransfer.imported,
        profiles: args.profilesImported,
        agents: args.payload.agents.length,
        statuses: args.payload.statuses.length,
        watchers: args.payload.watchers.length,
        subscribers: args.payload.subscribers.length,
        teams: args.teamsImported ?? 0,
        scheduledEpics: args.scheduledEpicsImported ?? 0,
      },
      deleted: {
        prompts: args.promptTransfer.deleted,
        profiles: args.existing.profiles.total,
        agents: args.existing.agents.total,
        statuses: args.statusesDeleted,
        ...(args.teamsDeleted !== undefined ? { teams: args.teamsDeleted } : {}),
        watchers: args.existing.watchers.length,
        subscribers: args.existing.subscribers.length,
        scheduledEpics: args.scheduledEpicsDeleted,
      },
      epics: {
        preserved: args.epicsTotal,
        agentRemapped: args.epicsRemapped,
        agentCleared: args.epicsCleared,
      },
    },
    promptTransfer: args.promptTransfer,
    mappings: {
      promptIdMap: args.promptIdMap,
      profileIdMap: args.profileIdMap,
      agentIdMap: args.agentIdMap,
      statusIdMap: args.statusIdMap,
      watcherIdMap: args.watcherIdMap,
      subscriberIdMap: args.subscriberIdMap,
    },
    initialPromptSet: args.initialPromptSet,
    sessionPreservation: args.sessionPreservation,
    message: 'Project configuration replaced. Epics preserved.',
  };
}

function getPromptApplyCounts(
  results: Awaited<ReturnType<TemplatePipeline['applySections']>>,
): Pick<PromptTransferCounts, 'imported' | 'skipped'> {
  return (
    results.find((result) => result.section === 'prompts')?.promptTransfer ?? {
      imported: 0,
      skipped: 0,
    }
  );
}
