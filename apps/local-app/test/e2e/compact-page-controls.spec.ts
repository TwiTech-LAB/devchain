import { expect, test, type Page } from '@playwright/test';
import { installProjectPages } from './fixtures/project-pages';

// These checks need real scrolling, clipping and Radix collision detection.
test.beforeEach(({ page }) => installProjectPages(page));

test('Board List keeps rows and pagination reachable after bulk selection', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/board');
  await page.getByRole('button', { name: 'List view' }).click();
  const rows = page.getByRole('checkbox', { name: /^Select Review task/ });
  await rows.first().click();
  await expect(page.getByRole('button', { name: 'Bulk Edit' })).toBeVisible();
  await rows.nth(1).scrollIntoViewIfNeeded();
  await expect(rows.nth(1)).toBeInViewport({ ratio: 1 });
  await rows.nth(1).click();
  await expect(rows.nth(1)).toBeChecked();
  const size = page.getByLabel('Select page size');
  await size.scrollIntoViewIfNeeded();
  await expect(size).toBeInViewport({ ratio: 1 });
});

async function openBoardMenu(page: Page, name: string) {
  await page.setViewportSize({ width: 812, height: 375 });
  await page.goto('/board');
  await expect(page.getByRole('combobox', { name: 'Track', exact: true })).toBeVisible();
  await page.getByRole('button', { name, exact: true }).click();
  return page.getByRole('dialog');
}

