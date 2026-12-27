/**
 * @jest-environment-options {"customExportConditions": ["node", "node-addons"]}
 */
// The real form, socket.io client, socket.io server, TerminalGateway and TerminalIOService. A TCP
// proxy between them can go silent, which is what sleep or a network change does to the socket.
// Only tmux, xterm and the capture stream are fakes.
import { createServer, type Server as HttpServer } from 'node:http';
import {
  connect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket as TcpSocket,
} from 'node:net';
import * as nodeTimers from 'node:timers';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Server } from 'socket.io';
import { io, type Socket } from 'socket.io-client';
import { TerminalGateway } from '@/modules/terminal/gateways/terminal.gateway';
import { HumanPromptInputService } from '@/modules/terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '@/modules/terminal/services/human-prompt-state.service';
import {
  CliForegroundExecutor,
  type CannedResponse,
} from '@/modules/terminal/services/process-executor/fake-process-executor';
import type { ProcessExecutorOptions } from '@/modules/terminal/services/process-executor/process-executor.port';
import { PromptNotClearError } from '@/modules/terminal/services/terminal-io/delivery';
import { TerminalIOService } from '@/modules/terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '@/modules/terminal/services/terminal-session/terminal-session-registry';
import { TerminalStreamService } from '@/modules/terminal/services/terminal-stream.service';
import { ToastProvider } from '@/ui/components/ui/toast';
import { Toaster } from '@/ui/components/ui/toaster';
import { toast, useToast } from '@/ui/hooks/use-toast';
import { setAppSocket } from '@/ui/lib/socket';
import { TerminalWindowsProvider } from '@/ui/terminal-windows';
import { ChatTerminal } from './ChatTerminal';

jest.mock('@xterm/xterm/css/xterm.css', () => ({}), { virtual: true });
jest.mock('@xterm/xterm', () => {
  const subscription = () => ({ dispose: () => {} });
  return {
    Terminal: jest.fn(() => ({
      loadAddon: () => {},
      open: () => {},
      write: (_data: string, done?: () => void) => done?.(),
      reset: () => {},
      clear: () => {},
      dispose: () => {},
      focus: () => {},
      scrollLines: () => {},
      scrollToBottom: () => {},
      scrollToLine: () => {},
      attachCustomKeyEventHandler: () => {},
      attachCustomWheelEventHandler: () => {},
      onScroll: subscription,
      onKey: subscription,
      onData: subscription,
      onSelectionChange: subscription,
      hasSelection: () => false,
      getSelection: () => '',
      clearSelection: () => {},
      parser: { registerOscHandler: () => {} },
      rows: 24,
      cols: 80,
      element: null,
      options: { scrollback: 10000 },
      modes: { mouseTrackingMode: 'none', bracketedPasteMode: false },
      buffer: { active: { viewportY: 0, baseY: 0, cursorY: 0, length: 0 } },
    })),
  };
});

// The server code calls `unref()` on its timers, and jsdom timers are plain numbers. Unlike those,
// Node timers outlive the jsdom window, so the file clears them itself.
const timers: NodeJS.Timeout[] = [];
const track = (timer: NodeJS.Timeout) => (timers.push(timer), timer);
Object.assign(globalThis, {
  setTimeout: (...args: Parameters<typeof nodeTimers.setTimeout>) =>
    track(nodeTimers.setTimeout(...args)),
  setInterval: (...args: Parameters<typeof nodeTimers.setInterval>) =>
    track(nodeTimers.setInterval(...args)),
  clearTimeout: nodeTimers.clearTimeout,
  clearInterval: nodeTimers.clearInterval,
});
afterAll(() => timers.forEach((timer) => nodeTimers.clearTimeout(timer)));

const SESSION = '00000000-0000-4000-8000-000000000001';
const NOT_CONFIRMED = 'Check the terminal before you send again.';

/** Records what reaches the agent: each pasted text and each key. */
class Tmux extends CliForegroundExecutor {
  readonly received: string[] = [];
  presence: CannedResponse = { type: 'success' };
  failPaste = false;
  holdPaste: Promise<void> | null = null;
  private buffer = '';

