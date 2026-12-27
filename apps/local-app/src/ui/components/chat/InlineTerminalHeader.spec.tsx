import React from 'react';
import { axe } from 'jest-axe';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InlineTerminalHeader } from './InlineTerminalHeader';
import { agentSessionTreeKey, renameSession } from '@/ui/lib/sessions';

jest.mock('@/ui/lib/sessions', () => ({
  ...jest.requireActual('@/ui/lib/sessions'),
  renameSession: jest.fn(),
}));

jest.mock('@/ui/components/session-reader/InlineSessionSummaryChip', () => {
  const actual = jest.requireActual('@/ui/components/session-reader/InlineSessionSummaryChip');
  return {
    ...actual,
    InlineSessionSummaryChip: (props: Record<string, unknown>) => (
      <div data-testid="session-chip" data-active-tab={props.activeTab} />
    ),
  };
});

const defaultProps = {
  onBackToChat: jest.fn(),
};

describe('InlineTerminalHeader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Basic rendering
  // ---------------------------------------------------------------------------

  it('renders static Terminal label when no tab toggle', async () => {
    render(<InlineTerminalHeader {...defaultProps} />);

    expect(screen.getByText('Terminal')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

    {
      expect(screen.getByRole('button', { name: /Back to chat messages/i })).toBeInTheDocument();
    }
    {
      expect(
        screen.queryByRole('button', { name: /Open terminal in window/i }),
      ).not.toBeInTheDocument();
    }
    {
      expect(
        screen.queryByRole('button', { name: /Open custom prompts/i }),
      ).not.toBeInTheDocument();
    }
    {
      expect(screen.queryByTestId('session-chip')).not.toBeInTheDocument();
    }
    {
      expect(screen.queryByRole('button', { name: /Rename session/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Copy session ID/i })).not.toBeInTheDocument();
    }
  });

  it.each(['Coder', null])('renders agent name=%s', (agentName) => {
    render(<InlineTerminalHeader {...defaultProps} agentName={agentName} />);
    if (agentName === null) expect(screen.queryByText('·')).not.toBeInTheDocument();
    else expect(screen.getByText(`· ${agentName}`)).toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Chat toggle
  // ---------------------------------------------------------------------------

  it('hides back-to-chat button when showChatToggle is false', () => {
    render(<InlineTerminalHeader {...defaultProps} showChatToggle={false} />);

    expect(
      screen.queryByRole('button', { name: /Back to chat messages/i }),
    ).not.toBeInTheDocument();
  });

  it('calls onBackToChat when chat button clicked', () => {
    const onBack = jest.fn();
    render(<InlineTerminalHeader {...defaultProps} onBackToChat={onBack} />);

    fireEvent.click(screen.getByRole('button', { name: /Back to chat messages/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Open window button
  // ---------------------------------------------------------------------------

  it('renders open-window button when onOpenWindow provided', () => {
    render(<InlineTerminalHeader {...defaultProps} onOpenWindow={jest.fn()} />);

    expect(screen.getByRole('button', { name: /Open terminal in window/i })).toBeInTheDocument();
  });

  it('renders the prompt button immediately before Window with shortcut metadata', () => {
    render(
      <InlineTerminalHeader {...defaultProps} onOpenPrompts={jest.fn()} onOpenWindow={jest.fn()} />,
    );

    const promptButton = screen.getByRole('button', { name: /Open custom prompts/i });
    const windowButton = screen.getByRole('button', { name: /Open terminal in window/i });
    expect(promptButton).toHaveAttribute('aria-keyshortcuts', 'Alt+Shift+P');
    expect(promptButton.compareDocumentPosition(windowButton)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  // ---------------------------------------------------------------------------
  // Tab toggle (requires hasTranscript + onTabChange)
  // ---------------------------------------------------------------------------

  it('shows tab toggle when hasTranscript and onTabChange provided', () => {
    render(
      <InlineTerminalHeader
        {...defaultProps}
        hasTranscript={true}
        onTabChange={jest.fn()}
        activeTab="terminal"
      />,
    );

    expect(screen.getByRole('tablist', { name: /Terminal panel tabs/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Session' })).toBeInTheDocument();
  });

  it.each([
    { hasTranscript: false, onTabChange: jest.fn() },
    { hasTranscript: true, onTabChange: undefined },
  ])('hides tabs with transcript=$hasTranscript', (props) => {
    render(<InlineTerminalHeader {...defaultProps} {...props} />);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it.each(['terminal', 'session'] as const)('selects %s tab', (activeTab) => {
    render(
      <InlineTerminalHeader
        {...defaultProps}
        hasTranscript
        onTabChange={jest.fn()}
        activeTab={activeTab}
      />,
    );
    expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
      'aria-selected',
      String(activeTab === 'terminal'),
    );
    expect(screen.getByRole('tab', { name: 'Session' })).toHaveAttribute(
      'aria-selected',
      String(activeTab === 'session'),
    );
  });

  it.each(['terminal', 'session'] as const)('routes %s tab click', (tab) => {
    const onTabChange = jest.fn();
    render(
      <InlineTerminalHeader
        {...defaultProps}
        hasTranscript
        onTabChange={onTabChange}
        activeTab={tab === 'terminal' ? 'session' : 'terminal'}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: tab === 'terminal' ? 'Terminal' : 'Session' }));
    expect(onTabChange).toHaveBeenCalledWith(tab);
  });

  // ---------------------------------------------------------------------------
  // Session chip
  // ---------------------------------------------------------------------------

  it('renders session chip when sessionChip prop provided', () => {
    render(
      <InlineTerminalHeader
        {...defaultProps}
        sessionChip={{
          metrics:
            {} as unknown as import('@/modules/session-reader/dtos/unified-session.types').UnifiedMetrics,
          activeTab: 'terminal',
          onSwitchToSession: jest.fn(),
        }}
      />,
    );

    expect(screen.getByTestId('session-chip')).toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Session name/ID chip
  // ---------------------------------------------------------------------------

  const SESSION_ID = '550e8400-e29b-41d4-a716-446655440099';

  function renderWithQueryClient(ui: React.ReactElement) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
  }

  it.each([null, 'My Session'])('renders session name=%s', (sessionName) => {
    renderWithQueryClient(
      <InlineTerminalHeader {...defaultProps} sessionId={SESSION_ID} sessionName={sessionName} />,
    );
    expect(screen.getByRole('button', { name: /Rename session/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy session ID/i })).toBeInTheDocument();
    if (sessionName !== null) expect(screen.getByText(sessionName)).toBeInTheDocument();
  });

  it('enters edit mode on chip click', () => {
    renderWithQueryClient(
      <InlineTerminalHeader
        {...defaultProps}
        sessionId={SESSION_ID}
        sessionName="Test"
        projectId="proj-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Rename session/i }));
    expect(screen.getByRole('textbox', { name: /Session name/i })).toBeInTheDocument();
  });

  it('marks the session tree stale after a rename, so the switcher shows the new name', async () => {
    jest.mocked(renameSession).mockResolvedValue(undefined as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const treeKey = agentSessionTreeKey('agent-1', 'proj-1');
    qc.setQueryData(treeKey, { pages: [], pageParams: [] });
    render(
      <QueryClientProvider client={qc}>
        <InlineTerminalHeader
          {...defaultProps}
          sessionId={SESSION_ID}
          sessionName="Old"
          projectId="proj-1"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Rename session/i }));
    const input = screen.getByRole('textbox', { name: /Session name/i });
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(qc.getQueryState(treeKey)?.isInvalidated).toBe(true));
    expect(renameSession).toHaveBeenCalledWith(SESSION_ID, 'proj-1', 'New', expect.anything());
  });

  it('restores only its own name when a rename fails', async () => {
    let refuse!: () => void;
    jest.mocked(renameSession).mockImplementation(
      () =>
        new Promise((_, reject) => {
          refuse = () => reject(new Error('Rename refused'));
        }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listKey = ['active-sessions', 'proj-1'];
    qc.setQueryData(listKey, [{ id: SESSION_ID, name: 'Old' }]);
    render(
      <QueryClientProvider client={qc}>
        <InlineTerminalHeader
          {...defaultProps}
          sessionId={SESSION_ID}
          sessionName="Old"
          projectId="proj-1"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Rename session/i }));
    const input = screen.getByRole('textbox', { name: /Session name/i });
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(qc.getQueryData(listKey)).toEqual([{ id: SESSION_ID, name: 'New' }]);

    // A launch adds its session while the rename waits for the server.
    const launched = { id: 'launched', name: null };
    qc.setQueryData(listKey, [launched, { id: SESSION_ID, name: 'New' }]);
    await act(async () => refuse());

    expect(qc.getQueryData(listKey)).toEqual([launched, { id: SESSION_ID, name: 'Old' }]);
  });

  it('exits edit mode on Escape', () => {
    renderWithQueryClient(
      <InlineTerminalHeader
        {...defaultProps}
        sessionId={SESSION_ID}
        sessionName="Test"
        projectId="proj-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Rename session/i }));
    const input = screen.getByRole('textbox', { name: /Session name/i });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: /Session name/i })).not.toBeInTheDocument();
  });

  it('truncates long session names at 16 chars', () => {
    renderWithQueryClient(
      <InlineTerminalHeader
        {...defaultProps}
        sessionId={SESSION_ID}
        sessionName="This is a very long session name"
      />,
    );

    const chipButton = screen.getByRole('button', { name: /Rename session/i });
    expect(chipButton.textContent!.length).toBeLessThanOrEqual(17);
  });

  // ---------------------------------------------------------------------------
  // Unlogged-time action and Visible Items ownership
  // ---------------------------------------------------------------------------

  const UNLOGGED_KEY = 'devchain:headerUnloggedTimeVisible';
  const CHIP_KEY = 'devchain:chipVisibleItems';

  function headerRoot(): HTMLElement {
    return document.querySelector('[tabindex="-1"]') as HTMLElement;
  }

  async function openMenu() {
    fireEvent.contextMenu(headerRoot());
    await waitFor(() => {
      expect(screen.getByText('Visible Items')).toBeInTheDocument();
    });
  }

  function renderHeader(unloggedTime?: { minutes: number; onAssign: () => void } | null) {
    return renderWithQueryClient(
      <InlineTerminalHeader
        {...defaultProps}
        agentName="Coder"
        unloggedTime={unloggedTime ?? null}
      />,
    );
  }

  beforeEach(() => {
    window.localStorage.removeItem(UNLOGGED_KEY);
    window.localStorage.removeItem(CHIP_KEY);
  });

  it('shows the unlogged action with icon, amount, exact tooltip, and aria-label', async () => {
    const onAssign = jest.fn();
    renderHeader({ minutes: 90, onAssign });

    const action = screen.getByRole('button', {
      name: /Log unlogged time to an Epic \(1h 30m\)/i,
    });
    expect(action).toHaveTextContent('1h 30m');
    expect(action.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(action.querySelector('svg')).toHaveClass('text-status-warn');

    jest.useFakeTimers();
    try {
      fireEvent.pointerMove(action);
      act(() => {
        jest.advanceTimersByTime(350);
      });
      await waitFor(() => {
        expect(screen.getAllByText('1h 30m not logged to an Epic.').length).toBeGreaterThan(0);
      });
    } finally {
      jest.useRealTimers();
    }

    fireEvent.click(action);
    expect(onAssign).toHaveBeenCalledTimes(1);
  });

  it('hides amounts below ten minutes but keeps the menu checkbox', async () => {
    renderHeader({ minutes: 9, onAssign: jest.fn() });

    expect(
      screen.queryByRole('button', { name: /Log unlogged time to an Epic/i }),
    ).not.toBeInTheDocument();

    await openMenu();
    expect(screen.getByText('Unlogged time')).toBeInTheDocument();
  });

  it('defaults the Unlogged time preference on and persists an opt-out', async () => {
    renderHeader({ minutes: 10, onAssign: jest.fn() });

    expect(
      screen.getByRole('button', { name: /Log unlogged time to an Epic/i }),
    ).toBeInTheDocument();

    await openMenu();
    fireEvent.click(screen.getByText('Unlogged time'));

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Log unlogged time to an Epic/i }),
      ).not.toBeInTheDocument();
    });
    expect(window.localStorage.getItem(UNLOGGED_KEY)).toBe('false');

    // Re-enabling through the same menu restores the action.
    await openMenu();
    fireEvent.click(screen.getByText('Unlogged time'));
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Log unlogged time to an Epic/i }),
      ).toBeInTheDocument();
    });
    expect(window.localStorage.getItem(UNLOGGED_KEY)).toBe('true');
  });

  it.each([
    ['false', false],
    ['{not-json', true],
  ] as const)('restores unlogged-time preference %s', (stored, visible) => {
    window.localStorage.setItem(UNLOGGED_KEY, stored);
    renderHeader({ minutes: 10, onAssign: jest.fn() });
    const action = screen.queryByRole('button', { name: /Log unlogged time to an Epic/i });
    if (visible) expect(action).toBeInTheDocument();
    else expect(action).not.toBeInTheDocument();
  });

  it('omits the Unlogged time checkbox when capability is not declared', async () => {
    renderHeader(null);

    await openMenu();
    expect(screen.queryByText('Unlogged time')).not.toBeInTheDocument();
  });

  it('keeps the menu reachable without metrics, amount, or visible action', async () => {
    renderHeader(null);

    await openMenu();
    expect(screen.getByText('Visible Items')).toBeInTheDocument();
  });

  it('exposes a focusable root through the connected ref', () => {
    const ref = React.createRef<HTMLDivElement>();
    renderWithQueryClient(
      <InlineTerminalHeader {...defaultProps} agentName="Coder" headerRef={ref} />,
    );

    const root = headerRoot();
    expect(root).toBe(ref.current);
    expect(root).toHaveAttribute('tabindex', '-1');

    act_focus(root);
    expect(document.activeElement).toBe(root);
  });

  it('opens the Visible Items menu with Shift+F10 from the root', async () => {
    renderHeader({ minutes: 10, onAssign: jest.fn() });

    fireEvent.keyDown(headerRoot(), { key: 'F10', shiftKey: true });
    await waitFor(() => {
      expect(screen.getByText('Visible Items')).toBeInTheDocument();
    });
  });

  it('stays axe-clean with the unlogged action present', async () => {
    const { container } = renderHeader({ minutes: 10, onAssign: jest.fn() });

    expect(await axe(container)).toHaveNoViolations();
  });
});

function act_focus(element: HTMLElement) {
  element.focus();
}
