/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { spendCell, spendEpic, spendResponse } from '@/ui/lib/analytics-spend-list.fixture';
import type { SpendAmount, SpendFilter, SpendMeasure } from '@/ui/lib/analytics-quick';
import { AnalyticsEpicSpend } from './AnalyticsEpicSpend';

// 12 finished epics of $1 to $12; the odd ones needed remediation.
const epics = Array.from({ length: 12 }, (_, index) =>
  spendEpic({
    rootId: `epic-${index + 1}`,
    title: `Epic ${index + 1}`,
    finishedAt: '2026-12-23T10:00:00.000Z',
    remediationCount: (index + 1) % 2,
    cells: [
      spendCell({ role: 'building', model: 'opus', usd: index + 1, tokens: 10 }),
      ...(index === 11 ? [spendCell({ role: 'planning', model: 'fable', usd: 100 })] : []),
    ],
  }),
);
const spend = spendResponse(epics, { notTied: { usd: 98, tokens: 5, incomplete: false } });

function Page({ data = spend, measure = 'cost' as SpendMeasure }) {
  const [filter, onFilter] = useState<SpendFilter | null>(null);
  const [search, onSearch] = useState('');
  return (
    <MemoryRouter>
      <AnalyticsEpicSpend
        spend={data}
        measure={measure}
        filter={filter}
        onFilter={onFilter}
        search={search}
        onSearch={onSearch}
        state={null}
        onState={() => undefined}
        onClear={() => onFilter(null)}
        openPhase={null}
        onOpenPhase={() => undefined}
        trackName={() => 'Main'}
      />
    </MemoryRouter>
  );
}

const totals = () => screen.getByRole('complementary', { name: 'Totals' });
const tick = (name: string) => screen.getByRole('checkbox', { name: `Add ${name} to the total` });
const tickAll = () => screen.getByRole('checkbox', { name: 'Tick all epics in this list' });
const total = () => screen.getByTestId('spend-total').textContent;
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

/** An epic with its first delivery from one provider and its corrections from another. */
const splitEpic = (original: SpendAmount, corrections: SpendAmount) =>
  spendEpic({
    rootId: 'split',
    cells: [
      spendCell({ provider: 'claude', ...original }),
      spendCell({ provider: 'codex', model: 'astra', ...corrections }),
    ],
    original,
    corrections,
    exact: original,
    estimated: corrections,
  });

describe('AnalyticsEpicSpend with missing prices', () => {
  const priced = { usd: 5, tokens: 100, incomplete: false };
  const unpriced = { usd: null, tokens: 300, incomplete: true };
  const uncounted = { usd: null, tokens: 0, incomplete: true };
  const show = (epic: ReturnType<typeof splitEpic>, measure: SpendMeasure) =>
    render(<Page data={spendResponse([epic])} measure={measure} />);
  const bar = () => screen.getByRole('button', { name: /First delivery/ });

  it.each([
    ['first delivery', unpriced, priced, 'First delivery not priced. Corrections $5.'],
    ['first delivery', uncounted, priced, 'First delivery not priced. Corrections $5.'],
    ['corrections', priced, unpriced, 'First delivery $5. Corrections not priced.'],
  ])('shows no share and no $0 for an unpriced %s', (_, original, corrections, parts) => {
    show(splitEpic(original, corrections), 'cost');
    expect(bar()).toHaveAccessibleName(`split: $5. ${parts}`);
    expect(bar().querySelector('[data-part="unsplit"]')).toHaveStyle({ width: '100%' });
    expect(total()).toBe('$5');
    expect(totals()).toHaveTextContent(
      original === priced ? 'Corrections are not priced.' : '$5 went on corrections.',
    );
    expect(totals()).not.toHaveTextContent(/%|\$0/);
  });

  it('shows every share in tokens, which need no price', () => {
    show(splitEpic(unpriced, priced), 'tokens');
    expect(bar()).toHaveAccessibleName(
      'split: 400. First delivery 300, 75%. Corrections 100, 25%.',
    );
    expect(totals()).toHaveTextContent('100, 25%, went on corrections.');
    expect(totals()).toHaveTextContent('Claude 75%300');
    expect(totals()).toHaveTextContent('75% of this total is exact.');
  });

  it('tells usage with no token count from no usage', () => {
    const none = { usd: null, tokens: 0, incomplete: false };
    const { unmount } = show(splitEpic(uncounted, none), 'cost');
    expect(bar()).toHaveAccessibleName(
      'split: not priced. First delivery not priced. Corrections $0.',
    );
    expect(total()).toBe('not priced');
    unmount();
    show(splitEpic(none, none), 'cost');
    expect(bar()).toHaveAccessibleName('split: no usage. First delivery $0. Corrections $0.');
    expect(total()).toBe('no usage');
  });

  it('names usage with no price that is not on an epic', () => {
    render(<Page data={spendResponse([], { notTied: uncounted })} />);
    expect(screen.getByText(/not priced of usage in this period is not on an epic/)).toBeVisible();
  });
});

describe('AnalyticsEpicSpend', () => {
  beforeEach(() => render(<Page />));

  it('adds up the whole list, then only the ticked epics', () => {
    expect(within(totals()).getByText('All 12 epics')).toBeTruthy();
    expect(total()).toBe('$178');

    fireEvent.click(tick('Epic 11'));
    fireEvent.click(tick('Epic 10'));
    expect(within(totals()).getByText('2 epics selected')).toBeTruthy();
    expect(total()).toBe('$21');

    press('Show only Epic 9');
    expect(within(totals()).getByRole('heading', { name: 'Epic 9' })).toBeTruthy();
    expect(tick('Epic 11').getAttribute('aria-checked')).toBe('false');
  });

  it('ticks the whole filtered list, also the rows that are not shown', () => {
    expect(screen.queryByText('Epic 1')).toBeNull();
    expect(screen.getByText(/\$98.00|\$98/)).toBeTruthy();
    fireEvent.click(tickAll());
    expect(within(totals()).getByText('12 epics selected')).toBeTruthy();
    press('Show all 12');
    expect(tick('Epic 1').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(tickAll());
    expect(within(totals()).getByText('All 12 epics')).toBeTruthy();
  });

  it('clears the ticks when the filter or the search changes', () => {
    fireEvent.click(tick('Epic 12'));
    press('Needed remediation 6');
    expect(within(totals()).getByText('Filtered list: 6 epics')).toBeTruthy();
    press('All 12');
    expect(tick('Epic 12').getAttribute('aria-checked')).toBe('false');

    fireEvent.click(tick('Epic 12'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Epic 1' } });
    expect(within(totals()).getByText('Filtered list: 4 epics')).toBeTruthy();
  });

  it('shows the models of one role until it is cleared', () => {
    const models = () =>
      within(totals())
        .getAllByRole('listitem')
        .map((li) => li.textContent);
    expect(models()).toEqual(['fable$100', 'opus$78']);
    press(/^Planning/);
    expect(models()).toEqual(['fable$100']);
    press(/^Planning/);
    expect(models()).toHaveLength(2);
    press(/^Building/);
    press('All roles');
    expect(models()).toHaveLength(2);
  });
});