// Only a browser lays out the header alongside remote controls and scrolls the Radix viewport.
test('Board header keeps the last track and project search reachable on a short remote window', async ({
  page,
}) => {
  const remoteId = '11111111-1111-4111-8111-111111111111';
  const name = 'Project ' + 'with a long name '.repeat(5);
  await page.route('**/api/projects?*', (route) =>
    route.fulfill({
      json: { items: [{ id: 'p1', name, workspaceId: 'w1', rootPath: '/tmp/layout' }], total: 1 },
    }),
  );
  const last = 'Final-' + 'long-track-name-'.repeat(6);
  const items = Array.from({ length: 24 }, (_, i) => ({
    id: 't' + i,
    projectId: 'p1',
    status: 'active',
    name: i === 23 ? last : 'Topic ' + i,
  }));
  await page.route('**/api/workspaces', (route) =>
    route.fulfill({
      json: [
        { id: 'w1', name: 'Layout', isDefault: true },
        { id: 'w2', name: 'Second' },
      ],
    }),
  );
  await page.route('**/api/remotes/bindings', (route) =>
    route.fulfill({ json: { items: [{ projectId: 'p1', remoteId, state: 'remote' }] } }),
  );
  await page.route('**/api/remotes', (route) =>
    route.fulfill({
      json: { items: [{ id: remoteId, name: 'Development', online: true, versionMatches: true }] },
    }),
  );
  await page.route('**/r/*/api/tracks*', (route) =>
    route.fulfill({ json: { items, total: items.length } }),
  );
  // The expanded sidebar leaves the header the least room.
  await page.addInitScript(() => localStorage.setItem('devchain:sidebarExpanded', 'true'));
  await page.setViewportSize({ width: 812, height: 375 });
  await page.goto('/board');
  const header = page.getByRole('banner');
  const track = page.getByRole('combobox', { name: 'Track', exact: true });
  await expect(header.getByTestId('remote-backend-badge')).toBeVisible();
  await expect(header.getByRole('toolbar', { name: 'Switch workspace' })).toBeVisible();
  await expect(track).toBeVisible();
  await track.press('ArrowDown');
  await page.keyboard.press('End');
  const finalOption = page.getByRole('option', { name: last });
  await expect(finalOption).toBeFocused();
  await expect(finalOption).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Enter');
  await expect(track).toHaveAttribute('title', last);
  await expect(track).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible();
  await expect(header.getByRole('combobox', { name: 'Select theme' })).toBeInViewport({ ratio: 1 });
  const project = header.getByRole('combobox', { name: 'Selected project' });
  await expect(project).toHaveText(name.trim());
  await project.focus();
  await page.keyboard.press('Tab');
  await expect(track).toBeFocused();
  await track.press('Enter');
  await page.keyboard.type('gp');
  await page.keyboard.press('Escape');
  await expect(track).toBeFocused();
  await expect(page).toHaveURL(/\/board\?/);
  await track.press('m');
  await expect(track).toHaveText('Main');
  await track.press('Tab');
  await expect(header.getByLabel('Search epics in project')).toBeFocused();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(track).toBeInViewport({ ratio: 1 });
  await expect(header.getByRole('button', { name: 'Change theme' })).toBeInViewport({ ratio: 1 });
  expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('Board Filter lets users reach the last status and archive switch', async ({ page }) => {
  const menu = await openBoardMenu(page, 'Filter epics');
  await menu.getByLabel('Filter by Archive').click();
  const archived = menu.getByRole('switch', { name: 'Show archived epics' });
  await archived.click();
  await expect(archived).toBeChecked();
});

test('Board Columns lets users reach the last column and footer actions', async ({ page }) => {
  const menu = await openBoardMenu(page, 'Collapse columns');
  await menu.getByRole('checkbox', { name: /Archive/ }).click();
  await menu.getByRole('button', { name: 'Collapse All' }).click();
  await menu.getByRole('button', { name: 'Reset' }).click();
});

test('Board Saved lets users apply the last saved filter in landscape', async ({ page }) => {
  await page.addInitScript(() => {
    const filters = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      name: 'Filter ' + i,
      qs: 'st=s0',
    }));
    localStorage.setItem('devchain:board:savedFilters:p1', JSON.stringify(filters));
  });
  const menu = await openBoardMenu(page, 'Saved filters');
  await menu.getByRole('button', { name: 'Filter 9', exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(/[?&]st=s0/);
});

test('epic search keeps keyboard selection visible and scrolls to the tenth result', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/board?tr=t1');
  await expect(page.getByRole('combobox', { name: 'Track', exact: true })).toHaveText('Feature');
  const search = page.getByLabel('Search epics in project');
  const request = page.waitForRequest(
    (req) => new URL(req.url()).searchParams.get('q') === 'Review',
  );
  await search.fill('Review');
  const params = new URL((await request).url()).searchParams;
  expect(params.get('projectId')).toBe('p1');
  expect(params.has('trackId')).toBe(false);
  expect(params.has('track')).toBe(false);
  const options = page.getByRole('option');
  await expect(options).toHaveCount(10);
  for (let i = 1; i < 10; i++) await search.press('ArrowDown');
  await expect(options.last()).toHaveAttribute('aria-selected', 'true');
  await expect(options.last()).toBeInViewport({ ratio: 1 });
  for (let i = 1; i < 10; i++) await search.press('ArrowUp');
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  await options.first().hover();
  await page.mouse.wheel(0, 400);
  await expect(options.last()).toBeInViewport({ ratio: 1 });
});

const catalogs = [
  {
    catalog: 'skills',
    url: '**/api/skills?*',
    emptyResponse: [],
    emptyMessage: 'No skills available.',
  },
  {
    catalog: 'plugins',
    url: '**/api/provider-plugins',
    emptyResponse: { items: [] },
    emptyMessage: 'No provider plugins are available.',
  },
];

for (const { catalog, url, emptyResponse, emptyMessage } of catalogs) {
  test(`${catalog} shows the full no-match message on a narrow screen`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/' + catalog);
    await expect(page.getByRole('cell', { name: /Design/ }).first()).toBeVisible();
    await page.getByLabel('Search ' + catalog).fill('missing');
    const message = page.getByText(/^No .* match/);
    await expect(message).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(message).toBeInViewport({ ratio: 1 });
  });

  test(`${catalog} shows loading and empty feedback without horizontal scrolling`, async ({
    page,
  }) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await page.route(url, async (route) => {
      await pending;
      await route.fulfill({ json: emptyResponse });
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/' + catalog);
    try {
      await expect(
        page
          .getByRole('main')
          .getByText(/^Loading/)
          .last(),
      ).toBeInViewport({ ratio: 1 });
    } finally {
      finish();
    }
    const empty = page.getByText(emptyMessage);
    await expect(empty).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(empty).toBeInViewport({ ratio: 1 });
  });
}
