import {
  test,
  expect,
  type Page,
  type Locator,
  type Request,
  type TestInfo,
} from '@playwright/test';
import {
  approvedRef,
  buildDetail,
  installAnalytics,
  ledgerRoots,
  mainRootId,
  now,
  projects,
  remoteId,
  returnedRef,
  rootId,
  trackId,
} from './fixtures/analytics';

// Browser history, the shared header and focus restoration all need the mounted shell.
class AnalyticsJourney {
  constructor(
    readonly page: Page,
    readonly info: TestInfo,
  ) {}
  button(name: string) {
    return this.page.getByRole('button', { name, exact: true });
  }
  get panel() {
    return this.page.getByRole('dialog');
  }
  /** The line under the measures. Its text is the summary of the reviews in the scope. */
  get reviews() {
    return this.page.getByRole('button', { name: /^Reviews:/ });
  }
  async shot(name: string) {
    await this.page.screenshot({
      path: this.info.outputPath(name + '.png'),
      animations: 'disabled',
    });
  }
  async choose(label: string, name: string | RegExp) {
    await this.page.getByRole('combobox', { name: label, exact: true }).click();
    await this.page.getByRole('option', { name, exact: typeof name === 'string' }).click();
  }
  async enter(target: Locator) {
    await expect(target).toBeVisible();
    for (let n = 0; n < 65; n++) {
      if (await target.evaluate((node) => document.activeElement === node)) {
        await this.page.keyboard.press('Enter');
        return;
      }
      await this.page.keyboard.press('Tab');
    }
    throw new Error('Keyboard could not reach ' + target.toString());
  }
  /** The list shows the first 10 of its epics. `title` must be one of them. */
  async rows(count: number, title: string) {
    await expect(this.button('All ' + count)).toBeVisible();
    await expect(this.page.getByRole('button', { name: /^Open history of/ })).toHaveCount(
      Math.min(count, 10),
    );
    await expect(this.button('Open history of ' + title)).toBeVisible();
  }
  /** One column of the chart for each day or week. */
  get columns() {
    return this.page.getByRole('button', { name: /finished, \d+ with remediation$/ });
  }
  async resize(row: Locator) {
    for (const width of [1440, 1280, 1024]) {
      await this.page.setViewportSize({ width, height: 980 });
      for (const state of ['expanded', 'collapsed']) {
        const toggle = this.button(state === 'expanded' ? 'Collapse sidebar' : 'Expand sidebar');
        await expect(toggle).toBeVisible();
        for (const control of [
          this.page.getByRole('combobox', { name: 'Selected project' }),
          this.page.getByRole('combobox', { name: 'Track', exact: true }),
          this.button('How it’s counted'),
          this.button('Sessions and coverage'),
          this.page.getByRole('combobox', { name: 'Period' }),
          this.page.getByRole('radio', { name: 'Cost' }),
          this.page.getByRole('radio', { name: 'Tokens' }),
          this.page.getByRole('tab', { name: /^Total cost and tokens/ }),
          this.page.getByRole('tab', { name: /^Remediation/ }),
          this.page.getByRole('tab', { name: /^Coding models/ }),
          this.reviews,
          this.button('All 5'),
          this.button('Needed remediation 4'),
          this.page.getByRole('searchbox', { name: 'Find work by title or ID' }),
          this.page.getByRole('combobox', { name: 'Status', exact: true }),
          this.button('Clear filters'),
          row,
        ]) {
          await control.scrollIntoViewIfNeeded();
          await expect(control).toBeInViewport({ ratio: 0.99 });
          await control.click({ trial: true });
        }
        expect(
          await this.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        ).toBe(true);
        await expect(toggle).toBeVisible();
        await this.shot(width + '-' + state);
        await toggle.click();
      }
    }
  }
}

// The journeys start with the expanded sidebar, which leaves the page the least room.
test.beforeEach(({ page }) =>
  page.addInitScript(() => {
    if (localStorage.getItem('devchain:sidebarExpanded') === null)
      localStorage.setItem('devchain:sidebarExpanded', 'true');
  }),
);

