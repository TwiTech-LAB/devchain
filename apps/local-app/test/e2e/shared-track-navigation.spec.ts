import { expect, test, type Page, type Route } from '@playwright/test';
import { deferResponse, dispatchReconnect, installProjectPages } from './fixtures/project-pages';

const alpha = {
  id: 'alpha',
  name: 'Alpha',
  projectId: 'p1',
  branch: 'tracks/alpha',
  status: 'active',
};
const beta = { ...alpha, id: 'beta', name: 'Topic', branch: 'tracks/topic' };
const remoteId = '11111111-1111-4111-8111-111111111111';

// Only the real shell exercises the page portal, browser history and both shortcut listeners together.
class TrackHeader {
  constructor(readonly page: Page) {}
  get header() {
    return this.page.getByRole('banner');
  }
  get trigger() {
    return this.page.getByRole('combobox', { name: 'Track', exact: true });
  }
  get project() {
    return this.header.getByRole('combobox', { name: 'Selected project' });
  }

  async navigate(name: 'Chat' | 'Board' | 'Reviews') {
    await this.page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name, exact: true })
      .click();
    await expect(this.page).toHaveURL(new RegExp('/' + name.toLowerCase() + '(?:\\?|$)'));
  }

  async expectChoice(name: string) {
    await expect(this.trigger).toHaveText(name);
    await expect(this.header.getByRole('combobox', { name: 'Track', exact: true })).toBeVisible();
  }

  async choose(name: string) {
    await this.trigger.click();
    const menu = this.page.getByRole('listbox');
    await expect(menu).toBeVisible();
    if (new URL(this.page.url()).pathname !== '/board') {
      await expect(menu.getByRole('option', { name: 'All tracks' })).toHaveCount(0);
    }
    await menu.getByRole('option', { name }).click();
    await this.expectChoice(name);
  }

  saved(projectId = 'p1') {
    return this.page.evaluate((id) => sessionStorage.getItem('chat-track:' + id), projectId);
  }
}

test.beforeEach(async ({ page }) => {
  await installProjectPages(page);
  await page.route('**/api/tracks?*', (route) =>
    route.fulfill({ json: { items: [alpha, beta], total: 2 } }),
  );
  await page.route('**/api/git/branches*', (route) =>
    route.fulfill({ json: [{ name: 'main', isCurrent: true }] }),
  );
  await page.route('**/api/git/commits*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/reviews/active?*', (route) => route.fulfill({ json: { review: null } }));
  await page.route('**/api/git/working-tree?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const file = (params.get('trackId') ?? 'main') + '.ts';
    return route.fulfill({
      json: { changes: { staged: [], unstaged: [], untracked: [file] }, diff: '' },
    });
  });
});

test('Chat, Board and Reviews share a checkout while All tracks stays on Board', async ({
  page,
}) => {
  const ui = new TrackHeader(page);
  await page.goto('/chat');
  await ui.choose('Alpha');
  await ui.navigate('Board');
  await ui.expectChoice('Alpha');
  await expect(page).toHaveURL(/[?&]tr=alpha/);
  await ui.navigate('Reviews');
  await ui.expectChoice('Alpha');
  await expect(page.getByText('alpha.ts', { exact: true })).toBeVisible();
  await ui.choose('Topic');
  await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
  await ui.navigate('Chat');
  await ui.expectChoice('Topic');
  await ui.navigate('Board');
  await ui.expectChoice('Topic');
  await ui.choose('All tracks');
  await expect.poll(() => ui.saved()).toBe('beta');
  await ui.navigate('Chat');
  await ui.expectChoice('Topic');
  await ui.navigate('Reviews');
  await ui.expectChoice('Topic');
  await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
});

test('a Main link overrides the saved track and Back restores Main after typeahead', async ({
  page,
}) => {
  const ui = new TrackHeader(page);
  await page.addInitScript(() => sessionStorage.setItem('chat-track:p1', 'alpha'));
  await page.goto('/reviews?tr=main');
  await expect(page.getByText('main.ts', { exact: true })).toBeVisible();
  await ui.expectChoice('Main');
  const dock = page.getByRole('button', { name: 'Expand terminal dock' });
  await expect(dock).toBeVisible();
  await ui.trigger.press('t');
  await ui.expectChoice('Topic');
  await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
  await expect(dock).toBeVisible();
  await page.goBack();
  await ui.expectChoice('Main');
  await expect.poll(() => ui.saved()).toBe('main');
  await expect(page.getByText('main.ts', { exact: true })).toBeVisible();
  await ui.trigger.focus();
  await page.keyboard.type('gbj');
  await expect(page.getByText('Select a file to view diff')).toBeVisible();
  await ui.trigger.press('ArrowDown');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.type('t');
  await expect(page.getByRole('option', { name: 'Topic' })).toBeFocused();
  await page.keyboard.type('gbj');
  await page.keyboard.press('Escape');
  await expect(ui.trigger).toBeFocused();
  await expect(page).toHaveURL(/\/reviews\?tr=main/);
  await expect(dock).toBeVisible();
  await expect(page.getByText('Select a file to view diff')).toBeVisible();
  await ui.trigger.press('Tab');
  await expect(ui.header.getByRole('textbox', { name: 'Search epics in project' })).toBeFocused();
});

test('an empty project leaves one gap between Project and search until Chat creates a track', async ({
  page,
}) => {
  const ui = new TrackHeader(page);
  const items: (typeof alpha)[] = [];
  await page.route('**/api/tracks{,?*}', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      expect(req.postDataJSON()).toEqual({ projectId: 'p1', name: alpha.name });
      items.push(alpha);
      return route.fulfill({ status: 201, json: { ...alpha, launches: [] } });
    }
    return route.fulfill({ json: { items, total: items.length } });
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/board');
  await expect(page.getByRole('button', { name: 'List view' })).toBeVisible();
  await expect(ui.trigger).toHaveCount(0);
  await ui.navigate('Reviews');
  await expect(page.getByText('main.ts', { exact: true })).toBeVisible();
  await expect(ui.trigger).toHaveCount(0);
  await ui.navigate('Chat');
  const controls = page.getByRole('region', { name: 'Track controls' });
  await expect(controls.getByText('Main', { exact: true })).toBeVisible();
  await expect(controls.getByRole('button', { name: 'Create track' })).toBeVisible();
  const footer = page.getByRole('region', { name: 'All tracks' });
  await expect(footer.getByRole('heading', { name: 'All tracks (0)' })).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Create track' })).toHaveText('Create track');
  await expect(ui.trigger).toHaveCount(0);
  const project = await ui.project.boundingBox();
  const search = await ui.header
    .getByRole('textbox', { name: 'Search epics in project' })
    .boundingBox();
  const gap = await ui.project.evaluate((el) =>
    parseFloat(getComputedStyle(el.parentElement!).columnGap),
  );
  expect(search!.x - project!.x - project!.width).toBeCloseTo(gap, 0);
  const dialog = page.getByRole('dialog', { name: 'Create track' });
  for (const origin of [controls, footer]) {
    const create = origin.getByRole('button', { name: 'Create track' });
    await create.click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(create).toBeFocused();
  }
  await footer.getByRole('button', { name: 'Create track' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill(alpha.name);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await ui.expectChoice(alpha.name);
  await expect(controls.getByText(alpha.name)).toBeVisible();
  await expect(controls.getByRole('button', { name: 'Create track' })).toBeVisible();
  await expect(footer.getByRole('button', { name: 'All tracks (1)' })).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Create track' })).toHaveText('');
  await expect(controls.getByRole('combobox')).toHaveCount(0);
});

test('external Board and review detail do not contribute a selector', async ({ page }) => {
  const ui = new TrackHeader(page);
  await page.route('**/api/reviews/r1', (route) =>
    route.fulfill({
      json: {
        id: 'r1',
        projectId: 'p1',
        trackId: alpha.id,
        title: 'Alpha changes',
        status: 'closed',
        mode: 'working_tree',
        baseRef: 'HEAD',
        headRef: 'working-tree',
      },
    }),
  );
  await page.goto('/board/clickup');
  await expect(
    page.getByText(/above to connect ClickUp|External boards are available only/),
  ).toBeVisible();
  await expect(ui.trigger).toHaveCount(0);
  await page.goto('/reviews/r1');
  await expect(page.getByRole('heading', { name: 'Alpha changes' })).toBeVisible();
  await expect(ui.trigger).toHaveCount(0);
});

test('a late local list cannot apply its track to the remote checkout or a blocked project', async ({
  page,
}) => {
  const ui = new TrackHeader(page);
  const offlineId = '22222222-2222-4222-8222-222222222222';
  const remoteTrack = { ...beta, projectId: 'p2' };
  await page.addInitScript(() => {
    sessionStorage.setItem('chat-track:p1', 'alpha');
    sessionStorage.setItem('chat-track:p2', 'beta');
  });
  await page.route('**/api/projects?*', (route) =>
    route.fulfill({
      json: {
        items: ['Local', 'Remote', 'Blocked'].map((name, i) => ({
          name,
          id: 'p' + (i + 1),
          workspaceId: 'w1',
          rootPath: '/tmp/' + name,
        })),
        total: 3,
      },
    }),
  );
  await page.route('**/api/remotes/bindings', (route) =>
    route.fulfill({
      json: {
        items: [
          { projectId: 'p2', remoteId, state: 'remote' },
          { projectId: 'p3', remoteId: offlineId, state: 'remote' },
        ],
      },
    }),
  );
  await page.route('**/api/remotes', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: remoteId, name: 'Development', online: true, versionMatches: true },
          { id: offlineId, name: 'Unavailable', online: false, versionMatches: true },
        ],
      },
    }),
  );
  const { pending, release } = deferResponse();
  const { pending: pendingRemote, release: releaseRemote } = deferResponse();
  const started = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/tracks');
  const reads: URL[] = [];
  await page.route('**/api/tracks?*', async (route) => {
    const url = new URL(route.request().url());
    const local = url.pathname === '/api/tracks';
    await (local ? pending : pendingRemote);
    await route.fulfill({ json: { items: [local ? alpha : remoteTrack], total: 1 } });
  });
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (/\/api\/(git\/(commits|working-tree)|reviews\/active|tracks)$/.test(url.pathname))
      reads.push(url);
  });
  await page.goto('/reviews?tr=alpha');
  await started;
  const remoteStarted = page.waitForRequest(
    (req) => new URL(req.url()).pathname === '/r/' + remoteId + '/api/tracks',
  );
  await ui.project.click();
  await page.getByRole('option', { name: 'Remote', exact: true }).click();
  await remoteStarted;
  await expect(ui.project).toHaveText('Remote');
  const late = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/tracks',
  );
  release();
  await late;
  await expect(ui.trigger).toHaveCount(0);
  expect(await ui.saved('p2')).toBe('beta');
  releaseRemote();
  await ui.expectChoice('Topic');
  await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
  expect(await ui.saved('p2')).toBe('beta');
  await ui.project.click();
  await page.getByRole('option', { name: 'Blocked', exact: true }).click();
  await expect(page.getByTestId('remote-unavailable-banner')).toBeVisible();
  await expect(ui.trigger).toHaveCount(0);
  await ui.project.click();
  await page.getByRole('option', { name: 'Local', exact: true }).click();
  await ui.expectChoice('Alpha');
  await expect(page.getByText('alpha.ts', { exact: true })).toBeVisible();
  expect(await ui.saved()).toBe('alpha');
  expect(await ui.saved('p2')).toBe('beta');
  for (const url of reads) {
    const remote = url.pathname.startsWith('/r/');
    const track = remote ? remoteTrack : alpha;
    expect(url.searchParams.get('projectId')).toBe(track.projectId);
    if (remote) expect(url.pathname).toContain('/r/' + remoteId + '/');
    if (url.pathname.endsWith('/commits')) expect(url.searchParams.get('ref')).toBe(track.branch);
    else if (!url.pathname.endsWith('/tracks'))
      expect(url.searchParams.get('trackId')).toBe(track.id);
  }
});

