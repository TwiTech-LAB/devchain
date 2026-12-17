import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createServer, preview } from 'vite';
import { install } from './browser-fixture.mjs';
import { p95, schedule, trials } from './trials.mjs';

const viewport = { width: 1920, height: 1440 };
const diagnostics = process.argv.includes('--strict');
if (diagnostics) process.env.NODE_ENV = 'development';
const scenarios = diagnostics
  ? ['board', 'chat']
  : ['board', 'filtered', 'boundary', 'chat', 'floating'];
assert(
  !process.argv[2] || diagnostics || scenarios.includes(process.argv[2]),
  'Unknown browser scenario',
);
const endpoint = { host: '127.0.0.1', port: 0, open: false };
const server = diagnostics
  ? await createServer({
      server: { ...endpoint, hmr: false },
      plugins: [
        {
          name: 'count-card-renders',
          enforce: 'pre',
          transform(code, id) {
            if (id.endsWith('/board/EpicCard.tsx')) {
              const result = code.replace(
                /(function EpicCard\([\s\S]*?\n\) \{)/,
                '$1 window.cardRenders++;',
              );
              assert.notEqual(result, code, 'Update the card render probe');
              return result;
            }
          },
        },
      ],
    })
  : await preview({ preview: endpoint });
if (diagnostics) await server.listen();
const baseURL = server.resolvedUrls.local[0];

async function board(page, fixture, scenario) {
  const filtered = scenario !== 'board';
  const count = scenario === 'boundary' ? 1000 : 200;
  await page.goto(filtered ? '/board?tr=main&st=' + fixture.draft : '/board?tr=main');
  await expect(page.locator('[data-relation-epic-id]')).toHaveCount(filtered ? 3 : count, {
    timeout: 30000,
  });
  await expect.poll(fixture.covered, { timeout: 30000 }).toBe(count);
  const { singles, batches } = fixture.stats;
  if (scenario === 'boundary') return { singles, batches };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  async function metrics() {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  }
  const add = page.getByRole('button', { name: 'Add epic to Draft' });
  const before = await metrics();
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Create Epic' });
  await expect(dialog.getByLabel(/Title/)).toBeFocused();
  const after = await metrics();
  const timing = await page.evaluate(() => ({
    openMs: window.openMs,
    cardRenders: window.cardRenders,
  }));
  if (diagnostics) assert(timing.cardRenders > 0);
  const result = {
    singles,
    batches,
    openMs: timing.openMs,
    styleMs: 1000 * (after.RecalcStyleDuration - before.RecalcStyleDuration),
    layoutMs: 1000 * (after.LayoutDuration - before.LayoutDuration),
  };
  for (const field of ['Title', 'Description', 'Tags']) {
    const input = dialog.getByLabel(new RegExp(field));
    await input.focus();
    await page.keyboard.type('abcde');
    await page.evaluate(() => {
      window.edits = [];
      window.cardRenders = 0;
    });
    await page.keyboard.type('abcdefghijklmnopqrst');
    const { edits, renders, size, focused } = await input.evaluate((el) => ({
      edits: window.edits,
      renders: window.cardRenders,
      size: el.value.length,
      focused: document.activeElement === el,
    }));
    assert.equal(edits.length, 20);
    assert(focused && size === 25);
    if (diagnostics) result[field + 'Renders'] = renders;
    else result[field + 'P95'] = p95(edits);
  }
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  return result;
}

async function terminal(page, fixture, scenario) {
  await page.goto('/chat');
  await page
    .getByRole('listitem', { name: 'Open terminal for Agent 0 (online)', exact: true })
    .click();
  await expect.poll(() => fixture.stats.ready).toBe(true);
  await expect.poll(fixture.fresh).toBe(16);
  if (scenario === 'floating') {
    await page.getByRole('button', { name: 'Open terminal in window' }).click();
    await page.getByRole('link', { name: 'Board', exact: true }).click();
    await expect(page.locator('[data-relation-epic-id]')).toHaveCount(200);
    await expect.poll(fixture.covered).toBe(200);
    await expect.poll(() => fixture.stats.ready).toBe(true);
  }
  // Only xterm's rendered rows reflect DOM insertion. Its screen receives pointer events.
  const rows = page.locator('.xterm-rows:visible');
  await page.locator('.xterm-screen:visible').click();
  await rows.evaluate((el) => {
    const keys = [];
    let sent = '',
      seen = 0;
    window.echo = [];
    window.frames = [];
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key.length === 1) {
          keys.push(performance.now());
          sent += e.key;
        }
      },
      true,
    );
    new MutationObserver(() => {
      const visible = el.textContent.replace(/\s/g, '');
      if (visible.length <= seen) return;
      if (!sent.startsWith(visible)) window.outOfOrder = true;
      while (seen < visible.length) {
        const at = keys[seen++];
        window.echo.push(performance.now() - at);
        requestAnimationFrame(() => window.frames.push(performance.now() - at));
      }
    }).observe(el, { subtree: true, characterData: true, childList: true });
  });
  await page.keyboard.press('a');
  await page.waitForFunction(() => window.echo.length === 1);
  const start = performance.now();
  const cadence = scenario === 'chat' ? 65 : 100;
  await Promise.all([
    schedule(
      Array.from({ length: 40 }, (_, i) => i * cadence),
      (i) => page.keyboard.press(String.fromCharCode(97 + ((i + 1) % 26))),
      start,
    ),
    schedule(
      Array.from({ length: 10 }, (_, i) => i * 150),
      scenario === 'chat' ? fixture.summaries : fixture.change,
      start,
    ),
  ]);
  await page.waitForFunction(() => window.frames.length >= 41);
  const { echo, frames, outOfOrder } = await page.evaluate(() => ({
    echo: window.echo,
    frames: window.frames,
    outOfOrder: window.outOfOrder,
  }));
  assert(!outOfOrder && echo.length === 41 && fixture.stats.echoes === 41);
  const { starts, completed, bodies } = fixture.stats;
  const fresh = fixture.fresh();
  if (scenario === 'chat') await expect.poll(fixture.fresh).toBe(16);
  else await expect(page.getByText('Revision 11', { exact: true })).toBeAttached();
  return {
    coldMs: echo[0],
    warmP95: p95(echo.slice(1)),
    frameP95: p95(frames.slice(1)),
    starts,
    completed,
    pending: starts - completed,
    bodies,
    fresh,
  };
}