for (const [owner, name, id] of [
  ['Home', 'Orchard', 'p2'],
  ['VM', 'Harbor', 'p3'],
] as const) {
  test('Analytics ' + owner, async ({ page }, info) => {
    test.setTimeout(90000);
    page.setDefaultTimeout(7500);
    const reads = await installAnalytics(page);
    const ui = new AnalyticsJourney(page, info);
    const build = name + ' Build 1';
    const row = ui.button('Open history of ' + build);
    const usage = ui.button('Sessions and coverage');
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto('/chat');
    await ui.choose('Selected project', name);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Analytics', exact: true })
      .click();
    await ui.rows(2, name + ' Main 1');
    await expect(page.getByText('Usage by model')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /^Total cost and tokens/ })).toContainText(
      '$70 · 70K tokens',
    );
    await expect(ui.columns.first()).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Track', exact: true })).toHaveText('Main');
    await expect(page.getByText(name + '-observed')).toHaveCount(0);
    expect(reads.some((url) => url.pathname.endsWith('/usage'))).toBe(false);
    const first = reads.find((url) => url.pathname.endsWith('/spend'));
    expect(first?.searchParams.get('from')).toBe('2026-04-01T00:00:00.000Z');
    expect(first?.searchParams.get('to')).toBe('2026-05-01T00:00:00.000Z');
    await ui.shot('overview');
    await ui.choose('Period', /Last 90 days/);
    await ui.rows(3, name + ' Main 3');
    await expect(page.getByRole('button', { name: /^Week of/ }).nth(1)).toBeVisible();
    await ui.shot('period');
    await ui.choose('Track', 'Release');
    await ui.rows(5, build);
    await expect(page.getByRole('tab', { name: /^Total cost and tokens/ })).toContainText('$175');
    await expect(page).toHaveURL(/period=90d/);
    await expect(page).toHaveURL(new RegExp('tr=' + trackId));
    await ui.shot('track');
    const needed = ui.button('Needed remediation 4');
    await ui.enter(needed);
    await expect(ui.button('Clear filters')).toBeVisible();
    await expect(needed).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: /^Open history of/ })).toHaveCount(4);
    await expect(page.getByRole('cell').getByText(/· \d remediations?$/)).toHaveCount(4);
    await ui.shot('filtered');
    await ui.enter(row);
    await expect(ui.panel.getByText('Initial remediation', { exact: true })).toBeVisible();
    await expect(ui.panel.getByText('Follow-up remediation 1', { exact: true })).toBeVisible();
    await expect(ui.panel.getByText(/removed from Board/)).toBeVisible();
    await ui.button('Show evidence for Initial remediation').click();
    await expect(ui.panel.getByText('proof-1', { exact: true })).toBeVisible();
    await ui.shot('timeline');
    await ui.panel.getByRole('tab', { name: 'Task handoffs' }).click();
    await expect(ui.panel.getByText('Returned')).toBeVisible();
    await ui.shot('handoffs');
    await ui.panel.getByRole('tab', { name: 'Timeline' }).click();
    const saved = page.url();
    expect(new URL(saved).searchParams.get('filter')).toBe('needed-remediation');
    expect(new URL(saved).searchParams.get('phase')).toBe(rootId);
    await ui.panel.getByRole('link', { name: 'Correction 1' }).click();
    await expect(page).toHaveURL(/\/epics\/dddd/);
    await expect(page.getByText('Live correction record', { exact: true })).toBeVisible();
    await ui.shot('live');
    await page.goBack();
    await expect(page).toHaveURL(saved);
    await expect(ui.panel.getByText(build)).toBeVisible();
    await ui.shot('restored');
    await page.keyboard.press('Escape');
    await expect(row).toBeFocused();
    await ui.resize(row);
    await row.click();
    await ui.panel.getByRole('tab', { name: 'Usage' }).click();
    await expect(
      ui.panel.getByText('Latest code review decision: approved.', { exact: true }),
    ).toBeVisible();
    // The same amounts as the row of the list.
    const placed = ui.panel.getByRole('region', { name: 'Usage of this epic' });
    await expect(placed).toContainText(/Whole epic\$35.*Exact part\$20.*Corrections\$5/);
    await expect(placed.getByText(/^Estimated at list prices of .+ Not a bill\.$/)).toBeVisible();
    await expect(
      ui.panel.getByRole('region', { name: 'Sessions linked only to this phase' }),
    ).toBeVisible();
    await expect(ui.panel.getByRole('region', { name: 'Agent time on corrections' })).toContainText(
      /Original work45mCorrections20munknown for 1 deleted epic/,
    );
    const table = ui.panel.getByRole('table', { name: 'Usage by model' });
    const observed = table.getByRole('row', { name: new RegExp(name + '-observed') });
    await expect(observed).toContainText('not reported');
    await expect(observed).toContainText('$0.25');
    await expect(ui.panel.getByText('Former Coder')).toBeVisible();
    await expect(
      ui.panel.getByText('Configured: ' + name + '-configured', { exact: true }),
    ).toHaveCount(2);
    await expect(ui.panel.getByRole('region', { name: 'Shared sessions' })).toContainText(
      'Shared Coder',
    );
    await ui.shot('phase-usage');
    await page.keyboard.press('Escape');
    await expect(row).toBeFocused();
    await usage.click();
    await expect(
      ui.panel.getByText(
        'Fully priced: 50 of 51 sessions with usage. Not priced: unlisted-model (1 session).',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(ui.panel.getByRole('region', { name: 'Agent time on corrections' })).toContainText(
      /Original work3h 45mCorrections50munknown for 4 deleted epics.*time: 5 of 5\./,
    );
    await ui.shot('usage');
    await expect(ui.panel.getByLabel('Sessions by state')).toContainText(
      /Complete50Partial1Unavailable0In progress0Not linked to work1/,
    );
    await expect(
      ui.panel
        .getByRole('region', { name: 'Limits in this period' })
        .getByText(/The state before the run could not be read/),
    ).toBeVisible();
    await expect(
      ui.panel.getByRole('table', { name: 'Usage by model in this scope' }),
    ).toContainText(name + '-observed');
    await ui.shot('coverage');
    await ui.button('Load more').click();
    await expect(ui.panel.getByText('Agent 50', { exact: true })).toBeVisible();
    await ui.panel.getByText('Agent 50', { exact: true }).scrollIntoViewIfNeeded();
    await ui.shot('loaded');
    await page.keyboard.press('Escape');
    await expect(usage).toBeFocused();
    await ui.button('Clear filters').click();
    await ui.choose('Period', /Last 7 days/);
    await expect(ui.button('Show all time')).toBeVisible();
    await ui.shot('empty-period');
    await ui.button('Show all time').click();
    await ui.rows(5, build);
    await ui.choose('Track', 'Main');
    await ui.rows(3, name + ' Main 3');
    await page.goBack();
    await ui.rows(5, build);
    await needed.click();
    await expect(ui.button('Clear filters')).toBeVisible();
    const prefix = owner === 'VM' ? '/r/' + remoteId + '/api/analytics/' : '/api/analytics/';
    for (const url of reads) {
      expect(url.searchParams.get('projectId'), url.pathname).toBe(id);
      expect(url.pathname.startsWith(prefix), url.pathname).toBe(true);
      // The page no longer reads the older overview or the work list.
      expect(url.pathname).not.toMatch(/\/(overview|work)$/);
    }
    const paths = reads.map((url) => url.pathname);
    expect(paths).toEqual(
      expect.arrayContaining(
        ['spend', 'gates', 'work/' + rootId, 'work/' + rootId + '/usage', 'usage'].map(
          (s) => prefix + s,
        ),
      ),
    );
    await ui.choose('Selected project', 'Control');
    await ui.rows(1, 'Control Main 1');
    await expect(page.getByText(new RegExp(name + ' (Build|Main)'))).toHaveCount(0);
    await expect(page.getByText(new RegExp(name + '-(observed|configured)'))).toHaveCount(0);
    await expect(ui.panel).toHaveCount(0);
    await expect(ui.button('Clear filters')).toHaveCount(0);
    await expect(page).not.toHaveURL(/filter=|phase=/);
    await ui.shot('switched');
    await usage.click();
    await expect(
      ui.panel.getByRole('table', { name: 'Usage by model in this scope' }),
    ).toContainText('Control-observed');
    await expect(ui.panel).not.toContainText(name + '-observed');
    await expect(ui.panel.getByRole('region', { name: 'Agent time on corrections' })).toContainText(
      /Original work45mCorrectionsno time recorded.*time: 1 of 1\./,
    );
    await page.keyboard.press('Escape');
    await expect(usage).toBeFocused();
    await ui.choose('Selected project', 'Blank');
    await expect(page.getByText('No activity recorded yet')).toBeVisible();
    await ui.shot('empty');
    await ui.choose('Selected project', 'Offline');
    await expect(page.getByTestId('remote-unavailable-banner')).toBeVisible();
    await expect(page.getByRole('tab', { name: /^Total cost and tokens/ })).toHaveCount(0);
    await expect(page.getByText(/Control Main/)).toHaveCount(0);
    await ui.shot('offline');
  });
}

