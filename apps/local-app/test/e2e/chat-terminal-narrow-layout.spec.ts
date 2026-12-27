import { expect, type Locator, type Page } from '@playwright/test';
import { test } from '../helpers/offline-page';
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
  // One entry for each input event that waits for an answer, in the order of `inputs`.
  const acks: Array<(answer: object) => void> = [];
  await page.addInitScript((projectId) => {
    localStorage.setItem('devchain:selectedProjectId', projectId);
    localStorage.setItem('devchain:sidebarExpanded', 'true');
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
      // An event that waits for an answer has a number before its data.
      const event42 = typeof packet === 'string' ? /^42\d*(?=\[)/.exec(packet) : null;
      if (!event42) return;
      const [event, payload] = JSON.parse(String(packet).slice(event42[0].length)) as [
        string,
        (Partial<Grid> & { sessionId?: string })?,
      ];
      if (event === 'terminal:input') {
        inputs.push(payload);
        const ackId = /^42(\d+)/.exec(String(packet))?.[1];
        if (ackId) acks.push((answer) => socket.send(`43${ackId}${JSON.stringify([answer])}`));
      }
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
    acks,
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

// A real terminal must receive the second Escape even when the list overtakes the POST.
for (const [count, listFirst, terminal, delayed] of [
  [1, false, false],
  [2, false, false],
  [1, true, false],
  [2, true, false],
  [1, false, true],
  [1, false, false, true],
] as const) {
  test(`provider race: ${count} parts, ${listFirst ? 'list' : '409'} first, ${terminal ? 'terminal' : 'operator'} wins${delayed ? ' after uncertainty' : ''}`, async ({
    page,
  }) => {
    const { inputs } = await installRoutes(page);
    const chat = new ChatTerminalPage(page);
    await chat.open();
    const parts = Array.from({ length: count }, (_, i) => ({
      header: 'Color ' + i,
      text: 'Which color ' + i + '?',
      multiSelect: false,
      options: [
        { id: '1', label: 'Red', description: '' },
        { id: '2', label: 'Blue', description: '' },
      ],
    }));
    const question = {
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      runId: 'run',
      requestId: 'race',
      source: 'native',
      provider: 'claude',
      kind: 'question',
      state: 'open',
      revision: 1,
      readAt: 1,
      text: parts.map((p) => p.text).join('\n'),
      actions: ['answer', 'keep', 'delegate'],
      parts,
      choices: [],
      notice: 'none',
    };
    const text = count === 1 ? 'Red' : 'Color 0 → Red; Color 1 → Red';
    const receipt = {
      ...question,
      state: 'answered',
      revision: 2,
      notice: 'sent',
      actions: [],
      result: {
        responder: terminal ? 'User' : 'Operator',
        actionKey: terminal ? 'terminal' : 'operator-key',
        choiceId: null,
        text,
        answers: Object.fromEntries(parts.map((p) => [p.text, 'Red'])),
      },
      ...(!terminal && {
        operatorAnswer: { reference: 'ABC01234', basis: 'project', at: 1700000000000 },
      }),
    };
    const post = deferResponse();
    const sent = deferResponse();
    const sendingList = deferResponse();
    let stage = delayed ? 'sending' : 'confirmed';
    let writes = 0,
      reads = 0;
    await page.route('**/api/projects/*/questions**', async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        writes++;
        sent.release();
        if (listFirst) await post.pending;
        return route.fulfill({ status: 409, json: { message: 'Question changed.' } });
      }
      if (request.url().endsWith('/race')) {
        reads++;
        return route.fulfill({ json: receipt });
      }
      if (writes && stage !== 'confirmed') {
        sendingList.release();
        return route.fulfill({
          json: { items: [{ ...question, revision: 2, notice: stage, actions: [] }] },
        });
      }
      return route.fulfill({
        json: writes
          ? { items: [], operatorAnswers: terminal ? [] : [receipt] }
          : { items: [question] },
      });
    });
    const card = page.getByLabel('Agent question', { exact: true });
    const blue = card.getByRole('radio', { name: 'Blue' });
    for (let i = 0; i < count; i++) await blue.nth(i).check();
    await card.getByRole('button', { name: 'Send answer' }).click();
    await sent.pending;
    if (delayed) {
      await sendingList.pending;
      await expect(card.getByText('Sending…')).toBeVisible();
      await expect(blue).toHaveCount(0);
      stage = 'uncertain';
      await expect(card.getByText(/may have arrived/)).toBeVisible({ timeout: 10000 });
      await expect(card.getByText('Already answered')).toHaveCount(0);
      stage = 'confirmed';
    }
    if (listFirst) {
      try {
        const refreshed = page.waitForResponse((r) => r.url().endsWith('/questions'));
        await (await refreshed).finished();
        await expect(card.getByText('Sending…')).toHaveCount(0);
      } finally {
        post.release();
      }
    }
    await expect(card.getByText('Recorded answer: ' + text)).toBeVisible({ timeout: 10000 });
    if (terminal) {
      await expect(page.getByText(/Answered in the terminal/)).toHaveCount(1);
      await expect(card.getByText('Answered in the terminal')).toBeVisible();
    } else {
      await expect(card.getByText('Already answered')).toBeVisible();
      await expect(card.getByText('ABC01234')).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(chat.terminal.getByPlaceholder('Type command...')).toBeFocused();
    expect(inputs).toEqual([]);
    await page.keyboard.press('Escape');
    await expect.poll(() => inputs).toEqual([{ sessionId: SESSION_ID, data: '\x1b' }]);
    if (!terminal) {
      await page.getByRole('button', { name: 'Operator answer' }).click();
      await expect(card.getByText(text, { exact: true })).toBeVisible();
      await expect(card.getByText('Already answered')).toHaveCount(0);
    }
    expect(writes).toBe(1);
    expect(reads).toBeLessThanOrEqual(delayed ? 0 : 1);
  });
}

// A real navigation discards component state. Only the server list can restore the receipt.
test('keeps operator receipts closed after an answer and reload, leaving Escape to the terminal', async ({
  page,
}) => {
  test.slow();
  const { inputs, ready } = await installRoutes(page);
  await page.setViewportSize(NARROW);
  const chat = new ChatTerminalPage(page);
  await chat.open();
  const question = {
    projectId: PROJECT_ID,
    agentId: AGENT_ID,
    sessionId: SESSION_ID,
    runId: 'run',
    requestId: 'picker',
    source: 'native',
    provider: 'opencode',
    kind: 'question',
    state: 'open',
    revision: 1,
    readAt: 1,
    text: 'Choose a label',
    actions: ['answer', 'keep', 'delegate'],
    kept: false,
    parts: [{ text: 'Choose a label', multiSelect: false, options: [] }],
    choices: [],
    notice: 'none',
  };
  let answered = false;
  await page.route('**/api/projects/*/questions**', (route) => {
    if (route.request().method() === 'POST') {
      const { action, revision } = route.request().postDataJSON();
      expect(revision).toBe(question.revision);
      question.revision++;
      question.kept = action === 'keep';
      question.actions = ['answer', 'delegate', question.kept ? 'unkeep' : 'keep'];
      return route.fulfill({ json: question });
    }
    const receipt = {
      ...question,
      state: 'answered',
      revision: 4,
      notice: 'sent',
      actions: [],
      result: { responder: 'Operator', text: 'Blue' },
      operatorAnswer: { reference: 'ABC01234', basis: 'project', at: 1700000000000 },
    };
    const older = Array.from({ length: 9 }, (_, i) => ({
      ...receipt,
      requestId: 'old-' + i,
      result: { ...receipt.result, text: 'Older answer ' + (i + 1) },
      operatorAnswer: { ...receipt.operatorAnswer, at: receipt.operatorAnswer.at - i - 1 },
    }));
    return route.fulfill({
      json: answered ? { items: [], operatorAnswers: [receipt, ...older] } : { items: [question] },
    });
  });
  const card = page.getByLabel('Agent question', { exact: true });
  const words = card.getByRole('textbox', { name: /own words/ });
  await words.fill('Draft');
  await card.getByRole('button', { name: 'Keep this for me' }).press('Enter');
  const release = card.getByRole('button', { name: 'Use project default' });
  await expect(release).toBeVisible();
  await expect(words).toHaveValue('Draft');
  await release.press('Enter');
  await expect(card.getByRole('button', { name: 'Keep this for me' })).toBeVisible();
  await expect(words).toHaveValue('Draft');
  const reopen = page.getByRole('button', { name: 'Operator answer' });
  const input = chat.terminal.getByPlaceholder('Type command...');
  const escape = { sessionId: SESSION_ID, data: '\x1b' };
  async function checkClosed() {
    await expect(reopen).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect.poll(() => ready.has(SESSION_ID)).toBe(true);
    await expect(input).toBeFocused();
    await page.keyboard.press('Escape');
    await expect.poll(() => inputs).toEqual([escape]);
    inputs.length = 0;
  }
  await input.focus();
  await expect(card).toBeVisible();
  answered = true;
  await checkClosed();
  ready.clear();
  await page.reload();
  await page.getByRole('listitem', { name: `Open terminal for ${AGENT_NAME} (online)` }).click();
  await expect(chat.screen).toBeVisible();
  await input.focus();
  await checkClosed();

  await reopen.click();
  await expect(card.getByText('ABC01234')).toBeVisible();
  await expect(card.getByText('Access from the project')).toBeVisible();
  await expect(card.getByText('Blue')).toBeVisible();
  await card.getByRole('button', { name: 'Next question' }).click();
  await expect(card.getByText('Older answer 1')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(input).toBeFocused();
  expect(inputs).toEqual([]);
  await page.keyboard.press('Escape');
  await expect.poll(() => inputs).toEqual([escape]);
  await reopen.click();
  await expect(card.getByText('Blue')).toBeVisible();
  await card.getByRole('button', { name: 'Dismiss question' }).click();
  await expect(card).toHaveCount(0);
  await reopen.click();
  await input.click();
  await expect(card).toHaveCount(0);
  await expect(input).toBeFocused();
});

// A failed notification is actionable and must surface even when the list includes history.
test('a failed user delivery opens ahead of an operator receipt', async ({ page }) => {
  await installRoutes(page);
  await new ChatTerminalPage(page).open();
  const question = {
    projectId: PROJECT_ID,
    agentId: AGENT_ID,
    sessionId: SESSION_ID,
    runId: 'run',
    requestId: 'current',
    source: 'agent',
    state: 'open',
    revision: 1,
    readAt: 1,
    text: 'Choose a label',
    actions: ['answer'],
    choices: [{ id: 'one', label: 'Pick blue' }],
    notice: 'none',
    escalation: 'none',
  };
  const receipt = {
    ...question,
    requestId: 'previous',
    state: 'answered',
    notice: 'sent',
    actions: [],
    result: { responder: 'Operator', text: 'Previous answer' },
    operatorAnswer: { basis: 'question', at: 1700000000000 },
  };
  let actionKey: string | undefined;
  await page.route('**/api/projects/*/questions**', (route) => {
    const request = route.request();
    if (request.method() === 'POST') actionKey = request.postDataJSON().actionKey;
    if (new URL(request.url()).pathname.endsWith('/questions')) {
      return route.fulfill({
        json: { items: actionKey ? [] : [question], operatorAnswers: [receipt] },
      });
    }
    return route.fulfill({
      json: {
        ...question,
        state: 'answered',
        revision: 2,
        notice: 'failed',
        actions: ['retryNotice'],
        result: { responder: 'User', choiceId: 'one', text: 'Pick blue', actionKey },
      },
    });
  });
  const card = page.getByLabel('Agent question', { exact: true });
  await card.getByRole('button', { name: 'Pick blue' }).click();
  await expect(card.getByRole('button', { name: 'Retry notification' })).toBeVisible();
  await expect(card.getByText('Previous answer')).toHaveCount(0);
  await card.getByRole('button', { name: 'Dismiss question' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Operator answer' })).toBeVisible();
});

// A browser verifies sticky positioning and native keyboard input over xterm.
test('a narrow Claude card keeps Send visible while all four parts scroll', async ({ page }) => {
  const { inputs } = await installRoutes(page);
  const parts = ['First', 'Second', 'Third', 'Fourth'].map((header) => ({
    header,
    text: header + ' question?',
    multiSelect: false,
    options: [{ id: 'a', label: 'Pick ' + header, description: 'Long explanation '.repeat(30) }],
  }));
  await page.setViewportSize(NARROW);
  await new ChatTerminalPage(page).open();
  await page.route('**/api/projects/*/questions*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            projectId: PROJECT_ID,
            agentId: AGENT_ID,
            sessionId: SESSION_ID,
            runId: 'run',
            requestId: 'picker',
            source: 'native',
            provider: 'claude',
            kind: 'question',
            state: 'open',
            revision: 1,
            readAt: 1,
            text: 'Questions',
            actions: ['answer', 'delegate'],
            parts,
            choices: [],
            notice: 'none',
          },
        ],
      },
    }),
  );
  const card = page.getByLabel('Agent question', { exact: true });
  await card.evaluate((element) => {
    element.style.width = '270px';
  });
  const send = card.getByRole('button', { name: 'Send answer' });
  await expect(send).toBeDisabled();
  await expect(send).toBeInViewport({ ratio: 1 });
  for (const { header } of parts) {
    const option = card.getByRole('radio', { name: new RegExp('Pick ' + header) });
    await option.focus();
    await expect(option).toBeInViewport({ ratio: 1 });
    await option.press('Space');
    await expect(option).toBeChecked();
    await expect(send).toBeInViewport({ ratio: 1 });
  }
  const last = card.getByRole('textbox').last();
  await last.focus();
  await last.pressSequentially('Other');
  await expect(last).toHaveValue('Other');
  await card.getByRole('button', { name: 'Answer in terminal' }).scrollIntoViewIfNeeded();
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(send).toBeEnabled();
  expect(await card.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(inputs).toEqual([]);
});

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

interface SentInput {
  kind?: string;
  requestId: string;
  data: string;
}

async function openForm(page: Page) {
  const socket = await installRoutes(page);
  await page.route(/\/api\/tracks\?/, (route) => route.fulfill({ json: { items: [], total: 0 } }));
  await page.setViewportSize(WIDE);
  await page.goto('/chat');
  await expect.poll(() => socket.ready.has(SESSION_ID)).toBe(true);
  const terminal = page.getByRole('region', { name: `Inline terminal for ${AGENT_NAME}` });
  const box = terminal.locator('form textarea');
  const button = terminal.locator('form button[type=submit]');
  await box.click();
  await expect(box).toBeFocused();
  const sent = () => socket.inputs as SentInput[];
  const messages = () => sent().filter((input) => input.kind === 'form-text');
  const answer = (code: 'OK' | 'DELIVERY_ERROR') =>
    socket.acks.at(-1)!({ ok: code === 'OK', code, requestId: messages().at(-1)!.requestId });
  // The text must still be in the box while DevChain has not answered.
  const submit = async (text: string) => {
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await expect.poll(() => sent().length).toBeGreaterThan(0);
    await expect(box).toHaveValue(text);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ kind: 'form-text', data: text });
  };
  return { terminal, box, button, sent, messages, answer, submit };
}