  override async run(options: ProcessExecutorOptions) {
    const [, command, ...args] = options.argv;
    if (command === 'has-session') this.enqueueResponse(this.presence);
    if (command === 'load-buffer')
      this.buffer = String(options.input).replace(/\x1b\[20[01]~/g, '');
    if (command === 'paste-buffer') {
      if (this.holdPaste) await this.holdPaste;
      if (this.failPaste) this.enqueueResponse({ type: 'failure', stderr: 'lost' });
      else this.received.push(this.buffer);
    }
    if (command === 'send-keys') this.received.push(`<${args.at(-1)}>`);
    return super.run(options);
  }
}

interface Link {
  browser: TcpSocket;
  server: TcpSocket;
}

let tmux: Tmux;
let registry: TerminalSessionRegistry;
let gateway: TerminalGateway;
let http: HttpServer;
let sockets: Server;
let proxy: ReturnType<typeof createTcpServer>;
let links: Link[];
/** Which direction the proxy drops without closing the connection. */
let silent: { toServer: boolean; toBrowser: boolean };
let client: Socket;
/** Every `terminal:input` payload that the server got, with its request ID. */
let inputs: Array<{ kind?: string; requestId?: string; data: string }>;
let beforeInput: () => void;

beforeEach(async () => {
  global.ResizeObserver = jest.fn(() => ({
    observe: () => {},
    disconnect: () => {},
    unobserve: () => {},
  })) as never;
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ terminal: { inputMode: 'form' } }),
  })) as never;
  tmux = new Tmux();
  inputs = [];
  beforeInput = () => {};
  links = [];
  silent = { toServer: false, toBrowser: false };

  const promptState = new HumanPromptStateService();
  registry = new TerminalSessionRegistry(undefined, promptState);
  registry.create(SESSION, 'tmux_form');
  gateway = new TerminalGateway(
    new TerminalStreamService({ registerStatsProvider: () => {} } as never),
    {} as never,
    {
      isStreaming: () => true,
      getDimensions: () => ({ cols: 80, rows: 24 }),
      resize: () => {},
      stopStreaming: () => {},
      cancelRedraw: () => {},
    } as never,
    {
      resolveSeedingConfig: () => ({ maxBytes: 1000 }),
      emitSeedToClient: async () => undefined,
      hasCaptureSource: () => true,
    } as never,
    new TerminalIOService(tmux, { publish: () => {} } as never, promptState, {
      getFollowNoteEnabled: () => false,
    } as never),
    new HumanPromptInputService(promptState, new EventEmitter2()),
    registry,
    {
      retireConfirmedLoss: () => {},
      getProviderNameAtLaunch: () => null,
      getDescriptor: () => ({
        sessionId: SESSION,
        tmuxSessionName: 'tmux_form',
        usesAlternateScreen: false,
      }),
    } as never,
    {} as never,
    {
      registerSocket: () => {},
      removeSocket: () => {},
      removeLane: () => {},
      removeSession: () => {},
      dispose: () => {},
    } as never,
    {} as never,
    {} as never,
    0,
  );
  http = createServer();
  sockets = new Server(http, { transports: ['websocket'], pingInterval: 120_000 });
  gateway.server = sockets as never;
  sockets.on('connection', (socket) => {
    gateway.handleConnection(socket);
    socket.on('disconnect', () => gateway.handleDisconnect(socket));
    socket.on('terminal:subscribe', (payload) => void gateway.handleSubscribe(socket, payload));
    socket.on('terminal:focus', (payload) => gateway.handleFocus(socket, payload));
    socket.on('terminal:input', async (payload, answer) => {
      inputs.push(payload);
      beforeInput();
      const result = await gateway.handleInput(socket, payload);
      answer?.(result);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));

  proxy = createTcpServer((browser) => {
    const server = connect((http.address() as AddressInfo).port, '127.0.0.1');
    browser.on('data', (data) => !silent.toServer && server.write(data));
    server.on('data', (data) => !silent.toBrowser && browser.write(data));
    for (const [one, other] of [
      [browser, server],
      [server, browser],
    ]) {
      one.on('error', () => {});
      one.on('close', () => other.destroy());
    }
    links.push({ browser, server });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));

  client = io(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, {
    transports: ['websocket'],
    reconnectionDelay: 20,
    reconnectionDelayMax: 20,
  });
  setAppSocket(client);
});