for (const [owner, name, id] of [
  ['Home', 'Orchard', 'p2'],
  ['VM', 'Harbor', 'p3'],
] as const) {
  test('Analytics reviews and findings ' + owner, async ({ page }, info) => {
    test.setTimeout(60000);
    page.setDefaultTimeout(7500);
    const reads = await installAnalytics(page);
    const ui = new AnalyticsJourney(page, info);
    const build = name + ' Build 1';
    const drawer = page.getByRole('dialog', { name: 'Reviews', exact: true });
    const history = page.getByRole('dialog', { name: 'Phase history', exact: true });
    const row = (section: Locator, label: string) =>
      section.getByRole('button', { name: new RegExp('^' + label) });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto('/chat');
    await ui.choose('Selected project', name);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Analytics', exact: true })
      .click();
    await ui.rows(2, name + ' Main 1');
    await expect(ui.reviews).toHaveText('Reviews: Not recorded');
    await ui.choose('Track', 'Release');
    await ui.rows(5, build);
    await expect(ui.reviews).toHaveText('Reviews: 2 decisions recorded · first-pass 0 of 1 phase');

    await ui.enter(ui.reviews);
    const final = drawer.getByRole('region', { name: 'Final review' });
    const findings = drawer.getByRole('region', { name: 'Findings' });
    const corrections = drawer.getByRole('region', { name: 'Correction rounds' });
    await expect(row(final, 'Decisions')).toContainText('2 / 2 requests');
    await expect(row(findings, 'Findings recorded')).toContainText('2');
    for (const [label, value] of [
      ['Critical', '1 / 2 findings'],
      ['Defect', '1 / 2 findings'],
      ['Fixed', '2 / 2 findings'],
      ['Changes requested with findings', '1 / 1 decisions'],
    ])
      await expect(row(findings, label)).toContainText(value);
    // A zero count is recorded, and has no phase to open.
    await expect(findings.getByRole('listitem').filter({ hasText: /^Open/ })).toContainText(
      '0 / 2 findings',
    );
    await expect(row(findings, 'Open')).toHaveCount(0);
    await expect(row(corrections, 'Changes requested')).toContainText('1 / 2 decisions');
    await expect(row(corrections, 'Remediation epic')).toContainText('1 / 1 decisions');
    await ui.shot('reviews');

    // A phase opens in its own panel. Escape returns to the same row of the drawer.
    const firstPass = row(final, 'First-pass approvals');
    await expect(firstPass).toContainText('0 / 1 phases');
    await firstPass.click();
    await expect(final).toContainText(build + ' · returned at first review');
    const phase = final.getByRole('button', { name: 'Open phase ' + build });
    await ui.enter(phase);
    await expect(page).toHaveURL(new RegExp('phase=' + rootId));
    await expect(drawer).toHaveCount(0);
    const reviews = history.getByRole('region', { name: 'Reviews' });
    await expect(reviews).toContainText(
      '2 rounds · returned at first review · 2d from first return to approval',
    );
    const first = reviews.getByRole('group', { name: 'Final review ' + returnedRef });
    await expect(first).toContainText('By Robin · Round 1 · Correction: remediation epic');
    const second = reviews.getByRole('group', { name: 'Final review ' + approvedRef });
    await expect(second).toContainText('Approved');
    const finding = (ref: string) => first.getByRole('listitem').filter({ hasText: ref }).last();
    await expect(first.getByText('C1', { exact: true })).toHaveCount(0);
    await ui.enter(first.getByRole('button', { name: 'Findings (2) of round 1' }));
    await expect(finding('C1')).toHaveText(/^Critical\s*C1\s*Fixed$/);
    await expect(finding('D1')).toHaveText(/^Defect\s*D1\s*Fixed$/);
    await ui.shot('phase-findings');
    // The original task and one task for each of the three remediations.
    await expect(
      history.getByRole('list', { name: 'Timeline' }).getByRole('listitem').first(),
    ).toContainText('4 tasks');
    await page.keyboard.press('Escape');
    await expect(history).toHaveCount(0);
    await expect(page).not.toHaveURL(/phase=/);
    await expect(phase).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(ui.reviews).toBeFocused();

    // All tracks holds the same reviews and opens the same phase.
    await ui.choose('Track', 'All tracks');
    await ui.rows(7, build);
    await expect(ui.reviews).toHaveText('Reviews: 2 decisions recorded · first-pass 0 of 1 phase');
    await ui.reviews.click();
    await firstPass.click();
    await phase.click();
    await expect(page).toHaveURL(new RegExp('tr=all.*phase=' + rootId));
    await expect(history.getByRole('heading', { name: build })).toBeVisible();
    await expect(first).toContainText('Changes requested');
    await expect(second).toContainText('Approved');
    await page.keyboard.press('Escape');
    // The drawer takes Escape again only a moment after the panel is gone and its row has focus.
    await expect(history).toHaveCount(0);
    await expect(phase).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(ui.reviews).toBeFocused();
    await ui.choose('Track', 'Release');
    await ui.rows(5, build);

    // Another scope never shows the reviews of this one.
    await ui.choose('Period', /Last 7 days/);
    await expect(ui.button('Show all time')).toBeVisible();
    await expect(ui.reviews).toHaveText('Reviews: Not recorded');
    await ui.reviews.click();
    await expect(drawer.getByText('No reviews in this period', { exact: true })).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Close reviews' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(drawer).toHaveCount(0);
    await expect(ui.reviews).toBeFocused();
    const prefix = owner === 'VM' ? '/r/' + remoteId + '/api/analytics/' : '/api/analytics/';
    expect(reads.map((url) => url.pathname)).toContain(prefix + 'gates');
    for (const url of reads) {
      expect(url.searchParams.get('projectId'), url.pathname).toBe(id);
      expect(url.pathname.startsWith(prefix), url.pathname).toBe(true);
    }
    await ui.choose('Selected project', 'Control');
    await ui.rows(1, 'Control Main 1');
    await expect(ui.reviews).toHaveText('Reviews: Not recorded');
  });
}

