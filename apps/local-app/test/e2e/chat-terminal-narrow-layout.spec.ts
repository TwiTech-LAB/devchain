import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ActiveSession, TranscriptSummary } from '../../src/ui/lib/sessions';
import type { AgentTimeBufferSnapshotWire } from '../../src/ui/lib/epic-time';

// A browser is needed to measure flex overflow and the grid produced by xterm's fit addon.
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';
const WORKSPACE_ID = 'terminal-layout-workspace';
const AGENT_ID = 'terminal-layout-agent';
const AGENT_NAME = 'Terminal Geometry and Layout Specialist';
const SESSION_ID = 'terminal-layout-session';
const SESSION_NAME = 'Terminal geometry verification for an exceptionally long named session';
const MODEL = 'claude-sonnet-4-6';
const NOW = '2024-01-01T00:00:00.000Z';
const WIDE = { width: 1920, height: 1080 };
const NARROW = { width: 1280, height: 720 };

const session: ActiveSession = {
  id: SESSION_ID,
  epicId: null,
  agentId: AGENT_ID,
  tmuxSessionId: 'tmux-layout',
  status: 'running',
  startedAt: NOW,
  endedAt: null,
  name: SESSION_NAME,
  createdAt: NOW,
  updatedAt: NOW,
};

const transcript: TranscriptSummary = {
  sessionId: SESSION_ID,
  providerName: 'claude',
  messageCount: 12,
  isOngoing: true,
  metrics: {
    inputTokens: 24_000,
    outputTokens: 1_000,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 25_000,
    totalContextConsumption: 35_000,
    compactionCount: 2,
    phaseBreakdowns: [],
    visibleContextTokens: 20_000,
    totalContextTokens: 25_000,
    contextWindowTokens: 200_000,
    costUsd: 0.42,
    primaryModel: MODEL,
    durationMs: 1_000,
    messageCount: 12,
    isOngoing: true,
  },
};

const timeBuffer: AgentTimeBufferSnapshotWire = {
  capturedAt: NOW,
  items: [
    {
      agentId: AGENT_ID,
      snapshotToken: 'layout-buffer',
      minutes: 95,
      durationMs: 95 * 60_000,
      segmentCount: 1,
      oldestActivityAt: NOW,
      newestActivityAt: NOW,
    },
  ],
};

interface Grid {
  cols: number;
  rows: number;
}

interface GridReports {
  subscribeGrid: Grid | null;
  resizeEvents: Grid[];
  lastReportAt: number;
}

