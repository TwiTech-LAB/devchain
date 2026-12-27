import { ProjectChangeJournal, QUIET_AFTER_MS } from '../project-changes/project-change-journal';
import { StorageModule } from './storage.module';
import { ProjectWriteGate } from './write-gate/project-write-gate';

// Layer: backend unit. The real gate and journal: the module constructor is their only link.
describe('StorageModule', () => {
  afterEach(() => jest.useRealTimers());

  it('asks no storage and appends nothing in a tick over 1,000 unread journals', async () => {
    jest.useFakeTimers();
    const gate = new ProjectWriteGate();
    const journal = new ProjectChangeJournal();
    const storage = new Proxy(
      {},
      {
        get: () => () => {
          throw new Error('A tick must not use storage');
        },
      },
    ) as ConstructorParameters<typeof StorageModule>[0];
    new StorageModule(storage, gate, journal);
    const ids = Array.from({ length: 1_000 }, (_, i) => `project-${i}`);
    for (const id of ids) journal.readAfter(id, null, 0);

    jest.advanceTimersByTime(QUIET_AFTER_MS);
    expect(() => journal.appendQuietNotices()).not.toThrow();

    expect(ids.every((id) => journal.readAfter(id, null, 0).head === 0)).toBe(true);
  });

  it('gives no quiet notice for a project that another instance owns', async () => {
    jest.useFakeTimers();
    const gate = new ProjectWriteGate();
    const journal = new ProjectChangeJournal();
    const storage = {
      listRemoteProjectBindings: async () => [
        { projectId: 'moved', remoteId: 'vm', state: 'remote' },
      ],
      getRemote: async () => ({ name: 'VM' }),
    } as unknown as ConstructorParameters<typeof StorageModule>[0];
    new StorageModule(storage, gate, journal);
    await gate.refresh();
    for (const id of ['moved', 'local']) journal.markRead(id);

    jest.advanceTimersByTime(QUIET_AFTER_MS);
    journal.appendQuietNotices();

    expect(journal.readAfter('moved', null, 0).head).toBe(0);
    expect(journal.readAfter('local', null, 0).head).toBe(1);
  });
});
