import type { AnalyticsSpendEpicDto } from '@/modules/analytics/analytics.dto';
import { spendEpic as epic, spendCell as cell } from '@/ui/lib/analytics-spend-list.fixture';
import {
  formatAmount,
  matchesFilter,
  searchEpics,
  sortEpics,
  spendTotals,
} from './analytics-spend-list';
import { measured, sumAmounts, wholeOf, type SpendFilter } from './analytics-quick';

const first = epic({
  rootId: 'aaaa1111',
  title: 'Alpha',
  createdAt: '2026-12-01T00:00:00.000Z',
  finishedAt: '2026-12-23T10:00:00.000Z',
  cells: [
    cell({ role: 'planning', provider: 'claude', model: 'opus', usd: 6, tokens: 600 }),
    cell({ role: 'building', provider: 'codex', model: 'astra', usd: 3, tokens: 300 }),
  ],
  original: { usd: 7, tokens: 700, incomplete: false },
  corrections: { usd: 2, tokens: 200, incomplete: false },
  exact: { usd: 3, tokens: 300, incomplete: false },
  estimated: { usd: 6, tokens: 600, incomplete: false },
});
const second = epic({
  rootId: 'bbbb2222',
  title: 'Beta',
  createdAt: '2026-12-02T00:00:00.000Z',
  remediationCount: 1,
  finishedAt: '2026-12-26T23:00:00.000Z',
  codingModels: ['opus'],
  cells: [
    cell({ role: 'building', provider: 'claude', model: 'opus', usd: 11, tokens: 100 }),
    cell({ role: 'building', provider: 'claude', model: 'sonnet', usd: 2, tokens: 50 }),
  ],
  original: { usd: 13, tokens: 150, incomplete: false },
  exact: { usd: 7, tokens: 75, incomplete: false },
  estimated: { usd: 6, tokens: 75, incomplete: false },
});
const unpriced = epic({
  rootId: 'cccc3333',
  title: 'Gamma',
  unclassified: true,
  createdAt: '2026-12-03T00:00:00.000Z',
  statusMeaning: 'active',
  statusLabel: 'In Progress',
  cells: [
    cell({
      role: 'other',
      provider: 'agy',
      model: 'neon',
      usd: null,
      tokens: 40,
      incomplete: true,
    }),
  ],
});
const all = [first, second, unpriced];

describe('spendTotals', () => {
  it.each([
    ['several epics', [first, second], 22, 1050, 11, false],
    ['a missing price', [first, unpriced], 9, 940, 4.5, true],
    ['one epic', [first], 9, 900, null, false],
    ['an empty selection', [], null, 0, null, false],
  ] as const)('adds up %s', (_, epics, usd, tokens, average, incomplete) => {
    const totals = spendTotals(epics, 'cost', null);
    expect(totals.total).toEqual({ usd, tokens, incomplete });
    expect(totals.average).toBe(average);
    for (const parts of [totals.roles.map((r) => r.amount), totals.providers]) {
      expect(sumAmounts(parts)).toMatchObject({ usd, tokens });
    }
  });

  it('adds up each part of the epics', () => {
    const totals = spendTotals([first, second], 'cost', null);
    expect([totals.original.usd, totals.corrections.usd]).toEqual([20, 2]);
    expect([totals.exact.usd, totals.estimated.usd]).toEqual([10, 12]);
  });

  it('narrows only the providers to a role, both sorted by size', () => {
    const totals = spendTotals([first, second], 'cost', 'building');
    expect(totals.total.usd).toBe(22);
    expect(wholeOf(totals.providers, 'cost')).toBe(16);
    expect(totals.providers.map((p) => [p.provider, p.usd, p.models.map((m) => m.model)])).toEqual([
      ['claude', 13, ['opus', 'sonnet']],
      ['codex', 3, ['astra']],
    ]);
  });

  it('lists Other only when it has usage', () => {
    expect(spendTotals([first], 'cost', null).roles.map((r) => r.key)).not.toContain('other');
    expect(spendTotals([unpriced], 'cost', null).roles.map((r) => r.key)).toContain('other');
  });

  it('never shows a missing price as $0', () => {
    const { total } = spendTotals([unpriced], 'cost', null);
    expect(formatAmount(total, 'cost')).toBe('not priced');
    expect(formatAmount(total, 'tokens')).toBe('40');
  });

  it.each([
    ['nothing used', { usd: null, tokens: 0, incomplete: false }, 0, 'no usage', 'no usage'],
    ['no token count', { usd: null, tokens: 0, incomplete: true }, null, 'not priced', '0'],
    ['a free model', { usd: 0, tokens: 40, incomplete: false }, 0, '$0', '40'],
  ])('tells %s apart', (_, amount, value, cost, tokens) => {
    expect(measured(amount, 'cost')).toBe(value);
    expect(formatAmount(amount, 'cost')).toBe(cost);
    expect(formatAmount(amount, 'tokens')).toBe(tokens);
  });

  it('gives no whole for shares when a part has no price, and always one for tokens', () => {
    const { roles } = spendTotals([first, unpriced], 'cost', null);
    const parts = roles.map((role) => role.amount);
    expect(wholeOf(parts, 'cost')).toBeNull();
    expect(wholeOf(parts, 'tokens')).toBe(940);
  });
});

describe('the filtered list', () => {
  it.each<[string, SpendFilter | null, string[]]>([
    ['everything', null, ['Alpha', 'Beta', 'Gamma']],
    ['no remediation', { kind: 'remediation', group: 'none' }, ['Alpha']],
    ['needed remediation', { kind: 'remediation', group: 'needed' }, ['Beta']],
    ['open', { kind: 'open' }, ['Gamma']],
    ['unclassified', { kind: 'unclassified' }, ['Gamma']],
    ['a day', { kind: 'finished', start: '2026-12-23T00:00:00.000Z', unit: 'day' }, ['Alpha']],
    [
      'a week',
      { kind: 'finished', start: '2026-12-21T00:00:00.000Z', unit: 'week' },
      ['Alpha', 'Beta'],
    ],
    ['a coding model', { kind: 'model', model: 'opus' }, ['Beta']],
  ])('keeps %s', (_, filter, titles) => {
    expect(all.filter((e) => matchesFilter(e, filter)).map((e) => e.title)).toEqual(titles);
  });

  it.each([
    ['alp', null, ['Alpha']],
    ['BBBB', null, ['Beta']],
    ['', 'active', ['Gamma']],
    ['', 'in progress', ['Gamma']],
    ['alpha', 'active', []],
  ] as const)('searches "%s" with status %s', (q, state, titles) => {
    expect(searchEpics(all, q, state).map((e) => e.title)).toEqual(titles);
  });

  it('sorts by size with unpriced last, or by newest', () => {
    const titles = (epics: AnalyticsSpendEpicDto[]) => epics.map((e) => e.title);
    expect(titles(sortEpics(all, 'size', 'cost'))).toEqual(['Beta', 'Alpha', 'Gamma']);
    expect(titles(sortEpics(all, 'size', 'tokens'))).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(titles(sortEpics(all, 'newest', 'cost'))).toEqual(['Gamma', 'Beta', 'Alpha']);
  });
});
