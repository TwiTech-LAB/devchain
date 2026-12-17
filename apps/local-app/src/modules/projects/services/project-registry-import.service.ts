import { BadRequestException, Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import type { PromptTransferCounts } from '../../../common/prompt-transfer';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import type { VaultAccessPolicy } from '../template-codec/import-context';
import { ProjectsService } from './projects.service';

const logger = createLogger('ProjectRegistryImportService');

export interface CreateFromRegistryInput {
  slug: string;
  version: string;
  projectName: string;
  projectDescription?: string;
  rootPath: string;
  workspaceId?: string;
  vaultAccess: VaultAccessPolicy;
}

export interface CreateFromRegistryResult {
  project: {
    id: string;
    name: string;
    rootPath: string;
    workspaceId: string;
  };
  fromRegistry: true;
  templateSlug: string;
  templateVersion: string;
  imported: {
    prompts: number;
    profiles: number;
    agents: number;
    statuses: number;
  };
  promptTransfer: PromptTransferCounts;
  vaultAccessSkipped?: 'operator';
}

/**
 * Projects-owned workflow for creating a project from a Registry template.
 */
@Injectable()
export class ProjectRegistryImportService {
  constructor(
    private readonly registryOrchestration: RegistryOrchestrationService,
    private readonly projectsService: ProjectsService,
  ) {}

  async createProjectFromRegistry(
    input: CreateFromRegistryInput,
  ): Promise<CreateFromRegistryResult> {
    const { slug, version, projectName, projectDescription, rootPath, workspaceId, vaultAccess } =
      input;

    logger.info({ slug, version, projectName, rootPath }, 'Creating project from registry');

    const cached = await this.registryOrchestration.getOrDownloadTemplate(slug, version);
    if (!cached) {
      throw new BadRequestException({
        message: 'Template not found in cache after download',
        slug,
        version,
      });
    }

    const result = await this.projectsService.createFromTemplate(
      { name: projectName, description: projectDescription, rootPath, workspaceId, vaultAccess },
      { content: cached.content, slug, version, source: 'registry' },
    );
    if (!result.success) {
      if (!('providerMappingRequired' in result)) {
        throw new BadRequestException(result.error);
      }
      const { canImport, familyAlternatives } = result.providerMappingRequired;
      if (!canImport) {
        const hints = familyAlternatives
          .filter((family) => !family.hasAlternatives)
          .map(({ familySlug, installableProviders }) =>
            installableProviders?.length
              ? `Install a provider for ${familySlug}: ${installableProviders.join(', ')}.`
              : `No installed provider is available for ${familySlug}.`,
          );
        throw new BadRequestException(hints.join(' '));
      }
      const families = familyAlternatives
        .filter((family) => !family.defaultProviderAvailable && family.hasAlternatives)
        .map((family) => family.familySlug);
      throw new BadRequestException(
        `Choose a provider for ${families.join(', ')} in the create wizard on the Projects page.`,
      );
    }

    const { project, imported, promptTransfer, vaultAccessSkipped } = result;
    logger.info({ projectId: project.id, slug, version }, 'Project created from registry template');

    return {
      project: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
        workspaceId: project.workspaceId,
      },
      fromRegistry: true,
      templateSlug: slug,
      templateVersion: version,
      imported: {
        prompts: imported.prompts,
        profiles: imported.profiles,
        agents: imported.agents,
        statuses: imported.statuses,
      },
      promptTransfer,
      ...(vaultAccessSkipped && { vaultAccessSkipped }),
    };
  }
}
