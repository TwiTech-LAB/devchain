import {
  hasWaitPermit,
  isOperatorRequest,
  operatorExecution,
} from '../../../common/http/operator-request';
import {
  Controller,
  Get,
  Header,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Req,
  Res,
  Inject,
  HttpCode,
  HttpStatus,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { exportSecretPaths, templateSecretPaths } from '../../../common/http/template-secret-paths';
import type { VaultAccessPolicy } from '../template-codec/import-context';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  StorageService,
  STORAGE_SERVICE,
  type AgentProfileStorage,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
  type RemoteStorage,
  type StatusStorage,
} from '../../storage/interfaces/storage.interface';
import { UpdateProject, Project } from '../../storage/models/domain.models';
import { z } from 'zod';
import { ExportSchema, presetNameKey, PresetTeamConfigsSchema } from '@devchain/shared';
import { createLogger } from '../../../common/logging/logger';
import { PresetNameConflictError, PresetNotFoundError } from '../../../common/errors/error-types';
import { SCHEDULE_DELETIONS_CHANGED } from '../../../common/project-replace.contract';
import {
  SLUG_PATTERN,
  SEMVER_PATTERN,
  VALIDATION_MESSAGES,
} from '../../../common/validation/template-validation';
import { ProjectsService, type ImportProjectInput } from '../services/projects.service';
import { SettingsService } from '../../settings/services/settings.service';
import {
  PresetInputSchema,
  RegistryTemplateMetadataDto,
  TemplatePresetAgentConfigSchema,
} from '../../settings/dtos/settings.dto';
import { ExportWithOverridesSchema } from '../dtos/export.dto';
import {
  mixesPreserveTeamSetup,
  PRESERVE_SETUP_EXCLUSIVE_MESSAGE,
  PreserveTeamSetupSchema,
} from '../dtos/preserve-team-setup.schema';
import {
  CreateProjectFromRegistryDto,
  RestoreTemplateBackupDto,
  TemplateBackupResponse,
  UpgradeTemplateDto,
} from '../dtos/template-upgrade.dto';
import { ProjectRegistryImportService } from '../services/project-registry-import.service';
import {
  ProjectProgressService,
  routedProjectRemotes,
  toTemplateMetadata,
  type ProjectProgress,
  type ProjectProgressContext,
  type ProjectProgressPage,
  type ProjectTemplateMetadata,
} from '../services/project-progress.service';
import {
  MAX_WAIT_MS,
  ProjectChangesWaitService,
  type ProjectChangesWaitResult,
} from '../services/project-changes-wait.service';
import { MAX_GROUPS } from '../../project-changes/project-changes-read.service';
import { TrackQuerySchema } from '../../storage/models/track-query';
import { ProjectTemplateUpgradeService } from '../services/project-template-upgrade.service';
import type { ProjectPresetsResponse } from '../dtos/project-presets.dto';

const logger = createLogger('ProjectsController');
const WorkspaceIdSchema = z.string().uuid();
const ProgressPageIntegerSchema = z
  .union([z.string().regex(/^\d+$/), z.number().int().safe().nonnegative()])
  .transform(Number)
  .pipe(z.number().int().safe().nonnegative());

const DeleteProjectQuerySchema = z.object({ discardToken: z.string().optional() });

const ProjectProgressQuerySchema = z.object({
  reportsAfter: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe('Previous agentReports.nextCursor for this project.'),
  limit: ProgressPageIntegerSchema.optional().describe(
    'Recent epic limit. Default 20, capped at 50.',
  ),
});

// Strict, so that a field which is not supported is refused and not ignored.
const ProjectChangesQuerySchema = z
  .object({
    after: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe('Previous cursor for this project and track filter. Omit it to start.'),
    track: TrackQuerySchema.describe('main, all (default) or a track ID, also of a removed track.'),
    limit: z
      .union([z.string().regex(/^\d+$/), z.number().int().min(1).max(MAX_GROUPS)])
      .transform(Number)
      .pipe(z.number().int().min(1).max(MAX_GROUPS))
      .optional()
      .describe(`Group limit. Default and cap are ${MAX_GROUPS}.`),
    range: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe('Handle of an epic_bulk group. Returns its epic IDs and ignores the other fields.'),
    waitMs: z
      .union([z.string().regex(/^\d+$/), z.number().int().min(0)])
      .transform((value) => Math.min(Number(value), MAX_WAIT_MS))
      .optional()
      .describe(
        `Hold the read open until a change arrives, at most this many milliseconds. Default 0, limited to ${MAX_WAIT_MS}. A result with waited false was not held: wait retryAfterMs before the next read.`,
      ),
  })
  .strict();

const ProjectProgressListQuerySchema = z.object({
  workspaceId: WorkspaceIdSchema.optional(),
  limit: ProgressPageIntegerSchema.optional().describe(
    'Project page size. Default and cap are 100.',
  ),
  offset: ProgressPageIntegerSchema.optional().describe('Project offset. Default 0.'),
});

/** Project with template metadata */
interface ProjectWithMetadata extends Project {
  templateMetadata: ProjectTemplateMetadata | null;
  isConfigurable?: boolean;
  /** Available bundled upgrade version, or null if no upgrade available */
  bundledUpgradeAvailable?: string | null;
}

const CreateProjectSchema = z.object({
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  rootPath: z.string().min(1),
  isTemplate: z.boolean().optional(),
  workspaceId: WorkspaceIdSchema.optional(),
});

const UpdateProjectSchema = CreateProjectSchema.partial();

const RestoreTemplateBackupRequestSchema = z.object({
  backupId: z
    .string()
    .min(1, 'backupId is required')
    .regex(/^backup-/, 'Invalid backup ID format'),
});

const CreateProjectFromRegistryRequestSchema = z.object({
  slug: z
    .string()
    .min(1, 'Template slug is required')
    .regex(SLUG_PATTERN, VALIDATION_MESSAGES.INVALID_SLUG),
  version: z.string().regex(SEMVER_PATTERN, VALIDATION_MESSAGES.INVALID_VERSION),
  projectName: z.string().min(1, 'Project name is required'),
  projectDescription: z.preprocess(normalizeOptionalStringField, z.string().min(1).optional()),
  rootPath: z.string().min(1, 'Root path is required'),
  workspaceId: WorkspaceIdSchema.optional(),
});

/**
 * Schema for familyProviderMappings: familySlug → providerName
 * - Keys (familySlug) must be non-empty strings
 * - Values (providerName) must be non-empty strings
 */
const FamilyProviderMappingsSchema = z.record(z.string().min(1), z.string().min(1)).optional();