test('focus, caret and later typing survive a confirmed send', async ({ page }) => {
  const { box, button, sent, answer, submit } = await openForm(page);
  await submit('first message');
  await expect(button).toHaveText('Sending…');
  await expect(box).toBeFocused();
  await page.keyboard.type(' and more');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  // Nothing on the page shows that a key sends nothing, so give a second send time to arrive.
  await page.waitForTimeout(150);
  expect(sent()).toHaveLength(1);

  answer('OK');
  await expect(box).toHaveValue(' and more');
  await expect(box).toBeFocused();
  await page.keyboard.type('X');
  await expect(box).toHaveValue(' and moXre');
});

test('after a failed send, only a new Enter on "Send again" sends the message', async ({
  page,
}) => {
  const { terminal, box, button, sent, answer, submit } = await openForm(page);
  await submit('deploy it');
  answer('DELIVERY_ERROR');
  await expect(terminal.getByRole('alert')).toContainText('Could not confirm this message');
  await expect(page.getByText('Could not confirm', { exact: true })).toBeVisible();
  // Neither the line nor the toast takes the focus.
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('deploy it');
  await expect(button).toHaveText('Send again');

  await page.keyboard.down('Enter');
  await expect(button).toBeFocused();
  // More `down` calls of a held key are its auto-repeat.
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.waitForTimeout(150);
  expect(sent()).toHaveLength(1);
  await expect(button).toBeFocused();

  await page.keyboard.press('Enter');
  await expect.poll(() => sent().length).toBe(2);
  expect(sent()[1].requestId).not.toBe(sent()[0].requestId);
  await expect(box).toBeFocused();
  answer('OK');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
  await expect(terminal.getByRole('alert')).toHaveCount(0);
});

