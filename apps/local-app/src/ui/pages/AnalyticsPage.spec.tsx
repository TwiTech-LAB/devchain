import { EventEmitter } from 'node:events';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { RemediationDraftProvider } from '@/ui/components/analytics/RemediationDrafts';
import { BackendBoundary, ProjectGate } from '@/ui/components/BackendBoundary';
import { TrackRouteOwner } from '@/ui/hooks/useTrackRoute';
import { BackendProvider, REMOTES_LIST_QUERY_KEY } from '@/ui/lib/backend-provider';
import {
  analyticsQueryKeys,
  periodLabel,
  type AnalyticsGatesDto,
  type AnalyticsSpendDto,
  type AnalyticsWorkItemDto,
  type AnalyticsWorkUsageDto,
} from '@/ui/lib/analytics';
import { tracksQueryKeys } from '@/ui/lib/tracks';
import type * as Selection from '@/ui/hooks/useProjectSelection';
import { AnalyticsPage } from './AnalyticsPage';

const mockLowerTerminalWindows = jest.fn();
jest.mock('@/ui/terminal-windows', () => ({
  useLowerTerminalWindows: (active: boolean) => mockLowerTerminalWindows(active),
}));

const mockSocket = new EventEmitter();
jest.mock('@/ui/lib/socket', () => ({
  getAppSocket: () => mockSocket,
  releaseAppSocket: jest.fn(),
}));

const useSelectedProjectMock = jest.fn();
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  ...jest.requireActual('@/ui/hooks/useProjectSelection'),
  useSelectedProject: () => useSelectedProjectMock(),
}));
const realSelection = jest.requireActual<typeof Selection>('@/ui/hooks/useProjectSelection');

const P1 = { id: 'project-1', name: 'One', rootPath: '/one', workspaceId: 'w1' };
const P2 = { id: 'project-2', name: 'Two', rootPath: '/two', workspaceId: 'w1' };
const TRACK = { id: 't1', name: 'Feature', branch: 'tracks/feature', status: 'active' };
const ROOT = '11111111-1111-4111-8111-111111111111';
const REMOVED = '22222222-2222-4222-8222-222222222222';
const OTHER_PHASE = '77777777-7777-4777-8777-777777777777';
const OTHER_FIX = '88888888-8888-4888-8888-888888888888';

function selection(project: typeof P1) {
  return {
    projects: [P1, P2],
    projectsLoading: false,
    projectsError: false,
    refetchProjects: jest.fn(),
    selectedProjectId: project.id,
    selectedProject: project,
    setSelectedProjectId: jest.fn(),
  };
}

type Epic = AnalyticsSpendDto['epics'][number];
const amount = (usd: number | null, tokens = (usd ?? 0) * 1000) => ({
  usd,
  tokens,
  incomplete: false,
});
const cell = (usd: number, role = 'building') =>
  ({ role, provider: 'claude', model: 'model-a', ...amount(usd) }) as Epic['cells'][number];

function item(rootId: string, changes: Partial<Epic> = {}): Epic {
  return {
    rootId,
    createdAt: '2026-10-14T10:00:00.000Z',
    deleted: false,
    state: 'open',
    elapsedMs: 3_600_000,
    taskCount: 3,
    remediationCount: 0,
    followUpCount: 0,
    reopenedCount: 0,
    returnedCount: 0,
    statusLabel: 'In Progress',
    statusMeaning: 'active',
    kind: 'phase',
    unclassified: false,
    title: `Epic ${rootId.slice(0, 4)}`,
    trackId: null,
    removedTrack: false,
    finishedAt: null,
    reviewRounds: 0,
    codingModels: [],
    cells: [cell(10)],
    original: amount(10),
    corrections: amount(null),
    exact: amount(10),
    estimated: amount(null),
    ...changes,
  };
}

function spend(changes: Partial<AnalyticsSpendDto> = {}): AnalyticsSpendDto {
  return {
    coverage: {
      collectedSince: '2020-01-01T00:00:00.000Z',
      rowCount: 40,
      unclassified: 0,
      unknownRoles: 0,
      missingActorDetails: 0,
    },
    taskMeasuresAvailable: true,
    prices: { snapshotDate: null, runsWithUsage: 2, runsFullyPriced: 2, unpricedModels: [] },
    total: amount(400),
    original: amount(300),
    corrections: amount(100),
    notTied: amount(null),
    otherEpics: amount(null),
    days: {
      unit: 'day',
      buckets: [
        {
          start: '2026-11-16T00:00:00.000Z',
          cells: [cell(400)],
          original: amount(300),
          corrections: amount(100),
        },
      ],
    },
    codingModels: [
      {
        provider: 'claude',
        model: 'model-a',
        tasks: 4,
        decided: 4,
        acceptedFirst: 3,
        reopened: 1,
        ...amount(200),
      },
    ],
    epics: [item(ROOT)],
    ...changes,
  };
}
/** A period with no epic and no usage, in a project with or without history. */
const quiet = (rowCount: number) =>
  spend({
    coverage: { ...spend().coverage, rowCount },
    prices: { ...spend().prices, runsWithUsage: 0, runsFullyPriced: 0 },
    total: amount(null),
    original: amount(null),
    corrections: amount(null),
    days: { unit: 'day', buckets: [] },
    codingModels: [],
    epics: [],
  });

const none = { count: null, phaseIds: [] };
const zero = { count: 0, phaseIds: [] };
const over = (n: number, phaseIds: string[]) => ({ count: n, phaseIds });

function gates(changes: Partial<AnalyticsGatesDto> = {}): AnalyticsGatesDto {
  return {
    collectedSince: '2026-10-01T00:00:00.000Z',
    firstRecordedAt: null,
    finalReview: {
      requests: none,
      decisions: none,
      firstPass: { approved: null, of: null, approvedPhaseIds: [], phaseIds: [] },
      reReviews: none,
      open: none,
      undelivered: none,
      deliveryNotConfirmed: none,
    },
    corrections: {
      ...none,
      byPath: { epic: none, direct: none, pending: none },
      elapsed: [],
    },
    findings: {
      recorded: none,
      byTier: { critical: none, defect: none },
      open: none,
      fixed: none,
      stillOpenAfterReReview: none,
      coverage: { withFindings: null, of: null, phaseIds: [] },
    },
    ...changes,
  };
}

/** Three decisions on two phases, one of them returned. */
function recordedGates(changes: Partial<AnalyticsGatesDto> = {}): AnalyticsGatesDto {
  return {
    ...gates(),
    firstRecordedAt: '2026-10-01T00:00:00.000Z',
    finalReview: {
      requests: over(4, [ROOT, REMOVED]),
      decisions: over(3, [ROOT, REMOVED]),
      firstPass: { approved: 1, of: 2, approvedPhaseIds: [ROOT], phaseIds: [ROOT, REMOVED] },
      reReviews: over(1, [REMOVED]),
      open: zero,
      undelivered: over(1, [ROOT]),
      deliveryNotConfirmed: zero,
    },
    corrections: {
      ...over(1, [REMOVED]),
      byPath: { epic: over(1, [REMOVED]), direct: zero, pending: zero },
      elapsed: [{ phaseId: REMOVED, elapsedMs: 7_200_000 }],
    },
    ...changes,
  };
}

let spendBody: (url: URL) => AnalyticsSpendDto | undefined;
let placed: AnalyticsWorkUsageDto['placed'];
let collectedSince: string | null;
let gatesBody: (url: URL) => AnalyticsGatesDto | undefined;
let requests: URL[];
let roster: (typeof TRACK)[];
let rosterAnswer: Promise<'ok' | 'fail'> | undefined;
let rejectedTrack: string | undefined;
let detailHeader: Partial<AnalyticsWorkItemDto>;
let detailMissing: boolean;
let sourceEpic: ReturnType<typeof phase> | null;
let sourceList: ReturnType<typeof phase>[];
let projectsAnswer: () => Promise<'ok' | 'fail'>;
let posts: { trackId?: string; relation?: { relatedEpicId: string } }[];