for (const [owner, name, id] of [
  ['Home', 'Orchard', 'p2'],
  ['VM', 'Harbor', 'p3'],
] as const) {
  test('Analytics spend of a day and of picked epics ' + owner, async ({ page }, info) => {
    test.setTimeout(60000);
    page.setDefaultTimeout(7500);
    const reads = await installAnalytics(page);
    const ui = new AnalyticsJourney(page, info);
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto('/chat');
    await ui.choose('Selected project', name);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Analytics', exact: true })
      .click();
    await ui.choose('Track', 'Release');
    await ui.rows(5, name + ' Build 1');
    await expect(page.getByRole('tab', { name: /^Total cost and tokens/ })).toContainText(
      '$175 · 175K tokens',
    );

    const day = page.getByRole('button', { name: /^April 18: \$70,/ });
    await day.click();
    await expect(day).toHaveAttribute('aria-pressed', 'true');
    const history = page.getByRole('button', { name: /^Open history of/ });
    await expect(history).toHaveCount(2);

    const totals = page.getByRole('complementary', { name: 'Totals' });
    for (const number of [1, 2])
      await page
        .getByRole('checkbox', { name: 'Add ' + name + ' Build ' + number + ' to the total' })
        .check();
    await expect(totals.getByRole('heading', { name: '2 epics selected' })).toBeVisible();
    await expect(totals.getByTestId('spend-total')).toHaveText('$70');
    const claude = totals.getByRole('list', { name: 'Models of Claude' });
    const codex = totals.getByRole('list', { name: 'Models of Codex' });
    await expect(totals).toContainText(/Claude 71%\$50/);
    await expect(totals).toContainText(/Codex 29%\$20/);
    await expect(claude).toContainText(name + '-planner$50');

    await totals.getByRole('button', { name: /^Building/ }).click();
    await expect(totals.getByRole('heading', { name: 'Models used for building' })).toBeVisible();
    await expect(codex).toContainText(name + '-coder$20');
    await expect(claude).toHaveCount(0);
    await ui.shot('selection');

    const filtered = page.url();
    expect(new URL(filtered).searchParams.get('filter')).toBe('day:2026-04-18');
    await ui.button('Open history of ' + name + ' Build 1').click();
    await expect(ui.panel.getByRole('heading', { name: name + ' Build 1' })).toBeVisible();
    await page.goBack();
    await expect(ui.panel).toHaveCount(0);
    await expect(page).toHaveURL(filtered);
    await expect(day).toHaveAttribute('aria-pressed', 'true');
    await expect(history).toHaveCount(2);
    await ui.shot('back');
    const prefix = owner === 'VM' ? '/r/' + remoteId + '/api/analytics/' : '/api/analytics/';
    for (const url of reads) {
      expect(url.searchParams.get('projectId'), url.pathname).toBe(id);
      expect(url.pathname.startsWith(prefix), url.pathname).toBe(true);
    }
  });
}

// The dates and the column amounts are text that the chart thins out to fit.
/** The shown texts of one row of the chart, and the neighbours that run into each other. */
function chartTexts(page: Page, row: 'date' | 'amount') {
  return page.evaluate((kind) => {
    const columns = [...document.querySelectorAll('button[aria-label$="with remediation"]')];
    const rects = columns.flatMap((column) => {
      const node =
        kind === 'date' ? column.lastElementChild : column.firstElementChild?.firstElementChild;
      if (!node?.textContent) return [];
      const text = document.createRange();
      text.selectNodeContents(node);
      return [{ text: node.textContent, box: text.getBoundingClientRect() }];
    });
    const scroller = columns[0]?.closest('.overflow-x-auto')?.getBoundingClientRect();
    return {
      count: rects.length,
      overlapping: rects.filter((r, i) => i && r.box.left < rects[i - 1].box.right),
      clipped: rects.filter(
        (r) => !scroller || r.box.left < scroller.left || r.box.right > scroller.right,
      ),
    };
  }, row);
}

async function openLedger(
  page: Page,
  ui: AnalyticsJourney,
  { ledger = ledgerRoots(), clock = false } = {},
) {
  const reads = await installAnalytics(page, ledger);
  // A controlled clock lets a test pass the cache lifetime of the page.
  if (clock) await page.clock.install({ time: now });
  await page.setViewportSize({ width: 1280, height: 940 });
  await page.goto('/chat');
  await ui.choose('Selected project', 'Ledger');
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Analytics', exact: true })
    .click();
  await expect(ui.button('Collapse sidebar')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Open history of/ })).toHaveCount(10);
  return reads;
}

test('Analytics keeps every chart date readable at 1280 px with the sidebar expanded', async ({
  page,
}, info) => {
  page.setDefaultTimeout(7500);
  const ui = new AnalyticsJourney(page, info);
  await openLedger(page, ui);
  const readable = async () => {
    for (const row of ['date', 'amount'] as const) {
      const texts = await chartTexts(page, row);
      expect(texts.count, row).toBeGreaterThanOrEqual(4);
      expect(texts.overlapping, row).toEqual([]);
      expect(texts.clipped, row).toEqual([]);
    }
  };
  await expect(ui.columns).toHaveCount(30);
  await readable();
  await ui.shot('chart-daily-1280');
  await ui.choose('Period', /Last 90 days/);
  await expect(page.getByRole('button', { name: /^Week of/ }).nth(3)).toBeVisible();
  await readable();
});

test('Analytics keeps every hover box of the quick view on the page', async ({ page }, info) => {
  page.setDefaultTimeout(7500);
  const ui = new AnalyticsJourney(page, info);
  await openLedger(page, ui);
  const box = page.locator('[data-radix-popper-content-wrapper]');
  const opensOnPage = async (mark: Locator) => {
    await mark.focus();
    await expect(box).toBeInViewport({ ratio: 0.99 });
    await mark.blur();
    await expect(box).toHaveCount(0);
  };
  for (const state of ['expanded', 'collapsed']) {
    await page.getByRole('tab', { name: /^Total cost and tokens/ }).click();
    await opensOnPage(ui.columns.first());
    await opensOnPage(ui.columns.last());
    await page.getByRole('tab', { name: /^Remediation/ }).click();
    const groups = page.getByRole('button', { name: /^(No|Needed) remediation.*average/ });
    await expect(groups).not.toHaveCount(0);
    for (const group of await groups.all()) await opensOnPage(group);
    await groups.last().focus();
    await ui.shot('remediation-box-' + state);
    await groups.last().blur();
    if (state === 'expanded') await ui.button('Collapse sidebar').click();
  }
});