afterEach(async () => {
  // The toast store outlives a test.
  const { result, unmount } = renderHook(() => useToast());
  act(() => result.current.dismiss());
  unmount();
  cleanup();
  client?.disconnect();
  setAppSocket(null);
  gateway.onModuleDestroy();
  registry.dispose(SESSION);
  await sockets.close();
  for (const { browser, server } of links) {
    browser.destroy();
    server.destroy();
  }
  await new Promise((resolve) => proxy.close(resolve));
  jest.restoreAllMocks();
});

const view = (open = true) => (
  <ToastProvider>
    <TerminalWindowsProvider>
      {open && <ChatTerminal sessionId={SESSION} agentId="agent" />}
    </TerminalWindowsProvider>
    <Toaster />
  </ToastProvider>
);

const openToasts = () => [...document.querySelectorAll('li[data-state="open"]')];
/** How many open messages contain the text. */
const shown = (text: string) =>
  openToasts().filter((toast) => toast.textContent?.includes(text)).length;
const warning = () => screen.queryByText(/It may have arrived\. Check the terminal/);
const realNow = Date.now.bind(Date);
/** Sets the clock of the browser and of the server ahead; no timer runs early. */
const passTime = (ms: number) =>
  void jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ms);
const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Type command...');
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const press = () => fireEvent.keyDown(box(), { key: 'Enter' });
const ready = () => waitFor(() => expect(box()).not.toHaveAttribute('readonly'));
const idle = () =>
  waitFor(() => expect(screen.queryByRole('button', { name: 'Sending…' })).toBeNull(), {
    timeout: 3000,
  });
const settle = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function openForm(text = 'please stop') {
  const utils = render(view());
  await screen.findByPlaceholderText('Type command...');
  await ready();
  type(text);
  return utils;
}

/** The connection dies; the browser then connects and subscribes again. */
async function reconnect() {
  const gone = new Promise<void>((resolve) => client.once('disconnect', () => resolve()));
  const back = new Promise<void>((resolve) => client.once('connect', resolve));
  await act(async () => {
    for (const { browser } of links) browser.destroy();
    await gone;
    silent = { toServer: false, toBrowser: false };
    await back;
  });
  await ready();
}

/** The server delivers the text, but its answer never arrives. */
async function loseAnswer(text = 'please stop') {
  await openForm(text);
  silent.toBrowser = true;
  press();
  await waitFor(() => expect(tmux.received).toEqual([text, '<Enter>']), { timeout: 3000 });
  await reconnect();
  await idle();
  expect(box()).toHaveValue(text);
  expect(shown(NOT_CONFIRMED)).toBe(1);
}

it('removes the text only after the server delivered it with Enter', async () => {
  await openForm();
  press();
  expect(box()).toHaveValue('please stop');
  expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
  expect(warning()).toBeNull();
  await idle();
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
  expect(box()).toHaveValue('');
  expect(warning()).toBeNull();
  expect(inputs).toEqual([expect.objectContaining({ kind: 'form-text', data: 'please stop' })]);
});

it('keeps the text when the connection was dead before Send', async () => {
  await openForm();
  silent = { toServer: true, toBrowser: true };
  expect(client.connected).toBe(true);
  press();
  await settle(50);
  await reconnect();
  await idle();
  expect(box()).toHaveValue('please stop');
  expect(shown(NOT_CONFIRMED)).toBe(1);
  expect(tmux.received).toEqual([]);
});

