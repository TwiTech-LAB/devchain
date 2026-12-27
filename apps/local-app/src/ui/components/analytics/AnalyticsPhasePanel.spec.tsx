import { EventEmitter } from 'node:events';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';
import { analyticsQueryKeys, formatUtcTime, type AnalyticsWorkDetailDto } from '@/ui/lib/analytics';
import { AnalyticsPhasePanel } from './AnalyticsPhasePanel';

const mockLowerTerminalWindows = jest.fn();
jest.mock('@/ui/terminal-windows', () => ({
  useLowerTerminalWindows: (active: boolean) => mockLowerTerminalWindows(active),
}));

const mockSocket = new EventEmitter();
jest.mock('@/ui/lib/socket', () => ({
  getAppSocket: () => mockSocket,
  releaseAppSocket: jest.fn(),
}));

const ROOT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const FIX_ONE = '33333333-3333-4333-8333-333333333333';
const FIX_TWO = '44444444-4444-4444-8444-444444444444';
const at = (minute: number) => new Date(Date.UTC(2026, 9, 14, 9, minute)).toISOString();

function row(id: string, minute: number, changes: Record<string, unknown> = {}) {
  return {
    id,
    epicId: TASK,
    occurredAt: at(minute),
    fact: 'epic_updated',
    trackId: null,
    parentEpicId: ROOT,
    rootKind: 'phase',
    fromStatusLabel: 'In Progress',
    toStatusLabel: 'Review',
    fromAgentId: 'coder',
    toAgentId: 'manager',
    fromAgentName: 'Avery',
    toAgentName: 'Blake',
    fromAgentRole: 'coder',
    toAgentRole: 'epic manager',
    actorType: 'agent',
    actorAgentId: 'coder',
    actorName: 'Avery',
    actorRole: 'coder',
    actorProvider: 'claude',
    actorModel: 'sonnet',
    ...changes,
  };
}

const remediation = (epicId: string, number: number, extra: Record<string, unknown>) => ({
  epicId,
  number,
  taskCount: number,
  taskIds: [],
  rowIds: [`create-${number}`],
  title: null,
  linkState: null,
  deleted: false,
  ...extra,
});

