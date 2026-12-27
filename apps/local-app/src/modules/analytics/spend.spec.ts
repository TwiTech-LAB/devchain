import { placeUsage } from './placement';
import { codingModel, spendPeriod, spendRole, summarizeSpend, type SpendEpic } from './spend';
import type { PricedModel } from './usage-summary';

const model = (name: string, output: number | null, extra: Partial<PricedModel> = {}) =>
  ({
    model: name,
    evidence: 'request',
    input: null,
    output,
    cacheRead: null,
    cacheWrite: null,
    requestCount: 1,
    firstSeenAt: null,
    lastSeenAt: null,
    recordedCostUsd: null,
    nativeAmount: null,
    nativeUnit: null,
    estimate: { usd: output, incomplete: false, notes: [] },
    ...extra,
  }) satisfies PricedModel;
const run = (runId: string, agentRole: string, models: PricedModel[]) => ({
  runId,
  agentRole,
  providerName: 'claude',
  startedAt: '2026-01-05T10:00:00.000Z',
  models,
});
const epic = (
  rootId: string,
  tasks: SpendEpic<object>['tasks'] = [],
  rows: SpendEpic<object>['rows'] = [],
): SpendEpic<object> => ({ item: { rootId }, finishedAt: null, reviewRounds: 0, tasks, rows });

