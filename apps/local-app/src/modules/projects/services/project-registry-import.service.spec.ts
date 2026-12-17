import { Test, type TestingModule } from '@nestjs/testing';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import { ProjectRegistryImportService } from './project-registry-import.service';
import { ProjectsService } from './projects.service';

const input = {
  vaultAccess: 'apply' as const,
  slug: 'template-1',
  version: '1.0.0',
  projectName: 'Project 1',
  projectDescription: 'Registry template project',
  rootPath: '/tmp/project-1',
  workspaceId: '22222222-2222-4222-8222-222222222222',
};
const cachedTemplate = { content: { presets: [{ name: 'Default', agentConfigs: [] }] } };
const project = {
  id: 'project-1',
  name: input.projectName,
  rootPath: input.rootPath,
  workspaceId: input.workspaceId,
};
const imported = { prompts: 2, profiles: 2, agents: 3, statuses: 4 };
const promptTransfer = { imported: 2, deleted: 0, preserved: 0, skipped: 1 };

describe('ProjectRegistryImportService', () => {
  let module: TestingModule;
  let service: ProjectRegistryImportService;
  let getOrDownloadTemplate: jest.Mock;
  let createFromTemplate: jest.Mock;

  beforeEach(async () => {
    getOrDownloadTemplate = jest.fn().mockResolvedValue(cachedTemplate);
    createFromTemplate = jest.fn().mockResolvedValue({
      success: true,
      project: { ...project, description: input.projectDescription },
      imported: { ...imported, watchers: 1, subscribers: 0, scheduledEpics: 0 },
      promptTransfer,
    });
    module = await Test.createTestingModule({
      providers: [
        ProjectRegistryImportService,
        { provide: RegistryOrchestrationService, useValue: { getOrDownloadTemplate } },
        { provide: ProjectsService, useValue: { createFromTemplate } },
      ],
    }).compile();
    service = module.get(ProjectRegistryImportService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('waits for acquisition, passes the cached content to create, and maps the registry response', async () => {
    let resolveAcquisition!: (value: typeof cachedTemplate) => void;
    getOrDownloadTemplate.mockReturnValueOnce(
      new Promise<typeof cachedTemplate>((resolve) => {
        resolveAcquisition = resolve;
      }),
    );

    const pending = service.createProjectFromRegistry(input);

    expect(getOrDownloadTemplate).toHaveBeenCalledWith(input.slug, input.version);
    expect(createFromTemplate).not.toHaveBeenCalled();

    resolveAcquisition(cachedTemplate);
    await expect(pending).resolves.toEqual({
      project,
      fromRegistry: true,
      templateSlug: input.slug,
      templateVersion: input.version,
      imported,
      promptTransfer,
    });
    expect(createFromTemplate).toHaveBeenCalledTimes(1);
    expect(createFromTemplate).toHaveBeenCalledWith(
      {
        name: input.projectName,
        description: input.projectDescription,
        rootPath: input.rootPath,
        workspaceId: input.workspaceId,
        vaultAccess: input.vaultAccess,
      },
      {
        content: cachedTemplate.content,
        slug: input.slug,
        version: input.version,
        source: 'registry',
      },
    );
    expect(createFromTemplate.mock.calls[0][1].content).toBe(cachedTemplate.content);
  });

  it('propagates acquisition errors before calling create', async () => {
    const error = new Error('Registry unavailable');
    getOrDownloadTemplate.mockRejectedValueOnce(error);

    await expect(service.createProjectFromRegistry(input)).rejects.toBe(error);

    expect(createFromTemplate).not.toHaveBeenCalled();
  });

  it('returns the missing-cache refusal before calling create', async () => {
    getOrDownloadTemplate.mockResolvedValueOnce(null);

    await expect(service.createProjectFromRegistry(input)).rejects.toMatchObject({
      status: 400,
      response: {
        message: 'Template not found in cache after download',
        slug: input.slug,
        version: input.version,
      },
    });

    expect(createFromTemplate).not.toHaveBeenCalled();
  });
});
