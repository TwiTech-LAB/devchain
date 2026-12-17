import { operatorProjectFilter } from '../../../common/http/operator-request';
import { Controller, Get, Post, Param, Query, Inject } from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';
import { RegistryClientService } from '../services/registry-client.service';
import { TemplateCacheService } from '../services/template-cache.service';
import { RegistryOrchestrationService } from '../services/registry-orchestration.service';
import { SettingsService } from '../../settings/services/settings.service';
import { STORAGE_SERVICE, type ProjectStorage } from '../../storage/interfaces/storage.interface';
import {
  TemplateListResponse,
  TemplateDetailResponse,
  ListTemplatesQuery,
} from '../interfaces/registry.interface';

const registryQueryText = z.union([z.string(), z.array(z.string())]).optional();
const RegistryTemplatesWireQuerySchema = z.object({
  search: registryQueryText,
  category: registryQueryText,
  tags: z.string().optional(),
  page: registryQueryText,
  limit: registryQueryText,
  sort: registryQueryText,
  order: registryQueryText,
});

@ApiTags('registry')
@Controller('api/registry')
export class RegistryController {
  constructor(
    private readonly registryClient: RegistryClientService,
    private readonly cacheService: TemplateCacheService,
    private readonly orchestrationService: RegistryOrchestrationService,
    private readonly settingsService: SettingsService,
    @Inject(STORAGE_SERVICE) private readonly storageService: ProjectStorage,
  ) {}

  @Get('status')
  @ApiContract({
    id: 'registry.get-status',
    summary: 'Check whether home can reach the configured template registry.',
    effect: 'read',
    routing: 'home',
    secrets: { response: ['url'] },
  })
  @ApiOperation({ summary: 'Check registry availability' })
  @ApiResponse({ status: 200, description: 'Registry status' })
  async getStatus(): Promise<{ available: boolean; url: string }> {
    const available = await this.registryClient.isAvailable();
    return {
      available,
      url: this.registryClient.getRegistryUrl(),
    };
  }

  @Get('templates')
  @ApiContract({
    id: 'registry.list-templates',
    summary:
      'Search and paginate templates in the registry. Send multiple tags as a comma-separated string.',
    effect: 'read',
    routing: 'home',
    query: RegistryTemplatesWireQuerySchema,
    secrets: { response: ['message'] },
  })
  @ApiOperation({ summary: 'List templates from registry' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'tags', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'sort', required: false })
  @ApiQuery({ name: 'order', required: false })
  @ApiResponse({ status: 200, description: 'List of templates' })
  async listTemplates(
    @Query('search') search?: string,
    @Query('category') category?: string,
    @Query('tags') tags?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sort') sort?: 'name' | 'downloads' | 'updated',
    @Query('order') order?: 'asc' | 'desc',
  ): Promise<TemplateListResponse> {
    const query: ListTemplatesQuery = {};

    if (search) query.search = search;
    if (category) query.category = category;
    if (tags) query.tags = tags.split(',').map((t) => t.trim());
    if (page) query.page = parseInt(page, 10);
    if (limit) query.limit = parseInt(limit, 10);
    if (sort) query.sort = sort;
    if (order) query.order = order;

    return this.registryClient.listTemplates(query);
  }

  @Get('templates/:slug')
  @ApiContract({
    id: 'registry.get-template',
    summary: 'Get registry metadata and published versions for a template slug.',
    effect: 'read',
    routing: 'home',
    secrets: { response: ['message'] },
  })
  @ApiOperation({ summary: 'Get template details' })
  @ApiResponse({ status: 200, description: 'Template details' })
  @ApiResponse({ status: 404, description: 'Template not found' })
  async getTemplate(@Param('slug') slug: string): Promise<TemplateDetailResponse | null> {
    return this.registryClient.getTemplate(slug);
  }

  @Get('cache')
  @ApiContract({
    id: 'registry.list-cached-templates',
    summary: 'List the cached template versions and total cache size on home.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Get cached templates info' })
  @ApiResponse({ status: 200, description: 'Cached templates list' })
  async getCacheInfo() {
    const cached = this.cacheService.listCached();
    const size = await this.cacheService.getCacheSize();

    return {
      templates: cached,
      totalSize: size,
      cacheDir: this.cacheService.getCacheDir(),
    };
  }

  @Get('cache/:slug/:version')
  @ApiContract({
    id: 'registry.get-cache-entry',
    summary: 'Check whether a template version is cached on home and read its cache metadata.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Check if template version is cached' })
  @ApiResponse({ status: 200, description: 'Cache status' })
  async checkCached(@Param('slug') slug: string, @Param('version') version: string) {
    const isCached = this.cacheService.isCached(slug, version);
    const template = isCached ? await this.cacheService.getTemplate(slug, version) : null;

    return {
      isCached,
      metadata: template?.metadata ?? null,
    };
  }

