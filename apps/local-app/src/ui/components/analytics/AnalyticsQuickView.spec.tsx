import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { AnalyticsSpendDto } from '@/ui/lib/analytics';
import type { QuickTab, SpendFilter, SpendMeasure } from '@/ui/lib/analytics-quick';
import { AnalyticsQuickView } from './AnalyticsQuickView';

const amount = (usd: number | null, tokens = (usd ?? 0) * 1_000_000) => ({
  usd,
  tokens,
  // The response marks every usage with no price.
  incomplete: usd === null && tokens > 0,
});
/** A call whose provider reported no token count. */
const uncounted = { usd: null, tokens: 0, incomplete: true };

function cell(role: string, usd: number | null, model = 'opus', tokens?: number) {
  return { role, provider: 'claude', model, ...amount(usd, tokens) };
}

function epic(
  rootId: string,
  finishedAt: string | null,
  remediationCount: number,
  usd: number,
  corrections = 0,
) {
  return {
    rootId,
    finishedAt,
    remediationCount,
    taskCount: remediationCount ? 9 : 4,
    cells: [cell('building', usd)],
    original: amount(usd - corrections),
    corrections: amount(corrections || null),
  };
}

const bucket = (day: string, cells: ReturnType<typeof cell>[], corrections = 0) => ({
  start: `${day}T00:00:00.000Z`,
  cells,
  original: amount(cells.reduce((usd, row) => usd + (row.usd ?? 0), 0) - corrections),
  corrections: amount(corrections || null),
});

function spend(changes: Record<string, unknown> = {}): AnalyticsSpendDto {
  return {
    taskMeasuresAvailable: true,
    prices: { snapshotDate: '2026-12-27', runsWithUsage: 5, runsFullyPriced: 5 },
    total: amount(400, 4_900_000_000),
    original: amount(300),
    corrections: amount(100),
    days: {
      unit: 'day',
      buckets: [
        bucket(
          '2026-12-22',
          [cell('planning', 60), cell('building', 30), cell('building', 10, 'sonnet')],
          25,
        ),
        bucket('2026-12-24', [cell('review', 300)], 75),
      ],
    },
    codingModels: [
      {
        provider: 'claude',
        model: 'opus',
        ...amount(90),
        tasks: 9,
        decided: 8,
        acceptedFirst: 6,
        reopened: 1,
      },
      {
        provider: 'codex',
        model: 'astra',
        ...amount(20),
        tasks: 0,
        decided: 0,
        acceptedFirst: 0,
        reopened: 0,
      },
    ],
    epics: [
      epic('a', '2026-12-22T10:00:00.000Z', 0, 40),
      epic('b', '2026-12-24T10:00:00.000Z', 1, 104, 30),
      epic('open', null, 0, 500),
    ],
    ...changes,
  } as unknown as AnalyticsSpendDto;
}

const onFilter = jest.fn();

function Harness({ data, measure }: { data: AnalyticsSpendDto; measure: SpendMeasure }) {
  const [tab, setTab] = useState<QuickTab>('total');
  const [filter, setFilter] = useState<SpendFilter | null>(null);
  return (
    <AnalyticsQuickView
      data={data}
      measure={measure}
      tab={tab}
      onTabChange={setTab}
      filter={filter}
      onFilter={(next) => {
        onFilter(next);
        setFilter(next);
      }}
    />
  );
}

const show = (data = spend(), measure: SpendMeasure = 'cost') =>
  render(<Harness data={data} measure={measure} />);
const tabNamed = (name: RegExp) => screen.getByRole('tab', { name });
const column = (name: RegExp) => screen.getByRole('button', { name });
const box = () => within(screen.getByRole('tooltip'));

beforeEach(() => onFilter.mockClear());

