import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { EventsService } from '../../events/services/events.service';
import type { SessionsService } from '../../sessions/services/sessions.service';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { CreateWatcher } from '../../storage/models/domain.models';
import type { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { WatcherRunnerService } from './watcher-runner.service';
import { WatchersService } from './watchers.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

// A real writer and runner are needed to observe timer state at the next SQLite admission.
describe('WatchersService commit ordering', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let runner: WatcherRunnerService;
  let transactions: TransactionRunner;
  let service: WatchersService;
  let input: CreateWatcher;

  beforeEach(async () => {
    jest.useFakeTimers();
    database = createTestDatabase();
    transactions = new TransactionRunner(database.sqlite);
    storage = new LocalStorageService(database.db);
    runner = new WatcherRunnerService(
      storage,
      {} as SessionsService,
      {} as TerminalIOService,
      {} as EventsService,
      new ProjectChangeJournal(),
    );
    service = new WatchersService(storage, runner, transactions);
    const project = await storage.createProject({
      name: 'Watchers',
      rootPath: '/tmp/watcher-commit-ordering',
      description: null,
      isTemplate: false,
    });
    input = {
      projectId: project.id,
      name: 'Test watcher',
      description: null,
      enabled: true,
      scope: 'all',
      scopeFilterId: null,
      pollIntervalMs: 1000,
      viewportLines: 50,
      idleAfterSeconds: 0,
      condition: { type: 'contains', pattern: 'match' },
      cooldownMs: 1000,
      cooldownMode: 'time',
      eventName: 'watcher.match',
    };
  });

  afterEach(async () => {
    await runner.onModuleDestroy();
    database.sqlite.close();
    jest.useRealTimers();
  });

  it('publishes the create before the queued delete and leaves no timer', async () => {
    const creation = service.createWatcher(input);
    const deletion = transactions.runImmediateQueued(() => {
      const [watcher] = storage.listWatchersSync(input.projectId);
      expect(watcher?.name).toBe(input.name);
      expect(runner.isWatcherRunning(watcher.id)).toBe(true);

      service.deleteWatcherInTransaction(watcher.id);
      expect(runner.isWatcherRunning(watcher.id)).toBe(true);
      return watcher.id;
    });

    const [watcher, deletedId] = await Promise.all([creation, deletion]);
    expect(deletedId).toBe(watcher.id);
    expect(await storage.getWatcher(watcher.id)).toBeNull();
    expect(runner.isWatcherRunning(watcher.id)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('discards runtime changes when the owner rolls back', async () => {
    const existing = await service.createWatcher(input);
    const rollback = new Error('Abort changes');
    let newId = '';
    await expect(
      transactions.runImmediateQueued(() => {
        const created = service.createWatcherInTransaction({ ...input, name: 'Rolled back' });
        newId = created.id;
        service.deleteWatcherInTransaction(existing.id);
        expect(runner.isWatcherRunning(existing.id)).toBe(true);
        expect(runner.isWatcherRunning(newId)).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);

    expect(await storage.getWatcher(newId)).toBeNull();
    expect(await storage.getWatcher(existing.id)).toEqual(existing);
    expect(runner.isWatcherRunning(existing.id)).toBe(true);
    expect(runner.isWatcherRunning(newId)).toBe(false);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('publishes only the surviving changes when a joined savepoint rolls back', async () => {
    const rollback = new Error('Abort joined write');
    const watcher = await transactions.runImmediateQueued(() => {
      expect(() =>
        transactions.runInSavepoint(() => {
          service.createWatcherInTransaction({ ...input, name: 'Rolled back' });
          throw rollback;
        }),
      ).toThrow(rollback);
      const created = service.createWatcherInTransaction(input);
      expect(runner.isWatcherRunning(created.id)).toBe(false);
      return created;
    });

    expect(await storage.listWatchers(input.projectId)).toEqual([watcher]);
    expect(runner.isWatcherRunning(watcher.id)).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('uses the final committed row when the owner changes a watcher again', async () => {
    const { watcherId, update } = await transactions.runImmediateQueued(() => {
      const created = service.createWatcherInTransaction(input);
      const update = storage.updateWatcher(created.id, { enabled: false });
      return { watcherId: created.id, update };
    });
    await update;

    expect(await storage.getWatcher(watcherId)).toMatchObject({ enabled: false });
    expect(runner.isWatcherRunning(watcherId)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});