// A page can leave before the project lookup resolves. Only the shell sees both the
// unresolved history entry and a later project selection made from another page.
test.describe('track link ownership', () => {
  const projects = [
    { id: 'p1', workspaceId: 'w1', name: 'First', rootPath: '/tmp/first' },
    { id: 'p2', workspaceId: 'w1', name: 'Second', rootPath: '/tmp/second' },
  ];
  const nativeKey = 'devchain:board:lastRoute:p1:devchain';
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('devchain:selectedWorkspaceId', 'w1');
      sessionStorage.setItem(
        'devchain:selectedProjectIdsByWorkspace',
        JSON.stringify({ w1: 'p1' }),
      );
      sessionStorage.setItem('chat-track:p1', 'alpha');
      sessionStorage.setItem('chat-track:p2', 'beta');
    });
    await page.route('**/api/projects?*', (route) =>
      route.fulfill({ json: { items: projects, total: projects.length } }),
    );
    await page.route('**/api/tracks?*', (route) => {
      const first = new URL(route.request().url()).searchParams.get('projectId') === 'p1';
      return route.fulfill({
        json: { items: [first ? alpha : { ...beta, projectId: 'p2', name: 'Beta' }], total: 1 },
      });
    });
  });

  test.describe('native Board task returns', () => {
    const epic = {
      id: 'e0',
      title: 'Main task',
      projectId: 'p1',
      trackId: null,
      statusId: 's0',
      parentId: null,
      agentId: null,
      tags: [],
      skillsRequired: [],
      description: null,
      version: 1,
      createdAt: '2026-01-03T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
    };
    const source = {
      provider: 'clickup',
      remoteTaskId: 'cu1',
      remoteKey: 'CU-1',
      title: 'Remote task',
      workAreaName: 'Design',
      statusName: 'New',
      linkedAt: epic.createdAt,
      webUrl: 'https://app.clickup.com/t/cu1',
    };
    test.beforeEach(async ({ page }) => {
      await page.route('**/api/projects/p1', (route) => route.fulfill({ json: projects[0] }));
      await page.route('**/api/epics?*', (route) => {
        const params = new URL(route.request().url()).searchParams;
        const items = params.get('projectId') === 'p1' ? [epic] : [];
        return route.fulfill({ json: { items, total: items.length } });
      });
      await page.route('**/api/epics/e0', (route) => route.fulfill({ json: epic }));
      await page.route('**/api/epics/external-sources/batch', (route) =>
        route.fulfill({ json: { items: [{ ...source, epicId: epic.id }] } }),
      );
      await page.route('**/api/epics/e0/external-sources', (route) =>
        route.fulfill({ json: { items: [source] } }),
      );
      await page.route('**/api/integrations/connections*', (route) =>
        route.fulfill({
          json: {
            items: [
              {
                provider: 'clickup',
                connected: true,
                connectionId: 'conn',
                generation: 1,
                updatedAt: epic.createdAt,
              },
            ],
          },
        }),
      );
      await page.route('**/api/integrations/my-work/clickup/tasks/cu1*', (route) =>
        route.fulfill({
          json: {
            ...source,
            remoteId: 'cu1',
            description: 'Details',
            subtasks: [],
            actions: [{ action: 'add_comment', supported: true }],
            status: { name: 'New', category: 'active' },
            allowedStatuses: [],
            location: { scopeKey: 'team', workAreaId: 'list', workAreaName: 'Design' },
            linkState: { linked: true, epicId: epic.id },
          },
        }),
      );
      await page.route('**/api/integrations/my-work/clickup/tasks/cu1/comments*', (route) =>
        route.fulfill({ json: { comments: [], nextCursor: null } }),
      );
    });

    async function openTask(page: Page, view: 'details' | 'edit' | 'provider') {
      const row = page.getByRole('row').filter({ hasText: epic.title });
      const link = row.getByRole('link', { name: 'Open linked task CU-1 in DevChain' });
      await expect(link).toBeVisible();
      if (view === 'provider') await link.click();
      else if (view === 'edit') await row.getByRole('button', { name: 'More actions' }).click();
      else {
        await row.getByRole('button', { name: epic.title, exact: true }).hover();
        await page.getByRole('button', { name: 'Open epic details' }).first().click();
      }
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Task view' })).toBeVisible();
    }

    // The real header retries the project list while the task dialog is absent.
    test.describe('linked comment', () => {
      async function compose(page: Page, direct = false) {
        const posts: Array<{ text: string; notifyAll: boolean }> = [];
        const { pending: held, release: finish } = deferResponse<number>();
        await page.route(
          '**/api/integrations/my-work/clickup/tasks/cu1/comments*',
          async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            posts.push(route.request().postDataJSON());
            const status = posts.length === 1 ? await held : 200;
            await route.fulfill({
              status,
              json:
                status === 200
                  ? { remoteTaskId: 'cu1', action: 'add_comment', succeeded: true, refresh: [] }
                  : { message: 'Rejected' },
            });
          },
        );
        if (direct) {
          await page.goto('/board/clickup/linked/e0');
        } else {
          await page.goto('/board?tr=main&v=list');
          await openTask(page, 'provider');
        }
        const text = page.getByRole('textbox', { name: 'Comment', exact: true });
        const notify = page.getByRole('checkbox', { name: 'Notify everyone' });
        const send = page.getByRole('button', { name: 'Add comment', exact: true });
        await text.fill('  draft for CU-1  ');
        await notify.check();
        return { text, notify, send, posts, finish };
      }

      for (const entry of ['board', 'direct']) {
        for (const outcome of ['replacement', 'relink', 'close', 'same owner']) {
          test(`offline comment from ${entry} requires a new submit after ${outcome}`, async ({
            page,
            context,
          }) => {
            const { text, notify, send, posts, finish } = await compose(page, entry === 'direct');
            finish(200);
            const writes: string[] = [];
            page.on('request', (request) => {
              if (request.method() === 'POST' && request.url().includes('/comments')) {
                writes.push(request.url());
              }
            });
            await context.setOffline(true);
            await page.waitForFunction(() => !navigator.onLine);
            await send.click();
            expect(writes).toEqual([]);
            if (outcome === 'same owner') {
              await expect(page.getByText(/offline.*submit again/i)).toBeVisible();
              await expect(text).toHaveValue(/^  draft for CU-1  $/);
              await expect(notify).toBeChecked();
            }
            if (outcome === 'close') {
              await page.getByRole('button', { name: 'Close', exact: true }).click();
              await expect(page.getByRole('dialog')).toHaveCount(0);
            }

            const endpoint = '**/api/integrations/connections*';
            const { pending: held, release } = deferResponse();
            await page.route(endpoint, async (route) => {
              await held;
              return route.fulfill({
                json: {
                  items: [
                    {
                      provider: 'clickup',
                      connected: true,
                      connectionId: 'conn',
                      generation: outcome === 'relink' || outcome === 'same owner' ? 1 : 2,
                      updatedAt: epic.createdAt,
                    },
                  ],
                },
              });
            });
            if (outcome !== 'same owner') {
              await page.route('**/api/integrations/my-work/clickup/tasks/cu1?*', (route) =>
                route.fulfill({
                  json: { ...source, remoteId: 'cu1', linkState: { linked: true, epicId: 'e2' } },
                }),
              );
            }
            const check = page.waitForRequest(outcome === 'close' ? '**/api/projects?*' : endpoint);
            await context.setOffline(false);
            await check;
            expect(writes).toEqual([]);
            await expect(send).toHaveCount(0);
            release();
            if (outcome === 'close') {
              await expect(page.getByRole('heading', { name: 'Linked ClickUp task' })).toHaveCount(
                0,
              );
              await expect(page.getByRole('heading', { name: 'Board', exact: true })).toBeVisible();
              await new TrackHeader(page).expectChoice(entry === 'direct' ? 'Alpha' : 'Main');
            } else if (outcome === 'same owner') {
              await expect(text).toHaveValue(/^  draft for CU-1  $/);
              await expect(notify).toBeChecked();
              expect(writes).toEqual([]);
              await send.click();
              await expect(text).toHaveValue('');
              expect(posts).toEqual([{ text: 'draft for CU-1', notifyAll: true }]);
              expect(writes).toHaveLength(1);
              return;
            } else {
              await expect(
                page.getByText('Linked task unavailable for the current connection'),
              ).toBeVisible();
              await expect(text).toHaveCount(0);
            }
            expect(writes).toEqual([]);
            expect(posts).toEqual([]);
          });
        }
      }

      async function interrupt(page: Page) {
        let failures = 0;
        await page.route(
          '**/api/projects?*',
          (route) => {
            failures++;
            return route.fulfill({ status: 503, json: {} });
          },
          { times: 2 },
        );
        await page.evaluate(dispatchReconnect);
        const header = page.getByRole('banner');
        await expect(header.getByText('Failed to load projects')).toBeVisible();
        expect(failures).toBe(2);
        await expect(page.getByText(/unavailable in the current project/)).toHaveCount(0);
        await expect(page.getByRole('textbox', { name: 'Comment', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Add comment' })).toHaveCount(0);
        return header.getByRole('button', { name: 'Retry', exact: true });
      }

      test('keeps unsent text and Notify everyone through project retry until Close', async ({
        page,
      }) => {
        const { text, notify, posts } = await compose(page);
        const retry = await interrupt(page);
        await retry.click();
        await expect(text).toHaveValue(/^  draft for CU-1  $/);
        await expect(notify).toBeChecked();
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await openTask(page, 'provider');
        await expect(text).toHaveValue('');
        await expect(notify).not.toBeChecked();
        expect(posts).toEqual([]);
      });

      for (const [read, endpoint] of [
        ['connection', '**/api/integrations/connections*'],
        ['source', '**/api/epics/e0/external-sources'],
        ['detail', '**/api/integrations/my-work/clickup/tasks/cu1?*'],
      ]) {
        for (const pending of [false, true]) {
          test(`recovers a ${pending ? 'pending' : 'draft'} comment after a failed ${read} check`, async ({
            page,
          }) => {
            const { text, notify, send, posts, finish } = await compose(page);
            if (pending) {
              await send.click();
              await expect.poll(() => posts.length).toBe(1);
            }
            const retry = await interrupt(page);
            const fail = (route: Route) => route.fulfill({ status: 503, json: {} });
            await page.route(endpoint, fail);
            await retry.click();
            await expect(retry).toBeHidden();
            const retryRead = page.getByRole('button', { name: 'Retry', exact: true });
            await expect(retryRead).toBeVisible();
            await expect(text).toHaveCount(0);
            await expect(send).toHaveCount(0);
            await expect(page.getByText(/Use Add board/)).toHaveCount(0);
            await page.unroute(endpoint, fail);
            await retryRead.click();
            await expect(text).toHaveValue(/^  draft for CU-1  $/);
            await expect(notify).toBeChecked();
            if (pending) {
              await expect(page.getByRole('button', { name: 'Adding…' })).toBeDisabled();
              await text.evaluate((el) => (el as HTMLTextAreaElement).form!.requestSubmit());
              finish(200);
              await expect(text).toHaveValue('');
              await expect(notify).not.toBeChecked();
              expect(posts).toEqual([{ text: 'draft for CU-1', notifyAll: true }]);
            } else {
              expect(posts).toEqual([]);
            }
          });
        }
      }

      for (const change of [
        'connection',
        'task',
        'linked epic',
        'linked epic on retry',
        'project',
      ]) {
        test(`discards the draft on a different ${change}`, async ({ page }) => {
          const { text, notify, posts } = await compose(page);
          let retry = await interrupt(page);
          if (change === 'project') {
            // Keep the dialog suspended after header recovery while choosing another project.
            const { pending: sourceReady, release: resume } = deferResponse();
            await page.route(
              '**/api/epics/e0/external-sources',
              async (route) => {
                await sourceReady;
                await route.fallback();
              },
              { times: 1 },
            );
            await retry.click();
            const ui = new TrackHeader(page);
            await ui.project.click();
            await page.getByRole('option', { name: 'Second' }).click();
            await expect(page.getByText(/unavailable in the current project/)).toBeVisible();
            await ui.project.click();
            resume();
            await page.getByRole('option', { name: 'First' }).click();
          } else {
            if (change === 'connection') {
              await page.route('**/api/integrations/connections*', (route) =>
                route.fulfill({
                  json: {
                    items: [
                      {
                        provider: 'clickup',
                        connected: true,
                        connectionId: 'conn',
                        generation: 2,
                        updatedAt: epic.createdAt,
                      },
                    ],
                  },
                }),
              );
            }
            if (change === 'task') {
              await page.route('**/api/epics/e0/external-sources', (route) =>
                route.fulfill({
                  json: { items: [{ ...source, remoteTaskId: 'cu2', remoteKey: 'CU-2' }] },
                }),
              );
              await page.route('**/api/integrations/my-work/clickup/tasks/cu2/comments*', (route) =>
                route.fulfill({ json: { comments: [], nextCursor: null } }),
              );
            }
            const task = change === 'task' ? 'cu2' : 'cu1';
            const changedLink = change === 'linked epic' || change === 'linked epic on retry';
            if (change === 'linked epic on retry') {
              const endpoint = '**/api/integrations/my-work/clickup/tasks/cu1?*';
              const fail = (route: Route) => route.fulfill({ status: 503, json: {} });
              await page.route(endpoint, fail);
              await retry.click();
              await expect(page.getByText('Task detail unavailable')).toBeVisible();
              await expect(text).toHaveCount(0);
              await page.unroute(endpoint, fail);
              retry = page.getByRole('dialog').getByRole('button', { name: 'Retry' });
            }
            const { pending: held, release } = deferResponse();
            const request = page.waitForRequest(
              `**/api/integrations/my-work/clickup/tasks/${task}?*`,
            );
            await page.route(
              `**/api/integrations/my-work/clickup/tasks/${task}?*`,
              async (route) => {
                await held;
                return route.fulfill({
                  json: {
                    ...source,
                    remoteId: task,
                    description: 'Details',
                    subtasks: [],
                    allowedStatuses: [],
                    status: { name: 'New', category: 'active' },
                    actions: [{ action: 'add_comment', supported: true }],
                    location: { scopeKey: 'team', workAreaId: 'list', workAreaName: 'Design' },
                    linkState: { linked: true, epicId: changedLink ? 'e2' : epic.id },
                  },
                });
              },
              { times: 1 },
            );
            await retry.click();
            await request;
            await expect(text).toHaveCount(0);
            release();
            if (changedLink) {
              await expect(
                page.getByText('Linked task unavailable for the current connection'),
              ).toBeVisible();
              await expect(text).toHaveCount(0);
              const again = await interrupt(page);
              await again.click();
            }
          }
          await expect(text).toHaveValue('');
          await expect(notify).not.toBeChecked();
          expect(posts).toEqual([]);
        });
      }

      for (const result of [
        'success',
        'new text',
        'new choice',
        'failure',
        'success while hidden',
      ]) {
        test(`reconciles one pending submission on ${result}`, async ({ page }) => {
          const { text, notify, send, posts, finish } = await compose(page);
          await send.click();
          await expect.poll(() => posts.length).toBe(1);
          const retry = await interrupt(page);
          if (result === 'success while hidden') {
            const posted = page.waitForResponse(
              (r) => r.request().method() === 'POST' && r.url().includes('cu1/comments'),
            );
            finish(200);
            await posted;
          }
          await retry.click();
          if (result !== 'success while hidden') {
            await expect(text).toHaveValue(/^  draft for CU-1  $/);
            await expect(notify).toBeChecked();
            await expect(page.getByRole('button', { name: 'Adding…' })).toBeDisabled();
            await text.evaluate((el) => (el as HTMLTextAreaElement).form!.requestSubmit());
            if (result === 'new text') await text.fill('Next comment');
            if (result === 'new choice') await notify.uncheck();
            finish(result === 'failure' ? 400 : 200);
          }
          await expect(send).toBeVisible();
          expect(posts).toEqual([{ text: 'draft for CU-1', notifyAll: true }]);
          if (result === 'failure') {
            await expect(text).toHaveValue(/^  draft for CU-1  $/);
            await expect(notify).toBeChecked();
            await send.click();
            await expect.poll(() => posts.length).toBe(2);
            await expect(text).toHaveValue('');
          } else if (result === 'new text' || result === 'new choice') {
            await expect(text).toHaveValue(
              result === 'new text' ? 'Next comment' : /^  draft for CU-1  $/,
            );
            await expect(notify).toBeChecked({ checked: result === 'new text' });
          } else {
            await expect(text).toHaveValue('');
            await expect(notify).not.toBeChecked();
          }
        });
      }
    });

    for (const [path, name, mode] of [
      ['/board', 'Alpha', 'default'],
      ['/board?tr=main', 'Main', 'filters'],
      ['/board?tr=alpha', 'Alpha', 'filters'],
    ]) {
      test(`Close restores ${path} with its original entry mode`, async ({ page }) => {
        const ui = new TrackHeader(page);
        const item = { ...epic, trackId: name === 'Main' ? null : alpha.id };
        await page.route('**/api/epics?*', (route) =>
          route.fulfill({ json: { items: [item], total: 1 } }),
        );
        await page.route('**/api/epics/e0', (route) => route.fulfill({ json: item }));
        await page.goto(path);
        await ui.expectChoice(name);
        const board = page.url();
        const card = page.getByRole('group', { name: /Epic: Main task/ });
        await card.press('Enter');
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await ui.expectChoice(name);
        await expect(page).toHaveURL(board);
        await expect(card).toBeVisible();
        expect(await page.evaluate(() => history.state.usr.trackEntry)).toEqual({
          projectId: 'p1',
          board: mode,
        });
        expect(await ui.saved()).toBe(name === 'Main' ? 'main' : 'alpha');
      });
    }

    for (const view of ['details', 'edit', 'provider', 'to provider', 'to DevChain'] as const) {
      test(`All tracks keeps its list and filter through ${view}`, async ({ page }) => {
        const ui = new TrackHeader(page);
        await page.goto('/board?v=list&st=s0');
        await ui.expectChoice('Alpha');
        await ui.choose('All tracks');
        const board = page.url();
        expect(new URL(board).searchParams.get('st')).toBe('s0');
        await openTask(
          page,
          view === 'to provider' ? 'details' : view === 'to DevChain' ? 'provider' : view,
        );
        if (view === 'to provider' || view === 'to DevChain') {
          const label = view === 'to provider' ? 'ClickUp' : 'DevChain';
          await page
            .getByRole('navigation', { name: 'Task view' })
            .getByRole('link', { name: label })
            .click();
          await expect(page.getByRole('dialog')).toBeVisible();
          await expect(
            page.getByRole('navigation', { name: 'Task view' }).getByRole('link', { name: label }),
          ).toHaveAttribute('aria-current', 'page');
        }
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await ui.expectChoice('All tracks');
        await expect(page).toHaveURL(board);
        await expect(page.getByRole('row').filter({ hasText: epic.title })).toBeVisible();
        expect(await ui.saved()).toBe('alpha');
      });
    }

    for (const view of ['edit', 'provider'] as const) {
      test(`Forward and Close from ${view} keep the new project’s track`, async ({ page }) => {
        const ui = new TrackHeader(page);
        await page.goto('/board?tr=main&v=list&st=s0');
        await ui.expectChoice('Main');
        await openTask(page, view);
        await page.goBack();
        await ui.expectChoice('Main');
        await ui.project.click();
        await page.getByRole('option', { name: 'Second' }).click();
        await ui.expectChoice('Beta');
        const writes = await page.evaluateHandle(() => {
          const values: string[] = [];
          const setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key === 'chat-track:p2') values.push(value);
            setItem.call(this, key, value);
          };
          return values;
        });
        const reads: URL[] = [];
        page.on('request', (req) => reads.push(new URL(req.url())));
        await page.goForward();
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await ui.expectChoice('Beta');
        await expect(ui.project).toHaveText('Second');
        expect(await ui.saved('p2')).toBe('beta');
        const params = new URL(page.url()).searchParams;
        expect(params.get('tr')).toBe('beta');
        expect(params.has('projectId')).toBe(false);
        expect(params.get('v')).toBe('list');
        expect((await writes.jsonValue()).every((value) => value === 'beta')).toBe(true);
        expect(
          reads.some(
            (url) =>
              url.searchParams.get('projectId') === 'p1' ||
              url.searchParams.get('track') === 'main',
          ),
        ).toBe(false);
      });
    }
  });

  for (const [path, lookup] of [
    ['/reviews?projectId=p2&tr=main', '**/api/projects/p2'],
    [
      '/board?projectPath=%2Ftmp%2Fsecond&track=main&parent=old&page=4',
      '**/api/projects/by-path?*',
    ],
  ]) {
    for (const success of [false, true]) {
      test(`${path} with a ${success ? 'confirmed' : 'failed'} project lookup`, async ({
        page,
      }) => {
        const ui = new TrackHeader(page);
        const requests: URL[] = [];
        page.on('request', (req) => {
          const url = new URL(req.url());
          if (url.pathname.startsWith('/api/')) requests.push(url);
        });
        await page.route(lookup, (route) =>
          route.fulfill(success ? { json: projects[1] } : { status: 503, json: {} }),
        );
        await page.goto(path + '&keep=yes#anchor');
        await ui.expectChoice(success ? 'Main' : 'Alpha');
        await expect(ui.project).toHaveText(success ? 'Second' : 'First');
        await expect.poll(() => ui.saved('p2')).toBe(success ? 'main' : 'beta');
        expect(await ui.saved()).toBe('alpha');
        const url = new URL(page.url());
        expect(url.hash).toBe('#anchor');
        expect(url.searchParams.get('keep')).toBe('yes');
        expect(url.searchParams.get('tr')).toBe(success ? 'main' : 'alpha');
        expect(await page.evaluate(() => history.state.usr.trackEntry.projectId)).toBe(
          success ? 'p2' : 'p1',
        );
        if (!success) {
          for (const key of ['projectId', 'projectPath', 'parent', 'p', 'page', 'pg', 'track'])
            expect(url.searchParams.has(key)).toBe(false);
          expect(
            requests.some(
              (r) => r.pathname.endsWith('/old') || r.searchParams.get('parentId') === 'old',
            ),
          ).toBe(false);
        }
        if (path.startsWith('/reviews')) {
          await expect(
            page.getByText(success ? 'main.ts' : 'alpha.ts', { exact: true }),
          ).toBeVisible();
          const scoped = requests.filter((r) =>
            ['/api/reviews/active', '/api/git/working-tree'].includes(r.pathname),
          );
          expect(scoped.length).toBeGreaterThanOrEqual(2);
          for (const r of scoped) {
            expect(r.searchParams.get('projectId')).toBe(success ? 'p2' : 'p1');
            expect(r.searchParams.get('trackId')).toBe(success ? null : 'alpha');
          }
        }
      });
    }
  }

  // Only the browser combines real departure, provider recovery and the original history entry.
  for (const path of ['/reviews?tr=main', '/board?tr=main&p=old&pg=4&v=list']) {
    for (const failure of [false, true]) {
      test(`Back to ${path} after a ${failure ? 'failed' : 'delayed'} workspace list keeps Beta`, async ({
        page,
      }) => {
        const ui = new TrackHeader(page);
        const board = path.startsWith('/board');
        const otherKey = 'devchain:board:lastRoute:p2:devchain';
        const requests: URL[] = [];
        page.on('request', (request) => {
          const url = new URL(request.url());
          if (url.pathname.startsWith('/api/')) requests.push(url);
        });
        await page.addInitScript((key) => {
          history.replaceState({ usr: { source: 'fixture' } }, '');
          sessionStorage.setItem(key, '/board?tr=alpha');
        }, nativeKey);
        const { pending, release } = deferResponse();
        let fail = failure;
        await page.route('**/api/projects?*', async (route) => {
          if (fail) return route.fulfill({ status: 503, json: {} });
          await pending;
          return route.fallback();
        });
        const started = page.waitForRequest('**/api/projects?*');
        await page.goto(path + '&keep=yes#note');
        await started;
        if (failure)
          await expect(page.getByText('Failed to load projects', { exact: true })).toBeVisible();
        await ui.navigate('Chat');
        fail = false;
        release();
        if (failure) await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await ui.expectChoice('Alpha');
        await ui.project.click();
        await page.getByRole('option', { name: 'Second' }).click();
        await ui.expectChoice('Beta');
        await page.goBack();
        await expect(ui.project).toHaveText('Second');
        await ui.expectChoice('Beta');
        await expect(page).toHaveURL(
          board ? /\/board\?v=list&tr=beta&keep=yes#note$/ : /\/reviews\?keep=yes&tr=beta#note$/,
        );
        expect(await page.evaluate(() => history.state.usr)).toMatchObject({
          source: 'fixture',
          trackEntry: { projectId: 'p2' },
        });
        expect(await ui.saved()).toBe('alpha');
        expect(await ui.saved('p2')).toBe('beta');
        expect(await page.evaluate((key) => sessionStorage.getItem(key), nativeKey)).toBe(
          '/board?tr=alpha',
        );
        if (board) {
          await expect
            .poll(() => page.evaluate((key) => sessionStorage.getItem(key), otherKey))
            .toBe('/board?v=list&tr=beta&keep=yes#note');
        } else {
          await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
          expect(await page.evaluate((key) => sessionStorage.getItem(key), otherKey)).toBeNull();
        }
        await page.goForward();
        await expect(page).toHaveURL(/\/chat(?:\?|$)/);
        await ui.expectChoice('Beta');
        expect(await ui.saved('p2')).toBe('beta');
        const checkouts = requests.filter((r) =>
          ['/api/reviews/active', '/api/git/working-tree'].includes(r.pathname),
        );
        if (!board) expect(checkouts.length).toBeGreaterThanOrEqual(2);
        for (const request of checkouts) {
          expect(request.searchParams.get('projectId')).toBe('p2');
          expect(request.searchParams.get('trackId')).toBe('beta');
        }
        expect(
          requests.some(
            (r) => r.pathname.endsWith('/old') || r.searchParams.get('parentId') === 'old',
          ),
        ).toBe(false);
      });
    }
  }

  test('a deferred explicit Reviews link stays authoritative while the workspace loads', async ({
    page,
  }) => {
    const ui = new TrackHeader(page);
    const { pending, release } = deferResponse();
    await page.addInitScript(() => sessionStorage.setItem('chat-track:p1', 'main'));
    await page.route('**/api/projects/p1', async (route) => {
      await pending;
      await route.fulfill({ json: projects[0] });
    });
    const checkouts: URL[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (['/api/reviews/active', '/api/git/working-tree'].includes(url.pathname))
        checkouts.push(url);
    });
    const workspace = page.waitForResponse('**/api/projects?*');
    await page.goto('/reviews?projectId=p1&tr=alpha');
    await workspace;
    await expect(page.getByText('Loading projects...', { exact: true })).toBeVisible();
    expect(checkouts).toEqual([]);
    expect(await ui.saved()).toBe('main');
    release();
    await expect(page.getByText('alpha.ts', { exact: true })).toBeVisible();
    await ui.expectChoice('Alpha');
    await expect(page).toHaveURL(/\/reviews\?projectId=p1&tr=alpha$/);
    expect(await ui.saved()).toBe('alpha');
    expect(checkouts.length).toBeGreaterThanOrEqual(2);
    expect(checkouts.every((r) => r.searchParams.get('trackId') === 'alpha')).toBe(true);
  });

  test('Back to a pending Reviews link cannot replace a choice made in Chat', async ({ page }) => {
    const ui = new TrackHeader(page);
    const { pending, release } = deferResponse();
    await page.route('**/api/projects/p1', async (route) => {
      await pending;
      await route.fulfill({ json: projects[0] });
    });
    const checkouts: URL[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (['/api/reviews/active', '/api/git/working-tree'].includes(url.pathname))
        checkouts.push(url);
    });
    await page.goto('/reviews?projectId=p1&tr=main&keep=1#note');
    await ui.navigate('Chat');
    await expect(ui.project).toHaveText('First');
    await ui.project.click();
    await page.getByRole('option', { name: 'Second' }).click();
    await ui.expectChoice('Beta');
    release();
    await page.goBack();
    await expect(page.getByText('beta.ts', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/reviews\?keep=1&tr=beta#note$/);
    expect(await ui.saved('p2')).toBe('beta');
    expect(await page.evaluate(() => history.state.usr.trackEntry.projectId)).toBe('p2');
    expect(checkouts.length).toBeGreaterThanOrEqual(2);
    for (const url of checkouts) {
      expect(url.searchParams.get('projectId')).toBe('p2');
      expect(url.searchParams.get('trackId')).toBe('beta');
    }
    await page.goForward();
    await ui.expectChoice('Beta');
  });

  test('a pending Board link cannot replace the native route restored from ClickUp', async ({
    page,
  }) => {
    const ui = new TrackHeader(page);
    const { pending, release } = deferResponse();
    await page.route('**/api/projects/p2', async (route) => {
      await pending;
      await route.fulfill({ json: projects[1] });
    });
    await page.addInitScript((key) => {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, '/board?tr=alpha&v=list');
    }, nativeKey);
    const workspace = page.waitForResponse('**/api/projects?*');
    await page.goto('/board?projectId=p2&tr=main&p=old');
    await workspace;
    await expect(page.getByRole('link', { name: 'DevChain', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'DevChain', exact: true })).toHaveAttribute(
      'href',
      '/board',
    );
    const remembered = await page.evaluate((key) => sessionStorage.getItem(key), nativeKey);
    await page.goto('/board/clickup');
    release();
    await expect(ui.project).toHaveText('First');
    await page.getByRole('link', { name: 'DevChain', exact: true }).click();
    await ui.expectChoice('Alpha');
    expect(remembered).toBe('/board?tr=alpha&v=list');
    expect(await ui.saved()).toBe('alpha');
    expect(new URL(page.url()).searchParams.get('v')).toBe('list');
    expect(await page.evaluate(() => history.state.usr.trackEntry.projectId)).toBe('p1');
  });
});