function detail(header: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) {
  const remediations = [
    remediation(FIX_ONE, 1, { deleted: true, settledTimeMs: 0, settledTimeMissing: false }),
    remediation(FIX_TWO, 2, { title: 'Fix again', linkState: 'linked' }),
  ];
  return {
    header: {
      rootId: ROOT,
      createdAt: at(0),
      deleted: false,
      state: 'done',
      elapsedMs: 11_100_000,
      taskCount: 1,
      remediationCount: 2,
      followUpCount: 1,
      reopenedCount: 1,
      returnedCount: 1,
      statusLabel: 'Done',
      statusMeaning: 'done',
      kind: 'phase',
      unclassified: false,
      title: 'Delivery',
      trackId: null,
      removedTrack: false,
      ...header,
    },
    summary: { remediations, followUpCount: 1, elapsedMs: 11_100_000, ...summary },
    reviews: { label: 'Not recorded', requests: [], rounds: [], firstPass: null, elapsedMs: null },
    timeline: [
      { type: 'created', epicId: ROOT, occurredAt: at(0), rowIds: ['created'] },
      { type: 'task_returned', epicId: TASK, occurredAt: at(20), rowIds: ['submit-1', 'return-1'] },
      { type: 'task_reopened', epicId: TASK, occurredAt: at(50), rowIds: ['accept-2', 'reopen'] },
      { ...remediations[0], type: 'remediation', occurredAt: at(55) },
      { ...remediations[1], type: 'remediation', occurredAt: at(58) },
      { type: 'completed', epicId: ROOT, occurredAt: at(59), rowIds: ['done'] },
    ],
    tasks: [
      {
        taskId: TASK,
        title: 'Task one',
        firstPassAccepted: false,
        reachedDone: true,
        returnedBeforeAcceptance: true,
        reopenings: [{ rowId: 'reopen', acceptedRowId: 'accept-2' }],
        attempts: [
          {
            number: 1,
            submitRowId: 'submit-1',
            submittedAt: at(10),
            submitterId: 'coder',
            submitterName: 'Coder',
            submitterRole: 'coder',
            configuredModel: 'sonnet',
            managerId: 'manager',
            outcome: 'returned',
            decisionRowId: 'return-1',
            decidedAt: at(20),
            decider: 'manager',
            waitMs: 600_000,
          },
          {
            number: 2,
            submitRowId: 'submit-2',
            submittedAt: at(30),
            submitterId: 'coder',
            submitterName: 'Coder',
            submitterRole: 'coder',
            configuredModel: 'sonnet',
            managerId: 'manager',
            outcome: 'accepted',
            decisionRowId: 'accept-2',
            decidedAt: at(50),
            decider: 'manager',
            waitMs: 1_200_000,
          },
        ],
      },
    ],
    evidence: [
      row('created', 0, {
        epicId: ROOT,
        fact: 'epic_created',
        fromStatusLabel: null,
        toStatusLabel: 'New',
      }),
      row('submit-1', 10, { fromAgentId: null, fromAgentName: null, fromAgentRole: null }),
      row('return-1', 20, {
        fromAgentId: 'manager',
        toAgentId: 'coder',
        fromAgentName: 'Blake',
        toAgentName: 'Avery',
        fromAgentRole: 'epic manager',
        toAgentRole: null,
        fromStatusLabel: 'Review',
        toStatusLabel: 'Review',
        actorAgentId: 'manager',
        actorName: 'Blake',
        actorRole: 'epic manager',
        actorModel: 'opus',
      }),
      row('submit-2', 30),
      row('accept-2', 50, {
        fromStatusLabel: 'Review',
        toStatusLabel: 'Done',
        actorName: 'Blake',
        actorRole: 'epic manager',
      }),
      row('reopen', 52, { fromStatusLabel: 'Done', toStatusLabel: 'In Progress' }),
    ],
  } as unknown as AnalyticsWorkDetailDto;
}

let body: AnalyticsWorkDetailDto;
let detailStatus: number;
let createAnswer: Promise<Response> | undefined;
let liveMinutes: number | undefined;
let fetchMock: jest.Mock;

beforeEach(() => {
  body = detail();
  detailStatus = 200;
  createAnswer = undefined;
  liveMinutes = 90;
  fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url.pathname === `/api/analytics/work/${ROOT}`)
      return detailStatus === 200
        ? json(body)
        : ({ ok: false, status: detailStatus, json: async () => ({}) } as Response);
    const none = { usd: null, tokens: 0, incomplete: false };
    if (url.pathname === `/api/analytics/work/${ROOT}/usage`)
      return json({
        phaseOnly: [],
        totals: [],
        shared: [],
        estimate: { snapshotDate: null },
        placed: {
          total: none,
          original: none,
          corrections: none,
          exact: none,
          estimated: none,
          cells: [],
        },
        accepted: 'not_recorded',
        agentTime: {
          original: { ms: null, epicCount: 1, unknownEpicCount: 0 },
          correction: { ms: null, epicCount: 0, unknownEpicCount: 0 },
          phaseCount: 1,
          phasesWithTime: 0,
        },
      });
    if (url.pathname === '/api/epics/time-summary/batch' && init?.method === 'POST')
      return json({
        items: liveMinutes === undefined ? [] : [{ epicId: ROOT, totalMinutes: liveMinutes }],
      });
    const epic = {
      id: ROOT,
      projectId: 'project-1',
      title: 'Delivery',
      kind: 'phase',
      parentId: null,
      trackId: null,
      statusId: 's1',
      version: 1,
      tags: [],
    };
    if (url.pathname === `/api/epics/${ROOT}`) return json(epic);
    if (url.pathname === '/api/epics' && init?.method === 'POST' && createAnswer)
      return createAnswer;
    if (url.pathname === '/api/epics') return json({ items: [epic], total: 1 });
    return json({ items: [], total: 0 });
  });
  global.fetch = fetchMock;
});

