import type Database from 'better-sqlite3';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import { mutateProjectSlice } from '../project-settings-slices';
import type { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { createLogger } from '../../../../common/logging/logger';
import type {
  SettingsDto,
  RegistryConfigDto,
  RegistryTemplateMetadataDto,
} from '../../dtos/settings.dto';

const logger = createLogger('RegistrySettingsDelegate');

const DEFAULT_REGISTRY_URL = 'https://a1-devchain.twitechlab.com';

export interface RegistryDelegateContext {
  sqlite: Database.Database;
  gate?: ProjectWriteGate;
  getSettings: () => SettingsDto;
  updateSettings: (settings: SettingsDto) => Promise<SettingsDto>;
}

export class RegistrySettingsDelegate {
  private readonly txRunner: TransactionRunner;

  constructor(private readonly context: RegistryDelegateContext) {
    this.txRunner = new TransactionRunner(context.sqlite);
  }

  getRegistryConfig(): Required<RegistryConfigDto> {
    const settings = this.context.getSettings();
    const registry = settings.registry ?? {};

    const url = registry.url || process.env.REGISTRY_URL || DEFAULT_REGISTRY_URL;

    return {
      url,
      cacheDir: registry.cacheDir ?? '',
      checkUpdatesOnStartup: registry.checkUpdatesOnStartup ?? true,
    };
  }

  async setRegistryConfig(config: Partial<RegistryConfigDto>): Promise<void> {
    const currentSettings = this.context.getSettings();
    const existingRegistry = currentSettings.registry ?? {};

    await this.context.updateSettings({
      registry: {
        ...existingRegistry,
        ...config,
      },
    });

    logger.info({ config }, 'Registry config updated');
  }

  getProjectTemplateMetadata(projectId: string): RegistryTemplateMetadataDto | null {
    const settings = this.context.getSettings();
    return settings.registryTemplates?.[projectId] ?? null;
  }

  async setProjectTemplateMetadata(
    projectId: string,
    metadata: RegistryTemplateMetadataDto,
  ): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.setProjectTemplateMetadataInTransaction(projectId, metadata),
    );

    logger.info(
      { projectId, templateSlug: metadata.templateSlug, version: metadata.installedVersion },
      'Project template metadata updated',
    );
  }

  setProjectTemplateMetadataInTransaction(
    projectId: string,
    metadata: RegistryTemplateMetadataDto,
  ): void {
    this.mutateTemplateMetadataInTransaction(projectId, () => metadata);
  }

  async clearProjectTemplateMetadata(projectId: string): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.clearProjectTemplateMetadataInTransaction(projectId),
    );

    logger.info({ projectId }, 'Project template metadata cleared');
  }

  clearProjectTemplateMetadataInTransaction(projectId: string): void {
    this.mutateTemplateMetadataInTransaction(projectId, () => undefined);
  }

  getAllTrackedProjects(): Array<{ projectId: string; metadata: RegistryTemplateMetadataDto }> {
    const settings = this.context.getSettings();
    const templates = settings.registryTemplates ?? {};

    return Object.entries(templates).map(([projectId, metadata]) => ({
      projectId,
      metadata,
    }));
  }

  getAllProjectTemplateMetadataMap(): Map<string, RegistryTemplateMetadataDto> {
    const settings = this.context.getSettings();
    const templates = settings.registryTemplates ?? {};
    return new Map(Object.entries(templates));
  }

  async updateLastUpdateCheck(projectId: string): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.mutateTemplateMetadataInTransaction(projectId, (existing) => {
        if (!existing) {
          logger.warn({ projectId }, 'Cannot update lastUpdateCheckAt: project not tracked');
          return existing;
        }
        return { ...existing, lastUpdateCheckAt: new Date().toISOString() };
      }),
    );
  }

  private mutateTemplateMetadataInTransaction(
    projectId: string,
    transform: (
      metadata: RegistryTemplateMetadataDto | undefined,
    ) => RegistryTemplateMetadataDto | undefined,
  ): void {
    this.txRunner.assertActiveOwnership();
    const { sqlite, gate } = this.context;
    gate?.assertWritable(projectId);
    mutateProjectSlice(sqlite, 'registryTemplates', projectId, transform);
  }
}