async function installRoutes(page: Page, reports: GridReports) {
  await page.addInitScript((projectId) => {
    localStorage.setItem('devchain:selectedProjectId', projectId);
    localStorage.setItem('devchain:sidebarCollapsed', 'false');
  }, PROJECT_ID);

  const responses: Record<string, unknown> = {
    '/api/settings': { instanceMode: 'local' },
    '/api/runtime': { mode: 'main', version: '1.0.0' },
    '/api/remotes/bindings': { items: [] },
    '/api/workspaces': [
      {
        id: WORKSPACE_ID,
        name: 'Terminal Layout Workspace',
        isDefault: true,
        position: 0,
        projectCount: 1,
        deviceGrantCount: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    '/api/projects': {
      items: [
        {
          id: PROJECT_ID,
          workspaceId: WORKSPACE_ID,
          name: 'Terminal Layout Project',
          description: '',
          rootPath: '/tmp/terminal-layout',
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      total: 1,
    },
    [`/api/projects/${PROJECT_ID}/presets`]: { presets: [], activePreset: null },
    '/api/agents': {
      items: [
        {
          id: AGENT_ID,
          projectId: PROJECT_ID,
          profileId: 'terminal-layout-profile',
          name: AGENT_NAME,
          type: 'agent',
          providerConfigId: null,
          providerConfig: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      total: 1,
      limit: 50,
      offset: 0,
    },
    '/api/teams': { items: [], total: 0, limit: 50, offset: 0 },
    '/api/chat/threads': { items: [], total: 0, limit: 50, offset: 0 },
    '/api/threads': { items: [] },
    '/api/sessions': [session],
    '/api/sessions/agents/presence': {
      [AGENT_ID]: { online: true, sessionId: SESSION_ID, activityState: 'idle' },
    },
    [`/api/sessions/${SESSION_ID}/transcript/summary`]: transcript,
    '/api/agent-time-buffers': timeBuffer,
  };

  await page.routeWebSocket(/\/socket\.io\//, (socket) => {
    const sendTerminalEvent = (type: string, payload: object) => {
      socket.send(
        `42${JSON.stringify(['message', { topic: `terminal/${SESSION_ID}`, type, payload, ts: NOW }])}`,
      );
    };

    socket.send('0{"sid":"layout","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
    socket.onMessage((packet) => {
      if (packet === '40') {
        socket.send('40{"sid":"layout-socket"}');
        return;
      }
      if (typeof packet !== 'string' || !packet.startsWith('42[')) return;
      const [event, payload] = JSON.parse(packet.slice(2)) as [
        string,
        (Partial<Grid> & { sessionId?: string })?,
      ];
      if (payload?.sessionId !== SESSION_ID) return;

      const { cols, rows } = payload;
      if (event === 'terminal:subscribe') {
        if (typeof cols === 'number' && typeof rows === 'number') {
          reports.subscribeGrid = { cols, rows };
          reports.lastReportAt = performance.now();
        }
        sendTerminalEvent('subscribed', {
          sessionId: SESSION_ID,
          currentSequence: 0,
          sequenceEpoch: 'layout-epoch',
          replayStatus: 'seed',
          historyRefreshable: false,
        });
        sendTerminalEvent('seed_empty', { capturedSequence: 0 });
      } else if (
        event === 'terminal:resize' &&
        typeof cols === 'number' &&
        typeof rows === 'number'
      ) {
        reports.resizeEvents.push({ cols, rows });
        reports.lastReportAt = performance.now();
      }
    });
  });
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return Object.hasOwn(responses, path)
      ? route.fulfill({ json: responses[path] })
      : route.fulfill({ status: 404, json: { message: 'Not mocked in this spec' } });
  });
}

class ChatTerminalPage {
  readonly main: Locator;
  readonly terminal: Locator;
  readonly screen: Locator;
  readonly agentName: Locator;
  readonly metricsChip: Locator;
  readonly headerActions: Locator[];
  readonly sessionActions: Locator;

  constructor(private readonly page: Page) {
    this.main = page.getByRole('main');
    this.terminal = this.main.getByRole('region', { name: `Inline terminal for ${AGENT_NAME}` });
    this.screen = this.terminal.locator('.xterm-screen');
    this.agentName = this.main.getByText(`· ${AGENT_NAME}`, { exact: true });
    this.metricsChip = this.main.getByRole('button', { name: /^Session metrics:/ });
    this.headerActions = [
      this.main.getByRole('button', { name: 'Open custom prompts' }),
      this.main.getByRole('button', { name: 'Open terminal in window' }),
      this.main.getByRole('button', { name: /^Log unlogged time to an Epic/ }),
    ];
    this.sessionActions = this.main.getByRole('group', { name: 'Session actions' });
  }

  async open() {
    await this.page.goto('/chat');
    await this.page
      .getByRole('listitem', { name: `Open terminal for ${AGENT_NAME} (online)` })
      .click();
    await expect(this.page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible();
    await expect(this.screen).toBeVisible();
  }
}

test('the inline terminal and its controls fit when the Chat viewport narrows', async ({
  page,
}) => {
  const reports: GridReports = { subscribeGrid: null, resizeEvents: [], lastReportAt: 0 };

  // A fit can change the observed container and trigger another debounced fit.
  // Wait for two debounce intervals of quiet before using either grid.
  const waitForSettledGrid = () =>
    expect.poll(() => performance.now() - reports.lastReportAt).toBeGreaterThanOrEqual(500);

  await installRoutes(page, reports);
  await page.setViewportSize(WIDE);
  const chat = new ChatTerminalPage(page);
  await chat.open();
  await expect(chat.main.getByRole('button', { name: 'Rename session' })).toContainText(
    SESSION_NAME.slice(0, 16),
  );
  for (const action of chat.headerActions) {
    await expect(action).toBeInViewport({ ratio: 1 });
  }
  await expect(chat.metricsChip.getByText('2 compactions', { exact: true })).toBeInViewport({
    ratio: 1,
  });
  const overflowingText = (element: HTMLElement) => element.scrollWidth > element.clientWidth;
  await expect.poll(() => chat.agentName.evaluate(overflowingText)).toBe(false);
  await expect
    .poll(() =>
      chat.metricsChip.evaluate((button) => {
        const content = button.lastElementChild!;
        return content.scrollWidth > content.clientWidth;
      }),
    )
    .toBe(false);

  await expect
    .poll(() => reports.subscribeGrid)
    .toEqual({ cols: expect.any(Number), rows: expect.any(Number) });
  await waitForSettledGrid();
  const wideGrid = reports.resizeEvents.at(-1) ?? reports.subscribeGrid!;
  const wideScreenWidth = (await chat.screen.boundingBox())!.width;
  const previousCount = reports.resizeEvents.length;

  await page.setViewportSize(NARROW);
  await expect
    .poll(() => reports.resizeEvents.length - previousCount, {
      message: 'Expected a terminal:resize report after narrowing the Chat viewport',
    })
    .toBeGreaterThanOrEqual(1);
  await waitForSettledGrid();
  const narrowGrid = reports.resizeEvents.at(-1)!;
  expect(narrowGrid.cols).toBeLessThan(wideGrid.cols);
  expect(narrowGrid.rows).toBeLessThan(wideGrid.rows);
  const narrowScreen = (await chat.screen.boundingBox())!;
  const terminal = (await chat.terminal.boundingBox())!;
  expect(narrowScreen.width).toBeLessThan(wideScreenWidth);
  expect(narrowScreen.x + narrowScreen.width).toBeLessThanOrEqual(terminal.x + terminal.width);

  expect(await chat.main.evaluate(overflowingText)).toBe(false);
  expect(await chat.agentName.evaluate(overflowingText)).toBe(true);
  await expect(chat.metricsChip.getByText('2 compactions', { exact: true })).not.toBeInViewport({
    ratio: 1,
  });
  for (const action of [
    ...chat.headerActions,
    chat.sessionActions.getByRole('button', { name: 'Restart' }),
    chat.sessionActions.getByRole('button', { name: 'Stop' }),
  ]) {
    await expect(action).toBeInViewport({ ratio: 1 });
  }
  const resizeCount = reports.resizeEvents.length - previousCount;
  expect(resizeCount).toBeLessThanOrEqual(2);
  test.info().annotations.push({
    type: 'Terminal geometry',
    description: `${wideGrid.cols}×${wideGrid.rows} wide, ${narrowGrid.cols}×${narrowGrid.rows} narrow, resize count ${resizeCount}`,
  });
});
