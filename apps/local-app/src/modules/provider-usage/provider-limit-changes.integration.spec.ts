import {
  PROVIDER_USAGE_SETTINGS_DEFAULTS,
  type ProviderUsageSettings,
  type UsageWindow,
} from '@devchain/shared';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createTrackInput } from '../../../test/factories/track';
import { createTestDatabase } from '../../common/test/test-database.helper';
import type { EventsService } from '../events/services/events.service';
import type { ProjectFactEntry } from '../project-changes/project-change-entry';
import type { ProjectChangeEntityGroup } from '../project-changes/project-change-groups';
import { ProjectChangeJournal, QUIET_AFTER_MS } from '../project-changes/project-change-journal';
import {
  ProjectChangesReadService,
  type ProjectChangesPage,
  type ProjectChangesReset,
} from '../project-changes/project-changes-read.service';
import {
  FOLD_MS,
  ProjectChangesWaitService,
} from '../projects/services/project-changes-wait.service';
import {
  StoredProjectChangeLookup,
  type ProjectChangesService,
} from '../projects/services/project-changes.service';
import type { SettingsService } from '../settings/services/settings.service';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import type { ProviderUsageCheckResult } from './provider-usage.types';
import { ProviderLimitAnnouncer } from './services/provider-limit-announcer';
import { ProviderUsageAccountsService } from './services/provider-usage-accounts.service';
import { ProviderUsageService } from './services/provider-usage.service';

const NOW = Date.parse('2026-10-17T12:00:00.000Z');
const HOUR = 3_600_000;
const RESET_MS = NOW + HOUR;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function usageWindow(usedPercent: number, overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: 'weekly',
    label: 'Weekly limit',
    kind: 'weekly',
    usedPercent,
    resetsAt: RESET_MS / 1000,
    ...overrides,
  };
}

function usage(windows: UsageWindow[], extras: UsageWindow[] = []): ProviderUsageCheckResult {
  return { kind: 'ok', windows, extras, plan: null, source: 'cli' };
}