/**
 * Normalize familyProviderMappings values to lowercase for consistent matching.
 * Returns undefined if input is undefined.
 */
function normalizeFamilyProviderMappings(
  mappings: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!mappings) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(mappings)) {
    normalized[key.trim().toLowerCase()] = value.trim().toLowerCase();
  }
  return normalized;
}

/**
 * Transient provider choice metadata (Step-1 wizard). Non-empty when present; each entry a non-empty
 * string. Unknown-provider rejection is enforced in the service (needs installed-provider storage).
 */
const SelectedProviderNamesSchema = z.array(z.string().min(1)).min(1).optional();

const TeamOverrideSchema = z
  .object({
    teamName: z.string().min(1),
    allowTeamLeadCreateAgents: z.boolean().optional(),
    maxMembers: z.number().int().min(2).max(10).optional(),
    maxConcurrentTasks: z.number().int().min(1).max(10).optional(),
    profileNames: z.array(z.string().min(1)).optional(),
    profileSelections: z
      .array(
        z.object({
          profileName: z.string().min(1),
          configNames: z.array(z.string().min(1)),
        }),
      )
      .optional(),
  })
  .strict();

const TeamOverridesSchema = z
  .array(TeamOverrideSchema)
  .refine((arr) => new Set(arr.map((item) => item.teamName.toLowerCase())).size === arr.length, {
    message: 'Duplicate teamName in teamOverrides',
  })
  .optional();

const StatusMappingsSchema = z.record(z.string().min(1), z.string().min(1)).optional();
const ExpectedDeletedScheduleIdsSchema = z.array(z.string().min(1)).optional();

const PRESET_OR_OVERRIDES = {
  predicate: ({ presetName, agentOverrides }: { presetName?: string; agentOverrides?: unknown }) =>
    !(presetName && agentOverrides),
  issue: {
    message: 'Provide either presetName or agentOverrides, but not both',
    path: ['agentOverrides'],
  },
};

const UpgradeTemplateRequestSchema = z
  .object({
    targetVersion: z.string().regex(SEMVER_PATTERN, VALIDATION_MESSAGES.INVALID_VERSION),
    selectedProviderNames: SelectedProviderNamesSchema,
    familyProviderMappings: FamilyProviderMappingsSchema,
    presetName: z.string().min(1).optional(),
    agentOverrides: z.array(TemplatePresetAgentConfigSchema).optional(),
    teamOverrides: TeamOverridesSchema,
    statusMappings: StatusMappingsSchema,
    preserveTeamSetup: PreserveTeamSetupSchema.optional(),
    expectedDeletedScheduleIds: ExpectedDeletedScheduleIdsSchema,
  })
  .refine(PRESET_OR_OVERRIDES.predicate, PRESET_OR_OVERRIDES.issue)
  .refine((data) => !mixesPreserveTeamSetup(data), {
    message: PRESERVE_SETUP_EXCLUSIVE_MESSAGE,
    path: ['preserveTeamSetup'],
  });

// Accept exactly one of {slug(+version) | templatePath | rawContent}. rawContent is
// ExportSchema.parse-validated in the service; request-shape ZodErrors and parse
// ZodErrors both surface as 400 with details via the global exception filter.
const SetupPreviewSchema = z
  .object({
    slug: z.preprocess(
      normalizeOptionalStringField,
      z.string().min(1).regex(SLUG_PATTERN, VALIDATION_MESSAGES.INVALID_SLUG).optional(),
    ),
    version: z
      .string()
      .regex(SEMVER_PATTERN, VALIDATION_MESSAGES.INVALID_VERSION)
      .nullable()
      .optional(),
    templatePath: z.preprocess(normalizeOptionalStringField, z.string().min(1).optional()),
    rawContent: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (data) => {
      const sources = [!!data.slug, !!data.templatePath, !!data.rawContent].filter(Boolean);
      return sources.length === 1;
    },
    { message: 'Provide exactly one of slug, templatePath, or rawContent' },
  )
  .refine((data) => !(data.version && (data.templatePath || data.rawContent)), {
    message: 'version can only be specified together with slug',
    path: ['version'],
  });

// Support slug/templateId (registry/bundled) OR templatePath (file-based)
const CreateFromTemplateSchema = z
  .object({
    name: z.string().min(1, 'Project name is required'),
    description: z.string().nullable().optional(),
    rootPath: z.string().min(1, 'Root path is required'),
    projectId: z.string().uuid().optional(),
    workspaceId: WorkspaceIdSchema.optional(),
    slug: z.preprocess(
      normalizeOptionalStringField,
      z.string().min(1).regex(SLUG_PATTERN, VALIDATION_MESSAGES.INVALID_SLUG).optional(),
    ),
    version: z
      .string()
      .regex(SEMVER_PATTERN, VALIDATION_MESSAGES.INVALID_VERSION)
      .nullable()
      .optional(),
    templateId: z.preprocess(
      normalizeOptionalStringField,
      z.string().min(1).regex(SLUG_PATTERN, VALIDATION_MESSAGES.INVALID_SLUG).optional(),
    ), // Legacy: alias for slug
    templatePath: z.preprocess(normalizeOptionalStringField, z.string().min(1).optional()), // File-based template path
    familyProviderMappings: FamilyProviderMappingsSchema,
    presetName: z.string().min(1).optional(),
    // Per-agent config overrides (wizard/API). Exactly TemplatePresetAgentConfigSchema;
    // mutually exclusive with presetName (refine below). Stripped from the template payload.
    agentOverrides: z.array(TemplatePresetAgentConfigSchema).optional(),
    // Transient provider choice metadata (Step-1 wizard). Non-empty when present.
    selectedProviderNames: SelectedProviderNamesSchema,
    teamOverrides: TeamOverridesSchema,
  })
  .refine(
    (data) => {
      const hasSlugOrTemplateId = !!(data.slug || data.templateId);
      const hasTemplatePath = !!data.templatePath;
      // XOR: exactly one of (slug/templateId) or templatePath must be provided
      return hasSlugOrTemplateId !== hasTemplatePath;
    },
    {
      message: 'Provide either (slug or templateId) OR templatePath, but not both or neither',
    },
  )
  .refine(
    (data) => {
      // Reject version when templatePath is provided
      if (data.templatePath && data.version) {
        return false;
      }
      return true;
    },
    {
      message: 'version cannot be specified when using templatePath',
      path: ['version'],
    },
  )
  .refine(PRESET_OR_OVERRIDES.predicate, PRESET_OR_OVERRIDES.issue);

const ApplyPresetSchema = z.object({
  presetName: z.string().min(1, 'Preset name is required'),
});

const UpdatePresetSchema = z
  .object({
    presetName: z.string().min(1, 'Preset name is required'),
    updates: z
      .object({
        name: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
        agentConfigs: z.array(TemplatePresetAgentConfigSchema).optional(),
        teamConfigs: PresetTeamConfigsSchema.optional(),
      })
      .strict(),
  })
  .strict();

const DeletePresetSchema = z
  .object({
    presetName: z.string().min(1, 'Preset name is required'),
  })
  .strict();

const ImportProjectControlsSchema = z.object({
  statusMappings: StatusMappingsSchema,
  familyProviderMappings: FamilyProviderMappingsSchema,
  teamOverrides: TeamOverridesSchema,
  presetName: z.string().min(1).optional(),
  agentOverrides: z.array(TemplatePresetAgentConfigSchema).optional(),
  selectedProviderNames: SelectedProviderNamesSchema,
  preserveTeamSetup: PreserveTeamSetupSchema.optional(),
  expectedDeletedScheduleIds: ExpectedDeletedScheduleIdsSchema,
});

const ImportProjectWireSchema = ExportSchema.innerType()
  .extend(ImportProjectControlsSchema.shape)
  .refine(PRESET_OR_OVERRIDES.predicate, PRESET_OR_OVERRIDES.issue)
  .refine((data) => !mixesPreserveTeamSetup(data), {
    message: PRESERVE_SETUP_EXCLUSIVE_MESSAGE,
    path: ['preserveTeamSetup'],
  })
  .nullish();

const previewSecretPaths = templateSecretPaths.map((path) => `payload.${path}`);

/** An operator call keeps the Vault access of the project; a person changes it in the UI. */
function vaultAccessPolicy(request: FastifyRequest | undefined): VaultAccessPolicy {
  return isOperatorRequest(request) ? 'preserve' : 'apply';
}

/** The `dryRun` query rule of the import route. Its declared effect and its handler share it. */
function isDryRunQuery(value: unknown): boolean {
  return String(value ?? '').toLowerCase() === 'true';
}

/**
 * Case-normalize + dedupe selectedProviderNames (lowercased, like familyProviderMappings values).
 * Returns undefined when absent so the downstream "field absent" path stays byte-identical.
 */
function normalizeSelectedProviderNames(names: string[] | undefined): string[] | undefined {
  if (!names) return undefined;
  return Array.from(new Set(names.map((name) => name.trim().toLowerCase())));
}

/**
 * Normalize optional string fields from request bodies.
 * - trims surrounding whitespace
 * - converts empty strings and null to undefined
 */
function normalizeOptionalStringField(value: unknown): unknown {
  if (value === null) return undefined;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseRequestBody<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const errors = result.error.errors
      .map((error) => `${error.path.join('.')}: ${error.message}`)
      .join('; ');
    throw new BadRequestException(`${message}: ${errors}`);
  }
  return result.data;
}

