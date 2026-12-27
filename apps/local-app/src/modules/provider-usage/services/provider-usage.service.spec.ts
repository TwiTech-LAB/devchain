import {
  PROVIDER_USAGE_SETTINGS_DEFAULTS,
  type ProviderUsageSettings,
  type UsageWindow,
} from '@devchain/shared';
import type { EventsService } from '../../events/services/events.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { SettingsService } from '../../settings/services/settings.service';
import type { SessionRowStore } from '../../storage/sessions/session-row.store';
import type {
  ProviderUsageAccount,
  ProviderUsageChecker,
  ProviderUsageCheckerKind,
  ProviderUsageCheckResult,
} from '../provider-usage.types';
import { ProviderLimitAnnouncer } from './provider-limit-announcer';
import type {
  ProviderUsageAccountsService,
  ResolvedUsageAccount,
} from './provider-usage-accounts.service';
import { PROVIDER_USAGE_TICK_MS, ProviderUsageService } from './provider-usage.service';

// Layer: service unit with fake checkers, accounts and sessions. The refresh rules
// are timing and concurrency decisions inside this service; deferred fake checks and
// fake timers make each decision observable without spawning a CLI.
const NOW = Date.parse('2026-10-17T12:00:00.000Z');
const FAKE_TOKEN = 'sk-ant-oat01-FAKE-TOKEN-VALUE';

const LOGIN = account('claude:login:/home/dev/.claude', 'claude-login');
const TOKEN = account('claude:token:abc123abc123', 'claude-token');
const CODEX = account('codex:/home/dev/.codex:none', 'codex');
const AGY = account('agy:/home/dev', 'agy');

const OK: ProviderUsageCheckResult = {
  kind: 'ok',
  windows: [{ id: '5h', label: '5 h', kind: '5h', usedPercent: 40, resetsAt: NOW / 1000 + 600 }],
  extras: [],
  plan: 'max',
  source: 'cli',
};

function account(key: string, kind: ProviderUsageCheckerKind): ProviderUsageAccount {
  const provider = kind.startsWith('claude') ? 'claude' : (kind as 'codex' | 'agy');
  return { key, provider, kind, label: key };
}

function resolved(target: ProviderUsageAccount): ResolvedUsageAccount {
  return {
    account: target,
    env: { HOME: '/home/dev', CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN },
    binPath: '/usr/bin/cli',
  };
}

