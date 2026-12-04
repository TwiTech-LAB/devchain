import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { EventsService } from '../../events/services/events.service';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import { PROJECT_WORKSPACE_CHANGED_EVENT } from '../events/project-workspace-changed.events';
import { ProjectsService } from './projects.service';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';

describe('ProjectsService relation invalidation and workspace changes', () => {
  const PROJECT_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const WORKSPACE_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
  let storage: { getProject: jest.Mock; deleteProject: jest.Mock; updateProject: jest.Mock };
  let events: { publish: jest.Mock };
  let service: ProjectsService;
  let eventEmitter: { emit: jest.Mock };
  let provisioning: { provisionProject: jest.Mock };

  beforeEach(() => {
    storage = {
      getProject: jest.fn().mockResolvedValue({ id: PROJECT_ID, workspaceId: WORKSPACE_ID }),
      deleteProject: jest.fn().mockResolvedValue(undefined),
      updateProject: jest.fn(),
    };
    events = { publish: jest.fn().mockResolvedValue(null) };
    eventEmitter = { emit: jest.fn() };
    provisioning = { provisionProject: jest.fn() };
    service = new ProjectsService(
      storage as unknown as StorageService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      provisioning as never,
      createProjectWriteGateStub() as never,
      eventEmitter as unknown as EventEmitter2,
      undefined,
      undefined,
      undefined,
      events as unknown as EventsService,
    );
  });

  it('publishes for the captured workspace once the storage transaction commits', async () => {
    let commit!: () => void;
    const transaction = new Promise<void>((resolve) => {
      commit = resolve;
    });
    storage.deleteProject.mockReturnValue(transaction);
    const deletion = service.deleteProject(PROJECT_ID);
    await Promise.resolve();

    expect(storage.deleteProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(events.publish).not.toHaveBeenCalled();
    commit();
    await deletion;

    expect(storage.getProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(events.publish).toHaveBeenCalledWith('epic.relations.invalidated', {
      workspaceId: WORKSPACE_ID,
    });
  });

  it('withholds invalidation when settings cleanup aborts the storage transaction', async () => {
    storage.deleteProject.mockRejectedValue(new Error('settings cleanup failed'));

    await expect(service.deleteProject(PROJECT_ID)).rejects.toThrow('settings cleanup failed');

    expect(events.publish).not.toHaveBeenCalled();
  });

  it('publishes the project move synchronously after storage commits it', async () => {
    const before = { id: 'project-1', workspaceId: 'workspace-1', rootPath: '/repo' };
    const moved = { ...before, workspaceId: 'workspace-2' };
    storage.getProject.mockResolvedValue(before);
    storage.updateProject.mockResolvedValue(moved);

    await service.updateProject('project-1', { workspaceId: 'workspace-2' });

    expect(eventEmitter.emit).toHaveBeenCalledWith(PROJECT_WORKSPACE_CHANGED_EVENT, {
      projectId: 'project-1',
      previousWorkspaceId: 'workspace-1',
      workspaceId: 'workspace-2',
    });
    expect(storage.updateProject.mock.invocationCallOrder[0]).toBeLessThan(
      eventEmitter.emit.mock.invocationCallOrder[0],
    );
    expect(provisioning.provisionProject).not.toHaveBeenCalled();
  });
});
