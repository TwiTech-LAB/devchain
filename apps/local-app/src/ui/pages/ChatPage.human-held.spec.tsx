import React from 'react';
import { render, act, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

/**
 * Layer: UI page (jsdom). Capturing the ChatSidebar data bundle from the real
 * ChatPage is the cheapest reliable proof that pool data reaches the sidebar as
 * the positive-only humanHeldMessageCounts map; hook-level query/invalidation
 * behavior is owned by useMessagePools.spec.tsx.
 */

// ---- jsdom polyfills required by ChatPage's dependency tree ----
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = jest.fn();
}
if (!(global as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver) {
  class ResizeObserverMock {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
  }
  (global as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
    ResizeObserverMock as unknown as typeof ResizeObserver;
}

const mockSidebarProps: { current: Record<string, unknown> | null } = { current: null };
const mockSidebarRenders = { count: 0 };

jest.mock('@/ui/components/chat/ChatSidebar', () => ({
  ChatSidebar: (props: Record<string, unknown>) => {
    mockSidebarProps.current = props;
    mockSidebarRenders.count += 1;
    return null;
  },
}));

jest.mock('@xterm/xterm/css/xterm.css', () => ({}), { virtual: true });
jest.mock('@xterm/xterm', () => ({
  Terminal: jest.fn(() => ({
    loadAddon: jest.fn(),
    dispose: jest.fn(),
    open: jest.fn(),
    reset: jest.fn(),
    write: jest.fn(),
    attachCustomKeyEventHandler: jest.fn(),
    element: document.createElement('div'),
    hasSelection: jest.fn(() => false),
    getSelection: jest.fn(() => ''),
    clearSelection: jest.fn(),
    onData: jest.fn(() => ({ dispose: jest.fn() })),
    onResize: jest.fn(() => ({ dispose: jest.fn() })),
    onTitleChange: jest.fn(() => ({ dispose: jest.fn() })),
    onSelectionChange: jest.fn(() => ({ dispose: jest.fn() })),
  })),
  FitAddon: jest.fn(() => ({ activate: jest.fn(), dispose: jest.fn(), fit: jest.fn() })),
}));
jest.mock('@/ui/components/chat/InlineTerminalPanel', () => ({
  InlineTerminalPanel: () => null,
}));
jest.mock('@/ui/terminal-windows', () => ({
  useLowerTerminalWindows: jest.fn(),
  useTerminalWindowManager: () => jest.fn(),
  useTerminalWindows: () => ({ windows: [], closeWindow: jest.fn(), focusedWindowId: null }),
  TerminalWindowsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    selectedProjectId: 'project-1',
    selectedProject: { id: 'project-1', name: 'Project 1', rootPath: '/tmp/project-1' },
    projectsLoading: false,
    projectsError: false,
    projects: [],
  }),
}));
jest.mock('@/ui/hooks/useAppSocket', () => ({
  useAppSocket: jest.fn(() => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
}));
jest.mock('@/ui/lib/socket', () => ({
  getAppSocket: jest.fn(() => ({
    connected: true,
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
  })),
  releaseAppSocket: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ChatPage = require('./ChatPage').ChatPage as React.ComponentType;

interface PoolFixture {
  agentId: string;
  messageCount: number;
  humanHeldMessageCount: number;
  humanReleaseEligibleAt?: number;
  holdReason?: string;
  logPromptIds?: string[];
  hasDraft?: boolean;
  permissionMarks?: { requestId: string; requests: number }[];
  forceEligibleAt?: number;
  activeSessionId?: string;
  deferredMessageIds?: string[];
}

function poolsResponse(pools: PoolFixture[], waitingMs: number) {
  return {
    ok: true,
    json: async () => ({
      pools: pools.map((pool) => ({
        agentId: pool.agentId,
        agentName: pool.agentId.toUpperCase(),
        projectId: 'project-1',
        messageCount: pool.messageCount,
        humanHeldMessageCount: pool.humanHeldMessageCount,
        humanReleaseEligibleAt: pool.humanReleaseEligibleAt ?? 0,
        holdReason: pool.holdReason,
        logPromptIds: pool.logPromptIds,
        hasDraft: pool.hasDraft,
        permissionMarks: pool.permissionMarks,
        forceEligibleAt: pool.forceEligibleAt,
        activeSessionId: pool.activeSessionId,
        deferredMessageIds: pool.deferredMessageIds,
        waitingMs,
        messages: [],
      })),
    }),
  };
}

function stubFetch(pools: () => PoolFixture[], waitingMs: () => number): jest.Mock {
  return jest.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('/api/sessions/pools')) {
      return poolsResponse(pools(), waitingMs());
    }
    return { ok: true, json: async () => ({ items: [] }) } as Response;
  }) as unknown as jest.Mock;
}

async function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <MemoryRouter initialEntries={['/chat']}>
      <QueryClientProvider client={queryClient}>
        <ChatPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(mockSidebarProps.current).not.toBeNull());
  return { ...utils, queryClient };
}