// Pure sums over placed usage. The read itself is covered through the API.
describe('spend', () => {
  const now = Date.parse('2026-01-20T15:00:00.000Z');
  it.each([
    [{}, undefined, '2026-01-21'],
    [{ from: '2026-01-14T09:00:00Z' }, '2026-01-14', '2026-01-21'],
    [{ from: '2026-01-02T00:00:00+02:00', to: '2026-01-10T00:00:00Z' }, '2026-01-01', '2026-01-10'],
    [{ to: '2026-01-10T00:00:01Z' }, undefined, '2026-01-11'],
    [{ to: '9999-12-31T23:59:59Z' }, undefined, '2026-01-21'],
  ])('covers whole UTC days for %j', (range, from, to) => {
    expect(spendPeriod(range, now)).toEqual({
      from: from && `${from}T00:00:00.000Z`,
      to: `${to}T00:00:00.000Z`,
    });
  });

  it.each([
    ['architect', 'planning'],
    ['sub-architect', 'planning'],
    ['t2-sub-architect', 'planning'],
    ['coder', 'building'],
    ['code reviewer', 'review'],
    ['sub-reviewer', 'review'],
    ['epic manager', 'managing'],
    ['writer', 'other'],
    [null, 'other'],
  ])('maps the role %s to %s', (slug, role) => {
    expect(spendRole(slug)).toBe(role);
  });

  it.each([
    ['adds the rows of a model first', [model('a', 6), model('b', 9), model('a', 4)], 'a'],
    ['skips unnamed usage', [model('', 50, { evidence: 'none' }), model('b', 1)], 'b'],
    ['has none without a named model', [model('', 50, { evidence: 'none' })], null],
    ['has none without usage', [], null],
  ])('the coding model %s', (_, models, expected) => {
    expect(codingModel(models)).toBe(expected);
  });

  it.each([
    ['2026-01-01', 'day', ['2026-01-05', '2026-01-06']],
    ['2025-12-01', 'week', ['2026-01-05']],
  ])('groups a period from %s by %s', (from, unit, starts) => {
    const placed = placeUsage(
      [
        run('monday', 'coder', [model('a', 1)]),
        { ...run('tuesday', 'coder', [model('a', 2)]), startedAt: '2026-01-06T01:00:00.000Z' },
      ],
      [],
      [],
    );
    const { days } = summarizeSpend(
      placed,
      [],
      [],
      { from: `${from}T00:00:00.000Z`, to: '2026-01-08T00:00:00.000Z' },
      from,
    );
    expect(days.unit).toBe(unit);
    expect(days.buckets.map((bucket) => bucket.start)).toEqual(
      starts.map((day) => `${day}T00:00:00.000Z`),
    );
  });

  it.each([
    ['the first delivery', null, 5, { usd: null, tokens: 7, incomplete: true }],
    ['the corrections', 7, null, { usd: 7, tokens: 7, incomplete: false }],
  ])('keeps a missing price of %s in its own part', (_, first, fix, original) => {
    const priced = (usd: number | null) => ({ estimate: { usd, incomplete: false, notes: [] } });
    const runs = [
      run('first', 'coder', [model('a', 7, priced(first))]),
      run('fix', 'coder', [model('b', 5, priced(fix))]),
    ];
    const links = runs.map(({ runId }) => ({
      runId,
      phaseIds: ['P'],
      correctionPhaseIds: runId === 'fix' ? ['P'] : [],
    }));
    const period = { from: '2026-01-05T00:00:00.000Z', to: '2026-01-06T00:00:00.000Z' };
    const result = summarizeSpend(
      placeUsage(runs, links, []),
      [epic('P')],
      runs,
      period,
      period.from,
    );
    const corrections = { usd: fix, tokens: 5, incomplete: fix === null };
    for (const parts of [result, result.days.buckets[0], result.epics[0]])
      expect(parts).toMatchObject({ original, corrections });
    expect(result.total).toEqual({ usd: first ?? fix, tokens: 12, incomplete: true });
  });

  it('counts each task under the model that submitted it first, and gives other models no task', () => {
    const runs = [
      run('large', 'coder', [model('large', 10), model('helper', 2)]),
      run('small', 'coder', [model('small', 7)]),
      run('manager', 'epic manager', [model('large', 90)]),
      run('hidden', 'coder', [model('large', 1000)]),
    ];
    const attempt = (submitRowId: string, outcome: 'accepted' | 'returned' | 'open') => ({
      submitRowId,
      outcome,
    });
    const reopening = { rowId: 'r', acceptedRowId: 'a' };
    const epics = [
      epic(
        'P',
        [
          {
            attempts: [attempt('s1', 'accepted')],
            reopenings: [reopening],
            firstPassAccepted: true,
          },
          {
            attempts: [attempt('s2', 'returned'), attempt('s4', 'accepted')],
            reopenings: [],
            firstPassAccepted: false,
          },
          { attempts: [attempt('s3', 'open')], reopenings: [], firstPassAccepted: false },
          { attempts: [attempt('no-run', 'accepted')], reopenings: [], firstPassAccepted: true },
          { attempts: [], reopenings: [], firstPassAccepted: false },
        ],
        [
          ...['s1', 's2', 's3'].map((id) => ({ id, actorRunId: 'large' })),
          { id: 's4', actorRunId: 'small' },
          { id: 'no-run', actorRunId: null },
        ],
      ),
      epic('Q'),
    ];
    const linked = (runId: string, phaseId: string) => ({
      runId,
      phaseIds: [phaseId],
      correctionPhaseIds: [],
    });
    const placed = placeUsage(
      runs,
      [
        linked('large', 'P'),
        linked('small', 'Q'),
        linked('manager', 'P'),
        linked('hidden', 'not listed'),
      ],
      [],
    );
    const result = summarizeSpend(
      placed,
      epics,
      runs,
      { to: '2026-01-08T00:00:00.000Z' },
      '2026-01-01T00:00:00.000Z',
    );
    expect(result.codingModels).toEqual([
      {
        provider: 'claude',
        model: 'large',
        tasks: 3,
        decided: 2,
        acceptedFirst: 1,
        reopened: 1,
        usd: 12,
        tokens: 12,
        incomplete: false,
      },
      {
        provider: 'claude',
        model: 'small',
        tasks: 0,
        decided: 0,
        acceptedFirst: 0,
        reopened: 0,
        usd: 7,
        tokens: 7,
        incomplete: false,
      },
    ]);
    expect(result.epics.map((e) => e.codingModels)).toEqual([['large'], ['small']]);
  });
});
