import { expect, test, type Locator, type Page } from '@playwright/test';
import { deferResponse, dispatchReconnect } from './fixtures/project-pages';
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

async function installRoutes(page: Page, inputMode: 'tty' | 'form' = 'form', holdSeed?: string) {
  const reports: GridReports = { subscribeGrid: null, resizeEvents: [], lastReportAt: 0 };
  const ready = new Set<string>();
  let sendSeed: (() => void) | undefined;
  const inputs: unknown[] = [];
  await page.addInitScript((projectId) => {
    localStorage.setItem('devchain:selectedProjectId', projectId);
    localStorage.setItem('devchain:sidebarCollapsed', 'false');
  }, PROJECT_ID);

  const responses: Record<string, unknown> = {
    '/api/settings': { instanceMode: 'local', terminal: { inputMode } },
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
    const sendTerminalEvent = (id: string, type: string, payload: object) => {
      socket.send(
        `42${JSON.stringify(['message', { topic: `terminal/${id}`, type, payload, ts: NOW }])}`,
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
      if (event === 'terminal:input') inputs.push(payload);
      if (!payload?.sessionId) return;
      const { cols, rows, sessionId } = payload;
      if (event === 'terminal:restore_viewport_modes') ready.add(sessionId);
      if (event === 'terminal:subscribe') {
        if (typeof cols === 'number' && typeof rows === 'number') {
          reports.subscribeGrid = { cols, rows };
          reports.lastReportAt = performance.now();
        }
        sendTerminalEvent(sessionId, 'subscribed', {
          sessionId,
          currentSequence: 0,
          sequenceEpoch: 'layout-epoch',
          replayStatus: 'seed',
          historyRefreshable: false,
        });
        const seed = () => sendTerminalEvent(sessionId, 'seed_empty', { capturedSequence: 0 });
        if (sessionId === holdSeed) sendSeed = seed;
        else seed();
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
  return {
    reports,
    inputs,
    ready,
    get sendSeed() {
      return sendSeed;
    },
  };
}

async function installTrackRoutes(page: Page) {
  const saved = `/home/user/.devchain/worktrees/${PROJECT_ID}/search-index-0.leftover-1795942300000`;
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: `track-${i}`,
    projectId: PROJECT_ID,
    name: `Compact chat controls ${i}`,
    ownerAgentId: i === 1 ? 'track-owner' : null,
    branch: `devchain/compact-chat-controls-${i}-08b72a`,
    baseBranch: 'main',
    status: 'active',
    checkoutState: 'clean',
    headSha: 'a'.repeat(40),
    ahead: 1,
    behind: 0,
    uncommittedFileCount: 0,
    savedFolders: i === 0 ? [saved, `${saved}.staged`] : [],
  }));
  await page.route(/\/api\/tracks\?/, (route) =>
    route.fulfill({ json: { items, total: items.length } }),
  );
}

// Only a browser measures the available space for Radix and the sidebar scroll areas.
async function openShortChat(page: Page, height: number) {
  await installRoutes(page);
  await installTrackRoutes(page);
  await page.setViewportSize({ width: 1280, height });
  await page.goto('/chat');
  await expect(page.getByRole('region', { name: 'All tracks' })).toBeVisible();
  return page.getByRole('combobox', { name: 'Track' });
}

test('the last track and its branch stay reachable in a short picker', async ({ page }) => {
  const picker = await openShortChat(page, 420);
  await picker.click();
  await page.keyboard.press('End');
  const last = page.getByRole('option', { name: /Compact chat controls 4/ });
  await expect(last).toBeFocused();
  await expect(last.getByText('devchain/compact-chat-controls-4-08b72a')).toBeInViewport({
    ratio: 1,
  });
  await last.click();
  await expect(picker).toHaveText('Compact chat controls 4');
});

test('All tracks keeps its summary on one line and opens from the keyboard', async ({ page }) => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    id: 'epic-' + i,
    title: 'Work ' + i,
    trackId: 'track-' + (i % 5),
    statusId: 'status-' + (i % 8),
    statusLabel: 'Status ' + (i % 8),
    statusColor: '#378de0',
    statusPosition: i % 8,
    agentId: null,
    doneChildren: 0,
    totalChildren: 0,
  }));
  await installRoutes(page);
  await installTrackRoutes(page);
  await page.route(/\/api\/tracks\/epic-summary\?/, (route) => route.fulfill({ json: { items } }));
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto('/chat');
  const toggle = page.getByRole('button', { name: 'All tracks (5)' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveAccessibleDescription(/10 Status 0.*10 Status 7, 0 working/);
  const label = toggle.getByText('All tracks (5)', { exact: true });
  const footer = page.getByRole('region', { name: 'All tracks' });
  const create = footer.getByRole('button', { name: 'Create track' });
  const last = toggle.getByTitle('Status 7 · 10 parent epics');
  const working = toggle.getByTitle('Agents currently working');
  for (const item of [label, create, last, working]) {
    await expect(item).toBeInViewport({ ratio: 1 });
    expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  const centers = await Promise.all(
    [label, create, last, working].map((item) =>
      item.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return box.top + box.height / 2;
      }),
    ),
  );
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
  const rows = page.getByRole('button', { name: /^Switch to Compact chat controls/ });
  await expect(rows).toHaveCount(0);
  await create.click();
  const dialog = page.getByRole('dialog', { name: 'Create track' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(create).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Enter');
  await expect(rows).toHaveCount(5);
  await create.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(create).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.press('Space');
  await expect(rows).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('saved checkout folders leave the current roster usable on a short screen', async ({
  page,
}) => {
  const picker = await openShortChat(page, 480);
  await picker.click();
  await page.getByRole('option', { name: /Compact chat controls 0/ }).click();
  const staged = page.getByRole('list', { name: 'Saved track folders' }).getByText(/\.staged$/);
  await staged.scrollIntoViewIfNeeded();
  await expect(staged).toBeInViewport();
  await page.getByRole('button', { name: /^All tracks \(/ }).click();
  await expect(
    page.getByRole('listitem', { name: `Open terminal for ${AGENT_NAME} (online)` }),
  ).toBeInViewport();
  await expect(page.getByRole('button', { name: /^Switch to Main/ })).toBeInViewport();
});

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

// The last menu row overlaps the floating terminal at desktop size. A click must reach the row.
test('the header track menu takes keyboard and pointer input above a floating terminal', async ({
  page,
}) => {
  const socket = await installRoutes(page, 'tty');
  await installTrackRoutes(page);
  await page.setViewportSize(WIDE);
  await new ChatTerminalPage(page).open();
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  socket.ready.delete(SESSION_ID);
  await page.getByRole('button', { name: 'Open terminal in window' }).click();
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  const terminal = page.getByRole('region', { name: 'Agent terminal' });
  const bounds = await terminal.boundingBox();
  const picker = page.getByRole('combobox', { name: 'Track', exact: true });
  await picker.click();
  await page.keyboard.type('gbtj');
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  expect(socket.inputs).toEqual([]);
  await picker.press('ArrowDown');
  const last = page.getByRole('option', { name: /Compact chat controls 4/ });
  await expect(last).toBeVisible();
  const row = await last.boundingBox();
  expect(row!.x + row!.width / 2).toBeGreaterThan(bounds!.x);
  expect(row!.x + row!.width / 2).toBeLessThan(bounds!.x + bounds!.width);
  expect(row!.y + row!.height / 2).toBeGreaterThan(bounds!.y);
  await last.click();
  await expect(picker).toHaveText('Compact chat controls 4');
  await expect(picker).toBeFocused();

  // Radix restores focus after selection, so final focus alone can hide a terminal shortcut.
  await picker.press('Enter');
  await page.keyboard.press('Home');
  await expect(page.getByRole('option', { name: 'Main', exact: true })).toBeFocused();
  const terminalFocus = await terminal.evaluateHandle((element) => {
    const targets: string[] = [];
    element.addEventListener('focusin', (event) => {
      if (event.target instanceof HTMLElement) targets.push(event.target.tagName);
    });
    return targets;
  });
  await page.keyboard.press('Enter');
  await expect(picker).toHaveText('Main');
  await expect(picker).toBeFocused();
  expect(await terminalFocus.jsonValue()).toEqual([]);
  await expect(page.getByText('Terminal focused', { exact: true })).toHaveCount(0);
  expect(socket.inputs).toEqual([]);
});

test('typing in the portaled review dialog stays out of the floating terminal across reconnect', async ({
  page,
}) => {
  const socket = await installRoutes(page, 'tty');
  await installTrackRoutes(page);
  await page.route('**/api/git/working-tree?*', (route) =>
    route.fulfill({
      json: {
        changes: { staged: [], unstaged: [], untracked: ['first.ts', 'second.ts'] },
        diff: '',
      },
    }),
  );
  await page.route('**/api/reviews/active?*', (route) =>
    route.fulfill({
      json: {
        review: {
          id: 'r1',
          projectId: PROJECT_ID,
          mode: 'working_tree',
          status: 'draft',
          baseRef: 'HEAD',
          headRef: 'HEAD',
          version: 1,
        },
      },
    }),
  );
  await page.route('**/api/reviews/r1/comments*', (route) =>
    route.fulfill({ json: { items: [], total: 0 } }),
  );
  await page.route('**/api/git/branches*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/git/commits*', (route) => route.fulfill({ json: [] }));
  await page.setViewportSize(WIDE);
  await new ChatTerminalPage(page).open();
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  socket.ready.delete(SESSION_ID);
  await page.getByRole('button', { name: 'Open terminal in window' }).click();
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  await page.getByRole('link', { name: 'Reviews', exact: true }).click();
  await page.getByRole('button', { name: /Review filter/ }).press('Space');
  await page.getByRole('button', { name: 'Add Comment', exact: true }).first().press('Space');
  const dialog = page.getByRole('dialog');
  const draft = dialog.getByPlaceholder(/Write your comment/);
  const post = dialog.getByRole('button', { name: 'Post Comment' });
  await draft.fill('Draft');
  const { pending, release } = deferResponse();
  await page.route(
    '**/api/projects?*',
    async (route) => {
      await pending;
      await route.fallback();
    },
    { times: 1 },
  );
  await page.evaluate(dispatchReconnect);
  await expect(post).toBeDisabled();
  await expect(draft).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.type('joining');
  await expect(draft).toHaveValue('Draft\njoining');
  release();
  await expect(post).toBeEnabled();
  await expect(draft).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.type('just here');
  await expect(draft).toHaveValue('Draft\njoining\njust here');
  await expect(page.getByText('Terminal focused', { exact: true })).toHaveCount(0);
  expect(socket.inputs).toEqual([]);
});

async function startTrackSwitch(page: Page, mode: 'tty' | 'form', disabled: boolean) {
  const target = disabled ? 'Alpha' : 'Owner';
  const agents = [
    { id: 'alpha', name: 'Alpha' },
    { id: 'track-owner', name: 'Owner', disabled },
    { id: 'other', name: 'Other' },
  ].map((agent) => ({
    ...agent,
    projectId: PROJECT_ID,
    trackId: 'track-1',
    type: 'agent',
    isProjectOwner: false,
  }));
  const socket = await installRoutes(page, mode, target);
  await installTrackRoutes(page);
  const { pending: roster, release: releaseRoster } = deferResponse();
  await page.route(/\/api\/agents\?/, async (route) => {
    const scope = new URL(route.request().url()).searchParams.get('track');
    if (scope === 'main') return route.fallback();
    if (scope === 'track-1') await roster;
    await route.fulfill({ json: { items: agents, total: agents.length } });
  });
  const sessions = [
    session,
    ...agents.map((agent) => ({ ...session, agentId: agent.id, id: agent.name })),
  ];
  await page.route(/\/api\/sessions\?/, (route) => route.fulfill({ json: sessions }));
  await page.route(/\/api\/sessions\/agents\/presence/, (route) =>
    route.fulfill({
      json: Object.fromEntries(
        sessions.map((s) => [s.agentId, { online: true, sessionId: s.id, activityState: 'idle' }]),
      ),
    }),
  );

  await page.goto('/chat');
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  await expect(
    page
      .getByRole('region', { name: 'Inline terminal for ' + AGENT_NAME })
      .locator('textarea:focus'),
  ).toHaveCount(1);
  const picker = page.getByRole('combobox', { name: 'Track' });
  await page.getByRole('button', { name: /^All tracks \(/ }).click();
  await page.getByRole('button', { name: /^Switch to Compact chat controls 1,/ }).click();
  await expect(picker).toBeFocused();

  return { picker, socket, releaseRoster, target };
}

// Only a browser exercises the real form mount and xterm focus before and after the seed.
for (const mode of ['tty', 'form'] as const) {
  for (const from of ['board', 'projects']) {
    test(`opening Chat from ${from} routes keys to the ${mode} terminal`, async ({ page }) => {
      const socket = await installRoutes(page, mode);
      await page.route(/\/api\/tracks\?/, (route) =>
        route.fulfill({ json: { items: [], total: 0 } }),
      );
      await page.goto('/' + from);
      await page.getByRole('link', { name: 'Chat', exact: true }).click();
      await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
      await page.keyboard.type('gb');
      await expect(page).toHaveURL(/\/chat(?:\?|$)/);
      const terminal = page.getByRole('region', { name: 'Inline terminal for ' + AGENT_NAME });
      await expect(terminal.locator('textarea:focus')).toHaveCount(1);
      if (mode === 'tty') {
        await expect
          .poll(() => socket.inputs)
          .toEqual([
            { sessionId: SESSION_ID, data: 'g', ttyMode: true },
            { sessionId: SESSION_ID, data: 'b', ttyMode: true },
          ]);
      }
    });
  }

  test(`a later focus choice wins when opening Chat with a delayed ${mode} seed`, async ({
    page,
  }) => {
    const socket = await installRoutes(page, mode, SESSION_ID);
    await installTrackRoutes(page);
    await page.goto('/board');
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await expect.poll(() => Boolean(socket.sendSeed)).toBe(true);
    const picker = page.getByRole('combobox', { name: 'Track' });
    await picker.focus();
    socket.sendSeed!();
    await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
    await expect(picker).toBeFocused();
  });

  for (const disabled of [false, true]) {
    const selection = disabled ? 'enabled fallback' : 'owner';
    test(`switching to the online ${selection} keeps picker focus through ${mode} startup`, async ({
      page,
    }) => {
      const { picker, socket, target, releaseRoster } = await startTrackSwitch(
        page,
        mode,
        disabled,
      );
      releaseRoster();
      const terminal = page.getByRole('region', { name: 'Inline terminal for ' + target });
      await expect(terminal.locator('.xterm-screen')).toBeVisible();
      await expect.poll(() => Boolean(socket.sendSeed)).toBe(true);
      await expect(picker).toBeFocused();
      socket.sendSeed!();
      await expect.poll(() => socket.ready.has(target)).toBe(true);
      await expect(picker).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('listbox')).toBeVisible();
      await expect(page.getByRole('option', { selected: true })).toBeFocused();
      await page.keyboard.type('gb');
      await page.keyboard.press('Escape');
      await expect(picker).toBeFocused();
      expect(socket.inputs).toEqual([]);

      await page.getByRole('listitem', { name: /Open terminal for Other / }).click();
      await expect.poll(() => socket.ready.has('Other')).toBe(true);
      const explicit = page.getByRole('region', { name: 'Inline terminal for Other' });
      await expect(explicit.locator('textarea:focus')).toHaveCount(1);
    });
  }

  test(`newer focus choices survive the delayed ${mode} roster and seed`, async ({ page }) => {
    const { socket, target, releaseRoster } = await startTrackSwitch(page, mode, false);
    await page.keyboard.press('Tab');
    const search = page.getByRole('textbox', { name: 'Search epics in project' });
    await expect(search).toBeFocused();
    releaseRoster();
    await expect.poll(() => Boolean(socket.sendSeed)).toBe(true);
    await expect(search).toBeFocused();
    const more = page.getByRole('button', { name: 'More actions' });
    await more.press('Enter');
    const merge = page.getByRole('menuitem', { name: 'Merge into main…' });
    await expect(merge).toBeFocused();
    socket.sendSeed!();
    await expect.poll(() => socket.ready.has(target)).toBe(true);
    await expect(merge).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    expect(socket.inputs).toEqual([]);
  });
}

test('a superseded switch can be retried and the selected agent can request focus', async ({
  page,
}) => {
  const { picker, socket, releaseRoster, target } = await startTrackSwitch(page, 'tty', false);
  await page.getByRole('button', { name: /^Switch to Main,/ }).click();
  await expect(picker).toHaveText('Main');
  releaseRoster();
  await expect(
    page.getByRole('region', { name: 'Inline terminal for ' + AGENT_NAME }),
  ).toBeVisible();
  await expect(picker).toBeFocused();
  await page.getByRole('button', { name: /^Switch to Compact chat controls 1,/ }).click();
  await expect.poll(() => Boolean(socket.sendSeed)).toBe(true);
  socket.sendSeed!();
  await expect.poll(() => socket.ready.has(target)).toBe(true);
  await expect(picker).toBeFocused();
  await page.getByRole('listitem', { name: /Open terminal for Owner / }).click();
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused();
});

// A browser can deliver Escape between dialog focus and Radix registering its new layer.
test('the first Escape dismisses each action dialog above a live terminal', async ({ page }) => {
  const { inputs, ready } = await installRoutes(page, 'tty');
  await installTrackRoutes(page);
  await page.route('**/api/projects/*/presets', (route) =>
    route.fulfill({
      json: {
        presets: [
          {
            name: 'Focused',
            agentConfigs: [{ agentName: AGENT_NAME, providerConfigName: 'Fast' }],
          },
        ],
        activePreset: null,
      },
    }),
  );
  await page.route('**/api/profiles/*/provider-configs', (route) =>
    route.fulfill({ json: [{ name: 'Fast' }] }),
  );
  await page.setViewportSize(WIDE);
  await new ChatTerminalPage(page).open();
  await expect.poll(() => ready.has(SESSION_ID)).toBe(true);
  const more = page.getByRole('button', { name: 'More actions' });
  const dialog = page.getByRole('dialog');
  async function dismiss(action: string, label: string) {
    await more.click();
    await page.getByRole('menuitem', { name: action, exact: true }).click();
    await dialog.getByText(label, { exact: true }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(more).toBeFocused();
  }
  await dismiss('Agent presets', 'Focused');
  await dismiss('Stop 1 session…', 'Terminate All');
  await dismiss('Chat help', 'Work in a track');
  await page.getByRole('combobox', { name: 'Track', exact: true }).click();
  await page.getByRole('option', { name: /Compact chat controls 1/ }).click();
  await dismiss('Merge into main…', 'Remove track after merge');
  await dismiss('Remove track…', 'Remove');
  expect(inputs).toEqual([]);
});

// Only browser layout exposes unbroken labels overflowing dialogs or clipped portal content.
test('long Git labels remain reachable on a short screen', async ({ page }) => {
  await installRoutes(page);
  const name = 'UnbrokenLabel'.repeat(4);
  const baseBranch = 'release/' + 'abcdefghij'.repeat(7);
  const track = {
    id: 'long',
    projectId: PROJECT_ID,
    name,
    branch: 'devchain/' + baseBranch,
    baseBranch,
    status: 'active',
    checkoutState: 'dirty',
    headSha: 'a'.repeat(40),
    ahead: 3,
    behind: 2,
    uncommittedFileCount: 1,
  };
  await page.route('**/api/tracks?*', (route) =>
    route.fulfill({ json: { items: [track], total: 1 } }),
  );
  await page.addInitScript((id) => sessionStorage.setItem('chat-track:' + id, 'long'), PROJECT_ID);
  await page.setViewportSize({ width: 930, height: 540 });
  await page.goto('/chat');
  const controls = page.getByRole('region', { name: 'Track controls' });
  await expect(controls.getByTitle(name)).toBeVisible();
  const counts = controls.getByRole('button', { name: /Git details/ });
  await counts.click();
  const dialog = page.getByRole('dialog');
  const last = dialog.getByText('Uncommitted files');
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(counts).toBeFocused();
  const more = controls.getByRole('button', { name: 'More actions' });
  for (const item of ['Merge into ' + baseBranch + '…', 'Remove track…']) {
    await more.press('Enter');
    const menu = page.getByRole('menu');
    const target = menu.getByRole('menuitem', { name: item, exact: true });
    await expect(target).toBeVisible();
    await page.keyboard.press('End');
    await expect(menu.getByRole('menuitem', { name: 'Chat help' })).toBeInViewport({ ratio: 1 });
    await target.click();
    await expect(dialog).toBeVisible();
    expect(
      await dialog.evaluate((el) =>
        [el, ...el.querySelectorAll('button')].every(
          (node) => node.scrollWidth <= node.clientWidth,
        ),
      ),
    ).toBe(true);
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
  }
});

// Only a real xterm can emit TTY input from the same keydown that dismisses a hovered tooltip.
for (const [mode, surface] of [
  ['tty', 'inline'],
  ['tty', 'floating'],
  ['form', 'inline'],
  ['form', 'floating'],
] as const) {
  test(`Escape dismisses the hovered Create track tooltip before ${surface} ${mode} input`, async ({
    page,
  }) => {
    const { inputs, ready } = await installRoutes(page, mode);
    await installTrackRoutes(page);
    await page.addInitScript(
      (projectId) => sessionStorage.setItem(`chat-track:${projectId}`, 'track-1'),
      PROJECT_ID,
    );
    // Leave the track controls clear of the centered floating window.
    await page.setViewportSize({ width: 2800, height: WIDE.height });
    const chat = new ChatTerminalPage(page);
    await chat.open();
    await expect.poll(() => ready.has(SESSION_ID)).toBe(true);
    let terminal = chat.terminal;
    if (surface === 'floating') {
      ready.delete(SESSION_ID);
      await page.getByRole('button', { name: 'Open terminal in window' }).click();
      terminal = page.getByRole('region', { name: 'Agent terminal' });
      await expect.poll(() => ready.has(SESSION_ID)).toBe(true);
    }
    const input =
      mode === 'tty'
        ? terminal.getByRole('textbox', { name: 'Terminal input' })
        : terminal.getByPlaceholder('Type command...');
    if (mode === 'tty') await terminal.locator('.xterm-screen').click();
    else await input.click();
    await expect(input).toBeFocused();
    const region = surface === 'floating' ? 'All tracks' : 'Track controls';
    const action = 'Create track';
    await page
      .getByRole('region', { name: region })
      .getByRole('button', { name: action, exact: true })
      .hover();
    const tooltip = page.getByRole('tooltip', { name: action });
    await expect(tooltip).toBeVisible();
    await expect(input).toBeFocused();
    if (mode === 'tty') {
      await page.keyboard.press('ArrowUp');
      await expect
        .poll(() => inputs)
        .toEqual([{ sessionId: SESSION_ID, data: '\x1b[A', ttyMode: true }]);
      inputs.length = 0;
    }
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await expect(input).toBeFocused();
    expect(inputs).toEqual([]);

    await page.keyboard.press('Escape');
    await expect.poll(() => inputs).toEqual([{ sessionId: SESSION_ID, data: '\x1b' }]);
  });
}

test('the inline terminal and its controls fit when the Chat viewport narrows', async ({
  page,
}) => {
  const { reports } = await installRoutes(page);

  // A fit can change the observed container and trigger another debounced fit.
  // Wait for two debounce intervals of quiet before using either grid.
  const waitForSettledGrid = () =>
    expect.poll(() => performance.now() - reports.lastReportAt).toBeGreaterThanOrEqual(500);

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