/** A checker whose checks finish only when the test settles them. */
class DeferredChecker implements ProviderUsageChecker {
  readonly calls: string[] = [];
  private readonly pending: Array<{
    resolve: (result: ProviderUsageCheckResult) => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(readonly kind: ProviderUsageCheckerKind) {}

  check(target: ProviderUsageAccount): Promise<ProviderUsageCheckResult> {
    this.calls.push(target.key);
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
  }

  settle(result: ProviderUsageCheckResult = OK): void {
    this.pending.shift()?.resolve(result);
  }

  fail(error: Error): void {
    this.pending.shift()?.reject(error);
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('ProviderUsageService', () => {
  let config: ProviderUsageSettings;
  let projectAccounts: ResolvedUsageAccount[];
  let runningAgents: Record<string, ProviderUsageAccount>;
  let checkers: Record<ProviderUsageCheckerKind, DeferredChecker>;
  let events: { publish: jest.Mock };
  let service: ProviderUsageService;

  function createService(kinds: ProviderUsageCheckerKind[]): ProviderUsageService {
    const accounts = {
      listForProject: jest.fn(async () => projectAccounts),
      listEnabledAgentAccounts: jest.fn(async () => ({
        accounts: projectAccounts.map(({ account }) => ({
          account,
          agents: [{ id: 'a1', trackId: null }],
        })),
        unresolvedTrackIds: new Set(),
      })),
      resolveForAgent: jest.fn(async (agentId: string) =>
        runningAgents[agentId]
          ? {
              ...resolved(runningAgents[agentId]),
              agent: { projectId: 'p1', trackId: null, disabled: false },
            }
          : null,
      ),
    } as unknown as ProviderUsageAccountsService;
    const settings = { getProviderUsageConfig: () => config } as unknown as SettingsService;
    const sessionRows = {
      listActiveSessions: () => Object.keys(runningAgents).map((agentId) => ({ agentId })),
    } as unknown as SessionRowStore;
    return new ProviderUsageService(
      accounts,
      settings,
      sessionRows,
      events as unknown as EventsService,
      new ProviderLimitAnnouncer(
        accounts,
        new ProjectChangeJournal(),
        {} as ConstructorParameters<typeof ProviderLimitAnnouncer>[2],
      ),
      kinds.map((kind) => checkers[kind]),
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate'] });
    config = { ...PROVIDER_USAGE_SETTINGS_DEFAULTS };
    projectAccounts = [resolved(LOGIN), resolved(CODEX)];
    runningAgents = {};
    checkers = {
      'claude-login': new DeferredChecker('claude-login'),
      'claude-token': new DeferredChecker('claude-token'),
      codex: new DeferredChecker('codex'),
      agy: new DeferredChecker('agy'),
    };
    events = { publish: jest.fn().mockResolvedValue(null) };
    service = createService(['claude-login', 'claude-token', 'codex', 'agy']);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  it('returns the cache at once and checks only accounts older than maxAgeSec', async () => {
    const first = await service.getProjectUsage('p1', 60);
    expect(first.accounts.map((a) => [a.accountKey, a.state])).toEqual([
      [LOGIN.key, 'stale'],
      [CODEX.key, 'stale'],
    ]);
    expect(checkers['claude-login'].calls).toEqual([LOGIN.key]);

    checkers['claude-login'].settle();
    await flush();
    const second = await service.getProjectUsage('p1', 60);
    expect(second.accounts[0]).toMatchObject({ state: 'ok', plan: 'max', windows: OK.windows });
    expect(checkers['claude-login'].calls).toHaveLength(1);
    expect(events.publish).toHaveBeenCalledWith('provider-usage.updated', {
      accountKey: LOGIN.key,
    });

    jest.advanceTimersByTime(60_000);
    await service.getProjectUsage('p1', 60);
    expect(checkers['claude-login'].calls).toHaveLength(2);
  });

  it('checks nothing on a GET without maxAgeSec', async () => {
    await service.getProjectUsage('p1');
    expect(checkers['claude-login'].calls).toEqual([]);
  });

  it('runs one check per account at a time', async () => {
    const first = service.requestCheck(resolved(LOGIN));
    const second = service.requestCheck(resolved(LOGIN));
    expect(second).toBe(first);
    await flush();
    expect(checkers['claude-login'].calls).toEqual([LOGIN.key]);
  });

  it('runs at most two checks in parallel on the machine', async () => {
    void service.requestCheck(resolved(LOGIN));
    void service.requestCheck(resolved(CODEX));
    void service.requestCheck(resolved(AGY));
    await flush();
    expect(checkers.agy.calls).toEqual([]);

    checkers.codex.settle();
    await flush();
    expect(checkers.agy.calls).toEqual([AGY.key]);
  });

  it('checks the accounts of running sessions older than runningMaxAgeMin', async () => {
    runningAgents = { a1: LOGIN };
    await service.tick();
    expect(checkers['claude-login'].calls).toEqual([LOGIN.key]);
    expect(checkers.codex.calls).toEqual([]);
    checkers['claude-login'].settle();
    await flush();

    jest.advanceTimersByTime((config.runningMaxAgeMin * 60_000) / 2);
    await service.tick();
    expect(checkers['claude-login'].calls).toHaveLength(1);

    jest.advanceTimersByTime((config.runningMaxAgeMin * 60_000) / 2);
    await service.tick();
    expect(checkers['claude-login'].calls).toHaveLength(2);
  });

  it('runs the tick every minute once the module starts', async () => {
    runningAgents = { a1: LOGIN };
    service.onModuleInit();
    jest.advanceTimersByTime(PROVIDER_USAGE_TICK_MS);
    await flush();
    expect(checkers['claude-login'].calls).toEqual([LOGIN.key]);
  });

  it('never checks a token account from a GET', async () => {
    projectAccounts = [resolved(TOKEN)];
    await service.getProjectUsage('p1', 15);
    expect(checkers['claude-token'].calls).toEqual([]);
  });

  it('checks a running token account at most every tokenCheckMinutes', async () => {
    runningAgents = { a1: TOKEN };
    await service.tick();
    checkers['claude-token'].settle();
    await flush();

    jest.advanceTimersByTime(config.runningMaxAgeMin * 60_000);
    await service.tick();
    expect(checkers['claude-token'].calls).toHaveLength(1);

    jest.advanceTimersByTime((config.tokenCheckMinutes - config.runningMaxAgeMin) * 60_000);
    await service.tick();
    expect(checkers['claude-token'].calls).toHaveLength(2);
  });

  it('stops token checks when tokenCheckMinutes is 0', async () => {
    config = { ...config, tokenCheckMinutes: 0 };
    runningAgents = { a1: TOKEN };
    await service.tick();
    expect(checkers['claude-token'].calls).toEqual([]);
  });

  it('checks nothing and returns no accounts when disabled', async () => {
    config = { ...config, enabled: false };
    runningAgents = { a1: LOGIN };
    await service.tick();
    expect(await service.getProjectUsage('p1', 15)).toEqual({ accounts: [], config });
    expect(checkers['claude-login'].calls).toEqual([]);
  });

  it('reports 0% and no reset time once a window reset has passed', async () => {
    void service.requestCheck(resolved(LOGIN));
    await flush();
    checkers['claude-login'].settle();
    await flush();

    jest.advanceTimersByTime(600_000);
    const { accounts } = await service.getProjectUsage('p1');
    expect(accounts[0].windows[0]).toMatchObject({ usedPercent: 0, resetsAt: null });
  });

  it('keeps the last good windows on a failure and redacts env values', async () => {
    void service.requestCheck(resolved(LOGIN));
    await flush();
    checkers['claude-login'].settle();
    await flush();

    jest.advanceTimersByTime(60_000);
    void service.getProjectUsage('p1', 15);
    await flush();
    checkers['claude-login'].fail(new Error(`401 for Bearer ${FAKE_TOKEN}`));
    await flush();

    const response = await service.getProjectUsage('p1');
    expect(response.accounts[0]).toMatchObject({
      state: 'error',
      windows: OK.windows,
      error: '401 for Bearer [redacted]',
    });
    expect(JSON.stringify(response)).not.toContain(FAKE_TOKEN);
  });

  it('reports an account without a checker as unsupported and never checks it', async () => {
    service = createService(['claude-login']);
    const { accounts } = await service.getProjectUsage('p1', 15);
    expect(accounts[1]).toMatchObject({ accountKey: CODEX.key, state: 'unsupported' });
    expect(checkers.codex.calls).toEqual([]);
  });

  it('reports a checker that finds the CLI unsupported and drops the last good windows', async () => {
    void service.requestCheck(resolved(LOGIN));
    await flush();
    checkers['claude-login'].settle();
    await flush();

    jest.advanceTimersByTime(60_000);
    void service.getProjectUsage('p1', 15);
    await flush();
    checkers['claude-login'].settle({ kind: 'unsupported', error: 'CLI too old' });
    await flush();

    const { accounts } = await service.getProjectUsage('p1');
    expect(accounts[0]).toMatchObject({
      state: 'unsupported',
      error: 'CLI too old',
      windows: [],
      fetchedAt: null,
    });
  });

  describe('limit warnings', () => {
    const HOUR = 3_600_000;
    const RESET_MS = NOW + HOUR;

    function usageWindow(usedPercent: number, overrides: Partial<UsageWindow> = {}): UsageWindow {
      return {
        id: '5h',
        label: '5-hour limit',
        kind: '5h',
        usedPercent,
        resetsAt: RESET_MS / 1000,
        ...overrides,
      };
    }
    const weekly = (usedPercent: number, overrides: Partial<UsageWindow> = {}) =>
      usageWindow(usedPercent, { id: 'weekly', label: 'Weekly', kind: 'weekly', ...overrides });
    const usage = (windows: UsageWindow[], extras: UsageWindow[] = []) =>
      ({ kind: 'ok', windows, extras, plan: null, source: 'cli' }) as const;

    async function check(result: ProviderUsageCheckResult | Error): Promise<void> {
      void service.requestCheck(resolved(CODEX));
      await flush();
      if (result instanceof Error) checkers.codex.fail(result);
      else checkers.codex.settle(result);
      await flush();
    }

    async function warnings() {
      return (await service.getProjectLimits('p1'))?.accounts[0].windows ?? [];
    }

    it.each([
      [
        '89-90-89 as one warning',
        [89, 90, 89, 90, 84],
        [0, 'near_limit', 'near_limit', 'near_limit', 0],
      ],
      ['100-95-100 as a change of level', [100, 95, 100], ['exhausted', 'near_limit', 'exhausted']],
    ])('reports %s', async (_case, percents, expected) => {
      const seen = [];
      for (const percent of percents) {
        await check(usage([usageWindow(percent)]));
        seen.push((await warnings())[0]?.state ?? 0);
      }
      expect(seen).toEqual(expected);
    });

    it('describes the account and the window without the account key', async () => {
      await check(usage([usageWindow(93.4)]));
      const limits = await service.getProjectLimits('p1');
      expect(limits).toEqual({
        accounts: [
          {
            ref: expect.stringMatching(/^[0-9a-f]{12}$/),
            provider: 'codex',
            account: CODEX.label,
            agentIds: ['a1'],
            agentCount: 1,
            windows: [
              {
                windowRef: expect.stringMatching(/^[0-9a-f]{12}$/),
                window: '5h',
                scope: 'account',
                state: 'near_limit',
                remainingPercent: 7,
                resetsAt: new Date(RESET_MS).toISOString(),
                observedAt: new Date(NOW).toISOString(),
              },
            ],
          },
        ],
        details: 'provider-usage.get',
      });
    });

    it.each([
      ['only the full 5-hour window', 120, 10, ['5h']],
      ['only the full week', 10, 100, ['weekly']],
      ['both full windows', 100, 100, ['5h', 'weekly']],
    ])('shows %s', async (_case, fiveHour, week, expected) => {
      await check(usage([usageWindow(fiveHour), weekly(week)]));
      const windows = await warnings();
      expect(windows.map(({ window }) => window)).toEqual(expected);
      expect(windows.every(({ remainingPercent }) => remainingPercent === 0)).toBe(true);
    });

    it('keeps two model windows of one kind apart', async () => {
      const models = (a: number, b: number) =>
        usage(
          [],
          [
            weekly(a, { id: 'weekly-a', label: 'Model A' }),
            weekly(b, { id: 'weekly-b', label: 'Model B' }),
          ],
        );
      await check(models(100, 20));
      expect(await warnings()).toMatchObject([{ scope: 'model', label: 'Model A' }]);

      await check(models(100, 95));
      const [a, b] = await warnings();
      expect(b).toMatchObject({ window: a.window, scope: 'model', label: 'Model B' });
      expect(a.windowRef).not.toBe(b.windowRef);

      await check(models(5, 95));
      expect(await warnings()).toEqual([b]);
    });

    it('waits for a good check after the reset time instead of reporting a recovery', async () => {
      await check(usage([usageWindow(100)]));
      const [before] = await warnings();
      jest.setSystemTime(RESET_MS);
      const reads = checkers.codex.calls.length;
      expect(await warnings()).toEqual([{ ...before, resetDue: true, unverified: true }]);
      expect(checkers.codex.calls).toHaveLength(reads);
      const { accounts } = await service.getProjectUsage('p1');
      expect(accounts[1].windows[0]).toMatchObject({ usedPercent: 0, resetsAt: null });

      await check(new Error('offline'));
      expect(await warnings()).toEqual([{ ...before, resetDue: true, unverified: true }]);

      await check(usage([usageWindow(3, { resetsAt: (RESET_MS + HOUR) / 1000 })]));
      expect(await service.getProjectLimits('p1')).toBeNull();
    });

    it('marks a passed reset time alone while the data is still recent', async () => {
      await check(usage([usageWindow(100, { resetsAt: NOW / 1000 + 60 })]));
      jest.setSystemTime(NOW + 60_000);
      const [warning] = await warnings();
      expect(warning.resetDue).toBe(true);
      expect(warning).not.toHaveProperty('unverified');
    });

    it.each<[string, ProviderUsageCheckResult | Error]>([
      ['a failed check', new Error('offline')],
      ['a logged-out account', { kind: 'not-available', error: 'Not logged in' }],
      ['an unsupported CLI', { kind: 'unsupported', error: 'CLI too old' }],
      ['a good check without the window', usage([weekly(10)])],
    ])('keeps the last good reading as unverified after %s', async (_case, result) => {
      await check(usage([usageWindow(100)]));
      const [before] = await warnings();
      jest.setSystemTime(NOW + 60_000);
      await check(result);
      expect(await warnings()).toEqual([{ ...before, unverified: true }]);
    });

    it('marks data older than openProjectMaxAgeMin as unverified', async () => {
      await check(usage([usageWindow(100)]));
      jest.setSystemTime(NOW + config.openProjectMaxAgeMin * 60_000 - 1);
      expect((await warnings())[0]).not.toHaveProperty('unverified');
      jest.setSystemTime(NOW + config.openProjectMaxAgeMin * 60_000);
      expect((await warnings())[0]).toMatchObject({ unverified: true });
    });

    it.each([
      ['its reset time', RESET_MS / 1000, RESET_MS],
      ['its last good reading when it has no reset time', null, NOW],
    ])('forgets a warning without good data 24 hours after %s', async (_case, resetsAt, from) => {
      await check(usage([usageWindow(100, { resetsAt })]));
      jest.setSystemTime(from + 24 * HOUR - 1);
      await check(new Error('offline'));
      expect(await warnings()).toHaveLength(1);

      jest.setSystemTime(from + 24 * HOUR);
      expect(await service.getProjectLimits('p1')).toBeNull();
      // A forgotten warning no longer lowers the threshold.
      await check(usage([usageWindow(87)]));
      expect(await service.getProjectLimits('p1')).toBeNull();
    });

    it('drops a result that arrives after the checks were switched off', async () => {
      void service.requestCheck(resolved(CODEX));
      await flush();
      config = { ...config, enabled: false };
      checkers.codex.settle(usage([usageWindow(100)]));
      await flush();
      config = { ...config, enabled: true };
      expect(await service.getProjectLimits('p1')).toBeNull();
    });
  });
});