@Controller('api/projects')
export class ProjectsController {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentProfileStorage &
      AgentStorage &
      ProfileProviderConfigStorage &
      ProjectStorage &
      StatusStorage &
      Pick<RemoteStorage, 'listRemoteProjectBindings' | 'listRemoteRegistrationIdentities'> &
      Pick<StorageService, 'listEpics'>,
    private readonly projects: ProjectsService,
    private readonly settings: SettingsService,
    private readonly templateUpgrade: ProjectTemplateUpgradeService,
    private readonly registryImport: ProjectRegistryImportService,
    private readonly progress: ProjectProgressService,
    private readonly changes: ProjectChangesWaitService,
  ) {}

  /**
   * Get template metadata for a project
   */
  private getTemplateMetadata(projectId: string): ProjectTemplateMetadata | null {
    return toTemplateMetadata(this.settings.getProjectTemplateMetadata(projectId));
  }

  /**
   * Enrich project with template metadata
   */
  private enrichProject(project: Project): ProjectWithMetadata {
    return {
      ...project,
      templateMetadata: this.getTemplateMetadata(project.id),
    };
  }

  /**
   * Enrich project with template metadata from pre-loaded map (avoids N+1 queries)
   */
  private enrichProjectWithMap(
    project: Project,
    metadataMap: Map<string, RegistryTemplateMetadataDto>,
  ): ProjectWithMetadata {
    return {
      ...project,
      templateMetadata: toTemplateMetadata(metadataMap.get(project.id)),
    };
  }

  @Get()
  @ApiContract({
    id: 'projects.list',
    summary: 'List projects, their template metadata, and the owning VM for each project.',
    effect: 'read',
    routing: 'instance',
    query: z.object({
      limit: z.string().optional(),
      offset: z.string().optional(),
      workspaceId: WorkspaceIdSchema.optional(),
    }),
  })
  async listProjects(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('workspaceId') workspaceId?: string,
  ) {
    logger.info('GET /api/projects');
    const resolvedWorkspaceId =
      workspaceId === undefined ? undefined : WorkspaceIdSchema.parse(workspaceId);
    const scope = operatorExecution('projects.list');
    const result = await this.storage.listProjects({
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
      ...(scope?.filter
        ? { projectIds: scope.filter.projectIds }
        : resolvedWorkspaceId
          ? { workspaceId: resolvedWorkspaceId }
          : {}),
    });
    const projects = result.items;
    const total = result.total;
    const resolvedLimit = result.limit;
    const resolvedOffset = result.offset;

    // Batch-load all template metadata in one query (avoids N+1)
    const metadataMap = this.settings.getAllProjectTemplateMetadataMap();

    // Batch-load all profiles and configs to compute isConfigurable (avoids N+1)
    const [allProfiles, allConfigs, bindings, remotes] = await Promise.all([
      this.storage.listAgentProfiles({ limit: 10000 }),
      this.storage.listAllProfileProviderConfigs(),
      this.storage.listRemoteProjectBindings(),
      this.storage.listRemoteRegistrationIdentities(),
    ]);
    const configurableProjects = this.computeConfigurableProjects(allProfiles.items, allConfigs);
    const remoteByProject = routedProjectRemotes(bindings, remotes);

    // Batch-check bundled upgrades for all projects
    const projectsForUpgradeCheck = projects.map((project) => {
      const metadata = metadataMap.get(project.id);
      return {
        projectId: project.id,
        templateSlug: metadata?.templateSlug ?? null,
        installedVersion: metadata?.installedVersion ?? null,
        source: metadata?.source ?? null,
      };
    });
    const bundledUpgrades = this.projects.getBundledUpgradesForProjects(projectsForUpgradeCheck);

    return {
      total,
      limit: resolvedLimit,
      offset: resolvedOffset,
      items: projects.map((project) => ({
        ...this.enrichProjectWithMap(project, metadataMap),
        ...(scope && { workspaceId: scope.workspaceByProject.get(project.id) }),
        isConfigurable: configurableProjects.has(project.id),
        bundledUpgradeAvailable: bundledUpgrades.get(project.id) ?? null,
        remote: remoteByProject.get(project.id) ?? null,
      })),
    };
  }

  /**
   * Compute which projects are configurable (have switchable provider families)
   * A project is configurable when it has at least one familySlug with 2+ provider configs
   * from different providers.
   */
  private computeConfigurableProjects(
    profiles: Array<{
      id: string;
      projectId?: string | null;
      familySlug?: string | null;
    }>,
    configs: Array<{
      profileId: string;
      providerId: string;
    }>,
  ): Set<string> {
    const configurable = new Set<string>();

    // Build a map of profileId -> providerIds (from configs)
    const configsByProfile = new Map<string, Set<string>>();
    for (const config of configs) {
      const existing = configsByProfile.get(config.profileId) || new Set();
      existing.add(config.providerId);
      configsByProfile.set(config.profileId, existing);
    }

    // Group profiles by projectId
    const byProject = new Map<string, typeof profiles>();
    for (const profile of profiles) {
      if (!profile.projectId) continue;
      const existing = byProject.get(profile.projectId) || [];
      existing.push(profile);
      byProject.set(profile.projectId, existing);
    }

    // For each project, check if any family has 2+ providers via configs
    for (const [projectId, projectProfiles] of byProject) {
      // Group by familySlug, collecting providerIds from configs
      const byFamily = new Map<string, Set<string>>();
      for (const profile of projectProfiles) {
        if (!profile.familySlug) continue;

        // Get providerIds from this profile's configs
        const configProviders = configsByProfile.get(profile.id);
        if (configProviders && configProviders.size > 0) {
          const familyProviders = byFamily.get(profile.familySlug) || new Set();
          for (const providerId of configProviders) {
            familyProviders.add(providerId);
          }
          byFamily.set(profile.familySlug, familyProviders);
        }
        // Note: Profiles no longer have providerId - provider info comes from configs only
      }

      // Check if any family has 2+ different providers
      for (const providers of byFamily.values()) {
        if (providers.size > 1) {
          configurable.add(projectId);
          break;
        }
      }
    }

    return configurable;
  }

  @Get('progress')
  @ApiContract({
    id: 'projects.list-progress',
    summary: 'List project progress on this instance. Live totals include Main and all tracks.',
    effect: 'read',
    routing: 'instance',
    query: ProjectProgressListQuerySchema,
  })
  async listProgress(@Query() query: unknown): Promise<ProjectProgressPage> {
    const filter = operatorExecution('projects.list-progress')?.filter;
    const options = ProjectProgressListQuerySchema.parse(query);
    return this.progress.listProgress(
      filter ? { ...options, workspaceId: undefined, projectIds: filter.projectIds } : options,
    );
  }

  // Legacy template endpoints removed - use /api/templates instead
  // See TemplatesController for new unified template API

  @Get('by-path')
  @ApiContract({
    id: 'projects.get-by-path',
    summary: 'Find a project by its absolute root path.',
    effect: 'read',
    routing: 'home',
    query: z.object({ path: z.string().min(1) }),
  })
  async getProjectByPath(@Query('path') path?: string): Promise<ProjectWithMetadata> {
    logger.info({ path }, 'GET /api/projects/by-path');

    if (!path) {
      throw new BadRequestException('path query parameter is required');
    }

    // Validate absolute path format
    const isAbsolute = path.startsWith('/') || /^[A-Za-z]:\\/.test(path);
    if (!isAbsolute) {
      throw new BadRequestException('path must be an absolute path');
    }

    const project = await this.storage.findProjectByPath(path);

    if (!project) {
      throw new NotFoundException(`No project found with rootPath: ${path}`);
    }

    return this.enrichProject(project);
  }

  @Post('from-registry')
  @ApiContract({
    id: 'projects.create-from-registry',
    summary: 'Create a project from a registry template version.',
    effect: 'write',
    routing: 'home',
    body: CreateProjectFromRegistryRequestSchema,
    secrets: { response: ['message', 'details.expected'] },
  })
  @HttpCode(HttpStatus.CREATED)
  async createProjectFromRegistry(
    @Body() body: CreateProjectFromRegistryDto,
    @Req() request?: FastifyRequest,
  ) {
    logger.info('POST /api/projects/from-registry');
    const parsed = parseRequestBody(
      CreateProjectFromRegistryRequestSchema,
      body,
      'Invalid registry project request',
    );
    const projectDescription =
      typeof parsed.projectDescription === 'string' ? parsed.projectDescription : undefined;
    return this.registryImport.createProjectFromRegistry({
      vaultAccess: vaultAccessPolicy(request),
      slug: parsed.slug,
      version: parsed.version,
      projectName: parsed.projectName,
      ...(projectDescription ? { projectDescription } : {}),
      rootPath: parsed.rootPath,
      ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
    });
  }

  @Post(':id/upgrade-template')
  @ApiContract({
    id: 'projects.upgrade-template',
    summary: 'Replace the project setup with a newer version of its installed template.',
    effect: 'destructive',
    routing: 'project',
    projectParam: 'id',
    body: UpgradeTemplateRequestSchema,
    secrets: { response: ['error'] },
  })
  @HttpCode(HttpStatus.OK)
  async upgradeTemplate(
    @Param('id') id: string,
    @Body() body: UpgradeTemplateDto,
    @Res({ passthrough: true }) reply?: FastifyReply,
    @Req() request?: FastifyRequest,
  ) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/upgrade-template');
    const parsed = parseRequestBody(
      UpgradeTemplateRequestSchema,
      body,
      'Invalid template upgrade request',
    );
    const result = await this.templateUpgrade.upgradeProject({
      projectId: id,
      vaultAccess: vaultAccessPolicy(request),
      targetVersion: parsed.targetVersion,
      ...(parsed.selectedProviderNames !== undefined
        ? { selectedProviderNames: normalizeSelectedProviderNames(parsed.selectedProviderNames) }
        : {}),
      ...(parsed.familyProviderMappings !== undefined
        ? { familyProviderMappings: normalizeFamilyProviderMappings(parsed.familyProviderMappings) }
        : {}),
      ...(parsed.presetName !== undefined ? { presetName: parsed.presetName } : {}),
      ...(parsed.agentOverrides !== undefined ? { agentOverrides: parsed.agentOverrides } : {}),
      ...(parsed.teamOverrides !== undefined ? { teamOverrides: parsed.teamOverrides } : {}),
      ...(parsed.statusMappings !== undefined ? { statusMappings: parsed.statusMappings } : {}),
      ...(parsed.preserveTeamSetup ? { preserveTeamSetup: parsed.preserveTeamSetup } : {}),
      ...(parsed.expectedDeletedScheduleIds !== undefined
        ? { expectedDeletedScheduleIds: parsed.expectedDeletedScheduleIds }
        : {}),
    });
    if (result.code === SCHEDULE_DELETIONS_CHANGED) reply?.code(HttpStatus.CONFLICT);
    return result;
  }

  @Post(':id/upgrade-template/preview')
  @ApiContract({
    id: 'projects.preview-template-upgrade',
    summary: 'Preview the target template or check how the current roster would be preserved.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
    body: UpgradeTemplateRequestSchema,
    secrets: { response: [...previewSecretPaths, 'error'] },
  })
  @HttpCode(HttpStatus.OK)
  async previewTemplateUpgrade(
    @Param('id') id: string,
    @Body() body: UpgradeTemplateDto,
    @Req() request?: FastifyRequest,
  ) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/upgrade-template/preview');
    const parsed = parseRequestBody(
      UpgradeTemplateRequestSchema,
      body,
      'Invalid template upgrade preview request',
    );
    return this.templateUpgrade.previewUpgrade({
      projectId: id,
      vaultAccess: vaultAccessPolicy(request),
      targetVersion: parsed.targetVersion,
      ...(parsed.preserveTeamSetup
        ? {
            preserveTeamSetup: parsed.preserveTeamSetup,
            selectedProviderNames: normalizeSelectedProviderNames(parsed.selectedProviderNames),
            familyProviderMappings: normalizeFamilyProviderMappings(parsed.familyProviderMappings),
          }
        : {}),
    });
  }

  @Post(':id/restore-backup')
  @ApiContract({
    id: 'projects.restore-backup',
    summary: 'Restore the project setup from an upgrade recovery backup.',
    effect: 'destructive',
    routing: 'project',
    projectParam: 'id',
    body: RestoreTemplateBackupRequestSchema,
  })
  @HttpCode(HttpStatus.OK)
  async restoreTemplateBackup(
    @Param('id') id: string,
    @Body() body: RestoreTemplateBackupDto,
    @Req() request?: FastifyRequest,
  ) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/restore-backup');
    const parsed = parseRequestBody(
      RestoreTemplateBackupRequestSchema,
      body,
      'Invalid restore backup request',
    );

    const info = this.templateUpgrade.getBackupInfo(parsed.backupId);
    if (!info || info.projectId !== id) {
      throw new NotFoundException(`Backup ${parsed.backupId} not found for project ${id}`);
    }

    const result = await this.templateUpgrade.restoreBackup(
      parsed.backupId,
      vaultAccessPolicy(request),
    );
    return { success: true, message: 'Backup restored successfully', ...result };
  }

  @Get(':id/template-backup/:backupId')
  @ApiContract({
    id: 'projects.get-template-backup',
    summary: 'Get metadata for a project upgrade backup.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
  })
  async getTemplateBackup(
    @Param('id') id: string,
    @Param('backupId') backupId: string,
  ): Promise<TemplateBackupResponse> {
    logger.info({ projectId: id, backupId }, 'GET /api/projects/:id/template-backup/:backupId');
    const info = this.templateUpgrade.getBackupInfo(backupId);
    if (!info || info.projectId !== id) {
      return {
        backupId,
        found: false,
      };
    }

    return {
      backupId,
      found: true,
      ...info,
    };
  }

  @Get(':id/template-backups')
  @ApiContract({
    id: 'projects.list-template-backups',
    summary: 'List available upgrade recovery backups for the project.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
  })
  async getTemplateBackups(@Param('id') id: string) {
    logger.info({ projectId: id }, 'GET /api/projects/:id/template-backups');
    const backups = this.templateUpgrade.getProjectBackups(id);
    return {
      projectId: id,
      backups,
    };
  }

  @Get(':id')
  @ApiContract({
    id: 'projects.get',
    summary: 'Get a project and its template metadata.',
    effect: 'read',
    routing: 'home',
    projectParam: 'id',
    homeOfflineVm: true,
  })
  async getProject(@Param('id') id: string): Promise<ProjectWithMetadata> {
    logger.info({ id }, 'GET /api/projects/:id');
    const project = await this.storage.getProject(id);
    const workspaceId = operatorExecution('projects.get')?.workspaceByProject.get(id);
    return this.enrichProject(workspaceId ? { ...project, workspaceId } : project);
  }

  @Get(':id/context')
  @ApiContract({
    id: 'projects.get-context',
    summary:
      'Read the workflow guide, board statuses, and Main and track rosters. Use isProjectOwner on Main and tracks[].ownerAgentId for tracks. Poll projects.get-progress for live updates.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
  })
  async getProjectContext(@Param('id') id: string): Promise<ProjectProgressContext> {
    return this.progress.getContext(id);
  }

  @Get(':id/progress')
  @ApiContract({
    id: 'projects.get-progress',
    summary:
      'Poll epic counts, owner reports, agent activity and waiting sessions across Main and tracks. Recent epics include trackId. Read projects.get-context for the guide.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
    query: ProjectProgressQuerySchema,
  })
  async getProjectProgress(
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<ProjectProgress> {
    const { limit, reportsAfter } = ProjectProgressQuerySchema.parse(query);
    return this.progress.getProgress(id, limit, reportsAfter);
  }

  @Get(':id/changes')
  @Header('Cache-Control', 'no-store')
  @ApiContract({
    id: 'projects.get-changes',
    summary:
      'Read what changed in a project after a cursor: epics, tracks, sessions, owner reports and agent questions, grouped. The first read has no cursor and gives one.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
    query: ProjectChangesQuerySchema,
  })
  async getProjectChanges(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() request: FastifyRequest,
  ): Promise<ProjectChangesWaitResult> {
    const { waitMs = 0, ...changes } = ProjectChangesQuerySchema.parse(query);
    return this.changes.readOrWait(id, changes, waitMs, hasWaitPermit(request));
  }

  @Get(':id/statuses')
  @ApiContract({
    id: 'projects.list-statuses',
    summary: 'List statuses for a project.',
    effect: 'read',
    routing: 'home',
    projectParam: 'id',
    homeOfflineVm: true,
  })
  async listStatuses(@Param('id') id: string) {
    logger.info({ projectId: id }, 'GET /api/projects/:id/statuses');
    return this.storage.listStatuses(id);
  }

  @Get(':id/stats')
  @ApiContract({
    id: 'projects.get-stats',
    summary: 'Get the counts of epics and agents for a project.',
    effect: 'read',
    routing: 'home',
    projectParam: 'id',
    homeOfflineVm: true,
  })
  async getProjectStats(@Param('id') id: string) {
    logger.info({ projectId: id }, 'GET /api/projects/:id/stats');
    // Only the totals are read; they count every row of the project.
    const [epics, agents] = await Promise.all([
      this.storage.listEpics(id, { limit: 1 }),
      this.storage.listAgents(id, 'main', { limit: 1 }),
    ]);
    return {
      epicsCount: epics.total,
      agentsCount: agents.total,
    };
  }

  @Get(':id/template-manifest')
  @ApiContract({
    id: 'projects.get-template-manifest',
    summary: 'Get the manifest of the template installed in the project.',
    effect: 'read',
    routing: 'home',
  })
  async getTemplateManifest(@Param('id') id: string) {
    logger.info({ projectId: id }, 'GET /api/projects/:id/template-manifest');
    return this.projects.getTemplateManifestForProject(id);
  }

  // Removed legacy create project endpoint.
  // Project creation must go through POST /api/projects/from-template which
  // requires a template selection and performs transactional import.

  @Post('setup-preview')
  @ApiContract({
    id: 'projects.preview-setup',
    summary: 'Inspect a template and check provider availability on the selected instance.',
    effect: 'read',
    routing: 'instance',
    body: SetupPreviewSchema,
    secrets: {
      request: [
        ...templateSecretPaths.map((path) => `rawContent.${path}`),
        'rawContent.vaultAccess',
      ],
      response: previewSecretPaths,
    },
  })
  @HttpCode(HttpStatus.OK)
  async setupPreview(@Body() body: unknown) {
    logger.info('POST /api/projects/setup-preview');

    const parsed = SetupPreviewSchema.parse(body);

    return this.projects.setupPreview({
      ...(parsed.slug ? { slug: parsed.slug } : {}),
      ...(parsed.version ? { version: parsed.version } : {}),
      ...(parsed.templatePath ? { templatePath: parsed.templatePath } : {}),
      ...(parsed.rawContent ? { rawContent: parsed.rawContent } : {}),
    });
  }

  @Post('from-template')
  @ApiContract({
    id: 'projects.create-from-template',
    summary: 'Create a project from a bundled, registry, or file template.',
    effect: 'write',
    routing: 'home',
    body: CreateFromTemplateSchema,
    secrets: { request: ['rawContent.vaultAccess'] },
  })
  @HttpCode(HttpStatus.CREATED)
  async createProjectFromTemplate(
    @Body() body: unknown,
    @Res() reply?: FastifyReply,
    @Req() request?: FastifyRequest,
  ) {
    logger.info('POST /api/projects/from-template');

    const parsed = CreateFromTemplateSchema.parse(body);

    // Build input based on whether using slug-based or file-based template
    const input = parsed.templatePath
      ? {
          name: parsed.name,
          description: parsed.description,
          rootPath: parsed.rootPath,
          ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
          ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
          templatePath: parsed.templatePath,
          familyProviderMappings: normalizeFamilyProviderMappings(parsed.familyProviderMappings),
          presetName: parsed.presetName,
          ...(parsed.agentOverrides ? { agentOverrides: parsed.agentOverrides } : {}),
          ...(parsed.selectedProviderNames
            ? {
                selectedProviderNames: normalizeSelectedProviderNames(parsed.selectedProviderNames),
              }
            : {}),
          ...(parsed.teamOverrides ? { teamOverrides: parsed.teamOverrides } : {}),
        }
      : {
          name: parsed.name,
          description: parsed.description,
          rootPath: parsed.rootPath,
          ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
          ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
          slug: parsed.slug ?? parsed.templateId!,
          version: parsed.version ?? null,
          familyProviderMappings: normalizeFamilyProviderMappings(parsed.familyProviderMappings),
          presetName: parsed.presetName,
          ...(parsed.agentOverrides ? { agentOverrides: parsed.agentOverrides } : {}),
          ...(parsed.selectedProviderNames
            ? {
                selectedProviderNames: normalizeSelectedProviderNames(parsed.selectedProviderNames),
              }
            : {}),
          ...(parsed.teamOverrides ? { teamOverrides: parsed.teamOverrides } : {}),
        };
    const result = await this.projects.createFromTemplate({
      ...input,
      vaultAccess: vaultAccessPolicy(request),
    });
    if (result && 'providerMappingRequired' in result && result.providerMappingRequired.canImport) {
      reply?.code(HttpStatus.BAD_REQUEST);
    }
    reply?.send(result);
    return result;
  }

  @Put(':id')
  @ApiContract({
    id: 'projects.update',
    summary: 'Update project metadata or move the project to another workspace.',
    effect: 'write',
    routing: 'home',
    body: UpdateProjectSchema,
  })
  async updateProject(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ id }, 'PUT /api/projects/:id');
    const data = UpdateProjectSchema.parse(body) as UpdateProject;
    return this.projects.updateProject(id, data);
  }

  @Delete(':id')
  @ApiContract({
    id: 'projects.delete',
    summary: 'Stop project sessions, remove checkouts and delete the project.',
    effect: 'destructive',
    routing: 'home',
    query: DeleteProjectQuerySchema,
  })
  async deleteProject(@Param('id') id: string, @Query() query: unknown): Promise<void> {
    logger.info({ id }, 'DELETE /api/projects/:id');
    await this.projects.deleteProject(id, DeleteProjectQuerySchema.parse(query));
  }

  @Get(':id/export')
  @ApiContract({
    id: 'projects.export',
    summary: 'Export the project setup as a portable template.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
    secrets: { response: exportSecretPaths },
  })
  async exportProject(@Param('id') id: string) {
    logger.info({ projectId: id }, 'GET /api/projects/:id/export');
    return this.projects.exportProject(id);
  }

  @Post(':id/export')
  @ApiContract({
    id: 'projects.export-with-overrides',
    summary: 'Export the project setup with optional manifest and preset overrides.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
    body: ExportWithOverridesSchema.nullish(),
    secrets: { response: exportSecretPaths },
  })
  async exportProjectWithOverrides(@Param('id') id: string, @Body() body?: unknown) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/export');

    // Validate request body with Zod schema
    const parseResult = ExportWithOverridesSchema.safeParse(body ?? {});
    if (!parseResult.success) {
      const errors = parseResult.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`);
      throw new BadRequestException(`Invalid export overrides: ${errors.join('; ')}`);
    }

    return this.projects.exportProject(id, {
      manifestOverrides: parseResult.data.manifest,
      presets: parseResult.data.presets,
    });
  }

  @Post(':id/import')
  @ApiContract({
    id: 'projects.import',
    summary: 'Preview or commit replacement of the project setup with the supplied template.',
    effect: ({ query }) => (isDryRunQuery(query?.dryRun) ? 'read' : 'destructive'),
    routing: 'project',
    projectParam: 'id',
    query: z.object({ dryRun: z.string().optional() }),
    body: ImportProjectWireSchema,
    secrets: { request: [...templateSecretPaths, 'vaultAccess'] },
  })
  async importProject(
    @Param('id') id: string,
    @Query('dryRun') dryRun?: string,
    @Body()
    body?: {
      statusMappings?: Record<string, string>;
      familyProviderMappings?: Record<string, string>;
      teamOverrides?: unknown;
      presetName?: unknown;
      agentOverrides?: unknown;
      selectedProviderNames?: unknown;
      preserveTeamSetup?: unknown;
      expectedDeletedScheduleIds?: unknown;
      [key: string]: unknown;
    },
    @Res() reply?: FastifyReply,
    @Req() request?: FastifyRequest,
  ) {
    logger.info({ projectId: id, dryRun }, 'POST /api/projects/:id/import');
    const isDryRun = isDryRunQuery(dryRun);
    // Keep request controls outside the template payload passed to ExportSchema.parse.
    const {
      statusMappings,
      familyProviderMappings: rawMappings,
      teamOverrides: rawTeamOverrides,
      presetName: rawPresetName,
      agentOverrides: rawAgentOverrides,
      selectedProviderNames: rawSelectedProviderNames,
      preserveTeamSetup: rawPreserveTeamSetup,
      expectedDeletedScheduleIds: rawExpectedDeletedScheduleIds,
      ...payload
    } = body ?? {};

    if (mixesPreserveTeamSetup(body ?? {})) {
      throw new BadRequestException(PRESERVE_SETUP_EXCLUSIVE_MESSAGE);
    }
    const preserveTeamSetup =
      rawPreserveTeamSetup === undefined
        ? undefined
        : parseRequestBody(
            PreserveTeamSetupSchema,
            rawPreserveTeamSetup,
            'Invalid preserveTeamSetup',
          );
    const expectedDeletedScheduleIds = parseRequestBody(
      ExpectedDeletedScheduleIdsSchema,
      rawExpectedDeletedScheduleIds,
      'Invalid expectedDeletedScheduleIds',
    );

    // Validate familyProviderMappings if provided
    let familyProviderMappings: Record<string, string> | undefined;
    if (rawMappings !== undefined) {
      const parseResult = FamilyProviderMappingsSchema.safeParse(rawMappings);
      if (!parseResult.success) {
        const errors = parseResult.error.errors
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join('; ');
        throw new BadRequestException(`Invalid familyProviderMappings: ${errors}`);
      }
      familyProviderMappings = normalizeFamilyProviderMappings(parseResult.data);
    }

    // Validate teamOverrides if provided
    let teamOverrides: ImportProjectInput['teamOverrides'];
    if (rawTeamOverrides !== undefined) {
      const parseResult = TeamOverridesSchema.safeParse(rawTeamOverrides);
      if (!parseResult.success) {
        const errors = parseResult.error.errors
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join('; ');
        throw new BadRequestException(`Invalid teamOverrides: ${errors}`);
      }
      teamOverrides = parseResult.data;
    }

    // presetName XOR agentOverrides: both paths configure the same imported agents, so accepting
    // both would make the final selection order-dependent.
    if (rawPresetName !== undefined && rawAgentOverrides !== undefined) {
      throw new BadRequestException(PRESET_OR_OVERRIDES.issue.message);
    }

    let presetName: ImportProjectInput['presetName'];
    if (rawPresetName !== undefined) {
      const parseResult = z.string().min(1).safeParse(rawPresetName);
      if (!parseResult.success) {
        const errors = parseResult.error.errors.map((e) => e.message).join('; ');
        throw new BadRequestException(`Invalid presetName: ${errors}`);
      }
      presetName = parseResult.data;
    }

    // Validate agentOverrides if provided (exactly TemplatePresetAgentConfigSchema).
    let agentOverrides: ImportProjectInput['agentOverrides'];
    if (rawAgentOverrides !== undefined) {
      const parseResult = z.array(TemplatePresetAgentConfigSchema).safeParse(rawAgentOverrides);
      if (!parseResult.success) {
        const errors = parseResult.error.errors
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join('; ');
        throw new BadRequestException(`Invalid agentOverrides: ${errors}`);
      }
      agentOverrides = parseResult.data;
    }

    // Validate selectedProviderNames if provided (non-empty list of non-empty strings). The shared
    // import readiness check reports names that are not installed after consulting storage.
    let selectedProviderNames: ImportProjectInput['selectedProviderNames'];
    if (rawSelectedProviderNames !== undefined) {
      const parseResult = SelectedProviderNamesSchema.safeParse(rawSelectedProviderNames);
      if (!parseResult.success) {
        const errors = parseResult.error.errors
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join('; ');
        throw new BadRequestException(`Invalid selectedProviderNames: ${errors}`);
      }
      selectedProviderNames = normalizeSelectedProviderNames(parseResult.data);
    }

    const result = await this.projects.importProject({
      projectId: id,
      vaultAccess: vaultAccessPolicy(request),
      payload,
      dryRun: isDryRun,
      statusMappings,
      familyProviderMappings,
      ...(presetName ? { presetName } : {}),
      ...(agentOverrides ? { agentOverrides } : {}),
      ...(selectedProviderNames ? { selectedProviderNames } : {}),
      ...(teamOverrides ? { teamOverrides } : {}),
      ...(preserveTeamSetup ? { preserveTeamSetup } : {}),
      ...(expectedDeletedScheduleIds !== undefined ? { expectedDeletedScheduleIds } : {}),
    });
    if ('code' in result && result.code === SCHEDULE_DELETIONS_CHANGED) {
      reply?.code(HttpStatus.CONFLICT);
    } else if (
      (!isDryRun && 'readiness' in result && result.readiness?.ready === false) ||
      (isDryRun &&
        !preserveTeamSetup &&
        'providerMappingRequired' in result &&
        result.providerMappingRequired?.canImport &&
        result.providerMappingRequired.familyAlternatives.some(
          (family) => !family.defaultProviderAvailable,
        ))
    ) {
      reply?.code(HttpStatus.BAD_REQUEST);
    }
    reply?.send(result);
    return result;
  }

  /**
   * Get available presets for a project
   * Presets are stored in settings when a project is created from a template
   * Returns activePreset with drift validation (null if drifted)
   */
  @Get(':id/presets')
  @ApiContract({
    id: 'projects.list-presets',
    summary: 'List project presets and identify the active preset.',
    effect: 'read',
    routing: 'project',
    projectParam: 'id',
  })
  async getProjectPresets(@Param('id') id: string): Promise<ProjectPresetsResponse> {
    logger.info({ projectId: id }, 'GET /api/projects/:id/presets');

    // Verify project exists - let NestJS error filter handle NotFoundException → 404
    await this.storage.getProject(id);

    const listing = this.settings.readProjectPresets(id);
    const presets = listing?.presets ?? [];

    let activePreset: string | null = this.settings.getProjectActivePreset(id);

    // An unparsed entry with an unknown or matching name could still own the marker.
    if (
      activePreset &&
      listing &&
      !listing.unparsedNameKeys.has(null) &&
      !listing.unparsedNameKeys.has(presetNameKey(activePreset))
    ) {
      const activePresetLower = activePreset.toLowerCase();
      const activePresetObj = presets.find((p) => p.name.toLowerCase() === activePresetLower);
      if (activePresetObj) {
        // Canonicalize: if stored name differs in case from current preset name, update storage
        if (activePreset !== activePresetObj.name) {
          await this.settings.setProjectActivePreset(id, activePresetObj.name);
          activePreset = activePresetObj.name;
        }
        const stillMatches = await this.projects.doesProjectMatchPreset(id, activePresetObj);
        if (!stillMatches) {
          // Drift detected - clear the active preset
          logger.info({ projectId: id, activePreset }, 'Active preset drifted, clearing');
          await this.settings.setProjectActivePreset(id, null);
          activePreset = null;
        }
      } else {
        // Stored activePreset no longer exists in presets - clear it
        logger.info(
          { projectId: id, activePreset },
          'Active preset not found in presets, clearing',
        );
        await this.settings.setProjectActivePreset(id, null);
        activePreset = null;
      }
    }

    return { presets, activePreset };
  }

  /**
   * Apply a preset to a project
   * Updates agent provider assignments and team config selections.
   */
  @Post(':id/presets/apply')
  @ApiContract({
    id: 'projects.apply-preset',
    summary: 'Apply a named preset to the project agents and teams.',
    effect: 'write',
    routing: 'project',
    projectParam: 'id',
    body: ApplyPresetSchema,
  })
  @HttpCode(HttpStatus.OK)
  async applyPreset(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/presets/apply');

    // Validate request body
    const parsed = ApplyPresetSchema.parse(body);

    // Verify project exists - let NestJS error filter handle NotFoundError → 404
    await this.storage.getProject(id);

    // Apply the preset
    const result = await this.projects.applyPreset(id, parsed.presetName);

    // Get updated agent list for response
    const agentsRes = await this.storage.listAgents(id, 'main', { limit: 1000, offset: 0 });

    return {
      applied: result.applied,
      teamsApplied: result.teamsApplied,
      warnings: result.warnings,
      agents: agentsRes.items,
    };
  }

  /**
   * Create a new preset for a project
   */
  @Post(':id/presets')
  @ApiContract({
    id: 'projects.create-preset',
    summary: 'Create a named configuration preset for the project.',
    effect: 'write',
    routing: 'project',
    projectParam: 'id',
    body: PresetInputSchema,
  })
  @HttpCode(HttpStatus.CREATED)
  async createPreset(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ projectId: id }, 'POST /api/projects/:id/presets');

    const result = PresetInputSchema.safeParse(body);
    if (!result.success) {
      const errors = result.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
      throw new BadRequestException(`Invalid preset data: ${errors}`);
    }

    const preset = result.data;

    // Verify project exists - let NestJS error filter handle NotFoundError → 404
    await this.storage.getProject(id);

    // Create the preset via SettingsService
    try {
      return await this.settings.createProjectPreset(id, preset);
    } catch (error) {
      if (error instanceof PresetNameConflictError) {
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  /**
   * Update an existing preset for a project
   */
  @Patch(':id/presets')
  @ApiContract({
    id: 'projects.update-preset',
    summary: 'Update a named configuration preset for the project.',
    effect: 'write',
    routing: 'project',
    projectParam: 'id',
    body: UpdatePresetSchema,
  })
  @HttpCode(HttpStatus.OK)
  async updatePreset(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ projectId: id }, 'PATCH /api/projects/:id/presets');

    // Validate request body
    const parseResult = UpdatePresetSchema.safeParse(body);
    if (!parseResult.success) {
      const errors = parseResult.error.errors
        .map((e) => `${e.path.join('.')}: ${e.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid request: ${errors}`);
    }

    const { presetName, updates } = parseResult.data;

    // Verify project exists - let NestJS error filter handle NotFoundError → 404
    await this.storage.getProject(id);

    // Update the preset via SettingsService
    try {
      await this.settings.updateProjectPreset(id, presetName, updates);
    } catch (error) {
      if (error instanceof PresetNameConflictError) {
        throw new ConflictException(error.message);
      }
      if (error instanceof PresetNotFoundError) {
        throw new NotFoundException(error.message);
      }
      throw error;
    }

    // Return the updated preset (fetch to get full state)
    // Search by the new name if it was changed, otherwise by the original name
    // Trim to match SettingsService behavior
    const searchName = (updates.name ?? presetName).trim();
    const presets = this.settings.getProjectPresets(id);
    const updated = presets.find((p) => p.name.toLowerCase() === searchName.toLowerCase());

    if (!updated) {
      throw new NotFoundException(`Preset "${searchName}" not found after update`);
    }

    return updated;
  }

  /**
   * Delete a preset from a project
   * Body: { presetName: string }
   */
  @Delete(':id/presets')
  @ApiContract({
    id: 'projects.delete-preset',
    summary: 'Delete a named configuration preset from the project.',
    effect: 'destructive',
    routing: 'project',
    projectParam: 'id',
    body: DeletePresetSchema,
  })
  @HttpCode(HttpStatus.OK)
  async deletePreset(@Param('id') id: string, @Body() body: unknown) {
    logger.info({ projectId: id }, 'DELETE /api/projects/:id/presets');

    // Validate request body
    const parseResult = DeletePresetSchema.safeParse(body);
    if (!parseResult.success) {
      const errors = parseResult.error.errors
        .map((e) => `${e.path.join('.')}: ${e.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid request: ${errors}`);
    }

    const { presetName } = parseResult.data;

    // Verify project exists - let NestJS error filter handle NotFoundError → 404
    await this.storage.getProject(id);

    // Delete the preset via SettingsService
    try {
      await this.settings.deleteProjectPreset(id, presetName);
    } catch (error) {
      if (error instanceof PresetNotFoundError) {
        throw new NotFoundException(error.message);
      }
      throw error;
    }

    return { deleted: true };
  }
}
