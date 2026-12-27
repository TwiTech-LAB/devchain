import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { RemoteProjectBinding } from '../../storage/models/domain.models';
import { RemoteBindingsService } from './remote-bindings.service';

// Layer: backend unit. The two-instance handoff spec covers the completed moves. These are the
// binding writes that do not move the project, which that flow cannot isolate.
describe('RemoteBindingsService project changes', () => {
  const projectId = 'project';

  function setup(state: RemoteProjectBinding['state']) {
    let binding = { projectId, remoteId: 'vm', state } as RemoteProjectBinding;
    const journal = new ProjectChangeJournal();
    const service = new RemoteBindingsService(
      {
        getRemoteProjectBinding: async () => binding,
        updateRemoteProjectBinding: async (_id: string, data: Partial<RemoteProjectBinding>) =>
          (binding = { ...binding, ...data }),
        deleteRemoteProjectBinding: async () => binding,
      } as never,
      { refreshBindings: async () => undefined } as never,
      { publish: async () => undefined } as never,
      journal,
    );
    const { generation } = journal.readAfter(projectId, null, 0);
    const position = () => journal.readAfter(projectId, generation, 0).position;
    /** The entries of the generation that the journal holds now. */
    const entries = () => {
      const current = journal.readAfter(projectId, null, 0).generation;
      return journal.readAfter(projectId, current, 0).entries;
    };
    return { service, position, entries };
  }

  const stateChange = (before: string, after: string) => ({
    kind: 'ownership',
    code: 'binding_changed',
    trackId: null,
    changes: { state: { before, after } },
    related: { remoteId: 'vm' },
  });

  it('appends one entry per state change and none for a cursor advance', async () => {
    const { service, entries } = setup('attaching');

    for (let cursor = 0; cursor < 20; cursor++) {
      await service.update(projectId, { hostCursor: String(cursor) });
    }
    expect(entries()).toEqual([]);

    await service.update(projectId, { state: 'failed' });
    await service.update(projectId, { state: 'failed' });
    expect(entries()).toMatchObject([stateChange('attaching', 'failed')]);
    expect(entries()).toHaveLength(1);
  });

  it('keeps the removal in the generation that home answers from', async () => {
    const { service, entries } = setup('detaching');

    await service.delete(projectId);

    expect(entries()).toMatchObject([stateChange('detaching', 'removed')]);
  });

  it.each([
    ['attaching', 'ok'],
    ['failed', 'ok'],
    ['remote', 'other_generation'],
    ['detaching', 'other_generation'],
  ] as const)('gives readers of a deleted %s binding the position %s', async (state, expected) => {
    const { service, position } = setup(state);
    await service.delete(projectId);
    expect(position()).toBe(expected);
  });

  it('keeps the position of a reader while only the sync state changes', async () => {
    const { service, position } = setup('remote');
    await service.update(projectId, { syncError: 'offline' });
    expect(position()).toBe('ok');
    await service.update(projectId, { state: 'remote' });
    expect(position()).toBe('other_generation');
  });
});
