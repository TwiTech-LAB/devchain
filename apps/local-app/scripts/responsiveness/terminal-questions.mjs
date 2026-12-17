// From apps/local-app, run pnpm build:ui then node scripts/responsiveness/terminal-questions.mjs.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { install } from './browser-fixture.mjs';

const evidence = process.env.TERMINAL_QUESTION_EVIDENCE ?? '../../output/user-attention-inbox';
await mkdir(evidence, { recursive: true });
const projectId = '55555555-5555-4555-8555-555555555555';
const uuid = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const A = uuid(3001),
  B = uuid(3002);
const stamp = '2024-01-01T00:00:00.000Z';
const track = { id: uuid(9000), projectId, name: 'Checkout', status: 'active', slug: 'checkout' };
const agents = Array.from({ length: 17 }, (_, i) => ({
  id: uuid(1001 + i),
  projectId,
  profileId: uuid(2001 + i),
  trackId: i === 1 ? track.id : null,
  name: i < 2 ? 'Coder' : 'Reviewer ' + i,
  type: 'agent',
  providerConfigId: null,
  providerConfig: null,
  createdAt: stamp,
  updatedAt: stamp,
}));
const sessions = agents.map((a, i) => ({
  id: uuid(3001 + i),
  agentId: a.id,
  tmuxSessionId: 'synthetic-' + i,
  name: 'Session ' + i,
  status: 'running',
  startedAt: stamp,
  endedAt: null,
  createdAt: stamp,
  updatedAt: stamp,
  epicId: null,
}));
function question(i = 0, number = i) {
  const a = agents[i];
  return {
    requestId: uuid(5001 + number),
    projectId,
    projectName: 'Project',
    trackId: a.trackId,
    trackName: a.trackId ? track.name : 'Main',
    agentId: a.id,
    agentName: a.name,
    sessionId: sessions[i].id,
    runId: uuid(6001 + i),
    revision: 1,
    source: 'agent',
    toolUseId: null,
    state: 'open',
    text:
      [
        'Which checks should I run?',
        'How should I handle the timeout?',
        'Should I include the browser tests?',
      ][number] ?? 'Continue verification?',
    choices: [
      { id: 'one', label: 'Retry checks that timed out' },
      { id: 'all', label: 'Run all 16 checks' },
      { id: 'pause', label: 'Pause for now' },
    ],
    recommendedChoiceId: 'one',
    userOnly: false,
    delegated: false,
    actions: ['answer', 'delegate', 'escalate'],
    escalation: 'none',
    result: null,
    notice: 'none',
    createdAt: number + 1,
    readAt: null,
  };
}
const list = (items) => ({ items, total: items.length, limit: 100, offset: 0 });
const button = (within, name) =>
  within.getByRole('button', { name, exact: typeof name === 'string' });
const NO_TERMINAL_EVENTS = { resize: 0, focus: 0, input: 0, subscribe: 0, unsubscribe: 0 };
const frames = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );

