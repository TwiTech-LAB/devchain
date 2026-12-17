import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EventsPage } from './EventsPage';

const ioMock = jest.fn();

jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => ioMock(...args),
}));

jest.mock('@/ui/components/ui/select', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  let currentTriggerId: string | undefined;

  interface SelectTriggerProps {
    id?: string;
    children: React.ReactNode;
  }

  interface SelectContentProps {
    children: React.ReactNode;
  }

  interface SelectItemProps {
    value: string;
    children: React.ReactNode;
  }

  interface SelectProps {
    value: string;
    onValueChange?: (value: string) => void;
    children: React.ReactNode;
  }

  interface SelectValueProps {
    placeholder?: string;
  }

  const SelectTrigger = ({ id, children }: SelectTriggerProps) => {
    currentTriggerId = id;
    return <>{children}</>;
  };

  const SelectContent = ({ children }: SelectContentProps) => <>{children}</>;

  const SelectItem = ({ value, children }: SelectItemProps) => (
    <option value={value}>{children}</option>
  );
  (SelectItem as { __SELECT_ITEM?: boolean }).__SELECT_ITEM = true;

  const collectOptions = (nodes: React.ReactNode): React.ReactNode[] => {
    const options: React.ReactNode[] = [];
    React.Children.forEach(nodes, (child: React.ReactElement) => {
      if (!child) return;
      if (child.type === SelectTrigger && child.props?.id) {
        currentTriggerId = child.props.id;
      }
      if (child.type === SelectContent) {
        options.push(...collectOptions(child.props.children));
      } else if (child.type && (child.type as { __SELECT_ITEM?: boolean }).__SELECT_ITEM) {
        options.push(
          <option key={child.props.value} value={child.props.value}>
            {child.props.children}
          </option>,
        );
      }
    });
    return options;
  };

  const Select = ({ value, onValueChange, children }: SelectProps) => {
    const options = collectOptions(children);
    const element = (
      <select
        id={currentTriggerId}
        value={value}
        onChange={(event) => onValueChange?.(event.target.value)}
      >
        {options}
      </select>
    );
    currentTriggerId = undefined;
    return element;
  };

  const SelectValue = ({ placeholder }: SelectValueProps) => <>{placeholder}</>;

  return { Select, SelectTrigger, SelectContent, SelectItem, SelectValue };
});

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return { Wrapper, queryClient };
}

const MIXED_EVENT = {
  id: 'event-mixed',
  name: 'epic.updated',
  payload: { epicId: 'epic-2' },
  requestId: null,
  publishedAt: new Date('2024-01-01T00:05:00Z').toISOString(),
  handlers: [
    {
      id: 'handler-ok',
      eventId: 'event-mixed',
      handler: 'OkHandler',
      status: 'success',
      detail: null,
      startedAt: new Date('2024-01-01T00:05:01Z').toISOString(),
      endedAt: null,
    },
    {
      id: 'handler-skip',
      eventId: 'event-mixed',
      handler: 'SkippedHandler',
      status: 'skipped',
      detail: JSON.stringify({ skipped: true, skipReason: 'epic_status', message: '2 epics' }),
      startedAt: new Date('2024-01-01T00:05:01Z').toISOString(),
      endedAt: null,
    },
    {
      id: 'handler-fail',
      eventId: 'event-mixed',
      handler: 'FailedHandler',
      status: 'failure',
      detail: { skipped: true, skipReason: 'action_not_found', error: 'Unknown action type' },
      startedAt: new Date('2024-01-01T00:05:01Z').toISOString(),
      endedAt: null,
    },
  ],
};

function eventRequests(fetchMock: jest.Mock): URLSearchParams[] {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.startsWith('/api/events'))
    .map((url) => new URL(url, 'http://localhost').searchParams);
}

