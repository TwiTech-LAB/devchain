import { SessionUsageCoordinator } from '../../session-usage/session-usage-coordinator';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ExportSchema, type ExportData, type ManifestData } from '@devchain/shared';
import { createLogger } from '../../../common/logging/logger';
import { assertProjectCheckoutsRemovable } from '../../worktrees/worktrees.errors';
import { SessionRemovalService } from '../../sessions/services/session-removal.service';
import { WorktreesService } from '../../worktrees/worktrees.service';
import { ValidationError } from '../../../common/errors/error-types';
import { publishAgentsUpdated } from '../../events/catalog/agent.updated';
import type { SynchronousTransactionCallback } from '../../storage/db/transaction-runner';
import {
  StorageService,
  STORAGE_SERVICE,
  type AgentProfileStorage,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
  type PromptStorage,
  type ProviderStorage,
  type ScheduledEpicStorage,
  type SessionStorage,
  type StatusStorage,
  type TransactionalStorage,
  type SubscriberStorage,
  type VaultEntryStorage,
  type WatcherStorage,
} from '../../storage/interfaces/storage.interface';
import {
  SNAPSHOT_PROMPT_WRITER,
  type SnapshotPromptWriter,
} from '../../storage/interfaces/snapshot-prompt-writer.interface';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SettingsService } from '../../settings/services/settings.service';
import { WatchersService } from '../../watchers/services/watchers.service';
import { UnifiedTemplateService } from '../../registry/services/unified-template.service';
import { TeamsService } from '../../teams/services/teams.service';
import {
  SCHEDULED_EPIC_RUNNER_REFRESH,
  type ScheduledEpicRunnerRefresh,
} from '../../scheduled-epics/services/scheduled-epics.service';
import { getNextRunAt } from '../../scheduled-epics/helpers/cron-helpers';
import {
  ProjectProviderProvisioningService,
  type ProvisioningWarning,
} from './project-provider-provisioning.service';
import type { Project, UpdateProject } from '../../storage/models/domain.models';
import type { VaultAccessPolicy } from '../template-codec/import-context';
import type { SyncCodecRuntime } from '../template-codec/section-program';
import { TemplatePipeline } from '../template-codec/template-pipeline';
import {
  importProjectWithHelper,
  preMutationFailure,
  type ImportProjectInputLike,
  type ReplaceImportStorage,
} from '../helpers/project-import';
import { exportProjectWithHelper, type ExportProjectOptions } from '../helpers/project-export';
import { captureSnapshotEpicAssignments } from '../helpers/snapshot-epic-assignments';
import {
  createFromTemplateWithHelper,
  type AcquiredRegistryTemplate,
} from '../helpers/template-loader';
import {
  buildProviderSummary,
  computeFamilyAlternatives,
  computeFamilyAlternativesFromStorage,
  derivePresetProviderCoverage,
  type FamilyAlternative,
  type FamilyAlternativesResult,
} from '../helpers/profile-mapping.helpers';
import {
  applyAgentConfigsInTransaction,
  applyPresetInTransaction,
  applyPresetWithHelper,
  doesProjectMatchPresetWithHelper,
  type ApplyPresetNameMaps,
  type ApplyPresetResult,
  type PresetAgentConfig,
  type ProjectPreset,
} from '../helpers/project-presets.helpers';
import { getImportErrorMessage } from '../helpers/project-runtime.helpers';
import {
  getTemplateManifestForProjectWithHelper,
  getBundledUpgradeVersionWithHelper,
  getBundledUpgradesForProjectsWithHelper,
} from '../helpers/project-template-manifest.helpers';
import {
  getTemplateContentWithHelper,
  listTemplatesWithHelper,
  slugify,
} from '../helpers/template-file.helpers';
import type { SetupPreviewInput, SetupPreviewResponse } from '../dtos/setup-preview.dto';
import {
  PROJECT_WORKSPACE_CHANGED_EVENT,
  type ProjectWorkspaceChangedEvent,
} from '../events/project-workspace-changed.events';
import { EventsService } from '../../events/services/events.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

const logger = createLogger('ProjectsService');

export interface TemplateInfo {
  id: string;
  fileName: string;
}

export interface CreateFromTemplateInput {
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
  agentOverrides?: PresetAgentConfig[];
  /** Transient Step-1 provider choice metadata. Narrows selection eligibility; not persisted. */
  selectedProviderNames?: string[];
  teamOverrides?: Array<{
    teamName: string;
    allowTeamLeadCreateAgents?: boolean;
    maxMembers?: number;
    maxConcurrentTasks?: number;
    profileSelections?: Array<{
      profileName: string;
      configNames: string[];
    }>;
  }>;
}

