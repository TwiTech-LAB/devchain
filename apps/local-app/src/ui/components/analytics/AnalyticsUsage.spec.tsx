import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { AnalyticsUsageDto, AnalyticsWorkUsageDto } from '@/ui/lib/analytics';
import { AnalyticsUsagePanel } from './AnalyticsUsagePanel';
import { AnalyticsWorkUsage } from './AnalyticsWorkUsage';

jest.mock('@/ui/terminal-windows', () => ({ useLowerTerminalWindows: jest.fn() }));

const ROOT = '11111111-1111-4111-8111-111111111111';
const OTHER = '55555555-5555-4555-8555-555555555555';
const OTHER_FIX = '66666666-6666-4666-8666-666666666666';

function model(changes: Record<string, unknown> = {}) {
  return {
    model: 'observed-b',
    evidence: 'request',
    input: 1200,
    output: 300,
    cacheRead: null,
    cacheWrite: 40,
    requestCount: 6,
    firstSeenAt: null,
    lastSeenAt: null,
    recordedCostUsd: null,
    nativeAmount: null,
    nativeUnit: null,
    estimate: { usd: 0.5, incomplete: false, notes: [] },
    ...changes,
  };
}

function run(runId: string, changes: Record<string, unknown> = {}) {
  return {
    runId,
    kind: 'agent',
    agentName: 'Avery',
    agentRole: 'coder',
    providerName: 'claude',
    configuredModel: 'configured-a',
    configuredEffort: null,
    startedAt: '2026-12-20T09:00:00.000Z',
    endedAt: null,
    captureState: 'complete',
    limitations: [],
    models: [model()],
    linkedRootIds: [ROOT],
    estimate: { usd: 0.5, incomplete: false },
    ...changes,
  };
}

function total(changes: Record<string, unknown> = {}) {
  return {
    model: 'observed-b',
    evidence: 'request',
    input: 1200,
    output: 300,
    cacheRead: null,
    cacheWrite: 40,
    requestCount: 6,
    recordedCostUsd: null,
    runsWithoutRecordedCost: 0,
    native: [],
    runCount: 1,
    incomplete: false,
    rowsWithoutValue: 0,
    estimatedUsd: 0.5,
    runsNotFullyPriced: 0,
    estimateNotes: [],
    ...changes,
  };
}

function agentTime(original: number | null, correction: number | null, changes = {}) {
  return {
    original: { ms: original, epicCount: 2, unknownEpicCount: 0 },
    correction: { ms: correction, epicCount: 1, unknownEpicCount: 0 },
    phaseCount: 2,
    phasesWithTime: original || correction ? 1 : 0,
    ...changes,
  };
}

const amount = (usd: number | null, tokens = (usd ?? 0) * 1000, incomplete = false) => ({
  usd,
  tokens,
  incomplete,
});

function phaseUsage(changes: Record<string, unknown> = {}) {
  return {
    accepted: 'not_recorded',
    estimate: { snapshotDate: '2026-12-17' },
    agentTime: agentTime(null, null, { phaseCount: 1 }),
    placed: {
      total: amount(null),
      original: amount(null),
      corrections: amount(null),
      exact: amount(null),
      estimated: amount(null),
      cells: [],
    },
    phaseOnly: [],
    totals: [],
    shared: [],
    ...changes,
  };
}

/** The `get-usage` fields that cover the whole period. */
function blocks(changes: Record<string, unknown> = {}) {
  return {
    estimate: {
      snapshotDate: '2026-12-17',
      runsWithUsage: 4,
      runsFullyPriced: 4,
      unpricedModels: [],
    },
    agentTime: agentTime(5_400_000, 1_800_000),
    ...changes,
  };
}

let fetchMock: jest.Mock;
function serve(routes: Record<string, (url: URL) => unknown>) {
  fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    const handler = routes[url.pathname];
    return handler
      ? ({ ok: true, status: 200, json: async () => handler(url) } as Response)
      : ({ ok: false, status: 404, json: async () => ({}) } as Response);
  });
  global.fetch = fetchMock;
}

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

// The page formats amounts in the host locale, so the expected text does too.
const usd = (amount: number) =>
  amount.toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 2,
  });