function json(data: unknown) {
  return { ok: true, status: 200, json: async () => data } as Response;
}
function failure(status: number, message: string) {
  return { ok: false, status, json: async () => ({ statusCode: status, message }) } as Response;
}
function phase(id: string, title: string, trackId: string | null) {
  return {
    id,
    projectId: P1.id,
    title,
    kind: 'phase',
    parentId: null,
    trackId,
    statusId: 's1',
    version: 1,
    tags: [],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const agentTime = {
  original: { ms: null, epicCount: 0, unknownEpicCount: 0 },
  correction: { ms: null, epicCount: 0, unknownEpicCount: 0 },
  phaseCount: 0,
  phasesWithTime: 0,
};

beforeEach(() => {
  sessionStorage.clear();
  requests = [];
  roster = [TRACK];
  rosterAnswer = undefined;
  rejectedTrack = undefined;
  detailHeader = {};
  detailMissing = false;
  sourceEpic = null;
  sourceList = [];
  projectsAnswer = async () => 'ok';
  posts = [];
  spendBody = () => spend();
  const none = amount(null);
  placed = {
    total: none,
    original: none,
    corrections: none,
    exact: none,
    estimated: none,
    cells: [],
  };
  collectedSince = '2026-10-01T00:00:00.000Z';
  gatesBody = () => gates();
  useSelectedProjectMock.mockReturnValue(selection(P1));
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    requests.push(url);
    if (url.pathname === '/api/workspaces')
      return json([{ id: 'w1', name: 'Default', isDefault: true, position: 0 }]);
    if (url.pathname === '/api/projects') {
      if ((await projectsAnswer()) === 'fail') return failure(500, 'Failed to fetch projects');
      return json({ items: [P1, P2], total: 2 });
    }
    if (url.pathname === '/api/epics' && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return json({ ...phase('99999999-9999-4999-8999-999999999999', 'Created', null) });
    }
    if (
      url.pathname.startsWith('/api/analytics/') &&
      url.searchParams.get('track') === rejectedTrack
    )
      return failure(400, 'Track does not belong to this project.');
    if (url.pathname === '/api/tracks') {
      if ((await rosterAnswer) === 'fail') return failure(500, 'Failed to load tracks');
      return json({ items: roster, total: roster.length });
    }
    if (url.pathname === `/api/epics/${ROOT}`)
      return sourceEpic ? json(sourceEpic) : failure(404, 'Epic not found');
    if (url.pathname === '/api/epics')
      return json({ items: sourceList, total: sourceList.length, limit: 1000, offset: 0 });
    if (url.pathname === '/api/analytics/spend') {
      const body = spendBody(url);
      return body ? json(body) : failure(500, 'Failed to load analytics');
    }
    if (url.pathname === '/api/analytics/gates') {
      const body = gatesBody(url);
      return body ? json(body) : failure(500, 'Failed to load reviews');
    }
    if (url.pathname === '/api/analytics/usage')
      return json({
        collectedSince,
        runs: { total: 1, complete: 1, partial: 0, unavailable: 0, inProgress: 0, notLinked: 0 },
        estimate: {
          snapshotDate: null,
          runsWithUsage: 0,
          runsFullyPriced: 0,
          unpricedModels: [],
        },
        agentTime,
        models: [],
        limitations: [],
        items: [],
        total: 0,
      });
    if (url.pathname.endsWith('/usage') && url.pathname.startsWith('/api/analytics/work/'))
      return json({
        accepted: 'not_recorded',
        estimate: { snapshotDate: null },
        agentTime,
        placed,
        phaseOnly: [],
        totals: [],
        shared: [
          {
            estimate: { usd: null, incomplete: false },
            runId: 'run-shared',
            kind: 'agent',
            agentName: 'Avery',
            agentRole: 'coder',
            providerName: 'claude',
            configuredModel: 'sonnet',
            configuredEffort: null,
            startedAt: '2026-10-14T09:00:00.000Z',
            endedAt: null,
            captureState: 'complete',
            limitations: [],
            models: [],
            linkedRootIds: [ROOT, OTHER_FIX],
            otherRootIds: [OTHER_FIX],
            otherPhaseIds: [OTHER_PHASE],
          },
        ],
      });
    if (url.pathname.startsWith('/api/analytics/work/')) {
      const rootId = url.pathname.split('/').pop()!;
      if (detailMissing) return failure(404, 'Not found');
      return json({
        header: item(rootId, detailHeader),
        summary: { remediations: [], followUpCount: 0, elapsedMs: 3_600_000 },
        reviews: {
          label: 'Not recorded',
          requests: [],
          rounds: [],
          firstPass: null,
          elapsedMs: null,
        },
        timeline: [
          { type: 'created', epicId: rootId, occurredAt: item(rootId).createdAt, rowIds: [] },
        ],
        tasks: [],
        evidence: [],
      });
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as jest.Mock;
});

let location: ReturnType<typeof useLocation>;
let navigate: ReturnType<typeof useNavigate>;
function Probe() {
  location = useLocation();
  navigate = useNavigate();
  return null;
}

let switchProject: (project: typeof P1) => void;
function Owner({ children }: { children: ReactNode }) {
  const [state, setState] = useState({ project: P1, version: 0 });
  switchProject = (project) => {
    useSelectedProjectMock.mockReturnValue(selection(project));
    setState((current) => ({ project, version: current.version + 1 }));
  };
  return (
    <TrackRouteOwner
      project={state.project}
      urlProjectId={undefined}
      retireUrlSelection={() => {}}
      selectionVersion={state.version}
    >
      {children}
    </TrackRouteOwner>
  );
}

function renderPage(entry = '/analytics') {
  // Window focus refetches only the queries that ask for it, as in the app's client.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <Probe />
        <Owner>
          <AnalyticsPage />
        </Owner>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

// The application's own project selection, so a background project check runs as in the app.
let selectProject: (projectId: string) => void;
function SelectionProbe() {
  selectProject = realSelection.useSelectedProject().setSelectedProjectId;
  return null;
}
function renderApp(entry = '/analytics', { routes = false } = {}) {
  useSelectedProjectMock.mockImplementation(realSelection.useSelectedProject);
  localStorage.clear();
  sessionStorage.setItem('devchain:selectedWorkspaceId', 'w1');
  sessionStorage.setItem('devchain:selectedProjectIdsByWorkspace', JSON.stringify({ w1: P1.id }));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <Probe />
        <realSelection.ProjectSelectionProvider>
          <SelectionProbe />
          {routes ? (
            <Routes>
              <Route path="/analytics" element={<AnalyticsPage />} />
              <Route path="*" element={<p>Elsewhere</p>} />
            </Routes>
          ) : (
            <AnalyticsPage />
          )}
        </realSelection.ProjectSelectionProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

const lastRequest = (pathname: string) =>
  [...requests].reverse().find((url) => url.pathname === pathname)!;
const param = (key: string) => new URLSearchParams(location.search).get(key);
const rows = () => screen.getAllByRole('row').slice(1);
const loaded = () => screen.findByRole('heading', { name: 'Epics by cost' });
const press = async (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) =>
  user.click(await screen.findByRole('button', { name }));
const spendReads = () => requests.filter((url) => url.pathname === '/api/analytics/spend').length;

describe('AnalyticsPage', () => {
  it('shows the key numbers of the three tabs and the epic list', async () => {
    spendBody = () => spend({ notTied: amount(30) });
    const { container } = renderPage();
    await loaded();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Total cost and tokens$400 · 400K tokens',
      'RemediationNo comparison',
      'Coding models, per task$50.00',
    ]);
    expect(rows()).toHaveLength(1);
    expect(screen.getByText(/\$30 of usage in this period is not on an epic/)).toBeInTheDocument();
    expect(param('tr')).toBe('main');
    expect(
      requests.filter((url) => /\/api\/analytics\/(overview|work)$/.test(url.pathname)),
    ).toEqual([]);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('lists the unclassified epics from the coverage notice', async () => {
    spendBody = () =>
      spend({
        coverage: { ...spend().coverage, unclassified: 1 },
        epics: [item(ROOT), item(REMOVED, { unclassified: true, kind: null, title: 'Untyped' })],
      });
    renderPage();
    const user = userEvent.setup();
    await loaded();
    expect(rows()).toHaveLength(2);
    await press(user, 'Show unclassified');
    await waitFor(() => expect(param('filter')).toBe('unclassified'));
    expect(rows()).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Untyped' })).toBeInTheDocument();
    await press(user, 'Remove filter Unclassified');
    await waitFor(() => expect(param('filter')).toBeNull());
    expect(rows()).toHaveLength(2);
  });

  it('keeps the tab, measure, filter, search and phase in the address, so Back restores them', async () => {
    const day = '2026-11-16';
    const COLUMN = /1 epic finished, 0 with remediation$/;
    spendBody = () =>
      spend({
        epics: [
          item(ROOT, { finishedAt: `${day}T10:00:00.000Z`, codingModels: ['model-a'] }),
          item(REMOVED, { title: 'Second' }),
        ],
      });
    renderPage();
    const user = userEvent.setup();
    await loaded();
    await user.click(screen.getByRole('button', { name: COLUMN }));
    await waitFor(() => expect(param('filter')).toBe(`day:${day}`));
    expect(rows()).toHaveLength(1);

    await user.click(screen.getByRole('tab', { name: /^Coding models/ }));
    await waitFor(() => expect(param('tab')).toBe('models'));
    await press(user, /model-a/);
    await waitFor(() => expect(param('filter')).toBe('model:model-a'));

    await user.click(screen.getByRole('radio', { name: 'Tokens' }));
    await waitFor(() => expect(param('measure')).toBe('tokens'));
    expect(screen.getByRole('heading', { name: 'Epics by tokens' })).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox'), 'Epic');
    await waitFor(() => expect(param('q')).toBe('Epic'));
    await press(user, /^Open history of/);
    await screen.findByRole('dialog', { name: 'Phase history' });

    act(() => navigate(-1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect([param('q'), param('measure'), param('filter')]).toEqual([
      'Epic',
      'tokens',
      'model:model-a',
    ]);
    act(() => navigate(-1));
    expect(await loaded()).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Coding models/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    act(() => navigate(-2));
    await waitFor(() => expect(param('filter')).toBe(`day:${day}`));
    expect(screen.getByRole('tab', { name: /^Total cost/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('button', { name: COLUMN })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['work_started', 'remediation_none', 'day:never', 'model:', 'toString'])(
    'opens a link with the old or unknown filter %s with no filter',
    async (filter) => {
      renderPage(`/analytics?filter=${filter}&tab=old&measure=old`);
      await loaded();
      expect(rows()).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it('offers Help for the page', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Help' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('reads whole UTC days with one start, and reads the spend once for each Refresh', async () => {
    renderPage('/analytics?period=7d');
    const user = userEvent.setup();
    await loaded();
    await press(user, 'Sessions and coverage');
    await screen.findByRole('dialog', { name: 'Sessions and coverage' });
    await user.keyboard('{Escape}');
    const midnight = new Date().setUTCHours(0, 0, 0, 0);
    const at = (days: number) => new Date(midnight + days * 86_400_000).toISOString();
    for (const read of ['spend', 'gates', 'usage'])
      expect(lastRequest(`/api/analytics/${read}`).searchParams.get('from')).toBe(at(-6));
    expect(lastRequest('/api/analytics/spend').searchParams.get('to')).toBe(at(1));

    const before = spendReads();
    const asOf = param('asOf')!;
    const answer = deferred<void>();
    const fetchAll = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/spend?')) await answer.promise;
      return fetchAll(input, init);
    }) as jest.Mock;
    spendBody = () => spend({ total: amount(500) });
    await press(user, 'Refresh');
    await waitFor(() => expect(Date.parse(param('asOf')!)).toBeGreaterThan(Date.parse(asOf)));
    expect(screen.getByRole('tab', { name: /\$400/ })).toBeInTheDocument();
    answer.resolve();
    expect(await screen.findByRole('tab', { name: /\$500/ })).toBeInTheDocument();
    expect(spendReads() - before).toBe(1);
  });

  it('offers Retry after a failed read, and keeps the last numbers after a failed Refresh', async () => {
    spendBody = () => undefined;
    renderPage();
    const user = userEvent.setup();
    expect(await screen.findByText('Failed to load analytics.')).toBeInTheDocument();
    spendBody = () => spend();
    await press(user, 'Retry');
    await loaded();
    expect(screen.queryByRole('alert')).toBeNull();

    spendBody = () => undefined;
    await press(user, 'Refresh');
    expect(await screen.findByText('Analytics were not refreshed.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /\$400/ })).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
  });

  it('shows the same amounts for an epic in its row and in the Usage tab of its phase', async () => {
    const epic = item(ROOT, {
      cells: [cell(60), cell(20, 'review')],
      original: amount(60),
      corrections: amount(20),
      exact: amount(50),
      estimated: amount(30),
    });
    spendBody = () => spend({ epics: [epic] });
    placed = { ...epic, total: amount(80) };
    renderPage();
    const user = userEvent.setup();
    await loaded();
    expect(within(rows()[0]).getByRole('button', { name: /Corrections/ })).toHaveAccessibleName(
      `Epic ${ROOT.slice(0, 4)}: $80. First delivery $60, 75%. Corrections $20, 25%.`,
    );
    expect(screen.getByText(/^63% of this total is exact/)).toBeInTheDocument();
    await press(user, /^Open history of/);
    await user.click(await screen.findByRole('tab', { name: 'Usage' }));
    const usage = await screen.findByLabelText('Usage of this epic', { selector: 'dl' });
    expect(Array.from(usage.children, (part) => part.textContent)).toEqual([
      'Whole epic$8080K tokens',
      'Exact part$50 63%50K tokens',
      'Estimated part$30 38%30K tokens',
      'Corrections$20 25%20K tokens',
    ]);
  });

  it('refetches the reads for a period or track change and restores the view on Back', async () => {
    renderPage('/analytics?filter=day:2026-11-16');
    await loaded();
    fireEvent.click(screen.getByRole('combobox', { name: 'Period' }));
    fireEvent.click(await screen.findByRole('option', { name: /Last 7 days/ }));
    await waitFor(() => expect(param('period')).toBe('7d'));
    expect(param('filter')).toBeNull();
    await waitFor(() => {
      const from = Date.parse(lastRequest('/api/analytics/spend').searchParams.get('from')!);
      expect(Date.now() - from).toBeLessThan(7 * 86_400_000);
    });

    fireEvent.click(screen.getByRole('combobox', { name: 'Track' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Feature' }));
    await waitFor(() => expect(param('tr')).toBe('t1'));
    await waitFor(() => {
      expect(lastRequest('/api/analytics/spend').searchParams.get('track')).toBe('t1');
      expect(lastRequest('/api/analytics/gates').searchParams.get('track')).toBe('t1');
    });
    expect(sessionStorage.getItem('chat-track:project-1')).toBe('t1');

    act(() => navigate(-1));
    expect(param('tr')).toBe('main');
    expect(param('period')).toBe('7d');
    act(() => navigate(-1));
    expect(param('period')).toBeNull();
    expect(param('filter')).toBe('day:2026-11-16');
    expect(screen.getByRole('combobox', { name: 'Period' })).toHaveTextContent(periodLabel('30d'));
  });

  it('never saves All tracks and falls back to Main for a removed track', async () => {
    sessionStorage.setItem('chat-track:project-1', 'main');
    renderPage('/analytics?tr=gone');
    await waitFor(() => expect(param('tr')).toBe('main'));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Track' }));
    fireEvent.click(await screen.findByRole('option', { name: 'All tracks' }));
    await waitFor(() => expect(param('tr')).toBe('all'));
    expect(sessionStorage.getItem('chat-track:project-1')).toBe('main');
  });

  it('distinguishes an empty project, an empty period and a period with usage and no epic', async () => {
    spendBody = () => quiet(0);
    collectedSince = null;
    const first = renderPage();
    expect(await screen.findByText('No activity recorded yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open the Board' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show all time' })).not.toBeInTheDocument();
    first.unmount();

    // A session outside the period is activity too.
    collectedSince = '2026-10-01T00:00:00.000Z';
    const second = renderPage();
    expect(await screen.findByText('No work in this period')).toBeInTheDocument();
    expect(screen.queryByText('No activity recorded yet')).not.toBeInTheDocument();
    second.unmount();

    spendBody = () => spend({ coverage: { ...spend().coverage, rowCount: 0 }, epics: [] });
    const third = renderPage();
    expect(await screen.findByRole('tab', { name: /\$400/ })).toBeInTheDocument();
    expect(screen.getByText('No epic was created or finished in this period.')).toBeInTheDocument();
    third.unmount();

    spendBody = () => quiet(40);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show all time' }));
    await waitFor(() => expect(param('period')).toBe('all'));
    await waitFor(() =>
      expect(lastRequest('/api/analytics/spend').searchParams.has('from')).toBe(false),
    );
  });

  it('clears the filter, open phase and cached rows of the earlier project', async () => {
    const { queryClient } = renderPage();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Open 1' }));
    await waitFor(() => expect(param('filter')).toBe('open'));
    fireEvent.click(
      await screen.findByRole('button', { name: `Open history of Epic ${ROOT.slice(0, 4)}` }),
    );
    await waitFor(() => expect(param('phase')).toBe(ROOT));

    act(() => switchProject(P2));
    await waitFor(() =>
      expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe('project-2'),
    );
    expect(param('filter')).toBeNull();
    expect(param('phase')).toBeNull();
    expect(
      queryClient.getQueriesData({ queryKey: analyticsQueryKeys.project('project-1') }),
    ).toEqual([]);
  });

  it('opens the phase history from a row, keeps it in the URL and returns focus on Escape', async () => {
    renderPage();
    const user = userEvent.setup();
    const open = await screen.findByRole('button', {
      name: `Open history of Epic ${ROOT.slice(0, 4)}`,
    });
    await user.click(open);
    await waitFor(() => expect(param('phase')).toBe(ROOT));
    const panel = await screen.findByRole('dialog', { name: 'Phase history' });
    expect(await within(panel).findByRole('tab', { name: 'Timeline' })).toBeInTheDocument();
    expect(lastRequest(`/api/analytics/work/${ROOT}`).searchParams.get('track')).toBe('main');
    expect(mockLowerTerminalWindows).toHaveBeenLastCalledWith(true);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(param('phase')).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Phase history' })).not.toBeInTheDocument();
    await waitFor(() => expect(open).toHaveFocus());
    expect(rows()).toHaveLength(1);
  });

  it('returns focus to the list heading when the closed phase has no row in the list', async () => {
    renderPage(`/analytics?tr=main&phase=${REMOVED}`);
    await screen.findByRole('dialog', { name: 'Phase history' });
    // The open panel hides the page from the accessibility tree.
    await screen.findByRole('button', { name: /^Open history of/, hidden: true });
    await userEvent.setup().keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Epics by cost' })).toHaveFocus(),
    );
  });

  it('closes a panel opened with a malformed phase without throwing', async () => {
    const malformed = 'a"][';
    renderPage(`/analytics?tr=main&phase=${encodeURIComponent(malformed)}`);
    await screen.findByRole('dialog', { name: 'Phase history' });
    const user = userEvent.setup();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(param('phase')).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Phase history' })).not.toBeInTheDocument();
  });

  it('opens Sessions and coverage on demand, returns focus and closes on a project change', async () => {
    renderPage();
    const user = userEvent.setup();
    await loaded();
    expect(screen.queryByRole('table', { name: /Usage by model/ })).not.toBeInTheDocument();
    expect(requests.some((url) => url.pathname === '/api/analytics/usage')).toBe(false);

    const link = screen.getByRole('button', { name: 'Sessions and coverage' });
    link.focus();
    await user.keyboard('{Enter}');
    const panel = await screen.findByRole('dialog', { name: 'Sessions and coverage' });
    expect(await within(panel).findByText(/^Collected since/)).toBeInTheDocument();
    expect(lastRequest('/api/analytics/usage').searchParams.get('track')).toBe('main');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(link).toHaveFocus());

    await user.click(link);
    await screen.findByRole('dialog', { name: 'Sessions and coverage' });
    act(() => switchProject(P2));
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Sessions and coverage' }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/^Collected since/)).not.toBeInTheDocument();
  });

  it('opens the delivery phase of a shared session in All tracks and goes back', async () => {
    renderPage(`/analytics?tr=main&phase=${ROOT}`);
    const user = userEvent.setup();
    const panel = within(await screen.findByRole('dialog', { name: 'Phase history' }));
    await user.click(await panel.findByRole('tab', { name: 'Usage' }));
    expect(panel.queryByRole('button', { name: `Open phase ${OTHER_FIX.slice(0, 8)}` })).toBeNull();
    await user.click(
      await panel.findByRole('button', { name: `Open phase ${OTHER_PHASE.slice(0, 8)}` }),
    );
    await waitFor(() => expect(param('phase')).toBe(OTHER_PHASE));
    expect(param('tr')).toBe('all');
    await waitFor(() =>
      expect(lastRequest(`/api/analytics/work/${OTHER_PHASE}`).searchParams.get('track')).toBe(
        'all',
      ),
    );
    expect(sessionStorage.getItem('chat-track:project-1')).toBe('main');

    act(() => navigate(-1));
    expect(param('phase')).toBe(ROOT);
    expect(param('tr')).toBe('main');
    expect(await screen.findByRole('dialog', { name: 'Phase history' })).toBeInTheDocument();
  });

  it('shows the panel for a phase in the URL and closes it on a project change', async () => {
    renderPage(`/analytics?tr=main&phase=${ROOT}`);
    expect(await screen.findByRole('dialog', { name: 'Phase history' })).toBeInTheDocument();
    act(() => switchProject(P2));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Phase history' })).not.toBeInTheDocument(),
    );
    expect(param('phase')).toBeNull();
  });

  it('shows a removed root by short ID without a link and marks unclassified roots', async () => {
    spendBody = () =>
      spend({
        epics: [
          item(REMOVED, { deleted: true, title: null, statusMeaning: 'removed', state: 'removed' }),
          item(ROOT, { unclassified: true, kind: null, title: 'Untyped' }),
        ],
      });
    renderPage();
    const [removed, unclassified] = await waitFor(() => {
      const found = rows();
      expect(found).toHaveLength(2);
      return found;
    });
    expect(within(removed).getByText(REMOVED.slice(0, 8))).toBeInTheDocument();
    expect(within(removed).getByText('removed')).toBeInTheDocument();
    expect(within(removed).queryByRole('link')).not.toBeInTheDocument();
    expect(within(unclassified).getByRole('link', { name: 'Untyped' })).toHaveAttribute(
      'href',
      `/epics/${ROOT}`,
    );
    expect(within(unclassified).getByText('Unclassified')).toBeInTheDocument();
  });

  it('works from the keyboard', async () => {
    renderPage();
    await loaded();
    const user = userEvent.setup();
    screen.getByRole('tab', { name: /^Total cost/ }).focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(param('tab')).toBe('remediation'));
    screen.getByRole('button', { name: 'All 1' }).focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'No remediation 0' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(param('filter')).toBe('no-remediation'));
    await user.keyboard(' ');
    await waitFor(() => expect(param('filter')).toBeNull());
  });
});

describe('AnalyticsPage reviews', () => {
  const line = () => screen.findByRole('button', { name: /^Reviews:/ });
  const drawer = async () => within(await screen.findByRole('dialog', { name: 'Reviews' }));
  const section = async (name: string) => within((await drawer()).getByRole('region', { name }));

  it('shows the numbers under the quick view and each section with its denominators', async () => {
    gatesBody = () => recordedGates();
    renderPage();
    const user = userEvent.setup();
    const button = await line();
    expect(button).toHaveAccessibleName('Reviews: 3 decisions recorded · first-pass 1 of 2 phases');
    await user.click(button);

    const names = async (heading: string) =>
      (await section(heading)).getAllByRole('listitem').map((row) => row.textContent?.trim());
    expect(await names('Final review')).toEqual([
      'Requests 4',
      'Decisions 3 / 4 requests',
      'First-pass approvals 1 / 2 phases',
      'Re-reviews 1 / 4 requests',
      'Undelivered 1 / 4 requests',
    ]);
    expect(await names('Correction rounds')).toEqual([
      'Changes requested 1 / 3 decisions',
      'Remediation epic 1 / 1 decisions',
      'Direct fix 0 / 1 decisions',
      'Next review pending 0 / 1 decisions',
      'Approved after a return 1 / 1 phases',
    ]);
    expect(await axe(screen.getByRole('dialog', { name: 'Reviews' }))).toHaveNoViolations();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('shows the finding numbers with their denominators and opens their phase', async () => {
    const one = over(1, [REMOVED]);
    const four = over(4, [ROOT, REMOVED]);
    gatesBody = () =>
      recordedGates({
        findings: {
          recorded: four,
          byTier: { critical: one, defect: { ...four, count: 3 } },
          open: one,
          fixed: { ...four, count: 3 },
          stillOpenAfterReReview: one,
          coverage: { withFindings: 1, of: 2, phaseIds: [REMOVED] },
        },
      });
    renderPage();
    const user = userEvent.setup();
    await user.click(await line());

    const findings = await section('Findings');
    expect(findings.getAllByRole('listitem').map((row) => row.textContent?.trim())).toEqual([
      'Findings recorded 4',
      'Critical 1 / 4 findings',
      'Defect 3 / 4 findings',
      'Fixed 3 / 4 findings',
      'Open 1 / 4 findings',
      'Not fixed at a re-review 1 / 4 findings',
      'Changes requested with findings 1 / 2 decisions',
    ]);
    await user.click(findings.getByRole('button', { name: /^Critical/ }));
    await user.click(
      (await section('Findings')).getByRole('button', {
        name: `Open phase ${REMOVED.slice(0, 8)}`,
      }),
    );
    await screen.findByRole('dialog', { name: 'Phase history' });
    expect(param('phase')).toBe(REMOVED);
  });

  it('reads Not recorded, never 0, without finding data', async () => {
    gatesBody = () => recordedGates();
    renderPage();
    await userEvent.setup().click(await line());
    const findings = await section('Findings');
    expect(findings.getByText('Not recorded')).toBeInTheDocument();
    expect(findings.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('opens a phase from a number and comes back to the same number', async () => {
    gatesBody = () => recordedGates();
    renderPage();
    const user = userEvent.setup();
    await user.click(await line());
    await user.click((await drawer()).getByRole('button', { name: /^First-pass approvals/ }));
    const phases = await section('Final review');
    expect(
      phases.getByRole('button', { name: `Open phase Epic ${ROOT.slice(0, 4)}` }).closest('li'),
    ).toHaveTextContent('approved at first review');
    const returned = phases.getByRole('button', { name: `Open phase ${REMOVED.slice(0, 8)}` });
    expect(returned.closest('li')).toHaveTextContent('returned at first review');
    await user.click(returned);

    await screen.findByRole('dialog', { name: 'Phase history' });
    expect(param('phase')).toBe(REMOVED);
    expect(screen.queryByRole('dialog', { name: 'Reviews' })).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(param('phase')).toBeNull());
    await waitFor(async () =>
      expect(
        (await drawer()).getByRole('button', { name: `Open phase ${REMOVED.slice(0, 8)}` }),
      ).toHaveFocus(),
    );
    await user.keyboard('{Escape}');
    await waitFor(async () => expect(await line()).toHaveFocus());
  });

  it('reads Not recorded before collection and explains the empty drawer', async () => {
    renderPage();
    const button = await line();
    expect(button).toHaveAccessibleName('Reviews: Not recorded');
    await userEvent.setup().click(button);
    expect((await drawer()).getByText('No reviews recorded yet')).toBeInTheDocument();
    expect((await drawer()).queryByRole('region')).not.toBeInTheDocument();
  });

  it('tells an empty period from a project with no reviews', async () => {
    gatesBody = () => gates({ firstRecordedAt: '2026-10-01T00:00:00.000Z' });
    renderPage();
    await userEvent.setup().click(await line());
    expect((await drawer()).getByText('No reviews in this period')).toBeInTheDocument();
  });

  it('shows recorded reviews of a project with no recorded work instead of No activity', async () => {
    spendBody = () => quiet(0);
    const finalReview = {
      ...gates().finalReview,
      requests: over(1, [ROOT]),
      decisions: zero,
    };
    gatesBody = () => gates({ firstRecordedAt: '2026-10-01T00:00:00.000Z', finalReview });
    renderPage();
    expect(await line()).toHaveAccessibleName(
      'Reviews: 0 decisions recorded · first-pass not recorded',
    );
    expect(screen.queryByText('No activity recorded yet')).not.toBeInTheDocument();
    await userEvent.setup().click(await line());
    expect((await section('Correction rounds')).getByText('Not recorded')).toBeInTheDocument();
  });

  it('keeps the spend and offers Retry when the reviews fail to load', async () => {
    gatesBody = () => undefined;
    renderPage();
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText('Failed to load reviews.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Total cost/ })).toBeInTheDocument();
    gatesBody = () => recordedGates();
    await userEvent.setup().click(alert.getByRole('button', { name: 'Retry' }));
    expect(await line()).toBeInTheDocument();
  });

  describe('a failed read', () => {
    const STALE = 'Reviews were not refreshed.';
    afterEach(() => focusManager.setFocused(undefined));
    const refocus = () => {
      act(() => focusManager.setFocused(false));
      act(() => focusManager.setFocused(true));
    };

    it.each(['summary line', 'drawer'] as const)(
      'keeps the numbers and offers Retry in the %s',
      async (where) => {
        let fail = false;
        gatesBody = () => (fail ? undefined : recordedGates());
        renderPage();
        const user = userEvent.setup();
        await line();
        if (where === 'drawer') await user.click(await line());
        const place = async () => (where === 'drawer' ? await drawer() : screen);
        fail = true;
        refocus();
        const alert = await (await place()).findByRole('alert');
        expect(alert).toHaveTextContent(STALE);
        if (where === 'drawer')
          expect(
            (await section('Final review')).getByRole('button', { name: /^Requests/ }),
          ).toHaveTextContent('4');
        else expect(await line()).toHaveAccessibleName(/3 decisions recorded/);
        fail = false;
        await user.click(within(alert).getByRole('button', { name: 'Retry' }));
        await waitFor(async () => expect((await place()).queryByRole('alert')).toBeNull());
      },
    );

    describe('of a project with no activity', () => {
      const EMPTY = 'No activity recorded yet';
      beforeEach(() => {
        spendBody = () => quiet(0);
        collectedSince = null;
      });

      it.each([
        ['still empty', () => gates(), EMPTY],
        ['recorded reviews', () => recordedGates(), undefined],
      ])('is visible, and Retry leads to %s', async (_, after, title) => {
        let fail = false;
        gatesBody = () => (fail ? undefined : gates());
        renderPage();
        await screen.findByText(EMPTY);
        expect(screen.queryByRole('alert')).toBeNull();
        fail = true;
        refocus();
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(STALE);
        gatesBody = after;
        await userEvent.setup().click(within(alert).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        if (title) expect(screen.getByText(title)).toBeInTheDocument();
        else {
          expect(screen.queryByText(EMPTY)).toBeNull();
          expect(await line()).toHaveAccessibleName(/3 decisions recorded/);
        }
      });

      it('stays visible after Retry of a failed spend read', async () => {
        let fail = false;
        gatesBody = () => (fail ? undefined : gates());
        renderPage();
        await screen.findByText(EMPTY);
        fail = true;
        const fetchAll = global.fetch;
        let failSpend = true;
        global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
          failSpend && String(input).includes('/spend?')
            ? fetchAll('/api/analytics/none', init)
            : fetchAll(input, init),
        ) as jest.Mock;
        refocus();
        const user = userEvent.setup();
        const spendAlert = (await screen.findByText('Analytics were not refreshed.')).closest(
          '[role="alert"]',
        ) as HTMLElement;
        failSpend = false;
        await user.click(within(spendAlert).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
        expect(screen.getByText(EMPTY)).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent(STALE);
      });
    });

    it('shows loading, then an error with Retry, in the drawer after a track removal', async () => {
      gatesBody = () => recordedGates();
      renderPage('/analytics?tr=t1');
      const user = userEvent.setup();
      await user.click(await line());
      const held = deferred<void>();
      const fetchAll = global.fetch;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/gates?') && String(input).includes('track=main'))
          await held.promise;
        return fetchAll(input, init);
      }) as jest.Mock;
      gatesBody = () => undefined;
      roster = [];
      act(() => {
        mockSocket.emit('message', { topic: `project/${P1.id}/state`, type: 'track.removed' });
      });
      expect(await (await drawer()).findByLabelText('Loading reviews')).toBeInTheDocument();
      held.resolve();
      const alert = await (await drawer()).findByRole('alert');
      expect(alert).toHaveTextContent('Failed to load reviews.');
      gatesBody = () => recordedGates();
      await user.click(within(alert).getByRole('button', { name: 'Retry' }));
      expect(await (await drawer()).findByRole('region', { name: 'Final review' })).toBeVisible();
    });
  });

  describe('during a project check', () => {
    const FAILED = 'Could not verify this project.';
    const phaseName = `Open phase ${REMOVED.slice(0, 8)}`;
    async function openCheckedDrawer() {
      gatesBody = () => recordedGates();
      renderApp();
      const user = userEvent.setup();
      await user.click(await line());
      await user.click((await drawer()).getByRole('button', { name: /^First-pass approvals/ }));
      projectsAnswer = async () => 'fail';
      act(() => void window.dispatchEvent(new Event('offline')));
      act(() => void window.dispatchEvent(new Event('online')));
      expect(await (await drawer()).findByText(FAILED)).toBeInTheDocument();
      return user;
    }

    it('blocks the phase targets until Retry succeeds and then an explicit click', async () => {
      const user = await openCheckedDrawer();
      const target = (await drawer()).getByRole('button', { name: phaseName });
      expect(target).toBeDisabled();
      projectsAnswer = async () => 'ok';
      await user.click((await drawer()).getByRole('button', { name: 'Retry' }));
      await waitFor(async () => expect((await drawer()).queryByText(FAILED)).toBeNull());
      expect(param('phase')).toBeNull();
      await user.click((await drawer()).getByRole('button', { name: phaseName }));
      await screen.findByRole('dialog', { name: 'Phase history' });
      expect(param('phase')).toBe(REMOVED);
    });

    it('closes while the check is open', async () => {
      const user = await openCheckedDrawer();
      await user.click((await drawer()).getByRole('button', { name: 'Close reviews' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Reviews' })).toBeNull());
    });

    it('closes on a confirmed project change', async () => {
      await openCheckedDrawer();
      projectsAnswer = async () => 'ok';
      act(() => selectProject(P2.id));
      act(() => void window.dispatchEvent(new Event('offline')));
      act(() => void window.dispatchEvent(new Event('online')));
      await waitFor(() =>
        expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe(P2.id),
      );
      expect(screen.queryByRole('dialog', { name: 'Reviews' })).toBeNull();
    });
  });
});

// The mounted page: the scope, the panel and the draft are owned at different levels of it.
describe('AnalyticsPage scope checks and remediation drafts', () => {
  const FORM = 'Create Epic';
  const SOURCE = 'Original phase (required)';
  const count = (pathname: string) => requests.filter((url) => url.pathname === pathname).length;
  const rosterIdle = (queryClient: QueryClient) =>
    waitFor(() =>
      expect(queryClient.isFetching({ queryKey: tracksQueryKeys.list(P1.id) })).toBe(0),
    );
  const form = () => within(screen.getByRole('dialog', { name: FORM }));

  async function openDraft(track: string, mount = renderPage) {
    const trackId = track === 'main' ? null : track;
    detailHeader = { trackId, title: 'Delivery' };
    sourceEpic = phase(ROOT, 'Delivery', trackId);
    sourceList = [sourceEpic, phase(OTHER_PHASE, 'Other phase', trackId)];
    const view = mount(`/analytics?tr=${track}&phase=${ROOT}`);
    const user = userEvent.setup();
    const panel = await screen.findByRole('dialog', { name: 'Phase history' });
    await user.click(await within(panel).findByRole('button', { name: 'Create remediation' }));
    await screen.findByRole('dialog', { name: FORM });
    await waitFor(() =>
      expect(form().getByRole('combobox', { name: SOURCE })).toHaveTextContent('Delivery'),
    );
    return { ...view, user, panel };
  }

  it.each(['immediate', 'delayed', 'failed'] as const)(
    'keeps Create remediation open with its source on a named track while the roster refetches (%s answer)',
    async (answer) => {
      const { queryClient, panel } = await openDraft('t1');
      await rosterIdle(queryClient);
      const held = deferred<'ok' | 'fail'>();
      // A network answer, even a prompt one, arrives after the page renders the check.
      rosterAnswer =
        answer === 'immediate'
          ? new Promise((resolve) => setTimeout(() => resolve('ok'), 5))
          : held.promise;
      const before = count('/api/tracks');
      act(() => void queryClient.invalidateQueries({ queryKey: tracksQueryKeys.list(P1.id) }));
      await waitFor(() => expect(count('/api/tracks')).toBeGreaterThan(before));
      if (answer !== 'immediate') {
        expect(form().getByRole('combobox', { name: SOURCE })).toHaveTextContent('Delivery');
        act(() => held.resolve(answer === 'failed' ? 'fail' : 'ok'));
      }
      await rosterIdle(queryClient);
      expect(form().getByRole('combobox', { name: SOURCE })).toHaveTextContent('Delivery');
      expect(form().getByRole('button', { name: 'Create' })).toBeEnabled();
      expect(panel).toBeInTheDocument();
      expect(param('tr')).toBe('t1');
      if (answer === 'failed')
        expect(screen.getByText('Failed to load tracks.')).toBeInTheDocument();
    },
  );

  it.each([
    { track: 't1', loss: 'deletion' },
    { track: 't1', loss: 'move' },
    { track: 'main', loss: 'deletion' },
    { track: 'main', loss: 'move' },
  ] as const)(
    'keeps the draft text in $track through a roster refetch and a source $loss, then closes it on a project change',
    async ({ track, loss }) => {
      const { queryClient, user, panel } = await openDraft(track);
      await user.type(form().getByLabelText('Title *'), 'Fix the report');
      await user.type(form().getByLabelText('Description'), 'Steps to repeat');
      const textKept = () => {
        expect(form().getByLabelText('Title *')).toHaveValue('Fix the report');
        expect(form().getByLabelText('Description')).toHaveValue('Steps to repeat');
      };

      act(() => void queryClient.invalidateQueries({ queryKey: tracksQueryKeys.list(P1.id) }));
      await rosterIdle(queryClient);
      textKept();
      expect(form().getByRole('combobox', { name: SOURCE })).toHaveTextContent('Delivery');

      if (loss === 'deletion') {
        detailHeader = { ...detailHeader, deleted: true, title: null, state: 'removed' };
        sourceEpic = null;
      } else {
        detailMissing = true;
        sourceEpic = { ...sourceEpic!, trackId: 'elsewhere', version: 2 };
      }
      sourceList = sourceList.filter(({ id }) => id !== ROOT);
      act(
        () =>
          void queryClient.invalidateQueries({
            queryKey: analyticsQueryKeys.detail(P1.id, track, ROOT),
          }),
      );
      await waitFor(() =>
        expect(form().getByRole('combobox', { name: SOURCE })).toHaveTextContent(
          'Choose a phase or general epic',
        ),
      );
      textKept();
      expect(form().getByRole('button', { name: 'Create' })).toBeDisabled();
      // The open form hides the panel from the accessibility tree.
      expect(
        within(panel).queryByRole('button', { name: 'Create remediation', hidden: true }),
      ).not.toBeInTheDocument();
      if (loss === 'move') {
        expect(
          within(panel).getByText('This epic has no recorded history in the selected track.'),
        ).toBeInTheDocument();
        expect(within(panel).queryByText('Delivery')).not.toBeInTheDocument();
      }

      fireEvent.click(form().getByRole('combobox', { name: SOURCE }));
      fireEvent.click(await screen.findByRole('option', { name: 'Other phase' }));
      expect(form().getByRole('button', { name: 'Create' })).toBeEnabled();

      act(() => switchProject(P2));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: FORM })).not.toBeInTheDocument(),
      );
    },
  );

  it.each(['window focus', 'track event', 'rejected read'] as const)(
    'reads the roster once after the selected track is removed (%s) and falls back to Main',
    async (trigger) => {
      const { queryClient } = renderPage('/analytics?tr=t1');
      await loaded();
      expect(lastRequest('/api/analytics/spend').searchParams.get('track')).toBe('t1');
      await rosterIdle(queryClient);
      roster = [];
      rejectedTrack = 't1';
      const before = count('/api/tracks');
      const rejected = () =>
        requests.filter(
          (url) =>
            url.pathname.startsWith('/api/analytics/') && url.searchParams.get('track') === 't1',
        ).length;

      act(() => {
        if (trigger === 'window focus') window.dispatchEvent(new Event('visibilitychange'));
        else if (trigger === 'track event')
          mockSocket.emit('message', { topic: `project/${P1.id}/state`, type: 'track.removed' });
        else void queryClient.invalidateQueries({ queryKey: analyticsQueryKeys.project(P1.id) });
      });

      await waitFor(() => expect(param('tr')).toBe('main'));
      await waitFor(() =>
        expect(lastRequest('/api/analytics/spend').searchParams.get('track')).toBe('main'),
      );
      expect(screen.getByRole('combobox', { name: 'Track' })).toHaveTextContent('Main');
      expect(sessionStorage.getItem('chat-track:project-1')).toBe('main');
      expect(await loaded()).toBeInTheDocument();
      await rosterIdle(queryClient);
      expect(count('/api/tracks') - before).toBe(1);

      const settled = rejected();
      const mainReads = count('/api/analytics/spend');
      act(() => window.dispatchEvent(new Event('visibilitychange')));
      await waitFor(() => expect(count('/api/analytics/spend')).toBeGreaterThan(mainReads));
      expect(rejected()).toBe(settled);
      expect(count('/api/tracks') - before).toBe(1);
    },
  );
  const RECONNECTS = ['a reconnect (immediate)', 'a reconnect (200 ms)', 'a failed reconnect'];
  it.each([
    ...['main', 't1'].flatMap((track) =>
      [...RECONNECTS, 'a project change'].map((event) => ({ track, event })),
    ),
    { track: 't1', event: 'a removal of its track' },
  ])(
    'keeps an open draft and its text through $event on $track, with the real project selection',
    async ({ track, event }) => {
      const { user, queryClient } = await openDraft(track, renderApp);
      await user.type(form().getByLabelText('Title *'), 'Fix the report');
      await user.type(form().getByLabelText('Description'), 'Steps to repeat');
      const textKept = () => {
        expect(form().getByLabelText('Title *')).toHaveValue('Fix the report');
        expect(form().getByLabelText('Description')).toHaveValue('Steps to repeat');
      };
      const create = () => form().getByRole('button', { name: 'Create' });
      const source = () => form().getByRole('combobox', { name: SOURCE });
      const start = requests.length;
      const otherProjectReads = () =>
        requests
          .slice(start)
          .filter(
            (url) =>
              url.pathname.startsWith('/api/analytics/') &&
              url.searchParams.get('projectId') !== P1.id,
          );

      if (event === 'a project change') {
        act(() => selectProject(P2.id));
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: FORM })).not.toBeInTheDocument(),
        );
        expect(param('phase')).toBeNull();
        await waitFor(() =>
          expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe(P2.id),
        );
        expect(queryClient.getQueriesData({ queryKey: analyticsQueryKeys.project(P1.id) })).toEqual(
          [],
        );
        expect(screen.queryByText('Delivery')).not.toBeInTheDocument();
        expect(posts).toEqual([]);
        return;
      }

      if (event === 'a removal of its track') {
        // The live phase moves to Main with its track.
        roster = [];
        rejectedTrack = 't1';
        detailHeader = { trackId: null, title: 'Delivery' };
        sourceEpic = { ...phase(ROOT, 'Delivery', null), version: 2 };
        sourceList = [sourceEpic, phase(OTHER_PHASE, 'Other phase', 't1')];
        act(() => {
          mockSocket.emit('message', { topic: `project/${P1.id}/state`, type: 'track.removed' });
        });
        await waitFor(() => expect(param('tr')).toBe('main'));
        expect(
          await within(screen.getByRole('dialog', { name: FORM })).findByText(
            'The track of this draft was removed. The draft now targets Main. Choose the source again.',
          ),
        ).toBeInTheDocument();
        textKept();
        expect(form().getByText('Destination track').parentElement).toHaveTextContent('Main');
        await waitFor(() => expect(source()).toHaveTextContent('Choose a phase or general epic'));
        expect(create()).toBeDisabled();
        fireEvent.click(source());
        fireEvent.click(await screen.findByRole('option', { name: 'Delivery' }));
        expect(create()).toBeEnabled();
        await user.click(create());
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: FORM })).not.toBeInTheDocument(),
        );
        expect(posts).toHaveLength(1);
        expect(posts[0].trackId).toBeUndefined();
        expect(posts[0].relation?.relatedEpicId).toBe(ROOT);
        return;
      }

      const answer = deferred<'ok' | 'fail'>();
      projectsAnswer = () => answer.promise;
      const before = count('/api/projects');
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      await waitFor(() => expect(count('/api/projects')).toBeGreaterThan(before));
      if (event === 'a reconnect (immediate)') {
        act(() => answer.resolve('ok'));
      } else if (event === 'a reconnect (200 ms)') {
        expect(form().getByText('Checking project…')).toBeInTheDocument();
        textKept();
        expect(create()).toBeDisabled();
        await act(() => new Promise((done) => setTimeout(done, 200)));
        textKept();
        act(() => answer.resolve('ok'));
      } else {
        act(() => answer.resolve('fail'));
        expect(await form().findByText('Could not verify this project.')).toBeInTheDocument();
        textKept();
        expect(create()).toBeDisabled();
        projectsAnswer = async () => 'ok';
        await user.click(form().getByRole('button', { name: 'Retry' }));
      }
      await waitFor(() => expect(create()).toBeEnabled());
      textKept();
      expect(source()).toHaveTextContent('Delivery');
      expect(param('phase')).toBe(ROOT);
      expect(otherProjectReads()).toEqual([]);
      expect(posts).toEqual([]);
    },
  );
});

// The application shell: the project selection, the backend boundary and the remote gate own
// parts of the page, so only the mounted shell shows what a gate or a check removes.
describe('AnalyticsPage remediation drafts in the application shell', () => {
  const FORM = 'Create Epic';
  const SOURCE = 'Original phase (required)';
  const MOVED =
    'The track of this draft was removed. The draft now targets Main. Choose the source again.';
  const REMOTE = '55555555-5555-4555-8555-555555555555';
  const TRACK_2 = { ...TRACK, id: 't2', name: 'Second', branch: 'tracks/second' };
  const count = (pathname: string) => requests.filter((url) => url.pathname === pathname).length;
  const form = () => within(screen.getByRole('dialog', { name: FORM }));
  const create = () => form().getByRole('button', { name: 'Create' });
  const source = () => form().getByRole('combobox', { name: SOURCE });
  const textKept = () => {
    expect(form().getByLabelText('Title *')).toHaveValue('Fix the report');
    expect(form().getByLabelText('Description')).toHaveValue('Steps to repeat');
  };
  let vmOwned: boolean;
  let remoteOnline: boolean;
  let remoteReads: URL[];
  let sent: { url: string; method?: string; body?: unknown }[];
  // The create commits on receipt; only its answer waits for this.
  let createAnswer: Promise<'ok' | 'refuse' | 'lose' | 'proxy-lost'> | undefined;

  beforeEach(() => {
    vmOwned = false;
    remoteOnline = true;
    remoteReads = [];
    sent = [];
    createAnswer = undefined;
    const home = global.fetch as jest.Mock;
    // The remote proxy: a VM-owned project's routes start with /r/<remote ID>.
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      sent.push({ url: target, method: init?.method, body: init?.body });
      const url = new URL(target, 'http://localhost');
      if (url.pathname === '/api/remotes/bindings')
        return json({
          items: vmOwned ? [{ projectId: P1.id, remoteId: REMOTE, state: 'remote' }] : [],
        });
      if (url.pathname === '/api/remotes')
        return json({
          items: [{ id: REMOTE, name: 'Builder', online: remoteOnline, versionMatches: true }],
        });
      const prefix = `/r/${REMOTE}`;
      const remote = url.pathname.startsWith(prefix);
      if (remote) remoteReads.push(url);
      const response: Response = await home(remote ? target.replace(prefix, '') : input, init);
      if (init?.method !== 'POST' || !url.pathname.endsWith('/api/epics') || !createAnswer)
        return response;
      const answer = await createAnswer;
      if (answer === 'lose') throw new TypeError('Failed to fetch');
      // The Home proxy answers 500 when the VM committed and then dropped its connection.
      if (answer === 'proxy-lost') return failure(500, 'Undici Socket Error');
      return answer === 'refuse' ? failure(400, 'Related Epic not found') : response;
    }) as jest.Mock;
  });

  function renderShell(entry: string, { routes = false } = {}) {
    useSelectedProjectMock.mockImplementation(realSelection.useSelectedProject);
    localStorage.clear();
    sessionStorage.setItem('devchain:selectedWorkspaceId', 'w1');
    sessionStorage.setItem('devchain:selectedProjectIdsByWorkspace', JSON.stringify({ w1: P1.id }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[entry]}>
          <Probe />
          <realSelection.ProjectSelectionProvider>
            <SelectionProbe />
            <BackendProvider>
              <RemediationDraftProvider>
                <BackendBoundary>
                  <ProjectGate scope="page">
                    {routes ? (
                      <Routes>
                        <Route path="/analytics" element={<AnalyticsPage />} />
                        <Route path="*" element={<p>Elsewhere</p>} />
                      </Routes>
                    ) : (
                      <AnalyticsPage />
                    )}
                  </ProjectGate>
                </BackendBoundary>
              </RemediationDraftProvider>
            </BackendProvider>
          </realSelection.ProjectSelectionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { ...view, queryClient };
  }

  async function openShellDraft(
    { tr, trackId }: { tr: string; trackId: string | null },
    options?: { routes?: boolean },
  ) {
    detailHeader = { trackId, title: 'Delivery' };
    sourceEpic = phase(ROOT, 'Delivery', trackId);
    sourceList = [sourceEpic, phase(OTHER_PHASE, 'Other phase', trackId)];
    const view = renderShell(`/analytics?tr=${tr}&phase=${ROOT}`, options);
    const user = userEvent.setup();
    const panel = await screen.findByRole('dialog', { name: 'Phase history' });
    await user.click(await within(panel).findByRole('button', { name: 'Create remediation' }));
    await screen.findByRole('dialog', { name: FORM });
    await waitFor(() => expect(source()).toHaveTextContent('Delivery'));
    await user.type(form().getByLabelText('Title *'), 'Fix the report');
    await user.type(form().getByLabelText('Description'), 'Steps to repeat');
    return { ...view, user, panel };
  }

  const reconnect = () => {
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
  };
  const healthPoll = async (queryClient: QueryClient, online: boolean) => {
    remoteOnline = online;
    await act(() => queryClient.refetchQueries({ queryKey: REMOTES_LIST_QUERY_KEY }));
  };
  // Draft text goes to no storage, no address and no request but the create.
  const leaks = () => {
    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Object.keys(store).map((key) => store.getItem(key) ?? ''),
    );
    const requestsOut = sent
      .filter(
        ({ url, method }) =>
          !(method === 'POST' && new URL(url, 'http://localhost').pathname.endsWith('/api/epics')),
      )
      .map(({ url, body }) => url + String(body ?? ''));
    return [
      ...stored,
      location.search,
      JSON.stringify(location.state ?? null),
      ...requestsOut,
    ].filter((text) => /Fix the report|Steps to repeat/.test(text));
  };

  const SETUPS = {
    'a Home project on Main': { tr: 'main', trackId: null, vm: false },
    'a Home project on a named track from All tracks': { tr: 'all', trackId: 't1', vm: false },
    'a VM-owned project': { tr: 'main', trackId: null, vm: true },
  } as const;
  type Setup = keyof typeof SETUPS;
  const EVENTS = ['a failed project check', 'Cancel', 'a confirmed project change'] as const;

  it.each([
    { setup: 'a VM-owned project' as Setup, event: 'one unavailable health poll' },
    {
      setup: 'a Home project on a named track from All tracks' as Setup,
      event: 'a removal of its track without the track event',
    },
    ...(Object.keys(SETUPS) as Setup[]).flatMap((setup) =>
      EVENTS.map((event) => ({ setup, event: event as string })),
    ),
  ])('keeps or clears the draft of $setup on $event', async ({ setup, event }) => {
    const { tr, trackId, vm } = SETUPS[setup];
    vmOwned = vm;
    const { user, queryClient, panel } = await openShellDraft({ tr, trackId });
    if (vm) expect(remoteReads.some((url) => url.pathname.includes('/api/analytics/'))).toBe(true);
    let destination = trackId;

    if (event === 'Cancel') {
      await user.click(form().getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
      await user.click(within(panel).getByRole('button', { name: 'Create remediation' }));
      expect(form().getByLabelText('Title *')).toHaveValue('');
      expect(form().getByLabelText('Description')).toHaveValue('');
      expect(posts).toEqual([]);
      expect(leaks()).toEqual([]);
      return;
    }
    if (event === 'a confirmed project change') {
      act(() => selectProject(P2.id));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
      expect(param('phase')).toBeNull();
      await waitFor(() =>
        expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe(P2.id),
      );
      act(() => selectProject(P1.id));
      await waitFor(() =>
        expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe(P1.id),
      );
      await loaded();
      expect(screen.queryByRole('dialog', { name: FORM })).toBeNull();
      expect(posts).toEqual([]);
      expect(leaks()).toEqual([]);
      return;
    }

    if (event === 'one unavailable health poll') {
      await healthPoll(queryClient, false);
      expect(await screen.findByTestId('remote-unavailable-banner')).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: FORM })).toBeNull();
      await healthPoll(queryClient, true);
      expect(await screen.findByRole('dialog', { name: FORM })).toBeInTheDocument();
      expect(screen.queryByTestId('remote-unavailable-banner')).toBeNull();
      // The open form hides the panel from the accessibility tree.
      expect(screen.getByRole('dialog', { name: 'Phase history', hidden: true })).toBeVisible();
      expect(param('phase')).toBe(ROOT);
      textKept();
    } else if (event === 'a removal of its track without the track event') {
      // The live phase moves to Main with its track; no realtime event arrives.
      roster = [];
      detailHeader = { trackId: null, title: 'Delivery' };
      sourceEpic = { ...phase(ROOT, 'Delivery', null), version: 2 };
      sourceList = [sourceEpic, phase(OTHER_PHASE, 'Other phase', 't1')];
      const before = count('/api/tracks');
      act(() => void window.dispatchEvent(new Event('visibilitychange')));
      expect(await form().findByText(MOVED)).toBeInTheDocument();
      await waitFor(() =>
        expect(queryClient.isFetching({ queryKey: tracksQueryKeys.list(P1.id) })).toBe(0),
      );
      expect(count('/api/tracks') - before).toBe(1);
      expect(form().getByText('Destination track').parentElement).toHaveTextContent('Main');
      await waitFor(() => expect(source()).toHaveTextContent('Choose a phase or general epic'));
      textKept();
      expect(create()).toBeDisabled();
      expect(param('tr')).toBe('all');
      fireEvent.click(source());
      fireEvent.click(await screen.findByRole('option', { name: 'Delivery' }));
      destination = null;
    } else {
      projectsAnswer = async () => 'fail';
      const before = count('/api/projects');
      reconnect();
      expect(await form().findByText('Could not verify this project.')).toBeInTheDocument();
      textKept();
      expect(create()).toBeDisabled();
      await user.click(form().getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(count('/api/projects') - before).toBe(2));
      expect(await form().findByText('Could not verify this project.')).toBeInTheDocument();
      expect(create()).toBeDisabled();
      expect(posts).toEqual([]);
      projectsAnswer = async () => 'ok';
      await user.click(form().getByRole('button', { name: 'Retry' }));
    }

    await waitFor(() => expect(create()).toBeEnabled());
    textKept();
    expect(posts).toEqual([]);
    expect(leaks()).toEqual([]);
    const createdOnRemote = () =>
      sent.filter(
        ({ url, method }) =>
          method === 'POST' &&
          new URL(url, 'http://localhost').pathname === `/r/${REMOTE}/api/epics`,
      );
    await user.click(create());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
    expect(posts).toHaveLength(1);
    expect(posts[0].trackId).toBe(destination ?? undefined);
    expect(posts[0].relation?.relatedEpicId).toBe(ROOT);
    expect(createdOnRemote()).toHaveLength(vm ? 1 : 0);
  });

  it('keeps the destination of an All tracks draft when its source moves to another listed track', async () => {
    roster = [TRACK, TRACK_2];
    const { user, queryClient } = await openShellDraft({ tr: 'all', trackId: 't1' });
    detailHeader = { trackId: 't2', title: 'Delivery' };
    sourceEpic = { ...phase(ROOT, 'Delivery', 't2'), version: 2 };
    sourceList = [phase(OTHER_PHASE, 'Other phase', 't1')];
    const before = count('/api/tracks');
    act(() => void window.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(source()).toHaveTextContent('Choose a phase or general epic'));
    await waitFor(() =>
      expect(queryClient.isFetching({ queryKey: tracksQueryKeys.list(P1.id) })).toBe(0),
    );
    expect(count('/api/tracks') - before).toBe(1);
    expect(form().getByText('Destination track').parentElement).toHaveTextContent('Feature');
    expect(form().queryByText(MOVED)).toBeNull();
    textKept();
    expect(create()).toBeDisabled();
    fireEvent.click(source());
    fireEvent.click(await screen.findByRole('option', { name: 'Other phase' }));
    await user.click(create());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
    expect(posts).toHaveLength(1);
    expect(posts[0].trackId).toBe('t1');
    expect(posts[0].relation?.relatedEpicId).toBe(OTHER_PHASE);
  });

  it.each(['Retry', 'Close', 'Escape', 'Cancel of a draft'] as const)(
    'keeps a retained phase panel usable through a failed project check: %s',
    async (action) => {
      const user = userEvent.setup();
      let dialog: HTMLElement;
      if (action === 'Cancel of a draft')
        ({ panel: dialog } = await openShellDraft({ tr: 'main', trackId: null }));
      else {
        detailHeader = { deleted: true, title: null, state: 'removed', statusMeaning: 'removed' };
        renderShell(`/analytics?tr=main&phase=${ROOT}`);
        dialog = await screen.findByRole('dialog', { name: 'Phase history' });
        await within(dialog).findByRole('tab', { name: 'Timeline' });
      }
      projectsAnswer = async () => 'fail';
      const before = count('/api/projects');
      reconnect();
      await waitFor(() => expect(count('/api/projects') - before).toBe(1));
      if (action === 'Cancel of a draft') {
        expect(await form().findByText('Could not verify this project.')).toBeInTheDocument();
        await user.click(form().getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
      }
      const panel = within(dialog);
      expect(await panel.findByText('Could not verify this project.')).toBeInTheDocument();
      await user.click(panel.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(count('/api/projects') - before).toBe(2));
      expect(await panel.findByText('Could not verify this project.')).toBeInTheDocument();
      expect(param('phase')).toBe(ROOT);
      projectsAnswer = async () => 'ok';

      if (action === 'Close' || action === 'Escape') {
        if (action === 'Close')
          await user.click(panel.getByRole('button', { name: 'Close phase history' }));
        else await user.keyboard('{Escape}');
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: 'Phase history' })).toBeNull(),
        );
        expect(param('phase')).toBe(ROOT);
        reconnect();
        await waitFor(() => expect(param('phase')).toBeNull());
        expect(screen.queryByRole('dialog', { name: 'Phase history' })).toBeNull();
        return;
      }
      await user.click(panel.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(panel.queryByText('Could not verify this project.')).toBeNull());
      expect(screen.getByRole('dialog', { name: 'Phase history' })).toBe(dialog);
      expect(param('phase')).toBe(ROOT);
      if (action === 'Cancel of a draft') {
        await user.click(panel.getByRole('button', { name: 'Create remediation' }));
        expect(form().getByLabelText('Title *')).toHaveValue('');
        return;
      }
      await user.keyboard('{Escape}');
      await waitFor(() => expect(param('phase')).toBeNull());
    },
  );

  // One pending create per draft: its answer applies only to the draft and request that sent it.
  const UNKNOWN = 'The result of the last save is unknown. Check the Board before you save again.';
  const OFFLINE = 'You are offline. Save again when you are online.';
  afterEach(() => onlineManager.setOnline(true));
  async function submitHeld(vm = false) {
    vmOwned = vm;
    const answer = deferred<'ok' | 'refuse' | 'lose' | 'proxy-lost'>();
    createAnswer = answer.promise;
    const view = await openShellDraft({ tr: 'main', trackId: null }, { routes: true });
    await waitFor(() => expect(create()).toBeEnabled());
    await view.user.click(create());
    await waitFor(() => expect(posts).toHaveLength(1));
    return { ...view, answer };
  }
  async function leaveAndReturn() {
    act(() => navigate('/epics/elsewhere'));
    await screen.findByText('Elsewhere');
    act(() => navigate(-1));
    await screen.findByRole('dialog', { name: FORM });
  }

  it.each([
    ['a return to the page', false],
    ['one unavailable health poll', true],
  ] as const)(
    'keeps the save of a held create pending through %s and sends it once',
    async (_, vm) => {
      const { answer, queryClient } = await submitHeld(vm);
      if (vm) {
        await healthPoll(queryClient, false);
        expect(await screen.findByTestId('remote-unavailable-banner')).toBeInTheDocument();
        await healthPoll(queryClient, true);
        await screen.findByRole('dialog', { name: FORM });
      } else await leaveAndReturn();
      textKept();
      expect(create()).toBeDisabled();
      act(() => answer.resolve('ok'));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
      expect(posts).toHaveLength(1);
    },
  );

  it('keeps a new draft when the held create of a cancelled draft succeeds', async () => {
    const { answer, user, queryClient } = await submitHeld();
    await leaveAndReturn();
    await user.click(form().getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: FORM })).toBeNull());
    const panel = screen.getByRole('dialog', { name: 'Phase history' });
    await user.click(within(panel).getByRole('button', { name: 'Create remediation' }));
    await user.type(form().getByLabelText('Title *'), 'Second report');
    act(() => answer.resolve('ok'));
    // The create settles after its Board caches are read again.
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(form().getByLabelText('Title *')).toHaveValue('Second report');
    expect(posts).toHaveLength(1);
  });

  it('shows the refusal of a held create on the restored draft', async () => {
    const { answer } = await submitHeld();
    await leaveAndReturn();
    act(() => answer.resolve('refuse'));
    expect(await form().findByText('Related Epic not found')).toBeInTheDocument();
    textKept();
    expect(create()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it('shows the unknown result, not a refusal, when the VM proxy loses the answer of a committed create', async () => {
    const { answer } = await submitHeld(true);
    expect(
      sent.filter((r) => r.method === 'POST' && r.url.endsWith('/api/epics')).map((r) => r.url),
    ).toEqual([`/r/${REMOTE}/api/epics`]);
    act(() => answer.resolve('proxy-lost'));
    expect(await form().findByText(UNKNOWN)).toBeInTheDocument();
    expect(form().queryByText('Undici Socket Error')).toBeNull();
    textKept();
    expect(create()).toBeEnabled();
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(posts).toHaveLength(1);
  });

  it.each([
    ['before a remount', false],
    ['after a remount', true],
  ] as const)(
    'keeps the text fields read-only while a held create runs, %s, and editable after its refusal',
    async (_, remount) => {
      const { answer, user } = await submitHeld();
      if (remount) await leaveAndReturn();
      const fields = [
        form().getByLabelText('Title *'),
        form().getByLabelText('Description'),
        form().getByLabelText('Tags'),
      ];
      for (const field of fields) expect(field).toHaveAttribute('readonly');
      const before = fields.map((field) => (field as HTMLInputElement).value);
      await user.type(fields[1], ' later notes');
      expect(fields.map((field) => (field as HTMLInputElement).value)).toEqual(before);
      expect(form().getByRole('button', { name: 'Cancel' })).toBeEnabled();
      act(() => answer.resolve('refuse'));
      expect(await form().findByText('Related Epic not found')).toBeInTheDocument();
      for (const field of [
        form().getByLabelText('Title *'),
        form().getByLabelText('Description'),
        form().getByLabelText('Tags'),
      ])
        expect(field).not.toHaveAttribute('readonly');
    },
  );

  it('keeps the text and sends nothing again when the answer of a create is lost', async () => {
    createAnswer = Promise.resolve('lose');
    const { user } = await openShellDraft({ tr: 'main', trackId: null });
    await waitFor(() => expect(create()).toBeEnabled());
    await user.click(create());
    expect(await form().findByText(UNKNOWN)).toBeInTheDocument();
    textKept();
    expect(create()).toBeEnabled();
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(posts).toHaveLength(1);
  });

  it.each(['Cancel and a project change', 'a held project check'] as const)(
    'sends no create that was confirmed offline, after %s',
    async (after) => {
      const { user } = await openShellDraft({ tr: 'main', trackId: null });
      await waitFor(() => expect(create()).toBeEnabled());
      act(() => void window.dispatchEvent(new Event('offline')));
      await user.click(create());
      expect(await form().findByText(OFFLINE)).toBeInTheDocument();
      textKept();
      expect(posts).toEqual([]);
      if (after === 'Cancel and a project change') {
        await user.click(form().getByRole('button', { name: 'Cancel' }));
        await user.keyboard('{Escape}');
        act(() => selectProject(P2.id));
        act(() => void window.dispatchEvent(new Event('online')));
        await waitFor(() =>
          expect(lastRequest('/api/analytics/spend').searchParams.get('projectId')).toBe(P2.id),
        );
        for (let i = 0; i < 5; i++) await act(async () => {});
        expect(posts).toEqual([]);
        return;
      }
      const check = deferred<'ok' | 'fail'>();
      projectsAnswer = () => check.promise;
      const before = count('/api/projects');
      act(() => void window.dispatchEvent(new Event('online')));
      await waitFor(() => expect(count('/api/projects')).toBeGreaterThan(before));
      expect(await form().findByText('Checking project…')).toBeInTheDocument();
      for (let i = 0; i < 5; i++) await act(async () => {});
      expect(posts).toEqual([]);
      act(() => check.resolve('ok'));
      await waitFor(() => expect(create()).toBeEnabled());
      expect(posts).toEqual([]);
      await user.click(create());
      await waitFor(() => expect(posts).toHaveLength(1));
    },
  );
});
