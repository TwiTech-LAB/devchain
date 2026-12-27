import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LiveQuestion, QuestionAction } from '@devchain/shared';
import { TerminalWindowsProvider, TerminalWindowsLayer } from '@/ui/terminal-windows';
import { TerminalDock } from '../terminal-dock/TerminalDock';
import { TerminalQuestionsProvider } from './questions/TerminalQuestionsProvider';
import { QuestionButton } from './questions/QuestionOverlay';
import { InlineTerminalPanel } from '../chat/InlineTerminalPanel';
import {
  act,
  cleanup as rtlCleanup,
  createEvent,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createRef } from 'react';
import { Terminal } from '@xterm/xterm';

jest.mock('@xterm/xterm/css/xterm.css', () => ({}), { virtual: true });
const xtermScrollCallbacks: Array<() => void> = [];
const xtermKeyCallbacks: Array<() => void> = [];
const xtermDataCallbacks: Array<(data: string) => void> = [];
const heldXtermWriteCallbacks: Array<() => void> = [];
let holdXtermWriteCallbacks = false;
const BRACKETED_PASTE_ON = '\x1b[?2004h';

jest.mock('@xterm/xterm', () => {
  return {
    Terminal: jest.fn().mockImplementation(function (this: object) {
      let container: HTMLElement | null = null;
      const bufferActive = {
        viewportY: 0,
        baseY: 0,
        cursorY: 0,
        length: 0,
      };

      const terminal = {
        loadAddon: jest.fn(),
        open: jest.fn((el: HTMLElement) => {
          container = el;
          terminal.element = el;
        }),
        write: jest.fn((data: string, cb?: () => void) => {
          // Like xterm, the mock applies a mode sequence and prints nothing for it.
          if (data === BRACKETED_PASTE_ON) terminal.modes.bracketedPasteMode = true;
          else if (container) container.textContent = (container.textContent || '') + data;
          if (cb) {
            if (holdXtermWriteCallbacks) heldXtermWriteCallbacks.push(cb);
            else cb();
          }
        }),
        reset: jest.fn(() => {
          terminal.modes.bracketedPasteMode = false;
          if (container) container.textContent = '';
        }),
        clear: jest.fn(() => {
          if (container) container.textContent = '';
        }),
        dispose: jest.fn(() => {
          container = null;
        }),
        rows: 24,
        cols: 80,
        element: null as HTMLElement | null,
        scrollLines: jest.fn(),
        scrollToBottom: jest.fn(),
        scrollToLine: jest.fn(),
        focus: jest.fn(),
        attachCustomKeyEventHandler: jest.fn(),
        attachCustomWheelEventHandler: jest.fn(),
        onScroll: jest.fn((cb: () => void) => {
          xtermScrollCallbacks.push(cb);
          return { dispose: jest.fn() };
        }),
        onKey: jest.fn((cb: () => void) => {
          xtermKeyCallbacks.push(cb);
          return { dispose: jest.fn() };
        }),
        onData: jest.fn((cb: (data: string) => void) => {
          xtermDataCallbacks.push(cb);
          return { dispose: jest.fn() };
        }),
        input: jest.fn((data: string) => xtermDataCallbacks.at(-1)?.(data)),
        onSelectionChange: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        hasSelection: jest.fn().mockReturnValue(false),
        getSelection: jest.fn().mockReturnValue(''),
        clearSelection: jest.fn(),
        parser: { registerOscHandler: jest.fn() },
        options: { scrollback: 10000 },
        modes: { mouseTrackingMode: 'none', bracketedPasteMode: false },
        buffer: { active: bufferActive },
      };
      return terminal;
    }),
  };
});

import type { Socket } from 'socket.io-client';
import { FitAddon } from '@xterm/addon-fit';

// Socket reference for socket.io-client mock - set per test
let currentAppSocket: Socket | null = null;

jest.mock('socket.io-client', () => ({
  io: () => currentAppSocket,
}));

jest.mock('@/ui/lib/debug', () => ({
  termLog: jest.fn(),
}));
jest.mock('@/ui/hooks/use-toast', () => ({
  toast: jest.fn(),
  useToast: () => ({ toast: jest.requireMock('@/ui/hooks/use-toast').toast }),
}));
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({ selectedProjectId: 'p' }),
}));
jest.mock('@/ui/hooks/useProviderUsage', () => ({ useProviderUsage: () => ({ data: null }) }));

import { ChatTerminal, TerminalPromptInsertError, type ChatTerminalHandle } from './ChatTerminal';
import { _resetThemeCacheForTesting, useTerminalThemeSync } from './hooks/useTerminalThemeSync';
import { DEFAULT_TERMINAL_SCROLLBACK } from '@/common/constants/terminal';
import { HISTORY_REQUEST_COOLDOWN_MS } from './scroll-history-detector';
import { terminalFocusIntent } from './focus-intent';
import { getAppSocket, releaseAppSocket, setAppSocket } from '@/ui/lib/socket';
import { toast } from '@/ui/hooks/use-toast';
import { BackendContext } from '@/ui/lib/backend-context';
import { buildApiUrl, createApiFetch, HOME_BACKEND } from '@/ui/lib/api-transport';

type SocketHandlerMap = Record<string, Set<(...args: unknown[]) => void>>;

interface MockSocket {
  id: string;
  connected: boolean;
  emit: jest.Mock;
  on: jest.Mock;
  off: jest.Mock;
  disconnect: jest.Mock;
  connect: jest.Mock;
  timeout: jest.Mock;
  trigger: (event: string, ...args: unknown[]) => void;
  clearHandlers: () => void;
}

function createMockSocket(): MockSocket {
  const handlers: SocketHandlerMap = {};

  const socket: MockSocket = {
    id: 'socket-test',
    connected: false,
    emit: jest.fn(),
    on: jest.fn(),
    off: jest.fn(),
    disconnect: jest.fn(),
    connect: jest.fn(),
    timeout: jest.fn(),
    trigger(event: string, ...args: unknown[]) {
      handlers[event]?.forEach((handler) => handler(...args));
    },
    clearHandlers() {
      Object.keys(handlers).forEach((key) => delete handlers[key]);
    },
  };
  socket.timeout.mockReturnValue(socket);

  socket.on.mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
    handlers[event] = handlers[event] ?? new Set();
    handlers[event]!.add(handler);
    return socket;
  });

  socket.off.mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
    handlers[event]?.delete(handler);
    return socket;
  });

  return socket;
}

jest.mock('ansi-to-html', () => {
  return jest.fn().mockImplementation(() => ({
    toHtml: jest.fn((input: string) => input),
  }));
});