const cost = (amount: number) =>
  amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
/** `toHaveTextContent` joins white space in the page only, and some locales use other spaces. */
const plain = (text: string) => text.replace(/\s+/g, ' ');

const cells = (table: HTMLElement) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    );

describe('AnalyticsWorkUsage', () => {
  const onOpenPhase = jest.fn();
  const renderTab = () =>
    wrap(
      <AnalyticsWorkUsage
        projectId="project-1"
        track="main"
        epicId={ROOT}
        onOpenPhase={onOpenPhase}
      />,
    );

  it('shows phase totals by observed model, the configured model apart, and shared sessions', async () => {
    const body = {
      ...phaseUsage(),
      phaseOnly: [run('run-1')],
      totals: [
        total({ input: 2400, rowsWithoutValue: 1, incomplete: true }),
        total({
          model: 'unreported',
          evidence: 'none',
          input: null,
          output: null,
          cacheWrite: null,
          requestCount: null,
          native: [
            { unit: 'copilot_requests_cost', amount: 2.5 },
            { unit: 'null_only_unit', amount: null },
            { unit: 'zero_unit', amount: 0 },
          ],
        }),
        total({
          model: 'third',
          evidence: 'run_summary',
          native: [{ unit: 'copilot_requests_cost', amount: null }],
        }),
      ],
      shared: [
        {
          ...run('run-2', { agentName: 'Blake', configuredModel: null }),
          models: [model({ recordedCostUsd: 0.12 })],
          otherRootIds: [OTHER_FIX],
          otherPhaseIds: [OTHER],
        },
        {
          ...run('run-3', { agentName: 'Casey' }),
          otherRootIds: [OTHER_FIX],
          otherPhaseIds: [],
        },
      ],
    } as unknown as AnalyticsWorkUsageDto;
    serve({ [`/api/analytics/work/${ROOT}/usage`]: () => body });
    renderTab();

    const table = await screen.findByRole('table', { name: 'Usage by model' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual([
      'Model',
      'Evidence',
      'Input',
      'Output',
      'Cache read',
      'Cache write',
      'Requests',
      'Estimated cost (USD)',
      'Copilot request units',
      'zero_unit',
    ]);
    const [observed, missing, third] = cells(table);
    expect(observed.slice(8)).toEqual(['not reported', 'not reported']);
    expect(missing.slice(8)).toEqual([(2.5).toLocaleString(), '0']);
    expect(third.slice(8)).toEqual(['not reported', 'not reported']);
    expect(observed[0]).toBe('observed-bincomplete: 1 row has no value');
    expect(observed[1]).toBe('reported per request');
    expect(observed[3]).toBe((300).toLocaleString());
    expect(observed[4]).toBe('not reported');
    expect(missing.slice(0, 7)).toEqual([
      'model not reported',
      'model not reported',
      'not reported',
      'not reported',
      'not reported',
      'not reported',
      'not reported',
    ]);
    expect([observed[7], missing[7], third[7]]).toEqual([usd(0.5), usd(0.5), usd(0.5)]);
    expect(table.textContent).not.toContain('configured-a');
    expect(
      cells(table)
        .flat()
        .filter((cell) => cell === '0'),
    ).toHaveLength(1);

    const sessions = within(
      screen.getByRole('region', { name: 'Sessions linked only to this phase' }),
    );
    expect(sessions.getByText('Avery')).toBeInTheDocument();
    expect(sessions.getByText('Configured: configured-a')).toBeInTheDocument();
    expect(sessions.getByText(/Complete/)).toBeInTheDocument();

    const shared = within(screen.getByRole('region', { name: 'Shared sessions' }));
    expect(shared.getByText(/^Also worked on other phases\. This epic gets a share/)).toBeVisible();
    expect(shared.getByText('Configured: not set')).toBeInTheDocument();
    const own = shared.getByRole('table', { name: 'Usage of the session of Blake' });
    expect(within(own).getByRole('columnheader', { name: /Recorded cost/ })).toBeInTheDocument();
    expect(
      shared.queryByRole('button', { name: `Open phase ${OTHER_FIX.slice(0, 8)}` }),
    ).toBeNull();
    await userEvent
      .setup()
      .click(shared.getByRole('button', { name: `Open phase ${OTHER.slice(0, 8)}` }));
    expect(onOpenPhase).toHaveBeenCalledWith(OTHER);
    const casey = shared.getByText('Casey').closest('li')!;
    expect(casey).toBeVisible();
    expect(within(casey).queryByText('Other phases:')).toBeNull();
    expect(shared.getAllByText('Other phases:')).toHaveLength(1);
  });

  it.each([
    [
      'an accepted phase',
      phaseUsage({
        accepted: 'approved',
        placed: {
          total: amount(80),
          original: amount(60),
          corrections: amount(20),
          exact: amount(50),
          estimated: amount(30),
          cells: [],
        },
        agentTime: agentTime(3_600_000, 600_000, { phaseCount: 1 }),
        phaseOnly: [run('run-1')],
        totals: [total()],
      }),
      [
        'Latest code review decision: approved.',
        'Whole epic$80',
        'Exact part$50 63%50K tokens',
        'Estimated part$30 38%30K tokens',
        'Corrections$20 25%20K tokens',
        'Original work1h',
        'Corrections10m',
      ],
    ],
    [
      'a phase with only shared sessions and usage with no price',
      phaseUsage({
        accepted: 'not_approved',
        placed: {
          total: amount(10, 15_000, true),
          original: amount(10, 13_000, true),
          corrections: amount(null, 2000, true),
          exact: amount(10),
          estimated: amount(null, 5000, true),
          cells: [],
        },
        shared: [{ ...run('run-2'), otherRootIds: [OTHER], otherPhaseIds: [OTHER] }],
      }),
      [
        'Latest code review decision: not approved.',
        'Exact part$1010K tokens',
        'Estimated partnot priced5K tokens',
        'Correctionsnot priced2K tokens',
        'Incomplete: a part of the usage has no price or an incomplete one.',
        `Whole session, estimated cost: ${usd(0.5)}`,
      ],
    ],
    [
      'a phase whose first delivery has no price',
      phaseUsage({
        placed: {
          total: amount(5, 20_000, true),
          original: amount(null, 15_000, true),
          corrections: amount(5),
          exact: amount(3, 18_000, true),
          estimated: amount(2),
          cells: [],
        },
      }),
      ['Exact part$3 60%18K tokens', 'Estimated part$2 40%2K tokens', 'Corrections$55K tokens'],
    ],
    [
      'a phase with no recorded decision and no session',
      phaseUsage(),
      [
        'Code review decision: not recorded.',
        'No usage is recorded for this epic.',
        'No recorded session is linked to this phase.',
        'Original workno time recorded',
        'Correctionsno time recorded',
      ],
    ],
  ])('shows %s', async (_name, body, texts) => {
    serve({ [`/api/analytics/work/${ROOT}/usage`]: () => body });
    const { container } = renderTab();
    await screen.findByRole('heading', { name: 'Agent time on corrections' });
    for (const text of texts) expect(container).toHaveTextContent(plain(text));
    expect(container.textContent).not.toMatch(/\$0(?!\.)/);
  });
});

function renderDrawer() {
  wrap(
    <AnalyticsUsagePanel
      scope={{
        projectId: 'project-1',
        track: 'main',
        period: '30d',
        asOf: '2026-12-20T00:00:00.000Z',
      }}
      open
      onClose={jest.fn()}
      onCloseAutoFocus={jest.fn()}
    />,
  );
}

function drawerBody(changes: Record<string, unknown> = {}) {
  return {
    ...blocks(),
    collectedSince: '2026-10-01T00:00:00.000Z',
    runs: { total: 4, complete: 4, partial: 0, unavailable: 0, inProgress: 0, notLinked: 1 },
    models: [],
    limitations: [],
    items: [],
    nextCursor: null,
    total: 4,
    ...changes,
  };
}

describe('AnalyticsUsagePanel', () => {
  async function show(body: unknown) {
    serve({ '/api/analytics/usage': () => body });
    renderDrawer();
    const dialog = await screen.findByRole('dialog', { name: 'Sessions and coverage' });
    await within(dialog).findByRole('heading', { name: 'Agent time on corrections' });
    return { dialog, panel: within(dialog) };
  }

  it('shows the parts in order, with the basis of the agent time and of the prices', async () => {
    const { dialog, panel } = await show(drawerBody());
    expect(
      panel.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent),
    ).toEqual([
      'Recorded usage by model',
      'Limits in this period',
      'Agent time on corrections',
      'Sessions (4)',
    ]);
    expect(dialog).toHaveTextContent('Sessions started in this period.');
    expect(dialog).toHaveTextContent('Phases created in this period.');
    expect(dialog).toHaveTextContent(/Estimated at list prices of .*2026\. Not a bill\./);
    expect(dialog).toHaveTextContent('Original work1h 30m');
    expect(dialog).toHaveTextContent('Corrections30m');
    expect(dialog).toHaveTextContent('Phases with recorded time: 1 of 2.');
  });

  it.each([
    [
      'nothing priced',
      {
        models: [total({ estimatedUsd: null, runsNotFullyPriced: 1 })],
        estimate: {
          snapshotDate: null,
          runsWithUsage: 4,
          runsFullyPriced: 0,
          unpricedModels: [
            { model: 'no-rate', runCount: 1 },
            { model: null, runCount: 3 },
          ],
        },
      },
      [
        'Fully priced: 0 of 4 sessions with usage.',
        'Not priced: no-rate (1 session), model not reported (3 sessions).',
        'Estimated at list prices. Not a bill.',
      ],
    ],
    [
      'an incomplete estimate',
      { models: [total({ runsNotFullyPriced: 1, estimateNotes: ['cache_not_split'] })] },
      [`${usd(0.5)}incompleteCached input is not reported separately`],
    ],
    [
      'no time recorded',
      { agentTime: agentTime(null, null) },
      [
        'Original workno time recorded',
        'Correctionsno time recorded',
        'Phases with recorded time: 0 of 2.',
      ],
    ],
    [
      'no session and no phase',
      { collectedSince: null, agentTime: agentTime(null, null, { phaseCount: 0 }) },
      [
        'No session has been recorded for this project yet.',
        'No phase was created in this period.',
      ],
    ],
  ])('words what is missing: %s', async (_name, changes, texts) => {
    const { dialog } = await show(drawerBody(changes));
    for (const text of texts) expect(dialog).toHaveTextContent(plain(text));
    expect(dialog.textContent).not.toContain(usd(0));
  });

  it.each([
    [0.5, `${cost(0.5)}incomplete: 1 session without a recorded cost`, 1],
    [0.00004, `under ${cost(0.0001)}`, 0],
  ])('shows the recorded cost %s beside the estimate', async (recordedCostUsd, text, missing) => {
    const row = total({ recordedCostUsd, runsWithoutRecordedCost: missing });
    const { panel } = await show(drawerBody({ models: [row] }));
    expect(
      cells(panel.getByRole('table', { name: 'Usage by model in this scope' }))[0].slice(-2),
    ).toEqual([usd(0.5), text]);
  });

  it('offers Retry after a failed read', async () => {
    serve({});
    renderDrawer();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load usage.');
    serve({ '/api/analytics/usage': () => drawerBody() });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('heading', { name: 'Agent time on corrections' }),
    ).toBeInTheDocument();
  });

  it('shows state counts, not linked runs, limits and loads more runs', async () => {
    const page = (cursor: string | null): AnalyticsUsageDto =>
      ({
        ...blocks(),
        collectedSince: '2026-10-01T00:00:00.000Z',
        runs: { total: 51, complete: 40, partial: 6, unavailable: 2, inProgress: 3, notLinked: 4 },
        models: [total()],
        limitations: [
          { code: 'cache_not_reported', runCount: 2 },
          { code: 'subagents_not_included', runCount: 1 },
        ],
        items: cursor
          ? [run('run-last', { agentName: 'Last agent' })]
          : Array.from({ length: 50 }, (_, i) =>
              run(`run-${i}`, { linkedRootIds: i ? [ROOT] : [] }),
            ),
        nextCursor: cursor ? null : 'after-run-49',
        total: 51,
      }) as unknown as AnalyticsUsageDto;
    serve({ '/api/analytics/usage': (url) => page(url.searchParams.get('cursor')) });
    const asOf = '2026-12-20T12:00:00.000Z';
    wrap(
      <AnalyticsUsagePanel
        scope={{ projectId: 'project-1', track: 't1', period: '7d', asOf }}
        open
        onClose={jest.fn()}
        onCloseAutoFocus={jest.fn()}
      />,
    );
    const panel = within(await screen.findByRole('dialog', { name: 'Sessions and coverage' }));
    expect(await panel.findByText(/^Collected since/)).toBeInTheDocument();
    const first = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(first.searchParams.get('track')).toBe('t1');
    expect(first.searchParams.get('from')).toBe('2026-12-14T00:00:00.000Z');
    expect(first.searchParams.get('to')).toBe(asOf);

    const states = panel.getByLabelText('Sessions by state');
    const counts = Object.fromEntries(
      Array.from(states.querySelectorAll('dt')).map((dt) => [
        dt.textContent,
        dt.nextElementSibling?.textContent,
      ]),
    );
    expect(counts).toEqual({
      Complete: '40',
      Partial: '6',
      Unavailable: '2',
      'In progress': '3',
      'Not linked to work': '4',
    });
    const limits = panel.getByRole('region', { name: 'Limits in this period' });
    expect(limits).toHaveTextContent('2 sessions · The provider reports no cache counts.');
    expect(limits).toHaveTextContent('1 session · Sub-agent usage is not included.');
    expect(panel.getByRole('table', { name: 'Usage by model in this scope' })).toBeInTheDocument();

    const sessions = panel.getByRole('list', { name: 'Sessions' });
    expect(within(sessions).getAllByRole('listitem')).toHaveLength(50);
    expect(within(sessions).getAllByText('Not linked to work')).toHaveLength(1);
    await userEvent.setup().click(panel.getByRole('button', { name: 'Load more' }));
    expect(await panel.findByText('Last agent')).toBeInTheDocument();
    const last = new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://localhost');
    expect(last.searchParams.get('cursor')).toBe('after-run-49');
    expect(last.searchParams.get('to')).toBe(asOf);
    await waitFor(() => expect(panel.queryByRole('button', { name: 'Load more' })).toBeNull());

    expect(within(sessions).getAllByRole('listitem')).toHaveLength(51);
  });

  it('shows sub-agent models with their own tokens beside the parent model', async () => {
    const parent = { model: 'claude-sonnet-4-6', input: 120, output: 4, requestCount: 2 };
    const child = { model: 'claude-haiku-4-5', input: 50, output: 4, requestCount: 2 };
    const sizes = { cacheRead: 0, cacheWrite: 0 };
    serve({
      '/api/analytics/usage': () => ({
        ...blocks(),
        collectedSince: '2026-12-01T00:00:00.000Z',
        runs: { total: 1, complete: 0, partial: 1, unavailable: 0, inProgress: 0, notLinked: 0 },
        models: [total({ ...parent, ...sizes }), total({ ...child, ...sizes })],
        limitations: [{ code: 'child_unreadable', runCount: 1 }],
        items: [
          run('run-1', {
            captureState: 'partial',
            limitations: ['child_unreadable'],
            models: [model({ ...parent, ...sizes }), model({ ...child, ...sizes })],
          }),
        ],
        nextCursor: null,
        total: 1,
      }),
    });
    wrap(
      <AnalyticsUsagePanel
        scope={{
          projectId: 'project-1',
          track: 'main',
          period: '7d',
          asOf: '2026-12-20T00:00:00.000Z',
        }}
        open
        onClose={jest.fn()}
        onCloseAutoFocus={jest.fn()}
      />,
    );
    const panel = within(await screen.findByRole('dialog', { name: 'Sessions and coverage' }));
    const table = await panel.findByRole('table', { name: 'Usage by model in this scope' });
    expect(cells(table).map((row) => row.slice(0, 7))).toEqual(
      [parent, child].map((row) => [
        row.model,
        'reported per request',
        row.input.toLocaleString(),
        row.output.toLocaleString(),
        '0',
        '0',
        row.requestCount.toLocaleString(),
      ]),
    );
    expect(panel.getByRole('region', { name: 'Limits in this period' })).toHaveTextContent(
      '1 session · A sub-agent transcript could not be read. Only previously captured usage is included for that sub-agent.',
    );
    expect(panel.queryByText('Sub-agent usage is not included.')).toBeNull();
  });

  it('rereads the loaded runs when the next page comes from a changed set', async () => {
    let runs = Array.from({ length: 51 }, (_, i) => run(`run-${i}`, { agentName: `Agent ${i}` }));
    const body = (url: URL) => {
      const start = url.searchParams.get('cursor') ? 50 : 0;
      const items = runs.slice(start, start + 50);
      return {
        ...blocks(),
        collectedSince: '2026-10-01T00:00:00.000Z',
        runs: { total: runs.length, complete: runs.length, partial: 0, unavailable: 0 },
        models: [],
        limitations: [],
        items,
        nextCursor: start + 50 < runs.length ? 'after-run-49' : null,
        setKey: `set-of-${runs.length}`,
        total: runs.length,
      };
    };
    serve({ '/api/analytics/usage': body });
    wrap(
      <AnalyticsUsagePanel
        scope={{
          projectId: 'project-1',
          track: 'main',
          period: '30d',
          asOf: new Date().toISOString(),
        }}
        open
        onClose={jest.fn()}
        onCloseAutoFocus={jest.fn()}
      />,
    );
    const panel = within(await screen.findByRole('dialog', { name: 'Sessions and coverage' }));
    const sessions = await panel.findByRole('list', { name: 'Sessions' });
    expect(within(sessions).getAllByRole('listitem')).toHaveLength(50);
    runs = runs.slice(0, 50);
    await userEvent.setup().click(panel.getByRole('button', { name: 'Load more' }));
    await waitFor(() =>
      expect(panel.getByRole('heading', { name: 'Sessions (50)' })).toBeInTheDocument(),
    );
    expect(within(sessions).getAllByRole('listitem')).toHaveLength(50);
    expect(panel.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('loads as many sessions as the history entry remembers, and rereads a changing set once', async () => {
    let reads = 0;
    let changing = false;
    const all = Array.from({ length: 51 }, (_, i) => run(`run-${i}`));
    serve({
      '/api/analytics/usage': (url) => {
        reads += 1;
        const start = url.searchParams.get('cursor') ? 50 : 0;
        return drawerBody({
          items: all.slice(start, start + 50),
          nextCursor: start ? null : 'after-run-49',
          setKey: changing ? `set-${reads}` : 'set',
          total: 51,
        });
      },
    });
    const setExtent = jest.fn();
    const drawer = (extent?: { key: string; rows: number }) => (
      <AnalyticsUsagePanel
        scope={{
          projectId: 'project-1',
          track: 'main',
          period: '30d',
          asOf: '2026-12-20T00:00:00.000Z',
        }}
        extent={extent}
        setExtent={setExtent}
        open
        onClose={jest.fn()}
        onCloseAutoFocus={jest.fn()}
      />
    );
    const sessions = async () =>
      within(await screen.findByRole('list', { name: 'Sessions' })).getAllByRole('listitem');
    const first = wrap(drawer());
    expect(await sessions()).toHaveLength(50);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(async () => expect(await sessions()).toHaveLength(51));
    const [list, extent] = setExtent.mock.lastCall as [string, { key: string; rows: number }];
    expect([list, extent.rows]).toEqual(['usage', 51]);
    first.unmount();

    reads = 0;
    changing = true;
    wrap(drawer(extent));
    await waitFor(async () => expect(await sessions()).toHaveLength(51));
    await waitFor(() => expect(reads).toBe(4));
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(reads).toBe(4);
  });

  it('requests nothing while closed', () => {
    serve({});
    wrap(
      <AnalyticsUsagePanel
        scope={{
          projectId: 'project-1',
          track: 'main',
          period: '30d',
          asOf: new Date().toISOString(),
        }}
        open={false}
        onClose={jest.fn()}
        onCloseAutoFocus={jest.fn()}
      />,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
