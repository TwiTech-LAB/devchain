import { expect, test, type Locator } from '@playwright/test';

// Fit and wrapping of the handler badges need real layout, which jsdom cannot measure.
const handler = (id: string, name: string, status: string, detail: unknown) => ({
  id,
  eventId: 'evt-mixed',
  handler: name,
  status,
  detail,
  startedAt: '2026-01-03T00:00:01Z',
  endedAt: '2026-01-03T00:00:02Z',
});

const mixedEvent = {
  id: 'evt-mixed',
  name: 'epic.updated',
  payload: { epicId: 'epic-synthetic' },
  requestId: 'req-synthetic',
  publishedAt: '2026-01-03T00:00:00Z',
  handlers: [
    handler('h-ok', 'OkHandler', 'success', null),
    handler('h-skip', 'SkippedHandler', 'skipped', {
      skipped: true,
      skipReason: 'cooldown',
      message: 'Cooldown 5000 ms',
    }),
    handler('h-fail', 'FailedHandler', 'failure', {
      skipped: true,
      skipReason: 'action_not_found',
      error: 'Unknown action type',
    }),
  ],
};

async function expectInside(inner: Locator, outer: Locator) {
  const a = await inner.boundingBox();
  const b = await outer.boundingBox();
  expect(a && b).toBeTruthy();
  if (!a || !b) return;
  expect(a.x).toBeGreaterThanOrEqual(b.x - 0.5);
  expect(a.y).toBeGreaterThanOrEqual(b.y - 0.5);
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + b.width + 0.5);
  expect(a.y + a.height).toBeLessThanOrEqual(b.y + b.height + 0.5);
}

test.beforeEach(async ({ page }) => {
  const project = { id: 'p1', name: 'Events', workspaceId: 'w1', rootPath: '/tmp/events' };
  const responses: Record<string, unknown> = {
    runtime: { features: {}, integrationAdmission: { allowed: true } },
    workspaces: [{ id: 'w1', name: 'Events', isDefault: true }],
    projects: { items: [project], total: 1 },
    events: { items: [mixedEvent], total: 1, limit: 50, offset: 0 },
    skills: [],
    'skills/sources': [],
    'skills/community-sources': [],
    'skills/local-sources': [],
    'vault/requests': [],
    'operator-mcp/helpers/pending': [],
    sessions: [],
    settings: {},
  };
  await page.addInitScript(() => localStorage.setItem('devchain:selectedProjectId', 'p1'));
  await page.routeWebSocket('**/socket.io/**', () => {});
  await page.route('**/api/**', (route) => {
    const key = new URL(route.request().url()).pathname.slice(5);
    return route.fulfill({ json: responses[key] ?? { items: [], total: 0 } });
  });
});

test('Events shows OK, Skipped and Fail in a narrow handler cell and the skip reason', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/events');

  const row = page.getByRole('row', { name: /epic\.updated/ });
  const cell = row.getByRole('cell').nth(2);
  await cell.scrollIntoViewIfNeeded();
  const badges = ['1 OK', '1 Skipped', '1 Fail'].map((text) =>
    cell.getByText(text, { exact: true }),
  );
  for (const badge of badges) {
    await expect(badge).toBeVisible();
    await expect(badge).toBeInViewport({ ratio: 1 });
    await expectInside(badge, cell);
    // One badge on one line: a badge that breaks its own text is clipped or unreadable.
    const box = await badge.boundingBox();
    expect(box?.height ?? 0).toBeLessThan(32);
  }

  await row.click();
  const details = page.getByText('SkippedHandler', { exact: true }).locator('xpath=../../..');
  await details.scrollIntoViewIfNeeded();
  await expect(details.getByText('skipped', { exact: true })).toBeVisible();
  await expect(details.getByText(/Subscriber is on cooldown: Cooldown 5000 ms/)).toBeVisible();

  const failed = page.getByText('FailedHandler', { exact: true }).locator('xpath=../../..');
  await expect(failed.getByText('failure', { exact: true })).toBeVisible();
});