let browser;
try {
  browser = await chromium.launch();
  console.log(JSON.stringify({ chromium: browser.version(), viewport, diagnostics }));
  for (const scenario of scenarios) {
    if (process.argv[2] && !diagnostics && process.argv[2] !== scenario) continue;
    const run = async () => {
      const page = await browser.newPage({ baseURL, viewport });
      let errors = 0;
      page.on('pageerror', () => errors++);
      page.setDefaultTimeout(diagnostics ? 60000 : 15000);
      try {
        const fixture = await install(page, scenario === 'boundary' ? 1000 : 200);
        await page.addInitScript(() => {
          window.cardRenders = 0;
          let clicked, entered;
          window.addEventListener('click', () => (clicked = performance.now()), true);
          window.addEventListener('click', () => (window.openMs = performance.now() - clicked));
          // Capture to bubble brackets React's synchronous handling, excluding the next frame.
          window.addEventListener('input', () => (entered = performance.now()), true);
          window.addEventListener('input', () => window.edits?.push(performance.now() - entered));
        });
        const measure = ['chat', 'floating'].includes(scenario) ? terminal : board;
        const row = await measure(page, fixture, scenario);
        assert.equal(errors, 0);
        return row;
      } finally {
        await page.close();
      }
    };
    if (diagnostics) console.log(scenario, await run());
    else await trials(scenario, run);
  }
} finally {
  await browser?.close();
  await server.close();
}