class TerminalPage {
  constructor(page, mode, scenario) {
    this.page = page;
    this.mode = mode;
    this.scenario = scenario;
    this.questions = [question()];
    this.posts = [];
    this.readPosts = [];
    this.packets = [];
    this.sockets = [];
    this.active = new Map();
    this.peakSockets = 0;
    this.peakSessions = 0;
    this.socketSubscriptions = [];
    this.reads = 0;
    this.statusReads = 0;
    this.errors = [];
    this.lifetimes = new Map(sessions.map((s) => [s.id, s.id]));
  }
  terminal(id = A) {
    return this.page.locator(`[data-terminal-session="${id}"]`);
  }
  floating(id = A) {
    return this.page.locator(`[data-floating-terminal="${id}"]`);
  }
  card(id = A) {
    return this.terminal(id).getByRole('complementary', { name: 'Agent question' });
  }
  pill(id = A) {
    if (id !== A && id !== B)
      return button(
        this.page,
        new RegExp(
          'Reviewer ' + sessions.findIndex((s) => s.id === id) + ' .*(Needs you|Questions)',
        ),
      );
    return button(
      this.page,
      id === A ? /Coder.*Main.*(Needs you|Questions)/ : /Coder.*Checkout.*(Needs you|Questions)/,
    );
  }
  async setup() {
    const { page, mode } = this;
    page.setDefaultTimeout(7500);
    page.on('pageerror', (err) => this.errors.push(err.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === new URL(baseURL).origin
        ? route.continue()
        : route.abort(),
    );
    await install(page, 5, {
      withholdSubscribe: (id) =>
        this.scenario.startsWith('attach-') && id === A && this.counts().subscribe === 1,
      terminalLifetimeId: (id) => this.lifetimes.get(id),
      socket: (socket) => {
        this.sockets.push(socket);
        this.active.set(socket, new Set());
        this.socketSubscriptions.push(0);
        this.peakSockets = Math.max(this.peakSockets, this.active.size);
      },
      packet: (event, payload, socket) => {
        if (!event.startsWith('terminal:')) return;
        const id = payload?.sessionId;
        if (event === 'terminal:subscribe') {
          if ([...this.active.values()].some((s) => s.has(id)))
            this.errors.push('Duplicate active subscription ' + id);
          this.active.get(socket)?.add(id);
          this.peakSessions = Math.max(this.peakSessions, this.active.get(socket).size);
          this.socketSubscriptions[this.sockets.indexOf(socket)]++;
        }
        if (event === 'terminal:unsubscribe') this.active.get(socket)?.delete(id);
        this.packets.push({ event: event.slice(9), session: id });
      },
    });
    const layouts = Object.fromEntries(
      [A, B].map((id, i) => [
        id,
        {
          width:
            this.scenario === 'dock' ? 480 : this.scenario.startsWith('floating-') ? 1040 : 630,
          height: this.scenario.startsWith('floating-') ? 620 : 520,
          x:
            i || this.scenario === 'existing'
              ? 770
              : this.scenario.startsWith('floating-')
                ? 290
                : 55,
          y: 82,
          maximized: false,
        },
      ]),
    );
    await page.addInitScript(
      (layouts) =>
        localStorage.setItem(
          'devchain:terminalWindows',
          JSON.stringify({ layouts, zCounter: 1000 }),
        ),
      layouts,
    );
    await page.route('**/api/**', async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path.includes('/questions')) return this.api(route, path);
      if (path === '/api/sessions/' + A && req.method() === 'PATCH') {
        this.rename = req.postDataJSON().name;
        return route.fulfill({ json: { ...sessions[0], name: this.rename } });
      }
      if (req.method() !== 'GET' && /\/sessions\//.test(path)) {
        this.errors.push('Unexpected session mutation ' + path);
        return route.abort();
      }
      const prompt = {
        id: uuid(7100),
        projectId,
        title: 'Review changes',
        tags: ['type:custom'],
        content: 'Review this',
      };
      const routes = {
        '/api/prompts': list([prompt]),
        ['/api/prompts/' + prompt.id]: prompt,
        '/api/settings': { instanceMode: 'local', terminal: { inputMode: mode } },
        '/api/tracks': list([track]),
        '/api/agents': list(agents.filter((a) => !a.trackId)),
        '/api/sessions': sessions,
        '/api/sessions/agents/presence': Object.fromEntries(
          sessions.map((s) => [
            s.agentId,
            { online: true, sessionId: s.id, activityState: 'idle' },
          ]),
        ),
      };
      const json = routes[path] ?? agents.find((a) => path === '/api/agents/' + a.id);
      if (json) return route.fulfill({ json });
      return route.fallback();
    });
  }
  async api(route, path) {
    const req = route.request();
    if (path.endsWith('/questions')) {
      this.reads++;
      return route.fulfill({ json: { items: this.questions.filter((q) => q.state === 'open') } });
    }
    if (path.endsWith('/read')) {
      const current = this.questions.find(
        (q) => path === `/api/projects/${projectId}/questions/${q.requestId}/read`,
      );
      assert.equal(req.method(), 'POST');
      assert(path.startsWith(`/api/projects/${projectId}/questions/`));
      this.readPosts.push(path.split('/').at(-2));
      if (!current || current.state !== 'open') return route.fulfill({ status: 404, json: {} });
      if (current.runId !== req.postDataJSON().runId)
        return route.fulfill({ status: 409, json: {} });
      assert.deepEqual(req.postDataJSON(), { sessionId: current.sessionId, runId: current.runId });
      current.readAt ??= Date.now();
      return route.fulfill({ json: { readAt: current.readAt } });
    }
    if (req.method() === 'POST') this.posts.push(req.postDataJSON());
    const q = this.questions.find((q) => path.includes(q.requestId));
    if (!q) return route.fulfill({ status: 404, json: {} });
    if (req.method() === 'GET') {
      this.statusReads++;
      if (this.dropStatus) return route.abort();
      return route.fulfill({ json: q });
    }
    const input = req.postDataJSON();
    if (
      input.sessionId !== q.sessionId ||
      input.runId !== q.runId ||
      input.revision !== q.revision
    ) {
      this.errors.push('wrong session, run or revision');
      return route.fulfill({ status: 409, json: {} });
    }
    if (input.action === 'answer') {
      if (this.pending) await this.pending.promise;
      if (this.scenario === 'failure') return route.fulfill({ status: 503, json: {} });
      const other = this.scenario === 'other';
      const failed = this.scenario.startsWith('notice-');
      Object.assign(q, {
        state: 'answered',
        notice: failed ? 'failed' : 'sent',
        actions: failed ? ['retryNotice'] : [],
        result: {
          responder: other ? 'Operator' : 'User',
          choiceId: input.choiceId,
          text: 'Retry checks',
          actionKey: other ? 'other' : input.actionKey,
        },
      });
    } else if (input.action === 'retryNotice') {
      assert.equal(q.state, 'answered');
      assert.equal(q.notice, 'failed');
      q.notice = 'sent';
      q.actions = [];
    } else if (input.action === 'escalate') {
      q.escalation = 'sent';
      q.readAt ??= Date.now();
      q.actions = ['answer', 'delegate'];
    } else {
      q.delegated = input.action === 'delegate';
      q.actions = ['answer', q.delegated ? 'revoke' : 'delegate', 'escalate'];
    }
    q.revision++;
    if (this.scenario === 'lost') return route.abort();
    if (this.scenario === 'other') return route.fulfill({ status: 409, json: {} });
    return route.fulfill({ json: q });
  }
  async open(surface = 'floating') {
    const { page } = this;
    await page.goto(surface === 'inline' ? '/chat?agent=' + agents[0].id : '/board');
    await expect(this.pill()).toHaveCount(1);
    if (surface === 'inline') {
      await expect(this.card()).toBeVisible();
    }
    await this.pill().click();
    await expect(this.card()).toBeVisible();
    await expect(this.floating()).toHaveCount(surface === 'inline' ? 0 : 1);
    await expect
      .poll(() => this.packets.some((p) => p.session === A && p.event === 'restore_viewport_modes'))
      .toBe(true);
    await page.evaluate(() => document.fonts.ready);
    await frames(page);
  }
  counts(from = 0) {
    const counts = { ...NO_TERMINAL_EVENTS };
    for (const { event } of this.packets.slice(from)) {
      if (Object.hasOwn(counts, event)) counts[event]++;
    }
    return counts;
  }
  async escapeAfterAction() {
    const { page, mode } = this;
    await this.open('inline');
    const card = this.card();
    const start = this.packets.length;
    if (mode === 'form') {
      await button(card, /Allow Operator/).click();
      await expect(button(card, /Revoke Operator/)).toBeVisible();
    } else {
      await button(card, 'Escalate to Project Owner').click();
      await expect(card.getByText('Sent to Project Owner')).toBeVisible();
    }
    await page.evaluate(() => document.activeElement?.blur());
    assert(await page.evaluate(() => document.activeElement === document.body));
    await page.keyboard.press('Escape');
    await frames(page);
    const first = this.counts(start);
    assert.deepEqual(first, NO_TERMINAL_EVENTS);
    await expect(card).toHaveCount(0);
    await expect(
      mode === 'form' ? this.form() : this.terminal().locator('.xterm-helper-textarea'),
    ).toBeFocused();
    assert.equal(this.posts.length, 1);
    // A second Escape belongs to the terminal again.
    await page.keyboard.press('Escape');
    await expect.poll(() => this.counts(start).input).toBe(1);
    return { action: this.posts[0].action, first, directEscape: this.counts(start).input };
  }

  async heldGesture(control, gesture, change) {
    const { page } = this;
    await this.open('inline');
    const card = this.card();
    const start = this.packets.length;
    const target = button(card, control === 'grant' ? /Allow Operator/ : /Retry checks/);
    const point = await target.boundingBox();
    if (gesture === 'space') {
      await target.focus();
      await page.keyboard.down('Space');
    } else {
      await page.mouse.move(point.x + point.width / 2, point.y + point.height / 2);
      await page.mouse.down();
    }
    const original = this.questions[0];
    const replacement = { ...original, text: 'Which checks should I skip?' };
    if (change === 'request') replacement.requestId = uuid(5100);
    if (change === 'revision') replacement.revision++;
    if (change === 'run') replacement.runId = uuid(6200);
    this.questions = [replacement];
    await expect(card).toContainText(replacement.text, { timeout: 7500 });
    if (gesture === 'space') await page.keyboard.up('Space');
    else await page.mouse.up();
    await frames(page);
    assert.equal(this.posts.length, 0);
    await expect(target).toBeEnabled();
    const events = this.counts(start);
    assert.deepEqual(events, NO_TERMINAL_EVENTS);
    return { control, gesture, change, posts: this.posts.length, events };
  }

  refreshQuestions() {
    this.sockets[0].send(
      '42' +
        JSON.stringify([
          'message',
          {
            topic: 'session/' + A,
            type: 'state_change',
            ts: stamp,
            payload: { status: 'running' },
          },
        ]),
    );
  }

  // Only a browser checks that Enter still reaches the focused pill after a phone read.
  async dockReadFocus(minimized) {
    const second = question(0, 1);
    this.questions.push(second);
    if (minimized) {
      await this.open('floating');
      await button(this.floating(), 'Minimize window').click();
      await expect(this.card()).toHaveCount(0);
    } else await this.page.goto('/board');
    const pill = this.pill();
    await expect(pill).toContainText('Needs you (2)');
    await pill.focus();
    this.questions[0].readAt = Date.now();
    this.refreshQuestions();
    await expect(pill).toContainText('Needs you (1)');
    await expect(pill).toBeFocused();
    await this.page.keyboard.press('Enter');
    await expect(this.card()).toHaveAttribute('data-question-card', second.requestId);
    return { minimized, opened: second.requestId };
  }

  // Real browser focus, stacking and a live draft must survive both reads and queue changes.
  async discussQueue() {
    const { page } = this;
    this.questions = [];
    await page.goto('/chat?agent=' + agents[0].id);
    const input = this.form();
    await expect(input).toBeEditable();
    await input.fill('My draft');
    const card = this.card();
    const [first, second] = [0, 1].map((n) => ({
      ...question(0, n),
      userOnly: true,
      actions: ['answer'],
    }));
    this.questions = [first, second];
    const start = Date.now();
    this.refreshQuestions();
    await expect(card).toContainText(first.text);
    await expect(card).toContainText('Only you can answer');
    await expect(button(card, /Operator|Escalate/)).toHaveCount(0);
    await expect(this.pill()).toContainText('Needs you (2)');
    await button(card, 'Discuss in terminal').click();
    await expect(input).toBeFocused();
    await expect(this.pill()).toContainText('Needs you (1)');
    const elapsed = first.readAt - start;
    assert(elapsed >= 0 && elapsed < 1000);
    await page.keyboard.type(' continues');
    await page.waitForTimeout(1100);
    await expect(card).toHaveCount(0);
    await expect(input).toHaveValue('My draft continues');
    await expect(input).toBeFocused();
    assert.deepEqual(this.readPosts, [first.requestId]);
    assert.equal(second.readAt, null);
    const reopen = page.locator('[data-question-button]');
    await expect(reopen).toContainText('Needs you (1)');
    await reopen.click();
    await expect(card).toContainText(second.text);
    await expect(this.pill()).toContainText('Questions (2)');
    await expect(card).toContainText(second.text);
    await expect(card).toBeFocused();
    await button(card, 'Dismiss question').click();
    await expect(reopen).toContainText('Questions (2)');
    await reopen.click();
    await expect(card).toContainText(second.text);
    await button(card, 'Discuss in terminal').click();
    const fresh = question(0, 2);
    this.questions.push(fresh);
    this.refreshQuestions();
    await expect(this.pill()).toContainText('Needs you (1)');
    await expect(card).toContainText(fresh.text);
    await expect(input).toHaveValue('My draft continues');
    await expect(input).toBeFocused();
    await button(card, 'Dismiss question').click();
    assert.deepEqual(this.readPosts, [first.requestId, second.requestId]);
    assert.equal(this.posts.length, 0);
    return { discussMs: elapsed, readPosts: this.readPosts, draft: await input.inputValue() };
  }

  // The actual terminal headers and inputs have distinct focus handling in each layout.
  async failedNotice(surface) {
    const second = question(0, 1);
    const [first] = this.questions;
    this.questions.push(second);
    await this.open(surface);
    const card = this.card();
    const input = this.form();
    await button(card, /Retry checks/).click();
    await expect(button(card, 'Retry notification')).toBeVisible();
    await button(card, 'Next question').click();
    await expect(card).toContainText(second.text);
    await button(card, 'Discuss in terminal').click();
    await expect(input).toBeFocused();
    await this.page.keyboard.type('Still typing');
    await expect(this.pill()).toContainText('Questions (1)');
    second.state = 'resolved';
    this.refreshQuestions();
    await expect(this.pill()).toHaveCount(0);
    await expect(input).toBeFocused();
    await this.page.keyboard.type(' after resolution');
    await expect(card).toHaveCount(0);
    await expect(input).toHaveValue('Still typing after resolution');
    await button(this.page, 'Answer delivery').click();
    await expect(card).toContainText(first.text);
    await expect(card).toBeFocused();
    assert.deepEqual(
      this.posts.map((p) => p.action),
      ['answer'],
    );
    const checks = this.statusReads;
    await button(card, 'Retry notification').click();
    await expect(card).toHaveCount(0);
    await expect(this.page.locator('[data-question-button]')).toHaveCount(0);
    await expect(input).toHaveValue('Still typing after resolution');
    assert(this.statusReads > checks);
    assert.deepEqual(
      this.posts.map((p) => p.action),
      ['answer', 'retryNotice'],
    );
    assert.equal(first.notice, 'sent');
    assert.equal(this.counts().input, 0);
    return { surface, actions: this.posts.map((p) => p.action), draft: await input.inputValue() };
  }

  async interruptedRead(surface) {
    const { page } = this;
    await this.open(surface);
    const card = this.card();
    await expect(this.terminal().locator(':focus')).toHaveCount(1);
    await page.waitForTimeout(450);
    await page.evaluate(() => {
      const cover = document.createElement('div');
      cover.id = 'cover';
      cover.style.cssText = 'position:fixed;inset:0;z-index:9999;background:black';
      document.body.append(cover);
    });
    await frames(page);
    await page.locator('#cover').evaluate((el) => el.remove());
    await page.waitForTimeout(680);
    assert.deepEqual(this.readPosts, []);
    if (surface === 'inline') await button(card, 'Dismiss question').click();
    else await button(this.floating(), 'Minimize window').click();
    await expect(card).toHaveCount(0);
    await page.waitForTimeout(1100);
    assert.deepEqual(this.readPosts, []);
    await this.pill().click();
    await expect(card).toBeVisible();
    await expect(this.pill()).toContainText('Questions (1)');
    await expect(card).toBeVisible();
    assert.deepEqual(this.readPosts, [question().requestId]);
    assert.equal(this.posts.length, 0);
    return { surface, readPosts: this.readPosts };
  }

  async directFocus() {
    const { page } = this;
    this.questions.push(question(1));
    await this.open('inline');
    await this.pill(B).click();
    await expect(this.terminal(B).locator(':focus')).toHaveCount(1);
    await this.card().focus();
    await expect(this.floating(B)).toHaveAttribute('data-window-focused', 'true');
    await page.waitForTimeout(1150);
    // Window B still covers the inline card but no longer owns focus.
    assert.deepEqual(this.readPosts, []);
    await this.floating(B).evaluate((el) => {
      el.parentElement.style.transform = 'translate(50px, 82px)';
    });
    await expect(this.pill()).toContainText('Questions (1)');
    await expect(this.card()).toBeFocused();
    assert.deepEqual(this.readPosts, [question().requestId]);
    return { readPosts: this.readPosts };
  }

  async arrival(order) {
    const { page } = this;
    const discussion = { ...question(), choices: [], recommendedChoiceId: null };
    const native = {
      ...question(0, 1),
      source: 'native',
      toolUseId: 'provider-1',
      choices: [],
      recommendedChoiceId: null,
      userOnly: true,
      actions: [],
    };
    const fresh = question(0, 2);
    const nativeFirst = order === 'native-first';
    this.questions = [nativeFirst ? native : discussion];
    await this.open('inline');
    const start = this.packets.length;
    const card = this.card();
    const reopen = page.locator('[data-question-button]');
    if (order === 'dismissed' || order === 'explicit')
      await button(card, 'Dismiss question').click();
    this.questions.push(nativeFirst ? discussion : order === 'explicit' ? fresh : native);
    const priority = order === 'explicit' ? fresh : native;
    await expect(card).toContainText(priority.text, { timeout: 7500 });
    if (priority === native) {
      await expect(button(card, 'Answer in terminal')).toBeVisible();
      await expect(button(card, /Operator|Escalate/)).toHaveCount(0);
    }
    await card.focus();
    await expect.poll(() => priority.readAt).not.toBeNull();
    await button(card, 'Next question').click();
    await expect(card).toContainText(discussion.text);
    await expect(this.pill()).toContainText('Questions (2)');
    const reads = this.reads;
    await expect.poll(() => this.reads).toBeGreaterThan(reads);
    await frames(page);
    await expect(card).toContainText(discussion.text);
    await this.pill().click();
    await expect(card).toBeFocused();
    await expect(card).toContainText(discussion.text);
    await button(card, 'Dismiss question').click();
    await expect(card).toContainText(priority.text);
    await button(card, 'Dismiss question').click();
    await expect(card).toHaveCount(0);
    await reopen.click();
    await expect(card).toContainText(priority.text);
    await button(card, 'Dismiss question').click();
    await this.pill().click();
    await expect(card).toContainText(priority.text);
    const events = this.counts(start);
    assert.deepEqual(events, NO_TERMINAL_EVENTS);
    assert.equal(this.posts.length, 0);
    return { order, priority: priority.source, posts: this.posts.length, events };
  }

  async dock() {
    const { page } = this;
    this.questions.push(question(0, 2), question(1));
    await this.open();
    const card = this.card();
    const win = this.floating();
    await expect(button(page, 'Expand terminal dock')).toHaveAttribute('aria-expanded', 'false');
    await expect(this.pill()).toHaveCount(1);
    await expect(this.pill()).toContainText('Needs you (2)');
    await expect(this.pill(B)).toHaveCount(1);
    const header = win.locator('header');
    const selector = button(header, /Switch session/);
    const size = await header.evaluate((el) => ({
      width: el.clientWidth,
      scroll: el.scrollWidth,
      height: el.offsetHeight,
      outerWidth: el.parentElement.offsetWidth,
    }));
    assert.equal(size.outerWidth, 480);
    assert.equal(size.width, size.scroll);
    assert.equal(size.height, 44);
    const box = await card.boundingBox();
    const viewportHeight = await card.evaluate((el) => el.parentElement.clientHeight);
    assert(box.height <= viewportHeight / 2 + 1);
    await selector.click();
    await expect(page.getByRole('menuitem')).toHaveCount(17);
    await expect(page.getByRole('menuitem', { name: /Coder.*Checkout/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await button(header, 'Open terminal actions').click();
    await page.getByRole('menuitem', { name: 'Copy session ID' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(A);
    await button(header, 'Open terminal actions').click();
    await page.getByRole('menuitem', { name: 'Rename session' }).click();
    const rename = page.getByRole('textbox', { name: 'Session name' });
    await rename.fill('Local test');
    await rename.press('Enter');
    await expect.poll(() => this.rename).toBe('Local test');
    if (await page.getByRole('menu').count()) await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(card).toBeVisible();
    for (const name of ['Restart session', 'Terminate session']) {
      await this.pill().click({ button: 'right' });
      await page.getByRole('menuitem', { name }).click();
      const dialog = page.getByRole('dialog', { name });
      await expect(dialog).toBeVisible();
      await button(dialog, 'Cancel').click();
      await expect(dialog).toHaveCount(0);
      await expect(card).toBeVisible();
    }
    await card.focus();
    await expect(this.pill()).toContainText('Needs you (1)');
    await button(card, 'Next question').click();
    await expect(card).toContainText(question(0, 2).text);
    await this.pill().click();
    await expect(win).toHaveCount(0);
    await this.pill().click();
    await expect(card).toContainText(question(0, 2).text);
    await expect.poll(() => this.counts().subscribe).toBe(2);
    await button(card, 'Dismiss question').click();
    await expect(card).toContainText(question(0, 0).text);
    await button(card, 'Dismiss question').click();
    await expect(card).toHaveCount(0);
    await expect(header.locator('[data-question-button]')).toBeVisible();
    assert.deepEqual(
      await header.evaluate((el) => [el.offsetHeight, el.clientWidth, el.scrollWidth]),
      [44, 478, 478],
    );
    await this.pill().click();
    await expect(card).toBeVisible();
    assert.equal(this.counts().subscribe, 2);
    await this.pill().click();
    await expect(win).toHaveCount(0);
    await expect(this.pill()).toBeVisible();
    await this.pill().click();
    await expect(card).toBeVisible();
    await expect.poll(() => this.counts().subscribe).toBe(3);
    await selector.click();
    await page.getByRole('menuitem', { name: /Coder.*Checkout/ }).click();
    await expect(this.card(B)).toBeVisible();
    await expect(card).toBeVisible();
    await expect
      .poll(() => this.packets.some((p) => p.session === B && p.event === 'restore_viewport_modes'))
      .toBe(true);
    const beforeClick = this.packets.length;
    await this.terminal(B)
      .locator('.xterm-screen')
      .click({ position: { x: 10, y: 15 } });
    await expect(this.card(B)).toHaveCount(0);
    await expect
      .poll(() =>
        this.packets.slice(beforeClick).some((p) => p.event === 'focus' && p.session === B),
      )
      .toBe(true);
    const affectedA = this.packets.slice(beforeClick).filter((p) => p.session === A);
    assert.deepEqual(affectedA, []);
    await expect(card).toBeVisible();
    await this.pill().click();
    await expect(win).toHaveAttribute('data-window-focused', 'true');
    await expect(card).toBeVisible();
    await this.pill(B).click();
    await expect(this.card(B)).toContainText(question(0, 1).text);
    await expect(card).toBeVisible();
    await this.pill().click();
    await expect(win).toHaveAttribute('data-window-focused', 'true');
    assert.equal(this.counts().subscribe, 4);
    await expect(this.terminal()).toHaveCount(1);
    await expect(this.terminal(B)).toHaveCount(1);
    await button(header, 'Close window').click();
    await expect(win).toHaveCount(0);
    await this.pill().click();
    await expect(card).toBeVisible();
    await expect(this.terminal()).toHaveCount(1);
    assert.equal(this.posts.length, 0);
    return {
      header: size,
      cardHeight: box.height,
      selectorCount: 17,
      copied: true,
      renamed: true,
      confirmationsCancelled: 2,
      focusedToggle: true,
      queuedReveal: true,
      unfocusedReveal: true,
      secondTerminalIsolated: true,
      firstTerminalPacketsDuringSecondClick: affectedA.length,
      windowlessReopen: true,
      actions: this.posts.length,
    };
  }
  form(id = A) {
    return this.terminal(id).getByPlaceholder('Type command...');
  }

  async overlap() {
    const { page, mode } = this;
    this.questions.push(question(1));
    await this.open('inline');
    const original = await this.terminal().elementHandle();
    await this.pill(B).click();
    await expect(this.card(B)).toBeVisible();
    await expect
      .poll(() => this.packets.some((p) => p.session === B && p.event === 'restore_viewport_modes'))
      .toBe(true);
    const bounds = await this.floating(B).boundingBox();
    assert.deepEqual(bounds, { x: 770, y: 82, width: 630, height: 520 });
    if (mode === 'form') await this.form(B).fill('B draft');
    const target = button(this.card(), /Retry checks/);
    const hit = () =>
      target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return document
          .elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          ?.closest('[data-terminal-session]')?.dataset.terminalSession;
      });
    assert.equal(await hit(), B);
    const before = this.packets.length;
    await this.pill().click();
    await expect(this.card()).toBeFocused();
    assert.equal(await hit(), A);
    await target.click({ trial: true });
    await expect(this.floating(B)).toHaveCount(1);
    assert.deepEqual(this.counts(before), NO_TERMINAL_EVENTS);
    await this.pill(B).click();
    await expect(this.floating(B)).toHaveAttribute('data-window-focused', 'true');
    await button(this.floating(B), /Switch session/).click();
    await page.getByRole('menuitem', { name: /Coder.*Main/ }).click();
    const input = mode === 'form' ? this.form() : this.terminal().locator('.xterm-helper-textarea');
    await expect(input).toBeFocused();
    assert.equal(await hit(), A);
    await page.keyboard.type('x');
    if (mode === 'form') {
      await expect(this.form()).toHaveValue('x');
      await expect(this.form(B)).toHaveValue('B draft');
      assert.equal(this.counts().input, 0);
    } else {
      await expect.poll(() => this.counts().input).toBe(1);
      assert.equal(this.packets.find((p) => p.event === 'input').session, A);
    }
    assert(await original.evaluate((el) => el.isConnected));
    assert.equal(this.counts().subscribe, 2);
    assert.equal(this.posts.length, 0);
    return { mode, bounds, hit: await hit(), inputs: this.counts().input };
  }

  // A slow attach is cancelled on unsubscribe. Only the next view gets an acknowledgement.
  async firstAttachment(inline) {
    const { page } = this;
    await page.goto(inline ? '/chat?agent=' + agents[0].id : '/board');
    if (!inline) await this.pill().click();
    await expect(this.card()).toBeVisible();
    await expect.poll(() => this.counts().subscribe).toBe(1);
    const form = this.form();
    const paste = async () => {
      await page.evaluate(() => navigator.clipboard.writeText(' pasted'));
      await page.keyboard.press('Control+v');
    };
    const insert = async () => {
      await form.focus();
      await page.keyboard.press('Alt+Shift+p');
      await button(page, /Review changes Prompt ID/).click();
    };
    await form.focus();
    await page.keyboard.type('draft saved?');
    await paste();
    const early = await form.inputValue();
    await expect(form).not.toBeEditable();
    if (inline) {
      await insert();
      await expect(page.getByRole('alert')).toContainText('NOT_READY');
      await page.keyboard.press('Escape');
    }
    await form.press('Enter');
    if (inline) await button(page, 'Open terminal in window').click();
    else {
      await this.pill().click();
      await expect(this.floating()).toHaveCount(0);
      await this.pill().click();
    }
    await expect(this.floating()).toHaveCount(1);
    await expect(form).toBeEditable();
    await expect.poll(() => this.counts().subscribe).toBe(2);
    assert.equal(this.counts().unsubscribe, 1);
    assert.equal(early, '');
    await expect(form).toHaveValue('');
    await form.focus();
    await page.keyboard.type('accepted');
    await paste();
    await expect(form).toHaveValue('accepted pasted');
    if (inline) {
      await button(page, 'Reopen terminal in chat').click();
      await expect(this.floating()).toHaveCount(0);
      await expect(form).toHaveValue('accepted pasted');
      await insert();
      await expect(form).toHaveValue('accepted pastedReview this');
    } else {
      await button(this.floating(), 'Minimize window').click();
      await expect(this.floating()).toHaveCount(0);
      await this.pill().click();
      await expect(form).toHaveValue('accepted pasted');
    }
    assert.equal(this.counts().input, 0);
    assert.equal(this.posts.length, 0);
    return {
      early,
      inputs: this.counts().input,
      restored: await form.inputValue(),
      ...(inline && { earlyPrompt: 'NOT_READY' }),
    };
  }

  async secondQuestion() {
    const second = question(0, 2);
    this.questions = [{ ...question(), choices: [], recommendedChoiceId: null }, second];
    await this.open('inline');
    const card = this.card();
    await button(card, 'Next question').click();
    const selected = () => expect(card).toHaveAttribute('data-question-card', second.requestId);
    await selected();
    await button(card, /Allow Operator/).click();
    await expect(button(card, /Revoke Operator/)).toBeVisible();
    await selected();
    await button(card, /Revoke Operator/).click();
    await expect(button(card, /Allow Operator/)).toBeVisible();
    await selected();
    await button(card, 'Escalate to Project Owner').click();
    await expect(card.getByText('Sent to Project Owner')).toBeVisible();
    await selected();
    assert.equal(this.questions[0].revision, 1);
    assert.equal(second.revision, 4);
    // A remote revision keeps selection but invalidates a gesture begun on this revision.
    const choice = button(card, /Retry checks/);
    await choice.focus();
    await this.page.keyboard.down('Space');
    const remote = {
      ...second,
      revision: second.revision + 1,
      text: 'Which tests should I include?',
    };
    this.questions[1] = remote;
    await expect(card).toContainText(remote.text, { timeout: 7500 });
    await this.page.keyboard.up('Space');
    await frames(this.page);
    await selected();
    await expect(choice).toBeEnabled();
    await expect(card.getByText('Sent to Project Owner')).toBeVisible();
    const actions = this.posts.map((p) => p.action);
    assert.deepEqual(actions, ['delegate', 'revoke', 'escalate']);
    return {
      selected: second.requestId,
      revision: second.revision,
      remoteRevision: remote.revision,
      staleReleasePosts: this.posts.length - 3,
      actions,
      escalation: second.escalation,
    };
  }

  async minimizeDraft() {
    const { page, scenario } = this;
    const handoff = scenario === 'retain-handoff';
    if (scenario === 'retain-cap') for (let i = 1; i < 6; i++) this.questions.push(question(i));
    await this.open(handoff ? 'inline' : 'floating');
    const text = 'unsent draft for A';
    await this.form().click();
    await page.keyboard.type(text);
    await expect(this.form()).toHaveValue(text);
    if (handoff) {
      await button(page, 'Open terminal in window').click();
      await expect(this.floating()).toHaveCount(1);
      await expect(this.form()).toHaveValue(text);
      await this.form().fill(text + ' edited');
      await button(page, 'Reopen terminal in chat').click();
      await expect(this.floating()).toHaveCount(0);
      await expect(this.form()).toHaveValue(text + ' edited');
    } else {
      await this.pill().click();
      await expect(this.card()).toBeVisible();
      const toggle = async () => {
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press('Alt+Shift+x');
      };
      if (scenario === 'retain-cap') {
        for (const session of sessions.slice(1, 6)) {
          await this.pill(session.id).click();
          await expect(this.card(session.id)).toBeVisible();
          await expect(this.form(session.id)).toHaveValue('');
        }
        await expect(page.locator('[data-floating-terminal]')).toHaveCount(5);
      } else if (scenario === 'retain-header')
        await button(this.floating(), 'Minimize window').click();
      else if (scenario === 'retain-toggle') await toggle();
      else await this.pill().click();
      await expect(this.floating()).toHaveCount(0);
      if (scenario === 'retain-toggle') await toggle();
      else await this.pill().click();
      await expect(this.form()).toHaveValue(text);
      if (scenario === 'retain-cap')
        await expect(page.locator('[data-floating-terminal]')).toHaveCount(5);
      await button(this.floating(), 'Minimize window').click();
      await expect(this.floating()).toHaveCount(0);
      // A replacement may reuse the session, replay cursor, and start time with no restart event.
      this.lifetimes.set(A, uuid(8888));
      this.questions[0].state = 'withdrawn';
      await expect(this.pill()).toHaveCount(0, { timeout: 7500 });
      await button(page, /Coder( • Main)?$/).click();
      await expect(this.form()).toHaveValue('');
      await expect
        .poll(
          () =>
            this.packets.filter((p) => p.session === A && p.event === 'restore_viewport_modes')
              .length,
        )
        .toBe(3);
      await expect(this.form()).toHaveValue('');
    }
    await expect(this.terminal()).toHaveCount(1);
    assert.equal(this.counts().input, 0);
    assert.equal(this.posts.length, 0);
    assert.equal(this.peakSessions, scenario === 'retain-cap' ? 5 : 1);
    return {
      inputs: this.counts().input,
      peakSessions: this.peakSessions,
      draftPreserved: true,
      windows: await page.locator('[data-floating-terminal]').count(),
    };
  }

  async delayed() {
    const { page, scenario } = this;
    const inline = scenario === 'inline';
    const card = this.card();
    const win = this.floating();
    const draft = this.terminal().getByPlaceholder('Type command...');
    this.pending = Promise.withResolvers();
    this.dropStatus = scenario === 'lost';
    if (scenario === 'background') this.questions.push(question(1));
    if (scenario === 'existing') {
      this.questions = [];
      await page.goto('/board');
      await button(page, 'Expand terminal dock').click();
      await page.getByTitle('Open session ' + A, { exact: true }).click();
      await expect(win).toBeVisible();
      await expect(this.terminal()).toBeVisible();
      await button(page, 'Collapse terminal dock').click();
      this.questions.push(question());
      await expect(card).toBeVisible({ timeout: 7500 });
    } else await this.open(inline ? 'inline' : 'floating');
    if (scenario === 'restored') {
      await button(win, 'Minimize window').click();
      await expect(win).toHaveCount(0);
      await this.pill().click();
      await expect(card).toBeVisible();
    }
    // A card can mount before the restored xterm finishes its expected second attach.
    const expectedAttaches = scenario === 'restored' ? 2 : 1;
    await expect
      .poll(
        () =>
          this.packets.filter((p) => p.session === A && p.event === 'restore_viewport_modes')
            .length,
      )
      .toBe(expectedAttaches);
    assert.equal(this.counts().subscribe, expectedAttaches);
    const choice = button(card, /Retry checks/);
    const beforeChoice = this.packets.length;
    await choice.click();
    await expect(card.getByText('Sending…')).toBeVisible();
    await expect(choice).toBeDisabled();
    await expect.poll(() => this.posts.length).toBe(1);
    assert.deepEqual(this.counts(beforeChoice), NO_TERMINAL_EVENTS);
    if (scenario === 'draft') await draft.fill('preserve my draft');
    if (scenario === 'background') {
      await this.pill(B).click();
      await expect(this.card(B)).toBeVisible();
      await expect(win).toHaveAttribute('data-window-focused', 'false');
    }
    const reads = this.reads;
    this.pending.resolve();
    await expect.poll(() => this.reads).toBeGreaterThan(reads);
    if (scenario === 'failure') {
      await expect(button(card, 'Retry')).toBeVisible();
      await expect(this.pill()).toBeVisible();
    } else {
      await expect(card).toHaveCount(0);
      await expect(this.pill()).toHaveCount(0);
    }
    if (scenario === 'lost') {
      await expect.poll(() => this.statusReads).toBeGreaterThan(0);
      const statusReads = this.statusReads;
      this.dropStatus = false;
      await this.sockets[0].close({ code: 1001, reason: 'synthetic reconnect' });
      this.active.delete(this.sockets[0]);
      await expect.poll(() => this.sockets.length, { timeout: 10000 }).toBe(2);
      await expect.poll(() => this.statusReads, { timeout: 10000 }).toBeGreaterThan(statusReads);
      await expect(card).toHaveCount(0);
      await expect.poll(() => this.socketSubscriptions).toEqual([1, 1]);
      assert.deepEqual([...this.active.get(this.sockets[1])], [A]);
    }
    if (scenario === 'draft') await expect(draft).toHaveValue('preserve my draft');
    if (scenario === 'background') await expect(this.card(B)).toBeVisible();
    if (scenario === 'fresh') await expect(win).toHaveCount(0);
    else await expect(this.terminal()).toBeVisible();
    await frames(page);
    assert.equal(this.posts.length, 1);
    assert.equal(this.counts().input, 0);
    return {
      posts: this.posts.length,
      terminalVisible: await this.terminal().isVisible(),
      statusReads: this.statusReads,
      inputs: this.counts().input,
    };
  }
  async geometry(surface) {
    const { page } = this;
    await this.open(surface);
    if (this.mode === 'form') {
      this.sockets[0].send(
        '42' +
          JSON.stringify([
            'message',
            {
              topic: 'terminal/' + A,
              type: 'data',
              ts: stamp,
              payload: {
                sequence: 1,
                data: '\r\n  Check the recent changes.\r\n\r\n  I ran the browser checks.\r\n\r\n  \x1b[32m✓ 14 passed\x1b[0m\r\n  \x1b[33m•  2 timed out\x1b[0m\r\n\r\n  The preview is online.\r\n',
              },
            },
          ]),
      );
      await expect(this.terminal().locator('.xterm-rows')).toContainText('14 passed');
      await expect(this.card()).toBeVisible();
      await page.screenshot({
        path: evidence + '/implemented-' + surface + '.png',
        animations: 'disabled',
      });
    }
    const card = this.card();
    const reopen = page.locator('[data-question-button]');
    const before = await this.terminal().evaluate((node) => {
      const screen = node.querySelector('.xterm-screen');
      const host = screen.closest('.xterm').parentElement;
      const boxes = () => [host, screen].map((el) => [el.clientWidth, el.clientHeight]);
      const initial = boxes();
      let changes = 0;
      const observer = new ResizeObserver(() => {
        if (JSON.stringify(boxes()) !== JSON.stringify(initial)) changes++;
      });
      observer.observe(host);
      observer.observe(screen);
      window.gridReport = () => ({
        changes,
        after: boxes(),
        same:
          host.isConnected && screen.isConnected && node.querySelector('.xterm-screen') === screen,
      });
      return initial;
    });
    const start = this.packets.length;
    for (let i = 0; i < 5; i++) {
      await button(card, 'Dismiss question').click();
      await expect(card).toHaveCount(0);
      if (i === 0) await reopen.press('Enter');
      else await reopen.click();
      await expect(card).toBeVisible();
      await expect(card).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await reopen.click();
      await expect(card).toBeVisible();
    }
    await button(card, 'Discuss in terminal').click();
    await expect(card).toHaveCount(0);
    await expect(this.pill()).toBeVisible();
    await reopen.click();
    await button(card, /Allow Operator/).click();
    await button(card, /Revoke Operator/).click();
    await button(card, 'Escalate to Project Owner').click();
    await expect(card.getByText('Sent to Project Owner')).toBeVisible();
    await expect(button(card, /Retry checks/)).toBeEnabled();
    await expect(button(card, 'Escalate to Project Owner')).toHaveCount(0);
    await frames(page);
    const grid = await page.evaluate(() => window.gridReport());
    const events = this.counts(start);
    assert.deepEqual(grid, { changes: 0, after: before, same: true });
    assert.deepEqual(events, NO_TERMINAL_EVENTS);
    assert.deepEqual(
      this.posts.map((p) => p.action),
      ['delegate', 'revoke', 'escalate'],
    );
    assert.equal(this.sockets.length, 1);
    const control = this.packets.length;
    await this.terminal()
      .locator('.xterm-screen')
      .click({ position: { x: 10, y: 15 } });
    await expect.poll(() => this.counts(control).focus).toBeGreaterThan(0);
    await expect(card).toHaveCount(0);
    const directFocus = this.counts(control).focus;
    if (surface === 'inline') await page.setViewportSize({ width: 1260, height: 840 });
    else await button(this.floating(), 'Maximize window').click();
    await expect.poll(() => page.evaluate(() => window.gridReport().changes)).toBeGreaterThan(0);
    const controlLayouts = await page.evaluate(() => window.gridReport().changes);
    return {
      surface,
      mode: this.mode,
      cycles: 10,
      before,
      grid,
      events,
      actions: this.posts.map((p) => p.action),
      directFocus,
      controlLayouts,
    };
  }
}
const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
const baseURL = server.resolvedUrls.local[0];
const browser = await chromium.launch();
const runs = ['inline', 'floating'].flatMap((surface) =>
  ['tty', 'form'].map((mode) => [surface + '-' + mode, mode, (t) => t.geometry(surface)]),
);
runs.push(['read-discuss', 'form', (t) => t.discussQueue()]);
for (const surface of ['inline', 'floating']) {
  runs.push(['read-interrupt-' + surface, 'form', (t) => t.interruptedRead(surface)]);
  runs.push(['notice-' + surface, 'form', (t) => t.failedNotice(surface)]);
}
runs.push(['read-focus', 'form', (t) => t.directFocus()]);
for (const state of ['windowless', 'minimized'])
  runs.push(['read-dock-' + state, 'form', (t) => t.dockReadFocus(state === 'minimized')]);
runs.push(['dock', 'form', (t) => t.dock()]);
for (const mode of ['form', 'tty']) runs.push(['overlap-' + mode, mode, (t) => t.overlap()]);
for (const action of ['pill', 'cap', 'header', 'toggle', 'handoff'])
  runs.push(['retain-' + action, 'form', (t) => t.minimizeDraft()]);
for (const name of [
  'fresh',
  'restored',
  'inline',
  'draft',
  'existing',
  'other',
  'failure',
  'lost',
  'background',
])
  runs.push([name, 'form', (t) => t.delayed()]);
for (const mode of ['form', 'tty'])
  runs.push(['escape-' + mode, mode, (t) => t.escapeAfterAction()]);
for (const control of ['choice', 'grant'])
  for (const gesture of ['space', 'pointer'])
    runs.push([
      'held-' + control + '-' + gesture,
      'form',
      (t) => t.heldGesture(control, gesture, 'request'),
    ]);
runs.push(['held-revision', 'tty', (t) => t.heldGesture('grant', 'space', 'revision')]);
runs.push(['held-run', 'tty', (t) => t.heldGesture('choice', 'pointer', 'run')]);
for (const order of ['older', 'dismissed', 'native-first', 'explicit'])
  runs.push(['arrival-' + order, 'form', (t) => t.arrival(order)]);
runs.push(['attach-pill', 'form', (t) => t.firstAttachment(false)]);
runs.push(['attach-inline', 'form', (t) => t.firstAttachment(true)]);
runs.push(['selection-second', 'form', (t) => t.secondQuestion()]);
const results = [];
try {
  const selected = runs.filter(([name]) => !process.argv[2] || name.includes(process.argv[2]));
  assert(selected.length);
  for (let i = 0; i < selected.length; i += 3) {
    const batch = await Promise.allSettled(
      selected.slice(i, i + 3).map(async ([name, mode, run]) => {
        const context = await browser.newContext({
          baseURL,
          viewport: { width: 1440, height: 900 },
          permissions: ['clipboard-read', 'clipboard-write'],
        });
        const page = await context.newPage();
        const terminal = new TerminalPage(page, mode, name);
        try {
          await terminal.setup();
          const data = await run(terminal);
          assert.deepEqual(terminal.errors, []);
          assert.equal(terminal.peakSockets, 1);
          assert.equal(terminal.sockets.length, name === 'lost' ? 2 : 1);
          console.log('PASS', name, data);
          return {
            name,
            ...data,
            sockets: terminal.sockets.length,
            peakActiveSockets: terminal.peakSockets,
            subscriptionsByConnection: terminal.socketSubscriptions,
            duplicateActiveSubscriptions: 0,
            ...(name === 'lost' && {
              disconnect:
                'After losing POST and first status GET, the fixture closed socket 1 (1001) to trigger reconnect. Socket 2 replaced it.',
            }),
          };
        } catch (error) {
          console.error('FAIL', name, terminal.errors, terminal.packets.slice(-10), error);
          await page.screenshot({ path: '/tmp/question-' + name + '.png' });
          throw error;
        } finally {
          await context.close();
        }
      }),
    );
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  if (!process.argv[2])
    await writeFile(
      evidence + '/implemented-browser.json',
      JSON.stringify(
        {
          method:
            'Production UI in Chromium with synthetic REST and socket replies. Geometry measurements begin after attach. The attach scenarios suppress the first acknowledgement until unsubscribe cancels it. No live PTY, server or device. Layout arrays contain host and screen width and height in CSS pixels. Direct terminal click and deliberate resize are separate positive controls.',
          chromium: browser.version(),
          bundle: (await readFile('dist/ui/index.html', 'utf8')).match(/index-[\w-]+\.js/)[0],
          results,
        },
        null,
        2,
      ) + '\n',
    );
} finally {
  await browser.close();
  await server.close();
}
