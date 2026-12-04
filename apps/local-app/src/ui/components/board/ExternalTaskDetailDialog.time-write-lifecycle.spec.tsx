import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import type {
  EpicTimeDetailSummary,
  ExternalEstimateLogStateView,
} from '@/modules/epic-time/models/epic-time.models';
import type { ExternalTaskDetail } from '@/modules/external-integrations/models/external-provider.models';
import { externalMyWorkQueryKeys } from '@/ui/lib/external-my-work';
import type { IntegrationConnectionEpoch } from '@/ui/lib/integration-connections';
import { ExternalTaskDetailDialog } from './ExternalTaskDetailDialog';

const fetchMock = jest.fn();
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const INITIAL_EPOCH: IntegrationConnectionEpoch = 'connection-jira-a:4';
let mockEstimateSummary: EpicTimeDetailSummary | undefined;

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  useFetchFactory: () => fetchMock,
}));

jest.mock('@/ui/hooks/board/useExternalRichDescriptionEdit', () => ({
  useExternalRichDescriptionEdit: () => ({}),
}));

jest.mock('@/ui/components/board/ExternalTaskRichDescription', () => ({
  ExternalTaskRichDescription: () => <section aria-label="Remote description" />,
}));

jest.mock('@/ui/components/board/ExternalTaskCommentsPanel', () => ({
  ExternalTaskCommentsPanel: () => <section aria-label="Remote comments" />,
}));

jest.mock('@/ui/hooks/useEpicTimeDetail', () => ({
  useEpicTimeDetail: (_epicId: string | null, { enabled }: { enabled: boolean }) => ({
    admitted: enabled && mockEstimateSummary !== undefined,
    summary: enabled ? mockEstimateSummary : undefined,
    timeZone: 'UTC',
    query: { isLoading: false, isError: false },
  }),
}));

const detail: ExternalTaskDetail = {
  remoteId: 'ENG-1',
  remoteKey: 'ENG-1',
  title: 'Retain time write ownership',
  description: 'Description',
  descriptionTruncated: false,
  status: {
    remoteId: 'status-progress',
    remoteStatusIds: ['status-progress'],
    name: 'In Progress',
    color: '#6b778c',
    category: 'active',
    position: 0,
  },
  dueAt: null,
  priority: null,
  subtasks: [],
  subtasksTruncated: false,
  taskTotalDurationMs: 5_400_000,
  webUrl: 'https://acme.atlassian.net/browse/ENG-1',
  location: { scopeKey: 'acme.atlassian.net', workAreaId: 'board-1', workAreaName: 'Sprint' },
  allowedStatuses: [],
  actions: [
    { action: 'change_status', supported: false },
    { action: 'add_comment', supported: false },
    { action: 'log_time', supported: true },
  ],
  linkState: { linked: true, epicId: 'epic-1' },
};

const history = {
  windowDays: 30,
  entries: [
    {
      remoteId: 'entry-1',
      durationMs: 1_800_000,
      startedAt: '2026-08-23T10:00:00.000Z',
      note: 'Existing entry',
      noteTruncated: false,
      canEdit: true,
      canDelete: true,
    },
  ],
  truncated: false,
  hasRunningTimer: false,
};

function jsonResponse(payload: unknown) {
  return { ok: true, json: async () => payload };
}

type MockResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };

function deferredResponse() {
  let resolve!: (response: MockResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<MockResponse>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return {
    promise,
    resolve: (payload: unknown) => resolve(jsonResponse(payload)),
    resolveResponse: resolve,
    reject,
  };
}

function renderLifecycleDialog(expectedLinkedEpicId: string | null = 'epic-1') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let setEpoch: ((epoch: IntegrationConnectionEpoch) => void) | undefined;
  function Harness() {
    const [connectionEpoch, updateEpoch] = useState<IntegrationConnectionEpoch>(INITIAL_EPOCH);
    setEpoch = updateEpoch;
    return (
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <ExternalTaskDetailDialog
            projectId={PROJECT_ID}
            provider="jira"
            taskId="ENG-1"
            open
            onOpenChange={jest.fn()}
            connectionEpoch={connectionEpoch}
            expectedLinkedEpicId={expectedLinkedEpicId}
          />
        </QueryClientProvider>
      </MemoryRouter>
    );
  }
  const view = render(<Harness />);
  return {
    ...view,
    client,
    replaceEpoch: () => {
      if (!setEpoch) throw new Error('Dialog epoch setter is unavailable.');
      setEpoch('connection-jira-b:5');
    },
  };
}