describe('ChatTerminal', () => {
  beforeAll(() => {
    (global as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = jest
      .fn()
      .mockImplementation(() => ({
        observe: jest.fn(),
        disconnect: jest.fn(),
        unobserve: jest.fn(),
      }));

    // Mock fetch for /api/settings
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ terminal: { inputMode: 'form' } }),
    });
  });

  afterAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global.fetch as any)?.mockRestore?.();
  });

  afterEach(() => {
    // Cleanup in correct order: unmount first, then clear socket
    rtlCleanup();
    if (currentAppSocket) {
      (currentAppSocket as unknown as MockSocket).clearHandlers?.();
    }
    currentAppSocket = null;
    xtermScrollCallbacks.length = 0;
    xtermKeyCallbacks.length = 0;
    xtermDataCallbacks.length = 0;
    heldXtermWriteCallbacks.length = 0;
    holdXtermWriteCallbacks = false;
    _resetThemeCacheForTesting();
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  // Only a mounted dock, layer and terminal can show when a delayed write tears down the wrong viewer.
  describe('live questions', () => {
    const initial: LiveQuestion = {
      projectId: 'p',
      projectName: 'Project',
      trackId: null,
      trackName: 'Main',
      agentId: 'a',
      agentName: 'Coder',
      sessionId: 'session-a',
      requestId: 'request-a',
      runId: 'run-a',
      revision: 1,
      source: 'agent',
      toolUseId: null,
      text: 'Ship?',
      choices: [{ id: 'yes', label: 'Ship' }],
      recommendedChoiceId: 'yes',
      userOnly: false,
      delegated: false,
      actions: ['answer', 'delegate', 'escalate'],
      state: 'open',
      notice: 'none',
      escalation: 'none',
      result: null,
      createdAt: 1,
    };
    const accepted = (
      input: QuestionAction,
      notice: LiveQuestion['notice'] = 'sent',
    ): LiveQuestion => ({
      ...initial,
      state: 'answered',
      revision: 2,
      notice,
      actions: notice === 'failed' ? ['retryNotice'] : [],
      result: { choiceId: 'yes', actionKey: input.actionKey, responder: 'User', text: 'Ship' },
    });
    const refused = { refused: true } as unknown as LiveQuestion;
    const missing = { missing: true } as unknown as LiveQuestion;
    function setup(questions: LiveQuestion[] = [initial], inline = false) {
      const socket = createMockSocket();
      currentAppSocket = socket as unknown as Socket;
      const sessions = questions.map((q) => ({
        id: q.sessionId,
        agentId: q.agentId,
        status: 'running',
      }));
      const api = {
        questions,
        operatorAnswers: undefined as LiveQuestion[] | undefined,
        actions: [] as QuestionAction[],
        list: jest.fn<Promise<LiveQuestion[]>, []>(),
        read: jest.fn<Promise<{ readAt: number }>, []>().mockResolvedValue({ readAt: 123 }),
        bound: jest.fn((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)),
        status: jest.fn<Promise<LiveQuestion>, [requestId: string]>(),
        post: jest.fn<Promise<LiveQuestion>, [QuestionAction]>(),
        reconnect: () => act(() => socket.trigger('connect')),
        setProject: (id: string | null) => rerender(view(id)),
        socket,
      };
      api.list.mockImplementation(async () => api.questions);
      global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        const path = url.split('?')[0];
        let value: unknown;
        if (path.endsWith('/questions'))
          value = { items: await api.list(), operatorAnswers: api.operatorAnswers };
        else if (path.endsWith('/read')) value = await api.read();
        else if (path.endsWith('/action')) {
          const input = JSON.parse(String(init?.body)) as QuestionAction;
          api.actions.push(input);
          value = await api.post(input);
          if (value === refused)
            return { ok: false, status: 409, json: async () => ({ message: 'Question changed.' }) };
        } else if (path.includes('/questions/')) {
          value = await api.status(path.slice(path.lastIndexOf('/') + 1));
          if (value === missing)
            return { ok: false, status: 404, json: async () => ({ message: 'Not found.' }) };
        } else if (path.endsWith('/sessions')) value = sessions;
        else if (path.endsWith('/settings')) value = { terminal: { inputMode: 'form' } };
        else value = { id: 'a', name: 'Coder', projectId: 'p', providerName: 'codex' };
        return { ok: true, json: async () => value };
      }) as jest.Mock;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      const view = (projectId: string | null) => (
        <BackendContext.Provider
          value={{
            activeBackend: HOME_BACKEND,
            activeRemote: null,
            bindings: new Map(),
            ready: true,
            bindingsError: null,
            retry: jest.fn(),
            apiFetch: api.bound,
            buildApiUrl,
          }}
        >
          <QueryClientProvider client={client}>
            <TerminalWindowsProvider>
              <TerminalQuestionsProvider projectId={projectId}>
                {inline && <QuestionButton sessionId="session-a" />}
                {inline && (
                  <InlineTerminalPanel sessionId="session-a" projectId="p" isWindowOpen={false} />
                )}
                <TerminalDock
                  expanded={false}
                  sessions={[]}
                  openSessionIds={[]}
                  activeSessionId={null}
                  onOpenSession={jest.fn()}
                  onSessionTerminated={jest.fn()}
                  onToggle={jest.fn()}
                  onSessionsChange={jest.fn()}
                />
                <TerminalWindowsLayer />
              </TerminalQuestionsProvider>
            </TerminalWindowsProvider>
          </QueryClientProvider>
        </BackendContext.Provider>
      );
      const { rerender } = render(view('p'));
      return api;
    }
    function holdNext<T, Args extends unknown[]>(request: jest.Mock<Promise<T>, Args>) {
      let release!: (value: T) => void;
      request.mockImplementationOnce(
        () =>
          new Promise<T>((resolve) => {
            release = resolve;
          }),
      );
      return (value: T) => release(value);
    }

    const open = async (label = /Coder.*Main.*Needs you/) => {
      fireEvent.click(await screen.findByRole('button', { name: label }));
      return screen.findByRole('button', { name: /Ship.*Recommended/ });
    };
    let originalFetch: typeof global.fetch;
    beforeEach(() => {
      originalFetch = global.fetch;
    });
    afterEach(() => {
      global.fetch = originalFetch;
    });
    const first = { ...initial, userOnly: true, readAt: null };
    const second = { ...first, requestId: 'request-b', text: 'Again?' };
    const third = { ...first, requestId: 'request-c', text: 'Third?' };

    // Component timers can hold focus and the network stable across precise interruption boundaries.
    it('restarts on a dialog, survives polling and retries a failed native read only on redisplay', async () => {
      jest.useFakeTimers();
      const api = setup([{ ...first, source: 'native', actions: [], choices: [] }], true);
      api.read.mockRejectedValueOnce(Error('offline'));
      const advance = async (ms: number) => {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(ms);
        });
      };
      const card = await screen.findByLabelText('Agent question');
      const originalHit = document.elementFromPoint;
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.dataset.state = 'open';
      const focus = (el: HTMLElement) => {
        document.elementFromPoint = () => el;
        el.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
        el.focus();
      };
      try {
        focus(card);
        await advance(650);
        document.body.append(dialog);
        await advance(50);
        dialog.remove();
        await advance(500);
        api.reconnect();
        await advance(490);
        expect(api.read).not.toHaveBeenCalled();
        await advance(60);
        expect(api.read).toHaveBeenCalledTimes(1);
        await advance(3500);
        expect(api.read).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Answer in terminal')).toBeEnabled();
        fireEvent.click(screen.getByLabelText('Dismiss question'));
        fireEvent.click(screen.getByRole('button', { name: /Coder.*Needs you/ }));
        focus(await screen.findByLabelText('Agent question'));
        await advance(1050);
        expect(api.read).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('button', { name: /Coder.*Questions \(1\)/ })).toBeVisible();
        expect(api.actions).toHaveLength(0);
      } finally {
        dialog.remove();
        document.elementFromPoint = originalHit;
      }
    });

    // A background poll and an explicit open share the list but have different focus semantics.
    it('keeps the active choice focused through a phone read until explicit activation', async () => {
      const api = setup([first, second], true);
      const choice = await screen.findByRole('button', { name: /Ship.*Recommended/ });
      choice.focus();
      api.questions = [{ ...first, readAt: 32 }, second];
      api.reconnect();
      const pill = await screen.findByRole('button', { name: /Coder.*Needs you \(1\)/ });
      expect(choice).toHaveFocus();
      expect(screen.getByText(first.text)).toBeVisible();
      fireEvent.click(pill);
      await screen.findByText(second.text);
      expect(screen.getByLabelText('Agent question')).toHaveFocus();
      expect(api.read).not.toHaveBeenCalled();
      expect(api.actions).toHaveLength(0);
    });

    // The mounted provider handles both refetches and the user's next gesture during a slow open.
    it.each(['discuss', 'dismiss', 'next', 'phone'])(
      'respects %s during delayed dock activation',
      async (gesture) => {
        const api = setup([first, second], true);
        await screen.findByText(first.text);
        api.list.mockClear();
        const release = holdNext(api.list);
        fireEvent.click(screen.getByRole('button', { name: /Coder.*Needs you/ }));
        await waitFor(() => expect(api.list).toHaveBeenCalled());
        if (gesture === 'discuss') fireEvent.click(screen.getByText('Discuss in terminal'));
        if (gesture === 'dismiss') fireEvent.click(screen.getByLabelText('Dismiss question'));
        if (gesture === 'next') fireEvent.click(screen.getByLabelText('Next question'));
        await act(async () =>
          release([
            gesture === 'phone' ? { ...first, readAt: 42 } : first,
            { ...second, text: 'Refreshed?' },
          ]),
        );
        if (gesture === 'discuss') {
          await screen.findByRole('button', { name: /Coder.*Needs you \(1\)/ });
          expect(screen.queryByLabelText('Agent question')).toBeNull();
          expect(screen.getByPlaceholderText('Type command...')).toHaveFocus();
        } else {
          await screen.findByText('Refreshed?');
          expect(screen.queryByText(first.text)).toBeNull();
        }
      },
    );

    // Only the real provider/cache exposes races between reads, older action replies and polling.
    it('preserves a confirmed read through an older action reply and list, without advancing', async () => {
      const ordinary = { ...initial, readAt: null };
      const api = setup([ordinary, second], true);
      const finish = holdNext(api.post);
      fireEvent.click(await screen.findByText(/Allow Operator/));
      fireEvent.click(screen.getByText('Discuss in terminal'));
      await screen.findByRole('button', { name: /Coder.*Needs you \(1\)/ });
      const granted: LiveQuestion = {
        ...ordinary,
        revision: 2,
        delegated: true,
        actions: ['answer', 'revoke'],
      };
      api.questions = [granted, second];
      await act(async () => finish(granted));
      await screen.findByText(/Revoke Operator/);
      expect(screen.getByRole('button', { name: /Coder.*Needs you \(1\)/ })).toBeVisible();
      expect(screen.getByText(initial.text)).toBeVisible();
      expect(api.read).toHaveBeenCalledTimes(1);
      expect(api.actions).toHaveLength(1);
    });

    it('merges a late read into the current revision only while the same request remains open', async () => {
      const api = setup([first], true);
      const finish = holdNext(api.read);
      fireEvent.click(await screen.findByText('Discuss in terminal'));
      expect(api.bound).toHaveBeenCalledWith(
        '/api/projects/p/questions/request-a/read',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ sessionId: first.sessionId, runId: first.runId }),
        }),
      );
      api.questions = [{ ...first, revision: 2, text: 'Revised?' }];
      api.reconnect();
      await screen.findByText('Revised?');
      await act(async () => finish({ readAt: 50 }));
      await screen.findByRole('button', { name: /Coder.*Questions \(1\)/ });
      expect(screen.getByText('Revised?')).toBeVisible();
      api.questions = [{ ...first, runId: 'replacement', text: 'Replacement?' }];
      api.reconnect();
      await screen.findByText('Replacement?');
      const finishReplacement = holdNext(api.read);
      fireEvent.click(screen.getByText('Discuss in terminal'));
      api.questions = [];
      api.reconnect();
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /Coder.*Needs you/ })).toBeNull(),
      );
      await act(async () => finishReplacement({ readAt: 51 }));
      expect(screen.queryByRole('button', { name: /Coder.*Questions/ })).toBeNull();
      expect(screen.queryByLabelText('Agent question')).toBeNull();
    });

    it.each(['fresh', 'draft', 'restored', 'remote', 'replacement', 'reopened', 'inline', 'away'])(
      'preserves all but a fresh untouched local popup (%s)',
      async (scenario) => {
        const api = setup([initial], scenario === 'inline');
        const finish = holdNext(api.post);
        if (scenario === 'inline') await screen.findByPlaceholderText('Type command...');
        let choice = await open();
        if (scenario === 'restored') {
          fireEvent.click(screen.getByLabelText('Minimize window'));
          choice = await open();
        }
        const area = await screen.findByPlaceholderText('Type command...');
        act(() =>
          api.socket.trigger('message', {
            topic: 'terminal/session-a',
            type: 'subscribed',
            payload: { sessionId: 'session-a', terminalLifetimeId: 'run-a' },
          }),
        );
        fireEvent.click(choice);
        expect(choice).toBeDisabled();
        expect(api.actions).toEqual([
          {
            sessionId: 'session-a',
            runId: 'run-a',
            revision: 1,
            actionKey: expect.any(String),
            action: 'answer',
            choiceId: 'yes',
          },
        ]);
        if (scenario === 'draft') fireEvent.input(area, { target: { value: 'unsent' } });
        if (scenario === 'reopened') {
          fireEvent.click(screen.getByLabelText('Close window'));
          await open();
        }
        const result = accepted(api.actions[0]);
        if (scenario === 'remote') result.result!.actionKey = 'other-client';
        api.questions =
          scenario === 'replacement' ? [{ ...initial, runId: 'new-run', text: 'New run' }] : [];
        if (scenario === 'replacement') {
          api.reconnect();
          await screen.findByText('New run');
        }
        if (scenario === 'away') {
          api.setProject(null);
          await waitFor(() => expect(screen.queryByText('Ship?')).toBeNull());
        }
        await act(async () => finish(result));
        if (scenario === 'remote') await screen.findByText('Already answered');
        else await waitFor(() => expect(screen.queryByText('Ship?')).toBeNull());
        if (scenario === 'fresh')
          expect(screen.queryByPlaceholderText('Type command...')).toBeNull();
        else if (scenario === 'reopened')
          expect(await screen.findByPlaceholderText('Type command...')).not.toBe(area);
        else expect(screen.getByPlaceholderText('Type command...')).toBe(area);
        if (scenario === 'draft') expect(area).toHaveValue('unsent');
        if (scenario === 'replacement') expect(screen.getByText('New run')).toBeVisible();
      },
    );
    it('keeps the second question selected through delegation, revocation and escalation', async () => {
      const earlier: LiveQuestion = {
        ...initial,
        requestId: 'earlier',
        text: 'Any constraints?',
        choices: [],
        recommendedChoiceId: null,
        createdAt: 0,
      };
      const api = setup([earlier, initial], true);
      await screen.findByText(earlier.text);
      fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
      const area = await screen.findByPlaceholderText('Type command...');
      api.post.mockImplementation(async ({ action, revision }) => {
        const q: LiveQuestion = {
          ...initial,
          revision: revision + 1,
          delegated: action === 'delegate',
          escalation: action === 'escalate' ? 'sent' : 'none',
          actions: ['answer', action === 'delegate' ? 'revoke' : 'delegate'],
        };
        if (action !== 'escalate') q.actions.push('escalate');
        api.questions = [earlier, q];
        return q;
      });
      for (const name of [/Allow Operator/, /Revoke Operator/, /Escalate to Project Owner/]) {
        fireEvent.click(await screen.findByRole('button', { name }));
        await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull());
        expect(screen.getByText(initial.text)).toBeVisible();
      }
      await screen.findByText('Sent to Project Owner');
      expect(screen.queryByRole('button', { name: /Escalate/ })).toBeNull();
      expect(api.actions.map(({ action, revision }) => [action, revision])).toEqual([
        ['delegate', 1],
        ['revoke', 2],
        ['escalate', 3],
      ]);
      expect(screen.getByPlaceholderText('Type command...')).toBe(area);
      expect(screen.getByRole('button', { name: /Ship.*Recommended/ })).toBeEnabled();
    });
    it('rechecks the original revision on manual retry and accepts no other client’s decision as local', async () => {
      const api = setup();
      api.post.mockRejectedValueOnce(Error('lost'));
      fireEvent.click(await open());
      const retry = await screen.findByRole('button', { name: 'Retry' });
      const area = screen.getByPlaceholderText('Type command...');
      api.questions = [];
      api.status.mockResolvedValue(accepted({ ...api.actions[0], actionKey: 'elsewhere' }));
      fireEvent.click(retry);
      await screen.findByText('Already answered');
      expect(screen.queryByText('Answer recorded')).toBeNull();
      expect(api.actions).toHaveLength(1);
      expect(screen.getByPlaceholderText('Type command...')).toBe(area);
    });
    const elsewhere = (result: Partial<NonNullable<LiveQuestion['result']>> = {}): LiveQuestion => {
      const decided = accepted({ actionKey: 'elsewhere' } as QuestionAction);
      return {
        ...decided,
        result: { ...decided.result!, ...result },
        ...(result.responder === 'Operator' && {
          operatorAnswer: { reference: 'ABC01234', basis: 'project', at: 1700000000000 },
        }),
      };
    };
    it.each([
      { from: 'another device', result: { choiceId: 'no', text: 'Wait' } },
      {
        from: 'the Operator',
        result: { responder: 'Operator' as const, choiceId: null, text: 'Hold on' },
      },
      { from: 'another device, with the same choice', result: {} },
      { from: 'another device, with a long text', result: { text: 'Wait. '.repeat(1300) + 'End' } },
    ])('shows the recorded answer when the server refuses this one ($from)', async ({ result }) => {
      const api = setup();
      const choice = await open();
      const decided = elsewhere(result);
      api.post.mockImplementationOnce(async () => {
        api.questions = [];
        if (decided.operatorAnswer) api.operatorAnswers = [decided];
        api.status.mockResolvedValue(decided);
        return refused;
      });
      fireEvent.click(choice);

      const card = await screen.findByLabelText('Agent question');
      await waitFor(() => expect(card).not.toBeInTheDocument());
      const closed = screen.getByLabelText('Agent question');
      const messages = within(closed)
        .getAllByRole('status')
        .map((el) => el.textContent);
      expect(messages).toEqual([
        '◆ Already answered',
        ...(decided.operatorAnswer ? [expect.stringContaining('Answered by the operator')] : []),
        `Recorded answer: ${decided.result!.text}`,
      ]);
      expect(within(closed).queryByRole('button', { name: /Ship|Retry/ })).toBeNull();
      expect(api.actions).toHaveLength(1);
      expect(screen.getByPlaceholderText('Type command...')).toBeVisible();

      api.reconnect();
      await waitFor(() => expect(api.list.mock.calls.length).toBeGreaterThan(2));
      expect(closed).toBeVisible();
      fireEvent.click(within(closed).getByLabelText('Dismiss question'));
      api.reconnect();
      expect(screen.queryByLabelText('Agent question')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Already answered' })).toBeNull();
    });
    // The local refusal and the polled receipt represent the same request until dismissal.
    it('shows an operator refusal beside the next question and moves it to history on dismissal', async () => {
      const api = setup([initial, second], true);
      const decided = elsewhere({ responder: 'Operator', choiceId: null, text: 'Hold on' });
      api.post.mockImplementationOnce(async () => {
        api.questions = [second];
        api.operatorAnswers = [decided];
        api.status.mockResolvedValue(decided);
        return refused;
      });
      fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
      expect(await screen.findByText('Recorded answer: Hold on')).toBeVisible();
      expect(screen.getByText('Already answered')).toBeVisible();
      expect(screen.getByText(second.text)).toBeVisible();
      fireEvent.click(screen.getByLabelText('Dismiss message'));
      expect(screen.queryByText('Recorded answer: Hold on')).toBeNull();
      expect(screen.getByText(second.text)).toBeVisible();
      api.questions = [];
      api.reconnect();
      const history = await screen.findByRole('button', { name: 'Operator answer' });
      expect(screen.queryByLabelText('Agent question')).toBeNull();
      fireEvent.click(history);
      expect(screen.getByText('ABC01234')).toBeVisible();
      expect(screen.getByText('Hold on')).toBeVisible();
      expect(screen.queryByText('Already answered')).toBeNull();
    });
    it.each(['withdrawn', 'resolved'] as const)(
      'says that the answer was not used when the question was %s',
      async (state) => {
        const api = setup();
        const choice = await open();
        api.post.mockImplementationOnce(async () => {
          api.questions = [];
          api.status.mockResolvedValue({ ...initial, revision: 2, state, actions: [] });
          return refused;
        });
        fireEvent.click(choice);

        expect(await screen.findByText('Your answer was not used.')).toHaveAttribute(
          'role',
          'status',
        );
        expect(screen.getByText('Question closed')).toBeVisible();
        expect(screen.queryByText(/Recorded answer|Already answered/)).toBeNull();
        expect(api.actions).toHaveLength(1);
      },
    );
    it('claims nothing until the server returns the other decision', async () => {
      const api = setup();
      const choice = await open();
      api.post.mockResolvedValueOnce(refused);
      api.status.mockRejectedValueOnce(Error('offline'));
      fireEvent.click(choice);
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm. Retry');
      expect(screen.queryByText(/Already answered|Question closed/)).toBeNull();

      api.questions = [];
      api.status.mockResolvedValue(elsewhere({ text: 'Wait' }));
      api.reconnect();
      expect(await screen.findByText('Recorded answer: Wait')).toBeVisible();
      expect(api.actions).toHaveLength(1);
    });
    it('does not call an own answer another one after its notice was sent again elsewhere', async () => {
      const api = setup();
      api.post.mockImplementationOnce(async (input) => {
        api.questions = [];
        api.status.mockResolvedValue({ ...accepted(input), revision: 3 });
        throw Error('lost');
      });
      fireEvent.click(await open());
      await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
      expect(api.status).toHaveBeenCalled();
      expect(api.actions).toHaveLength(1);
    });
    const refuseFirst = async (api: ReturnType<typeof setup>) => {
      api.post.mockImplementationOnce(async () => {
        api.questions = api.questions.filter((q) => q.requestId !== initial.requestId);
        api.status.mockResolvedValue(elsewhere({ text: 'Wait' }));
        return refused;
      });
      fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
      await screen.findByText('Recorded answer: Wait');
    };
    const messages = () =>
      within(screen.getByLabelText('Agent question'))
        .getAllByRole('status')
        .map((el) => el.textContent);
    const waitingFirst = ['◆ Needs you (1)', 'Already answeredShip?Recorded answer: Wait'];
    const refusedCard = ['◆ Already answered', 'Recorded answer: Wait'];

    it.each(['already open', 'a later arrival'])(
      'puts the waiting question in front of a refused answer (%s)',
      async (order) => {
        const api = setup(order === 'already open' ? [initial, second] : [initial], true);
        await refuseFirst(api);
        if (order === 'a later arrival') {
          expect(messages()).toEqual(refusedCard);
          api.questions = [second];
          api.reconnect();
        }
        const choice = await screen.findByRole('button', { name: /Ship.*Recommended/ });
        expect(screen.getByText(second.text)).toBeVisible();
        expect(messages()).toEqual(waitingFirst);
        expect(screen.queryByLabelText('Next question')).toBeNull();

        api.post.mockImplementationOnce(async (input) => {
          api.questions = [];
          return { ...accepted(input), requestId: second.requestId };
        });
        fireEvent.click(choice);
        await waitFor(() => expect(messages()).toEqual(refusedCard));
        expect(screen.queryByText(second.text)).toBeNull();
        const sent = (global.fetch as jest.Mock).mock.calls
          .map(([url]) => String(url))
          .filter((url) => url.endsWith('/action'));
        expect(sent).toEqual([
          '/api/projects/p/questions/request-a/action',
          '/api/projects/p/questions/request-b/action',
        ]);
      },
    );
    it('removes only the refusal message and keeps the card in focus', async () => {
      const api = setup([initial, second], true);
      await refuseFirst(api);
      const message = screen.getByText('Recorded answer: Wait');
      api.list.mockClear();
      api.reconnect();
      await waitFor(() => expect(api.list).toHaveBeenCalled());
      expect(message).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('Dismiss message'));
      expect(messages()).toEqual(['◆ Needs you (1)']);
      expect(screen.getByText(second.text)).toBeVisible();
      expect(screen.getByLabelText('Agent question')).toHaveFocus();

      api.questions = [];
      api.reconnect();
      await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
      expect(screen.queryByRole('button', { name: 'Already answered' })).toBeNull();
    });
    it.each(['Dismiss question', 'Discuss in terminal'])(
      'returns to the waiting question and the refusal after %s',
      async (control) => {
        const api = setup([initial, second], true);
        await refuseFirst(api);
        fireEvent.click(screen.getByRole('button', { name: control }));
        expect(screen.queryByText(second.text)).toBeNull();
        if (control === 'Dismiss question') expect(messages()).toEqual(refusedCard);
        // Discuss also requests a read, which changes the count label.
        fireEvent.click(screen.getByRole('button', { name: /^(Needs you|Questions) \(1\)/ }));
        await screen.findByText(second.text);
        expect(messages()).toContain(waitingFirst[1]);

        api.questions = [];
        api.reconnect();
        await waitFor(() => expect(messages()).toEqual(refusedCard));
      },
    );
    it.each([
      { from: 'a new question', arrival: [second, third], left: [second] },
      { from: 'a new revision', arrival: [{ ...second, revision: 2 }], left: [] },
    ])(
      'keeps the refusal in view after Discuss when $from showed it again and then closed',
      async ({ arrival, left }) => {
        const api = setup([initial, second], true);
        await refuseFirst(api);
        fireEvent.click(screen.getByText('Discuss in terminal'));
        expect(screen.queryByLabelText('Agent question')).toBeNull();
        api.questions = arrival;
        api.reconnect();
        await waitFor(() => expect(messages()).toContain(waitingFirst[1]));

        api.questions = left;
        api.reconnect();
        await waitFor(() => expect(messages()).toEqual(refusedCard));
      },
    );
    it.each([
      {
        card: 'another finished card',
        questions: [initial, second, third],
        order: ['c', 'a', 'b'],
      },
      {
        card: 'a read question before an unread one',
        questions: [initial, { ...second, readAt: 5 }, third],
        order: ['b', 'c', 'a'],
      },
    ])('reaches $card from "Answer recorded"', async ({ questions, order }) => {
      const api = setup(questions, true);
      const closed = new Map<string, LiveQuestion>();
      api.status.mockImplementation(async (id) => closed.get(id)!);
      api.post.mockImplementation(async (input) => {
        const [{ requestId, text }, ...others] = api.questions;
        const result = { ...accepted(input, 'failed'), requestId, text };
        closed.set(requestId, result);
        api.questions = others;
        return result;
      });
      const shown = () => screen.getByLabelText('Agent question').dataset.questionCard?.at(-1);
      const answer = async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
        await screen.findByRole('button', { name: 'Retry notification' });
      };
      const attention = () => screen.getByRole('button', { name: /^Needs you \(\d\) →/ });
      await answer();
      if (order.at(-1) === 'b') {
        fireEvent.click(attention());
        await answer();
      }

      const seen = order.map(() => {
        fireEvent.click(screen.queryByLabelText('Next question') ?? attention());
        return shown();
      });
      expect(seen).toEqual(order);
      expect(screen.getByRole('button', { name: 'Retry notification' })).toBeEnabled();
      fireEvent.click(attention());
      expect(shown()).toBe('c');
    });
    it('leads from "Answer recorded" to a question that is already read', async () => {
      const api = setup([initial, { ...second, readAt: 5 }], true);
      api.post.mockImplementationOnce(async (input) => {
        api.questions = api.questions.slice(1);
        const result = accepted(input, 'sending');
        api.status.mockResolvedValue(result);
        return result;
      });
      fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
      await screen.findByText('Answer recorded');
      fireEvent.click(screen.getByRole('button', { name: /^Questions \(1\)/ }));
      expect(screen.getByText(second.text)).toBeVisible();
      expect(screen.getByLabelText('Next question')).toHaveTextContent('1 / 2');
    });
    // Only the provider with its real queries drops the list while the project is not available.
    it.each(['before', 'while'])(
      'keeps a refusal that came %s the project was not available for a moment',
      async (when) => {
        const api = setup([initial, second], true);
        const refuse = holdNext(api.post);
        fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
        await waitFor(() => expect(api.actions).toHaveLength(1));
        const finish = async () => {
          api.questions = [second];
          api.status.mockResolvedValue(elsewhere({ text: 'Wait' }));
          await act(async () => refuse(refused));
        };
        if (when === 'before') {
          await finish();
          await screen.findByText('Recorded answer: Wait');
        }
        api.setProject(null);
        expect(screen.queryByLabelText('Agent question')).toBeNull();
        if (when === 'while') await finish();
        api.setProject('p');
        await waitFor(() => expect(messages()).toEqual(waitingFirst));

        api.post.mockImplementationOnce(async (input) => {
          api.questions = [];
          return { ...accepted(input), requestId: second.requestId };
        });
        fireEvent.click(screen.getByRole('button', { name: /Ship.*Recommended/ }));
        await waitFor(() => expect(messages()).toEqual(refusedCard));
        expect(api.actions).toHaveLength(2);
      },
    );
    it('retries a failed notice once after the project was not available for a moment', async () => {
      const api = setup([initial], true);
      api.post.mockImplementation(async (input) => {
        const result = accepted(input, api.actions.length === 1 ? 'failed' : 'sent');
        api.questions = [];
        api.status.mockResolvedValue(result);
        return result;
      });
      fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
      await screen.findByRole('button', { name: 'Retry notification' });

      api.setProject(null);
      expect(screen.queryByLabelText('Agent question')).toBeNull();
      api.setProject('p');
      fireEvent.click(await screen.findByRole('button', { name: 'Retry notification' }));
      await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
      expect(api.actions.map(({ action }) => action)).toEqual(['answer', 'retryNotice']);
    });
    it('drops the message with the run it belongs to and keeps its label after Discuss', async () => {
      const api = setup([initial, second], true);
      await refuseFirst(api);
      fireEvent.click(screen.getByText('Discuss in terminal'));
      api.questions = [];
      api.reconnect();
      fireEvent.click(await screen.findByRole('button', { name: 'Already answered' }));
      expect(screen.getByText('Recorded answer: Wait')).toBeVisible();

      api.questions = [{ ...initial, runId: 'run-b', text: 'New run' }];
      api.reconnect();
      await screen.findByText('New run');
      expect(screen.queryByText('Recorded answer: Wait')).toBeNull();
      expect(screen.queryByLabelText('Next question')).toBeNull();
    });
    it('keeps focus and the mounted input on the first Escape while giving dialogs priority', async () => {
      const api = setup([initial], true);
      const area = await screen.findByPlaceholderText('Type command...');
      const close = await screen.findByRole('button', { name: 'Dismiss question' });
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.dataset.state = 'open';
      document.body.appendChild(dialog);
      try {
        fireEvent.keyDown(dialog, { key: 'Escape' });
        expect(close).toBeVisible();
      } finally {
        dialog.remove();
      }
      api.socket.emit.mockClear();
      close.focus();
      expect(fireEvent.keyDown(close, { key: 'Escape' })).toBe(false);
      expect(area).toHaveFocus();
      expect(screen.queryByText('Ship?')).toBeNull();
      await open();
      expect(screen.getByPlaceholderText('Type command...')).toBe(area);
      expect(
        api.socket.emit.mock.calls.filter(([name]) =>
          /^terminal:(input|focus|resize|subscribe|unsubscribe)$/.test(name),
        ),
      ).toEqual([]);
    });
    // A disabled or replaced action can leave BODY as the target even when another
    // window is higher in the stack. Only the card that lost focus owns this Escape.
    it('dismisses the inline grant on BODY Escape without touching the focused floating terminal', async () => {
      const other: LiveQuestion = {
        ...initial,
        sessionId: 'session-b',
        agentId: 'b',
        requestId: 'request-b',
        runId: 'run-b',
        text: 'Other prompt',
        trackName: 'Feature',
        source: 'native',
        actions: [],
      };
      const api = setup([initial, other], true);
      const input = await screen.findByPlaceholderText('Type command...');
      fireEvent.click(await screen.findByRole('button', { name: /Coder.*Feature.*Needs you/ }));
      await screen.findByText('Other prompt');
      await waitFor(() =>
        expect(screen.getAllByPlaceholderText('Type command...')).toHaveLength(2),
      );
      const granted: LiveQuestion = {
        ...initial,
        revision: 2,
        delegated: true,
        actions: ['answer', 'revoke'],
      };
      api.post.mockImplementationOnce(async () => {
        api.questions = [granted, other];
        return granted;
      });
      const grant = screen.getByRole('button', { name: /Allow Operator/ });
      grant.focus();
      fireEvent.click(grant);
      await screen.findByRole('button', { name: /Revoke Operator/ });
      expect(document.body).toHaveFocus();
      expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
      expect(screen.queryByText(initial.text)).toBeNull();
      expect(screen.getByText('Other prompt')).toBeVisible();
      expect(input).toHaveFocus();
      expect(api.actions).toHaveLength(1);
    });
    it('advances past a dismissed revision and lets a later native wait interrupt a deliberate selection once', async () => {
      const waiting: LiveQuestion = {
        ...initial,
        requestId: 'native',
        source: 'native',
        actions: [],
        toolUseId: 'first',
        text: 'Native wait',
      };
      const api = setup([initial, waiting], true);
      await screen.findByText(waiting.text);
      fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
      expect(screen.getByText(initial.text)).toBeVisible();
      const replacement = {
        ...waiting,
        requestId: 'native-2',
        toolUseId: 'second',
        text: 'New native wait',
      };
      api.questions = [initial, waiting, replacement];
      api.reconnect();
      await screen.findByText(replacement.text);
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss question' }));
      expect(screen.getByText(initial.text)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss question' }));
      expect(screen.getByText(waiting.text)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss question' }));
      expect(screen.queryByRole('complementary')).toBeNull();
      api.questions = [{ ...initial, revision: 2, text: 'Changed decision' }, waiting, replacement];
      api.reconnect();
      await screen.findByText('Changed decision');
      expect(api.actions).toHaveLength(0);
    });
    it('reconciles a lost confirmation and subsequent notice settlement without replay or minimize', async () => {
      const api = setup();
      api.post.mockImplementationOnce(async () => {
        api.questions = [];
        throw Error('lost');
      });
      api.status.mockRejectedValueOnce(Error('offline'));
      fireEvent.click(await open());
      await waitFor(() => expect(api.status).toHaveBeenCalled());
      const delivered = accepted(api.actions[0], 'sending');
      api.status.mockResolvedValue(delivered);
      api.reconnect();
      await screen.findByText(/Delivery has not been confirmed/);
      api.status.mockResolvedValue({ ...delivered, notice: 'sent' });
      api.reconnect();
      await waitFor(() => expect(screen.queryByText('Ship?')).toBeNull());
      expect(api.actions).toHaveLength(1);
      expect(screen.getByPlaceholderText('Type command...')).toBeVisible();
    });
    // The provider reconciles answered requests separately from the open list and the draft.
    it('recovers a failed notice locally after Discuss and rechecks delivery before each retry', async () => {
      const api = setup([initial, second], true);
      api.operatorAnswers = [
        {
          ...initial,
          requestId: 'older-receipt',
          state: 'answered',
          actions: [],
          notice: 'sent',
          operatorAnswer: { basis: 'project', at: 1700000000000 },
          result: {
            responder: 'Operator',
            actionKey: 'earlier',
            text: 'Previous answer',
            choiceId: null,
          },
        },
      ];
      api.post.mockImplementationOnce(async (input) => {
        const result = accepted(input, 'failed');
        api.questions = [second];
        api.status.mockResolvedValue(result);
        return result;
      });
      fireEvent.click(await screen.findByRole('button', { name: /Ship.*Recommended/ }));
      await screen.findByRole('button', { name: 'Retry notification' });
      fireEvent.click(screen.getByRole('button', { name: /^Needs you \(1\)/ }));
      expect(screen.getByText(second.text)).toBeVisible();
      fireEvent.click(screen.getByText('Discuss in terminal'));
      const input = screen.getByPlaceholderText('Type command...');
      await screen.findByRole('button', { name: /Coder.*Questions \(1\)/ });
      api.questions = [];
      api.reconnect();
      const reopen = await screen.findByRole('button', { name: 'Answer delivery' });
      expect(input).toHaveFocus();
      expect(screen.queryByLabelText('Agent question')).toBeNull();
      expect(screen.queryByRole('button', { name: /Needs you|Questions \(/ })).toBeNull();
      api.list.mockClear();
      fireEvent.click(reopen);
      expect(screen.getByText(initial.text)).toBeVisible();
      expect(api.list).not.toHaveBeenCalled();
      expect(api.actions).toHaveLength(1);

      const failed = { ...accepted(api.actions[0], 'failed'), revision: 3 };
      api.post.mockImplementationOnce(async () => {
        api.status.mockResolvedValue(failed);
        return failed;
      });
      fireEvent.click(screen.getByRole('button', { name: 'Retry notification' }));
      const retry = await screen.findByRole('button', { name: 'Retry notification' });
      expect(api.actions[1]).toEqual({
        action: 'retryNotice',
        revision: 2,
        sessionId: initial.sessionId,
        runId: initial.runId,
        actionKey: expect.not.stringMatching(api.actions[0].actionKey),
      });
      api.status.mockResolvedValue({ ...failed, notice: 'sent', actions: [] });
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
      expect(api.actions).toHaveLength(2);
      expect(screen.queryByRole('button', { name: 'Answer delivery' })).toBeNull();
    });
    it('keeps the other card untouched and switches between the original two handles', async () => {
      const b = {
        ...initial,
        sessionId: 'session-b',
        agentId: 'b',
        requestId: 'request-b',
        trackName: 'Feature',
        text: 'Second?',
      };
      const api = setup([initial, b]);
      await open();
      const a = await screen.findByPlaceholderText('Type command...');
      fireEvent.click(screen.getByRole('button', { name: /Coder.*Feature.*Needs you/ }));
      await screen.findByText('Second?');
      await waitFor(() =>
        expect(screen.getAllByPlaceholderText('Type command...')).toHaveLength(2),
      );
      const second = screen.getAllByPlaceholderText('Type command...').find((el) => el !== a)!;
      fireEvent.pointerDown(second);
      expect(screen.queryByText('Second?')).toBeNull();
      expect(screen.getByText('Ship?')).toBeVisible();
      fireEvent.keyDown(second, { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(a).toHaveFocus());
      fireEvent.keyDown(a, { key: '@', code: 'Digit2', ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(second).toHaveFocus());
      expect(screen.getAllByPlaceholderText('Type command...')).toHaveLength(2);
      expect(api.actions).toHaveLength(0);
    });
    const part = {
      text: 'Where?',
      header: 'Destination',
      multiSelect: false,
      options: [
        { id: 'east', label: 'East (recommended)', description: 'Sunrise' },
        { id: 'west', label: 'West', description: 'Sunset' },
      ],
    };
    const picker: LiveQuestion = {
      ...initial,
      source: 'native',
      provider: 'claude',
      kind: 'question',
      choices: [],
      parts: [part],
      actions: ['answer', 'delegate'],
      recommendedChoiceId: null,
      text: part.text,
    };

    // The mounted card must keep its draft while the write and a second viewer change revisions.
    it.each([initial, picker, { ...picker, provider: 'opencode' }])(
      'reserves and releases $source $provider questions using only advertised actions',
      async (question) => {
        const openQuestion: LiveQuestion = { ...question, actions: ['answer', 'keep', 'delegate'] };
        const api = setup([openQuestion], true);
        api.post.mockImplementation(async (input) => {
          const kept = input.action === 'keep';
          const updated: LiveQuestion = {
            ...openQuestion,
            kept,
            revision: input.revision + 1,
            actions: ['answer', 'delegate', kept ? 'unkeep' : 'keep'],
          };
          api.questions = [updated];
          return updated;
        });
        const keep = await screen.findByText('Keep this for me');
        const native = question.source === 'native';
        if (native)
          fireEvent.change(screen.getByLabelText(/own words/), { target: { value: 'Draft' } });
        fireEvent.click(keep);
        const release = await screen.findByText('Use project default');
        if (native) expect(screen.getByLabelText(/own words/)).toHaveValue('Draft');
        fireEvent.click(release);
        await screen.findByText('Keep this for me');
        expect(api.actions.map(({ action, revision }) => [action, revision])).toEqual([
          ['keep', 1],
          ['unkeep', 2],
        ]);
        api.questions = [
          { ...openQuestion, revision: 4, kept: true, actions: ['answer', 'unkeep', 'delegate'] },
        ];
        api.reconnect();
        await screen.findByText('Use project default');
        if (native) expect(screen.getByLabelText(/own words/)).toHaveValue('Draft');
      },
    );

    it.each([
      initial,
      picker,
      { ...picker, userOnly: true, actions: ['answer', 'keep'] as LiveQuestion['actions'] },
      { ...picker, kind: 'permission' as const, actions: ['keep'] as LiveQuestion['actions'] },
    ])('omits reservation controls for a legacy or ineligible card (case %#)', async (question) => {
      setup([question], true);
      await screen.findByLabelText('Agent question');
      expect(screen.queryByText(/Keep this for me|Use project default/)).toBeNull();
    });

    // A receipt must survive refresh without becoming a waiting decision or hiding the next one.
    it.each([initial, picker])(
      'opens a $source receipt only on request and yields to the next question',
      async (question) => {
        const api = setup([question], true);
        await screen.findByLabelText('Agent question');
        api.questions = [];
        api.operatorAnswers = [
          {
            ...question,
            state: 'answered',
            revision: 2,
            notice: 'sent',
            actions: [],
            operatorAnswer: { basis: 'question', at: 1700000000000 },
            result: {
              responder: 'Operator',
              actionKey: 'action',
              choiceId: null,
              text: 'Go ahead',
            },
          },
        ];
        api.reconnect();
        const show = await screen.findByRole('button', { name: 'Operator answer' });
        expect(screen.queryByLabelText('Agent question')).toBeNull();
        fireEvent.click(show);
        await screen.findByText('Answered by the operator');
        expect(screen.getByText('Access from this question')).toBeVisible();
        expect(screen.getByText('Go ahead')).toBeVisible();
        expect(screen.queryByText(/Delivery has not been confirmed|Answer in terminal/)).toBeNull();
        api.questions = [second];
        api.reconnect();
        await screen.findByText(second.text);
        expect(screen.queryByText('Answered by the operator')).toBeNull();
        api.questions = [];
        api.operatorAnswers = [];
        api.reconnect();
        await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
      },
    );

    // The mounted provider exposes the exact network payload and revision through the real card.
    it('submits four complete parts together, replacing choices with own words and vice versa', async () => {
      const api = setup(
        [
          {
            ...picker,
            parts: [
              part,
              { ...part, text: 'When?', multiSelect: true },
              { ...part, text: 'Why?' },
              { ...part, text: 'Who?' },
            ],
          },
        ],
        true,
      );
      const send = await screen.findByRole('button', { name: 'Send answer' });
      const radios = screen.getAllByRole('radio');
      expect(radios[0]).not.toBeChecked();
      fireEvent.click(radios[1]);
      const boxes = screen.getAllByRole('checkbox');
      boxes.forEach((box) => fireEvent.click(box));
      fireEvent.click(radios[2]);
      const words = screen.getAllByRole('textbox', { name: /own words/ });
      fireEvent.change(words[2], { target: { value: 'My\nreason' } });
      expect(radios[2]).not.toBeChecked();
      fireEvent.change(words[3], { target: { value: '  ' } });
      expect(send).toBeDisabled();
      fireEvent.click(radios[4]);
      expect(words[3]).toHaveValue('');
      expect(send).toBeEnabled();
      holdNext(api.post);
      fireEvent.click(send);
      fireEvent.click(send);
      expect(api.actions).toEqual([
        {
          action: 'answer',
          sessionId: picker.sessionId,
          runId: picker.runId,
          revision: 1,
          actionKey: expect.any(String),
          parts: [
            { choiceIds: ['west'] },
            { choiceIds: ['east', 'west'] },
            { text: 'My\nreason' },
            { choiceIds: ['east'] },
          ],
        },
      ]);
      expect(screen.getByText('Sending…')).toBeVisible();
    });

    // The card and query cache must agree on the payload and on removing a confirmed answer.
    it.each([
      { mode: 'multiple', expected: { choiceIds: ['east', 'west'] } },
      { mode: 'text', expected: { text: 'Own words' } },
    ])(
      'submits one Claude part in $mode mode and closes on confirmation',
      async ({ mode, expected }) => {
        const api = setup([{ ...picker, parts: [{ ...part, multiSelect: true }] }], true);
        api.post.mockImplementation(async (input) => {
          api.questions = [];
          return {
            ...picker,
            state: 'answered',
            notice: 'sent',
            revision: 2,
            actions: [],
            result: {
              actionKey: input.actionKey,
              responder: 'User',
              choiceId: null,
              text: 'Received',
            },
          };
        });
        const send = await screen.findByText('Send answer');
        if (mode === 'multiple')
          screen.getAllByRole('checkbox').forEach((box) => fireEvent.click(box));
        else
          fireEvent.change(screen.getByLabelText(/own words/), { target: { value: 'Own words' } });
        fireEvent.click(send);
        await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
        expect(api.actions).toEqual([
          expect.objectContaining({ action: 'answer', parts: [expected] }),
        ]);
      },
    );

    // The card, submit guard and recovery read must agree even after the POST connection drops.
    it.each(['sent', 'uncertain'] as const)(
      'recovers one OpenCode submission as %s without replay',
      async (notice) => {
        const question: LiveQuestion = { ...picker, provider: 'opencode' };
        const api = setup([question], true);
        api.post.mockRejectedValueOnce(Error('offline'));
        fireEvent.click(await screen.findByRole('radio', { name: /West/ }));
        expect(screen.queryByText(/· Answer in terminal/)).toBeNull();
        expect(screen.getByRole('button', { name: 'Answer in terminal' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
        const check = await screen.findByRole('button', { name: 'Check status' });
        const confirmed = notice === 'sent';
        const result: LiveQuestion = {
          ...question,
          revision: 2,
          actions: [],
          notice,
          state: confirmed ? 'answered' : 'open',
          result: confirmed
            ? {
                responder: 'User',
                choiceId: null,
                text: 'West',
                actionKey: api.actions[0].actionKey,
              }
            : null,
        };
        api.status.mockResolvedValueOnce(result);
        api.questions = confirmed ? [] : [result];
        fireEvent.click(check);
        if (confirmed)
          await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
        else expect(await screen.findByRole('alert')).toHaveTextContent(/may have arrived/);
        expect(api.status).toHaveBeenCalledWith(question.requestId);
        expect(api.actions).toEqual([
          expect.objectContaining({ parts: [{ choiceIds: ['west'] }] }),
        ]);
      },
    );

    it('sends independent selections for two OpenCode parts with identical text', async () => {
      const question: LiveQuestion = {
        ...picker,
        provider: 'opencode',
        parts: [part, { ...part, header: 'Other' }],
      };
      const api = setup([question], true);
      const west = await screen.findAllByRole('radio', { name: /West/ });
      fireEvent.click(west[0]);
      fireEvent.click(screen.getAllByRole('radio', { name: /East/ })[1]);
      const send = screen.getByRole('button', { name: 'Send answer' });
      expect(send).toBeEnabled();
      fireEvent.click(send);
      await waitFor(() =>
        expect(api.actions).toEqual([
          expect.objectContaining({ parts: [{ choiceIds: ['west'] }, { choiceIds: ['east'] }] }),
        ]),
      );
    });

    it.each(['opencode', 'agy', 'copilot'])(
      'keeps %s terminal-only without an answer action',
      async (provider) => {
        setup([{ ...picker, provider, actions: [] }], true);
        expect(await screen.findByRole('button', { name: 'Answer in terminal' })).toBeEnabled();
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.queryByText('Send answer')).toBeNull();
      },
    );

    // A claimed OpenCode picker remains listed briefly while its receipt is pending.
    it('hides both terminal hints while OpenCode is sending and restores them on uncertainty', async () => {
      const sending: LiveQuestion = {
        ...picker,
        provider: 'opencode',
        notice: 'sending',
        actions: [],
      };
      const api = setup([sending], true);
      await screen.findByText('Sending…');
      expect(screen.queryAllByText(/Answer in terminal/)).toHaveLength(0);
      api.questions = [{ ...sending, notice: 'uncertain' }];
      api.reconnect();
      expect(await screen.findByRole('alert')).toHaveTextContent(/may have arrived/);
      expect(screen.getByRole('button', { name: 'Answer in terminal' })).toBeEnabled();
    });

    // OpenCode can accept the competing claim before its database confirms which answer won.
    it('provider race retains a refusal across the OpenCode sending revision', async () => {
      const question = { ...picker, provider: 'opencode' };
      const api = setup([question], true);
      const sending: LiveQuestion = { ...question, revision: 2, notice: 'sending', actions: [] };
      api.post.mockImplementationOnce(async () => {
        api.questions = [sending];
        api.status.mockResolvedValue(sending);
        return refused;
      });
      fireEvent.click(await screen.findByRole('radio', { name: /East/ }));
      fireEvent.click(screen.getByText('Send answer'));
      await waitFor(() => expect(screen.queryByText(/Answer in terminal/)).toBeNull());
      expect(screen.getByText('Sending…')).toBeVisible();
      api.questions = [];
      api.operatorAnswers = [
        {
          ...sending,
          state: 'answered',
          notice: 'sent',
          operatorAnswer: { reference: 'ABC01234', basis: 'project', at: 1700000000000 },
          result: {
            responder: 'Operator',
            actionKey: 'other',
            choiceId: null,
            text: 'West',
            answers: { 'Where?': 'West' },
          },
        },
      ];
      api.reconnect();
      expect(await screen.findByText('Recorded answer: West')).toBeVisible();
      expect(api.status.mock.calls.length).toBeLessThanOrEqual(1);
      expect(api.actions).toHaveLength(1);
    });

    const pendingPicker: LiveQuestion = { ...picker, revision: 2, notice: 'sending', actions: [] };
    function providerReceipt(responder: 'Operator' | 'User' | 'Unknown'): LiveQuestion {
      return {
        ...pendingPicker,
        state: 'answered',
        notice: 'sent',
        result: {
          responder,
          actionKey: responder === 'User' ? 'terminal' : 'other',
          choiceId: null,
          text: 'West',
        },
        ...(responder === 'Operator' && {
          operatorAnswer: { reference: 'ABC01234', basis: 'project', at: 1700000000000 },
        }),
      };
    }
    const sendEast = async () => {
      fireEvent.click(await screen.findByRole('radio', { name: /East/ }));
      fireEvent.click(screen.getByText('Send answer'));
    };

    // The mounted query observer must reconcile successive revisions without another POST.
    it.each(['claude', 'opencode', 'beside'])(
      'keeps a sent picker through uncertainty (%s)',
      async (mode) => {
        const provider = mode === 'opencode' ? 'opencode' : 'claude';
        const api = setup([{ ...picker, provider }], true);
        api.post.mockImplementationOnce(async () => {
          api.questions = [{ ...pendingPicker, provider }];
          return refused;
        });
        await sendEast();
        await waitFor(() => expect(api.list.mock.calls.length).toBeGreaterThan(1));
        await screen.findByText('Sending…');
        api.questions = [{ ...pendingPicker, provider, notice: 'uncertain' }];
        api.reconnect();
        await screen.findByText(/may have arrived/);
        expect(screen.queryByText('Already answered')).toBeNull();
        if (mode === 'beside') {
          fireEvent.click(screen.getByLabelText('Dismiss question'));
          api.questions.push({
            ...picker,
            requestId: 'another',
            parts: [{ ...part, header: 'Another' }],
          });
          api.reconnect();
          await screen.findByText('Another');
          fireEvent.change(screen.getByLabelText(/own words/), {
            target: { value: 'Still typing' },
          });
        }
        api.questions = api.questions.slice(1);
        api.operatorAnswers = [{ ...providerReceipt('Operator'), provider }];
        api.reconnect();
        expect(await screen.findByText('Recorded answer: West')).toBeVisible();
        expect(screen.getByText('Already answered')).toBeVisible();
        if (mode === 'beside')
          expect(screen.getByLabelText(/own words/)).toHaveValue('Still typing');
        expect(api.status).not.toHaveBeenCalled();
        expect(api.actions).toHaveLength(1);
      },
    );

    it.each(['Operator', 'User', 'Unknown'] as const)(
      'settles a sent picker after the log first reports %s',
      async (winner) => {
        const api = setup([picker], true);
        api.status.mockResolvedValue(
          winner === 'Unknown'
            ? providerReceipt('Unknown')
            : { ...pendingPicker, state: 'answered' },
        );
        api.post.mockImplementationOnce(async () => {
          api.questions = [];
          return refused;
        });
        await sendEast();
        await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1));
        if (winner === 'Unknown') await screen.findByText(/cannot tell which one counted/);
        expect(screen.queryByText('Already answered')).toBeNull();
        if (winner === 'User') api.status.mockResolvedValue(providerReceipt('User'));
        else api.operatorAnswers = [providerReceipt('Operator')];
        api.reconnect();
        expect(await screen.findByText('Recorded answer: West')).toBeVisible();
        expect(
          screen.getByText(winner === 'User' ? 'Answered in the terminal' : 'Already answered'),
        ).toBeVisible();
        expect(api.actions).toHaveLength(1);
        expect(api.status).toHaveBeenCalledTimes(winner === 'User' ? 2 : 1);
        expect(toast).not.toHaveBeenCalled();
      },
    );

    it.each(['conflict', 'POST'])(
      'reports a sent picker that closes without a result (%s)',
      async (source) => {
        const api = setup([picker], true);
        const closed: LiveQuestion = { ...pendingPicker, state: 'resolved', notice: 'failed' };
        api.status.mockResolvedValue(closed);
        api.post.mockImplementationOnce(async () => {
          api.questions = [];
          return source === 'POST' ? closed : refused;
        });
        await sendEast();
        await waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'No longer pending. Answer not confirmed.' }),
          ),
        );
        api.reconnect();
        await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
        expect(toast).toHaveBeenCalledTimes(1);
        expect(api.actions).toHaveLength(1);
      },
    );

    describe('a picker that is over', () => {
      const originalHit = document.elementFromPoint;
      const originalRect = HTMLElement.prototype.getBoundingClientRect;
      beforeEach(() => {
        document.elementFromPoint = () => document.querySelector('[data-question-card]')!;
        HTMLElement.prototype.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
      });
      afterEach(() => {
        document.elementFromPoint = originalHit;
        HTMLElement.prototype.getBoundingClientRect = originalRect;
      });
      const refresh = async (api: ReturnType<typeof setup>) => {
        api.list.mockClear();
        api.reconnect();
        await waitFor(() => expect(api.list).toHaveBeenCalled());
        await act(async () => {});
      };

      // The list can show the claim at a newer revision before the POST returns.
      it.each(['Escape', 'own answer'])(
        'stays over after a list with a newer revision (%s)',
        async (end) => {
          const api = setup([picker], true);
          const release = holdNext(api.post);
          await sendEast();
          api.questions = [pendingPicker];
          await refresh(api);
          const { actionKey } = api.actions[0];
          const user = providerReceipt('User');
          api.status.mockResolvedValue(missing);
          await act(async () =>
            release(
              end === 'Escape'
                ? { ...pendingPicker, state: 'resolved', notice: 'failed' }
                : { ...user, result: { ...user.result!, actionKey } },
            ),
          );
          await refresh(api);
          expect(screen.queryByLabelText('Agent question')).toBeNull();
          api.questions = [];
          await refresh(api);
          await refresh(api);
          expect(api.status).not.toHaveBeenCalled();
          expect(toast).toHaveBeenCalledTimes(end === 'Escape' ? 1 : 0);
          expect(api.actions).toHaveLength(1);
        },
      );

      // A restored terminal can have an empty list, so no new run retires the old question.
      it.each(['sent answer', 'Unknown'])(
        'is forgotten when the server no longer knows it (%s)',
        async (kind) => {
          const api = setup([picker], true);
          if (kind === 'Unknown') {
            await screen.findByLabelText('Agent question');
            api.status.mockResolvedValueOnce(providerReceipt('Unknown'));
            api.questions = [];
            await refresh(api);
            await screen.findByText(/cannot tell which one counted/);
          } else {
            api.post.mockImplementationOnce(async () => {
              api.questions = [{ ...pendingPicker, notice: 'uncertain' }];
              return refused;
            });
            await sendEast();
            await screen.findByText(/may have arrived/);
            api.questions = [];
          }
          api.status.mockClear();
          api.status.mockResolvedValue(missing);
          await refresh(api);
          await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
          await refresh(api);
          await refresh(api);
          expect(api.status).toHaveBeenCalledTimes(1);
          expect(toast).not.toHaveBeenCalled();
        },
      );
    });

    // A visible card is the only passive picker allowed to follow a provisional receipt.
    it.each(['Operator', 'User', 'status', 'dismiss'] as const)(
      'replaces a visible Unknown picker with a late %s result',
      async (winner) => {
        const api = setup([picker], true);
        const card = await screen.findByLabelText('Agent question');
        const originalHit = document.elementFromPoint;
        try {
          document.elementFromPoint = () => card;
          card.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
          api.status.mockResolvedValue(providerReceipt('Unknown'));
          api.questions = [];
          api.reconnect();
          await screen.findByText(/cannot tell which one counted/);
          const current = screen.getByLabelText('Agent question');
          document.elementFromPoint = () => current;
          current.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
          if (winner === 'dismiss') {
            fireEvent.click(screen.getByLabelText('Dismiss question'));
            api.list.mockClear();
            api.reconnect();
            await waitFor(() => expect(api.list).toHaveBeenCalled());
            expect(api.status).toHaveBeenCalledTimes(1);
            expect(screen.queryByLabelText('Agent question')).toBeNull();
            return;
          }
          if (winner === 'Operator') api.operatorAnswers = [providerReceipt('Operator')];
          else
            api.status.mockResolvedValue(
              providerReceipt(winner === 'status' ? 'Operator' : 'User'),
            );
          api.reconnect();
          await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
          if (winner !== 'User') {
            const history = await screen.findByRole('button', { name: 'Operator answer' });
            expect(api.status).toHaveBeenCalledTimes(winner === 'status' ? 2 : 1);
            const escape = createEvent.keyDown(document.body, { key: 'Escape' });
            fireEvent(document.body, escape);
            expect(escape.defaultPrevented).toBe(false);
            fireEvent.click(history);
            await screen.findByText('ABC01234');
          } else {
            expect(toast).toHaveBeenCalledTimes(1);
            expect(toast).toHaveBeenCalledWith(
              expect.objectContaining({ title: 'Answered in the terminal' }),
            );
          }
          expect(api.actions).toHaveLength(0);
        } finally {
          document.elementFromPoint = originalHit;
        }
      },
    );

    // A provisional POST may be the only indication that an accepted action is still settling.
    it.each(['own', 'phone', 'terminal'] as const)(
      'settles a successful but uncertain provider POST from the %s',
      async (winner) => {
        const api = setup([picker], true);
        api.post.mockImplementationOnce(async (input) => {
          const uncertain: LiveQuestion = { ...pendingPicker, notice: 'uncertain' };
          api.questions = [uncertain];
          const user = providerReceipt('User');
          api.status.mockResolvedValue({
            ...user,
            result: { ...user.result!, actionKey: winner === 'own' ? input.actionKey : winner },
          });
          return uncertain;
        });
        await sendEast();
        await screen.findByText(/may have arrived/);
        expect(api.status).not.toHaveBeenCalled();
        api.questions = [];
        api.reconnect();
        await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1));
        if (winner === 'own')
          await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
        else
          expect(
            await screen.findByText(
              winner === 'terminal' ? 'Answered in the terminal' : 'Already answered',
            ),
          ).toBeVisible();
        expect(api.actions).toHaveLength(1);
        expect(toast).not.toHaveBeenCalled();
      },
    );

    it('can confirm a sent picker while the POST is still pending and ignores its later uncertainty', async () => {
      const api = setup([picker], true);
      const release = holdNext(api.post);
      await sendEast();
      api.questions = [];
      api.status.mockResolvedValue(providerReceipt('User'));
      api.reconnect();
      await screen.findByText('Answered in the terminal');
      await act(async () => release({ ...pendingPicker, notice: 'uncertain' }));
      expect(screen.getByText('Recorded answer: West')).toBeVisible();
      expect(api.status).toHaveBeenCalledTimes(1);
      expect(api.actions).toHaveLength(1);
    });

    it('keeps the in-flight status read when the provider POST returns a conflict', async () => {
      const api = setup([picker], true);
      const post = holdNext(api.post);
      const read = holdNext(api.status);
      await sendEast();
      api.questions = [];
      api.reconnect();
      await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1));
      await act(async () => post(refused));
      await act(async () => read(providerReceipt('User')));
      expect(await screen.findByText('Answered in the terminal')).toBeVisible();
      expect(api.status).toHaveBeenCalledTimes(1);
      expect(api.actions).toHaveLength(1);
    });

    // Drive the real query interval, including refreshes after the follow-up budget runs out.
    it('stops checking a sent picker after one minute and still accepts operator history', async () => {
      jest.useFakeTimers();
      const api = setup([picker], true);
      api.status.mockResolvedValue({ ...pendingPicker, state: 'answered', notice: 'uncertain' });
      api.post.mockImplementationOnce(async () => {
        api.questions = [];
        return refused;
      });
      await sendEast();
      await screen.findByText(/may have arrived/);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61000);
      });
      const checks = api.status.mock.calls.length;
      expect(checks).toBeGreaterThan(1);
      expect(checks).toBeLessThanOrEqual(21);
      api.reconnect();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6100);
      });
      expect(api.status).toHaveBeenCalledTimes(checks);
      expect(screen.getByText(/may have arrived/)).toBeVisible();
      expect(screen.queryByText('Already answered')).toBeNull();
      api.operatorAnswers = [providerReceipt('Operator')];
      api.reconnect();
      await screen.findByText('Recorded answer: West');
      expect(api.actions).toHaveLength(1);
    });

    it.each(['operator', 'run', 'session'])(
      'discards an old picker read overtaken by a new %s',
      async (change) => {
        const api = setup([picker], true);
        const release = holdNext(api.status);
        api.post.mockImplementationOnce(async () => {
          api.questions = [];
          return refused;
        });
        await sendEast();
        await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1));
        if (change === 'operator') api.operatorAnswers = [providerReceipt('Operator')];
        if (change === 'run') api.questions = [{ ...second, runId: 'new-run' }];
        if (change === 'session')
          act(() =>
            api.socket.trigger('message', {
              topic: 'session/session-a',
              type: 'state_change',
              payload: { status: 'ended' },
            }),
          );
        api.list.mockClear();
        api.reconnect();
        await waitFor(() => expect(api.list).toHaveBeenCalled());
        if (change === 'operator') await screen.findByText('Recorded answer: West');
        if (change === 'run') await screen.findByText(second.text);
        await act(async () => release(providerReceipt('Unknown')));
        expect(screen.queryByText(/cannot tell which one counted/)).toBeNull();
        expect(Boolean(screen.queryByText('Already answered'))).toBe(change === 'operator');
        expect(api.actions).toHaveLength(1);
        expect(toast).not.toHaveBeenCalled();
      },
    );

    // The real query observer, gesture and POST can settle in either order.
    it.each([
      { provider: 'claude', listFirst: false, terminal: false, waiting: false },
      { provider: 'opencode', listFirst: true, terminal: false, waiting: false },
      { provider: 'claude', listFirst: true, terminal: false, waiting: true },
      { provider: 'opencode', listFirst: false, terminal: true, waiting: false },
      { provider: 'claude', listFirst: true, terminal: true, waiting: false },
    ])(
      'provider race $provider listFirst=$listFirst terminal=$terminal waiting=$waiting',
      async ({ provider, listFirst, terminal, waiting }) => {
        const question = { ...picker, provider };
        const api = setup([question], true);
        const winner: LiveQuestion = {
          ...question,
          state: 'answered',
          revision: 2,
          notice: 'sent',
          actions: [],
          result: {
            responder: terminal ? 'User' : 'Operator',
            actionKey: terminal ? 'terminal' : 'other',
            choiceId: null,
            text: 'West',
            answers: { 'Where?': 'West' },
          },
          ...(!terminal && {
            operatorAnswer: { reference: 'ABC01234', basis: 'project' as const, at: 1700000000000 },
          }),
        };
        api.status.mockResolvedValue(winner);
        const release = holdNext(api.post);
        const originalHit = document.elementFromPoint;
        const card = await screen.findByLabelText('Agent question');
        (toast as jest.Mock).mockClear();
        try {
          document.elementFromPoint = () => card;
          card.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
          fireEvent.click(screen.getByRole('radio', { name: /East/ }));
          fireEvent.click(screen.getByText('Send answer'));
          api.questions = waiting ? [second] : [];
          if (!terminal) api.operatorAnswers = [winner];
          if (listFirst) {
            api.reconnect();
            await waitFor(() => expect(screen.queryByText('Sending…')).toBeNull());
          }
          await act(async () => release(refused));
          expect(await screen.findByText('Recorded answer: West')).toBeVisible();
          if (waiting) expect(screen.getByText(second.text)).toBeVisible();
          expect(
            screen.getByText(terminal ? 'Answered in the terminal' : 'Already answered'),
          ).toBeVisible();
          if (!terminal) expect(screen.getByText('ABC01234')).toBeVisible();
          expect(toast).not.toHaveBeenCalled();
          api.list.mockClear();
          api.reconnect();
          await waitFor(() => expect(api.list).toHaveBeenCalled());
          expect(screen.getByText('Recorded answer: West')).toBeVisible();
          fireEvent.click(screen.getByLabelText(waiting ? 'Dismiss message' : 'Dismiss question'));
          expect(screen.queryByText('Recorded answer: West')).toBeNull();
          if (waiting) expect(screen.getByText(second.text)).toBeVisible();
          else if (!terminal) expect(await screen.findByText('Operator answer')).toBeEnabled();
          expect(api.actions).toHaveLength(1);
          expect(api.status.mock.calls.length).toBeLessThanOrEqual(1);
        } finally {
          document.elementFromPoint = originalHit;
        }
      },
    );

    // A lost response must survive a list refresh and allow only a GET for the original question.
    it('checks a lost Claude answer without replay and keeps an uncertain answer terminal-only', async () => {
      const api = setup([picker], true);
      api.post.mockRejectedValueOnce(Error('offline'));
      fireEvent.click(await screen.findByRole('radio', { name: /West/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
      const check = await screen.findByRole('button', { name: 'Check status' });
      expect(api.actions[0]).toMatchObject({ parts: [{ choiceIds: ['west'] }] });
      api.status.mockResolvedValueOnce(picker);
      fireEvent.click(check);
      await screen.findByRole('button', { name: 'Check status' });
      expect(api.status).toHaveBeenCalledWith(picker.requestId);
      const uncertain: LiveQuestion = { ...picker, revision: 2, notice: 'uncertain', actions: [] };
      api.status.mockResolvedValueOnce(uncertain);
      api.questions = [uncertain];
      fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/may have arrived.*terminal/);
      expect(screen.queryByText('Send answer')).toBeNull();
      expect(screen.getByText('Answer in terminal')).toBeEnabled();
      expect(api.actions).toHaveLength(1);
    });

    // A failed request can hide the card's only controls, while the server still has the old rights.
    it.each(['delegate', 'revoke'] as const)(
      'returns the draft and the controls after a %s that never arrived',
      async (action) => {
        const name = action === 'delegate' ? /Allow Operator/ : /Revoke Operator/;
        const question: LiveQuestion = { ...picker, actions: ['answer', action] };
        const api = setup([question], true);
        fireEvent.click(await screen.findByRole('radio', { name: /West/ }));
        api.post.mockRejectedValueOnce(Error('offline'));
        fireEvent.click(screen.getByRole('button', { name }));
        const check = await screen.findByRole('button', { name: 'Check status' });
        expect(screen.queryByRole('button', { name })).toBeNull();
        api.status.mockResolvedValueOnce(question);
        fireEvent.click(check);
        const again = await screen.findByRole('button', { name });
        expect(screen.getByRole('radio', { name: /West/ })).toBeChecked();
        expect(api.actions).toHaveLength(1);
        holdNext(api.post);
        fireEvent.click(again);
        expect(api.actions.map((input) => input.action)).toEqual([action, action]);
        expect(api.actions[1].actionKey).not.toBe(api.actions[0].actionKey);
      },
    );

    // Polls and action responses share the same query cache and replace the mounted revision.
    it('keeps a draft through delegation, clears it on replacement and loses controls with the hook', async () => {
      const parts = [part, { ...part, text: 'Why?' }];
      const api = setup([{ ...picker, parts }], true);
      api.post.mockImplementation(async (input) => {
        const delegated = input.action === 'delegate';
        const updated: LiveQuestion = {
          ...picker,
          parts,
          revision: input.revision + 1,
          delegated,
          actions: ['answer', delegated ? 'revoke' : 'delegate'],
        };
        api.questions = [updated];
        return updated;
      });
      const words = () => screen.getAllByLabelText(/own words/)[1];
      const expectDraft = () => {
        expect(screen.getAllByRole('radio', { name: /West/ })[0]).toBeChecked();
        expect(words()).toHaveValue('Draft');
      };
      fireEvent.click((await screen.findAllByRole('radio', { name: /West/ }))[0]);
      fireEvent.change(words(), { target: { value: 'Draft' } });
      fireEvent.click(screen.getByText(/Allow Operator/));
      const revoke = await screen.findByText(/Revoke Operator/);
      expectDraft();
      fireEvent.click(revoke);
      await screen.findByText(/Allow Operator/);
      expectDraft();
      expect(api.actions.map(({ action, revision }) => [action, revision])).toEqual([
        ['delegate', 1],
        ['revoke', 2],
      ]);
      // Another client changed the delegation. The server refuses the old revision.
      api.post.mockImplementationOnce(async () => {
        api.questions = [{ ...api.questions[0], revision: 4 }];
        return refused;
      });
      fireEvent.click(screen.getByText('Send answer'));
      await waitFor(() => expect(screen.getByText('Send answer')).toBeEnabled());
      expectDraft();
      expect(api.actions).toHaveLength(3);
      holdNext(api.post);
      fireEvent.click(screen.getByText('Send answer'));
      const answer = { parts: [{ choiceIds: ['west'] }, { text: 'Draft' }] };
      expect(api.actions.slice(2)).toEqual([
        expect.objectContaining({ revision: 3, ...answer }),
        expect.objectContaining({ revision: 4, ...answer }),
      ]);
      api.questions = [{ ...picker, requestId: 'next', parts: [{ ...part, header: 'Next' }] }];
      api.reconnect();
      await screen.findByText('Next');
      expect(screen.getByLabelText(/own words/)).toHaveValue('');
      expect(screen.getByText('Send answer')).toBeDisabled();
      fireEvent.click(screen.getByRole('radio', { name: /West/ }));
      api.questions = [
        { ...api.questions[0], revision: 2, actions: [], answerBy: 'terminal', uncertain: true },
      ];
      api.reconnect();
      await screen.findByText(/May still wait/);
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByLabelText(/own words/)).toBeNull();
      expect(screen.queryByText(/Allow Operator/)).toBeNull();
      expect(screen.getByText('Answer in terminal')).toBeEnabled();
      const answerable: LiveQuestion = { ...api.questions[0], revision: 3, actions: ['answer'] };
      api.questions = [answerable];
      api.reconnect();
      expect(await screen.findByRole('radio', { name: /West/ })).not.toBeChecked();
      fireEvent.click(screen.getByRole('radio', { name: /West/ }));
      api.questions = [{ ...answerable, revision: 4, parts: [{ ...part, header: 'Other' }] }];
      api.reconnect();
      await screen.findByText('Other');
      expect(screen.getByRole('radio', { name: /West/ })).not.toBeChecked();
    });

    // The cache subscription sees the visible half-filled card before React unmounts it.
    it.each(['User', 'Unknown'] as const)(
      'checks a vanished picker before attributing a %s receipt',
      async (responder) => {
        const api = setup([picker], true);
        fireEvent.change(await screen.findByLabelText(/own words/), { target: { value: 'Draft' } });
        const card = screen.getByLabelText('Agent question');
        const originalHit = document.elementFromPoint;
        try {
          document.elementFromPoint = () => card;
          card.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
          api.status.mockResolvedValue({
            ...picker,
            state: 'answered',
            notice: 'sent',
            actions: [],
            result: { responder, choiceId: null, text: 'East', actionKey: 'terminal' },
          });
          api.questions = [];
          api.reconnect();
          if (responder === 'Unknown') {
            expect(
              await screen.findByText(
                'Answered. The operator and the terminal chose the same answer. DevChain cannot tell which one counted.',
              ),
            ).toBeVisible();
            expect(screen.getByText('East')).toBeVisible();
            expect(screen.queryByText('Answered by the operator')).toBeNull();
            expect(api.actions).toHaveLength(0);
            return;
          }
          await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Answered in the terminal' }),
          );
          expect(api.actions).toHaveLength(0);
        } finally {
          document.elementFromPoint = originalHit;
        }
      },
    );

    it('shows a read-only Copilot form and reports its disappearance without claiming an answer', async () => {
      const api = setup(
        [
          {
            ...initial,
            source: 'native',
            provider: 'copilot',
            uncertain: true,
            actions: [],
            answerBy: 'terminal',
            parts: [
              {
                text: 'Color',
                multiSelect: true,
                options: [{ id: '1', label: 'Blue', description: 'Sky' }],
              },
              { text: 'Reason', multiSelect: false, options: [] },
            ],
          },
        ],
        true,
      );
      expect(await screen.findByText('Blue — Sky')).toBeVisible();
      expect(screen.getByText('Reason')).toBeVisible();
      expect(screen.queryByRole('button', { name: /Blue/ })).toBeNull();
      expect(screen.getByText(/May still wait/)).toBeVisible();
      const card = screen.getByLabelText('Agent question');
      const originalHit = document.elementFromPoint;
      const toast = jest.requireMock('@/ui/hooks/use-toast').toast as jest.Mock;
      toast.mockClear();
      try {
        document.elementFromPoint = () => card;
        card.getBoundingClientRect = () => new DOMRect(10, 10, 250, 100);
        api.questions = [];
        api.reconnect();
        await waitFor(() => expect(screen.queryByLabelText('Agent question')).toBeNull());
        expect(toast).toHaveBeenCalledTimes(1);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'No longer pending. Answer not confirmed.' }),
        );
      } finally {
        document.elementFromPoint = originalHit;
      }
      expect(api.actions).toHaveLength(0);
    });

    it('does not notify for permission prompts outside the visible card', async () => {
      const permissions = Array.from(
        { length: 5 },
        (_, index): LiveQuestion => ({
          ...initial,
          source: 'native',
          provider: 'copilot',
          kind: 'permission',
          requestId: 'permission-' + index,
          actions: [],
          text: 'Permission ' + index,
        }),
      );
      const api = setup(permissions, true);
      await screen.findByText('Permission 4');
      const toast = jest.requireMock('@/ui/hooks/use-toast').toast as jest.Mock;
      toast.mockClear();
      api.questions = [initial];
      api.reconnect();
      await screen.findByText(initial.text);
      expect(toast).not.toHaveBeenCalled();
    });

    it('shows each permission prompt beside a question of the same agent', async () => {
      const permission: LiveQuestion = {
        ...initial,
        requestId: 'permission',
        source: 'native',
        kind: 'permission',
        subagent: { id: 'sub-1', type: 'Explore' },
        text: 'Bash waits for your approval in the terminal (sub-agent Explore)',
        choices: [],
        recommendedChoiceId: null,
        userOnly: true,
        actions: [],
        uncertain: true,
        answerBy: 'terminal',
        createdAt: Date.now() - 3 * 60_000,
      };
      setup([initial, permission], true);
      expect(await screen.findByText(permission.text)).toBeInTheDocument();
      expect(screen.getByText('May still wait · 3m old')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Answer in terminal' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: /Ship|Operator|Owner/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
      expect(await screen.findByRole('button', { name: /Ship/ })).toBeEnabled();
      expect(screen.queryByText(/May still wait/)).toBeNull();
    });
    it.each(['native', 'personal'])(
      'never offers escalation or delegation for %s decisions',
      async (kind) => {
        const native = kind === 'native';
        const api = setup(
          [{ ...initial, source: native ? 'native' : 'agent', userOnly: true }],
          true,
        );
        await screen.findByText('Ship?');
        expect(screen.queryByRole('button', { name: /Project Owner|Operator/ })).toBeNull();
        expect(Boolean(screen.queryByText('Only you can answer'))).toBe(!native);
        if (native) expect(screen.queryByRole('button', { name: /Ship/ })).toBeNull();
        fireEvent.click(
          screen.getByRole('button', {
            name: native ? 'Answer in terminal' : 'Discuss in terminal',
          }),
        );
        expect(await screen.findByPlaceholderText('Type command...')).toHaveFocus();
        expect(api.read).not.toHaveBeenCalled();
        expect(api.actions).toHaveLength(0);
      },
    );
  });

  const renderTerminal = async (
    useFakeTimers = false,
    terminalHandleRef?: React.RefObject<ChatTerminalHandle>,
    projectId?: string,
  ) => {
    const socket = createMockSocket();
    currentAppSocket = socket as unknown as Socket;

    const utils = render(
      <ChatTerminal ref={terminalHandleRef} sessionId="chat-session" projectId={projectId} />,
    );

    // jsdom reports offsetParent === null for every element (no layout engine), which the
    // visibility-aware scroll guard would read as "hidden" and suppress all history requests.
    // Mark the terminal container visible BEFORE the 100ms poll first ticks so these tests
    // exercise the on-screen path (the terminal is genuinely visible in these scenarios).
    const terminalContainer = utils
      .getByRole('region')
      .querySelector('div.overflow-auto') as HTMLElement | null;
    if (terminalContainer) {
      Object.defineProperty(terminalContainer, 'offsetParent', {
        configurable: true,
        get: () => document.body,
      });
    }

    const readyFit = !useFakeTimers ? jest.spyOn(FitAddon.prototype, 'fit') : null;

    // Wait for settings fetch and effects to register
    if (useFakeTimers) {
      // With fake timers, run all pending timers
      await act(async () => {
        jest.runAllTimers();
      });
    } else {
      await act(async () => {
        await Promise.resolve();
      });
    }

    if (readyFit) {
      try {
        await waitFor(() => expect(readyFit).toHaveBeenCalled());
      } finally {
        readyFit.mockRestore();
      }
    }

    socket.connected = true;
    await act(async () => {
      socket.trigger('connect');
    });

    if (!useFakeTimers) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    const region = utils.getByRole('region');
    const viewport = (region.querySelector('[data-radix-scroll-area-viewport]') ??
      region.querySelector('div.overflow-auto')) as HTMLElement;
    const history = viewport;

    Object.defineProperty(viewport, 'scrollHeight', {
      configurable: true,
      value: 100,
    });

    Object.defineProperty(viewport, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 100,
    });

    return { socket, history, viewport, utils };
  };

  const formTextInput = (data: string, sessionId = 'chat-session') => [
    'terminal:input',
    { kind: 'form-text', sessionId, requestId: expect.any(String), data },
    expect.any(Function),
  ];

  const resolveInputMode = (inputMode: 'form' | 'tty') => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ terminal: { inputMode } }),
    });
  };

  const resubscribeWithoutAuthorityUpdate = async (socket: MockSocket) => {
    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'subscribed',
        payload: { currentSequence: 0 },
      });
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'focus_changed',
        payload: { clientId: 'socket-test' },
      });
      socket.trigger('disconnect');
      socket.trigger('connect');
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'subscribed',
        payload: { currentSequence: 0 },
      });
    });
  };

  // UI jsdom is the cheapest reliable layer for the settings promise-to-hook construction seam.
  it('stores the Ctrl+C setting before inputMode unlocks one terminal construction', async () => {
    let resolveSettings: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        }),
    });
    const socket = createMockSocket();
    currentAppSocket = socket as unknown as Socket;

    const view = render(<ChatTerminal sessionId="settings-session" />);
    expect(Terminal).not.toHaveBeenCalled();
    await waitFor(() => expect(resolveSettings).toBeDefined());

    await act(async () => {
      resolveSettings?.({
        terminal: { inputMode: 'tty', suppressCtrlCWithSelection: false },
      });
    });

    await waitFor(() => expect(Terminal).toHaveBeenCalledTimes(1));
    const terminal = (Terminal as unknown as jest.Mock).mock.results[0]?.value as {
      attachCustomKeyEventHandler: jest.Mock;
      hasSelection: jest.Mock;
    };
    terminal.hasSelection.mockReturnValue(true);
    const handler = terminal.attachCustomKeyEventHandler.mock.calls[0]?.[0] as (
      event: KeyboardEvent,
    ) => boolean;
    const event = {
      type: 'keydown',
      key: 'c',
      keyCode: 67,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault: jest.fn(),
    } as unknown as KeyboardEvent;

    expect(handler(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(Terminal).toHaveBeenCalledTimes(1);
    view.rerender(<ChatTerminal sessionId="settings-session" />);
    expect(Terminal).toHaveBeenCalledTimes(1);
  });

  it.each(['project', 'home'] as const)(
    'routes form clipboard files only for the agent terminal on the %s socket',
    async (socketTarget) => {
      const socket = createMockSocket();
      currentAppSocket = socket as unknown as Socket;
      const onClipboardImagePaste = jest.fn();
      const view = render(
        <ChatTerminal
          sessionId="form-clipboard"
          socket={socketTarget}
          onClipboardImagePaste={onClipboardImagePaste}
        />,
      );
      const textarea = await view.findByRole('textbox');
      const file = new File([], 'screenshot');
      const header = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      jest.spyOn(file, 'slice').mockReturnValue(
        Object.assign(new Blob(), {
          arrayBuffer: async () => header.buffer,
        }),
      );

      const clipboardData = { files: [file], getData: () => 'text fallback' };
      const allowed = fireEvent.paste(textarea, { clipboardData });
      if (socketTarget === 'project') {
        expect(allowed).toBe(false);
        expect(onClipboardImagePaste).toHaveBeenCalledTimes(1);
        const [paste] = onClipboardImagePaste.mock.calls[0];
        expect(paste).toMatchObject({ inputMode: 'form', browserFileCount: 1 });
        await expect(paste.readResult).resolves.toMatchObject({
          images: [{ file, mimeType: 'image/png' }],
        });

        const terminal = (Terminal as unknown as jest.Mock).mock.results[0]?.value;
        const keyHandler = terminal.attachCustomKeyEventHandler.mock.calls[0][0];
        const ctrlV = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true });
        expect(keyHandler(ctrlV)).toBe(false);
        expect(ctrlV.defaultPrevented).toBe(false);
        expect(fireEvent.paste(terminal.element, { clipboardData })).toBe(false);
        expect(onClipboardImagePaste).toHaveBeenCalledTimes(2);
      } else {
        expect(allowed).toBe(true);
        expect(onClipboardImagePaste).not.toHaveBeenCalled();
      }
      expect(socket.emit).not.toHaveBeenCalledWith('terminal:input', expect.anything());
    },
  );

  it('reports the browser count for unsupported and unreadable clipboard files', async () => {
    const { utils } = await renderTerminal();
    const textarea = utils.getByRole('textbox');
    const file = new File(['not an image'], 'paste.txt');
    jest
      .spyOn(file, 'slice')
      .mockReturnValue(
        Object.assign(new Blob(), { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
      );
    const items = [
      { kind: 'file', getAsFile: () => file },
      { kind: 'file', getAsFile: () => null },
    ];

    expect(fireEvent.paste(textarea, { clipboardData: { files: [file], items } })).toBe(false);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: 'Clipboard files could not all be attached',
        description:
          'The browser supplied 2 files. Unsupported format (1). Use PNG or JPEG. Could not read 1 file.',
        variant: 'destructive',
      }),
    );
  });

  it('returns the fallback main-socket refcount to baseline across mount cycles', () => {
    const socket = createMockSocket();
    currentAppSocket = socket as unknown as Socket;
    setAppSocket(currentAppSocket);

    for (let cycle = 0; cycle < 5; cycle += 1) {
      const view = render(<ChatTerminal sessionId={`fallback-${cycle}`} />);
      view.unmount();
    }

    releaseAppSocket('home');
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'unsubscribes exactly once from a live shared socket on unmount with acknowledgement %s',
    async (acknowledged) => {
      const { socket, utils } = await renderTerminal();
      getAppSocket(HOME_BACKEND);
      try {
        expect(socket.emit).toHaveBeenCalledWith(
          'terminal:subscribe',
          expect.objectContaining({ sessionId: 'chat-session' }),
        );
        if (acknowledged) {
          act(() => {
            socket.trigger('message', {
              topic: 'terminal/chat-session',
              type: 'subscribed',
              payload: { currentSequence: 0 },
            });
          });
        }
        utils.unmount();
        expect(
          socket.emit.mock.calls.filter(([event]) => event === 'terminal:unsubscribe'),
        ).toEqual([['terminal:unsubscribe', { sessionId: 'chat-session' }]]);
        expect(socket.disconnect).not.toHaveBeenCalled();
      } finally {
        releaseAppSocket(HOME_BACKEND);
      }
    },
  );

  it('unsubscribes the previous session before attaching the new session', async () => {
    const { socket, utils } = await renderTerminal();
    socket.emit.mockClear();

    utils.rerender(<ChatTerminal sessionId="next-session" />);

    await waitFor(() => {
      expect(
        socket.emit.mock.calls.filter(
          ([event]) => event === 'terminal:subscribe' || event === 'terminal:unsubscribe',
        ),
      ).toEqual([
        ['terminal:unsubscribe', { sessionId: 'chat-session' }],
        ['terminal:subscribe', expect.objectContaining({ sessionId: 'next-session' })],
      ]);
    });
  });

  it('leaves a closed socket without sending an unsubscribe', async () => {
    const { socket, utils } = await renderTerminal();
    act(() => {
      socket.connected = false;
      socket.trigger('disconnect');
    });

    utils.unmount();

    expect(socket.emit).not.toHaveBeenCalledWith('terminal:unsubscribe', expect.anything());
  });

  it('seeds the replacement view when it opens the same session on the shared socket', async () => {
    const { socket, utils } = await renderTerminal();
    getAppSocket(HOME_BACKEND);
    try {
      utils.unmount();
      const replacement = render(<ChatTerminal sessionId="chat-session" />);
      await waitFor(() => {
        expect(
          socket.emit.mock.calls.filter(
            ([event]) => event === 'terminal:subscribe' || event === 'terminal:unsubscribe',
          ),
        ).toEqual([
          ['terminal:subscribe', expect.objectContaining({ sessionId: 'chat-session' })],
          ['terminal:unsubscribe', { sessionId: 'chat-session' }],
          ['terminal:subscribe', expect.objectContaining({ sessionId: 'chat-session' })],
        ]);
      });

      act(() => {
        socket.trigger('message', {
          topic: 'terminal/chat-session',
          type: 'subscribed',
          payload: { currentSequence: 0, sequenceEpoch: 'epoch-A', replayStatus: 'seed' },
        });
        socket.trigger('message', {
          topic: 'terminal/chat-session',
          type: 'seed_ansi',
          payload: { chunk: 0, totalChunks: 1, data: 'replacement seed' },
        });
      });

      expect(socket.emit).toHaveBeenCalledWith('terminal:theme', expect.anything());
      expect(await replacement.findByText('replacement seed')).toBeInTheDocument();
      await waitFor(() => {
        expect(socket.emit).toHaveBeenCalledWith('terminal:restore_viewport_modes', {
          sessionId: 'chat-session',
        });
      });
      replacement.unmount();
    } finally {
      releaseAppSocket(HOME_BACKEND);
    }
  });

  it('assembles seed chunks and writes content (unified seed_ansi contract)', async () => {
    const { socket, history } = await renderTerminal();
    const { termLog } = jest.requireMock('@/ui/lib/debug');

    const seedEnvelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    await act(async () => {
      socket.trigger('message', {
        ...seedEnvelope,
        type: 'seed_ansi',
        payload: { chunk: 0, totalChunks: 2, data: 'A' },
      });
    });
    expect(history.innerHTML).toBe('');

    await act(async () => {
      socket.trigger('message', {
        ...seedEnvelope,
        type: 'data',
        payload: { data: 'C', sequence: 1 },
      });
    });
    expect(history.innerHTML).toBe('');

    await act(async () => {
      socket.trigger('message', {
        ...seedEnvelope,
        type: 'seed_ansi',
        payload: {
          chunk: 1,
          totalChunks: 2,
          data: 'B',
          totalLines: 10,
          viewportStart: 5,
          hasHistory: true,
        },
      });
    });

    // Unified seed_ansi: seed content is written directly to xterm.
    await waitFor(() => {
      expect(history.innerHTML).toBe('ABC');
    });

    // Verify that snapshot has-more is resolved from the server's per-snapshot hasHistory:true
    (termLog as jest.Mock).mock.calls.filter(
      (c) => c[0] === 'seed_hasHistory_resolved' && c[1]?.snapshotHasMore === true,
    );

    // Post-seed (onSeedReady), the client requests a server-gated viewport-mode restore so a
    // seeded (re)connect into a full-screen TUI re-emits alt-screen + mouse modes.
    await waitFor(() => {
      expect(socket.emit).toHaveBeenCalledWith('terminal:restore_viewport_modes', {
        sessionId: 'chat-session',
      });
    });

    // The seed resets the xterm, which turns bracketed paste off. The reset turns it on again,
    // so pastes reach the provider as bracketed pastes.
    await waitFor(() => {
      expect(history.textContent).toBe('ABC');
    });
    expect(jest.mocked(Terminal).mock.results.at(-1)?.value.modes.bracketedPasteMode).toBe(true);
  });

  it.each([
    ['seed', 'form'],
    ['covered', 'tty'],
  ] as const)(
    'claims after a gesture before mount on a %s acknowledgement in %s mode',
    async (replayStatus, inputMode) => {
      resolveInputMode(inputMode);
      const recent = jest.spyOn(terminalFocusIntent, 'recent').mockReturnValue({ time: 0 });
      try {
        const { socket } = await renderTerminal();
        expect(socket.emit).not.toHaveBeenCalledWith('terminal:focus', expect.anything());
        act(() => {
          socket.trigger('message', {
            topic: 'terminal/chat-session',
            ts: new Date().toISOString(),
            type: 'subscribed',
            payload: { sequenceEpoch: 'epoch-A', replayStatus },
          });
        });
        expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:focus')).toEqual([
          ['terminal:focus', { sessionId: 'chat-session' }],
        ]);
      } finally {
        recent.mockRestore();
      }
    },
  );

  it('reports the post-seed fit and claims before requesting viewport mode restoration', async () => {
    const { socket } = await renderTerminal();
    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };
    act(() => {
      socket.trigger('message', {
        ...envelope,
        type: 'subscribed',
        payload: { sequenceEpoch: 'epoch-A', replayStatus: 'seed' },
      });
    });
    Object.assign(jest.mocked(Terminal).mock.results.at(-1)?.value, { cols: 89, rows: 28 });
    const recent = jest.spyOn(terminalFocusIntent, 'recent').mockReturnValue({ time: 0 });
    socket.emit.mockClear();
    try {
      act(() => {
        socket.trigger('message', {
          ...envelope,
          type: 'seed_empty',
          payload: { capturedSequence: 4 },
        });
      });
      expect(socket.emit.mock.calls).toEqual([
        ['terminal:resize', { sessionId: 'chat-session', cols: 89, rows: 28 }],
        ['terminal:focus', { sessionId: 'chat-session' }],
        ['terminal:restore_viewport_modes', { sessionId: 'chat-session' }],
      ]);
    } finally {
      recent.mockRestore();
    }
  });

  // The component owns the imperative clear entry point.
  it.each([true, false])('preserves bracketed paste mode %s when cleared', async (mode) => {
    const handle = createRef<ChatTerminalHandle>();
    await renderTerminal(false, handle);
    const terminal = jest.mocked(Terminal).mock.results.at(-1)?.value;
    terminal.modes.bracketedPasteMode = mode;

    act(() => handle.current?.clear());

    expect(terminal.modes.bracketedPasteMode).toBe(mode);
  });

  it('aborts incomplete seed after timeout and flushes bounded staged output', async () => {
    jest.useFakeTimers();
    const { socket, history } = await renderTerminal(true);

    const env = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    // Begin seeding (2 chunks total) — do not complete
    await act(async () => {
      socket.trigger('message', {
        ...env,
        type: 'seed_ansi',
        payload: { chunk: 0, totalChunks: 2, data: 'A' },
      });
    });

    // While seeding, data should be buffered, not written
    await act(async () => {
      socket.trigger('message', {
        ...env,
        type: 'data',
        payload: { data: 'B', sequence: 1 },
      });
    });
    expect(history.innerHTML).toBe('');

    // Advance timers to trigger the 30s seed timeout
    await act(async () => {
      jest.advanceTimersByTime(30000);
    });

    await waitFor(() => {
      expect(history.innerHTML).toBe('B');
    });
  });

  it.each([
    { interrupted: 'partial recovery seed', snapshot: 'replacement seed' },
    { interrupted: 'recovery', snapshot: '' },
  ])(
    'applies a fresh seed after covered replay interrupts a $interrupted',
    async ({ interrupted, snapshot }) => {
      jest.useFakeTimers();
      const { socket, history } = await renderTerminal(true);
      const send = (type: string, payload: unknown) =>
        socket.trigger('message', { topic: 'terminal/chat-session', type, payload });

      act(() => {
        send('subscribed', { currentSequence: 4, sequenceEpoch: 'epoch-A', replayStatus: 'seed' });
        send('seed_ansi', {
          chunk: 0,
          totalChunks: 1,
          data: 'old seed',
        });
        send('data', { data: 'applied', sequence: 4 });
        send('resync_required', { currentSequence: 5 });
        if (interrupted === 'partial recovery seed') {
          send('seed_ansi', {
            chunk: 0,
            totalChunks: 2,
            data: 'partial seed',
            sequenceEpoch: 'epoch-A',
            recoveryEpoch: 1,
            capturedSequence: 5,
          });
        }
        socket.connected = false;
        socket.trigger('disconnect');
        socket.connected = true;
        socket.trigger('connect');
        send('subscribed', {
          currentSequence: 5,
          sequenceEpoch: 'epoch-A',
          replayStatus: 'covered',
        });
        send('data', { data: 'discarded', sequence: 5 });
      });

      expect(socket.emit).toHaveBeenCalledWith(
        'terminal:subscribe',
        expect.objectContaining({ lastSequence: 4, sequenceEpoch: 'epoch-A' }),
      );
      expect(
        socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request'),
      ).toEqual([
        ['terminal:resync_request', { sessionId: 'chat-session', reason: 'client_write_overflow' }],
      ]);
      expect(history.textContent).not.toContain('discarded');

      act(() => {
        send('seed_ansi', {
          chunk: 0,
          totalChunks: 1,
          data: snapshot,
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 1,
          capturedSequence: 5,
        });
        send('data', { data: 'live after recovery', sequence: 6 });
        jest.advanceTimersByTime(400);
      });

      expect(socket.emit).toHaveBeenCalledWith(
        'terminal:resync_complete',
        expect.objectContaining({ recoveryEpoch: 1, capturedSequence: 5 }),
      );
      expect(history.textContent).toBe(snapshot + 'live after recovery');
    },
  );

  it('claims authority before form input only after focus moves to another client', async () => {
    resolveInputMode('form');
    const { socket, utils } = await renderTerminal();
    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };
    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'subscribed',
        payload: { currentSequence: 0 },
      });
      socket.trigger('message', {
        ...envelope,
        type: 'focus_changed',
        payload: { clientId: socket.id },
      });
    });
    const input = utils.getByPlaceholderText('Type command...');
    socket.emit.mockClear();
    fireEvent.change(input, { target: { value: 'own authority' } });
    fireEvent.click(utils.getByRole('button', { name: /send/i }));
    expect(socket.emit.mock.calls).toEqual([formTextInput('own authority')]);
    await act(async () => {
      const [, { requestId }, answer] = socket.emit.mock.calls[0];
      answer(null, { ok: true, code: 'OK', requestId });
      socket.trigger('message', {
        ...envelope,
        type: 'focus_changed',
        payload: { clientId: 'someone-else' },
      });
    });
    socket.emit.mockClear();
    fireEvent.change(input, { target: { value: 'claim authority' } });
    fireEvent.click(utils.getByRole('button', { name: /send/i }));
    expect(socket.emit.mock.calls).toEqual([
      ['terminal:focus', { sessionId: 'chat-session' }],
      formTextInput('claim authority'),
    ]);
  });

  it('requests exactly one targeted reseed when the bounded xterm queue overflows', async () => {
    const { socket } = await renderTerminal();
    holdXtermWriteCallbacks = true;
    const data = 'x'.repeat(64 * 1024);

    await act(async () => {
      for (let sequence = 1; sequence <= 100; sequence += 1) {
        socket.trigger('message', {
          topic: 'terminal/chat-session',
          ts: new Date().toISOString(),
          type: 'data',
          payload: { data, sequence },
        });
      }
    });

    const requests = socket.emit.mock.calls.filter(
      ([event]) => event === 'terminal:resync_request',
    );
    expect(requests).toEqual([
      ['terminal:resync_request', { sessionId: 'chat-session', reason: 'client_write_overflow' }],
    ]);

    await act(async () => {
      for (let sequence = 101; sequence <= 120; sequence += 1) {
        socket.trigger('message', {
          topic: 'terminal/chat-session',
          ts: new Date().toISOString(),
          type: 'data',
          payload: { data, sequence },
        });
      }
    });
    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request'),
    ).toHaveLength(1);
  });

  it('completes a server-initiated recovery on first attach, then appends its covered tail', async () => {
    jest.useFakeTimers();
    const { socket, history } = await renderTerminal(true);
    holdXtermWriteCallbacks = true;
    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'subscribed',
        payload: { currentSequence: 11, sequenceEpoch: 'epoch-A', replayStatus: 'seed' },
      });
      socket.trigger('message', {
        ...envelope,
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 1,
          data: 'snapshot',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      });
    });
    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_complete'),
    ).toHaveLength(0);
    expect(socket.emit).not.toHaveBeenCalledWith('terminal:resync_request', expect.anything());

    await act(async () => heldXtermWriteCallbacks.shift()?.());
    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_complete'),
    ).toEqual([
      [
        'terminal:resync_complete',
        {
          sessionId: 'chat-session',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      ],
    ]);

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'data',
        payload: { data: 'during-seed', sequence: 13 },
      });
    });
    expect(history.textContent).toBe('snapshotduring-seed');

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 1,
          data: 'duplicate',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      });
    });
    expect(history.textContent).toBe('snapshotduring-seed');
    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_complete'),
    ).toHaveLength(1);
    act(() => jest.advanceTimersByTime(400));
    expect(socket.emit).toHaveBeenCalledWith('terminal:restore_viewport_modes', {
      sessionId: 'chat-session',
    });
  });

  it('aborts an incomplete recovery, retries once after acknowledgment, and converges on the fresh epoch', async () => {
    const { socket, history } = await renderTerminal();
    jest.useFakeTimers();

    await act(async () => {
      for (let chunk = 0; chunk < 4; chunk += 1) {
        socket.trigger('message', {
          topic: 'terminal/chat-session',
          ts: new Date().toISOString(),
          type: 'seed_ansi',
          payload: {
            chunk,
            totalChunks: 5,
            data: `partial-${chunk}`,
            sequenceEpoch: 'epoch-A',
            recoveryEpoch: 6,
            capturedSequence: 12,
          },
        });
      }
      jest.advanceTimersByTime(30000);
    });

    expect(history.textContent).toBe('');
    const abortCalls = socket.emit.mock.calls.filter(
      ([event]) => event === 'terminal:resync_abort',
    );
    expect(abortCalls).toHaveLength(1);
    expect(abortCalls[0]?.slice(0, 2)).toEqual([
      'terminal:resync_abort',
      { sessionId: 'chat-session', sequenceEpoch: 'epoch-A', recoveryEpoch: 6 },
    ]);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request')).toEqual(
      [],
    );

    await act(async () => {
      const acknowledge = abortCalls[0]?.[2] as ((accepted: boolean) => void) | undefined;
      acknowledge?.(true);
      acknowledge?.(true);
    });
    expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request')).toEqual(
      [['terminal:resync_request', { sessionId: 'chat-session', reason: 'client_write_overflow' }]],
    );

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 4,
          totalChunks: 5,
          data: 'late-final',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      });
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 1,
          data: 'fresh-snapshot',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 7,
          capturedSequence: 19,
        },
      });
    });

    expect(history.textContent).toBe('fresh-snapshot');
    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_complete'),
    ).toContainEqual([
      'terminal:resync_complete',
      {
        sessionId: 'chat-session',
        sequenceEpoch: 'epoch-A',
        recoveryEpoch: 7,
        capturedSequence: 19,
      },
    ]);
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('forces a clean reconnect when the single recovery retry also times out', async () => {
    const { socket, utils } = await renderTerminal();
    jest.useFakeTimers();
    socket.disconnect.mockImplementation(() => {
      socket.connected = false;
      socket.trigger('disconnect', 'io client disconnect');
      return socket;
    });

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 2,
          data: 'first-attempt',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      });
      jest.advanceTimersByTime(30000);
    });
    const acknowledge = socket.emit.mock.calls.find(
      ([event]) => event === 'terminal:resync_abort',
    )?.[2] as ((accepted: boolean) => void) | undefined;
    await act(async () => acknowledge?.(true));

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 2,
          data: 'retry-attempt',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 7,
          capturedSequence: 19,
        },
      });
      jest.advanceTimersByTime(30000);
    });

    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request'),
    ).toHaveLength(1);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(utils.getByRole('region')).toHaveAttribute('data-terminal-status', 'disconnected');
  });

  it('forces a clean reconnect when the recovery abort is not acknowledged', async () => {
    const { socket } = await renderTerminal();
    jest.useFakeTimers();

    await act(async () => {
      socket.trigger('message', {
        topic: 'terminal/chat-session',
        ts: new Date().toISOString(),
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 2,
          data: 'partial',
          sequenceEpoch: 'epoch-A',
          recoveryEpoch: 6,
          capturedSequence: 12,
        },
      });
      jest.advanceTimersByTime(30000);
      jest.advanceTimersByTime(5000);
    });

    expect(
      socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_abort'),
    ).toHaveLength(1);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:resync_request')).toEqual(
      [],
    );
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('writes data after seed completes (unified seed_ansi writes content)', async () => {
    jest.useFakeTimers();
    const { socket, history } = await renderTerminal(true);

    const seedEnvelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    // Seed content IS written under unified contract
    await act(async () => {
      socket.trigger('message', {
        ...seedEnvelope,
        type: 'seed_ansi',
        payload: { chunk: 0, totalChunks: 1, data: 'Initial' },
      });
    });

    await waitFor(() => {
      expect(history.innerHTML).toBe('Initial');
    });

    // Advance past the seed ready delay (400ms)
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    // After seed, normal data should be written
    await act(async () => {
      socket.trigger('message', {
        ...seedEnvelope,
        type: 'data',
        payload: { data: 'New frame', sequence: 2 },
      });
    });

    await waitFor(() => {
      expect(history.innerHTML).toContain('New frame');
    });

    jest.useRealTimers();
  });

  it('clears authority on disconnect and reclaims before form input after resubscribe', async () => {
    resolveInputMode('form');
    const { socket, utils } = await renderTerminal();

    await resubscribeWithoutAuthorityUpdate(socket);

    socket.emit.mockClear();
    fireEvent.change(utils.getByPlaceholderText('Type command...'), {
      target: { value: 'echo recovered' },
    });
    fireEvent.click(utils.getByRole('button', { name: /send/i }));

    expect(socket.emit.mock.calls).toEqual([
      ['terminal:focus', { sessionId: 'chat-session' }],
      formTextInput('echo recovered'),
    ]);
  });

  it('clears authority on disconnect and reclaims from TTY key intent after resubscribe', async () => {
    resolveInputMode('tty');
    const { socket } = await renderTerminal();

    await resubscribeWithoutAuthorityUpdate(socket);

    socket.emit.mockClear();
    act(() => {
      xtermKeyCallbacks.at(-1)?.();
      xtermDataCallbacks.at(-1)?.('a');
    });

    expect(socket.emit.mock.calls).toEqual([
      ['terminal:focus', { sessionId: 'chat-session' }],
      ['terminal:input', { sessionId: 'chat-session', data: 'a', ttyMode: true }],
    ]);
  });

  it('claims TTY authority and sends one control byte for Ctrl+V with an empty clipboard', async () => {
    resolveInputMode('tty');
    const { socket, viewport } = await renderTerminal();
    await resubscribeWithoutAuthorityUpdate(socket);

    const terminal = (Terminal as unknown as jest.Mock).mock.results[0]?.value;
    const keyHandler = terminal.attachCustomKeyEventHandler.mock.calls[0][0];
    socket.emit.mockClear();
    expect(keyHandler(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true }))).toBe(false);
    expect(socket.emit).not.toHaveBeenCalled();
    expect(fireEvent.paste(viewport, { clipboardData: { files: [], getData: () => '' } })).toBe(
      false,
    );
    expect(socket.emit.mock.calls).toEqual([
      ['terminal:focus', { sessionId: 'chat-session' }],
      ['terminal:input', { sessionId: 'chat-session', data: '\x16', ttyMode: true }],
    ]);
  });

  it('discards a pending Ctrl+V when the TTY loses focus without reclaiming authority', async () => {
    resolveInputMode('tty');
    const { socket, viewport } = await renderTerminal();
    await resubscribeWithoutAuthorityUpdate(socket);

    const terminal = (Terminal as unknown as jest.Mock).mock.results[0]?.value;
    const keyHandler = terminal.attachCustomKeyEventHandler.mock.calls[0][0];
    socket.emit.mockClear();
    expect(keyHandler(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true }))).toBe(false);
    fireEvent.focusOut(viewport, { relatedTarget: document.body });
    const file = new File([], 'image.png');
    expect(fireEvent.paste(viewport, { clipboardData: { files: [file] } })).toBe(false);
    keyHandler(new KeyboardEvent('keyup', { key: 'v' }));
    expect(socket.emit).not.toHaveBeenCalled();
  });

  function pngFixture() {
    const file = new File(['fixture'], 'picture.png');
    jest.spyOn(file, 'slice').mockReturnValue(
      Object.assign(new Blob(), {
        arrayBuffer: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer,
      }),
    );
    return file;
  }

  // Remount the real form under one window provider. The replay epoch and session
  // ID deliberately stay constant even when the server replaces the terminal.
  async function draftViews(holdFirst = false) {
    const handle = createRef<ChatTerminalHandle>();
    const socket = createMockSocket();
    currentAppSocket = socket as unknown as Socket;
    socket.connected = true;
    const terminal = (agentId: string | null, projectId = 'project-a') => (
      <TerminalWindowsProvider>
        {agentId && (
          <ChatTerminal ref={handle} projectId={projectId} agentId={agentId} sessionId="same-id" />
        )}
      </TerminalWindowsProvider>
    );
    const utils = render(terminal('a'));
    const field = () => utils.findByPlaceholderText('Type command...');
    const area = await field();
    const acknowledge = (terminalLifetimeId?: string) =>
      act(() => {
        socket.trigger('message', {
          topic: 'terminal/same-id',
          type: 'subscribed',
          ts: new Date().toISOString(),
          payload: {
            sessionId: 'same-id',
            currentSequence: 0,
            sequenceEpoch: 'same-epoch',
            terminalLifetimeId,
          },
        });
      });
    if (!holdFirst) acknowledge('original');
    const minimize = () => utils.rerender(terminal(null));
    const restore = async (agentId = 'a', projectId = 'project-a') => {
      utils.rerender(terminal(agentId, projectId));
      return field();
    };
    return { socket, area, acknowledge, minimize, restore, handle };
  }

  // Native input and the prompt handle can bypass the browser's read-only keyboard behavior.
  it('blocks managed form mutations until the first attachment is acknowledged', async () => {
    const { socket, area, handle, acknowledge } = await draftViews(true);
    const file = pngFixture();
    fireEvent.input(area, { target: { value: 'early' } });
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    fireEvent.keyDown(area, { key: 'Enter' });
    fireEvent.submit(area.closest('form')!);
    expect(socket.emit).not.toHaveBeenCalledWith('terminal:input', expect.anything());
    expect(file.slice).not.toHaveBeenCalled();
    await expect(handle.current!.insertPromptText('before')).rejects.toMatchObject({
      code: 'NOT_READY',
    });
    expect(area).toHaveAttribute('readonly');
    acknowledge('original');
    expect(area).toHaveValue('');
    await act(async () => handle.current!.insertPromptText('after'));
    expect(area).toHaveValue('after');
    fireEvent.keyDown(area, { key: 'Enter' });
    expect(socket.emit).toHaveBeenCalledWith(...formTextInput('after', 'same-id'));
  });

  it('keeps a login form independent of a suspended project draft under the window provider', async () => {
    const socket = createMockSocket();
    currentAppSocket = socket as unknown as Socket;
    socket.connected = true;
    const terminal = (target: 'home' | 'project') => (
      <TerminalWindowsProvider>
        <ChatTerminal key={target} socket={target} sessionId="same-id" />
      </TerminalWindowsProvider>
    );
    const view = render(terminal('project'));
    const area = await view.findByPlaceholderText('Type command...');
    const attach = () =>
      act(() =>
        socket.trigger('message', {
          topic: 'terminal/same-id',
          type: 'subscribed',
          payload: { sessionId: 'same-id', terminalLifetimeId: 'run' },
        }),
      );
    attach();
    fireEvent.input(area, { target: { value: 'project' } });
    view.rerender(terminal('home'));
    const login = await view.findByPlaceholderText('Type command...');
    expect(login).not.toHaveAttribute('readonly');
    expect(login).toHaveValue('');
    fireEvent.input(login, { target: { value: 'login' } });
    expect(login).toHaveValue('login');
    view.rerender(terminal('project'));
    const restored = await view.findByPlaceholderText('Type command...');
    attach();
    expect(restored).toHaveValue('project');
  });

  it.each([
    ['same run', 'a', 'project-a', 'original', 'draft'],
    ['replacement', 'a', 'project-a', 'replacement', ''],
    ['fallback', 'a', 'project-a', undefined, ''],
    ['different agent', 'b', 'project-a', 'original', ''],
    ['different project', 'a', 'project-b', 'original', ''],
  ] as const)(
    'hydrates only after the owner is confirmed (%s)',
    async (_, agent, project, lifetime, expected) => {
      const { socket, area, acknowledge, minimize, restore } = await draftViews();
      fireEvent.input(area, { target: { value: 'draft' } });
      minimize();
      const next = await restore(agent, project);
      expect(next).toHaveValue('');
      expect(next).toHaveAttribute('readonly');
      acknowledge(lifetime);
      expect(next).not.toHaveAttribute('readonly');
      expect(next).toHaveValue(expected);
      if (!lifetime) {
        fireEvent.input(next, { target: { value: 'local only' } });
        expect(next).toHaveValue('local only');
        minimize();
        const restored = await restore();
        acknowledge('original');
        expect(restored).toHaveValue('');
      }
      expect(socket.emit.mock.calls.filter(([name]) => name === 'terminal:input')).toEqual([]);
    },
  );

  it('prevents a draft send during reconnect and clears a replacement on the same connection', async () => {
    const { socket, area, acknowledge } = await draftViews();
    fireEvent.input(area, { target: { value: 'not for a new run' } });
    act(() => {
      socket.trigger('disconnect');
      socket.trigger('connect');
    });
    fireEvent.keyDown(area, { key: 'Enter' });
    expect(socket.emit.mock.calls.filter(([name]) => name === 'terminal:input')).toEqual([]);
    acknowledge('original');
    expect(area).toHaveValue('not for a new run');
    acknowledge('replacement');
    expect(area).toHaveValue('');
  });

  it('discards the visible draft as soon as its terminal is retired', async () => {
    const { socket, area, acknowledge } = await draftViews();
    fireEvent.input(area, { target: { value: 'retired draft' } });
    act(() =>
      socket.trigger('message', {
        topic: 'session/same-id',
        type: 'state_change',
        ts: new Date().toISOString(),
        payload: { sessionId: 'same-id', status: 'restarted' },
      }),
    );
    expect(area).toHaveValue('');
    expect(area).toHaveAttribute('readonly');
    acknowledge('replacement');
    expect(area).toHaveValue('');
    expect(area).not.toHaveAttribute('readonly');
  });

  it('holds a validating image for explicit retry when the form detaches before upload', async () => {
    const { area, acknowledge, minimize, restore } = await draftViews();
    const file = pngFixture();
    const requests = (global.fetch as jest.Mock).mock.calls;
    const imageUploads = () => requests.filter(([path]) => String(path).includes('/attachments'));
    const before = imageUploads().length;
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    minimize();
    const next = await restore();
    acknowledge('original');
    const retry = await screen.findByRole('button', { name: 'Retry upload' });
    expect(next).toHaveValue('[Image 1]');
    expect(imageUploads()).toHaveLength(before);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attachmentId: 'retry-image' }),
    });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(imageUploads()).toHaveLength(before + 1);
  });

  it.each(['submitted', 'retryable', 'lost'] as const)(
    'preserves attachment and send progress across detach (%s)',
    async (outcome) => {
      const { socket, area, acknowledge, minimize, restore } = await draftViews();
      let upload!: (response: unknown) => void;
      (global.fetch as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            upload = resolve;
          }),
      );
      fireEvent.paste(area, { clipboardData: { files: [pngFixture()] } });
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Preparing'));
      await waitFor(() => expect(upload).toEqual(expect.any(Function)));
      minimize();
      await act(async () =>
        upload({ ok: true, json: async () => ({ attachmentId: 'attachment' }) }),
      );
      const next = await restore();
      acknowledge('original');
      expect(next).toHaveValue('[Image 1]');
      const send = screen.getByRole('button', { name: 'Send' });
      expect(send).toBeEnabled();
      let finish!: () => void;
      socket.emit.mockImplementation((name, payload, ack) => {
        if (name === 'terminal:input')
          finish = () =>
            ack(outcome === 'lost' ? new Error('lost') : null, {
              sendId: payload.sendId,
              status: outcome,
              confirmedSegments: 1,
              acknowledgedImages: 1,
            });
      });
      fireEvent.click(send);
      minimize();
      await act(async () => finish());
      const last = await restore();
      acknowledge('original');
      if (outcome === 'submitted') expect(last).toHaveValue('');
      else {
        expect(last).toHaveValue('[Image 1]');
        expect(last).toHaveAttribute('readonly');
        if (outcome === 'lost') expect(screen.getByRole('alert')).toHaveTextContent('Inspect');
        else expect(screen.getByRole('button', { name: 'Retry send' })).toBeEnabled();
      }
      expect(socket.emit.mock.calls.filter(([name]) => name === 'terminal:input')).toHaveLength(1);
    },
  );

  it('sends no image while a text waits, and keeps an image that was added meanwhile', async () => {
    const { socket, area, handle } = await draftViews();
    const inputs = () => socket.emit.mock.calls.filter(([name]) => name === 'terminal:input');
    fireEvent.input(area, { target: { value: 'text first' } });
    fireEvent.submit(area.closest('form')!);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attachmentId: 'image' }),
    });
    fireEvent.paste(area, { clipboardData: { files: [pngFixture()] } });
    await waitFor(() => expect(screen.queryByText('Preparing…')).toBeNull());
    expect(area).toHaveValue('text first[Image 1]');
    fireEvent.submit(area.closest('form')!);
    expect(inputs()).toEqual([formTextInput('text first', 'same-id')]);

    const [, { requestId }, answer] = inputs()[0];
    await act(async () => answer(null, { ok: true, code: 'OK', requestId }));
    expect(area).toHaveValue('[Image 1]');
    await act(async () => handle.current!.insertPromptText(' after'));
    expect(area).toHaveValue('[Image 1] after');
    fireEvent.submit(area.closest('form')!);
    expect(inputs()[1][1]).toMatchObject({
      kind: 'form-send',
      segments: [
        { kind: 'image', attachmentId: 'image' },
        { kind: 'text', text: ' after' },
      ],
    });
  });

  it('keeps the images and says why while the agent waits for an answer', async () => {
    const { socket, area } = await draftViews();
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attachmentId: 'image' }),
    });
    fireEvent.paste(area, { clipboardData: { files: [pngFixture()] } });
    await waitFor(() => expect(screen.queryByText('Preparing…')).toBeNull());
    fireEvent.submit(area.closest('form')!);
    const [, { sendId }, answer] = socket.emit.mock.calls.find(
      ([name]) => name === 'terminal:input',
    )!;
    const rejected = { sendId, status: 'rejected', confirmedSegments: 0, acknowledgedImages: 0 };
    await act(async () => answer(null, { ...rejected, code: 'PROMPT_NOT_CLEAR' }));
    expect(area).toHaveValue('[Image 1]');
    expect(area).not.toHaveAttribute('readonly');
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Message not sent',
        description: expect.stringContaining('press Escape to close the prompt'),
      }),
    );
  });

  async function imageTerminal(
    mode: 'form' | 'tty' = 'tty',
    ref?: React.RefObject<ChatTerminalHandle>,
  ) {
    resolveInputMode(mode);
    const projectId = '00000000-0000-4000-8000-000000000001';
    const terminal = await renderTerminal(false, ref, projectId);
    await resubscribeWithoutAuthorityUpdate(terminal.socket);
    const file = pngFixture();
    terminal.socket.emit.mockClear();
    terminal.socket.emit.mockImplementation((event, data, ack) => {
      if (event === 'terminal:image-begin')
        ack(null, { gestureId: data.gestureId, index: -1, status: 'ready' });
    });
    return { ...terminal, file, projectId };
  }

  it('reports partial progress and retries only the same image without taking focus again', async () => {
    const { socket, viewport, file, projectId } = await imageTerminal();
    const upload = global.fetch as jest.Mock;
    upload
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId: 'first.png' }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 413,
        json: async () => ({ message: 'Image exceeds the file limit' }),
      });
    let attempts = 0;
    socket.emit.mockImplementation((event, data, ack) => {
      if (event === 'terminal:image-begin')
        ack(null, { gestureId: data.gestureId, index: -1, status: 'ready' });
      if (event === 'terminal:input' && data.kind === 'image-paste') {
        if (++attempts === 1) ack(new Error('lost acknowledgement'));
        else ack(null, { gestureId: data.gestureId, index: 0, status: 'delivered' });
      }
    });
    fireEvent.paste(viewport, { clipboardData: { files: [file, file] } });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining('Browser supplied 2. Terminal acknowledged 1.'),
        }),
      ),
    );
    expect(upload).toHaveBeenCalledWith(
      expect.stringContaining(`/api/sessions/chat-session/attachments?projectId=${projectId}`),
      expect.objectContaining({ body: file }),
    );
    const deliveries = socket.emit.mock.calls.filter(([event]) => event === 'terminal:input');
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0][1]).toEqual(deliveries[1][1]);
    expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:focus')).toHaveLength(1);
  });

  it('retries only the remaining file after a transient second upload failure', async () => {
    const { socket, viewport, file } = await imageTerminal();
    const second = new File(['other fixture'], 'second.png');
    jest.spyOn(second, 'slice').mockImplementation(file.slice.bind(file));
    const upload = global.fetch as jest.Mock;
    upload.mockClear();
    upload
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId: 'one.png' }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ message: 'Host busy' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId: 'two.png' }) });
    socket.emit.mockImplementation((event, data, ack) => {
      if (event === 'terminal:image-begin')
        ack(null, { gestureId: data.gestureId, index: -1, status: 'ready' });
      if (data.kind === 'image-paste')
        ack(null, { gestureId: data.gestureId, index: data.index, status: 'delivered' });
    });
    fireEvent.paste(viewport, { clipboardData: { files: [file, second] } });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Browser supplied 2. Terminal acknowledged 2.' }),
      ),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('Terminal acknowledged 1. Retrying file 2.'),
      }),
    );
    expect(upload.mock.calls.map(([, init]) => init.body)).toEqual([file, second, second]);
    expect(
      socket.emit.mock.calls.filter(([e]) => e === 'terminal:input').map(([, p]) => p.attachmentId),
    ).toEqual(['one.png', 'two.png']);
    expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:focus')).toHaveLength(1);
  });

  it.each([
    [
      'disconnect',
      'timeout',
      1,
      'File 2 may already be attached. Inspect the original draft before pasting again.',
    ],
    [
      'authority loss',
      'timeout',
      1,
      'File 2 may already be attached. Inspect the original draft before pasting again.',
    ],
    [
      'authority loss',
      'unconfirmed',
      2,
      'Copilot did not show an attachment chip for file 2. Inspect the original draft before pasting again.',
    ],
    ['disconnect', 'recognized', 2, 'The paste was cancelled.'],
  ])(
    'preserves the second image outcome after %s with a late %s acknowledgement',
    async (loss, status, count, detail) => {
      const { socket, viewport, file } = await imageTerminal();
      const upload = global.fetch as jest.Mock;
      upload.mockClear();
      for (const attachmentId of ['first.png', 'second.png']) {
        upload.mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId }) });
      }
      let acknowledgeSecond: (() => void) | undefined;
      socket.emit.mockImplementation((event, data, ack) => {
        if (event === 'terminal:image-begin')
          ack(null, { gestureId: data.gestureId, index: -1, status: 'ready' });
        if (data.kind !== 'image-paste') return;
        if (data.index === 0) {
          ack(null, { gestureId: data.gestureId, index: 0, status: 'delivered' });
        } else {
          acknowledgeSecond = () =>
            status === 'timeout'
              ? ack(new Error('lost acknowledgement'))
              : ack(null, { gestureId: data.gestureId, index: 1, status });
        }
      });
      fireEvent.paste(viewport, { clipboardData: { files: [file, file, file] } });
      await waitFor(() => expect(acknowledgeSecond).toBeDefined());
      act(() => {
        if (loss === 'disconnect') {
          socket.connected = false;
          socket.trigger('disconnect', 'transport close');
        } else {
          socket.trigger('message', {
            topic: 'terminal/chat-session',
            type: 'focus_changed',
            payload: { clientId: 'another-writer' },
          });
        }
        acknowledgeSecond!();
      });
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'Image paste incomplete',
            description: `Browser supplied 3. Terminal acknowledged ${count}. ${detail}`,
          }),
        ),
      );
      expect(upload).toHaveBeenCalledTimes(2);
      expect(
        socket.emit.mock.calls
          .filter(([e]) => e === 'terminal:input')
          .map(([, p]) => p.attachmentId),
      ).toEqual(['first.png', 'second.png']);
      expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:focus')).toHaveLength(1);
    },
  );

  it.each(['unmount', 'project switch', 'another mounted terminal', 'authority loss'])(
    'cancels a late upload on %s',
    async (change) => {
      const { socket, viewport, utils, file } = await imageTerminal();
      let finish!: () => void;
      let uploadSignal: AbortSignal | undefined;
      (global.fetch as jest.Mock).mockImplementationOnce(
        (_url, init) =>
          new Promise((resolve) => {
            uploadSignal = init.signal;
            finish = () => resolve({ ok: true, json: async () => ({ attachmentId: 'late.png' }) });
          }),
      );
      fireEvent.paste(viewport, { clipboardData: { files: [file] } });
      await waitFor(() => expect(uploadSignal).toBeDefined());
      if (change === 'unmount') utils.unmount();
      if (change === 'project switch')
        utils.rerender(<ChatTerminal sessionId="chat-session" projectId="other-project" />);
      if (change === 'another mounted terminal') {
        const other = render(
          <ChatTerminal sessionId="second-session" ariaLabel="Second terminal" />,
        );
        fireEvent.focusIn(other.getByRole('region', { name: 'Second terminal' }));
      }
      if (change === 'authority loss')
        act(() =>
          socket.trigger('message', {
            topic: 'terminal/chat-session',
            type: 'focus_changed',
            payload: { clientId: 'another-writer' },
          }),
        );
      expect(uploadSignal!.aborted).toBe(true);
      finish();
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            description: 'Browser supplied 1. Terminal acknowledged 0. The paste was cancelled.',
          }),
        ),
      );
      expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:input')).toHaveLength(
        0,
      );
      expect(socket.emit).toHaveBeenCalledWith(
        'terminal:image-end',
        expect.objectContaining({ sessionId: 'chat-session' }),
      );
    },
  );

  // The component exercises the real fetch factory when the provider publishes new bindings.
  it('keeps the unsent form when another project moves to a remote backend', async () => {
    currentAppSocket = createMockSocket() as unknown as Socket;
    const terminal = (bindings: Map<string, string>) => (
      <BackendContext.Provider
        value={{
          activeBackend: HOME_BACKEND,
          activeRemote: null,
          bindings,
          ready: true,
          bindingsError: null,
          retry: jest.fn(),
          apiFetch: createApiFetch(() => ({ bindings, activeProjectId: 'a', authority: 'known' })),
          buildApiUrl,
        }}
      >
        <ChatTerminal projectId="a" sessionId="chat-session" />
      </BackendContext.Provider>
    );
    const utils = render(terminal(new Map()));
    const area = await utils.findByPlaceholderText('Type command...');
    fireEvent.change(area, { target: { value: 'my edited but unsent prompt' } });
    utils.rerender(terminal(new Map([['b', 'remote-b']])));
    expect(area).toHaveValue('my edited but unsent prompt');
  });

  it('keeps attachments at the caret during edits, picker insertion, removal and partial Send retry', async () => {
    const handle = createRef<ChatTerminalHandle>();
    const { utils, socket, file } = await imageTerminal('form', handle);
    const area = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    const upload = global.fetch as jest.Mock;
    for (const attachmentId of ['first.png', 'second.png'])
      upload.mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId }) });
    fireEvent.change(area, { target: { value: 'left replace right' } });
    area.setSelectionRange(5, 12);
    fireEvent.paste(area, { clipboardData: { files: [file, file] } });
    expect(area).toHaveValue('left [Image 1][Image 2] right');
    expect(area.selectionStart).toBe(23);
    area.setSelectionRange(14, 14);
    await act(async () => {
      await handle.current!.insertPromptText(' middle ');
    });
    expect(area).toHaveValue('left [Image 1] middle [Image 2] right');
    await waitFor(() => expect(utils.getByRole('button', { name: 'Send' })).toBeEnabled());
    fireEvent.click(utils.getByRole('button', { name: 'Remove image 2' }));
    expect(area).toHaveValue('left [Image 1] middle  right');
    expect(area.selectionStart).toBe(22);
    const send = utils.getByRole('button', { name: 'Send' });
    await waitFor(() => expect(send).toBeEnabled());
    expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:input')).toEqual([]);
    socket.emit.mockImplementation((event, payload, ack) => {
      if (event === 'terminal:input')
        ack(null, {
          sendId: payload.sendId,
          status: payload.resume ? 'submitted' : 'retryable',
          confirmedSegments: payload.resume ? 3 : 2,
          acknowledgedImages: 1,
        });
    });
    fireEvent.click(send);
    const retry = await utils.findByRole('button', { name: 'Retry send' });
    expect(area).toHaveValue('left [Image 1] middle  right');
    expect(area).toHaveAttribute('readonly');
    const focusClaims = socket.emit.mock.calls.filter(
      ([event]) => event === 'terminal:focus',
    ).length;
    fireEvent.click(retry);
    await waitFor(() => expect(area).toHaveValue(''));
    const calls = socket.emit.mock.calls.filter(([e]) => e === 'terminal:input').map(([, p]) => p);
    expect(calls).toHaveLength(2);
    expect(calls[0].segments).toEqual([
      { kind: 'text', text: 'left ' },
      { kind: 'image', attachmentId: 'first.png' },
      { kind: 'text', text: ' middle  right' },
    ]);
    expect(calls[1]).toEqual({ ...calls[0], resume: true });
    expect(socket.emit.mock.calls.filter(([event]) => event === 'terminal:focus')).toHaveLength(
      focusClaims,
    );
  });

  it.each(['submitted', 'lost', 'unconfirmed'] as const)(
    'handles an image-only Send with %s acknowledgement',
    async (outcome) => {
      const { utils, socket, file, viewport } = await imageTerminal('form');
      const area = utils.getByPlaceholderText('Type command...');
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ attachmentId: 'first.png' }),
      });
      fireEvent.paste(viewport, { clipboardData: { files: [file] } });
      const send = utils.getByRole('button', { name: 'Send' });
      await waitFor(() => expect(send).toBeEnabled());
      expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:input')).toEqual([]);
      socket.emit.mockImplementation((event, p, ack) => {
        if (event !== 'terminal:input') return;
        if (outcome === 'lost') ack(new Error('lost'));
        else
          ack(null, {
            sendId: p.sendId,
            status: outcome === 'submitted' ? 'submitted' : 'inspect',
            confirmedSegments: 1,
            acknowledgedImages: 1,
          });
      });
      fireEvent.click(send);
      if (outcome === 'submitted') await waitFor(() => expect(area).toHaveValue(''));
      else {
        const alert = await utils.findByRole('alert');
        expect(alert).toHaveTextContent('Inspect the terminal');
        expect(alert).toHaveTextContent(
          `Terminal acknowledged ${outcome === 'lost' ? 0 : 1} image`,
        );
        expect(area).toHaveValue('[Image 1]');
        expect(send).toBeDisabled();
        fireEvent.keyDown(area, { key: 'Enter' });
        fireEvent.click(utils.getByRole('button', { name: 'Inspect terminal' }));
        fireEvent.click(utils.getByRole('button', { name: 'Discard form draft' }));
        expect(area).toHaveValue('');
      }
      const deliveries = socket.emit.mock.calls.filter(([e]) => e === 'terminal:input');
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0][1].segments).toEqual([{ kind: 'image', attachmentId: 'first.png' }]);
    },
  );

  function replaceTextareaSelection(
    area: HTMLTextAreaElement,
    start: number,
    end: number,
    inserted: string,
  ) {
    area.focus();
    area.setSelectionRange(start, end);
    fireEvent(
      area,
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromPaste',
        data: null,
      }),
    );
    const value = area.value.slice(0, start) + inserted + area.value.slice(end);
    const caret = start + inserted.length;
    fireEvent.input(area, {
      target: { value, selectionStart: caret, selectionEnd: caret },
      inputType: 'insertFromPaste',
      data: null,
    });
  }

  it.each(['[notes]', '[Image 12]', '[Image 1]', '[Image'])(
    'replaces a selected image marker with exact literal text %s',
    async (replacement) => {
      const { utils, socket, file } = await imageTerminal('form');
      const area = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ attachmentId: 'one.png' }),
      });
      fireEvent.paste(area, { clipboardData: { files: [file] } });
      await waitFor(() => expect(utils.getByRole('button', { name: 'Send' })).toBeEnabled());
      replaceTextareaSelection(area, 0, area.value.length, replacement);
      expect(area).toHaveValue(replacement);
      expect([area.selectionStart, area.selectionEnd]).toEqual([
        replacement.length,
        replacement.length,
      ]);
      expect(utils.queryByRole('list', { name: 'Draft attachments' })).toBeNull();
      expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:input')).toEqual([]);
    },
  );

  it('preserves adjacent edits, surrounding text and the unselected attachment ID', async () => {
    const { utils, socket, file } = await imageTerminal('form');
    const area = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    for (const attachmentId of ['one.png', 'two.png'])
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ attachmentId }),
      });
    fireEvent.change(area, { target: { value: 'left right' } });
    area.setSelectionRange(5, 5);
    fireEvent.paste(area, { clipboardData: { files: [file, file] } });
    const send = utils.getByRole('button', { name: 'Send' });
    await waitFor(() => expect(send).toBeEnabled());
    replaceTextareaSelection(area, 13, 13, ']');
    expect(area).toHaveValue('left [Image 1]][Image 2]right');
    expect([area.selectionStart, area.selectionEnd]).toEqual([15, 15]);
    replaceTextareaSelection(area, 14, 15, '+');
    expect(area).toHaveValue('left [Image 1]+[Image 2]right');
    expect(utils.getByRole('button', { name: 'Remove image 1' })).toBeEnabled();
    expect(utils.getByRole('button', { name: 'Remove image 2' })).toBeEnabled();
    // Replacing part of the first atomic marker removes it, preserving exactly what was pasted.
    replaceTextareaSelection(area, 6, 13, 'Image notes');
    expect(area).toHaveValue('left Image notes+[Image 2]right');
    expect([area.selectionStart, area.selectionEnd]).toEqual([16, 16]);
    expect(utils.queryByRole('button', { name: 'Remove image 1' })).toBeNull();
    expect(utils.getByRole('button', { name: 'Remove image 2' })).toBeEnabled();
    socket.emit.mockImplementation((event, payload, ack) => {
      if (event === 'terminal:input')
        ack(null, {
          sendId: payload.sendId,
          status: 'submitted',
          confirmedSegments: 3,
          acknowledgedImages: 1,
        });
    });
    fireEvent.click(send);
    await waitFor(() => expect(area).toHaveValue(''));
    const calls = socket.emit.mock.calls.filter(([e]) => e === 'terminal:input');
    expect(calls).toHaveLength(1);
    expect(calls[0][1].segments).toEqual([
      { kind: 'text', text: 'left Image notes+' },
      { kind: 'image', attachmentId: 'two.png' },
      { kind: 'text', text: 'right' },
    ]);
  });

  it('treats a tracked marker as one editable item and preserves identical literal text', async () => {
    const { utils, socket, file } = await imageTerminal('form');
    const area = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attachmentId: 'one.png' }),
    });
    fireEvent.change(area, { target: { value: 'literal [Image 1] and ' } });
    area.setSelectionRange(area.value.length, area.value.length);
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    await waitFor(() => expect(utils.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(area).toHaveValue('literal [Image 1] and [Image 1]');
    const shortened = area.value.slice(0, -1);
    fireEvent.change(area, {
      target: {
        value: shortened,
        selectionStart: shortened.length,
        selectionEnd: shortened.length,
      },
    });
    expect(area).toHaveValue('literal [Image 1] and ');
    expect(utils.queryByRole('list', { name: 'Draft attachments' })).toBeNull();
    expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:input')).toEqual([]);
  });

  // The form owns both the native textarea selection and the asynchronous upload receipt.
  it('restores only the selected content when a pending file paste is rejected', async () => {
    const { utils, socket, file } = await imageTerminal('form');
    const area = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    const send = utils.getByRole('button', { name: 'Send' });
    let finishUpload!: () => void;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = () =>
            resolve({ ok: true, json: async () => ({ attachmentId: 'one.png' }) });
        }),
    );
    fireEvent.change(area, { target: { value: 'keep these words ' } });
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    await waitFor(() => expect(finishUpload).toBeDefined());
    const unsupported = new File(['text'], 'note.txt');
    jest
      .spyOn(unsupported, 'slice')
      .mockReturnValue(
        Object.assign(new Blob(), { arrayBuffer: async () => new Uint8Array([1]).buffer }),
      );
    area.setSelectionRange(0, 4, 'backward');
    fireEvent.paste(area, { clipboardData: { files: [unsupported] } });
    expect(area).toHaveValue('[Image 2] these words [Image 1]');
    finishUpload();
    await waitFor(() => expect(send).toBeEnabled());
    expect(area).toHaveValue('keep these words [Image 1]');
    expect([area.selectionStart, area.selectionEnd]).toEqual([0, 4]);
    expect(area.selectionDirection).toBe('backward');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attachmentId: 'two.png' }),
    });
    area.setSelectionRange(area.value.length, area.value.length);
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    area.setSelectionRange(0, area.value.length);
    fireEvent.paste(area, { clipboardData: { files: [unsupported] } });
    replaceTextareaSelection(area, 0, 0, 'please ');
    replaceTextareaSelection(area, area.value.length, area.value.length, 'obsolete');
    area.setSelectionRange(area.value.indexOf('obsolete'), area.value.length);
    fireEvent.paste(area, { clipboardData: { files: [unsupported] } });
    replaceTextareaSelection(area, area.value.lastIndexOf('[Image 5]'), area.value.length, '!');
    await waitFor(() => expect(send).toBeEnabled());
    expect(area).toHaveValue('please keep these words [Image 1][Image 3]!');
    expect(area.selectionStart).toBe(area.value.length);

    socket.emit.mockImplementation((event, payload, ack) => {
      if (event === 'terminal:input')
        ack(null, {
          sendId: payload.sendId,
          status: 'submitted',
          confirmedSegments: 4,
          acknowledgedImages: 2,
        });
    });
    fireEvent.click(send);
    await waitFor(() => expect(area).toHaveValue(''));
    expect(
      socket.emit.mock.calls.find(([event]) => event === 'terminal:input')?.[1].segments,
    ).toEqual([
      { kind: 'text', text: 'please keep these words ' },
      { kind: 'image', attachmentId: 'one.png' },
      { kind: 'image', attachmentId: 'two.png' },
      { kind: 'text', text: '!' },
    ]);
  });

  it('retains a failed upload and replaces it only on explicit upload retry', async () => {
    const { utils, socket, file } = await imageTerminal('form');
    const area = utils.getByPlaceholderText('Type command...');
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ message: 'host busy' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachmentId: 'first.png' }) });
    fireEvent.paste(area, { clipboardData: { files: [file] } });
    const retry = await utils.findByRole('button', { name: 'Retry upload' });
    expect(area).toHaveValue('[Image 1]');
    expect(utils.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.click(retry);
    await waitFor(() => expect(utils.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(socket.emit.mock.calls.filter(([e]) => e === 'terminal:input')).toEqual([]);
  });

  it('inserts multiline form prompt text at the selection without a socket write', async () => {
    const terminalHandleRef = createRef<ChatTerminalHandle>();
    const { socket, utils } = await renderTerminal(false, terminalHandleRef);
    const textarea = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello world' } });
    textarea.focus();
    textarea.setSelectionRange(6, 11);
    socket.emit.mockClear();

    await act(async () => {
      await terminalHandleRef.current?.insertPromptText('alpha\nbeta');
    });

    expect(textarea).toHaveValue('hello alpha\nbeta');
    expect(textarea.selectionStart).toBe(16);
    expect(textarea.selectionEnd).toBe(16);
    expect(document.activeElement).toBe(textarea);
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('submits Enter exactly once while Shift+Enter remains a multiline edit', async () => {
    const { socket, utils } = await renderTerminal();
    const textarea = utils.getByPlaceholderText('Type command...') as HTMLTextAreaElement;
    socket.emit.mockClear();

    fireEvent.change(textarea, { target: { value: 'echo hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    expect(
      socket.emit.mock.calls.filter(([event]: [string]) => event === 'terminal:input'),
    ).toEqual([formTextInput('echo hello')]);

    socket.emit.mockClear();
    fireEvent.change(textarea, { target: { value: 'line one' } });
    const shiftEnter = createEvent.keyDown(textarea, {
      key: 'Enter',
      code: 'Enter',
      shiftKey: true,
    });
    fireEvent(textarea, shiftEnter);
    fireEvent.change(textarea, { target: { value: 'line one\nline two' } });

    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(textarea).toHaveValue('line one\nline two');
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('retries a timed-out TTY prompt paste with the same request ID and typed ack', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ terminal: { inputMode: 'tty' } }),
    });
    const terminalHandleRef = createRef<ChatTerminalHandle>();
    const { socket } = await renderTerminal(false, terminalHandleRef);
    socket.emit.mockClear();
    let inputAttempt = 0;
    socket.emit.mockImplementation(
      (
        event: string,
        payload: { requestId?: string },
        acknowledge?: (...args: unknown[]) => void,
      ) => {
        if (event !== 'terminal:input' || typeof acknowledge !== 'function') return socket;
        inputAttempt += 1;
        if (inputAttempt === 1) {
          acknowledge(new Error('operation has timed out'));
        } else {
          acknowledge(null, {
            ok: true,
            code: 'OK',
            requestId: payload.requestId,
          });
        }
        return socket;
      },
    );

    await act(async () => {
      await terminalHandleRef.current?.insertPromptText('first line\nsecond line');
    });

    const promptInputCalls = socket.emit.mock.calls.filter(
      ([event, payload]: [string, { kind?: string }]) =>
        event === 'terminal:input' && payload.kind === 'prompt-paste',
    );
    expect(promptInputCalls).toHaveLength(2);
    expect(promptInputCalls[0][1].requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(promptInputCalls[1][1].requestId).toBe(promptInputCalls[0][1].requestId);
    expect(socket.emit.mock.calls.map(([event]: [string]) => event)).toEqual([
      'terminal:focus',
      'terminal:input',
      'terminal:focus',
      'terminal:input',
    ]);
    expect(socket.timeout).toHaveBeenCalledTimes(2);
  });

  it('surfaces typed TTY prompt-paste failures', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ terminal: { inputMode: 'tty' } }),
    });
    const terminalHandleRef = createRef<ChatTerminalHandle>();
    const { socket } = await renderTerminal(false, terminalHandleRef);
    socket.emit.mockImplementation(
      (
        event: string,
        payload: { requestId?: string },
        acknowledge?: (...args: unknown[]) => void,
      ) => {
        if (event === 'terminal:input' && typeof acknowledge === 'function') {
          acknowledge(null, {
            ok: false,
            code: 'BUSY',
            requestId: payload.requestId,
          });
        }
        return socket;
      },
    );

    let failure: unknown;
    await act(async () => {
      try {
        await terminalHandleRef.current?.insertPromptText('prompt');
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toBeInstanceOf(TerminalPromptInsertError);
    expect(failure).toMatchObject({ code: 'BUSY' });
  });

  it('surfaces a typed timeout after both TTY attempts use the same request ID', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ terminal: { inputMode: 'tty' } }),
    });
    const terminalHandleRef = createRef<ChatTerminalHandle>();
    const { socket } = await renderTerminal(false, terminalHandleRef);
    socket.emit.mockClear();
    socket.emit.mockImplementation(
      (event: string, _payload: unknown, acknowledge?: (...args: unknown[]) => void) => {
        if (event === 'terminal:input' && typeof acknowledge === 'function') {
          acknowledge(new Error('operation has timed out'));
        }
        return socket;
      },
    );

    let failure: unknown;
    await act(async () => {
      try {
        await terminalHandleRef.current?.insertPromptText('prompt');
      } catch (error) {
        failure = error;
      }
    });

    const promptInputCalls = socket.emit.mock.calls.filter(
      ([event, payload]: [string, { kind?: string }]) =>
        event === 'terminal:input' && payload.kind === 'prompt-paste',
    );
    expect(promptInputCalls).toHaveLength(2);
    expect(promptInputCalls[1][1].requestId).toBe(promptInputCalls[0][1].requestId);
    expect(failure).toBeInstanceOf(TerminalPromptInsertError);
    expect(failure).toMatchObject({
      code: 'ACK_TIMEOUT',
      requestId: promptInputCalls[0][1].requestId,
    });
  });

  it('requests scrollback history on scroll-up (hasHistory enabled after seed)', async () => {
    jest.useFakeTimers();
    const { socket, history } = await renderTerminal(true);

    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    // The subscribed ack publishes the immutable provider refresh capability; without it a
    // line provider is not refresh-eligible regardless of per-snapshot has-more.
    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'subscribed',
        payload: { currentSequence: 0, replayStatus: 'seed', historyRefreshable: true },
      });
    });

    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'seed_ansi',
        payload: {
          chunk: 0,
          totalChunks: 1,
          data: 'V',
          totalLines: 10,
          viewportStart: 2,
          hasHistory: true,
        },
      });
    });

    // Unified seed_ansi: seed content is written
    expect(history.innerHTML).toBe('V');

    const initialRequestCount = socket.emit.mock.calls.filter(
      ([event]) => event === 'terminal:request_full_history',
    ).length;

    // Simulate xterm scroll-up: set buffer to show user was at bottom (baseY=10)
    // then scrolled up (viewportY=0). The polling fallback detects this change.
    const { Terminal } = jest.requireMock('@xterm/xterm');
    const terminalInstance = Terminal.mock.results[0]?.value;
    if (terminalInstance) {
      terminalInstance.buffer.active.baseY = 10;
      terminalInstance.buffer.active.viewportY = 10;
    }

    // Advance past the poll interval to establish wasAtBottom = true
    await act(async () => {
      jest.advanceTimersByTime(150);
    });

    // A genuine user scroll gesture (Shift+PageUp) is required by the gesture gate before a
    // scroll-up can request history. The container is the element passed to terminal.open().
    const termContainer = terminalInstance?.open.mock.calls[0]?.[0] as HTMLElement | undefined;
    await act(async () => {
      termContainer?.dispatchEvent(
        new KeyboardEvent('keydown', {
          shiftKey: true,
          code: 'PageUp',
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    // Now simulate scroll-up (viewportY moves away from baseY)
    if (terminalInstance) {
      terminalInstance.buffer.active.viewportY = 0;
    }

    // Advance past poll interval to trigger detection
    await act(async () => {
      jest.advanceTimersByTime(150);
    });

    expect(socket.emit).toHaveBeenCalledWith(
      'terminal:request_full_history',
      expect.objectContaining({
        sessionId: 'chat-session',
        maxLines: DEFAULT_TERMINAL_SCROLLBACK,
        correlationId: expect.any(String),
      }),
    );

    const afterFirstScrollCount = socket.emit.mock.calls.filter(
      ([event]) => event === 'terminal:request_full_history',
    ).length;
    expect(afterFirstScrollCount).toBe(initialRequestCount + 1);

    // Echo the request's correlation token so the response matches the active attempt.
    const requestCall = socket.emit.mock.calls.find(
      ([event]) => event === 'terminal:request_full_history',
    );
    const correlationId = (requestCall?.[1] as { correlationId?: string })?.correlationId;

    await act(async () => {
      // Server sends complete history including both scrollback (H) and viewport (V)
      socket.trigger('message', {
        ...envelope,
        type: 'full_history',
        payload: { history: 'HV', correlationId },
      });
    });

    expect(history.innerHTML).toContain('HV');

    jest.useRealTimers();
  });

  it('appends session lifecycle messages', async () => {
    jest.useFakeTimers();
    const { socket, history } = await renderTerminal(true);

    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'seed_ansi',
        payload: { chunk: 0, totalChunks: 1, data: 'X' },
      });
    });

    // Advance past the 500ms ignore window that blocks TUI redraw data
    await act(async () => {
      jest.advanceTimersByTime(600);
    });

    await act(async () => {
      socket.trigger('message', {
        topic: 'session/chat-session',
        ts: new Date().toISOString(),
        type: 'state_change',
        payload: {
          sessionId: 'chat-session',
          status: 'crashed',
          message: 'boom',
        },
      });
    });

    await waitFor(() => {
      expect(history.innerHTML).toContain('[Session crashed: boom]');
    });

    jest.useRealTimers();
  });

  // ── terminal:theme sync ─────────────────────────────────────────────

  it('syncs the dark terminal theme only after each subscription confirmation', async () => {
    const { socket } = await renderTerminal();
    const themeCalls = () =>
      socket.emit.mock.calls.filter(([event]: [string]) => event === 'terminal:theme');
    expect(themeCalls()).toHaveLength(0);
    const subscribeMsg = {
      topic: 'terminal/chat-session',
      ts: new Date().toISOString(),
      type: 'subscribed',
      payload: { currentSequence: 0 },
    };
    await act(async () => {
      socket.trigger('message', subscribeMsg);
    });
    expect(themeCalls()).toHaveLength(1);
    expect(themeCalls()[0][1]).toEqual({ foregroundHex: '#c9d1d9', backgroundHex: '#1a1a1a' });
    await act(async () => {
      socket.trigger('message', subscribeMsg);
    });
    expect(themeCalls()).toHaveLength(2);
    expect(themeCalls()[0][1]).toEqual(themeCalls()[1][1]);
  });

  it('theme change does not reset terminal content or trigger a seed/history reload', async () => {
    // Layer: ui-component — verifies the live-retheme path is transparent to session state.
    const { socket, history } = await renderTerminal();
    const envelope = { topic: 'terminal/chat-session', ts: new Date().toISOString() };

    // Subscribe so theme sync is active
    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'subscribed',
        payload: { currentSequence: 0 },
      });
    });

    // Complete seed so the terminal has visible content
    await act(async () => {
      socket.trigger('message', {
        ...envelope,
        type: 'seed_ansi',
        payload: { chunk: 0, totalChunks: 1, data: 'live-content' },
      });
    });

    await waitFor(() => {
      expect(history.innerHTML).toBe('live-content');
    });

    (socket.emit as jest.Mock).mockClear();

    // Trigger a theme change
    await act(async () => {
      document.documentElement.classList.add('theme-ocean');
    });

    // Only terminal:theme may be emitted — no history reload or re-subscribe
    await waitFor(() => {
      const calls = (socket.emit as jest.Mock).mock.calls;
      expect(calls.some(([event]: [string]) => event === 'terminal:theme')).toBe(true);
      expect(calls.every(([event]: [string]) => event === 'terminal:theme')).toBe(true);
    });

    expect(
      socket.emit.mock.calls.find(([event]: [string]) => event === 'terminal:theme')?.[1],
    ).toEqual({ foregroundHex: '#172b3a', backgroundHex: '#eaf1f5' });
    // Terminal content must survive the retheme
    expect(history.innerHTML).toBe('live-content');

    await act(async () => {
      document.documentElement.classList.remove('theme-ocean');
    });
  });

  it('suppresses duplicate theme emit when two hook instances share the same sessionId (per-session dedup)', () => {
    const mockEmit = jest.fn();
    const mockSocket = {
      connected: true,
      emit: mockEmit,
      on: jest.fn(),
      off: jest.fn(),
    } as unknown as Socket;

    const isSubscribedRef1 = { current: false };
    const isSubscribedRef2 = { current: false };

    type AppThemeProp = Parameters<typeof useTerminalThemeSync>[1];

    const { result: result1, rerender: rerender1 } = renderHook(
      ({ appTheme }: { appTheme: AppThemeProp }) =>
        useTerminalThemeSync('shared-session', appTheme, isSubscribedRef1, mockSocket),
      { initialProps: { appTheme: 'dark' as AppThemeProp } },
    );

    const { result: result2, rerender: rerender2 } = renderHook(
      ({ appTheme }: { appTheme: AppThemeProp }) =>
        useTerminalThemeSync('shared-session', appTheme, isSubscribedRef2, mockSocket),
      { initialProps: { appTheme: 'dark' as AppThemeProp } },
    );

    // Simulate server subscription confirmation for both instances
    act(() => {
      isSubscribedRef1.current = true;
      result1.current.notifySubscribed();
    });
    act(() => {
      isSubscribedRef2.current = true;
      result2.current.notifySubscribed();
    });

    // Each subscribe always re-emits (reconnect correctness)
    const subscribeEmits = mockEmit.mock.calls.filter(([e]: [string]) => e === 'terminal:theme');
    expect(subscribeEmits).toHaveLength(2);

    mockEmit.mockClear();

    // Theme changes to ocean: instance 1 re-renders first → cache miss → emits → sets cache
    rerender1({ appTheme: 'ocean' as AppThemeProp });
    // Instance 2 re-renders with same theme → cache hit → suppressed
    rerender2({ appTheme: 'ocean' as AppThemeProp });

    const themeChangeCalls = mockEmit.mock.calls.filter(([e]: [string]) => e === 'terminal:theme');
    expect(themeChangeCalls).toHaveLength(1);
  });

  // Cross-layer history-ordering regression matrix. These drive the FULL normal lifecycle
  // (subscribe → seed/empty → live output → scroll-up / recovery / disconnect) through the
  // real component + mock socket, rather than injecting an already-enabled history gate.
  // They assert observable outcomes (emitted requests, written content, xterm reset); the
  // narrow-layer math (detector gesture/cooldown/visibility, owner dirtiness) is proven in
  // scroll-history-detector.spec.ts / terminal-history-sync.spec.ts / the hook specs.
  describe('cross-layer history ordering regressions', () => {
    // Every scenario drives the 100ms scroll poll and other timers via fake timers; the shared
    // afterEach restores real timers. renderTerminal(true) assumes fake timers are already active.
    beforeEach(() => {
      jest.useFakeTimers();
    });

    const message = (type: string, payload: unknown) => ({
      topic: 'terminal/chat-session',
      ts: new Date().toISOString(),
      type,
      payload,
    });

    const getTerminal = () => {
      const { Terminal } = jest.requireMock('@xterm/xterm');
      return Terminal.mock.results.at(-1)?.value;
    };

    const reconnectSocket = (socket: MockSocket) => {
      socket.connected = false;
      socket.trigger('disconnect');
      socket.connected = true;
      socket.trigger('connect');
    };

    const historyRequestCount = (socket: MockSocket) =>
      socket.emit.mock.calls.filter(([e]: [string]) => e === 'terminal:request_full_history')
        .length;

    const lastCorrelationId = (socket: MockSocket): string | undefined => {
      const call = [...socket.emit.mock.calls]
        .reverse()
        .find(([e]: [string]) => e === 'terminal:request_full_history');
      return (call?.[1] as { correlationId?: string })?.correlationId;
    };

    // Drive a genuine bottom→scroll-up excursion: establish at-bottom, stamp a real user
    // gesture (Shift+PageUp), then move the viewport up so the 100ms poll detects it.
    const scrollUp = async (terminal: ReturnType<typeof getTerminal>) => {
      const container = terminal.open.mock.calls[0]?.[0] as HTMLElement | undefined;
      terminal.buffer.active.baseY = 10;
      terminal.buffer.active.viewportY = 10;
      await act(async () => {
        jest.advanceTimersByTime(150);
      });
      await act(async () => {
        container?.dispatchEvent(
          new KeyboardEvent('keydown', {
            shiftKey: true,
            code: 'PageUp',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      terminal.buffer.active.viewportY = 0;
      await act(async () => {
        jest.advanceTimersByTime(150);
      });
    };

    const seedLineProvider = async (
      socket: MockSocket,
      opts: { refreshable?: boolean; hasHistory?: boolean } = {},
    ) => {
      await act(async () => {
        socket.trigger(
          'message',
          message('subscribed', {
            currentSequence: 0,
            replayStatus: 'seed',
            historyRefreshable: opts.refreshable ?? true,
            sequenceEpoch: 'epoch-A',
          }),
        );
        socket.trigger(
          'message',
          message('seed_ansi', {
            chunk: 0,
            totalChunks: 1,
            data: 'seed',
            hasHistory: opts.hasHistory ?? true,
          }),
        );
      });
    };

    it('S1: a non-truncated line seed does not suppress a later scroll-up refresh', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();

      // hasHistory:false = the seed was NOT truncated. Under the regression this pinned the
      // gate off forever; now capability comes from the subscribed ack, so refresh survives.
      await seedLineProvider(socket, { refreshable: true, hasHistory: false });
      await act(async () => {
        socket.trigger('message', message('data', { data: 'later', sequence: 3 }));
      });

      await scrollUp(terminal);

      expect(historyRequestCount(socket)).toBe(1);
    });

    it('S2b: an empty capture adopts its non-zero watermark for reconnect replay', async () => {
      const { socket, history } = await renderTerminal(true);
      const terminal = getTerminal();

      await act(async () => {
        socket.trigger(
          'message',
          message('subscribed', {
            currentSequence: 0,
            replayStatus: 'seed',
            historyRefreshable: true,
            sequenceEpoch: 'epoch-A',
          }),
        );
        // This row renders while the empty capture is still in flight, but reconnect sequence
        // adoption is deliberately frozen until the successful completion watermark arrives.
        socket.trigger('message', message('data', { data: 'LIVE', sequence: 1 }));
        socket.trigger('message', message('seed_empty', { capturedSequence: 1 }));
      });

      expect(terminal.reset).not.toHaveBeenCalled();
      expect(history.textContent).toContain('LIVE');

      socket.emit.mockClear();
      socket.connected = false;
      await act(async () => {
        socket.trigger('disconnect');
      });
      socket.connected = true;
      await act(async () => {
        socket.trigger('connect');
      });

      const subscribeCall = socket.emit.mock.calls.find(
        ([e]: [string]) => e === 'terminal:subscribe',
      );
      expect(subscribeCall?.[1]).toMatchObject({
        sessionId: 'chat-session',
        lastSequence: 1,
        sequenceEpoch: 'epoch-A',
      });
    });

    it('S3: no history request while the seed replacement write is still unsettled', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();
      holdXtermWriteCallbacks = true;

      await seedLineProvider(socket, { refreshable: true, hasHistory: true });
      // A live frame observed during the still-unsettled capture makes state dirty…
      await act(async () => {
        socket.trigger('message', message('data', { data: 'x', sequence: 2 }));
      });

      await scrollUp(terminal);
      // …but history cannot emit before the replacement write settles.
      expect(historyRequestCount(socket)).toBe(0);

      // Settle the held seed write.
      await act(async () => {
        heldXtermWriteCallbacks.shift()?.();
      });
      holdXtermWriteCallbacks = false;

      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);
    });

    it('S4: capturedSequence 0 is a baseline — no recapture until new output is observed', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();

      await act(async () => {
        socket.trigger(
          'message',
          message('subscribed', {
            currentSequence: 0,
            replayStatus: 'seed',
            historyRefreshable: true,
          }),
        );
        socket.trigger('message', message('seed_empty', { capturedSequence: 0 }));
      });

      // Unchanged bottom→history re-entry: baseline 0, nothing newer observed → no request.
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(0);

      // New output advances latest-observed past the baseline → now dirty.
      await act(async () => {
        socket.trigger('message', message('data', { data: 'new', sequence: 1 }));
      });
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);
    });

    it('S4b: an accepted full_history at capturedSequence 0 commits a baseline across the async write window with no duplicate request', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();

      await seedLineProvider(socket, { refreshable: true, hasHistory: true });

      // A fresh non-empty seed leaves the baseline unset (null), so the first bottom→history
      // excursion is eligible and emits exactly one request.
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);
      const token = lastCorrelationId(socket);
      expect(token).toBeDefined();

      // The accepted response carries capturedSequence 0. Hold its replacement write so the
      // pre-write/post-write ordering window is observable: 0 must be treated as a real
      // baseline, not "unset".
      holdXtermWriteCallbacks = true;
      await act(async () => {
        socket.trigger(
          'message',
          message('full_history', { history: 'HIST', capturedSequence: 0, correlationId: token }),
        );
      });

      // Pre-write: the attempt is still in-flight (replacement write unsettled) → a further
      // excursion admits no second request.
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);

      // Settle the held replacement write → the baseline commits at sequence 0.
      await act(async () => {
        heldXtermWriteCallbacks.shift()?.();
      });
      holdXtermWriteCallbacks = false;

      // Drain the post-request cooldown so the following assertions isolate baseline/dirtiness
      // rather than passing merely because the 2s cooldown is still active.
      await act(async () => {
        jest.advanceTimersByTime(HISTORY_REQUEST_COOLDOWN_MS + 100);
      });

      // Post-write: an unchanged bottom→history re-entry sees baseline 0 with nothing newer
      // observed → no recapture (baseline, not cooldown).
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);

      // Only genuinely newer output past the baseline re-dirties state and admits a fresh
      // request — proving 0 was an established baseline, not a perpetual "unset" that recaptures.
      await act(async () => {
        socket.trigger('message', message('data', { data: 'newer', sequence: 1 }));
      });
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(2);
    });

    it('S5: recovery replaces content and adopts its own baseline/watermark; a superseded late full_history is ignored', async () => {
      const { socket, history } = await renderTerminal(true);
      const terminal = getTerminal();

      await seedLineProvider(socket, { refreshable: true, hasHistory: true });
      await act(async () => {
        socket.trigger('message', message('data', { data: 'A', sequence: 3 }));
      });

      await scrollUp(terminal);
      const token = lastCorrelationId(socket);
      expect(token).toBeDefined();
      expect(historyRequestCount(socket)).toBe(1);

      // Recovery supersedes the in-flight history attempt.
      await act(async () => {
        socket.trigger('message', message('resync_required', { currentSequence: 50 }));
      });

      // Deliver the recovery seed but HOLD its replacement write so the mid-recovery window is
      // observable. The seed text is written immediately; only the completion callback (which
      // commits the baseline/watermark and settles the lifecycle) is deferred.
      holdXtermWriteCallbacks = true;
      const requestsBeforeRecoverySeed = historyRequestCount(socket);
      await act(async () => {
        socket.trigger(
          'message',
          message('seed_ansi', {
            chunk: 0,
            totalChunks: 1,
            data: 'RECOVERED',
            sequenceEpoch: 'epoch-A',
            recoveryEpoch: 1,
            capturedSequence: 55,
          }),
        );
      });

      // While recovery is still unsettled (phase = recovery), no scroll-up may emit a request.
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(requestsBeforeRecoverySeed);

      // Settle the recovery replacement write → recovery content is applied and the recovery
      // capture (55) becomes the baseline and reconnect watermark.
      await act(async () => {
        heldXtermWriteCallbacks.shift()?.();
      });
      holdXtermWriteCallbacks = false;
      expect(history.textContent).toContain('RECOVERED');

      // The late response for the now-superseded pre-recovery attempt must be ignored: it may
      // not rewrite xterm, and its sequence (40) must not be adopted as the baseline.
      const contentBeforeLate = history.textContent;
      await act(async () => {
        socket.trigger(
          'message',
          message('full_history', {
            history: 'STALE-HISTORY',
            capturedSequence: 40,
            correlationId: token,
          }),
        );
      });
      expect(history.textContent).toBe(contentBeforeLate);
      expect(history.textContent).toContain('RECOVERED');
      expect(history.textContent).not.toContain('STALE-HISTORY');

      // The reconnect replays from the applied recovery capture (55) — never the late
      // response's 40, nor the pre-recovery applied 3.
      socket.emit.mockClear();
      socket.connected = false;
      await act(async () => {
        socket.trigger('disconnect');
      });
      socket.connected = true;
      await act(async () => {
        socket.trigger('connect');
      });

      const subscribeCall = socket.emit.mock.calls.find(
        ([e]: [string]) => e === 'terminal:subscribe',
      );
      expect(subscribeCall?.[1]).toMatchObject({
        sessionId: 'chat-session',
        lastSequence: 55,
        sequenceEpoch: 'epoch-A',
      });
    });

    it('S6: disconnect preserves the applied watermark; no request offline; reconnect replays from it', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();

      await seedLineProvider(socket, { refreshable: true, hasHistory: true });
      // An APPLIED live frame advances the reconnect watermark to 5.
      await act(async () => {
        socket.trigger('message', message('data', { data: 'A', sequence: 5 }));
      });

      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(1);

      // A newer frame arrives while the request is in-flight → buffered (unapplied).
      await act(async () => {
        socket.trigger('message', message('data', { data: 'B', sequence: 9 }));
      });

      // Disconnect: clears the in-flight latch; no request may emit while offline.
      socket.connected = false;
      await act(async () => {
        socket.trigger('disconnect');
      });
      const countAtDisconnect = historyRequestCount(socket);
      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(countAtDisconnect);

      // Reconnect: the subscribe replays from the last APPLIED sequence (5), never the
      // buffered-but-unapplied 9.
      socket.emit.mockClear();
      socket.connected = true;
      await act(async () => {
        socket.trigger('connect');
      });

      const subscribeCall = socket.emit.mock.calls.find(
        ([e]: [string]) => e === 'terminal:subscribe',
      );
      expect(subscribeCall?.[1]).toMatchObject({
        sessionId: 'chat-session',
        lastSequence: 5,
        sequenceEpoch: 'epoch-A',
      });
    });

    it('keeps the reconnect cursor when a covered acknowledgement arrives during recovery', async () => {
      const { socket, history } = await renderTerminal(true);
      await seedLineProvider(socket);
      const reconnect = () => reconnectSocket(socket);

      act(() => {
        socket.trigger('message', message('data', { data: 'applied', sequence: 5 }));
        socket.trigger('message', message('resync_required', { currentSequence: 6 }));
        reconnect();
        socket.trigger(
          'message',
          message('subscribed', {
            currentSequence: 6,
            replayStatus: 'covered',
            sequenceEpoch: 'epoch-A',
          }),
        );
        socket.trigger('message', message('data', { data: 'discarded', sequence: 6 }));
        socket.trigger('message', message('seed_empty', { capturedSequence: 6 }));
      });
      expect(history.textContent).toBe('seedapplied');

      socket.emit.mockClear();
      act(reconnect);

      expect(socket.emit).toHaveBeenCalledWith(
        'terminal:subscribe',
        expect.objectContaining({ lastSequence: 5, sequenceEpoch: 'epoch-A' }),
      );
    });

    describe('recovery after a seed acknowledgement on reconnect', () => {
      // Mount ChatTerminal to test wire ordering and screen writes through the same handlers.
      const setup = async ({ totalChunks = 1, settle = true } = {}) => {
        const { socket, history } = await renderTerminal(true);
        const send = (type: string, payload: unknown) =>
          socket.trigger('message', message(type, payload));
        const acknowledge = () =>
          send('subscribed', {
            currentSequence: 4,
            sequenceEpoch: 'epoch-A',
            replayStatus: 'seed',
          });
        const reconnect = () => reconnectSocket(socket);
        const finishRecovery = (data: string) =>
          send('seed_ansi', {
            chunk: 0,
            totalChunks: 1,
            data,
            sequenceEpoch: 'epoch-A',
            recoveryEpoch: 1,
            capturedSequence: 5,
          });
        const sent = (event: string) => socket.emit.mock.calls.filter(([name]) => name === event);

        act(() => {
          acknowledge();
          send('seed_ansi', { chunk: 0, totalChunks, data: 'old snapshot\n' });
          if (settle) jest.advanceTimersByTime(400);
        });
        socket.emit.mockClear();
        return { socket, history, send, acknowledge, reconnect, finishRecovery, sent };
      };

      it.each([
        { kind: 'nonempty', snapshot: 'ONLY_ONCE\n' },
        { kind: 'empty', snapshot: '' },
      ])('uses the $kind recovery snapshot and applies later output once', async ({ snapshot }) => {
        const { socket, history, send, acknowledge, reconnect, finishRecovery, sent } =
          await setup();

        act(() => {
          reconnect();
          acknowledge();
          send('data', { data: 'ONLY_ONCE\n', sequence: 5 });
        });

        expect(socket.emit).toHaveBeenCalledWith(
          'terminal:subscribe',
          expect.objectContaining({ lastSequence: undefined, sequenceEpoch: undefined }),
        );
        expect(sent('terminal:resync_request')).toEqual([
          [
            'terminal:resync_request',
            { sessionId: 'chat-session', reason: 'client_write_overflow' },
          ],
        ]);
        expect(history.textContent).toBe('old snapshot\n');

        act(() => finishRecovery(snapshot));
        expect(history.textContent).toBe(snapshot);
        expect(sent('terminal:resync_complete')).toEqual([
          [
            'terminal:resync_complete',
            {
              sessionId: 'chat-session',
              sequenceEpoch: 'epoch-A',
              recoveryEpoch: 1,
              capturedSequence: 5,
            },
          ],
        ]);

        act(() => send('data', { data: 'covered tail\n', sequence: 6 }));
        expect(history.textContent).toBe(snapshot + 'covered tail\n');
      });

      it('discards ordinary seed messages that cross the recovery request', async () => {
        const { history, send, acknowledge, reconnect, finishRecovery, sent } = await setup({
          settle: false,
        });

        act(() => {
          reconnect();
          acknowledge();
          send('seed_ansi', { chunk: 0, totalChunks: 2, data: 'leftover ' });
          send('seed_ansi', { chunk: 1, totalChunks: 2, data: 'snapshot' });
          send('seed_empty', { capturedSequence: 4 });
          jest.advanceTimersByTime(400);
        });
        expect(history.textContent).toBe('old snapshot\n');
        expect(sent('terminal:restore_viewport_modes')).toHaveLength(0);

        act(() => {
          finishRecovery('recovered');
          jest.advanceTimersByTime(400);
        });
        expect(history.textContent).toBe('recovered');
        expect(sent('terminal:resync_complete')).toHaveLength(1);
        expect(sent('terminal:restore_viewport_modes')).toEqual([
          ['terminal:restore_viewport_modes', { sessionId: 'chat-session' }],
        ]);
      });

      it('requests recovery again after the server closes a socket without a seed', async () => {
        const { history, send, acknowledge, reconnect, finishRecovery, sent } = await setup();

        act(() => {
          reconnect();
          acknowledge();
        });
        expect(sent('terminal:resync_request')).toHaveLength(1);
        act(() => {
          reconnect();
          acknowledge();
        });
        expect(sent('terminal:subscribe')).toHaveLength(2);
        expect(sent('terminal:resync_request')).toHaveLength(2);

        act(() => {
          finishRecovery('recovered\n');
          send('data', { data: 'live output', sequence: 6 });
        });
        expect(history.textContent).toBe('recovered\nlive output');
      });

      it('retires the old assembly timer when an ordinary seed was interrupted', async () => {
        const { history, send, acknowledge, reconnect, finishRecovery, sent } = await setup({
          totalChunks: 2,
        });
        act(() => {
          send('data', { data: 'staged on the previous socket', sequence: 5 });
          reconnect();
          acknowledge();
          jest.advanceTimersByTime(30000);
        });
        expect(sent('terminal:resync_request')).toHaveLength(1);
        expect(history.textContent).toBe('');

        act(() => finishRecovery('recovered'));
        expect(history.textContent).toBe('recovered');
        act(reconnect);
        expect(sent('terminal:subscribe').at(-1)?.[1]).toMatchObject({
          lastSequence: 5,
          sequenceEpoch: 'epoch-A',
        });
      });
    });

    it.each([false, true])(
      'applies healthy covered replay and reports size once with hidden reconnect %s',
      async (hidden) => {
        const { socket, history, viewport } = await renderTerminal(true);
        act(() => {
          socket.trigger(
            'message',
            message('subscribed', {
              currentSequence: 0,
              replayStatus: 'seed',
              sequenceEpoch: 'epoch-A',
            }),
          );
          socket.trigger('message', message('seed_empty', { capturedSequence: 0 }));
        });
        const terminal = getTerminal();
        const observerMock = ResizeObserver as unknown as jest.Mock;
        const observerIndex = observerMock.mock.results.findIndex(({ value }) =>
          value.observe.mock.calls.some(([host]: [HTMLElement]) => host === viewport),
        );
        const [observeResize] = observerMock.mock.calls[observerIndex] as [ResizeObserverCallback];
        const observe = () => observeResize([], {} as ResizeObserver);
        let visible = !hidden;
        Object.defineProperty(viewport, 'offsetParent', {
          configurable: true,
          get: () => (visible ? document.body : null),
        });
        const reconnect = () => reconnectSocket(socket);

        socket.emit.mockClear();
        act(() => {
          observe();
          reconnect();
          Object.assign(terminal, { cols: 89, rows: 28 });
          socket.trigger(
            'message',
            message('subscribed', {
              currentSequence: 7,
              replayStatus: 'covered',
              sequenceEpoch: 'epoch-A',
            }),
          );
          socket.trigger('message', message('data', { data: 'covered replay', sequence: 7 }));
        });

        const resizeCalls = () =>
          socket.emit.mock.calls.filter(([event]) => event === 'terminal:resize');
        if (hidden) {
          expect(resizeCalls()).toEqual([]);
          visible = true;
        }
        act(() => {
          observe();
          jest.advanceTimersByTime(250);
        });

        expect(socket.emit).toHaveBeenCalledWith(
          'terminal:subscribe',
          expect.objectContaining({ lastSequence: 0, sequenceEpoch: 'epoch-A' }),
        );
        expect(history.textContent).toBe('covered replay');
        expect(socket.emit).not.toHaveBeenCalledWith('terminal:resync_request', expect.anything());
        expect(resizeCalls()).toEqual([
          ['terminal:resize', { sessionId: 'chat-session', cols: 89, rows: 28 }],
        ]);

        socket.emit.mockClear();
        act(reconnect);
        expect(socket.emit).toHaveBeenCalledWith(
          'terminal:subscribe',
          expect.objectContaining({ lastSequence: 7, sequenceEpoch: 'epoch-A' }),
        );
      },
    );

    it('starts a new cursor when the terminal view changes sessions', async () => {
      const { socket, utils } = await renderTerminal(true);
      await seedLineProvider(socket);
      act(() => {
        socket.trigger('message', message('data', { data: 'old session output', sequence: 5 }));
      });
      socket.emit.mockClear();

      utils.rerender(<ChatTerminal sessionId="replacement-session" />);
      act(() => jest.advanceTimersByTime(0));

      expect(socket.emit).toHaveBeenCalledWith(
        'terminal:subscribe',
        expect.objectContaining({
          sessionId: 'replacement-session',
          lastSequence: undefined,
          sequenceEpoch: undefined,
        }),
      );
    });

    it('S8: an alternate-screen provider stays non-refreshable (no scroll-up request)', async () => {
      const { socket } = await renderTerminal(true);
      const terminal = getTerminal();

      await seedLineProvider(socket, { refreshable: false, hasHistory: false });
      await act(async () => {
        socket.trigger('message', message('data', { data: 'more', sequence: 4 }));
      });

      await scrollUp(terminal);
      expect(historyRequestCount(socket)).toBe(0);
    });
  });
});