test('Analytics restores the list, its search and focus after Back, until a project change', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const ui = new AnalyticsJourney(page, info);
  const history = page.getByRole('button', { name: /^Open history of/ });
  const search = page.getByRole('searchbox', { name: 'Find work by title or ID' });
  const live = ui.panel.getByRole('link', { name: 'Correction 1' });
  async function returnTo(row: Locator) {
    await row.click();
    const saved = page.url();
    await live.click();
    await expect(page.getByText('Live correction record', { exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(saved);
    await expect(live).toBeVisible();
    // The restored dialog takes keyboard focus after it is visible. Escape before that can miss it.
    await expect(ui.panel.getByRole('button', { name: 'Close phase history' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(ui.panel).toHaveCount(0);
    await expect(row).toBeFocused();
  }
  await openLedger(page, ui);

  await ui.button('Show all 60').click();
  await expect(history).toHaveCount(60);
  await ui.choose('Status', 'In progress');
  await expect(ui.button('All 60')).toBeVisible();
  const needed = ui.button('Needed remediation 40');
  await needed.click();
  await search.fill('Main 57');
  // The list filters at once; the address gets the text a moment later, and Back reads the address.
  await expect(page).toHaveURL(/q=Main\+57/);
  await expect(history).toHaveCount(1);
  await returnTo(ui.button('Open history of Ledger Main 57'));
  await expect(search).toHaveValue('Main 57');
  await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveText(
    'In progress',
  );
  await expect(ui.button('Needed remediation 1')).toHaveAttribute('aria-pressed', 'true');
  await expect(history).toHaveCount(1);
  await ui.shot('restored-after-search');

  await ui.choose('Selected project', 'Control');
  await ui.rows(1, 'Control Main 1');
  await expect(search).toHaveValue('');
  await expect(ui.button('Clear filters')).toHaveCount(0);
  await expect(page).not.toHaveURL(/filter=|phase=|q=/);
  await expect(page.getByText(/Ledger Main/)).toHaveCount(0);
  await ui.choose('Selected project', 'Ledger');
  await expect(history).toHaveCount(10);
  await expect(search).toHaveValue('');
});

test('Analytics restores the filtered list after Back when the cache has expired', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const ui = new AnalyticsJourney(page, info);
  const history = page.getByRole('button', { name: /^Open history of/ });
  const row = ui.button('Open history of Ledger Main 3');
  const live = ui.panel.getByRole('link', { name: 'Correction 1' });
  await openLedger(page, ui, { clock: true });
  await ui.button('Needed remediation 40').click();
  await row.click();
  const saved = page.url();
  await live.click();
  await expect(page.getByText('Live correction record', { exact: true })).toBeVisible();
  // Past the 5 minute life of an inactive query in the cache.
  await page.clock.fastForward('05:10');
  const reloads: Request[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/analytics/spend')) reloads.push(request);
  });
  await page.goBack();
  await expect(page).toHaveURL(saved);
  await expect(live).toBeVisible();
  await expect(ui.panel.getByRole('button', { name: 'Close phase history' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(ui.panel).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(history).toHaveCount(10);
  // A development build of React mounts the page twice and cancels the reads of the first mount.
  // A cancelled read loads nothing. Every other read counts, also one that has no answer yet.
  const loaded = reloads.filter((request) => request.failure()?.errorText !== 'net::ERR_ABORTED');
  expect(loaded).toHaveLength(1);
  expect((await loaded[0].response())?.status()).toBe(200);
  await ui.shot('restored-after-expiry');
});

test('Analytics keeps a remediation draft through a roster check and leaves a removed track', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const reads = await installAnalytics(page);
  const ui = new AnalyticsJourney(page, info);
  let roster: 'listed' | 'held' | 'removed' = 'listed';
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let rosterReads = 0;
  await page.route('**/api/tracks?*', async (route) => {
    rosterReads++;
    if (roster === 'held') await held;
    if (roster === 'removed') return route.fulfill({ json: { items: [], total: 0 } });
    return route.fallback();
  });
  await page.route('**/api/analytics/**', (route) =>
    roster === 'removed' && new URL(route.request().url()).searchParams.get('track') === trackId
      ? route.fulfill({
          status: 400,
          json: { statusCode: 400, message: 'Track does not belong to this project.' },
        })
      : route.fallback(),
  );
  const build = 'Orchard Build 1';
  const root = {
    id: rootId,
    projectId: 'p2',
    title: build,
    kind: 'phase',
    parentId: null,
    trackId,
    statusId: 's1',
    version: 1,
    tags: [],
  };
  await page.route(/\/api\/epics\/cccc[\da-f-]+$/, (route) => route.fulfill({ json: root }));
  await page.route('**/api/epics?*', (route) =>
    route.fulfill({ json: { items: [root], total: 1, limit: 1000, offset: 0 } }),
  );
  const rejected = () => reads.filter((url) => url.searchParams.get('track') === trackId).length;

  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto('/chat');
  await ui.choose('Selected project', 'Orchard');
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Analytics', exact: true })
    .click();
  await ui.rows(2, 'Orchard Main 1');
  await ui.choose('Track', 'Release');
  await ui.rows(5, build);
  await ui.button('Open history of ' + build).click();

  roster = 'held';
  const checks = rosterReads;
  await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
  const form = page.getByRole('dialog', { name: 'Create Epic' });
  const source = form.getByRole('combobox', { name: 'Original phase (required)' });
  await expect(form).toBeVisible();
  await form.getByLabel('Title *').fill('Fix the package check');
  await expect.poll(() => rosterReads).toBeGreaterThan(checks);
  await expect(source).toHaveText(build);
  await ui.shot('draft-during-roster-check');
  roster = 'listed';
  release();
  await expect(form.getByLabel('Title *')).toHaveValue('Fix the package check');
  await expect(source).toHaveText(build);
  await expect(form.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await page.keyboard.press('Escape');
  await expect(ui.panel).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Track', exact: true })).toHaveText('Release');

  roster = 'removed';
  const before = rosterReads;
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('combobox', { name: 'Track', exact: true })).toHaveText('Main');
  await expect(page).toHaveURL(/tr=main/);
  await ui.rows(2, 'Orchard Main 1');
  expect(await page.evaluate(() => sessionStorage.getItem('chat-track:p2'))).toBe('main');
  expect(rosterReads - before).toBe(1);
  await ui.shot('removed-track-fallback');
  const settled = rejected();
  const spends = reads.filter((url) => url.pathname.endsWith('/spend')).length;
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect
    .poll(() => reads.filter((url) => url.pathname.endsWith('/spend')).length)
    .toBeGreaterThan(spends);
  await ui.rows(2, 'Orchard Main 1');
  expect(rejected()).toBe(settled);
  expect(rosterReads - before).toBe(1);
});

test('Analytics keeps an open draft through a reconnect and moves it to Main when its track is removed', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const reads = await installAnalytics(page);
  const ui = new AnalyticsJourney(page, info);
  let removed = false;
  let checking: Promise<void> | undefined;
  let projectReads = 0;
  await page.route('**/api/projects?*', async (route) => {
    projectReads++;
    await checking;
    return route.fallback();
  });
  await page.route('**/api/tracks?*', (route) =>
    removed ? route.fulfill({ json: { items: [], total: 0 } }) : route.fallback(),
  );
  const build = 'Orchard Build 1';
  await page.route('**/api/analytics/**', (route) => {
    const url = new URL(route.request().url());
    if (removed && url.searchParams.get('track') === trackId)
      return route.fulfill({
        status: 400,
        json: { statusCode: 400, message: 'Track does not belong to this project.' },
      });
    if (removed && url.pathname.endsWith('/work/' + rootId))
      return route.fulfill({ json: buildDetail('Orchard', null) });
    return route.fallback();
  });
  // The removal moves the live phase to Main.
  const root = () => ({
    id: rootId,
    projectId: 'p2',
    title: build,
    kind: 'phase',
    parentId: null,
    trackId: removed ? null : trackId,
    statusId: 's1',
    version: removed ? 2 : 1,
    tags: [],
  });
  await page.route(/\/api\/epics\/cccc[\da-f-]+$/, (route) => route.fulfill({ json: root() }));
  await page.route('**/api/epics?*', (route) => {
    const track = new URL(route.request().url()).searchParams.get('track');
    const items = (track === 'main') === removed ? [root()] : [];
    return route.fulfill({ json: { items, total: items.length, limit: 1000, offset: 0 } });
  });
  const posts: { trackId?: string; relation?: { relatedEpicId: string } }[] = [];
  await page.route(/\/api\/epics$/, (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(route.request().postDataJSON());
    return route.fulfill({
      status: 201,
      json: { ...root(), id: 'eeee0000-0000-4000-8000-000000000001' },
    });
  });

  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto('/chat');
  await ui.choose('Selected project', 'Orchard');
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Analytics', exact: true })
    .click();
  await ui.rows(2, 'Orchard Main 1');
  await ui.choose('Track', 'Release');
  await ui.rows(5, build);
  await ui.button('Open history of ' + build).click();
  await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
  const form = page.getByRole('dialog', { name: 'Create Epic' });
  const source = form.getByRole('combobox', { name: 'Original phase (required)' });
  const create = form.getByRole('button', { name: 'Create', exact: true });
  await expect(source).toHaveText(build);
  await form.getByLabel('Title *').fill('Fix the package check');
  await form.getByLabel('Description').fill('Steps to repeat');
  const textKept = async () => {
    await expect(form.getByLabel('Title *')).toHaveValue('Fix the package check');
    await expect(form.getByLabel('Description')).toHaveValue('Steps to repeat');
  };

  let answer!: () => void;
  checking = new Promise((resolve) => (answer = resolve));
  const before = projectReads;
  const readsBefore = reads.length;
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await expect.poll(() => projectReads).toBeGreaterThan(before);
  await expect(form.getByText('Checking project…')).toBeVisible();
  await expect(create).toBeDisabled();
  await textKept();
  await ui.shot('draft-during-project-check');
  answer();
  checking = undefined;
  await expect(create).toBeEnabled();
  await expect(source).toHaveText(build);
  await textKept();
  for (const url of reads.slice(readsBefore)) expect(url.searchParams.get('projectId')).toBe('p2');

  removed = true;
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(
    form.getByText(
      'The track of this draft was removed. The draft now targets Main. Choose the source again.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/tr=main/);
  await expect(source).toHaveText('Choose a phase or general epic');
  await expect(create).toBeDisabled();
  await textKept();
  await ui.shot('draft-moved-to-main');
  await source.click();
  await page.getByRole('option', { name: build }).click();
  await expect(create).toBeEnabled();
  await create.click();
  await expect(form).toHaveCount(0);
  expect(posts).toHaveLength(1);
  expect(posts[0].trackId).toBeUndefined();
  expect(posts[0].relation?.relatedEpicId).toBe(rootId);
});

const SETUPS = {
  'a Home project on Main': { project: 'Orchard', id: 'p2', track: 'Main', named: false },
  'a Home project on a named track from All tracks': {
    project: 'Orchard',
    id: 'p2',
    track: 'All tracks',
    named: true,
  },
  'a VM-owned project': { project: 'Harbor', id: 'p3', track: 'Main', named: false },
} as const;
type Setup = keyof typeof SETUPS;
const MOVED =
  'The track of this draft was removed. The draft now targets Main. Choose the source again.';

// The draft lives above the remote gate and the page, so only the mounted shell shows what an
// outage, a check or a missed track event leaves of it.
for (const [setup, event] of [
  ['a VM-owned project', 'one unavailable health poll'],
  ['a Home project on a named track from All tracks', 'a removal of its track without the event'],
  ...(Object.keys(SETUPS) as Setup[]).flatMap((setup) =>
    ['a failed project check', 'Cancel', 'a confirmed project change'].map(
      (event) => [setup, event] as const,
    ),
  ),
] as const) {
  test('Analytics remediation draft of ' + setup + ' on ' + event, async ({ page }, info) => {
    test.setTimeout(60000);
    page.setDefaultTimeout(7500);
    const { project, id, track, named } = SETUPS[setup];
    const reads = await installAnalytics(page);
    if (event === 'one unavailable health poll') await page.clock.install({ time: now });
    const ui = new AnalyticsJourney(page, info);
    let online = true;
    let failing = false;
    let gone = false;
    let removed = false;
    let projectReads = 0;
    let rosterReads = 0;
    const sent: { url: string; method: string; body: string }[] = [];
    page.on('request', (req) =>
      sent.push({ url: req.url(), method: req.method(), body: req.postData() ?? '' }),
    );
    await page.route('**/api/remotes', (route) =>
      route.fulfill({
        json: { items: [{ id: remoteId, name: 'Builder', online, versionMatches: true }] },
      }),
    );
    await page.route('**/api/projects?*', (route) => {
      projectReads++;
      if (failing)
        return route.fulfill({
          status: 503,
          json: { statusCode: 503, message: 'Service unavailable' },
        });
      const items = projects.filter((row) => !gone || row.id !== id);
      return route.fulfill({ json: { items, total: items.length } });
    });
    await page.route('**/api/tracks?*', (route) => {
      rosterReads++;
      return removed ? route.fulfill({ json: { items: [], total: 0 } }) : route.fallback();
    });
    const title = named ? 'Orchard Build 1' : project + ' Main 1';
    const phaseId = named ? rootId : mainRootId;
    const destination = () => (named && !removed ? trackId : null);
    // The history on All tracks follows the track of the phase.
    await page.route('**/api/analytics/work/*', (route) =>
      named && new URL(route.request().url()).pathname.endsWith(rootId)
        ? route.fulfill({ json: buildDetail(project, destination()) })
        : route.fallback(),
    );
    const root = () => ({
      id: phaseId,
      projectId: id,
      title,
      kind: 'phase',
      parentId: null,
      trackId: destination(),
      statusId: 's1',
      version: removed ? 2 : 1,
      tags: [],
    });
    await page.route(/\/api\/epics\/cccc[\da-f-]+$/, (route) => route.fulfill({ json: root() }));
    await page.route('**/api/epics?*', (route) => {
      const listed = new URL(route.request().url()).searchParams.get('track') ?? 'main';
      const items = listed === (destination() ?? 'main') ? [root()] : [];
      return route.fulfill({ json: { items, total: items.length, limit: 1000, offset: 0 } });
    });
    const posts: { url: string; trackId?: string; relation?: { relatedEpicId: string } }[] = [];
    await page.route(/\/api\/epics$/, (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts.push({ url: route.request().url(), ...route.request().postDataJSON() });
      return route.fulfill({
        status: 201,
        json: { ...root(), id: 'eeee0000-0000-4000-8000-000000000001' },
      });
    });

    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto('/chat');
    await ui.choose('Selected project', project);
    const analytics = page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Analytics', exact: true });
    await analytics.click();
    await ui.rows(2, project + ' Main 1');
    if (track !== 'Main') {
      await ui.choose('Track', track);
      await expect(page).toHaveURL(/tr=all/);
    }
    await ui.button('Open history of ' + title).click();
    await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
    const form = page.getByRole('dialog', { name: 'Create Epic' });
    const source = form.getByRole('combobox', { name: 'Original phase (required)' });
    const create = form.getByRole('button', { name: 'Create', exact: true });
    await expect(source).toHaveText(title);
    await form.getByLabel('Title *').fill('Fix the package check');
    await form.getByLabel('Description').fill('Steps to repeat');
    const textKept = async () => {
      await expect(form.getByLabel('Title *')).toHaveValue('Fix the package check');
      await expect(form.getByLabel('Description')).toHaveValue('Steps to repeat');
    };
    const leaks = async () => {
      const stored = await page.evaluate(() =>
        JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state]),
      );
      return [stored, page.url(), ...sent.filter((r) => r.method !== 'POST').map((r) => r.url)]
        .concat(
          sent
            .filter((r) => r.method === 'POST' && !/\/api\/epics$/.test(r.url))
            .map((r) => r.body),
        )
        .filter((text) => /Fix the package check|Steps to repeat/.test(text));
    };
    const reconnect = async () => {
      await page.context().setOffline(true);
      await page.context().setOffline(false);
    };

    if (event === 'Cancel') {
      await form.getByRole('button', { name: 'Cancel' }).click();
      await expect(form).toHaveCount(0);
      await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
      await expect(form.getByLabel('Title *')).toHaveValue('');
      await expect(form.getByLabel('Description')).toHaveValue('');
      expect(posts).toEqual([]);
      expect(await leaks()).toEqual([]);
      return;
    }
    if (event === 'a confirmed project change') {
      // A projects read without the selected project confirms that it is gone.
      gone = true;
      await reconnect();
      await expect(form).toHaveCount(0);
      await ui.rows(1, 'Control Main 1');
      await expect(page).not.toHaveURL(/phase=/);
      gone = false;
      await reconnect();
      await ui.choose('Selected project', project);
      await ui.rows(2, project + ' Main 1');
      await expect(form).toHaveCount(0);
      await ui.shot('project-change');
      expect(posts).toEqual([]);
      expect(await leaks()).toEqual([]);
      return;
    }

    if (event === 'one unavailable health poll') {
      online = false;
      await page.clock.fastForward('00:31');
      await expect(page.getByTestId('remote-unavailable-banner')).toBeVisible();
      await expect(form).toHaveCount(0);
      await ui.shot('draft-vm-unavailable');
      online = true;
      await page.clock.fastForward('00:31');
      await expect(form).toBeVisible();
      await expect(page.getByTestId('remote-unavailable-banner')).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp('phase=' + phaseId));
      await textKept();
      await ui.shot('draft-vm-available');
    } else if (event === 'a removal of its track without the event') {
      removed = true;
      const before = rosterReads;
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      await expect(form.getByText(MOVED)).toBeVisible();
      await expect(form.getByText('Destination track').locator('..')).toHaveText(/Main$/);
      await expect(source).toHaveText('Choose a phase or general epic');
      await expect(create).toBeDisabled();
      await textKept();
      await expect(page).toHaveURL(/tr=all/);
      expect(rosterReads - before).toBe(1);
      await ui.shot('all-tracks-draft-moved');
      await source.click();
      await page.getByRole('option', { name: title }).click();
    } else {
      failing = true;
      const before = projectReads;
      await reconnect();
      await expect(form.getByText('Could not verify this project.')).toBeVisible();
      // The read and its retry both fail.
      await expect.poll(() => projectReads - before).toBe(2);
      await expect(create).toBeDisabled();
      await textKept();
      expect(posts).toEqual([]);
      await ui.shot('draft-failed-check');
      failing = false;
      await form.getByRole('button', { name: 'Retry' }).click();
    }

    await expect(create).toBeEnabled();
    await textKept();
    expect(posts).toEqual([]);
    expect(await leaks()).toEqual([]);
    for (const url of reads) expect(url.searchParams.get('projectId')).toBe(id);
    await create.click();
    await expect(form).toHaveCount(0);
    expect(posts).toHaveLength(1);
    expect(posts[0].trackId).toBe(destination() ?? undefined);
    expect(posts[0].relation?.relatedEpicId).toBe(phaseId);
    expect(new URL(posts[0].url).pathname.startsWith('/r/' + remoteId + '/')).toBe(id === 'p3');
  });
}

test('Analytics keeps a phase panel usable through a failed project check', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  await installAnalytics(page);
  const ui = new AnalyticsJourney(page, info);
  let failing = false;
  let projectReads = 0;
  await page.route('**/api/projects?*', (route) => {
    projectReads++;
    return failing
      ? route.fulfill({ status: 503, json: { statusCode: 503, message: 'Service unavailable' } })
      : route.fallback();
  });
  const row = ui.button('Open history of Orchard Main 1');
  const phaseUrl = new RegExp('phase=' + mainRootId);
  const failCheck = async () => {
    await expect(ui.panel.getByRole('tab', { name: 'Timeline' })).toBeVisible();
    failing = true;
    const before = projectReads;
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await expect(ui.panel.getByText('Could not verify this project.')).toBeVisible();
    await expect.poll(() => projectReads - before).toBe(2);
    failing = false;
  };
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto('/chat');
  await ui.choose('Selected project', 'Orchard');
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Analytics', exact: true })
    .click();
  await ui.rows(2, 'Orchard Main 1');

  await row.click();
  await failCheck();
  await ui.shot('panel-failed-check');
  await ui.panel.getByRole('button', { name: 'Retry' }).click();
  await expect(ui.panel.getByText('Could not verify this project.')).toHaveCount(0);
  await expect(ui.panel).toBeVisible();
  await expect(page).toHaveURL(phaseUrl);
  await page.keyboard.press('Escape');
  await expect(ui.panel).toHaveCount(0);
  await expect(page).not.toHaveURL(phaseUrl);

  for (const close of ['Escape', 'Close'] as const) {
    await row.click();
    await expect(page).toHaveURL(phaseUrl);
    await failCheck();
    if (close === 'Escape') await page.keyboard.press('Escape');
    else await ui.panel.getByRole('button', { name: 'Close phase history' }).click();
    await expect(ui.panel).toHaveCount(0);
    await expect(page).toHaveURL(phaseUrl);
    // The header offers its own Retry of the projects read.
    await page
      .getByText('Failed to load projects')
      .locator('..')
      .getByRole('button', { name: 'Retry' })
      .click();
    await expect(page).not.toHaveURL(phaseUrl);
    await expect(ui.panel).toHaveCount(0);
  }
});

// The save of a draft: one create per draft, sent only when it is confirmed, never resumed.
async function openSaveDraft(page: Page, info: TestInfo, { vm = false }: { vm?: boolean } = {}) {
  const [project, id] = vm ? ['Harbor', 'p3'] : ['Orchard', 'p2'];
  await installAnalytics(page);
  if (vm) await page.clock.install({ time: now });
  const ui = new AnalyticsJourney(page, info);
  const state = {
    online: true,
    check: undefined as Promise<void> | undefined,
    answer: undefined as Promise<'ok' | 'refuse' | 'lose'> | undefined,
  };
  const posts: { url: string; title: string }[] = [];
  await page.route('**/api/remotes', (route) =>
    route.fulfill({
      json: {
        items: [{ id: remoteId, name: 'Builder', online: state.online, versionMatches: true }],
      },
    }),
  );
  await page.route('**/api/projects?*', async (route) => {
    await state.check;
    return route.fallback();
  });
  const title = project + ' Main 1';
  const root = {
    id: mainRootId,
    projectId: id,
    title,
    kind: 'phase',
    parentId: null,
    trackId: null,
    statusId: 's1',
    version: 1,
    tags: [],
  };
  await page.route(/\/api\/epics\/cccc[\da-f-]+$/, (route) => route.fulfill({ json: root }));
  await page.route('**/api/epics?*', (route) =>
    route.fulfill({ json: { items: [root], total: 1, limit: 1000, offset: 0 } }),
  );
  // The create commits on receipt; only its answer waits.
  await page.route(/\/api\/epics$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push({ url: route.request().url(), title: route.request().postDataJSON().title });
    const answer = await (state.answer ?? 'ok');
    if (answer === 'lose') return route.abort('failed');
    if (answer === 'refuse')
      return route.fulfill({
        status: 400,
        json: { statusCode: 400, message: 'Related Epic not found' },
      });
    return route.fulfill({
      status: 201,
      json: { ...root, id: 'eeee0000-0000-4000-8000-000000000001', kind: 'remediation' },
    });
  });
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto('/chat');
  await ui.choose('Selected project', project);
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Analytics', exact: true })
    .click();
  await ui.rows(2, title);
  await ui.button('Open history of ' + title).click();
  await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
  const form = page.getByRole('dialog', { name: 'Create Epic' });
  const create = form.getByRole('button', { name: 'Create', exact: true });
  await expect(form.getByRole('combobox', { name: 'Original phase (required)' })).toHaveText(title);
  await form.getByLabel('Title *').fill('Fix the package check');
  await form.getByLabel('Description').fill('Steps to repeat');
  await expect(create).toBeEnabled();
  const textKept = async () => {
    await expect(form.getByLabel('Title *')).toHaveValue('Fix the package check');
    await expect(form.getByLabel('Description')).toHaveValue('Steps to repeat');
  };
  const hold = () => {
    let release!: (answer: 'ok' | 'refuse' | 'lose') => void;
    state.answer = new Promise((resolve) => (release = resolve));
    return release;
  };
  // Back to Chat unmounts the page; Forward returns to the page without the open phase.
  const leaveAndReturn = async () => {
    await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL(/\/chat/);
    await expect(form).toHaveCount(0);
    await page.goForward();
    await expect(form).toBeVisible();
  };
  return { ui, form, create, state, posts, textKept, hold, leaveAndReturn };
}

for (const [name, vm] of [
  ['a return to the page', false],
  ['one unavailable health poll', true],
] as const) {
  test(
    'Analytics keeps a held create pending through ' + name + ' and sends it once',
    async ({ page }, info) => {
      test.setTimeout(60000);
      page.setDefaultTimeout(7500);
      const { form, create, state, posts, textKept, hold, leaveAndReturn } = await openSaveDraft(
        page,
        info,
        { vm },
      );
      const release = hold();
      await create.click();
      await expect.poll(() => posts.length).toBe(1);
      if (vm) {
        state.online = false;
        await page.clock.fastForward('00:31');
        await expect(page.getByTestId('remote-unavailable-banner')).toBeVisible();
        state.online = true;
        await page.clock.fastForward('00:31');
        await expect(form).toBeVisible();
      } else await leaveAndReturn();
      await textKept();
      await expect(create).toBeDisabled();
      release('ok');
      await expect(form).toHaveCount(0);
      expect(posts).toHaveLength(1);
      expect(new URL(posts[0].url).pathname.startsWith('/r/' + remoteId + '/')).toBe(vm);
    },
  );
}

test('Analytics keeps a new draft when the held create of a cancelled draft succeeds', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const { ui, form, create, posts, hold, leaveAndReturn } = await openSaveDraft(page, info);
  const release = hold();
  await create.click();
  await expect.poll(() => posts.length).toBe(1);
  await leaveAndReturn();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
  await page.goForward();
  await ui.panel.getByRole('button', { name: 'Create remediation' }).click();
  await form.getByLabel('Title *').fill('Second report');
  release('ok');
  await expect(page.getByText('Epic created', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Title *')).toHaveValue('Second report');
  expect(posts).toHaveLength(1);
});

test('Analytics shows the refusal of a held create on the restored draft', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const { form, create, posts, textKept, hold, leaveAndReturn } = await openSaveDraft(page, info);
  const release = hold();
  await create.click();
  await expect.poll(() => posts.length).toBe(1);
  await leaveAndReturn();
  release('refuse');
  await expect(form.getByText('Related Epic not found')).toBeVisible();
  await textKept();
  await expect(create).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('Analytics keeps the text and sends nothing again when the answer of a create is lost', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(7500);
  const { ui, form, create, state, posts, textKept } = await openSaveDraft(page, info);
  state.answer = Promise.resolve('lose');
  await create.click();
  await expect(
    form.getByText(
      'The result of the last save is unknown. Check the Board before you save again.',
    ),
  ).toBeVisible();
  await textKept();
  await expect(create).toBeEnabled();
  await ui.shot('save-unknown');
  await page.waitForTimeout(500);
  expect(posts).toHaveLength(1);
});

for (const after of ['Cancel and a project change', 'a held project check'] as const) {
  test(
    'Analytics sends no create that was confirmed offline, after ' + after,
    async ({ page }, info) => {
      test.setTimeout(60000);
      page.setDefaultTimeout(7500);
      const { ui, form, create, state, posts, textKept } = await openSaveDraft(page, info);
      await page.context().setOffline(true);
      await create.click();
      await expect(
        form.getByText('You are offline. Save again when you are online.'),
      ).toBeVisible();
      await textKept();
      expect(posts).toEqual([]);
      await ui.shot('save-offline');
      if (after === 'Cancel and a project change') {
        await form.getByRole('button', { name: 'Cancel' }).click();
        await page.keyboard.press('Escape');
        await expect(ui.panel).toHaveCount(0);
        await ui.choose('Selected project', 'Control');
        await page.context().setOffline(false);
        await ui.rows(1, 'Control Main 1');
        await page.waitForTimeout(500);
        expect(posts).toEqual([]);
        return;
      }
      let answer!: () => void;
      state.check = new Promise((resolve) => (answer = resolve));
      await page.context().setOffline(false);
      await expect(form.getByText('Checking project…')).toBeVisible();
      await page.waitForTimeout(500);
      expect(posts).toEqual([]);
      answer();
      state.check = undefined;
      await expect(create).toBeEnabled();
      expect(posts).toEqual([]);
      await create.click();
      await expect(form).toHaveCount(0);
      expect(posts).toHaveLength(1);
    },
  );
}
