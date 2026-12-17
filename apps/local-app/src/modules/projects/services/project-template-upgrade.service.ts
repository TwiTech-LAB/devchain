import { tracksExistRefusal } from '../helpers/project-import';
import { ExportSchema } from '@devchain/shared';
import type { PreservationReview } from '../../../common/project-preservation.contract';
import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { ValidationError, NotFoundError } from '../../../common/errors/error-types';
import type { PromptReferenceValidationFailure } from '../../../common/prompt-references';
import { PROMPT_TRANSFER_POLICY, type PromptTransferCounts } from '../../../common/prompt-transfer';
import { findTemplateOptionNameCollisions } from '../../../common/template-option-names';
import {
  buildActiveSessionReadiness,
  importTargetChanged,
  matchesTemplateIdentity,
  preMutationFailure,
  type ImportEffectWarning,
  type ImportReadiness,
} from '../helpers/project-import';
import type { SnapshotEpicAssignments } from '../helpers/snapshot-epic-assignments';
import type { SetupPreviewResponse } from '../dtos/setup-preview.dto';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import type { CachedTemplate } from '../../registry/services/template-cache.service';
import { UnifiedTemplateService } from '../../registry/services/unified-template.service';
import { SessionsService } from '../../sessions/services/sessions.service';
import { isUnreadableProjectMapError } from '../../settings/local/project-settings-slices';
import { getTemplateProjectSettingsMapKeys } from '../template-codec/codecs/project-settings.codec';
import type { VaultAccessPolicy } from '../template-codec/import-context';
import { SettingsService } from '../../settings/services/settings.service';
import { ProjectsService, type ImportProjectInput } from './projects.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

const logger = createLogger('ProjectTemplateUpgradeService');

const RESTORE_PROJECT_SETTING_KEYS = [
  'projectPresets',
  'registryTemplates',
  'projectActivePresets',
] as const;

interface BackupEntry {
  projectId: string;
  data: unknown;
  epicAssignments: SnapshotEpicAssignments;
  presets: unknown[] | undefined;
  activePreset: string | null;
  createdAt: string;
  metadata: ProjectTemplateMetadata & { installedVersion: string };
}

export interface UpgradeProjectInput
  extends Pick<
    ImportProjectInput,
    | 'selectedProviderNames'
    | 'familyProviderMappings'
    | 'presetName'
    | 'agentOverrides'
    | 'teamOverrides'
    | 'statusMappings'
    | 'preserveTeamSetup'
    | 'expectedDeletedScheduleIds'
    | 'vaultAccess'
  > {
  projectId: string;
  targetVersion: string;
}

export interface UpgradePreviewInput
  extends Pick<
    ImportProjectInput,
    'preserveTeamSetup' | 'selectedProviderNames' | 'familyProviderMappings' | 'vaultAccess'
  > {
  projectId: string;
  targetVersion: string;
}

/**
 * Result of an upgrade operation
 *
 * This structure allows the UI to handle partial success states:
 *
 * - `success=true`: Upgrade succeeded, `newVersion` is set
 * - `success=false, restored=true`: Upgrade failed, auto-restore succeeded
 * - `success=false, restored=false`: Upgrade failed, auto-restore failed, `backupId` provided for manual restore
 * - `success=false, mutationStarted=false`: Upgrade refused before project mutation
 */
export interface UpgradeResult {
  /** Whether the upgrade succeeded */
  success: boolean;
  /** The new version after successful upgrade */
  newVersion?: string;
  /** Error message when upgrade failed */
  error?: string;
  /** Error code when the upgrade is refused before project mutation. */
  code?: string;
  /** True if auto-restore succeeded after upgrade failure */
  restored?: boolean;
  /** Backup ID for manual restore (only when restored=false) */
  backupId?: string;
  /** Exact template prompt outcome on successful upgrade. */
  promptTransfer?: PromptTransferCounts;
  /** False when the upgrade failed before the replace committed. */
  mutationStarted?: false;
  /** Failed effects following a committed replace. */
  warnings?: ImportEffectWarning[];
  vaultAccessSkipped?: 'operator';
  /** Actionable prompt references when a template would skip required prompts. */
  promptReferenceValidation?: PromptReferenceValidationFailure['promptReferenceValidation'];
  /** Structured replace-import readiness details for non-mutating failures. */
  readiness?: ImportReadiness;
  preservationPlan?: PreservationReview;
}