const onOpenPhase = jest.fn();
function renderPanel(onClose = jest.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AnalyticsPhasePanel
          projectId="project-1"
          track="main"
          rootId={ROOT}
          onClose={onClose}
          onReturnFocus={jest.fn()}
          onOpenPhase={onOpenPhase}
          trackName={() => 'Main'}
          projectName="One"
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, onClose, client };
}

const panel = async () => within(await screen.findByRole('dialog', { name: 'Phase history' }));
const timelineItem = async (name: string) => {
  const list = await (await panel()).findByRole('list', { name: 'Timeline' });
  const title = within(list).getByText(name);
  return within(title.closest('li')!);
};

const reviewer = { agentId: 'reviewer', name: 'Casey', role: 'code reviewer' };
function reviewRequest(
  requestId: string,
  minute: number,
  state: 'decided' | 'superseded' | 'undelivered',
) {
  const failed = state === 'undelivered';
  return {
    requestId,
    ref: `rv-${requestId}`,
    recordedAt: at(minute),
    sender: { agentId: 'manager', name: 'Blake', role: 'epic manager' },
    phaseIds: [ROOT],
    phases: [{ phaseId: ROOT, state }],
    delivery: failed ? 'undelivered' : 'open',
    decided: state === 'decided',
    recipients: [{ ...reviewer, state: failed ? 'failed' : 'delivered' }],
  };
}
const reviewItem = (requestId: string, type: string, minute: number, extra = {}) => ({
  type,
  requestId,
  ref: `rv-${requestId}`,
  epicId: ROOT,
  occurredAt: at(minute),
  rowIds: [`${requestId}-${type}`],
  ...extra,
});