describe('EventsPage', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();
  let socketHandlers: Record<string, ((payload: unknown) => void)[]> = {};
  let extraEvents: unknown[] = [];
  let reportedTotal: number | null = null;

  /** Delivers a live handler_recorded update, which invalidates the event list. */
  const emitHandlerRecorded = () =>
    act(() => {
      for (const handler of socketHandlers.message ?? []) {
        handler({ topic: 'events/logs', type: 'handler_recorded', payload: {}, ts: '' });
      }
    });

  beforeEach(() => {
    socketHandlers = {};
    extraEvents = [];
    reportedTotal = null;
    ioMock.mockReturnValue({
      on: jest.fn((event: string, handler: (payload: unknown) => void) => {
        socketHandlers[event] = socketHandlers[event] || [];
        socketHandlers[event].push(handler);
      }),
      emit: jest.fn(),
      off: jest.fn(),
      disconnect: jest.fn(),
    });

    fetchMock.mockImplementation(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/events')) {
        const params = new URL(url, 'http://localhost');
        const nameFilter = params.searchParams.get('name');
        const status = params.searchParams.get('status');

        const items = [
          {
            id: 'event-1',
            name: 'epic.assigned',
            payload: { epicId: 'epic-1', agentId: 'agent-1' },
            requestId: 'req-1',
            publishedAt: new Date('2024-01-01T00:00:00Z').toISOString(),
            handlers: [
              {
                id: 'handler-1',
                eventId: 'event-1',
                handler: 'EpicAssignmentNotifier',
                status: 'success',
                detail: { sessionId: 'session-1' },
                startedAt: new Date('2024-01-01T00:00:01Z').toISOString(),
                endedAt: new Date('2024-01-01T00:00:02Z').toISOString(),
              },
            ],
          },
          ...(extraEvents as (typeof MIXED_EVENT)[]),
        ].filter((event) => {
          const nameMatch = !nameFilter || event.name.includes(nameFilter);
          const statusMatch = !status || event.handlers.some((h) => h.status === status);
          return nameMatch && statusMatch;
        });

        return {
          ok: true,
          json: async () => ({
            items,
            total: reportedTotal ?? items.length,
            limit: 50,
            offset: Number(params.searchParams.get('offset') ?? 0),
          }),
        } as Response;
      }

      if (url.startsWith('/api/preflight')) {
        return {
          ok: true,
          json: async () => ({ overall: 'pass', checks: [], timestamp: new Date().toISOString() }),
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });

    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
    fetchMock.mockReset();
    ioMock.mockReset();
  });

  it('renders events, supports filtering, and shows detail payload', async () => {
    const { Wrapper } = createWrapper();

    await act(async () => {
      render(
        <Wrapper>
          <EventsPage />
        </Wrapper>,
      );
    });

    expect(
      within(await screen.findByRole('row', { name: /epic.assigned/ })).getByText('epic.assigned'),
    ).toBeInTheDocument();
    expect(await screen.findByText('EpicAssignmentNotifier')).toBeInTheDocument();

    const payloadViewer = await screen.findByText(/"epicId": "epic-1"/i);
    expect(payloadViewer).toBeInTheDocument();

    // Filter by name
    const nameInput = screen.getByLabelText(/Event name/i);
    fireEvent.change(nameInput, { target: { value: 'epic' } });

    await waitFor(() => {
      const matchingCall = fetchMock.mock.calls.find(([url]) =>
        url.toString().includes('name=epic'),
      );
      expect(matchingCall).toBeDefined();
    });

    const handler = screen.getByLabelText('Handler');
    const status = screen.getByRole('combobox', { name: 'Status' });
    const range = screen.getByRole('combobox', { name: 'Time range' });
    fireEvent.change(handler, { target: { value: 'EpicAssignmentNotifier' } });
    fireEvent.change(range, { target: { value: 'all' } });
    fireEvent.change(status, { target: { value: 'failure' } });
    expect(await screen.findByText(/no events found/i)).toBeVisible();

    const clear = screen.getByRole('button', { name: 'Clear filters' });
    fireEvent.click(clear);
    expect(nameInput).toHaveValue('');
    expect(handler).toHaveValue('');
    expect(status).toHaveValue('all');
    expect(range).toHaveValue('1h');
    expect(clear).toBeDisabled();

    // Select row and ensure handler detail appears
    const row = await screen.findByRole('row', { name: /epic.assigned/ });
    fireEvent.click(row);
    expect(await screen.findByText('EpicAssignmentNotifier')).toBeInTheDocument();
    expect(screen.getByText(/session-1/)).toBeInTheDocument();
  });

  it('separates OK, Skipped and Fail and gives a reason only for skipped handlers', async () => {
    extraEvents = [MIXED_EVENT];
    const { Wrapper } = createWrapper();
    render(
      <Wrapper>
        <EventsPage />
      </Wrapper>,
    );

    const row = await screen.findByRole('row', { name: /epic\.updated/ });
    expect(within(row).getByText('1 OK')).toBeInTheDocument();
    expect(within(row).getByText('1 Skipped')).toBeInTheDocument();
    expect(within(row).getByText('1 Fail')).toBeInTheDocument();
    const otherRow = screen.getByRole('row', { name: /epic\.assigned/ });
    expect(within(otherRow).getByText('0 Skipped')).toBeInTheDocument();

    fireEvent.click(row);
    expect(await screen.findByText('SkippedHandler')).toBeInTheDocument();
    expect(
      screen.getByText('Epics are still in a blocking status: 2 epics', { exact: false }),
    ).toBeInTheDocument();
    // A failure with skipped:true in its detail is still a failure and gets no skip reason.
    expect(screen.getAllByText(/^Reason:/)).toHaveLength(1);
    expect(screen.getByText('failure')).toBeInTheDocument();
    expect(screen.getByText('skipped')).toBeInTheDocument();
  });

  it('filters by skipped, resets pagination and keeps selection valid', async () => {
    extraEvents = [MIXED_EVENT];
    reportedTotal = 120;
    const { Wrapper } = createWrapper();
    render(
      <Wrapper>
        <EventsPage />
      </Wrapper>,
    );

    await screen.findByRole('row', { name: /epic\.updated/ });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(eventRequests(fetchMock).at(-1)?.get('offset')).toBe('50'));

    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), {
      target: { value: 'skipped' },
    });
    await waitFor(() => {
      const last = eventRequests(fetchMock).at(-1);
      expect(last?.get('status')).toBe('skipped');
      expect(last?.get('offset')).toBe('0');
    });

    expect(await screen.findByText('SkippedHandler')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('row', { name: /epic\.assigned/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('row', { name: /epic\.updated/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('all');
    await waitFor(() => expect(eventRequests(fetchMock).at(-1)?.has('status')).toBe(false));
    expect(await screen.findByRole('row', { name: /epic\.assigned/ })).toBeInTheDocument();
  });

  it('re-anchors the relative range on every fetch without a time-based query key', async () => {
    const start = new Date('2026-01-01T12:00:00Z');
    jest.useFakeTimers({ now: start, advanceTimers: true });
    const { Wrapper, queryClient } = createWrapper();
    render(
      <Wrapper>
        <EventsPage />
      </Wrapper>,
    );

    await screen.findByRole('row', { name: /epic\.assigned/ });
    const first = eventRequests(fetchMock).at(-1);
    expect(first?.get('from')).toBe('2026-01-01T11:00:00.000Z');
    expect(first?.has('to')).toBe(false);
    const queryHashes = () =>
      queryClient
        .getQueryCache()
        .findAll({ queryKey: ['eventLogs'] })
        .map((query) => query.queryHash);
    const initialHashes = queryHashes();

    jest.setSystemTime(new Date('2026-01-01T12:10:00Z'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(eventRequests(fetchMock).at(-1)?.get('from')).toBe('2026-01-01T11:10:00.000Z'),
    );

    jest.setSystemTime(new Date('2026-01-01T12:20:00Z'));
    emitHandlerRecorded();
    await waitFor(() =>
      expect(eventRequests(fetchMock).at(-1)?.get('from')).toBe('2026-01-01T11:20:00.000Z'),
    );
    expect(queryHashes()).toEqual(initialHashes);

    const callsBeforeIdle = eventRequests(fetchMock).length;
    act(() => {
      jest.advanceTimersByTime(10 * 60 * 1000);
    });
    expect(eventRequests(fetchMock)).toHaveLength(callsBeforeIdle);

    fireEvent.change(screen.getByRole('combobox', { name: 'Time range' }), {
      target: { value: 'all' },
    });
    await waitFor(() => {
      const last = eventRequests(fetchMock).at(-1);
      expect(last?.has('from')).toBe(false);
      expect(last?.has('to')).toBe(false);
    });
  });

  it.each(['Refresh', 'a recorded handler'])(
    'keeps the page in range when %s shrinks the rolling result',
    async (trigger) => {
      const start = new Date('2026-01-01T12:00:00Z').getTime();
      jest.useFakeTimers({ now: start, advanceTimers: true });
      // 51 events aged 0.5 to 50.5 minutes at the start, off the minute marks that the checks
      // below cross. The server applies from, limit and offset.
      const published = Array.from({ length: 51 }, (_, i) => start - (i + 0.5) * 60_000);
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const params = new URL(String(input), 'http://localhost').searchParams;
        const from = Date.parse(params.get('from') ?? '');
        const offset = Number(params.get('offset'));
        const limit = Number(params.get('limit'));
        const matches = published.filter((at) => at >= from);
        const items = matches.slice(offset, offset + limit).map((at) => ({
          id: `event-${at}`,
          name: 'epic.updated',
          payload: {},
          requestId: null,
          publishedAt: new Date(at).toISOString(),
          handlers: [],
        }));
        return {
          ok: true,
          json: async () => ({ items, total: matches.length, limit, offset }),
        } as Response;
      });
      const refetchAt = (minutes: number) => {
        jest.setSystemTime(start + minutes * 60_000);
        if (trigger === 'Refresh') {
          fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
          return;
        }
        emitHandlerRecorded();
      };
      const { Wrapper } = createWrapper();
      render(
        <Wrapper>
          <EventsPage />
        </Wrapper>,
      );

      await screen.findByText('Showing 1–50 of 51 events');
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('Showing 51–51 of 51 events');

      // After 5 minutes every event is still in the last hour, so page 2 stays.
      const before = eventRequests(fetchMock).length;
      refetchAt(5);
      await waitFor(() => expect(eventRequests(fetchMock)).toHaveLength(before + 1));
      expect(await screen.findByText('Page 2 of 2')).toBeInTheDocument();
      expect(eventRequests(fetchMock).at(-1)?.get('offset')).toBe('50');

      // After 11 minutes two events left the hour, so page 2 is past the end.
      refetchAt(11);
      expect(await screen.findByText('Showing 1–49 of 49 events')).toBeInTheDocument();
      expect(screen.getByText('Page 1 of 1')).toBeInTheDocument();
      expect(eventRequests(fetchMock).at(-1)?.get('offset')).toBe('0');
      expect(screen.getAllByRole('row', { name: /epic\.updated/ })[0]).toHaveAttribute(
        'aria-selected',
        'true',
      );
    },
  );
});