export interface ProviderMappingRequired {
  missingProviders: string[];
  familyAlternatives: FamilyAlternative[];
  canImport: boolean;
}

export type ImportProjectInput = ImportProjectInputLike;

@Injectable()
export class ProjectsService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      AgentStorage &
      ProfileProviderConfigStorage &
      ProjectStorage &
      PromptStorage &
      ProviderStorage &
      ScheduledEpicStorage &
      SessionStorage &
      StatusStorage &
      SubscriberStorage &
      WatcherStorage &
      SyncCodecRuntime['storage'] &
      ReplaceImportStorage &
      Pick<
        TransactionalStorage,
        'createProjectShellInTransaction' | 'updateAgentInTransaction' | 'assertProjectDeletable'
      > &
      Pick<VaultEntryStorage, 'listVaultFamilyAccess' | 'setVaultFamilyAccess'> &
      Pick<
        StorageService,
        'countEpicsByStatus' | 'getEpic' | 'listEpics' | 'updateEpic' | 'updateEpicsStatus'
      >,
    private readonly sessions: SessionsService,
    private readonly settings: SettingsService,
    private readonly watchersService: WatchersService,
    private readonly unifiedTemplateService: UnifiedTemplateService,
    private readonly teamsService: TeamsService,
    private readonly provisioning: ProjectProviderProvisioningService,
    private readonly gate: ProjectWriteGate,
    private readonly worktrees: WorktreesService,
    private readonly sessionRemoval: SessionRemovalService,
    private readonly journal: ProjectChangeJournal,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional()
    private readonly templatePipeline?: TemplatePipeline,
    @Optional()
    @Inject(SCHEDULED_EPIC_RUNNER_REFRESH)
    private readonly scheduledEpicRunnerRefresh?: ScheduledEpicRunnerRefresh,
    @Optional()
    @Inject(SNAPSHOT_PROMPT_WRITER)
    private readonly snapshotPromptWriter?: SnapshotPromptWriter,
    @Optional() private readonly eventsService?: EventsService,
    @Optional() private readonly usage?: SessionUsageCoordinator,
  ) {}

  private get presetDeps() {
    return {
      storage: this.storage,
      settings: this.settings,
      teamsService: this.teamsService,
      eventsService: this.eventsService,
    };
  }

  /** Commit the agent writes, then publish `agent.updated` for each agent that changed. */
  private async writeAgentsThenPublish<T extends { updatedAgentIds: Set<string> }>(
    projectId: string,
    write: SynchronousTransactionCallback<T>,
  ): Promise<Omit<T, 'updatedAgentIds'>> {
    const { updatedAgentIds, ...result } = await this.storage.runInSyncTransaction(write);
    await publishAgentsUpdated(this.eventsService, projectId, updatedAgentIds);
    return result;
  }

  async listTemplates(): Promise<TemplateInfo[]> {
    return listTemplatesWithHelper(__dirname);
  }

  async getTemplateContent(templateId: string): Promise<unknown> {
    return getTemplateContentWithHelper(__dirname, templateId);
  }

  async createFromTemplate(input: CreateFromTemplateInput, template?: AcquiredRegistryTemplate) {
    await this.assertSelectedProvidersInstalled(input.selectedProviderNames);
    const result = await createFromTemplateWithHelper(
      input,
      {
        storage: this.storage,
        settings: this.settings,
        unifiedTemplateService: this.unifiedTemplateService,
        computeFamilyAlternatives: (profiles, agents, selectedProviderNames) =>
          this.computeFamilyAlternatives(profiles, agents, selectedProviderNames),
        watchersService: this.watchersService,
        teamsService: this.teamsService,
        scheduledEpicsRefresh: this.scheduledEpicRunnerRefresh,
        computeNextRunAt: getNextRunAt,
        applyPreset: (projectId, presetName, nameMaps, skipTeamNames) =>
          this.writeAgentsThenPublish(projectId, () =>
            applyPresetInTransaction(
              projectId,
              presetName,
              this.presetDeps,
              nameMaps,
              skipTeamNames,
            ),
          ),
        applyAgentConfigs: (projectId, agentConfigs, nameMaps) =>
          this.writeAgentsThenPublish(projectId, () =>
            applyAgentConfigsInTransaction(projectId, agentConfigs, this.storage, nameMaps),
          ),
      },
      template,
    );

    if (result?.success && result.project && !('providerMappingRequired' in result)) {
      const { warnings } = await this.provisioning.provisionProject(
        result.project.id ?? input.projectId ?? '',
      );
      if (warnings.length > 0) {
        (result as Record<string, unknown>).provisioningWarnings = warnings;
      }
    }

    return result;
  }

  async exportProject(projectId: string, opts?: ExportProjectOptions) {
    return exportProjectWithHelper(projectId, opts, {
      storage: this.storage,
      settings: this.settings,
      slugify,
      teamsService: this.teamsService,
    });
  }

  async captureSnapshotEpicAssignments(
    projectId: string,
    agents: Parameters<typeof captureSnapshotEpicAssignments>[1],
  ) {
    return captureSnapshotEpicAssignments(projectId, agents, this.storage);
  }

  async doesProjectMatchPreset(
    projectId: string,
    preset: Pick<ProjectPreset, 'name' | 'agentConfigs' | 'teamConfigs'>,
  ): Promise<boolean> {
    return doesProjectMatchPresetWithHelper(projectId, preset, {
      storage: this.storage,
      teamsService: this.teamsService,
    });
  }

  async applyPreset(
    projectId: string,
    presetName: string,
    nameMaps?: ApplyPresetNameMaps,
  ): Promise<ApplyPresetResult> {
    // Admit before the preset lookup answers NotFound or a validation error.
    this.gate.assertWritable(projectId);
    return applyPresetWithHelper(projectId, presetName, this.presetDeps, nameMaps);
  }

  async importProject(input: ImportProjectInput) {
    if (!input.dryRun) {
      // Admit before the import preflight answers validation errors or readiness failures.
      try {
        this.gate.assertWritable(input.projectId);
      } catch (error) {
        if (input.reportPreMutationFailure) return preMutationFailure(error);
        throw error;
      }
    }
    return importProjectWithHelper(input, {
      usage: this.usage,
      storage: this.storage,
      snapshotPromptWriter: this.snapshotPromptWriter,
      settings: this.settings,
      gate: this.gate,
      templatePipeline: this.templatePipeline,
      watchersService: this.watchersService,
      sessions: this.sessions,
      unifiedTemplateService: this.unifiedTemplateService,
      computeFamilyAlternatives: (templateProfiles, templateAgents, selectedProviderNames) =>
        this.computeFamilyAlternatives(templateProfiles, templateAgents, selectedProviderNames),
      getImportErrorMessage,
      teamsService: this.teamsService,
      journal: this.journal,
      scheduledEpicsRefresh: this.scheduledEpicRunnerRefresh,
      computeNextRunAt: getNextRunAt,
      eventsService: this.eventsService,
      provisionProject: (projectId) => this.provisioning.provisionProject(projectId),
    });
  }

  async updateProject(
    id: string,
    data: UpdateProject,
  ): Promise<{ project: Project; provisioningWarnings: ProvisioningWarning[] }> {
    const before = await this.storage.getProject(id);
    const project = await this.storage.updateProject(id, data);

    if (before && before.workspaceId !== project.workspaceId) {
      const event: ProjectWorkspaceChangedEvent = {
        projectId: id,
        previousWorkspaceId: before.workspaceId,
        workspaceId: project.workspaceId,
      };
      this.eventEmitter?.emit(PROJECT_WORKSPACE_CHANGED_EVENT, event);
    }

    let provisioningWarnings: ProvisioningWarning[] = [];
    if (before && before.rootPath !== project.rootPath) {
      const { warnings } = await this.provisioning.provisionProject(id);
      provisioningWarnings = warnings;
    }

    return { project, provisioningWarnings };
  }

  async deleteProject(id: string, { discardToken }: { discardToken?: string } = {}): Promise<void> {
    this.gate.assertWritable(id);
    const project = await this.storage.getProject(id);
    this.storage.assertProjectDeletable(id);
    assertProjectCheckoutsRemovable(await this.worktrees.inspectProjectCheckouts(id), discardToken);

    await this.gate.withProjectDeletion(id, async () => {
      await this.sessionRemoval.stopForRemoval(id, 'all');
      await this.worktrees.removeProjectCheckouts(id, discardToken);
      await this.storage.deleteProject(id);
      const event = { workspaceId: project.workspaceId };
      if (this.eventsService) {
        this.eventsService.publishHint('epic.relations.invalidated', event);
      } else {
        try {
          this.eventEmitter?.emit('epic.relations.invalidated', event);
        } catch (error) {
          logger.warn(
            { projectId: id, error },
            'Could not notify listeners of changed epic relations',
          );
        }
      }
      try {
        await this.worktrees.removeEmptyProjectWorktreesFolder(id);
      } catch (error) {
        logger.warn(
          { projectId: id, error },
          'Could not remove the empty project worktrees folder',
        );
      }
    });
  }

  async computeFamilyAlternatives(
    templateProfiles: Array<{
      id?: string;
      name: string;
      provider: { name: string };
      familySlug?: string | null;
      providerConfigs?: Array<{ name: string; providerName: string }>;
    }>,
    templateAgents: Array<{
      id?: string;
      name: string;
      profileId?: string;
      providerConfigName?: string | null;
    }>,
    selectedProviderNames?: string[],
  ): Promise<FamilyAlternativesResult> {
    return computeFamilyAlternativesFromStorage(
      this.storage,
      templateProfiles,
      templateAgents,
      undefined,
      selectedProviderNames,
    );
  }

  /**
   * Enforce the transient `selectedProviderNames` choice contract: every selected name must
   * correspond to a locally installed provider (case-insensitive). Unknown names → 400. This is
   * the storage-dependent half of the contract; the request-shape half (non-empty, lowercased) is
   * validated at the controller. No-op when the field is absent.
   */
  private async assertSelectedProvidersInstalled(
    selectedProviderNames: string[] | undefined,
  ): Promise<void> {
    if (!selectedProviderNames) return;
    const installed = await this.storage.listProviders();
    const installedNames = new Set(installed.items.map((p) => p.name.trim().toLowerCase()));
    const unknown = selectedProviderNames.filter(
      (name) => !installedNames.has(name.trim().toLowerCase()),
    );
    if (unknown.length > 0) {
      throw new ValidationError('Unknown provider names in selectedProviderNames', {
        unknownProviders: unknown,
        hint: 'selectedProviderNames must reference locally installed providers.',
      });
    }
  }

  /**
   * Preview a template BEFORE creating/importing anything: resolve content from exactly one of
   * {slug(+version) | templatePath | rawContent}, ExportSchema.parse it (ZodError → 400 with
   * details via the global filter), and enrich with providerSummary + familyAlternatives +
   * per-preset referenced providers + local availability. Additive only; no persistence.
   */
  async setupPreview(input: SetupPreviewInput): Promise<SetupPreviewResponse> {
    const payload = await this.resolveSetupPreviewPayload(input);

    const localProviders = await this.storage.listProviders();
    const availableProviderNames = new Set(
      localProviders.items.map((p) => p.name.trim().toLowerCase()),
    );

    const providerSummary = buildProviderSummary(
      payload.profiles,
      payload.agents,
      availableProviderNames,
    );
    const familyResult = computeFamilyAlternatives(
      payload.profiles,
      payload.agents,
      availableProviderNames,
    );
    const coverage = derivePresetProviderCoverage(
      payload.presets,
      payload.profiles,
      payload.agents,
      availableProviderNames,
    );

    return {
      payload,
      providerSummary,
      familyAlternatives: familyResult.alternatives,
      presetProviderCoverage: coverage.map((c) => ({
        presetName: c.presetName,
        referencedProviders: c.referencedProviders,
        coversAllAgents: c.coversAllAgents,
        coveredAgentNames: Array.from(c.coveredAgentNames).sort(),
        agentResolvedProviders: Object.fromEntries(c.agentResolvedProviders),
      })),
      localAvailability: {
        installedProviders: localProviders.items.map((p) => ({ id: p.id, name: p.name })),
      },
    };
  }

  /** Resolve + ExportSchema.parse the template payload for setup-preview. Throws ZodError on
   * invalid payloads (mapped to 400 with details by the global filter); throws the
   * unified-template-service domain errors (NotFound/Forbidden/Validation) for slug/path issues. */
  private async resolveSetupPreviewPayload(input: SetupPreviewInput): Promise<ExportData> {
    let content: Record<string, unknown>;
    if (input.rawContent !== undefined) {
      content = input.rawContent;
    } else if (input.templatePath) {
      content = this.unifiedTemplateService.getTemplateFromFilePath(input.templatePath)
        .content as Record<string, unknown>;
    } else {
      content = (
        await this.unifiedTemplateService.getTemplate(input.slug!, input.version ?? undefined)
      ).content as Record<string, unknown>;
    }
    return ExportSchema.parse(content) as ExportData;
  }

  async getTemplateManifestForProject(projectId: string): Promise<ManifestData | null> {
    return getTemplateManifestForProjectWithHelper(projectId, {
      settings: this.settings,
      unifiedTemplateService: this.unifiedTemplateService,
    });
  }

  getBundledUpgradeVersion(templateSlug: string, installedVersion: string | null): string | null {
    return getBundledUpgradeVersionWithHelper(
      templateSlug,
      installedVersion,
      this.unifiedTemplateService,
    );
  }

  getBundledUpgradesForProjects(
    projects: Array<{
      projectId: string;
      templateSlug: string | null;
      installedVersion: string | null;
      source: 'bundled' | 'registry' | 'file' | null;
    }>,
  ): Map<string, string | null> {
    return getBundledUpgradesForProjectsWithHelper(projects, this.unifiedTemplateService);
  }
}