describe('AnalyticsPhasePanel', () => {
  it('shows decided, superseded and undelivered requests in the Reviews part, apart from the timeline', async () => {
    const base = detail();
    body = {
      ...base,
      timeline: [
        ...base.timeline,
        reviewItem('aa', 'review_requested', 10, { name: 'Blake' }),
        // The delivery callback of this request was recorded after the decision.
        reviewItem('aa', 'review_decided', 14, { name: 'Casey', decision: 'changes_requested' }),
        reviewItem('aa', 'review_delivery', 15, { delivery: 'open' }),
        reviewItem('bb', 'review_requested', 20, { name: 'Blake' }),
        reviewItem('bb', 'review_delivery', 21, { delivery: 'open' }),
        reviewItem('bb', 'review_superseded', 30),
        reviewItem('cc', 'review_requested', 40, { name: 'Blake' }),
        reviewItem('cc', 'review_delivery', 41, { delivery: 'undelivered' }),
      ],
      reviews: {
        label: 'Done after changes requested, approval not recorded',
        requests: [
          reviewRequest('aa', 10, 'decided'),
          reviewRequest('bb', 20, 'superseded'),
          reviewRequest('cc', 40, 'undelivered'),
        ],
        rounds: [
          {
            id: 'aa-review_decided',
            requestId: 'aa',
            ref: 'rv-aa',
            decision: 'changes_requested',
            at: at(14),
            number: 1,
            phaseId: ROOT,
            nextRequestId: 'bb',
            path: 'epic',
            findings: null,
          },
        ],
        firstPass: false,
        elapsedMs: null,
      },
    } as unknown as AnalyticsWorkDetailDto;
    const { container } = renderPanel();
    const reviews = within(await (await panel()).findByRole('region', { name: 'Reviews' }));
    expect(
      reviews.getByText('Done after changes requested, approval not recorded'),
    ).toBeInTheDocument();
    expect(reviews.getByText('1 round · returned at first review')).toBeInTheDocument();

    const steps = (ref: string) =>
      within(reviews.getByRole('group', { name: `Final review ${ref}` }))
        .getAllByRole('listitem')
        .map((step) => step.textContent);
    expect(steps('rv-aa')).toEqual([
      `Requested${formatUtcTime(at(10))}By Blake`,
      `Delivered${formatUtcTime(at(15))}To Casey`,
      `Changes requested${formatUtcTime(at(14))}By Casey · Round 1 · Correction: remediation epicFindings: Not recorded`,
    ]);
    expect(steps('rv-bb')).toEqual([
      `Requested${formatUtcTime(at(20))}By Blake`,
      `Delivered${formatUtcTime(at(21))}To Casey`,
      `Superseded${formatUtcTime(at(30))}A newer delivered request covers this phase`,
    ]);
    expect(steps('rv-cc')).toEqual([
      `Requested${formatUtcTime(at(40))}By Blake`,
      `Undelivered${formatUtcTime(at(41))}To Casey (failed)`,
    ]);

    const timeline = (await panel()).getByRole('list', { name: 'Timeline' });
    expect(within(timeline).getAllByRole('button')).toHaveLength(6);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('reads Not recorded for a phase with no review facts', async () => {
    renderPanel();
    const reviews = within(await (await panel()).findByRole('region', { name: 'Reviews' }));
    expect(reviews.getByText('Not recorded')).toBeInTheDocument();
    expect(reviews.queryByRole('group')).not.toBeInTheDocument();
  });

  it('reads Not recorded for start values that were never recorded', async () => {
    body = detail({ createdAt: null, elapsedMs: null }, { elapsedMs: null });
    renderPanel();
    const view = await panel();
    expect(await view.findByText('Not recorded · Times in UTC')).toBeInTheDocument();
    expect(view.getByText('Elapsed').nextElementSibling).toHaveTextContent('Not recorded');
    const completed = await timelineItem('Completed');
    expect(completed.queryByText(/elapsed/)).not.toBeInTheDocument();
  });

  it('tells the initial remediation from follow-ups and shows a deleted one without a link', async () => {
    renderPanel();
    const initial = await timelineItem('Initial remediation');
    expect(initial.getByText(FIX_ONE.slice(0, 8))).toBeInTheDocument();
    expect(initial.getByText(/removed from Board/)).toBeInTheDocument();
    expect(initial.queryByRole('link')).not.toBeInTheDocument();
    expect(initial.getByText(/at removal · this epic and its tasks only: 0m/)).toBeInTheDocument();
    const followUp = await timelineItem('Follow-up remediation 1');
    expect(followUp.getByRole('link', { name: 'Fix again' })).toHaveAttribute(
      'href',
      `/epics/${FIX_TWO}`,
    );
    expect(followUp.getByText(/Linked to original phase/)).toBeInTheDocument();
  });

  it('renders a return before acceptance and a reopening after Done as different items', async () => {
    renderPanel();
    const returned = await timelineItem('Task returned');
    expect(returned.getByText(/Before acceptance/)).toBeInTheDocument();
    const reopened = await timelineItem('Task reopened');
    expect(reopened.getByText(/After Done/)).toBeInTheDocument();
  });

  it('expands an item to its evidence rows', async () => {
    renderPanel();
    const user = userEvent.setup();
    const returned = await timelineItem('Task returned');
    await user.click(returned.getByRole('button', { name: /Show evidence/ }));
    const decision = returned.getByText('return-1').closest('li')!;
    expect(decision).toHaveTextContent(
      'Assignee Blake (role epic manager) → Avery (role not recorded)',
    );
    expect(decision).toHaveTextContent('Blake · role epic manager · configured model opus');
    expect(decision).toHaveTextContent('09:20');
    const submit = returned.getByText('submit-1').closest('li')!;
    expect(submit).toHaveTextContent('Status In Progress → Review');
    expect(submit).toHaveTextContent('Assignee unassigned → Blake (role epic manager)');
    expect(submit).toHaveTextContent('Avery · role coder · configured model sonnet');
    expect(returned.getByRole('button', { name: /Hide evidence/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('loads phase usage only when the Usage tab opens', async () => {
    renderPanel();
    const user = userEvent.setup();
    await timelineItem('Created');
    const usageCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/usage?')).length;
    expect(usageCalls()).toBe(0);
    const view = await panel();
    const tab = view.getByRole('tab', { name: 'Usage' });
    view.getByRole('tab', { name: 'Timeline' }).focus();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(tab).toHaveFocus();
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(
      await screen.findByText(/No recorded session is linked to this phase/),
    ).toBeInTheDocument();
    expect(usageCalls()).toBe(1);
  });

  it('shows an attempt ended by a deletion as an end, never as a decision of its actor', async () => {
    const base = detail();
    const [task] = base.tasks;
    body = {
      ...base,
      tasks: [
        {
          ...task,
          attempts: [
            {
              ...task.attempts[0],
              outcome: 'ended',
              decisionRowId: 'deleted',
              decidedAt: at(25),
              decider: null,
              waitMs: 900_000,
            },
          ],
        },
      ],
      evidence: [
        ...base.evidence,
        row('deleted', 25, { fact: 'epic_deleted', actorName: 'Blake', actorRole: 'epic manager' }),
      ],
    } as unknown as AnalyticsWorkDetailDto;
    renderPanel();
    const user = userEvent.setup();
    await user.click(await (await panel()).findByRole('tab', { name: 'Task handoffs' }));
    const [attempt] = within(
      screen.getByRole('list', { name: 'Attempts of Task one' }),
    ).getAllByRole('listitem');
    expect(attempt).toHaveTextContent('Attempt 1Ended');
    expect(attempt).toHaveTextContent(`Ended ${formatUtcTime(at(25))} without a decision`);
    expect(attempt).toHaveTextContent('Wait: no decision');
    expect(attempt).not.toHaveTextContent('Decided');
    expect(attempt).not.toHaveTextContent('Blake');
  });

  it('shows the time of each completion since creation, not the current total', async () => {
    const base = detail();
    body = {
      ...base,
      timeline: [
        { type: 'created', epicId: ROOT, occurredAt: at(0), rowIds: ['created'] },
        { type: 'completed', epicId: ROOT, occurredAt: at(20), rowIds: ['done-1'] },
        { type: 'completed', epicId: ROOT, occurredAt: at(45), rowIds: ['done-2'] },
      ],
    } as unknown as AnalyticsWorkDetailDto;
    renderPanel();
    const list = await (await panel()).findByRole('list', { name: 'Timeline' });
    const completions = within(list)
      .getAllByText('Completed')
      .map((title) => title.closest('li')!);
    expect(completions).toHaveLength(2);
    expect(completions[0]).toHaveTextContent('20m elapsed');
    expect(completions[1]).toHaveTextContent('45m elapsed');
    expect(list).not.toHaveTextContent('3h 5m elapsed');
  });

  it('lists each attempt of a returned task with its outcome, decider and wait', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await (await panel()).findByRole('tab', { name: 'Task handoffs' }));
    const attempts = within(
      screen.getByRole('list', { name: 'Attempts of Task one' }),
    ).getAllByRole('listitem');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toHaveTextContent('Attempt 1Returned');
    expect(attempts[0]).toHaveTextContent('configured model sonnet');
    expect(attempts[0]).toHaveTextContent('by Blake');
    expect(attempts[0]).toHaveTextContent('Wait: 10m');
    expect(attempts[1]).toHaveTextContent('Attempt 2Accepted');
    expect(attempts[1]).toHaveTextContent('Wait: 20m');
  });

  it.each([
    {
      name: 'live total',
      live: 90,
      header: {},
      summary: {},
      label: 'Agent time (estimate)',
      value: '1h 30m',
      note: 'Includes tasks and linked remediation on the Board',
    },
    {
      name: 'live total unknown',
      live: undefined,
      header: {},
      summary: {},
      label: 'Agent time (estimate)',
      value: 'unknown',
      note: 'Includes tasks and linked remediation on the Board',
    },
    {
      name: 'settled zero',
      live: 90,
      header: { deleted: true, title: null },
      summary: { settledTimeMs: 0 },
      label: 'Agent time (estimate) at removal',
      value: '0m',
      note: 'This epic and its tasks only',
    },
    {
      name: 'settled missing',
      live: 90,
      header: { deleted: true, title: null },
      summary: { settledTimeMs: null },
      label: 'Agent time (estimate) at removal',
      value: 'unknown',
      note: 'This epic and its tasks only',
    },
  ])(
    'labels agent time apart from elapsed: $name',
    async ({ live, header, summary, label, value, note }) => {
      liveMinutes = live;
      body = detail(header, summary);
      renderPanel();
      const view = await panel();
      const term = await view.findByText(label, { selector: 'dt' });
      await waitFor(() => expect(term.parentElement).toHaveTextContent(`${label}${value}${note}`));
      expect(view.getByText('Elapsed', { selector: 'dt' }).parentElement).toHaveTextContent(
        'Elapsed3h 5m',
      );
      const batch = fetchMock.mock.calls.some(
        ([url]) => String(url) === '/api/epics/time-summary/batch',
      );
      expect(batch).toBe(!('deleted' in header));
    },
  );

  it('opens the create form with Remediation and this root preselected', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await (await panel()).findByRole('button', { name: 'Create remediation' }));
    const form = within(await screen.findByRole('dialog', { name: 'Create Epic' }));
    expect(form.getByRole('combobox', { name: 'Type' })).toHaveTextContent('Remediation');
    await waitFor(() =>
      expect(form.getByRole('combobox', { name: 'Original phase (required)' })).toHaveTextContent(
        'Delivery',
      ),
    );
  });

  it('keeps Create remediation disabled while its create request is pending, also after Cancel', async () => {
    let answer!: (response: Response) => void;
    createAnswer = new Promise((resolve) => (answer = resolve));
    renderPanel();
    const user = userEvent.setup();
    const view = await panel();
    const trigger = await view.findByRole('button', { name: 'Create remediation' });
    await user.click(trigger);
    const form = within(await screen.findByRole('dialog', { name: 'Create Epic' }));
    await waitFor(() =>
      expect(form.getByRole('combobox', { name: 'Original phase (required)' })).toHaveTextContent(
        'Delivery',
      ),
    );
    await user.type(form.getByLabelText('Title *'), 'Fix the report');
    await user.click(form.getByRole('button', { name: 'Create' }));
    const posts = () =>
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/epics' && init?.method === 'POST',
      ).length;
    await waitFor(() => expect(posts()).toBe(1));
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Create Epic' })).not.toBeInTheDocument(),
    );
    expect(view.getByRole('button', { name: 'Create remediation' })).toBeDisabled();

    answer({ ok: true, status: 201, json: async () => ({ id: 'created' }) } as Response);
    await waitFor(() =>
      expect(view.getByRole('button', { name: 'Create remediation' })).toBeEnabled(),
    );
    expect(screen.queryByRole('dialog', { name: 'Create Epic' })).not.toBeInTheDocument();
    expect(posts()).toBe(1);
  });

  it.each([
    { name: 'deleted', header: { deleted: true, title: null } },
    { name: 'unclassified', header: { unclassified: true, kind: null } },
  ])('hides Create remediation for a $name root', async ({ header }) => {
    body = detail(header);
    renderPanel();
    await timelineItem('Created');
    expect(screen.queryByRole('button', { name: 'Create remediation' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `/api/epics/${ROOT}`)).toBe(false);
  });

  it.each([
    { status: 404, kept: false },
    { status: 500, kept: true },
  ])(
    'after a $status refetch, keeps the cached history and its action only for an error other than 404',
    async ({ status, kept }) => {
      const { client } = renderPanel();
      const view = await panel();
      await timelineItem('Created');
      expect(await view.findByRole('button', { name: 'Create remediation' })).toBeInTheDocument();
      detailStatus = status;
      await client.refetchQueries({ queryKey: analyticsQueryKeys.all });
      await waitFor(() => expect(view.getByRole('alert')).toBeInTheDocument());
      expect(view.queryByRole('list', { name: 'Timeline' }) !== null).toBe(kept);
      expect(view.queryByRole('button', { name: 'Create remediation' }) !== null).toBe(kept);
      expect(view.queryByRole('button', { name: 'Retry' }) !== null).toBe(kept);
      expect(view.getByRole('alert')).toHaveTextContent(
        kept
          ? 'Failed to load the phase history.'
          : 'This epic has no recorded history in the selected track.',
      );
    },
  );

  it('shows a deleted root by short ID, traps focus and closes on Escape', async () => {
    body = detail({ deleted: true, title: null, statusMeaning: 'removed' });
    const { onClose, baseElement } = renderPanel();
    const view = await panel();
    expect(await view.findByRole('heading', { level: 3 })).toHaveTextContent(
      `${ROOT.slice(0, 8)}removed from Board`,
    );
    await view.findByText('Initial remediation');
    expect(mockLowerTerminalWindows).toHaveBeenLastCalledWith(true);
    expect(await axe(baseElement)).toHaveNoViolations();
    const user = userEvent.setup();
    for (let i = 0; i < 15; i++) {
      await user.tab();
      expect(screen.getByRole('dialog', { name: 'Phase history' })).toContainElement(
        document.activeElement as HTMLElement,
      );
    }
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});

describe('AnalyticsPhasePanel findings', () => {
  const round = (requestId: string, number: number, findings: unknown) => ({
    id: `${requestId}-review_decided`,
    requestId,
    ref: `rv-${requestId}`,
    number,
    phaseId: ROOT,
    decision: 'changes_requested',
    at: at(number * 10),
    nextRequestId: null,
    path: 'pending',
    findings,
  });

  it('shows the findings of a round on demand, and tells a round with none recorded', async () => {
    const rounds = [
      round('first', 1, null),
      round('second', 2, [
        { ref: 'C1', tier: 'critical', requestId: 'second', rounds: 1, state: 'fixed' },
        { ref: 'D1', tier: 'defect', requestId: 'second', rounds: 2, state: 'open' },
      ]),
    ];
    const base = detail();
    body = {
      ...base,
      reviews: {
        ...base.reviews,
        rounds,
        requests: rounds.map((r) => reviewRequest(r.requestId, r.number, 'decided')),
      },
      timeline: rounds.map((r) =>
        reviewItem(r.requestId, 'review_decided', r.number * 10, { decision: r.decision }),
      ),
    } as unknown as AnalyticsWorkDetailDto;
    renderPanel();
    const user = userEvent.setup();
    const view = await panel();
    const expand = await view.findByRole('button', { name: 'Findings (2) of round 2' });
    expect(view.getByText('Findings: Not recorded')).toBeInTheDocument();
    expect(view.getAllByRole('button', { name: /^Findings/ })).toEqual([expand]);
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(view.queryByText('C1')).not.toBeInTheDocument();

    expand.focus();
    await user.keyboard('{Enter}');
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    const item = (ref: string) => view.getByText(ref).closest('li');
    expect(item('C1')).toHaveTextContent(/^Critical\s*C1\s*Fixed$/);
    expect(item('D1')).toHaveTextContent(/^Defect\s*D1\s*Listed in 2 rounds\s*Open$/);
    expect(await axe(screen.getByRole('dialog', { name: 'Phase history' }))).toHaveNoViolations();
  });
});