describe('AnalyticsQuickView', () => {
  it('shows each key number on its tab, and both totals with each measure', () => {
    const { unmount } = show();
    expect(tabNamed(/Total cost and tokens/)).toHaveTextContent('$400 · 4.9B tokens');
    // (104 / 1) / (40 / 1)
    expect(tabNamed(/Remediation/)).toHaveTextContent('2.6× the cost');
    expect(tabNamed(/Coding models/)).toHaveTextContent('$10.00');
    unmount();
    show(spend(), 'tokens');
    expect(tabNamed(/Total cost and tokens/)).toHaveTextContent('$400 · 4.9B tokens');
    expect(tabNamed(/Remediation/)).toHaveTextContent('2.6× the tokens');
    expect(screen.getByText('Tokens used')).toBeInTheDocument();
  });

  it('averages the whole cost of the finished epics, and not the header total', () => {
    show();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(
      '2 epics finished for $400 and 4.9B tokens',
    );
    // (40 + 104) / 2; the open epic and the period total of 400 stay out.
    expect(screen.getByText(/On average \$72 per finished epic\. 25% went on/)).toBeInTheDocument();
  });

  it('shows no average without a finished epic', () => {
    show(spend({ epics: [epic('open', null, 0, 500)] }));
    expect(screen.queryByText(/On average/)).not.toBeInTheDocument();
    expect(tabNamed(/Remediation/)).toHaveTextContent('No comparison');
  });

  it('labels every column with its values, also the days without usage', () => {
    show();
    expect(column(/^December 22: \$100, Planning \$60, Building \$40/)).toHaveAccessibleName(
      /1 epic finished, 0 with remediation$/,
    );
    expect(column(/^December 23: \$0, 0 epics finished/)).toBeInTheDocument();
    expect(column(/^December 24: \$300, Code review \$300/)).toBeInTheDocument();
  });

  it('filters by a day, a group and a model, and a second click clears', async () => {
    const user = userEvent.setup();
    show();
    const day = () => column(/^December 24/);
    await user.click(day());
    expect(onFilter).toHaveBeenLastCalledWith({
      kind: 'finished',
      start: '2026-12-24T00:00:00.000Z',
      unit: 'day',
    });
    expect(day()).toHaveAttribute('aria-pressed', 'true');
    await user.click(day());
    expect(onFilter).toHaveBeenLastCalledWith(null);

    await user.click(tabNamed(/Remediation/));
    const group = () => column(/^Needed remediation/);
    await user.click(group());
    expect(onFilter).toHaveBeenLastCalledWith({ kind: 'remediation', group: 'needed' });
    await user.click(group());
    expect(onFilter).toHaveBeenLastCalledWith(null);

    await user.click(tabNamed(/Coding models/));
    const model = () => column(/^opus$/);
    await user.click(model());
    expect(onFilter).toHaveBeenLastCalledWith({ kind: 'model', model: 'opus' });
    await user.click(model());
    expect(onFilter).toHaveBeenLastCalledWith(null);
  });

  it('opens the box on focus, and the arrow keys pick a role and its models', async () => {
    const user = userEvent.setup();
    show();
    act(() => column(/^December 22/).focus());
    for (const role of ['Planning', 'Building', 'Code review', 'Managing'])
      expect(box().getByText(role)).toBeInTheDocument();
    expect(box().queryByText('Other')).not.toBeInTheDocument();
    expect(box().getByText('$25 of the day, 25%, went on corrections.')).toBeInTheDocument();

    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(box().getByText('Building').parentElement).toHaveAttribute('data-highlighted');
    expect(box().getByText('Models used for building')).toBeInTheDocument();
    expect(box().getByText('opus (Claude)')).toBeInTheDocument();
    expect(box().getByText('sonnet (Claude)')).toBeInTheDocument();
  });

  it('highlights the role under the pointer and closes when the pointer leaves', async () => {
    const user = userEvent.setup();
    show();
    const day = column(/^December 22/);
    await user.hover(day.querySelector('[data-role="planning"]')!);
    expect(box().getByText('Planning').parentElement).toHaveAttribute('data-highlighted');
    await user.unhover(day);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('draws no segment for a role with no usage, and names Other only with usage', () => {
    show(
      spend({
        days: { unit: 'day', buckets: [bucket('2026-12-22', [cell('other', 5)])] },
        epics: [],
      }),
    );
    const segments = column(/^December 22/).querySelectorAll('[data-role]');
    expect([...segments].map((node) => node.getAttribute('data-role'))).toEqual(['other']);
    expect(screen.getByText('Other')).toBeInTheDocument();
    expect(screen.queryByText('Planning')).not.toBeInTheDocument();
  });

  it('splits the average epic of a group into first delivery and corrections', async () => {
    const user = userEvent.setup();
    show();
    await user.click(tabNamed(/Remediation/));
    expect(screen.getByText(/9\.0 with remediation, against 4\.0 without/)).toBeInTheDocument();
    act(() => column(/^Needed remediation/).focus());
    expect(box().getByText('First delivery').parentElement).toHaveTextContent('$7471%');
    expect(box().getByText('Corrections').parentElement).toHaveTextContent('$3029%');
  });

  it.each([
    ['first delivery', 'cost', { original: amount(null, 95), corrections: amount(5, 5) }],
    ['corrections', 'cost', { original: amount(5, 95), corrections: amount(null, 5) }],
    ['first delivery', 'tokens', { original: amount(null, 95), corrections: amount(5, 5) }],
  ] as const)(
    'shows a share only in tokens when the %s has no price: %s',
    async (_, measure, parts) => {
      const user = userEvent.setup();
      const priced = parts.original.usd === null ? 'Corrections' : 'First delivery';
      const cells = [
        { ...cell('building', 5), ...parts.original },
        { ...cell('building', 5), ...parts.corrections },
      ];
      // An epic with no remediation and a full price, to compare with.
      const plain = {
        cells: [{ ...cell('building', 2), ...amount(2, 40) }],
        original: amount(2, 40),
      };
      const bucketParts = { start: '2026-12-24T00:00:00.000Z', cells, ...parts };
      show(
        spend({
          ...parts,
          days: { unit: 'day', buckets: [bucketParts] },
          epics: [
            { ...epic('a', '2026-12-24T10:00:00.000Z', 0, 0), ...plain },
            { ...epic('b', '2026-12-24T10:00:00.000Z', 1, 5), cells, ...parts },
          ],
        }),
        measure,
      );
      const known = measure === 'tokens';
      act(() => column(/^December 24/).focus());
      if (known) expect(box().getByText('5 of the day, 5%, went on corrections.')).toBeVisible();
      else expect(box().queryByText(/%.*went on corrections/)).not.toBeInTheDocument();
      if (known) expect(screen.getByText(/5% went on corrections/)).toBeVisible();
      else expect(screen.queryByText(/% went on corrections/)).not.toBeInTheDocument();

      expect(tabNamed(/Remediation/)).toHaveTextContent(
        known ? '2.5× the tokens' : 'No comparison',
      );
      await user.click(tabNamed(/Remediation/));
      const group = column(/^Needed remediation/);
      expect(!!group.querySelector('[data-part="unsplit"]')).toBe(!known);
      act(() => group.focus());
      for (const name of ['First delivery', 'Corrections'])
        expect(box().getByText(name).parentElement).toHaveTextContent(
          known
            ? name + (name === 'Corrections' ? '55%' : '9595%')
            : name + (name === priced ? '$5' : 'not priced'),
        );
      if (!known) expect(screen.getByRole('tooltip')).not.toHaveTextContent(/\$0|%/);
    },
  );

  it('divides the bar of a group by the shares of its parts, also under $1', async () => {
    const user = userEvent.setup();
    show(
      spend({
        epics: [
          epic('a', '2026-12-22T10:00:00.000Z', 0, 0.1),
          epic('b', '2026-12-24T10:00:00.000Z', 1, 0.2, 0.05),
        ],
      }),
    );
    await user.click(tabNamed(/Remediation/));
    const bar = (group: RegExp) =>
      column(group).querySelector<HTMLElement>('[data-part="first"]')!.parentElement!;
    const widths = (group: RegExp) =>
      [bar(group), ...(bar(group).children as Iterable<HTMLElement>)].map((node) =>
        Math.round(parseFloat(node.style.width)),
      );
    expect(widths(/^No remediation/)).toEqual([43, 100]);
    expect(widths(/^Needed remediation/)).toEqual([85, 75, 25]);
  });

  it('shows acceptance and spend per task, and no ratio for zero tasks', async () => {
    const user = userEvent.setup();
    show();
    await user.click(tabNamed(/Coding models/));
    expect(screen.getByText(/Task difficulty is not recorded/)).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /opus/ })).toHaveTextContent(/75%.*\$10\.00.*9.*1/);
    expect(screen.getByRole('row', { name: /astra/ })).toHaveTextContent('astra—0 of 0');
    expect(screen.getByRole('row', { name: /astra/ })).not.toHaveTextContent('$');
  });

  it.each([
    ['cost', 1, amount(null, 90), 'not priced'],
    ['cost', 1, uncounted, 'not priced'],
    ['tokens', 1, amount(null, 90), '90'],
    ['cost', 0, amount(null, 90), 'No tasks'],
  ] as const)(
    'names the key number in %s with %d task and no price',
    (measure, tasks, spent, text) => {
      const model = { provider: 'copilot', model: 'gpt', decided: tasks, acceptedFirst: tasks };
      show(spend({ codingModels: [{ ...model, ...spent, tasks, reopened: 0 }] }), measure);
      expect(tabNamed(/Coding models/)).toHaveTextContent(`Coding models, per task${text}`);
    },
  );

  it('never shows usage with no token count as $0', async () => {
    const user = userEvent.setup();
    const cells = [{ ...cell('building', null), ...uncounted }];
    const parts = { original: uncounted, corrections: amount(null) };
    show(
      spend({
        ...parts,
        prices: { runsWithUsage: 1, runsFullyPriced: 0 },
        total: uncounted,
        days: {
          unit: 'day',
          buckets: [{ start: '2026-12-22T00:00:00.000Z', cells, ...parts }],
        },
        epics: [{ ...epic('a', '2026-12-22T10:00:00.000Z', 0, 0), cells, ...parts }],
      }),
    );
    expect(tabNamed(/Total cost and tokens/)).toHaveTextContent('not priced · 0 tokens');
    expect(column(/^December 22: not priced/)).toBeInTheDocument();
    await user.click(tabNamed(/Remediation/));
    expect(column(/^No remediation/)).toHaveTextContent('not priced');
  });

  it('says that a model filter covers every provider only when two providers share a model', async () => {
    const user = userEvent.setup();
    const [row] = spend().codingModels;
    const { unmount } = show();
    await user.click(tabNamed(/Coding models/));
    expect(screen.queryByText(/through every provider/)).not.toBeInTheDocument();
    unmount();
    show(spend({ codingModels: [row, { ...row, provider: 'opencode' }] }));
    await user.click(tabNamed(/Coding models/));
    expect(screen.getByText(/worked on, through every provider\./)).toBeInTheDocument();
  });

  it('says how many sessions have no price, and never shows a missing price as $0', () => {
    const unknown = cell('planning', null, 'new-model', 2_000_000);
    show(
      spend({
        prices: { runsWithUsage: 3, runsFullyPriced: 1 },
        total: amount(null, 2_000_000),
        corrections: amount(null),
        days: { unit: 'day', buckets: [bucket('2026-12-22', [unknown])] },
        epics: [],
      }),
    );
    expect(screen.getByText(/2 sessions have no price or an incomplete one/)).toBeInTheDocument();
    expect(tabNamed(/Total cost and tokens/)).toHaveTextContent('not priced · 2M tokens');
    expect(column(/^December 22: not priced/)).toBeInTheDocument();
  });

  it.each([
    ['day', 5, 1],
    ['day', 31, 1],
    ['week', 20, 7],
  ])('draws one labelled column for each %s of %d', (unit, count, days) => {
    const buckets = [0, count - 1].map((index) =>
      bucket(new Date(Date.UTC(2026, 0, 5 + index * days)).toISOString().slice(0, 10), [
        cell('building', 1),
      ]),
    );
    show(spend({ days: { unit, buckets }, epics: [] }));
    const columns = screen
      .getAllByRole('button')
      .filter((node) => node.getAttribute('aria-label')?.includes('epics finished'));
    expect(columns).toHaveLength(count);
    // The axis shows at most 16 dates before it is measured.
    const dated = columns.filter((node) => node.querySelector('[aria-hidden]')?.textContent);
    expect(dated.length).toBeLessThanOrEqual(16);
    if (unit === 'week') expect(columns[0]).toHaveAccessibleName(/^Week of January 5/);
  });
});