export type UpgradePreviewResult =
  | SetupPreviewResponse
  | Extract<Awaited<ReturnType<ProjectsService['importProject']>>, { dryRun: true }>
  | UpgradeResult;

type ProjectTemplateMetadata = NonNullable<
  ReturnType<SettingsService['getProjectTemplateMetadata']>
>;

type ResolvedUpgradeTarget = {
  metadata: ProjectTemplateMetadata;
  source: 'bundled' | 'registry';
  content: Record<string, unknown>;
  preview: SetupPreviewResponse;
};

type UpgradeTargetResolution =
  | { success: true; target: ResolvedUpgradeTarget }
  | { success: false; result: UpgradeResult };

/**
 * Projects-owned service for upgrading projects to newer template versions
 * Handles backup creation, template application, and rollback
 */
@Injectable()
export class ProjectTemplateUpgradeService implements OnModuleInit, OnModuleDestroy {
  // In-memory backup storage (temporary, cleared on restart)
  private backups = new Map<string, BackupEntry>();

  // Backup expiration time (1 hour)
  private readonly BACKUP_EXPIRATION_MS = 60 * 60 * 1000;

  // Cleanup timer handle
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly projectsService: ProjectsService,
    private readonly registryOrchestration: RegistryOrchestrationService,
    private readonly unifiedTemplateService: UnifiedTemplateService,
    private readonly settingsService: SettingsService,
    private readonly sessionsService: SessionsService,
    private readonly gate: ProjectWriteGate,
  ) {}

  onModuleInit(): void {
    // Cleanup expired backups periodically
    this.cleanupTimer = setInterval(() => this.cleanupExpiredBackups(), 5 * 60 * 1000);
    this.cleanupTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Create a backup of the current project state before upgrade
   *
   * **Error Handling Pattern: HTTP Exceptions**
   *
   * This method throws exceptions for invalid states. When called internally
   * by `upgradeProject()`, exceptions are caught and converted to result objects.
   *
   * @throws {NotFoundError} When project has no template metadata (404)
   * @throws {ValidationError} When project has no installed version (unknown state)
   */
  async createBackup(projectId: string): Promise<string> {
    logger.info({ projectId }, 'Creating backup before upgrade');

    // Get current metadata
    const metadata = this.settingsService.getProjectTemplateMetadata(projectId);
    if (!metadata) {
      throw new NotFoundError('Project template metadata', projectId);
    }

    // Must have installedVersion to know what we're upgrading from
    if (!metadata.installedVersion) {
      throw new ValidationError('Cannot upgrade: project has no installed version', {
        projectId,
        templateSlug: metadata.templateSlug,
      });
    }

    const activePreset = this.settingsService.getProjectActivePreset(projectId);
    const presets = this.settingsService.readStoredProjectPresets(projectId);

    // Export current project state without redacting profile-config env. Provider-level env
    // continues through the exporter's fixed sanitizer.
    const exportData = await this.projectsService.exportProject(projectId, {
      profileConfigEnvTransform: (env) => env ?? null,
    });
    const epicAssignments = await this.projectsService.captureSnapshotEpicAssignments(
      projectId,
      exportData.agents,
    );

    // Generate backup ID
    const backupId = `backup-${projectId}-${Date.now()}`;

    this.backups.set(backupId, {
      projectId,
      data: exportData,
      epicAssignments,
      presets,
      activePreset,
      createdAt: new Date().toISOString(),
      metadata: { ...metadata, installedVersion: metadata.installedVersion },
    });

    logger.info(
      { projectId, backupId, templateSlug: metadata.templateSlug, source: metadata.source },
      'Backup created successfully',
    );

    return backupId;
  }

  /**
   * Resolve and validate the exact target from the project's persisted source metadata.
   * Preview and commit both call this method, so neither can silently switch between registry
   * cache and bundled content for the same requested version.
   */
  private async resolveUpgradeTarget(
    input: Pick<UpgradePreviewInput, 'projectId' | 'targetVersion'>,
  ): Promise<UpgradeTargetResolution> {
    const { projectId, targetVersion } = input;
    const metadata = this.settingsService.getProjectTemplateMetadata(projectId);
    if (!metadata) {
      return this.targetFailure('Project not linked to a template');
    }
    if (!metadata.installedVersion) {
      return this.targetFailure('Cannot upgrade: project has no installed version');
    }
    if (metadata.installedVersion === targetVersion) {
      return this.targetFailure('Project is already at this version');
    }

    const source = metadata.source ?? 'registry';
    if (source === 'file') {
      return this.targetFailure('File-based templates cannot be upgraded');
    }

    let content: Record<string, unknown>;
    if (source === 'bundled') {
      try {
        content = this.unifiedTemplateService.getBundledTemplate(metadata.templateSlug)
          .content as Record<string, unknown>;
      } catch (error) {
        if (error instanceof NotFoundError) {
          return this.targetFailure(`Bundled template "${metadata.templateSlug}" not found`);
        }
        logger.warn(
          { projectId, templateSlug: metadata.templateSlug, targetVersion, error },
          'Bundled upgrade target could not be loaded',
        );
        return this.targetFailure(`Bundled template "${metadata.templateSlug}" is invalid`);
      }
    } else {
      let cached: CachedTemplate | null;
      try {
        cached = await this.registryOrchestration.getOrDownloadTemplate(
          metadata.templateSlug,
          targetVersion,
        );
      } catch (error) {
        logger.warn(
          { projectId, templateSlug: metadata.templateSlug, targetVersion, error },
          'Upgrade target download failed',
        );
        const reason = error instanceof Error ? error.message : String(error);
        return this.targetFailure(
          `Failed to download template "${metadata.templateSlug}" version ${targetVersion}: ${reason}`,
        );
      }
      if (!cached) {
        logger.warn(
          { projectId, templateSlug: metadata.templateSlug, targetVersion },
          'Downloaded upgrade target is missing from the cache',
        );
        return this.targetFailure(
          `Template "${metadata.templateSlug}" version ${targetVersion} could not be read after download`,
        );
      }
      content = cached.content as Record<string, unknown>;
    }

    const manifest = content._manifest as { version?: unknown } | undefined;
    const manifestVersion = typeof manifest?.version === 'string' ? manifest.version : 'unknown';
    if (manifestVersion !== targetVersion) {
      const sourceLabel = source === 'bundled' ? 'Bundled' : 'Cached';
      return this.targetFailure(
        `${sourceLabel} template version is ${manifestVersion}, not ${targetVersion}`,
      );
    }

    try {
      const preview = await this.projectsService.setupPreview({ rawContent: content });
      return {
        success: true,
        target: { metadata, source, content, preview },
      };
    } catch (error) {
      logger.warn(
        { projectId, templateSlug: metadata.templateSlug, targetVersion, error },
        'Upgrade target content failed setup-preview validation',
      );
      return this.targetFailure('Target template content is invalid');
    }
  }

  /** A refusal before the first write for an unreadable map; any other error is rethrown. */
  private unreadableMapsRefusal(error: unknown): UpgradeResult {
    if (!isUnreadableProjectMapError(error)) throw error;
    return { success: false, mutationStarted: false, error: error.message, code: error.code };
  }

  private targetFailure(error: string): UpgradeTargetResolution {
    return {
      success: false,
      result: { success: false, mutationStarted: false, error },
    };
  }

  async previewUpgrade(input: UpgradePreviewInput): Promise<UpgradePreviewResult> {
    const {
      projectId,
      targetVersion,
      preserveTeamSetup,
      selectedProviderNames,
      familyProviderMappings,
      vaultAccess,
    } = input;
    logger.info({ projectId, targetVersion }, 'Resolving project upgrade preview');
    const resolution = await this.resolveUpgradeTarget(input);
    if (!resolution.success) return resolution.result;
    const { preview, content } = resolution.target;
    if (!preserveTeamSetup) return preview;

    const check = await this.projectsService.importProject({
      projectId,
      vaultAccess,
      payload: content,
      dryRun: true,
      preserveTeamSetup,
      selectedProviderNames,
      familyProviderMappings,
    });
    return 'dryRun' in check
      ? check
      : { success: false, mutationStarted: false, error: 'Could not check the preserved roster' };
  }

  /**
   * Upgrade a project to a newer template version
   *
   * This method returns an `UpgradeResult` to preserve recovery details:
   *
   * 1. **Partial success states**: Upgrade can fail but auto-restore can succeed,
   *    requiring rich response payloads (`success`, `restored`, `backupId`)
   * 2. **Recovery context**: On failure, the caller needs `backupId` for manual restore
   * 3. **UI handling**: Frontend dialogs handle specific result shapes, not HTTP errors
   *
   * Compare with `restoreBackup()` which uses HTTP exceptions since it's a
   * simple pass/fail operation without partial states.
   *
   * @see UpgradeResult for the response structure
   */
  async upgradeProject(input: UpgradeProjectInput): Promise<UpgradeResult> {
    const { projectId, targetVersion, vaultAccess } = input;

    logger.info({ projectId, targetVersion }, 'Starting project upgrade');
    // Admit before template downloads and backup creation.
    this.gate.assertWritable(projectId);
    if (this.projectsService.hasTracks(projectId)) return tracksExistRefusal();

    try {
      this.settingsService.assertProjectMapsReadable(RESTORE_PROJECT_SETTING_KEYS);
    } catch (error) {
      return this.unreadableMapsRefusal(error);
    }

    const resolution = await this.resolveUpgradeTarget({ projectId, targetVersion });
    if (!resolution.success) {
      return resolution.result;
    }
    const { metadata, source, content: templateContent } = resolution.target;
    if (
      !matchesTemplateIdentity(this.settingsService.getProjectTemplateMetadata(projectId), metadata)
    ) {
      return importTargetChanged();
    }

    const activeSessions = this.sessionsService
      .getActiveSessionsForProject(projectId)
      .map((session) => ({ id: session.id, agentId: session.agentId }));
    if (activeSessions.length > 0) {
      const readiness = buildActiveSessionReadiness(activeSessions);
      return {
        success: false,
        mutationStarted: false,
        error: readiness.issues[0]?.message ?? 'Active agent sessions block template upgrade',
        readiness,
      };
    }

    // Create backup before upgrade
    let backupId: string;
    try {
      backupId = await this.createBackup(projectId);
    } catch (error) {
      return {
        success: false,
        mutationStarted: false,
        error: `Failed to create backup: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    let committed = false;
    try {
      // Recovery requires a valid snapshot and readable settings maps, including the
      // auto-clean map when the target's statuses make the restore update it.
      const backup = ExportSchema.safeParse(this.backups.get(backupId)?.data);
      if (!backup.success) {
        this.backups.delete(backupId);
        const issue = backup.error.issues[0];
        return {
          success: false,
          mutationStarted: false,
          error: `Failed to create backup: the project snapshot cannot be restored (${issue?.path.join('.') || 'snapshot'}: ${issue?.message ?? 'invalid'})`,
        };
      }
      // A restore can only store a collision if the snapshot declares one. Use the restore
      // import's dry-run to check the final selection and installed configs before any write.
      if (
        backup.data.profiles.some(
          ({ providerConfigs }) =>
            findTemplateOptionNameCollisions(providerConfigs?.map(({ name }) => name) ?? []).length,
        )
      ) {
        const check = await this.projectsService.importProject({
          projectId,
          vaultAccess,
          payload: backup.data,
          dryRun: true,
          reportPreMutationFailure: true,
          promptTransferPolicy: PROMPT_TRANSFER_POLICY.Snapshot,
        });
        const collision =
          'readiness' in check
            ? check.readiness?.issues.find(({ code }) => code === 'ambiguous_profile_options')
            : undefined;
        const failure = collision?.message ?? ('error' in check ? check.error : undefined);
        if (failure) {
          this.backups.delete(backupId);
          return { success: false, mutationStarted: false, error: failure };
        }
      }
      this.settingsService.assertProjectMapsReadable(
        getTemplateProjectSettingsMapKeys(backup.data, {
          mode: 'replace',
          existingStatuses: ExportSchema.safeParse(templateContent).data?.statuses ?? [],
        }),
      );

      const importResult = await this.projectsService.importProject({
        projectId,
        vaultAccess,
        payload: templateContent,
        dryRun: false,
        reportPreMutationFailure: true,
        sidecars: {
          kind: 'upgrade',
          expectedMetadata: metadata,
          installedVersion: targetVersion,
          installedAt: new Date().toISOString(),
          onCommitted: () => {
            committed = true;
          },
        },
        ...(input.selectedProviderNames !== undefined
          ? { selectedProviderNames: input.selectedProviderNames }
          : {}),
        ...(input.familyProviderMappings !== undefined
          ? { familyProviderMappings: input.familyProviderMappings }
          : {}),
        ...(input.presetName !== undefined ? { presetName: input.presetName } : {}),
        ...(input.agentOverrides !== undefined ? { agentOverrides: input.agentOverrides } : {}),
        ...(input.teamOverrides !== undefined ? { teamOverrides: input.teamOverrides } : {}),
        ...(input.statusMappings !== undefined ? { statusMappings: input.statusMappings } : {}),
        ...(input.preserveTeamSetup ? { preserveTeamSetup: input.preserveTeamSetup } : {}),
        ...(input.expectedDeletedScheduleIds !== undefined
          ? { expectedDeletedScheduleIds: input.expectedDeletedScheduleIds }
          : {}),
      });

      if (!('success' in importResult) || !importResult.success) {
        logger.error({ projectId, targetVersion, importResult }, 'Import returned failure status');

        let importError = 'Template import failed';
        if ('error' in importResult && typeof importResult.error === 'string') {
          importError = importResult.error;
        }

        const failure: UpgradeResult = { success: false, error: importError };
        if (!committed) {
          this.backups.delete(backupId);
          failure.mutationStarted = false;
          if ('code' in importResult && importResult.code) {
            failure.code = importResult.code;
          }
        } else {
          failure.backupId = backupId;
        }
        if ('promptReferenceValidation' in importResult) {
          failure.promptReferenceValidation = importResult.promptReferenceValidation;
        }
        if ('readiness' in importResult) {
          failure.readiness = importResult.readiness;
        }
        if (importResult.preservationPlan) {
          failure.preservationPlan = importResult.preservationPlan;
        }
        return failure;
      }

      logger.info(
        {
          projectId,
          source,
          fromVersion: metadata.installedVersion,
          toVersion: targetVersion,
        },
        'Project upgraded successfully',
      );

      const result: UpgradeResult = {
        success: true,
        newVersion: targetVersion,
        ...(importResult.preservationPlan
          ? { preservationPlan: importResult.preservationPlan }
          : {}),
        ...('promptTransfer' in importResult
          ? { promptTransfer: importResult.promptTransfer }
          : {}),
        ...('warnings' in importResult ? { warnings: importResult.warnings } : {}),
        ...(importResult.vaultAccessSkipped && {
          vaultAccessSkipped: importResult.vaultAccessSkipped,
        }),
      };
      this.backups.delete(backupId);
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Upgrade failed';
      logger.error({ projectId, targetVersion, error: errorMessage }, 'Upgrade failed');

      if (!committed) {
        this.backups.delete(backupId);
        return preMutationFailure(error);
      }

      // Attempt auto-restore
      try {
        const { vaultAccessSkipped } = await this.restoreBackup(backupId, vaultAccess);
        logger.info({ projectId, backupId }, 'Auto-restore succeeded after upgrade failure');

        return {
          success: false,
          error: errorMessage,
          restored: true,
          ...(vaultAccessSkipped && { vaultAccessSkipped }),
        };
      } catch (restoreError) {
        const restoreErrorMessage =
          restoreError instanceof Error ? restoreError.message : 'Restore failed';
        logger.error(
          { projectId, backupId, error: restoreErrorMessage },
          'Auto-restore failed after upgrade failure',
        );

        return {
          success: false,
          error: errorMessage,
          restored: false,
          backupId, // Keep for manual restore fallback
        };
      }
    }
  }

  /**
   * Restore the snapshot and its project settings. A failed restore retains the
   * backup so the caller can retry before it expires.
   *
   * @throws {NotFoundError} When backup doesn't exist (404)
   * @throws {ValidationError} When a settings map needed by restore is unreadable (400)
   * @throws {Error} When project import fails (500)
   */
  async restoreBackup(
    backupId: string,
    vaultAccess: VaultAccessPolicy,
  ): Promise<Pick<UpgradeResult, 'warnings' | 'vaultAccessSkipped'>> {
    logger.info({ backupId }, 'Restoring from backup');

    const backup = this.backups.get(backupId);
    if (!backup) {
      throw new NotFoundError('Backup', backupId);
    }

    this.settingsService.assertProjectMapsReadable(RESTORE_PROJECT_SETTING_KEYS);

    const importResult = await this.projectsService.importProject({
      projectId: backup.projectId,
      vaultAccess,
      payload: backup.data,
      dryRun: false,
      promptTransferPolicy: PROMPT_TRANSFER_POLICY.Snapshot,
      snapshotEpicAssignments: backup.epicAssignments,
      sidecars: {
        kind: 'snapshot',
        metadata: backup.metadata,
        presets: backup.presets,
        activePreset: backup.activePreset,
      },
    });
    if (!('success' in importResult) || importResult.success !== true) {
      const detail =
        'error' in importResult && typeof importResult.error === 'string'
          ? `: ${importResult.error}`
          : '';
      throw new Error(`Backup restore import failed${detail}`);
    }

    this.backups.delete(backupId);

    logger.info(
      { backupId, projectId: backup.projectId, restoredVersion: backup.metadata.installedVersion },
      'Backup restored successfully',
    );
    return {
      ...('warnings' in importResult ? { warnings: importResult.warnings } : {}),
      ...(importResult.vaultAccessSkipped && {
        vaultAccessSkipped: importResult.vaultAccessSkipped,
      }),
    };
  }

  /**
   * Get backup info (for UI display)
   */
  getBackupInfo(
    backupId: string,
  ): { projectId: string; createdAt: string; fromVersion: string } | null {
    const backup = this.backups.get(backupId);
    if (!backup) return null;

    return {
      projectId: backup.projectId,
      createdAt: backup.createdAt,
      fromVersion: backup.metadata.installedVersion,
    };
  }

  /**
   * List active backups for a project
   */
  getProjectBackups(projectId: string): Array<{ backupId: string; createdAt: string }> {
    const backups: Array<{ backupId: string; createdAt: string }> = [];

    for (const [backupId, backup] of this.backups.entries()) {
      if (backup.projectId === projectId) {
        backups.push({
          backupId,
          createdAt: backup.createdAt,
        });
      }
    }

    return backups;
  }

  /**
   * Cleanup expired backups
   */
  private cleanupExpiredBackups(): void {
    const now = Date.now();
    let cleaned = 0;

    for (const [backupId, backup] of this.backups.entries()) {
      const backupTime = new Date(backup.createdAt).getTime();
      if (now - backupTime > this.BACKUP_EXPIRATION_MS) {
        this.backups.delete(backupId);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      logger.debug({ cleaned }, 'Cleaned up expired backups');
    }
  }
}