async function openTimeAndHistory(): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Expand Time tracked' }));
  await user.click(screen.getByLabelText('Recent time entries'));
  await screen.findByText('Existing entry');
}

// The Board dialog is the entry point that admits task identity and mounts the
// time controls, so these interactions exercise both against the HTTP contract.
describe('ExternalTaskDetailDialog unlinked estimate recovery', () => {
  afterEach(() => {
    mockEstimateSummary = undefined;
  });

  const settledState: ExternalEstimateLogStateView = {
    initialized: true,
    revision: 3,
    loggedMinutes: 0,
    aggregationTimeZone: null,
    days: [],
    unallocatedLoggedMinutes: 0,
    pendingDisposition: 'none',
    canVerify: false,
    verifyExpiresAt: null,
    pending: null,
    legacyCheckpoint: null,
  };

  function pendingState(
    pendingDisposition: 'outcome_unknown' | 'busy',
  ): ExternalEstimateLogStateView {
    return {
      ...settledState,
      revision: 2,
      pendingDisposition,
      canVerify: pendingDisposition === 'outcome_unknown',
      pending: {
        operationId: 'estimate-pending',
        deltaMinutes: 30,
        estimateTotalMinutes: 120,
        startedAt: '2026-08-30T10:00:00.000Z',
        phase: pendingDisposition === 'busy' ? 'prepared' : 'outcome_unknown',
        resolution: null,
        activityDate: '2026-08-30',
      },
    };
  }

  const missingCheckpoint = { ok: false, status: 404, json: async () => ({ code: 'NOT_FOUND' }) };
  const checkpointIdentity = {
    provider: 'jira',
    epoch: INITIAL_EPOCH,
    projectId: PROJECT_ID,
    taskId: 'ENG-1',
    scopeKey: 'acme.atlassian.net',
  };

  function checkpointKey(
    scope: 'active' | 'recovery',
    overrides: Partial<typeof checkpointIdentity> = {},
  ) {
    const { provider, epoch, projectId, taskId, scopeKey } = {
      ...checkpointIdentity,
      ...overrides,
    };
    return externalMyWorkQueryKeys.taskEstimateLogState(
      provider,
      epoch,
      projectId,
      taskId,
      scopeKey,
      scope,
    );
  }

  async function startLinkedEstimate(
    initialRead = Promise.resolve(jsonResponse(pendingState('busy'))),
  ) {
    mockEstimateSummary = {
      isRoot: true,
      includesRelatedTime: false,
      directMinutes: 30,
      totalMinutes: 30,
      items: [{ activityDate: '2026-08-30', agentId: 'agent-1', agentName: 'Coder', minutes: 30 }],
      taskItems: [{ epicId: 'epic-1', epicTitle: 'Epic', isDirect: true, minutes: 30 }],
    };
    const write = deferredResponse();
    const checkpointAfterWrite = deferredResponse();
    const readRecovery = jest
      .fn((_init?: RequestInit) => checkpointAfterWrite.promise)
      .mockImplementationOnce(() => initialRead);
    let linked = true;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/tasks/ENG-1?')) {
        return Promise.resolve(
          jsonResponse(linked ? detail : { ...detail, linkState: { linked: false } }),
        );
      }
      if (path.includes('/comments?')) {
        return Promise.resolve(jsonResponse({ comments: [], nextCursor: null }));
      }
      if (path.includes('/estimate-log-state?')) {
        return linked ? Promise.resolve(jsonResponse(settledState)) : readRecovery(init);
      }
      if (path.includes('/estimate-time-entries?') && init?.method === 'POST') {
        return write.promise;
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const client = renderLifecycleDialog(null).client;
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Expand Time tracked' }));
    await user.click(await screen.findByRole('button', { name: 'Review & log 30m' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Log 30m of new time?' })).getByRole('button', {
        name: 'Log 30m',
      }),
    );
    await waitFor(() => expect(client.isMutating()).toBe(1));

    linked = false;
    await act(async () => {
      await client.invalidateQueries({
        queryKey: externalMyWorkQueryKeys.taskDetail('jira', INITIAL_EPOCH, 'ENG-1'),
        exact: true,
      });
    });
    await waitFor(() => expect(readRecovery).toHaveBeenCalledTimes(1));
    return { client, write, checkpointAfterWrite, readRecovery };
  }

  function finishEstimate(write: ReturnType<typeof deferredResponse>) {
    const state = { ...settledState, revision: 4, loggedMinutes: 30 };
    write.resolve({
      outcome: 'logged',
      entriesLogged: 1,
      minutesLogged: 30,
      hasMore: false,
      stoppedReason: 'completed',
      state,
    });
    return state;
  }

  function serveUnlinkedTask(
    state: ExternalEstimateLogStateView | null,
    readable: () => boolean = () => true,
  ) {
    const stateRead = jest.fn();
    const resolve = jest.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/tasks/ENG-1?')) {
        return Promise.resolve(jsonResponse({ ...detail, linkState: { linked: false } }));
      }
      if (path.includes('/comments?')) {
        return Promise.resolve(jsonResponse({ comments: [], nextCursor: null }));
      }
      if (path.includes('/estimate-log-state?')) {
        stateRead();
        if (!readable()) {
          return Promise.resolve({
            ok: false,
            status: 503,
            json: async () => ({ code: 'SERVICE_UNAVAILABLE' }),
          });
        }
        return Promise.resolve(state ? jsonResponse(state) : missingCheckpoint);
      }
      if (path.includes('/estimate-time-operations/estimate-pending/resolve?')) {
        resolve(path, init);
        state = null;
        return Promise.resolve(jsonResponse({ outcome: 'not_logged', state: settledState }));
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    return { resolve, stateRead };
  }

  async function openTimeTracking() {
    const user = userEvent.setup();
    renderLifecycleDialog(null);
    await user.click(await screen.findByRole('button', { name: 'Expand Time tracked' }));
    return user;
  }

  it('offers only pending recovery and unlocks manual logging after resolution', async () => {
    const { resolve } = serveUnlinkedTask(pendingState('outcome_unknown'));
    const user = await openTimeTracking();
    expect(await screen.findByRole('button', { name: 'Verify' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Mark logged' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
    expect(
      screen.queryByRole('region', { name: 'DevChain estimated time tracked' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Review & log|Reconcile logged time|Assign previous/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Mark not logged' }));
    expect(resolve).toHaveBeenCalledWith(
      expect.stringContaining(`projectId=${PROJECT_ID}`),
      expect.objectContaining({
        method: 'POST',
        headers: {
          'X-DevChain-Connection-Epoch': '4',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'estimate-pending',
        },
        body: JSON.stringify({
          scopeKey: 'acme.atlassian.net',
          action: 'not_logged',
          expectedRevision: 2,
        }),
      }),
    );
    expect(await screen.findByText('Estimate operation marked not logged.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark logged' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled();
  });

  it('withholds resolution while the estimate is dispatching', async () => {
    serveUnlinkedTask(pendingState('busy'));
    await openTimeTracking();
    expect(await screen.findByText('Estimate submission in progress')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /^(Verify|Mark logged|Mark not logged)$/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
  });

  it('reports a failed checkpoint read and offers the recovery after a reload', async () => {
    let readable = false;
    const { stateRead } = serveUnlinkedTask(pendingState('outcome_unknown'), () => readable);
    const user = await openTimeTracking();
    expect(await screen.findByText(/The estimate checkpoint is unavailable/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Mark logged' })).not.toBeInTheDocument();

    readable = true;
    await user.click(screen.getByRole('button', { name: 'Reload checkpoint' }));
    expect(await screen.findByRole('button', { name: 'Mark logged' })).toBeEnabled();
    expect(screen.queryByText(/The estimate checkpoint is unavailable/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
    expect(stateRead).toHaveBeenCalledTimes(2);
  });

  it('keeps the estimate panel hidden when the checkpoint GET returns no pending operation', async () => {
    const { stateRead } = serveUnlinkedTask(null);
    await openTimeTracking();
    await waitFor(() => expect(stateRead).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled();
    expect(screen.queryByText(/The estimate checkpoint is unavailable/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /^(Verify|Mark logged|Mark not logged)$/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'DevChain estimated time tracked' }),
    ).not.toBeInTheDocument();
  });

  it('refreshes the unlinked recovery view after a linked estimate succeeds and keeps other checkpoints isolated', async () => {
    const { client, write, checkpointAfterWrite, readRecovery } = await startLinkedEstimate();
    expect(await screen.findByText('Estimate submission in progress')).toBeVisible();

    const unrelated = [
      { projectId: '22222222-2222-4222-8222-222222222222' },
      { taskId: 'ENG-2' },
      { epoch: 'connection-jira-b:5' },
      { scopeKey: 'other.atlassian.net' },
    ].map((identity) => {
      const queryFn = jest.fn(async () => settledState);
      const observer = new QueryObserver(client, {
        queryKey: checkpointKey('recovery', identity),
        queryFn,
        initialData: settledState,
        staleTime: Infinity,
      });
      return { queryFn, unsubscribe: observer.subscribe(() => undefined) };
    });

    try {
      const responseState = finishEstimate(write);
      await waitFor(() => expect(readRecovery).toHaveBeenCalledTimes(2));
      expect(client.getQueryData(checkpointKey('active'))).toEqual(responseState);
      expect(client.getQueryData(checkpointKey('recovery'))).toEqual(pendingState('busy'));
      expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();

      checkpointAfterWrite.resolveResponse(missingCheckpoint);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled());
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(screen.queryByText('Estimate submission in progress')).not.toBeInTheDocument();
      expect(client.getQueryData(checkpointKey('recovery'))).toBeNull();
      for (const { queryFn } of unrelated) expect(queryFn).not.toHaveBeenCalled();
    } finally {
      for (const { unsubscribe } of unrelated) unsubscribe();
    }
  });

  it('cancels the first recovery read when the linked estimate settles before that read returns', async () => {
    const firstRecoveryRead = deferredResponse();
    const { client, write, checkpointAfterWrite, readRecovery } = await startLinkedEstimate(
      firstRecoveryRead.promise,
    );
    const firstSignal = readRecovery.mock.calls[0]?.[0]?.signal;
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(client.getQueryData(checkpointKey('recovery'))).toBeUndefined();

    finishEstimate(write);
    await waitFor(() => expect(readRecovery).toHaveBeenCalledTimes(2));
    expect(firstSignal?.aborted).toBe(true);
    checkpointAfterWrite.resolveResponse(missingCheckpoint);
    await waitFor(() => expect(client.getQueryData(checkpointKey('recovery'))).toBeNull());
    await act(async () => {
      firstRecoveryRead.resolve(pendingState('busy'));
    });
    expect(client.getQueryData(checkpointKey('recovery'))).toBeNull();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled();
    expect(screen.queryByText('Estimate submission in progress')).not.toBeInTheDocument();
  });

  it('keeps the recovery view locked during the refetch after a linked estimate response is lost', async () => {
    const { client, write, checkpointAfterWrite, readRecovery } = await startLinkedEstimate();
    expect(await screen.findByText('Estimate submission in progress')).toBeVisible();

    write.reject(new TypeError('The response was lost.'));
    await waitFor(() => expect(readRecovery).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(checkpointKey('active'))).toBeUndefined();
    expect(client.getQueryData(checkpointKey('recovery'))).toEqual(pendingState('busy'));
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();

    checkpointAfterWrite.resolve(pendingState('outcome_unknown'));
    expect(await screen.findByRole('button', { name: 'Mark logged' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
  });
});

describe('ExternalTaskDetailDialog time-write lifecycle', () => {
  let uuidSpy: jest.SpyInstance;
  let initialDetailDelivered: boolean;

  beforeEach(() => {
    fetchMock.mockReset();
    initialDetailDelivered = false;
    uuidSpy = jest
      .spyOn(window.crypto, 'randomUUID')
      .mockReturnValue('00000000-0000-4000-8000-000000000003');
  });

  afterEach(() => uuidSpy.mockRestore());

  function serveLifecycle(
    write: ReturnType<typeof deferredResponse>,
    replacementDetail: ReturnType<typeof deferredResponse>,
  ): void {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/tasks/ENG-1?')) {
        if (!initialDetailDelivered) {
          initialDetailDelivered = true;
          return Promise.resolve(jsonResponse(detail));
        }
        return replacementDetail.promise;
      }
      if (path.includes('/comments?')) {
        return Promise.resolve(jsonResponse({ comments: [], nextCursor: null }));
      }
      if (path.includes('/estimate-log-state?')) {
        return Promise.resolve(
          jsonResponse({
            initialized: false,
            revision: 0,
            loggedMinutes: 0,
            pendingDisposition: 'none',
            canVerify: false,
            pending: null,
          }),
        );
      }
      if (path.includes('/time-entries?') && !init?.method) {
        return Promise.resolve(jsonResponse(history));
      }
      if (path.includes('/time-entries?') && init?.method === 'POST') {
        return write.promise;
      }
      if (path.includes('/time-entries/entry-1?') && init?.method === 'DELETE') {
        return write.promise;
      }
      if (path.includes('/acknowledge')) {
        return Promise.resolve(
          jsonResponse({ operationId: 'late-unknown', phase: 'abandoned_unknown' }),
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    });
  }

  async function evictDetailAndPublishReplacement(
    client: QueryClient,
    replaceEpoch: () => void,
    replacementDetail: ReturnType<typeof deferredResponse>,
  ): Promise<void> {
    await act(async () => {
      await client.cancelQueries({ queryKey: externalMyWorkQueryKeys.provider('jira') });
      client.removeQueries({ queryKey: externalMyWorkQueryKeys.provider('jira') });
      replaceEpoch();
    });
    await waitFor(() =>
      expect(document.getElementById('external-task-time-heading')).not.toBeInTheDocument(),
    );
    replacementDetail.resolve(detail);
    await screen.findByRole('heading', { name: 'Time tracked' });
  }

  it('retains a pending create through detail eviction and turns its late unknown into the same-task lock', async () => {
    const write = deferredResponse();
    const replacementDetail = deferredResponse();
    serveLifecycle(write, replacementDetail);
    const user = userEvent.setup();
    const { client, replaceEpoch } = renderLifecycleDialog();
    await screen.findByRole('heading', { name: 'Time tracked' });
    await user.click(screen.getByRole('button', { name: 'Expand Time tracked' }));
    await user.type(screen.getByLabelText('Duration'), '15m');
    await user.click(screen.getByRole('button', { name: 'Log time' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url).includes('/time-entries?') &&
            (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toHaveLength(1),
    );

    await evictDetailAndPublishReplacement(client, replaceEpoch, replacementDetail);
    await openTimeAndHistory();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Delete 30m entry started/ })).toBeDisabled();

    write.resolve({
      outcome: 'outcome_unknown',
      receipt: { operationId: 'late-unknown', phase: 'outcome_unknown' },
    });
    expect(await screen.findByText('Last submission unconfirmed')).toBeVisible();
    const unknownAlert = screen
      .getByText('Last submission unconfirmed')
      .closest<HTMLElement>('[role="alert"]')!;
    expect(within(unknownAlert).queryByRole('button', { name: 'Verify' })).toBeNull();
    expect(within(unknownAlert).getByRole('link', { name: /Open in source/ })).toBeVisible();
    expect(
      within(unknownAlert).getByRole('button', { name: 'Acknowledge duplicate risk' }),
    ).toBeVisible();

    await user.click(
      within(unknownAlert).getByRole('button', { name: 'Acknowledge duplicate risk' }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled());
    expect(screen.getByRole('button', { name: /Delete 30m entry started/ })).toBeEnabled();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/time-entries?') &&
          (init as RequestInit | undefined)?.method === 'POST',
      ),
    ).toHaveLength(1);
  });

  it('retains a pending delete through detail eviction and clears it without stale presentation', async () => {
    const write = deferredResponse();
    const replacementDetail = deferredResponse();
    serveLifecycle(write, replacementDetail);
    const user = userEvent.setup();
    const { client, replaceEpoch } = renderLifecycleDialog();
    await screen.findByRole('heading', { name: 'Time tracked' });
    await openTimeAndHistory();
    await user.click(screen.getByRole('button', { name: /Delete 30m entry started/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete entry' }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url).includes('/time-entries/entry-1?') &&
            (init as RequestInit | undefined)?.method === 'DELETE',
        ),
      ).toHaveLength(1),
    );

    await evictDetailAndPublishReplacement(client, replaceEpoch, replacementDetail);
    await openTimeAndHistory();
    expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Delete 30m entry started/ })).toBeDisabled();

    write.resolve({
      outcome: 'deleted',
      receipt: { operationId: '00000000-0000-4000-8000-000000000003', phase: 'succeeded' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log time' })).toBeEnabled());
    expect(screen.getByRole('button', { name: /Delete 30m entry started/ })).toBeEnabled();
    expect(screen.getByRole('status', { hidden: true })).not.toHaveTextContent(
      'Time entry deleted.',
    );
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/time-entries/entry-1?') &&
          (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toHaveLength(1);
  });
});
