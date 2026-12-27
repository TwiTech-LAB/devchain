import { EventEmitter2 } from '@nestjs/event-emitter';
import { EventsService } from '../../events/services/events.service';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import { PROJECT_WORKSPACE_CHANGED_EVENT } from '../events/project-workspace-changed.events';
import { ProjectsService } from './projects.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

describe('ProjectsService relation invalidation and workspace changes', () => {
  const PROJECT_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const WORKSPACE_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
  let storage: {
    assertProjectDeletable: jest.Mock;
    getProject: jest.Mock;
    deleteProject: jest.Mock;
    updateProject: jest.Mock;
  };
  let cleanup: jest.Mock;
  let gate: ProjectWriteGate;
  let invalidated: jest.Mock;
  let movedWorkspace: jest.Mock;
  let service: ProjectsService;
  let eventEmitter: EventEmitter2;
  let provisioning: { provisionProject: jest.Mock };

  beforeEach(() => {
    storage = {
      assertProjectDeletable: jest.fn(),
      getProject: jest.fn().mockResolvedValue({ id: PROJECT_ID, workspaceId: WORKSPACE_ID }),
      deleteProject: jest.fn().mockResolvedValue(undefined),
      updateProject: jest.fn(),
    };
    cleanup = jest.fn();
    gate = new ProjectWriteGate();
    invalidated = jest.fn();
    movedWorkspace = jest.fn();
    eventEmitter = new EventEmitter2();
    eventEmitter.on('epic.relations.invalidated', invalidated);
    eventEmitter.on(PROJECT_WORKSPACE_CHANGED_EVENT, movedWorkspace);
    provisioning = { provisionProject: jest.fn() };
    service = createService(new EventsService(eventEmitter, {} as never));
  });

  function createService(events?: EventsService) {
    return new ProjectsService(
      storage as unknown as StorageService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      provisioning as never,
      gate,
      {
        inspectProjectCheckouts: async () => ({ checkouts: [], discardToken: '' }),
        removeProjectCheckouts: jest.fn(),
        removeEmptyProjectWorktreesFolder: cleanup,
      } as never,
      { stopForRemoval: jest.fn() } as never,
      new ProjectChangeJournal(),
      eventEmitter,
      undefined,
      undefined,
      undefined,
      events,
    );
  }

  it('publishes for the captured workspace once the storage transaction commits', async () => {
    let commit!: () => void;
    const transaction = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let started!: () => void;
    const deleting = new Promise<void>((resolve) => {
      started = resolve;
    });
    storage.deleteProject.mockImplementation(() => {
      started();
      return transaction;
    });
    const deletion = service.deleteProject(PROJECT_ID);
    await deleting;

    expect(storage.deleteProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(invalidated).not.toHaveBeenCalled();
    commit();
    await deletion;

    expect(storage.getProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(invalidated).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
    });
  });

  it.each(['events service', 'direct emitter'])(
    'finishes cleanup when a post-commit listener throws through the %s',
    async (publisher) => {
      if (publisher === 'direct emitter') service = createService();
      invalidated.mockImplementationOnce(() => {
        throw new Error('refresh failed');
      });

      await expect(service.deleteProject(PROJECT_ID)).resolves.toBeUndefined();

      expect(invalidated).toHaveBeenCalledWith({ workspaceId: WORKSPACE_ID });
      expect(cleanup).toHaveBeenCalledWith(PROJECT_ID);
      expect(gate.isDeleting(PROJECT_ID)).toBe(false);
    },
  );

  it('keeps a committed deletion successful if the empty directory cannot be removed', async () => {
    cleanup.mockRejectedValue(new Error('permission denied'));
    await service.deleteProject(PROJECT_ID);
    expect(cleanup).toHaveBeenCalledWith(PROJECT_ID);
    expect(invalidated.mock.invocationCallOrder[0]).toBeLessThan(
      cleanup.mock.invocationCallOrder[0],
    );
  });

  it('withholds invalidation when settings cleanup aborts the storage transaction', async () => {
    storage.deleteProject.mockRejectedValue(new Error('settings cleanup failed'));

    await expect(service.deleteProject(PROJECT_ID)).rejects.toThrow('settings cleanup failed');

    expect(invalidated).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(gate.isDeleting(PROJECT_ID)).toBe(false);
  });

  it('publishes the project move synchronously after storage commits it', async () => {
    const before = { id: 'project-1', workspaceId: 'workspace-1', rootPath: '/repo' };
    const moved = { ...before, workspaceId: 'workspace-2' };
    storage.getProject.mockResolvedValue(before);
    storage.updateProject.mockResolvedValue(moved);

    await service.updateProject('project-1', { workspaceId: 'workspace-2' });

    expect(movedWorkspace).toHaveBeenCalledWith({
      projectId: 'project-1',
      previousWorkspaceId: 'workspace-1',
      workspaceId: 'workspace-2',
    });
    expect(storage.updateProject.mock.invocationCallOrder[0]).toBeLessThan(
      movedWorkspace.mock.invocationCallOrder[0],
    );
    expect(provisioning.provisionProject).not.toHaveBeenCalled();
  });
});