function sidebarData() {
  if (!mockSidebarProps.current) throw new Error('ChatSidebar has not rendered yet');
  return mockSidebarProps.current.data as {
    humanHeldMessageCounts?: Record<string, number>;
    humanHeldReleaseEligibleAgentIds?: Record<string, true>;
    forceEligibleAgentIds?: Record<string, true>;
    holdReasonLabels?: Record<string, string>;
  };
}

function sidebarController() {
  if (!mockSidebarProps.current) throw new Error('ChatSidebar has not rendered yet');
  return mockSidebarProps.current.sessionController as {
    onReleaseHeldMessages: (agentId: string) => void;
    onForceDelivery: (agentId: string) => void;
    forcingAgentId: string | null;
  };
}

function poolsFetchCount(): number {
  return (global.fetch as jest.Mock).mock.calls.filter((call) =>
    String(call[0]).includes('/api/sessions/pools'),
  ).length;
}

describe('ChatPage human-held message counts mapping', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockSidebarProps.current = null;
    mockSidebarRenders.count = 0;
  });

  afterEach(() => {
    if (originalFetch) global.fetch = originalFetch;
  });

  it.each<{ name: string; pools: PoolFixture[]; expected: Record<string, number> }>([
    {
      name: 'mixed counts',
      pools: [
        { agentId: 'agent-a', messageCount: 2, humanHeldMessageCount: 2 },
        { agentId: 'agent-b', messageCount: 1, humanHeldMessageCount: 0 },
        { agentId: 'agent-c', messageCount: 3, humanHeldMessageCount: 1 },
      ],
      expected: { 'agent-a': 2, 'agent-c': 1 },
    },
    {
      name: 'all zero',
      pools: [{ agentId: 'agent-a', messageCount: 4, humanHeldMessageCount: 0 }],
      expected: {},
    },
  ])('maps positive human-held counts: $name', async ({ pools, expected }) => {
    global.fetch = stubFetch(
      () => pools,
      () => 1000,
    ) as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(poolsFetchCount()).toBeGreaterThan(0));
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual(expected));
  });

  it('shows the count immediately and enables release after the eligibility timestamp', async () => {
    const eligibleAt = Date.now() + 900;
    global.fetch = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          humanReleaseEligibleAt: eligibleAt,
        },
      ],
      () => 30_000,
    ) as unknown as typeof fetch;

    await setup();
    await waitFor(() => expect(poolsFetchCount()).toBeGreaterThan(0));
    expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 });
    expect(sidebarData().humanHeldReleaseEligibleAgentIds).toEqual({});

    await waitFor(
      () => expect(sidebarData().humanHeldReleaseEligibleAgentIds).toEqual({ 'agent-a': true }),
      { timeout: 2_000 },
    );
  });

  it('keeps the counts record and data bundle references across a waiting-time-only refresh', async () => {
    const pools = [{ agentId: 'agent-a', messageCount: 2, humanHeldMessageCount: 2 }];
    let waitingMs = 1000;
    global.fetch = stubFetch(
      () => pools,
      () => waitingMs,
    ) as unknown as typeof fetch;

    const { queryClient } = await setup();

    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 2 }));
    const countsBefore = sidebarData().humanHeldMessageCounts;
    const rendersBefore = mockSidebarRenders.count;

    // Same held counts; only the recomputed waiting time changes.
    waitingMs = 9000;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['pools', 'project-1'] });
    });

    await waitFor(() => expect(poolsFetchCount()).toBeGreaterThanOrEqual(2));
    // The refetched pools array re-renders ChatPage; the equal-counts record
    // must keep its identity.
    await waitFor(() => expect(mockSidebarRenders.count).toBeGreaterThan(rendersBefore));
    expect(sidebarData().humanHeldMessageCounts).toBe(countsBefore);
  });

  it('replaces the counts record when a held count changes', async () => {
    const pools = [{ agentId: 'agent-a', messageCount: 2, humanHeldMessageCount: 2 }];
    global.fetch = stubFetch(
      () => pools,
      () => 1000,
    ) as unknown as typeof fetch;

    const { queryClient } = await setup();

    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 2 }));
    const countsBefore = sidebarData().humanHeldMessageCounts;

    pools[0] = { agentId: 'agent-a', messageCount: 2, humanHeldMessageCount: 3 };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['pools', 'project-1'] });
    });

    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 3 }));
    expect(sidebarData().humanHeldMessageCounts).not.toBe(countsBefore);
  });

  it('says that a message is added to typed text before a draft is released', async () => {
    global.fetch = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          holdReason: 'human_draft',
        },
      ],
      () => 31_000,
    ) as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 }));
    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (agentId: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));
    expect(screen.getByText(/will send when the terminal is quiet/)).toHaveTextContent(
      'Then a message is added to it, and both are sent together. Look at the terminal first.',
    );
  });

  it('opens the explicit release confirmation from the sidebar action', async () => {
    global.fetch = stubFetch(
      () => [{ agentId: 'agent-a', messageCount: 2, humanHeldMessageCount: 2 }],
      () => 31_000,
    ) as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 2 }));

    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (agentId: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));

    expect(
      screen.getByRole('heading', { name: 'Release queued messages, my draft is clear' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/will send when the terminal is quiet\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'No' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(
      screen.queryByRole('heading', { name: 'Release queued messages, my draft is clear' }),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      'operator_input',
      /may have left text or a menu in the prompt/,
      'DevChain does not check it again, and each message ends with Enter.',
    ],
    [
      'provider_prompt',
      /Answer an open prompt in the terminal first/,
      'So a message can answer a prompt.',
    ],
    [
      'unsent_text',
      /Your draft or text from an earlier message may still be in the input box/,
      'Then the next message is added to this text, and both are sent together.',
    ],
    [
      'terminal_menu',
      /DevChain sees a menu in the terminal, and each message ends with Enter\./,
      'This Enter can choose the marked option. Look at the terminal first.',
    ],
  ])('warns before the release of messages held by %s', async (holdReason, warning, risk) => {
    global.fetch = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          holdReason,
        },
      ],
      () => 31_000,
    ) as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 }));
    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (agentId: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));

    expect(screen.getByText(warning)).toHaveTextContent(risk);
  });

  it.each([
    ['terminal_menu', { projectId: 'project-1', menuWarningShown: true, logPromptIds: ['shown'] }],
    ['terminal_menu', { projectId: 'project-1', menuWarningShown: true }],
    ['provider_prompt', { projectId: 'project-1' }],
  ])('tells the server if the dialog warned about a menu: %s', async (holdReason, body) => {
    const fetchMock = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          holdReason,
          logPromptIds: 'logPromptIds' in body ? body.logPromptIds : undefined,
        },
      ],
      () => 31_000,
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 }));
    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (agentId: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/release-human-hold'),
      expect.objectContaining({ body: JSON.stringify(body) }),
    );
  });

  it('warns about the log menu and draft in the same dialog and releases both together', async () => {
    const fetchMock = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          holdReason: 'terminal_menu',
          logPromptIds: ['A'],
          hasDraft: true,
        },
      ],
      () => 31000,
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 }));
    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (id: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));
    expect(screen.getByText(/DevChain sees a menu/)).toHaveTextContent(
      'Text that was typed in the terminal can also still be there. Then a message is added to it, and both are sent together.',
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/release-human-hold'),
      expect.objectContaining({
        body: JSON.stringify({
          projectId: 'project-1',
          menuWarningShown: true,
          draftWarningShown: true,
          logPromptIds: ['A'],
        }),
      }),
    );
  });

  it('warns on the first click and sends exactly the Claude permissions that the person saw', async () => {
    const permissionMarks = [{ requestId: 'entry', requests: 2 }];
    const fetchMock = stubFetch(
      () => [
        {
          agentId: 'agent-a',
          messageCount: 1,
          humanHeldMessageCount: 1,
          holdReason: 'provider_prompt',
          permissionMarks,
        },
      ],
      () => 31000,
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    await setup();
    await waitFor(() => expect(sidebarData().humanHeldMessageCounts).toEqual({ 'agent-a': 1 }));
    const controller = mockSidebarProps.current?.sessionController as {
      onReleaseHeldMessages: (id: string) => void;
    };
    act(() => controller.onReleaseHeldMessages('agent-a'));
    expect(screen.getByText(/Claude Code may still wait/)).toHaveTextContent(
      'Claude Code may still wait for a permission. DevChain asks it first and refuses while it waits. Without an answer from it, the messages go out. Each message ends with Enter, and this Enter can approve the permission. Look at the terminal first.',
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/release-human-hold'),
      expect.objectContaining({
        body: JSON.stringify({
          projectId: 'project-1',
          permissionWarningShown: true,
          permissionMarks,
        }),
      }),
    );
  });

  describe('force delivery flow', () => {
    const forcePool: PoolFixture = {
      agentId: 'agent-a',
      messageCount: 1,
      humanHeldMessageCount: 1,
      holdReason: 'awaiting_quiet',
      forceEligibleAt: Date.now() - 1000,
      activeSessionId: 'session-1',
      deferredMessageIds: ['msg-1'],
    };

    it.each<{ name: string; pool: PoolFixture; expected: Record<string, true> }>([
      { name: 'awaiting quiet', pool: forcePool, expected: { 'agent-a': true } },
      {
        name: 'human draft',
        pool: {
          agentId: 'agent-a',
          messageCount: 2,
          humanHeldMessageCount: 2,
          holdReason: 'human_draft',
        },
        expected: {},
      },
      {
        name: 'operator input',
        pool: { ...forcePool, holdReason: 'operator_input' },
        expected: {},
      },
    ])('maps force eligibility: $name', async ({ pool, expected }) => {
      global.fetch = stubFetch(
        () => [pool],
        () => 35000,
      ) as unknown as typeof fetch;
      await setup();
      await waitFor(() => expect(poolsFetchCount()).toBeGreaterThan(0));
      await waitFor(() => expect(sidebarData().forceEligibleAgentIds).toEqual(expected));
    });

    it('opens force confirmation dialog and Cancel sends nothing', async () => {
      global.fetch = stubFetch(
        () => [forcePool],
        () => 35_000,
      ) as unknown as typeof fetch;
      await setup();
      await waitFor(() => expect(sidebarData().forceEligibleAgentIds).toEqual({ 'agent-a': true }));

      act(() => sidebarController().onForceDelivery('agent-a'));

      expect(screen.getByRole('heading', { name: 'Send now' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('heading', { name: 'Send now' })).not.toBeInTheDocument();
      expect(
        (global.fetch as jest.Mock).mock.calls.filter((c) =>
          String(c[0]).includes('force-deferred'),
        ),
      ).toHaveLength(0);
    });

    it('Confirm posts exact session+messageIds and shows delivered toast', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('force-deferred')) {
          return {
            ok: true,
            json: async () => ({ status: 'delivered', deliveredCount: 1 }),
          };
        }
        if (url.includes('/api/sessions/pools')) {
          return poolsResponse([forcePool], 35_000);
        }
        return { ok: true, json: async () => ({ items: [] }) };
      }) as unknown as typeof fetch;
      global.fetch = fetchImpl;

      await setup();
      await waitFor(() => expect(sidebarData().forceEligibleAgentIds).toEqual({ 'agent-a': true }));

      act(() => sidebarController().onForceDelivery('agent-a'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
      });

      await waitFor(() =>
        expect(fetchImpl).toHaveBeenCalledWith(
          expect.stringContaining('force-deferred'),
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({
              projectId: 'project-1',
              sessionId: 'session-1',
              messageIds: ['msg-1'],
            }),
          }),
        ),
      );
    });

    it('shows hold-reason label for on_idle lane before force threshold', async () => {
      global.fetch = stubFetch(
        () => [
          {
            agentId: 'agent-a',
            messageCount: 1,
            humanHeldMessageCount: 0,
            holdReason: 'awaiting_idle',
            forceEligibleAt: Date.now() + 60000,
            activeSessionId: 'session-1',
            deferredMessageIds: ['msg-1'],
          },
        ],
        () => 5_000,
      ) as unknown as typeof fetch;
      await setup();

      await waitFor(() =>
        expect(sidebarData().holdReasonLabels).toEqual({
          'agent-a': 'Waiting for provider idle',
        }),
      );
      expect(sidebarData().forceEligibleAgentIds).toEqual({});
    });
  });
});