it('keeps the text and writes nothing at the reconnect when the ping expired before Send', async () => {
  await openForm();
  // After sleep the clock is ahead, but no timer has run yet.
  passTime(10 * 60_000);
  const back = new Promise<void>((resolve) => client.once('connect', resolve));
  press();
  await act(() => back);
  await ready();
  await idle();
  await settle(400);
  expect(inputs).toHaveLength(1);
  expect(box()).toHaveValue('please stop');
  expect(shown('Message not sent')).toBe(1);
  expect(tmux.received).toEqual([]);
});

it('keeps the text and says why while the agent waits for an answer, and sends it after that', async () => {
  const deliver = jest.spyOn(TerminalIOService.prototype, 'deliverImmediate');
  deliver.mockRejectedValueOnce(new PromptNotClearError('provider_prompt'));
  await openForm();
  press();
  await waitFor(() => expect(shown('Message not sent')).toBe(1));
  expect(shown('press Escape to close the prompt. Then send again.')).toBe(1);
  expect(box()).toHaveValue('please stop');
  expect(warning()).toBeNull();
  expect(tmux.received).toEqual([]);

  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
  expect(new Set(inputs.map(({ requestId }) => requestId)).size).toBe(2);
});

it('confirms a lost answer with a second press and does not deliver again', async () => {
  await loseAnswer();
  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(inputs.map(({ requestId }) => requestId)).toEqual([
    inputs[0].requestId,
    inputs[0].requestId,
  ]);
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
  await waitFor(() => expect(shown(NOT_CONFIRMED)).toBe(0));
  expect(warning()).toBeNull();
});

it('keeps the warning in the form when other messages remove the toast', async () => {
  await loseAnswer();
  act(() => ['one', 'two', 'three'].forEach((title) => void toast({ title })));
  expect(shown(NOT_CONFIRMED)).toBe(0);
  expect(warning()?.closest('[role="alert"]')).toBeVisible();
});

it('moves Enter to "Send again" once the server can have forgotten the message', async () => {
  await loseAnswer();
  passTime(61_000);
  press();
  const again = screen.getByRole('button', { name: 'Send again' });
  expect(again).toHaveFocus();
  // A held Enter repeats on the focused button; the browser clicks unless that is prevented.
  expect(fireEvent.keyDown(again, { key: 'Enter', repeat: true })).toBe(false);
  expect(fireEvent.keyDown(again, { key: 'Enter' })).toBe(true);
  await settle(50);
  expect(inputs).toHaveLength(1);

  fireEvent.click(again);
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(inputs).toHaveLength(2);
  expect(tmux.received).toEqual(['please stop', '<Enter>', 'please stop', '<Enter>']);
  expect(warning()).toBeNull();
});

it('counts the 60 seconds from the first press, also after a repeated one', async () => {
  await loseAnswer();
  passTime(50_000);
  silent.toBrowser = true;
  press();
  await waitFor(() => expect(inputs).toHaveLength(2));
  await reconnect();
  await idle();
  passTime(65_000);
  press();
  await settle(50);
  expect(inputs).toHaveLength(2);
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
  expect(screen.getByRole('button', { name: 'Send again' })).toHaveFocus();
});

it('keeps the warning after an edit, and Enter then sends the new text', async () => {
  await loseAnswer();
  passTime(61_000);
  type('please stop now');
  expect(warning()).toBeVisible();
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(inputs[1].requestId).not.toBe(inputs[0].requestId);
  expect(tmux.received.slice(2)).toEqual(['please stop now', '<Enter>']);
  expect(warning()).toBeNull();
});

it('sends the same words again when the user typed them again', async () => {
  await loseAnswer();
  type('');
  expect(warning()).toBeNull();
  type('please stop');
  press();
  await idle();
  expect(inputs[1].requestId).not.toBe(inputs[0].requestId);
  expect(tmux.received).toEqual(['please stop', '<Enter>', 'please stop', '<Enter>']);
  expect(box()).toHaveValue('');
});