  @Post('download/:slug/:version')
  @ApiContract({
    id: 'registry.download-template',
    summary: 'Download a registry template version into the home cache.',
    effect: 'write',
    routing: 'home',
    secrets: { response: ['message', 'details.expected'] },
  })
  @ApiOperation({ summary: 'Download and cache a template version' })
  @ApiResponse({ status: 200, description: 'Download result' })
  @ApiResponse({ status: 404, description: 'Template not found' })
  async downloadTemplate(@Param('slug') slug: string, @Param('version') version: string) {
    const result = await this.orchestrationService.downloadToCache(slug, version);

    if (result.cached) {
      return { success: true, cached: true, message: 'Already cached' };
    }

    return {
      success: true,
      cached: false,
      checksum: result.checksum,
      size: result.size,
    };
  }

  @Get('projects/:slug')
  @ApiContract({
    id: 'registry.list-template-projects',
    summary: 'List home projects tracked against a template slug and their installed versions.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Get projects using a template' })
  @ApiResponse({ status: 200, description: 'Projects using template' })
  async getProjectsUsingTemplate(@Param('slug') slug: string) {
    const trackedProjects = this.settingsService.getAllTrackedProjects();

    // Filter projects using this template
    const allowed = operatorProjectFilter('registry.list-template-projects');
    const filteredProjects = trackedProjects.filter(
      (p) => p.metadata.templateSlug === slug && (!allowed || allowed.has(p.projectId)),
    );

    // Batch fetch all projects to avoid N+1 queries
    const projectIds = filteredProjects.map((p) => p.projectId);
    const projectNameMap = new Map<string, string>();

    if (projectIds.length > 0) {
      // Fetch all projects in one query and build a lookup map
      const { items: allProjects } = await this.storageService.listProjects({
        limit: 1000,
        ...(allowed && { projectIds }),
      });
      for (const project of allProjects) {
        if (projectIds.includes(project.id)) {
          projectNameMap.set(project.id, project.name);
        }
      }
    }

    // Map to response format using the preloaded names
    const projectsUsingTemplate = filteredProjects.map((p) => ({
      projectId: p.projectId,
      projectName: projectNameMap.get(p.projectId) ?? null,
      installedVersion: p.metadata.installedVersion,
      installedAt: p.metadata.installedAt,
      lastUpdateCheckAt: p.metadata.lastUpdateCheckAt,
    }));

    return { projects: projectsUsingTemplate };
  }

  @Get('cache/:slug/versions')
  @ApiContract({
    id: 'registry.list-cached-versions',
    summary: 'List every cached version of one template and identify the latest cached version.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Get all cached versions for a template' })
  @ApiResponse({ status: 200, description: 'Cached versions list' })
  async getCachedVersions(@Param('slug') slug: string) {
    const allCached = this.cacheService.listCached();
    const templateCache = allCached.find((t) => t.slug === slug);

    return {
      slug,
      versions: templateCache?.versions || [],
      latestCached: templateCache?.latestCached || null,
    };
  }

  @Post('check-updates/:projectId')
  @ApiContract({
    id: 'registry.check-project-updates',
    summary: 'Check for a newer version of the project template and record the time of the check.',
    effect: 'write',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Check for available updates for a project' })
  @ApiResponse({ status: 200, description: 'Update check result' })
  async checkForUpdates(@Param('projectId') projectId: string) {
    const result = await this.orchestrationService.checkForUpdates(projectId);
    if (!result) {
      return {
        projectId,
        linked: false,
        hasUpdate: false,
        message: 'Project is not linked to a registry template',
      };
    }
    return {
      projectId,
      linked: true,
      ...result,
    };
  }

  @Get('update-status')
  @ApiContract({
    id: 'registry.get-update-status',
    summary: 'Read the results of the template update check performed at startup.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Get startup registry update check status' })
  @ApiResponse({ status: 200, description: 'Startup registry update check status' })
  getUpdateStatus() {
    const status = this.orchestrationService.getUpdateStatus();
    return {
      state: status.state,
      results: status.results.map((result) => ({
        projectId: result.projectId,
        templateSlug:
          this.settingsService.getProjectTemplateMetadata(result.projectId)?.templateSlug ?? null,
        hasUpdate: result.hasUpdate,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        changelog: result.changelog,
      })),
    };
  }
}
