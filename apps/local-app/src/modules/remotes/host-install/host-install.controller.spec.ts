import { resetEnvConfig } from '../../../common/config/env.config';
import { HostInstallController } from './host-install.controller';
import { ProjectSizeService, type ProjectSizeEstimate } from './project-size.service';

describe('HostInstallController', () => {
  const originalEnv = process.env;
  let controller: HostInstallController;
  let storage: { getProject: jest.Mock };
  let projectSize: { measure: jest.Mock<Promise<ProjectSizeEstimate>> };
  let sshKeys: { list: jest.Mock; listPublic: jest.Mock };

  beforeEach(() => {
    process.env = { ...originalEnv, HOST: '127.0.0.1' };
    resetEnvConfig();
    storage = { getProject: jest.fn() };
    projectSize = { measure: jest.fn() };
    sshKeys = { list: jest.fn(), listPublic: jest.fn() };
    controller = new HostInstallController(
      storage as never,
      projectSize as unknown as ProjectSizeService,
      {} as never,
      {} as never,
      sshKeys as never,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    resetEnvConfig();
  });

  it('returns project details and excludes unknown sizes from required disk arithmetic', async () => {
    storage.getProject.mockImplementation(async (id: string) => ({
      id,
      name: id === 'project-1' ? 'One' : 'Two',
      rootPath: `/projects/${id}`,
    }));
    projectSize.measure
      .mockResolvedValueOnce({ bytes: 1024 ** 3, approximate: false })
      .mockResolvedValueOnce({ bytes: null, approximate: true });

    await expect(controller.estimate({ projectIds: ['project-1', 'project-2'] })).resolves.toEqual({
      projects: [
        {
          id: 'project-1',
          name: 'One',
          rootPath: '/projects/project-1',
          bytes: 1024 ** 3,
          approximate: false,
        },
        {
          id: 'project-2',
          name: 'Two',
          rootPath: '/projects/project-2',
          bytes: null,
          approximate: true,
        },
      ],
      requiredDiskGib: 10,
    });
    expect(projectSize.measure).toHaveBeenNthCalledWith(1, 'project-1', '/projects/project-1');
    expect(projectSize.measure).toHaveBeenNthCalledWith(2, 'project-2', '/projects/project-2');
  });

  it('returns no key metadata when the app is bound beyond loopback', async () => {
    process.env.HOST = '0.0.0.0';
    resetEnvConfig();

    await expect(controller.listSshKeys()).resolves.toEqual({
      available: false,
      reason: 'non_loopback_host',
    });
    expect(sshKeys.list).not.toHaveBeenCalled();
    await expect(controller.listSshPublicKeys()).resolves.toEqual({
      available: false,
      reason: 'non_loopback_host',
    });
    expect(sshKeys.listPublic).not.toHaveBeenCalled();
  });
});