it('keeps the ID when the second press is refused, so a third one still delivers nothing', async () => {
  await loseAnswer();
  beforeInput = () => {
    beforeInput = () => {};
    const session = registry.get(SESSION)!;
    session.subscribe('other-window');
    session.claimAuthority('other-window');
  };
  press();
  await idle();
  expect(box()).toHaveValue('please stop');
  expect(shown('Message not sent')).toBe(0);
  expect(shown(NOT_CONFIRMED)).toBe(1);

  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(new Set(inputs.map(({ requestId }) => requestId)).size).toBe(1);
  expect(inputs).toHaveLength(3);
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
});

it('keeps the text when another window takes the terminal, and the next press works', async () => {
  await openForm();
  beforeInput = () => {
    beforeInput = () => {};
    const session = registry.get(SESSION)!;
    session.subscribe('other-window');
    session.claimAuthority('other-window');
  };
  press();
  await idle();
  expect(shown('Message not sent')).toBe(1);
  expect(shown(NOT_CONFIRMED)).toBe(0);
  expect(box()).toHaveValue('please stop');
  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
});

it('keeps the text when tmux gives no clear answer, and Enter then sends with a new ID', async () => {
  await openForm();
  tmux.presence = { type: 'timeout' };
  press();
  await idle();
  expect(box()).toHaveValue('please stop');
  expect(shown('Message not sent')).toBe(1);
  expect(warning()).toBeNull();

  tmux.presence = { type: 'success' };
  press();
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(inputs[1].requestId).not.toBe(inputs[0].requestId);
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
});

// The server would only repeat the stored failure, so the next send needs a new ID and could be a
// second copy: Enter does not start it.
it('keeps the text when the paste failed, and only the button sends it with a new ID', async () => {
  await openForm();
  tmux.failPaste = true;
  press();
  await idle();
  expect(box()).toHaveValue('please stop');
  expect(shown('Could not confirm')).toBe(1);

  tmux.failPaste = false;
  press();
  const again = screen.getByRole('button', { name: 'Send again' });
  expect(again).toHaveFocus();
  await settle(50);
  expect(inputs).toHaveLength(1);
  fireEvent.click(again);
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(inputs[1].requestId).not.toBe(inputs[0].requestId);
  expect(tmux.received).toEqual(['please stop', '<Enter>']);
});

it('empties the box and says that the message was not sent when the session is gone', async () => {
  await openForm();
  tmux.presence = { type: 'failure', stderr: "can't find session: tmux_form" };
  press();
  await waitFor(() => expect(shown('Message not sent')).toBe(1));
  expect(box()).toHaveValue('');
  expect(tmux.received).toEqual([]);
});

it('removes only the sent text and ignores Enter while it waits', async () => {
  await openForm('first');
  let release!: () => void;
  tmux.holdPaste = new Promise((resolve) => (release = resolve));
  press();
  type('first and more');
  box().setSelectionRange(9, 9);
  press();
  fireEvent.submit(box().form!);
  release();
  await idle();
  expect(box()).toHaveValue(' and more');
  expect(box().selectionStart).toBe(4);
  expect(tmux.received).toEqual(['first', '<Enter>']);
  expect(inputs).toHaveLength(1);
});

it('leaves the box as it is when the start of the text changed while it waited', async () => {
  await openForm('first');
  let release!: () => void;
  tmux.holdPaste = new Promise((resolve) => (release = resolve));
  press();
  type('the first');
  release();
  await idle();
  expect(box()).toHaveValue('the first');
});

it.each([
  ['confirmed', false, ''],
  ['not confirmed', true, 'please stop'],
])('takes a result that is %s while the window is minimized', async (_name, fails, expected) => {
  const { rerender } = await openForm();
  let release!: () => void;
  tmux.holdPaste = new Promise((resolve) => (release = resolve));
  tmux.failPaste = fails;
  press();
  rerender(view(false));
  release();
  await settle(500);
  expect(shown(NOT_CONFIRMED)).toBe(fails ? 1 : 0);

  rerender(view());
  await screen.findByPlaceholderText('Type command...');
  await ready();
  expect(box()).toHaveValue(expected);
  expect(Boolean(warning())).toBe(fails);
  expect(inputs).toHaveLength(1);
});