test('"Inspect terminal" focuses the terminal and sends nothing', async ({ page }) => {
  const { terminal, box, button, sent, messages, answer, submit } = await openForm(page);
  await submit('look first');
  answer('DELIVERY_ERROR');
  await expect(button).toHaveText('Send again');

  await page.keyboard.press('Shift+Tab');
  await expect(terminal.getByRole('button', { name: 'Inspect terminal' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(terminal.locator('.xterm-helper-textarea')).toBeFocused();
  await page.waitForTimeout(150);
  expect(sent()).toHaveLength(1);
  await expect(box).toHaveValue('look first');

  await box.click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(button).toHaveText('Send');
  await page.keyboard.press('Enter');
  await expect.poll(() => messages().length).toBe(2);
  expect(messages()[1].data).toBe('look first!');
});

test('after a lost answer, the second Enter repeats the same request', async ({ page }) => {
  // The form waits 19 s for the answer.
  test.setTimeout(60_000);
  const { box, button, sent, answer, submit } = await openForm(page);
  await submit('only once');
  await expect(button).toHaveText('Send again', { timeout: 30_000 });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('only once');

  await page.keyboard.press('Enter');
  await expect.poll(() => sent().length).toBe(2);
  expect(sent()[1].requestId).toBe(sent()[0].requestId);
  answer('OK');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
});
