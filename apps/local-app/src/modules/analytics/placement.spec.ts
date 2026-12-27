import type { RunLink, RunTime } from '../storage/sessions/session-usage.store';
import { placeUsage } from './placement';
import type { PricedModel } from './usage-summary';

const model = (name: string, tokens: number, usd: number | null = tokens): PricedModel => ({
  model: name,
  evidence: 'request',
  input: tokens,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  requestCount: 1,
  firstSeenAt: null,
  lastSeenAt: null,
  recordedCostUsd: null,
  nativeAmount: null,
  nativeUnit: null,
  estimate: { usd, incomplete: false, notes: [] },
});
const run = (runId: string, models: PricedModel[]) => ({
  runId,
  startedAt: '2026-01-01T23:00:00.000Z',
  models,
});
const link = (runId: string, phaseIds: string[], correctionPhaseIds: string[] = []): RunLink => ({
  runId,
  phaseIds,
  correctionPhaseIds,
});
const time = (runId: string, phaseId: string | null, ms: number, extra: Partial<RunTime> = {}) => ({
  runId,
  phaseId,
  correction: false,
  day: '2026-01-02',
  ms,
  ...extra,
});

// Pure rules over the stored links and times, so no database is needed.
describe('placeUsage', () => {
  type Row = [
    phase: string | null,
    tokens: number,
    exact: boolean,
    correction: boolean,
    day: string,
  ];
  const cases: [string, string[], string[], RunTime[], Row[]][] = [
    ['an exact run', ['P'], [], [time('r', 'P', 5)], [['P', 100, true, false, '2026-01-02']]],
    [
      'a run with time on one phase and no link',
      [],
      [],
      [time('r', 'P', 5)],
      [['P', 100, true, false, '2026-01-02']],
    ],
    [
      'one link with time elsewhere',
      ['P'],
      [],
      [time('r', 'Q', 5)],
      [['Q', 100, false, false, '2026-01-02']],
    ],
    [
      'a shared run over two days',
      ['P', 'Q'],
      [],
      [time('r', 'P', 1), time('r', 'Q', 3, { day: '2026-01-03' })],
      [
        ['P', 25, false, false, '2026-01-02'],
        ['Q', 75, false, false, '2026-01-03'],
      ],
    ],
    [
      'time on a backlog epic',
      ['P'],
      [],
      [time('r', 'P', 3), time('r', null, 1)],
      [
        ['P', 75, false, false, '2026-01-02'],
        [null, 25, false, false, '2026-01-02'],
      ],
    ],
    [
      'one link with all time on a backlog epic',
      ['P'],
      [],
      [time('r', null, 1)],
      [[null, 100, false, false, '2026-01-02']],
    ],
    ['no time with one link', ['P'], [], [], [['P', 100, true, false, '2026-01-01']]],
    [
      'no time with several links',
      ['P', 'Q'],
      ['P'],
      [],
      [[null, 100, false, false, '2026-01-01']],
    ],
    ['no time and no link', [], [], [], [[null, 100, false, false, '2026-01-01']]],
    [
      'corrections with time, whatever the links say',
      ['P'],
      ['P'],
      [time('r', 'P', 9), time('r', 'P', 1, { correction: true })],
      [
        ['P', 90, true, false, '2026-01-02'],
        ['P', 10, true, true, '2026-01-02'],
      ],
    ],
    ['a correction with no time', ['P'], ['P'], [], [['P', 100, true, true, '2026-01-01']]],
    [
      'time on a remediation epic with no known phase',
      [],
      [],
      [time('r', null, 1, { correction: true })],
      [[null, 100, false, false, '2026-01-02']],
    ],
  ];
  it.each(cases)('places %s', (_, phaseIds, corrections, times, expected) => {
    const links = phaseIds.length ? [link('r', phaseIds, corrections)] : [];
    const placed = placeUsage([run('r', [model('m', 100)])], links, times);
    expect(
      placed.map((row) => [row.phaseId, row.tokens, row.exact, row.correction, row.day]),
    ).toEqual(expected);
    placed.forEach((row, index) => expect(row.usd).toBeCloseTo(expected[index][1], 9));
  });

  it('keeps the dollars and the whole tokens of each model over a mixed set of runs', () => {
    const runs = [
      run('thirds', [model('alpha', 100, 0.1), model('beta', 1, 7)]),
      run('sevenths', [model('alpha', 4_956_697_713, 2077.31), model('mystery', 11, null)]),
      run('exact', [model('beta', 13, 0.3)]),
      run('untied', [model('alpha', 17, 0.7), model('mystery', 5, null)]),
    ];
    const times = [
      ...['P', 'Q', null].map((phaseId) => time('thirds', phaseId, 1)),
      ...[1, 1, 2, 3].map((ms, i) => time('sevenths', ['P', 'Q', 'S', null][i], ms)),
    ];
    const placed = placeUsage(runs, [link('exact', ['P']), link('untied', ['P', 'Q'])], times);
    for (const name of ['alpha', 'beta', 'mystery']) {
      const stored = runs.flatMap((r) => r.models).filter((row) => row.model === name);
      const parts = placed.filter((row) => row.model === name);
      const sum = (values: (number | null)[]) => values.reduce<number>((a, b) => a + (b ?? 0), 0);
      expect(sum(parts.map((row) => row.tokens))).toBe(sum(stored.map((row) => row.input)));
      expect(sum(parts.map((row) => row.usd))).toBeCloseTo(
        sum(stored.map((row) => row.estimate.usd)),
        6,
      );
      expect(parts.every((row) => Number.isInteger(row.tokens) && row.tokens >= 0)).toBe(true);
    }
    expect(placed.filter((row) => row.model === 'mystery')).toHaveLength(5);
    for (const row of placed.filter((r) => r.model === 'mystery'))
      expect(row).toMatchObject({ usd: null, incomplete: true });
  });
});