// Layer: service integration over real rows, the real journal and its read service. Who is told
// depends on agents, tracks, sessions and generations together, which mocks would only restate.
describe('Provider limits in the change feed', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let sessionRows: SessionRowStore;
  let journal: ProjectChangeJournal;
  let accounts: ProviderUsageAccountsService;
  let service: ProviderUsageService;
  let feed: ProjectChangesReadService;
  let providerId: string;
  let config: ProviderUsageSettings;
  let runCheck: jest.Mock<Promise<ProviderUsageCheckResult>, []>;

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate'] });
    const database = createTestDatabase();
    sqlite = database.sqlite;
    // The rows record into a journal of their own, so that this one holds only the limits.
    storage = new LocalStorageService(database.db);
    sessionRows = new SessionRowStore(database.db);
    journal = new ProjectChangeJournal();
    accounts = new ProviderUsageAccountsService(storage);
    config = { ...PROVIDER_USAGE_SETTINGS_DEFAULTS };
    runCheck = jest.fn(async () => usage([usageWindow(10)]));
    service = new ProviderUsageService(
      accounts,
      { getProviderUsageConfig: () => config } as unknown as SettingsService,
      sessionRows,
      { publish: jest.fn().mockResolvedValue(null) } as unknown as EventsService,
      new ProviderLimitAnnouncer(accounts, journal, storage),
      [{ kind: 'codex', check: runCheck }],
    );
    feed = new ProjectChangesReadService(journal, new StoredProjectChangeLookup(storage));
    ({ id: providerId } = await storage.createProvider({
      name: 'codex',
      binPath: '/usr/bin/codex',
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    sqlite.close();
  });

  /** A project whose agents use account `one`, and can change to account `two`. */
  async function createProject(name: string) {
    const { id } = await storage.createProject({
      name,
      description: null,
      rootPath: `/projects/${name}`,
      isTemplate: false,
    });
    const { id: profileId } = await storage.createAgentProfile({ projectId: id, name: 'Coder' });
    const createConfig = async (account: string) =>
      (
        await storage.createProfileProviderConfig({
          profileId,
          providerId,
          name: account,
          options: null,
          env: { CODEX_HOME: `/accounts/${account}` },
        })
      ).id;
    const one = await createConfig('one');
    const two = await createConfig('two');
    const createAgent = (trackId: string | null = null, providerConfigId = one) =>
      storage.runInSyncTransaction(() =>
        storage.createAgentInTransaction({
          projectId: id,
          profileId,
          providerConfigId,
          trackId,
          name: `Agent ${randomUUID()}`,
        }),
      );
    const createTrack = async (slug: string) =>
      (await storage.createTrack(createTrackInput(id, slug))).id;
    const main = await createAgent();
    return { id, profileId, one, two, main, createAgent, createTrack };
  }
  type TestProject = Awaited<ReturnType<typeof createProject>>;

  async function startSession(agentId: string): Promise<string> {
    const sessionId = randomUUID();
    await sessionRows.insertSession({
      sessionId,
      agentId,
      epicId: null,
      tmuxSessionName: sessionId,
      providerName: 'codex',
      now: new Date().toISOString(),
      admit: () => undefined,
    });
    return sessionId;
  }

  const endSession = (sessionId: string) =>
    sqlite.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(sessionId);

  async function tick(): Promise<void> {
    await service.tick();
    await flush();
  }

  /** Runs one check of the account of `project`'s Main agent. */
  async function check(
    { main }: TestProject,
    result: ProviderUsageCheckResult | Error | number,
  ): Promise<void> {
    if (result instanceof Error) runCheck.mockRejectedValueOnce(result);
    else {
      runCheck.mockResolvedValueOnce(
        typeof result === 'number' ? usage([usageWindow(result)]) : result,
      );
    }
    await service.requestCheck((await accounts.resolveForAgent(main.id))!);
  }

  /** A project with a running Main session that the last tick saw. */
  async function watchedProject(name = 'A') {
    const project = await createProject(name);
    const sessionId = await startSession(project.main.id);
    await tick();
    return { ...project, sessionId };
  }

  function entries({ id }: { id: string }): ProjectFactEntry[] {
    const { generation } = journal.readAfter(id, null, 0);
    return journal.readAfter(id, generation, 0).entries as ProjectFactEntry[];
  }

  const facts = (project: { id: string }) =>
    entries(project).map((entry) => ('reason' in entry ? entry.reason : entry.code));

  it('records each new level once, with closed values only', async () => {
    const project = await watchedProject();
    for (const percent of [89, 91, 92, 100, 95]) await check(project, percent);
    await check(project, usage([usageWindow(3, { resetsAt: null })]));

    expect(facts(project)).toEqual(['near_limit', 'exhausted', 'near_limit', 'usage_dropped']);
    const [first, , , last] = entries(project);
    expect(first).toEqual({
      seq: 1,
      at: NOW,
      kind: 'provider_limit',
      code: 'near_limit',
      trackId: null,
      ref: expect.stringMatching(/^[0-9a-f]{12}$/),
      counters: { agents: 1 },
      details: {
        provider: 'codex',
        window: 'weekly',
        windowRef: expect.stringMatching(/^[0-9a-f]{12}$/),
        scope: 'account',
        remainingPercent: 9,
        resetsAt: new Date(RESET_MS).toISOString(),
      },
    });
    expect(last).toMatchObject({
      code: 'cleared',
      ref: first.ref,
      details: { windowRef: first.details!.windowRef, remainingPercent: 97, resetsAt: null },
    });
  });

  it('stays silent without a new level, so that the quiet notice comes on time', async () => {
    const project = await watchedProject();
    await feed.read(project.id);
    for (const percent of [89, 90, 89, 90]) await check(project, percent);
    expect(facts(project)).toEqual(['near_limit']);

    const lookups = [
      jest.spyOn(storage, 'listAgents'),
      jest.spyOn(storage, 'isProjectAbandoned'),
      jest.spyOn(storage, 'getRemoteProjectBinding'),
    ];
    for (let minutes = 10; minutes < 60; minutes += 10) {
      jest.setSystemTime(NOW + minutes * 60_000);
      await check(project, 91 + minutes / 10);
      await tick();
    }
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
    jest.setSystemTime(NOW + QUIET_AFTER_MS - 1);
    journal.appendQuietNotices();
    expect(facts(project)).toEqual(['near_limit']);
    jest.setSystemTime(NOW + QUIET_AFTER_MS);
    journal.appendQuietNotices();
    expect(facts(project)).toEqual(['near_limit', 'no_changes']);
  });

  it('follows two projects and a track through a slow check, an ended session and a reset', async () => {
    const a = await createProject('A');
    const b = await createProject('B');
    const trackId = await a.createTrack('feature');
    const copy = await a.createAgent(trackId);
    const sessionA = await startSession(a.main.id);
    for (const { id } of [copy, b.main]) await startSession(id);

    let finish!: (result: ProviderUsageCheckResult) => void;
    runCheck.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await tick();
    endSession(sessionA);
    jest.setSystemTime(NOW + 50_000);
    await tick();
    expect([facts(a), facts(b)]).toEqual([[], []]);
    finish(usage([usageWindow(100)]));
    // The tick and the end of the check find the same difference.
    await Promise.all([service.tick(), flush()]);
    await tick();
    expect(runCheck).toHaveBeenCalledTimes(1);
    expect([facts(a), facts(b)]).toEqual([['exhausted'], ['exhausted']]);

    jest.setSystemTime(RESET_MS);
    await check(b, new Error('offline'));
    await tick();
    expect([facts(a), facts(b)]).toEqual([['exhausted'], ['exhausted']]);

    await check(b, 2);
    await tick();
    for (const project of [a, b]) expect(facts(project)).toEqual(['exhausted', 'window_reset']);
    for (const entry of entries(a)) {
      expect([entry.trackId, ...(entry.otherTrackIds ?? [])].sort()).toEqual(
        [null, trackId].sort(),
      );
      expect(entry.counters).toEqual({ agents: 2 });
    }
    expect(JSON.stringify(entries(a))).not.toContain(b.id);
    expect(JSON.stringify(entries(b))).not.toContain(a.id);

    const { cursor } = (await feed.read(a.id)) as ProjectChangesReset;
    await check(b, 100);
    const page = (await feed.read(a.id, { after: cursor })) as ProjectChangesPage;
    expect(page.groups).toMatchObject([
      { kind: 'provider_limit', steps: [{ code: 'exhausted', agents: 2, remainingPercent: 0 }] },
    ]);
  });

  it.each<[string, ProviderUsageCheckResult]>([
    ['a good check without the window', usage([])],
    ['a logout', { kind: 'not-available', error: 'Not logged in' }],
  ])('does not report %s as a recovery', async (_case, result) => {
    const project = await watchedProject();
    await check(project, 100);
    await check(project, result);
    await tick();
    expect(facts(project)).toEqual(['exhausted']);
  });

  it('forgets a warning without an entry, also when a good check follows', async () => {
    const project = await watchedProject();
    await check(project, 100);
    endSession(project.sessionId);
    jest.setSystemTime(RESET_MS + 24 * HOUR);
    await tick();
    await check(project, 3);
    expect(facts(project)).toEqual(['exhausted']);
    // A later warning of the same level is news again.
    await check(project, 100);
    expect(facts(project)).toEqual(['exhausted', 'exhausted']);
  });

  it('clears one of two model windows', async () => {
    const project = await watchedProject();
    const models = (a: number, b: number) =>
      usage(
        [],
        [
          usageWindow(a, { id: 'weekly-a', label: 'Model A' }),
          usageWindow(b, { id: 'weekly-b', label: 'Model B' }),
        ],
      );
    await check(project, models(100, 100));
    await check(project, models(4, 100));

    const [a, b, cleared] = entries(project);
    expect(facts(project)).toEqual(['exhausted', 'exhausted', 'usage_dropped']);
    expect(cleared.details).toMatchObject({ scope: 'model', windowRef: a.details!.windowRef });
    expect(b.details!.windowRef).not.toBe(a.details!.windowRef);
    expect(JSON.stringify(entries(project))).not.toContain('Model');
  });

  it('tells only a track that starts after Main was told', async () => {
    const project = await watchedProject();
    await check(project, 100);
    const trackId = await project.createTrack('late');
    await startSession((await project.createAgent(trackId)).id);
    await tick();
    await tick();
    expect(entries(project).map((entry) => [entry.trackId, entry.otherTrackIds])).toEqual([
      [null, undefined],
      [trackId, undefined],
    ]);
  });

  it.each<[string, (project: TestProject) => Promise<unknown>]>([
    [
      'changed to another account',
      ({ main, two }) => storage.updateAgent(main.id, { providerConfigId: two }),
    ],
    [
      'is disabled',
      async ({ main }) =>
        sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(main.id),
    ],
  ])('writes nothing to a project whose only agent %s', async (_case, leave) => {
    const a = await watchedProject('A');
    const b = await watchedProject('B');
    await check(b, 100);
    await tick();
    await leave(a);
    await check(b, 2);
    await tick();
    await check(b, 100);
    await tick();
    expect(facts(a)).toEqual(['exhausted']);
    expect(facts(b)).toEqual(['exhausted', 'usage_dropped', 'exhausted']);
  });

  it('gives 12 tracks one entry each and repeats only the part that was refused', async () => {
    const project = await createProject('A');
    const trackIds: string[] = [];
    for (let index = 0; index < 12; index++) {
      trackIds.push(await project.createTrack(`track-${index}`));
      await startSession((await project.createAgent(trackIds[index])).id);
    }
    const unrelated = await project.createTrack('unrelated');
    await startSession((await project.createAgent(unrelated, project.two)).id);
    await tick();

    const append = journal.append.bind(journal);
    let calls = 0;
    const spy = jest
      .spyOn(journal, 'append')
      .mockImplementation((...args) => (++calls === 2 ? null : append(...args)));
    await check(project, 100);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(entries(project)).toHaveLength(1);
    await tick();
    await tick();
    expect(spy).toHaveBeenCalledTimes(3);

    const told = entries(project).flatMap(({ trackId, otherTrackIds }) => [
      trackId,
      ...(otherTrackIds as string[]),
    ]);
    expect(told).toHaveLength(12);
    expect([...told].sort()).toEqual([...trackIds].sort());
  });

  it('tells the project again after a lost continuity', async () => {
    const project = await watchedProject();
    await check(project, 100);
    journal.replaceGeneration(project.id, 'continuity_lost');
    expect(facts(project)).toEqual([]);
    await tick();
    await tick();
    expect(facts(project)).toEqual(['exhausted']);
  });

  it('writes nothing while the project is on a VM and tells it again after its return', async () => {
    const project = await watchedProject();
    await check(project, 100);
    const remote = await storage.createRemote({
      name: 'VM',
      kind: 'address',
      baseUrl: 'https://vm.example',
    });
    await storage.createRemoteProjectBinding({ projectId: project.id, remoteId: remote.id });
    await storage.updateRemoteProjectBinding(project.id, { state: 'remote' });
    journal.replaceGeneration(project.id, 'owner_changed');
    endSession(project.sessionId);
    await tick();
    expect(facts(project)).toEqual([]);

    await storage.deleteRemoteProjectBinding(project.id);
    journal.replaceGeneration(project.id, 'owner_changed');
    await startSession(project.main.id);
    await tick();
    expect(facts(project)).toEqual(['exhausted']);
  });

  it('wakes a parked read of the told track and not one of another track', async () => {
    const project = await createProject('A');
    const trackId = await project.createTrack('told');
    const otherId = await project.createTrack('other');
    await startSession((await project.createAgent(trackId)).id);
    await tick();
    const waits = new ProjectChangesWaitService(
      feed as unknown as ProjectChangesService,
      feed,
      journal,
    );
    const park = async (track: string) => {
      const { cursor } = (await feed.read(project.id, { track })) as ProjectChangesReset;
      return waits.readOrWait(project.id, { after: cursor, track }, 20_000, true);
    };
    const [told, other] = [park(trackId), park(otherId)];
    await flush();
    expect(waits.stats.parked).toBe(2);

    await check(project, 100);
    jest.advanceTimersByTime(FOLD_MS);
    const { groups } = (await told) as ProjectChangesPage;
    expect((groups as ProjectChangeEntityGroup[]).map(({ kind }) => kind)).toEqual([
      'provider_limit',
    ]);
    expect(waits.stats.parked).toBe(1);
    waits.onModuleDestroy();
    // Its cursor moves past the entry, which it does not show.
    expect(await other).toMatchObject({ groups: [] });
  });

  it('writes nothing for checks that are switched off, also after they are on again', async () => {
    const project = await watchedProject();
    await check(project, 100);
    config = { ...config, enabled: false };
    service.handleSettingsChanged();
    await tick();
    config = { ...config, enabled: true };
    await tick();
    await check(project, 3);
    expect(facts(project)).toEqual(['exhausted']);
  });

  it('keeps a failed announcement for the next call and still serves the other project', async () => {
    const a = await watchedProject('A');
    const b = await watchedProject('B');
    jest.spyOn(storage, 'isProjectAbandoned').mockRejectedValueOnce(new Error('locked'));
    await check(b, 100);
    expect([facts(a), facts(b)]).toEqual([[], ['exhausted']]);
    await tick();
    expect([facts(a), facts(b)]).toEqual([['exhausted'], ['exhausted']]);
  });

  it('keeps the told level of a scope whose agent has no readable account at the moment', async () => {
    const a = await watchedProject('A');
    const b = await watchedProject('B');
    await check(b, 100);
    const read = storage.listProfileProviderConfigsByProfile.bind(storage);
    const spy = jest
      .spyOn(storage, 'listProfileProviderConfigsByProfile')
      .mockImplementation((id) =>
        id === a.profileId ? Promise.reject(new Error('replaced')) : read(id),
      );
    await check(b, 2);
    expect([facts(a), facts(b)]).toEqual([['exhausted'], ['exhausted', 'usage_dropped']]);
    spy.mockRestore();
    await tick();
    expect(facts(a)).toEqual(['exhausted', 'usage_dropped']);
  });
});