// The dialog is portaled, and the inline form belongs to a particular file patch.
// A mounted page alone cannot establish that either draft survived revalidation.
test.describe('Reviews draft lifetime', () => {
  const paths = ['first.ts', 'second.ts'];
  const tree = {
    changes: {
      staged: paths.map((path) => ({ path, status: 'modified', additions: 1, deletions: 0 })),
      unstaged: [],
      untracked: [],
    },
    diff: paths
      .map(
        (path) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -0,0 +1 @@
+content of ${path}
`,
      )
      .join(''),
  };

  const review = {
    id: 'r1',
    projectId: 'p1',
    trackId: 'alpha',
    mode: 'working_tree',
    status: 'draft',
    baseRef: 'HEAD',
    headRef: 'HEAD',
    version: 1,
  };

  async function openEditor(page: Page, active = () => true) {
    await page.setViewportSize({ width: 1500, height: 940 });
    await page.route('**/api/git/working-tree?*', (route) => route.fulfill({ json: tree }));
    await page.route('**/api/reviews/active?*', (route) =>
      route.fulfill({ json: { review: active() ? review : null } }),
    );
    await page.goto('/reviews?tr=alpha');
    await new TrackHeader(page).expectChoice('Alpha');
    await page.getByRole('tree').getByText('second.ts', { exact: true }).click();
    await expect(page.getByText('content of second.ts')).toBeVisible();
  }

  async function inlineDraft(page: Page) {
    const row = page.locator('tr').filter({ hasText: 'content of second.ts' });
    await row.locator('.diff-gutter').last().hover();
    await row.getByTitle('Add comment').last().click();
    const draft = page.getByPlaceholder(/Write a comment/);
    await draft.fill('Inline draft');
    return draft;
  }

  async function reconnect(page: Page) {
    await page.evaluate(dispatchReconnect);
  }

  async function failProjectRefresh(page: Page) {
    let failed = true;
    await page.route('**/api/projects?*', (route) =>
      failed ? route.fulfill({ status: 503, json: {} }) : route.fallback(),
    );
    await reconnect(page);
    await expect(page.getByText('Failed to load projects', { exact: true }).first()).toBeVisible();
    return () => {
      failed = false;
    };
  }

  test('an interrupted first comment keeps its text and reuses the created review on retry', async ({
    page,
  }) => {
    let created = false;
    let creates = 0;
    const posts: string[] = [];
    const { pending, release } = deferResponse();
    await page.route('**/api/reviews', async (route) => {
      creates++;
      await pending;
      created = true;
      await route.fulfill({ json: review });
    });
    await page.route('**/api/reviews/r1/comments*', (route) => {
      if (route.request().method() === 'POST') posts.push(route.request().postDataJSON().content);
      return route.fulfill({ json: { items: [], total: 0 } });
    });
    await openEditor(page, () => created);
    const draft = await inlineDraft(page);
    const post = page.getByRole('button', { name: 'Comment', exact: true });
    await post.click();
    await expect.poll(() => creates).toBe(1);
    const recover = await failProjectRefresh(page);
    release();
    await expect(page.getByText('Active Review', { exact: true })).toBeVisible();
    await expect(page.getByText('Posting...', { exact: true })).toHaveCount(0);
    expect(posts).toEqual([]);
    await expect(draft).toHaveValue('Inline draft');
    recover();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(post).toBeEnabled();
    await post.click();
    await expect(draft).toHaveCount(0);
    expect(posts).toEqual(['Inline draft']);
    expect(creates).toBe(1);
  });

  async function trackEvent(page: Page) {
    let notify!: () => void;
    await page.route('**/api/tracks?*', (route) =>
      route.fulfill({ json: { items: [alpha], total: 1 } }),
    );
    await page.routeWebSocket('**/socket.io/**', (socket) => {
      socket.send('0{"sid":"reviews","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
      socket.onMessage((packet) => {
        if (packet === '40') {
          socket.send('40{"sid":"reviews-socket"}');
          notify = () =>
            socket.send(
              `42${JSON.stringify(['message', { topic: 'project/p1/state', type: 'track.created', payload: { trackId: 'beta' } }])}`,
            );
        }
      });
    });
    return async () => {
      await expect.poll(() => !!notify).toBe(true);
      notify();
    };
  }

  async function holdRefresh(page: Page, notify?: () => Promise<void>) {
    const { pending, release } = deferResponse();
    await page.route(
      notify ? '**/api/tracks?*' : '**/api/projects?*',
      async (route) => {
        await pending;
        if (notify)
          await route.fulfill({ json: { items: [alpha, { ...beta, name: 'Beta' }], total: 2 } });
        else await route.fallback();
      },
      { times: 1 },
    );
    if (notify) await notify();
    else await reconnect(page);
    const refresh = page.getByTitle('Refresh', { exact: true });
    await expect(refresh).toBeDisabled();
    return async () => {
      release();
      await expect(refresh).toBeEnabled();
    };
  }

  for (const split of [false, true]) {
    test(`${split ? 'Split' : 'Unified'} keeps typing in the same inline field through track.created`, async ({
      page,
    }) => {
      const notify = await trackEvent(page);
      await openEditor(page);
      if (split) await page.getByRole('button', { name: 'Split', exact: true }).click();
      const draft = await inlineDraft(page);
      const field = await draft.evaluateHandle((el) => el as HTMLTextAreaElement);
      const selection = () => field.evaluate((el) => [el.selectionStart, el.selectionEnd]);
      await field.evaluate((el) => el.setSelectionRange(7, 12));
      const resume = await holdRefresh(page, notify);
      await expect(draft).toBeFocused();
      expect(await selection()).toEqual([7, 12]);
      await page.keyboard.type('join');
      await expect(draft).toHaveValue('Inline join');
      await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeDisabled();
      await page.keyboard.press('Shift+Home');
      await resume();
      expect(await field.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await selection()).toEqual([0, 11]);
      await page.keyboard.type('just here');
      await expect(draft).toHaveValue('just here');
      await expect(page.getByText('content of second.ts')).toBeVisible();
      await new TrackHeader(page).expectChoice('Alpha');
      await expect(page).toHaveURL(/\/reviews\?tr=alpha$/);
      await draft.blur();
      await page.keyboard.press('j');
      await expect(page.getByText('content of first.ts')).toBeVisible();
      await page.keyboard.press('k');
      await expect(page.getByText('content of second.ts')).toBeVisible();
    });
  }

  test('a later header focus choice wins when a track refresh finishes', async ({ page }) => {
    const notify = await trackEvent(page);
    await openEditor(page);
    const draft = await inlineDraft(page);
    const resume = await holdRefresh(page, notify);
    const header = new TrackHeader(page);
    await header.trigger.focus();
    await resume();
    await expect(header.trigger).toBeFocused();
    await expect(draft).toHaveValue('Inline draft');
    await header.choose('Beta');
    await expect(draft).toHaveCount(0);
    await expect(header.trigger).toBeFocused();
  });

  for (const edit of [false, true]) {
    test(`reconnect keeps typing in a ${edit ? 'review edit' : 'file reply'}`, async ({ page }) => {
      const comment = {
        id: 'c1',
        reviewId: 'r1',
        filePath: edit ? null : 'second.ts',
        parentId: null,
        lineStart: edit ? null : 1,
        lineEnd: edit ? null : 1,
        side: edit ? null : 'new',
        content: 'Original',
        commentType: 'comment',
        status: 'open',
        authorType: 'user',
        targetAgents: [],
        version: 1,
        createdAt: '2026-01-03T00:00:00Z',
      };
      await page.route('**/api/reviews/r1/comments*', (route) =>
        route.fulfill({ json: { items: [comment], total: 1 } }),
      );
      await openEditor(page);
      if (edit) {
        await page.getByRole('button', { name: 'Comment actions' }).click();
        await page.getByRole('menuitem', { name: 'Edit' }).click();
      } else await page.getByRole('button', { name: 'Reply to this comment' }).click();
      const draft = edit
        ? page.getByLabel('Edit comment content')
        : page.getByPlaceholder('Write a reply...');
      await draft.fill('Start ');
      const resume = await holdRefresh(page);
      await expect(draft).toBeFocused();
      await page.keyboard.type('keep ');
      await expect(
        page.getByRole('button', { name: edit ? 'Save' : 'Reply', exact: true }),
      ).toBeDisabled();
      await resume();
      await expect(draft).toBeFocused();
      await page.keyboard.type('joining');
      await expect(draft).toHaveValue('Start keep joining');
      await expect(page.getByText('content of second.ts')).toBeVisible();
    });
  }

  for (const owner of ['draft', 'Retry', 'Cancel']) {
    test(`recovery respects the focus choice on ${owner} after a failed check`, async ({
      page,
    }) => {
      await openEditor(page);
      const dialog = page.getByRole('dialog');
      const modal = owner === 'Cancel';
      if (modal) {
        await page.getByRole('button', { name: /Review filter/ }).click();
        await page.getByRole('button', { name: 'Add Comment', exact: true }).first().click();
        await dialog.getByPlaceholder(/Write your comment/).fill('Review draft');
      }
      const draft = modal ? dialog.getByPlaceholder(/Write your comment/) : await inlineDraft(page);
      const recover = await failProjectRefresh(page);
      await expect(draft).toBeFocused();
      await page.keyboard.type(' kept');
      recover();
      if (owner === 'Retry') {
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
      } else {
        if (modal) await dialog.getByRole('button', { name: 'Cancel' }).focus();
        await reconnect(page);
      }
      await expect(page.getByTitle('Refresh', { exact: true })).toBeEnabled();
      if (owner === 'draft') {
        await expect(draft).toBeFocused();
        await page.keyboard.type(' joining');
        await expect(draft).toHaveValue('Inline draft kept joining');
      } else {
        await expect(draft).not.toBeFocused();
        await expect(draft).toHaveValue(modal ? 'Review draft kept' : 'Inline draft kept');
        if (modal) await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      }
    });
  }

  test('Escape dismisses the Track menu without cancelling an inline draft', async ({ page }) => {
    await openEditor(page);
    const draft = await inlineDraft(page);
    const { trigger } = new TrackHeader(page);
    await trigger.click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page).toHaveURL(/\/reviews\?tr=alpha$/);
    await expect(page.getByText('content of second.ts')).toBeVisible();
    await expect(draft).toHaveValue('Inline draft');

    await draft.press('Escape');
    await expect(draft).toHaveCount(0);
  });

  test('a fresh entry for the current Reviews link preserves the file and inline text', async ({
    page,
  }) => {
    await openEditor(page);
    const draft = await inlineDraft(page);
    await new TrackHeader(page).navigate('Reviews');
    await expect(page).toHaveURL(/\/reviews\?tr=alpha$/);
    await expect(draft).toHaveValue('Inline draft');
    await expect(page.getByText('content of second.ts')).toBeVisible();
    await new TrackHeader(page).choose('Main');
    await expect(draft).toHaveCount(0);
    await expect(page.getByText('content of second.ts')).toHaveCount(0);
  });

  for (const split of [false, true]) {
    test(`${split ? 'split inline' : 'unified review'} draft survives a failed project refresh and a late checkout failure`, async ({
      page,
    }) => {
      await openEditor(page);
      const writes: string[] = [];
      await page.route('**/api/reviews/r1/comments*', (route) => {
        if (route.request().method() === 'POST')
          writes.push(route.request().postDataJSON().content);
        return route.fulfill({ json: { items: [], total: 0 } });
      });
      if (split) await page.getByRole('button', { name: 'Split', exact: true }).click();
      const inline = await inlineDraft(page);
      const { pending, release } = deferResponse();
      const poll = page.waitForRequest('**/api/git/working-tree?*');
      await page.route(
        '**/api/git/working-tree?*',
        async (route) => {
          await pending;
          await route.fulfill({ status: 409, json: { message: 'stale checkout' } });
        },
        { times: 1 },
      );
      await page.getByTitle('Refresh', { exact: true }).click();
      await poll;
      const dialog = page.getByRole('dialog');
      const draft = split ? inline : dialog.getByRole('textbox').first();
      const post = split
        ? page.getByRole('button', { name: 'Comment', exact: true })
        : dialog.getByRole('button', { name: 'Post Comment' });
      if (!split) {
        await page.getByRole('button', { name: /Review filter/ }).click();
        await page.getByRole('button', { name: 'Add Comment', exact: true }).first().click();
        await draft.fill('Review draft');
      }
      const recover = await failProjectRefresh(page);
      const late = page.waitForResponse(
        (r) => r.url().includes('/api/git/working-tree?') && r.status() === 409,
      );
      release();
      await late;
      await page.evaluate(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })),
      );
      await expect(inline).toHaveValue('Inline draft');
      await expect(draft).toHaveValue(split ? 'Inline draft' : 'Review draft');
      await expect(post).toBeDisabled();
      await post.evaluate((button) => (button as HTMLButtonElement).click());
      expect(writes).toEqual([]);
      recover();
      await (split ? page : dialog).getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(draft).toBeEditable();
      await expect(post).toBeEnabled();
      await expect(page.getByText('content of second.ts')).toBeVisible();
      await expect(inline).toHaveValue('Inline draft');
      await draft.fill('After retry');
      await post.click();
      await expect.poll(() => writes).toEqual(['After retry']);
    });
  }
});

function boardEpic(id: string, parentId: string | null = null) {
  return {
    id,
    title: 'Row ' + id,
    projectId: 'p1',
    trackId: null as string | null,
    statusId: 's0',
    version: 1,
    parentId,
    agentId: null,
    tags: [],
    description: null,
    createdAt: '2026-01-03T00:00:00Z',
    updatedAt: '2026-01-03T00:00:00Z',
  };
}

// Real router entries, portaled dialogs and the List's local checkboxes must survive together.
test.describe('Board project verification', () => {
  const list = '/board?tr=main&v=list';
  const filterKey = 'devchain:board:savedFilters:p1';

  async function reconnect(page: Page, mode: 'immediate' | 'held' | 'failed') {
    const { pending, release } = deferResponse();
    let failures = 0;
    await page.route('**/api/projects?*', async (route) => {
      if (mode === 'failed' && ++failures <= 2) return route.fulfill({ status: 503, json: {} });
      if (mode === 'held') await pending;
      return route.fallback();
    });
    const requested = page.waitForRequest('**/api/projects?*');
    await page.evaluate(dispatchReconnect);
    const request = await requested;
    const modal = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading') })
      .last();
    if (mode === 'held') await expect(modal.getByText('Checking project…')).toBeVisible();
    if (mode === 'failed') await expect(modal.getByRole('button', { name: 'Retry' })).toBeVisible();
    if (mode === 'immediate') await request.response();
    return async () => {
      release();
      if (mode === 'failed') await modal.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('header [aria-label="Track"]')).toHaveText('Main');
    };
  }

  for (const mode of ['immediate', 'held', 'failed'] as const) {
    test(`keeps both checked List rows and unsaved bulk changes on ${mode} reconnect`, async ({
      page,
    }) => {
      const writes: unknown[] = [];
      await page.route('**/api/epics/bulk-update', (route) => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: [] });
      });
      await page.goto(list);
      const first = page.getByRole('checkbox', { name: 'Select Review task 1', exact: true });
      const second = page.getByRole('checkbox', { name: 'Select Review task 2', exact: true });
      await first.click();
      await second.click();
      await page.getByRole('button', { name: 'Bulk Edit', exact: true }).click();
      const status = page.getByTestId('bulk-row-e0').getByLabel('Status');
      await status.click();
      await page.getByRole('option', { name: 'Done', exact: true }).click();
      const save = page.getByRole('button', { name: 'Save changes' });
      await expect(save).toBeEnabled();
      const resume = await reconnect(page, mode);
      if (mode !== 'immediate') await expect(save).toBeDisabled();
      await resume();
      await expect(status).toHaveText('Done');
      await expect(page.getByTestId('bulk-row-e1')).toBeVisible();
      await expect(save).toBeEnabled();
      expect(writes).toEqual([]);
      await save.click();
      await expect(save).toHaveCount(0);
      expect(writes).toEqual([{ updates: [{ id: 'e0', statusId: 's3', version: 1 }] }]);
      await expect(first).toBeChecked();
      await expect(second).toBeChecked();
    });
  }

  for (const mode of ['held', 'failed'] as const) {
    test(`preserves the filter name and blocks both saves on ${mode} reconnect`, async ({
      page,
    }) => {
      await page.goto(list);
      await page.getByRole('button', { name: 'Saved filters' }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Save Filter' });
      const name = dialog.getByLabel('Name', { exact: true });
      await name.fill('Main list');
      const resume = await reconnect(page, mode);
      await expect(name).toHaveValue('Main list');
      const save = dialog.getByRole('button', { name: 'Save', exact: true });
      await expect(save).toBeDisabled();
      await name.press('Enter');
      await save.evaluate((button) => (button as HTMLButtonElement).click());
      await resume();
      await expect(save).toBeEnabled();
      expect(await page.evaluate((key) => localStorage.getItem(key), filterKey)).toBeNull();
      await name.press('Enter');
      await expect(dialog).toHaveCount(0);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? '[]'),
        filterKey,
      );
      expect(saved).toEqual([
        expect.objectContaining({ name: 'Main list', qs: expect.stringContaining('tr=main') }),
      ]);
    });
  }

  test('reloads interrupted children and retains a child edit until an explicit save', async ({
    page,
  }) => {
    const child = {
      id: 'child',
      title: 'Current child',
      projectId: 'p1',
      parentId: 'e0',
      statusId: 's0',
      version: 2,
      agentId: null,
      tags: [],
    };
    const writes: unknown[] = [];
    const { pending, release } = deferResponse();
    let loads = 0;
    await page.route('**/api/epics?parentId=e0*', async (route) => {
      const first = ++loads === 1;
      if (first) await pending;
      await route.fulfill({
        json: { items: [first ? { ...child, id: 'obsolete' } : child], total: first ? 2 : 1 },
      });
    });
    await page.route('**/api/epics/bulk-update', (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: [] });
    });
    await page.goto('/board?tr=main');
    const card = page.getByRole('group', { name: /^Epic: Review task 1\./ });
    await card.getByRole('button', { name: 'Bulk edit parent and sub-epics' }).click();
    await expect.poll(() => loads).toBe(1);
    const resume = await reconnect(page, 'held');
    const response = page.waitForResponse('**/api/epics?parentId=e0*');
    release();
    await response;
    const save = page.getByRole('button', { name: 'Save changes' });
    await expect(save).toBeDisabled();
    expect(loads).toBe(1);
    await resume();
    const status = page.getByTestId('bulk-row-child').getByLabel('Status');
    await status.click();
    await page.getByRole('option', { name: 'Done', exact: true }).click();
    const retry = await reconnect(page, 'failed');
    await expect(save).toBeDisabled();
    await retry();
    await expect(status).toHaveText('Done');
    expect(loads).toBe(2);
    expect(writes).toEqual([]);
    await save.click();
    await expect(save).toHaveCount(0);
    expect(writes).toEqual([
      { parentId: 'e0', updates: [{ id: 'child', version: 2, statusId: 's3' }] },
    ]);
  });

  test('a manual project switch retires a selected row before a late workspace reply', async ({
    page,
  }) => {
    const ui = new TrackHeader(page);
    const projects = [
      { id: 'p1', name: 'Layout', workspaceId: 'w1', rootPath: '/tmp/layout' },
      { id: 'p2', name: 'Second', workspaceId: 'w1', rootPath: '/tmp/second' },
    ];
    const { pending, release } = deferResponse();
    let loads = 0;
    await page.route('**/api/projects?*', async (route) => {
      if (++loads === 2) await pending;
      await route.fulfill({ json: { items: projects, total: 2 } });
    });
    await page.route('**/api/tracks?*', (route) => {
      const first = new URL(route.request().url()).searchParams.get('projectId') === 'p1';
      return route.fulfill({
        json: { items: [first ? alpha : { ...beta, projectId: 'p2', name: 'Beta' }], total: 1 },
      });
    });
    await page.addInitScript(() => sessionStorage.setItem('chat-track:p2', 'beta'));
    await page.goto(list);
    const selected = page.getByRole('checkbox', { name: 'Select Review task 1', exact: true });
    await selected.click();
    await expect(selected).toBeChecked();
    const waiting = page.waitForRequest('**/api/projects?*');
    await page.evaluate(dispatchReconnect);
    await waiting;
    await expect(page.getByText('1 selected')).toBeVisible();
    await ui.project.click();
    await page.getByRole('option', { name: 'Second' }).click();
    await expect(page.getByText('1 selected')).toHaveCount(0);
    await expect(page.getByText('Review task 1', { exact: true })).toHaveCount(0);
    release();
    await expect(ui.project).toHaveText('Second');
    await ui.expectChoice('Beta');
    await expect(page).toHaveURL(/\/board\?v=list&tr=beta$/);
    expect(await ui.saved('p2')).toBe('beta');
    expect(await ui.saved()).toBe('main');
    await expect(page.getByText('1 selected')).toHaveCount(0);
  });

  test('Create Epic can retry the same parent from inside the dialog after two 503s', async ({
    page,
  }) => {
    const writes: unknown[] = [];
    await page.route('**/api/epics', (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'created' } });
    });
    await page.route('**/api/epics?parentId=e0*', (route) =>
      route.fulfill({ json: { items: [boardEpic('c0', 'e0')], total: 1 } }),
    );
    await page.goto('/board?tr=main&p=e0');
    await page.getByRole('button', { name: 'Add epic to New' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create Epic' });
    await dialog.getByLabel('Title *').fill('New child');
    await dialog.getByLabel('Description').fill('Keep this description');
    await expect(dialog.getByLabel('Parent', { exact: true })).toHaveText('Review task 1');
    const reads: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (
        url.pathname.startsWith('/api/epics') ||
        ['/api/tracks', '/api/statuses'].includes(url.pathname) ||
        (url.pathname === '/api/agents' && url.searchParams.get('track') === 'all')
      )
        reads.push(url.pathname + url.search);
    });
    const resume = await reconnect(page, 'failed');
    const save = dialog.getByRole('button', { name: 'Create', exact: true });
    await expect(save).toBeDisabled();
    await expect(dialog.getByText(/This draft belongs/)).toHaveCount(0);
    await dialog.locator('form').evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect(reads).toEqual([]);
    await resume();
    await expect(save).toBeEnabled();
    await expect(dialog.getByLabel('Title *')).toHaveValue('New child');
    await expect(dialog.getByLabel('Description')).toHaveValue('Keep this description');
    await expect(dialog.getByLabel('Parent', { exact: true })).toHaveText('Review task 1');
    expect(writes).toEqual([]);
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toEqual([
      expect.objectContaining({
        projectId: 'p1',
        parentId: 'e0',
        title: 'New child',
        description: 'Keep this description',
      }),
    ]);
  });
});

test.describe('Board track membership', () => {
  const list = '/board?tr=main&v=list';
  async function board(
    page: Page,
    path: string,
    child = false,
    beforeDelete?: () => Promise<number>,
    notifyDeletes = false,
  ) {
    const removed: string[] = [];
    let rows = [boardEpic('e0'), boardEpic('e1')];
    if (child) rows.push(boardEpic('c0', 'e0'));

    let send!: (type: string, payload: unknown) => void;
    await page.routeWebSocket('**/socket.io/**', (socket) => {
      socket.send('0{"sid":"board","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
      socket.onMessage((packet) => {
        if (packet !== '40') return;
        socket.send('40{"sid":"board-socket"}');
        send = (type, payload) =>
          socket.send(
            `42${JSON.stringify(['message', { topic: 'project/p1/epics', type, payload }])}`,
          );
      });
    });
    const { pending, release: unblock } = deferResponse();
    let delay = false;
    await page.route('**/api/epics?*', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const parent = query.get('parentId');
      if (!parent && delay) await pending;
      if (parent && !rows.some((row) => row.id === parent))
        return route.fulfill({ status: 404, json: { message: 'Parent not found' } });
      const listed =
        query.get('parentOnly') === 'true' ? rows.filter((row) => !row.parentId) : rows;
      const items = parent ? rows.filter((row) => row.parentId === parent) : listed;
      await route.fulfill({ json: { items, total: items.length } });
    });
    await page.route('**/api/epics/sub-epics/counts/batch', (route) => {
      const { parentIds } = route.request().postDataJSON() as { parentIds: string[] };
      const items = parentIds.map((parentId) => {
        const counts: Record<string, number> = {};
        for (const row of rows)
          if (row.parentId === parentId) counts[row.statusId] = (counts[row.statusId] ?? 0) + 1;
        return { parentId, counts, archivedCount: 0 };
      });
      return route.fulfill({ json: { items } });
    });
    const move = (id = 'e0') => {
      rows = rows.map((row) => (row.id === id ? { ...row, trackId: 'alpha', version: 2 } : row));
    };
    await page.route('**/api/epics/bulk-update', async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        parentId: 'e0',
        targetTrackId: 'alpha',
      });
      move();
      delay = true;
      await route.fulfill({ json: [rows[0]] });
    });
    await page.route('**/api/epics/*', async (route) => {
      if (route.request().method() === 'POST') return route.fallback();
      const id = new URL(route.request().url()).pathname.split('/').pop()!;
      if (route.request().method() === 'DELETE') {
        removed.push(id);
        const status = rows.some((row) => row.id === id) ? ((await beforeDelete?.()) ?? 200) : 404;
        if (status === 200) {
          const deleted = rows.filter((row) => row.id === id || row.parentId === id);
          rows = rows.filter((row) => !deleted.includes(row));
          if (notifyDeletes) {
            for (const row of deleted.reverse())
              send('deleted', { epicId: row.id, projectId: row.projectId, parentId: row.parentId });
          }
        }
        return route.fulfill({ status, json: {} });
      }
      return route.fulfill({ json: rows.find((row) => row.id === id) ?? {} });
    });
    await page.goto(path);
    await new TrackHeader(page).expectChoice('Main');
    await expect.poll(() => !!send).toBe(true);
    return {
      removed,
      unblock,
      move,
      reparent: () => {
        rows = rows.map((row) => (row.id === 'c0' ? { ...row, parentId: 'e1', version: 2 } : row));
      },
      update: async (id: string | null = 'e0') => {
        const refreshed = page.waitForResponse('**/api/epics?projectId=*');
        if (id) move(id);
        send('updated', { epic: rows[0] });
        await refreshed;
      },
      box: (id: string) => page.getByRole('checkbox', { name: 'Select Row ' + id, exact: true }),
      action: async (id: string, name: string) => {
        await page.getByRole('button', { name: 'Row ' + id, exact: true }).hover();
        await page.getByRole('button', { name, exact: true }).first().click();
      },
    };
  }

  test.describe('Board delete acknowledgement', () => {
    for (const { selected, collapsed, notify } of [
      { selected: 'e0', collapsed: false, notify: false },
      { selected: 'c0', collapsed: false, notify: false },
      { selected: 'c0', collapsed: false, notify: true },
      { selected: 'c0', collapsed: true, notify: false },
      { selected: 'c0', collapsed: true, notify: true },
    ]) {
      test(`retires ${selected} after a row delete (collapsed=${collapsed}, notifications=${notify})`, async ({
        page,
      }) => {
        const { box, action, removed } = await board(
          page,
          list,
          selected === 'c0',
          undefined,
          notify,
        );
        if (selected === 'c0') await page.getByRole('button', { name: 'Expand sub-epics' }).click();
        await box(selected).click();
        if (collapsed) await page.getByRole('button', { name: 'Collapse sub-epics' }).click();
        await action('e0', 'Delete epic');
        if (selected === 'e0') {
          await page.route('**/api/epics?projectId=*', (route) =>
            route.fulfill({ status: 503, json: {} }),
          );
        }
        const refresh = page.waitForResponse('**/api/epics?projectId=*');
        const dialog = page.getByRole('dialog', { name: 'Delete Epic' });
        await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
        expect((await refresh).status()).toBe(selected === 'e0' ? 503 : 200);
        await expect(dialog).toHaveCount(0);
        await box('e1').click();
        await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Bulk Edit', exact: true }).click();
        await expect(page.getByTestId('bulk-row-e1')).toBeVisible();
        await expect(page.getByTestId('bulk-row-' + selected)).toHaveCount(0);
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
        await page
          .getByRole('dialog', { name: 'Delete 1 Epic' })
          .getByRole('button', { name: 'Delete All' })
          .click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        expect(removed).toEqual(['e0', 'e1']);
      });
    }

    test('shows a surviving child unchecked under its new parent', async ({ page }) => {
      const { action, box, reparent, removed } = await board(page, list, true);
      const expand = page.getByRole('button', { name: 'Expand sub-epics' });
      await expand.click();
      await box('c0').click();
      await action('e0', 'Delete epic');
      reparent();
      const dialog = page.getByRole('dialog', { name: 'Delete Epic' });
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expand.click();
      await expect(box('c0')).toBeVisible();
      await expect(box('c0')).not.toBeChecked();
      await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);
      expect(removed).toEqual(['e0']);
    });

    test('keeps checked rows during a pending and then rejected row delete', async ({ page }) => {
      const { pending: held, release } = deferResponse<number>();
      const { box, action, removed } = await board(page, list, false, () => held);
      await box('e0').click();
      await box('e1').click();
      await action('e0', 'Delete epic');
      const dialog = page.getByRole('dialog', { name: 'Delete Epic' });
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect.poll(() => removed).toEqual(['e0']);
      await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
      release(409);
      await expect(dialog).toHaveCount(0);
      await expect(box('e0')).toBeChecked();
      await expect(box('e1')).toBeChecked();
      expect(removed).toEqual(['e0']);
    });
  });

  test.describe('Board delete dispatch', () => {
    async function confirm(page: Page, ids: string[], beforeDelete?: () => Promise<number>) {
      const fixture = await board(page, list, ids.includes('c0'), beforeDelete);
      if (ids.includes('c0')) await page.getByRole('button', { name: 'Expand sub-epics' }).click();
      for (const id of ids) await fixture.box(id).click();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      const dialog = page.getByRole('dialog', {
        name: 'Delete ' + ids.length + (ids.length === 1 ? ' Epic' : ' Epics'),
      });
      await dialog.getByRole('button', { name: 'Delete All' }).click();
      return { ...fixture, dialog };
    }

    for (const ids of [['e0', 'c0', 'e1'], ['c0', 'e0', 'e1'], ['c0']]) {
      test('deletes only selected roots for ' + ids.join(', '), async ({ page }) => {
        const { removed, dialog, box } = await confirm(page, ids);
        await expect(dialog).toHaveCount(0);
        expect(removed).toEqual(ids.length === 1 ? ['c0'] : ['e0', 'e1']);
        if (ids.length === 1) {
          await expect(box('e0')).toBeVisible();
          await expect(box('c0')).toHaveCount(0);
        } else {
          await expect(page.getByText('Deleted 3 epics successfully').first()).toBeVisible();
        }
      });
    }

    for (const { ids, moveId } of [
      { ids: ['e1', 'e0'], moveId: 'e0' },
      { ids: ['e1', 'e0'], moveId: null },
      { ids: ['e0', 'c0', 'e1'], moveId: 'e1' },
    ]) {
      test(
        'checks outstanding targets after ' +
          (moveId ? 'moving ' + moveId : 'an unchanged refresh'),
        async ({ page }) => {
          const { pending: held, release } = deferResponse<number>();
          const { removed, dialog, update } = await confirm(page, ids, () => held);
          await expect.poll(() => removed).toEqual([ids[0]]);
          await update(moveId);
          if (moveId) await expect(dialog).toHaveCount(0);
          else await expect(dialog).toBeVisible();
          const refreshed = page.waitForResponse('**/api/epics?projectId=*');
          release(200);
          await refreshed;
          await expect(dialog).toHaveCount(0);
          expect(removed).toEqual(moveId ? [ids[0]] : ids);
          if (moveId) await expect(page.getByText(/Deleted .* successfully/)).toHaveCount(0);
        },
      );
    }

    for (const failed of ['e0', 'e1']) {
      test('requires a fresh confirmation after failing to delete ' + failed, async ({ page }) => {
        const responses = failed === 'e0' ? [409] : [200, 409];
        const { removed, dialog, box } = await confirm(
          page,
          ['e0', 'c0', 'e1'],
          async () => responses.shift() ?? 200,
        );
        await expect(dialog).toHaveCount(0);
        const attempted = failed === 'e0' ? ['e0'] : ['e0', 'e1'];
        expect(removed).toEqual(attempted);
        await expect(page.getByText(/Deleted .* successfully/)).toHaveCount(0);
        await expect(box(failed)).toBeVisible();
        const retry = failed === 'e0' ? 'c0' : 'e1';
        if (failed === 'e0' && !(await box('c0').isVisible()))
          await page.getByRole('button', { name: 'Expand sub-epics' }).click();
        await box(retry).click();
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
        await page
          .getByRole('dialog', { name: 'Delete 1 Epic' })
          .getByRole('button', { name: 'Delete All' })
          .click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        expect(removed).toEqual([...attempted, retry]);
        await expect(box('e0')).toHaveCount(failed === 'e0' ? 1 : 0);
      });
    }
  });

  test.describe('Board recovery reads', () => {
    for (const { outcome, retryFirst, moved } of [
      { outcome: 'cascade', retryFirst: false, moved: true },
      { outcome: 'rollback', retryFirst: false, moved: true },
      { outcome: 'no child', retryFirst: false, moved: true },
      { outcome: 'cascade', retryFirst: true, moved: true },
      { outcome: 'rollback', retryFirst: true, moved: true },
      { outcome: 'cascade', retryFirst: false, moved: false },
      { outcome: 'rollback', retryFirst: false, moved: false },
    ]) {
      test(`requires a roster after ${outcome} (retry first=${retryFirst}, moved=${moved})`, async ({
        page,
      }) => {
        const responses: number[] = [];
        page.on('response', (response) => {
          if (response.url().includes('/api/epics?projectId=')) responses.push(response.status());
        });
        const { pending: held, release } = deferResponse<number>();
        const { box, action, removed, move } = await board(
          page,
          list,
          outcome === 'cascade',
          () => held,
        );
        await box('e1').click();
        await action('e0', 'Delete epic');
        await page
          .getByRole('dialog', { name: 'Delete Epic' })
          .getByRole('button', { name: 'Delete', exact: true })
          .click();
        await expect.poll(() => removed).toEqual(['e0']);
        if (moved) move('e1');
        let fail = true;
        await page.route('**/api/epics?projectId=*', (route) =>
          fail ? route.fulfill({ status: 503, json: {} }) : route.fallback(),
        );
        await page.evaluate(dispatchReconnect);
        const retry = page.getByRole('button', { name: 'Retry', exact: true });
        await expect(retry).toBeVisible();
        expect(responses).toEqual([200, 503, 503]);
        const finishDelete = async () => {
          const finished = page.waitForResponse(
            (response) => response.request().method() === 'DELETE',
          );
          const status = outcome === 'rollback' ? 503 : 200;
          release(status);
          expect((await finished).status()).toBe(status);
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
        };
        if (!retryFirst) {
          await finishDelete();
          await expect(retry).toBeVisible();
          await expect(page.locator('[inert] [aria-label="Select Row e1"]')).toBeChecked();
          await page
            .getByText('Delete', { exact: true })
            .evaluate((button) => (button as HTMLButtonElement).click());
          await expect(page.getByRole('dialog')).toHaveCount(0);
          expect(responses).toEqual([200, 503, 503]);
        }
        fail = false;
        await retry.click();
        await expect(retry).toHaveCount(0);
        await expect(page.getByText('Refreshing Board epics…')).toHaveCount(0);
        await expect.poll(() => responses).toEqual([200, 503, 503, 200]);
        if (retryFirst) await finishDelete();
        await expect(page.locator('[inert] [aria-label="Select Row e1"]')).toHaveCount(0);
        await expect(box('e0')).toHaveCount(outcome === 'rollback' ? 1 : 0);
        if (moved) {
          await expect(box('e1')).toHaveCount(0);
          await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);
        } else {
          await expect(box('e1')).toBeChecked();
          await page.getByRole('button', { name: 'Delete', exact: true }).click();
          await expect(page.getByRole('dialog', { name: 'Delete 1 Epic' })).toBeVisible();
        }
        expect(removed).toEqual(['e0']);
      });
    }
  });

  test.describe('parent recovery', () => {
    async function clearParent(page: Page, box: Awaited<ReturnType<typeof board>>['box']) {
      const clear = page.getByRole('button', { name: 'Clear filter' });
      await clear.click();
      await expect(box('e1')).toBeVisible();
      const url = new URL(page.url());
      expect(url.searchParams.get('tr')).toBe('main');
      expect(url.searchParams.get('keep')).toBe('yes');
      expect(url.hash).toBe('#rows');
      expect(url.searchParams.has('p')).toBe(false);
      expect(url.searchParams.has('pg')).toBe(false);
      expect(await page.evaluate(() => history.state.usr.trackEntry.projectId)).toBe('p1');
    }

    for (const { listed, deleted, modal } of [
      { listed: false, deleted: true, modal: false },
      { listed: false, deleted: true, modal: true },
      { listed: false, deleted: false, modal: false },
      { listed: true, deleted: true, modal: false },
      { listed: true, deleted: false, modal: false },
    ]) {
      test(`renews a positive parent on Retry (listed=${listed}, deleted=${deleted}, modal=${modal})`, async ({
        page,
      }) => {
        const { box, removed } = await board(page, list + '&p=e0&pg=4&keep=yes#rows', true);
        const writes: string[] = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (
            path.startsWith('/api/epics') &&
            request.method() !== 'GET' &&
            !path.endsWith('/batch')
          )
            writes.push(request.method() + ' ' + path);
        });
        await box('c0').click();
        const dialog = page.getByRole('dialog', { name: 'Bulk edit selected epics' });
        if (modal) {
          await page.getByRole('button', { name: 'Bulk Edit', exact: true }).click();
          await expect(dialog.getByTestId('bulk-row-c0')).toBeVisible();
        }
        let step: 'reconnect' | 'listed' | 'retry' = 'reconnect';
        const reads: string[] = [];
        const { pending: held, release } = deferResponse();
        await page.route('**/api/epics?*', (route) => {
          const child = new URL(route.request().url()).searchParams.has('parentId');
          reads.push(child ? 'children' : 'roster');
          if (child) {
            if (step !== 'retry' || deleted)
              return route.fulfill({ status: step === 'retry' ? 404 : 503, json: {} });
            return route.fallback();
          }
          if (listed && step === 'reconnect') return route.fulfill({ status: 503, json: {} });
          if (listed && (step !== 'retry' || !deleted)) return route.fallback();
          return route.fulfill({ json: { items: [boardEpic('e1')], total: 1 } });
        });
        await page.route('**/api/epics/e0', async (route) => {
          if (route.request().method() !== 'GET') return route.fallback();
          reads.push('detail');
          if (step === 'retry') {
            if (deleted) return route.fulfill({ status: 404, json: {} });
            if (!listed) await held;
          }
          return route.fulfill({ json: { ...boardEpic('e0'), archived: !listed } });
        });
        await page.evaluate(dispatchReconnect);
        const retry = (modal ? dialog : page).getByRole('button', { name: 'Retry', exact: true });
        await expect(retry).toBeVisible();
        expect([...reads].sort()).toEqual(
          listed
            ? ['children', 'children', 'roster', 'roster']
            : ['children', 'children', 'detail', 'roster'],
        );
        if (listed) {
          step = 'listed';
          reads.length = 0;
          await retry.click();
          await expect.poll(() => reads).toEqual(['roster', 'detail', 'children', 'children']);
          await expect(retry).toBeVisible();
        }
        await expect(page.locator('[inert] [aria-label="Select Row c0"]')).toBeChecked();
        reads.length = 0;
        step = 'retry';
        await retry.click();
        const checks = listed ? ['roster', 'detail'] : ['detail'];
        if (!deleted && !listed) {
          await expect.poll(() => reads).toEqual(checks);
          await expect(page.locator('[inert] [aria-label="Select Row c0"]')).toBeChecked();
          await expect(retry).toHaveCount(0);
          release();
        }
        await expect(page.locator('[inert]').getByTestId('parent-banner')).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Clear filter' })).toBeVisible();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(retry).toHaveCount(0);
        expect(reads).toEqual(deleted ? checks : [...checks, 'children']);
        if (deleted) {
          await expect(box('c0')).toHaveCount(0);
          await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);
        } else await expect(box('c0')).toBeChecked();
        const header = new TrackHeader(page);
        await header.expectChoice('Main');
        await header.trigger.click();
        await expect(page.getByRole('option', { name: 'Alpha', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await clearParent(page, box);
        expect(removed).toEqual([]);
        expect(writes).toEqual([]);
      });
    }

    for (const outcome of [
      'deleted',
      'listed before deletion',
      'unlisted',
      'temporary failure',
      'child failure',
    ]) {
      test(`rechecks the parent on reconnect (${outcome})`, async ({ page }) => {
        const { box, removed } = await board(page, list + '&p=e0&pg=4&keep=yes#rows', true);
        await box('c0').click();
        const deleted = outcome === 'deleted' || outcome === 'listed before deletion';
        if (outcome === 'listed before deletion') {
          await page.getByRole('button', { name: 'Delete', exact: true }).click();
          await expect(page.getByRole('dialog', { name: 'Delete 1 Epic' })).toBeVisible();
        }
        let roots = 0;
        let details = 0;
        let children = 0;
        const listed = outcome === 'child failure';
        let fail = listed || outcome === 'temporary failure';
        await page.route('**/api/epics?*', (route) => {
          if (new URL(route.request().url()).searchParams.has('parentId')) {
            children++;
            if (deleted || fail) return route.fulfill({ status: deleted ? 404 : 503, json: {} });
            return route.fallback();
          }
          roots++;
          if (listed || (outcome === 'listed before deletion' && roots === 1))
            return route.fallback();
          return route.fulfill({ json: { items: [boardEpic('e1')], total: 1 } });
        });
        await page.route('**/api/epics/e0', (route) => {
          if (route.request().method() !== 'GET') return route.fallback();
          details++;
          if (listed) return route.fallback();
          if (deleted || fail) return route.fulfill({ status: deleted ? 404 : 503, json: {} });
          return route.fulfill({
            json: { ...boardEpic('e0'), title: 'Archived parent', archived: true },
          });
        });
        await page.evaluate(dispatchReconnect);
        await expect.poll(() => roots).toBe(1);
        const retry = page.getByRole('button', { name: 'Retry', exact: true });
        if (outcome === 'listed before deletion' || fail) {
          await expect(retry).toBeVisible();
          if (fail) await expect(page.locator('[aria-label="Select Row c0"]')).toBeChecked();
          const banner = page.locator('[inert]').getByTestId('parent-banner');
          await expect(banner).toHaveCount(1);
          await banner.locator('button').evaluate((el) => (el as HTMLButtonElement).click());
          expect(new URL(page.url()).searchParams.get('p')).toBe('e0');
          fail = false;
          await retry.click();
        }
        const clear = page.getByRole('button', { name: 'Clear filter' });
        await expect(clear).toBeVisible();
        await expect(retry).toHaveCount(0);
        await new TrackHeader(page).expectChoice('Main');
        if (deleted) {
          await expect(page.getByRole('dialog')).toHaveCount(0);
          await expect(page.locator('[aria-label="Select Row c0"]')).toHaveCount(0);
          await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);
        } else {
          await expect(box('c0')).toBeChecked();
          await expect(page.getByTestId('parent-banner')).toContainText(
            listed ? 'Row e0' : 'Archived parent',
          );
        }
        expect(roots).toBe(listed || outcome === 'listed before deletion' ? 2 : 1);
        expect(details).toBeGreaterThan(0);
        expect(details).toBeLessThanOrEqual(3);
        expect(children).toBeLessThanOrEqual(listed || outcome === 'temporary failure' ? 3 : 2);
        await clearParent(page, box);
        if (deleted)
          await expect(page.getByRole('button', { name: 'Bulk Edit', exact: true })).toHaveCount(0);
        expect(removed).toEqual([]);
      });
    }
  });

  for (const event of ['transfer', 'reconnect']) {
    test(`reconciles checked rows, bulk edits and deletes after a ${event}`, async ({ page }) => {
      const { removed, box, action, unblock, move } = await board(page, list);
      await box('e0').click();
      if (event === 'transfer') {
        await action('e0', 'Bulk edit parent and sub-epics');
        await page.getByRole('dialog').getByLabel('Track', { exact: true }).click();
        await page.getByRole('option', { name: 'Alpha', exact: true }).click();
        const refreshing = page.waitForRequest('**/api/epics?projectId=*');
        await page.getByRole('button', { name: 'Move to Alpha' }).click();
        await refreshing;
        await expect(page.locator('[aria-label="Select Row e0"]')).toHaveCount(0);
        unblock();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await box('e1').click();
      } else {
        await box('e1').click();
        move();
        await page.evaluate(dispatchReconnect);
      }
      await expect(box('e0')).toHaveCount(0);
      await expect(box('e1')).toBeChecked();
      await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Bulk Edit', exact: true }).click();
      await expect(page.getByTestId('bulk-row-e1')).toBeVisible();
      await expect(page.getByTestId('bulk-row-e0')).toHaveCount(0);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Delete 1 Epic' })).toBeVisible();
      await page.getByRole('button', { name: 'Delete All' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(removed).toEqual(['e1']);
    });
  }

  for (const modal of [false, true]) {
    test(`retries a failed epic list from the ${modal ? 'open filter dialog' : 'Board'} without authorizing the old selection`, async ({
      page,
    }) => {
      const { removed, box, move } = await board(page, list);
      await box('e0').click();
      const dialog = page.getByRole('dialog', { name: 'Save Filter' });
      if (modal) {
        await page.getByRole('button', { name: 'Saved filters' }).click();
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await dialog.getByLabel('Name', { exact: true }).fill('Keep this');
      }
      let failed = true;
      await page.route('**/api/epics?projectId=*', (route) =>
        failed ? route.fulfill({ status: 503, json: {} }) : route.fallback(),
      );
      await page.evaluate(dispatchReconnect);
      const retry = (modal ? dialog : page).getByRole('button', { name: 'Retry', exact: true });
      await expect(retry).toBeVisible();
      await expect(page.locator('[aria-label="Select Row e0"]')).toBeChecked();
      if (modal)
        await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
      else {
        await page
          .getByText('Delete', { exact: true })
          .evaluate((button) => (button as HTMLButtonElement).click());
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
      expect(removed).toEqual([]);
      failed = false;
      move();
      await retry.click();
      await expect(retry).toHaveCount(0);
      if (modal) {
        await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Keep this');
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      }
      await expect(box('e1')).toBeVisible();
      await expect(box('e0')).toHaveCount(0);
      await expect(page.getByText('1 selected', { exact: true })).toHaveCount(0);
      expect(removed).toEqual([]);
    });
  }

  for (const kind of ['List', 'Kanban', 'bulk', 'expanded child', 'parent filter']) {
    test(`retires the ${kind} delete prompt on an observed group move`, async ({ page }) => {
      const child = kind === 'expanded child' || kind === 'parent filter';
      const path =
        kind === 'Kanban' ? '/board?tr=main' : kind === 'parent filter' ? list + '&p=e0' : list;
      const { removed, box, action, update } = await board(page, path, child);
      if (kind === 'Kanban') {
        await page.getByRole('group', { name: /^Epic: Row e0\./ }).press('Delete');
      } else if (kind === 'List') {
        await action('e0', 'Delete epic');
      } else {
        if (kind === 'expanded child')
          await page.getByRole('button', { name: 'Expand sub-epics' }).click();
        await box(child ? 'c0' : 'e0').click();
        if (!child) await box('e1').click();
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
      }
      const dialog = page.getByRole('dialog', { name: /Delete/ });
      await expect(dialog).toBeVisible();
      await update();
      await expect(dialog).toHaveCount(0);
      expect(removed).toEqual([]);
      if (child) await expect(box('c0')).toHaveCount(0);
    });
  }
});
