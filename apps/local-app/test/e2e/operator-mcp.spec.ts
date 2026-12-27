import { expect, test, type Locator, type Page, type WebSocketRoute } from '@playwright/test';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { deferResponse } from './fixtures/project-pages';

const base = 'https://cloud.example.test/v1/operator-links/2413308f-9181-4452-b070-a6253c42310f';
const linkId = 'dcl_' + 'l'.repeat(43);
const publicUrl = base + '/' + linkId + '/mcp';
const shortUrl = 'https://cloud.example.test/…/mcp';
const operatorPath = '/settings?section=system&tab=operator-mcp';
const publicLinkEnabled = {
  publicEnabled: true,
  tokenAccessEnabled: true,
  hasToken: true,
  hasPublicLink: true,
};
const token = 'dco_' + 't'.repeat(43);
const installBlock = 'example install\nexample setup ' + 'x'.repeat(120);
const device = {
  label: 'Build laptop',
  kid: 'abcd1234'.repeat(4),
  approvedAt: '2026-09-10T10:00:00Z',
  lastSeenAt: '2026-09-10T10:05:00Z',
};

async function mockHome(page: Page) {
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url());
    return hostname === '127.0.0.1' || hostname === 'localhost' ? route.continue() : route.abort();
  });
  await page.route('**/health', (route) =>
    route.fulfill({ json: { status: 'ok', version: '1.0.0' } }),
  );
  const config: OperatorMcpConfig = {
    localEnabled: true,
    remoteEnabled: false,
    confirmDestructive: true,
    codeReadingEnabled: true,
    claimedHost: false,
    hasToken: false,
    tokenCreatedAt: null,
    publicEnabled: false,
    tokenAccessEnabled: false,
    publicStoppedAt: null,
    publicAllowlist: [],
    publicLastConnection: null,
    hasPublicLink: false,
    hasApprovedHelpers: false,
    publicEnableBlocker: null,
    publicStatus: 'off',
    publicUrlBase: base,
    publicVersion: 'a'.repeat(64),
    publicProgressSupported: false,
    publicProgressPublishState: 'pending',
    publicProgressReference: '842C-6C2B-5170-A3B9',
    publicFallbackSupported: true,
    publicPublishState: 'pending',
    publicVmStatuses: [],
  };
  const responses: Record<string, unknown> = {
    runtime: { features: { cloudUi: true }, integrationAdmission: { allowed: true } },
    workspaces: [{ id: 'home', name: 'Home', isDefault: true }],
    'auth/cloud/status': { connected: true },
    settings: {},
    'operator-mcp/routine-answers': { unreadable: false, projects: [] },
    preflight: { overall: 'pass', checks: [], timestamp: device.lastSeenAt },
    sessions: [],
    'vault/requests': [],
  };
  let peer: WebSocketRoute | undefined;
  await page.routeWebSocket('**/socket.io/**', (socket) => {
    socket.send('0{"sid":"home","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
    socket.onMessage((message) => {
      if (message === '40') {
        peer = socket;
        socket.send('40{"sid":"home-socket"}');
      }
      if (message === '2') socket.send('3');
    });
  });
  const writes: string[] = [];
  let pending = false;
  const request = {
    pendingId: '025e9a1a-7629-43a2-b101-ce92076c7404',
    label: device.label,
    clientIp: '192.0.2.1',
    safetyCode: '845 317',
  };
  const approve = 'operator-mcp/helpers/pending/' + request.pendingId + '/approve';
  const revoke = 'operator-mcp/helpers/' + device.kid;
  await page.route('**/api/**', (route) => {
    const key = new URL(route.request().url()).pathname.slice(5);
    const method = route.request().method();
    if ((key.startsWith('operator-mcp/') || key === 'settings') && method !== 'GET')
      writes.push(method + ' ' + key);
    switch (key) {
      case 'operator-mcp/config':
        return route.fulfill({ json: config });
      case 'operator-mcp/enable-public':
        if (route.request().postDataJSON().method === 'encrypted-only') {
          config.publicEnabled = true;
          config.tokenAccessEnabled = false;
          config.publicStatus = 'active';
          config.publicPublishState = 'accepted';
          config.publicVersion = 'b'.repeat(64);
          config.publicProgressPublishState = 'accepted';
          return route.fulfill({ json: { config, token: null, linkId: null } });
        }
        Object.assign(config, publicLinkEnabled, {
          publicVersion: 'b'.repeat(64),
          tokenCreatedAt: '2026-09-10T09:00:00Z',
          publicStatus: 'pending',
        });
        return route.fulfill({ json: { config, token, linkId } });
      case 'operator-mcp/public-link':
        return route.fulfill({ json: { linkId, publicVersion: config.publicVersion } });
      case 'operator-mcp/helpers/offer':
        return route.fulfill({ json: { installBlock, expiresAt: Date.now() + 120000 } });
      case 'operator-mcp/helpers/pending':
        return route.fulfill({
          json: pending
            ? [{ ...request, createdAt: Date.now(), expiresAt: Date.now() + 60000 }]
            : [],
        });
      case 'operator-mcp/helpers':
        return route.fulfill({ json: config.hasApprovedHelpers ? [device] : [] });
      case approve:
      case revoke:
        pending = false;
        config.hasApprovedHelpers = key === approve;
        config.publicVersion = (config.hasApprovedHelpers ? 'c' : 'd').repeat(64);
        config.publicStatus = 'pending';
        config.publicPublishState = 'pending';
        return route.fulfill({ status: 204 });
      default:
        return route.fulfill({ json: responses[key] ?? { items: [], total: 0 } });
    }
  });
  return {
    config,
    get socket() {
      return peer;
    },
    writes,
    approve,
    revoke,
    publish() {
      config.publicStatus = 'active';
      config.publicPublishState = 'accepted';
    },
    async requestApproval() {
      await expect.poll(() => Boolean(peer)).toBe(true);
      pending = true;
      peer?.send(
        '42' +
          JSON.stringify(['message', { topic: 'operator-helpers', type: 'pending', payload: {} }]),
      );
    },
  };
}

class OperatorSettings {
  constructor(readonly page: Page) {}
  get access() {
    return this.page.getByRole('region', { name: 'Public access' });
  }
  get dialog() {
    return this.page.getByRole('dialog');
  }

  async select(name: string) {
    const link = this.page.getByRole('link', { name, exact: true });
    await link.press('Enter');
    await expect(link).toHaveAttribute('aria-current', 'page');
  }

  async checkPublicUrl(scope: Locator) {
    const short = scope.getByText(shortUrl, { exact: true });
    await expect(short).toBeVisible();
    await expect(scope.getByText(linkId, { exact: false })).toHaveCount(0);
    await this.copy(scope, 'Copy URL', publicUrl);
    await expect(short).toBeVisible();
    await scope.getByRole('button', { name: 'Reveal URL' }).press('Enter');
    await expect(scope.getByText(publicUrl, { exact: true })).toBeVisible();
    await this.checkWidth(scope);
    await scope.getByRole('button', { name: 'Hide URL' }).press('Enter');
    await expect(short).toBeVisible();
  }

  async copy(scope: Locator, name: string, value: string) {
    const button = scope.getByRole('button', { name, exact: true });
    await button.focus();
    await expect(button).toBeFocused();
    await this.page.keyboard.press('Enter');
    await expect.poll(() => this.page.evaluate(() => navigator.clipboard.readText())).toBe(value);
  }

  async checkWidth(container: Locator) {
    await expect
      .poll(() =>
        container.evaluate((el) =>
          Math.max(
            el.scrollWidth - el.clientWidth,
            el.getBoundingClientRect().right - window.innerWidth,
            -el.getBoundingClientRect().left,
          ),
        ),
      )
      .toBeLessThanOrEqual(1);
  }
}

// Only a browser exercises clipboard permissions, Radix focus and narrow dialog layout together.
test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

// Keep the tab visible and the UI socket open while only the Home tunnel changes.
test('Public access choices follow negotiation while off', async ({ page }) => {
  // Three real configuration polls follow the initial page load.
  test.slow();
  const home = await mockHome(page);
  home.config.publicProgressSupported = null;
  const settings = new OperatorSettings(page);
  const { access } = settings;
  const toggle = access.getByRole('switch', { name: 'Public access' });
  const oauth = page.getByRole('region', { name: 'OAuth Connections' });
  const app = oauth.getByRole('button', { name: 'Turn on for apps' });
  const addresses = access.getByRole('button', { name: 'Allowed IP addresses' });
  const encrypted = access.getByRole('button', { name: 'Use encrypted access only' });
  const devices = access.getByRole('button', { name: 'Enable devices and apps' });
  await page.goto(operatorPath + '&mcp=public');
  await access.getByRole('button', { name: /End-to-end encrypted access/ }).click();
  await expect.poll(() => Boolean(home.socket)).toBe(true);
  const socket = home.socket;
  const version = home.config.publicVersion;
  const poll = { timeout: 8000 };
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAccessibleDescription(/checking/i);
  await expect(encrypted).toHaveCount(0);

  home.config.publicProgressSupported = true;
  await expect(devices).toBeEnabled(poll);
  await expect(addresses).toBeVisible();
  await expect(toggle).toHaveAccessibleDescription(/apps and encrypted connections/i);

  await settings.select('OAuth Connections');
  await expect(app).toBeVisible();
  home.config.publicProgressSupported = null;
  await expect(app).toHaveCount(0, poll);
  await expect(oauth).toBeVisible();
  await settings.select('Public access');
  await expect(toggle).toBeDisabled(poll);
  await expect(encrypted).toHaveCount(0);
  await expect(devices).toHaveCount(0);
  await expect(addresses).toHaveCount(0);

  home.config.publicProgressSupported = false;
  await expect(encrypted).toBeEnabled(poll);
  await expect(toggle).toHaveAccessibleDescription(/create a public link and an access token/i);
  await expect(toggle).not.toBeChecked();
  expect(home.config.publicVersion).toBe(version);
  expect(home.socket).toBe(socket);
  expect(home.writes).toEqual([]);
});

// Check the app URL and keyboard order in both layouts without leaving the test home.
for (const width of [1280, 320]) {
  test(`Connect an app copies the fixed OAuth URL without creating a token at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const home = await mockHome(page);
    home.config.publicProgressSupported = true;
    home.config.publicUrlBase = base.replace('cloud.example.test', 'api.devchain.cc');
    home.config.publicAllowlist = ['192.0.2.1'];
    home.config.publicProgressReference = '842C-6C2B-5170-A3B9';
    const settings = new OperatorSettings(page);
    const { access, dialog } = settings;
    await page.goto(operatorPath + '&mcp=oauth');
    const oauth = page.getByRole('region', { name: 'OAuth Connections' });
    await expect(oauth.getByText(home.config.publicProgressReference)).toBeVisible();
    const enable = oauth.getByRole('button', { name: 'Turn on for apps' });
    await enable.focus();
    await expect(enable).toBeFocused();
    await expect(oauth.getByRole('button', { name: 'Copy app URL' })).toHaveCount(0);
    expect(home.writes).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    const appUrl = 'https://api.devchain.cc/v1/operator/mcp';
    const field = oauth.getByText(appUrl, { exact: true });
    await expect(field).toBeVisible();
    await expect(
      oauth.getByText(/all workspaces on this Home and its current and future connected VMs/),
    ).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(field).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(oauth.getByRole('button', { name: 'Copy app URL' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(appUrl);
    await page.keyboard.press('Tab');
    const owner = oauth.getByRole('link', { name: 'Connected apps' });
    await expect(owner).toBeFocused();
    await expect(owner).toHaveAccessibleDescription(/new tab/i);
    await expect(owner).toHaveAttribute('href', 'https://api.devchain.cc/oauth/connected');
    await oauth.getByRole('button', { name: 'How approval and coverage work' }).press('Enter');
    await expect(oauth.getByText(/30 consecutive days/)).toBeVisible();
    await settings.checkWidth(oauth);
    await settings.select('Public access');
    await expect(access.getByRole('switch', { name: 'Public access' })).toBeChecked();
    await expect(access.getByRole('button', { name: 'Add public link' })).toBeVisible();
    await access.getByRole('button', { name: 'Allowed IP addresses' }).press('Enter');
    await expect(access.getByRole('textbox', { name: 'Allowed IP addresses' })).toHaveValue(
      '192.0.2.1',
    );
    await settings.checkWidth(access);
    expect(home.writes).toEqual(['POST operator-mcp/enable-public']);
  });
}

// A browser checks the native keyboard gesture and wrapping of a long project name.
test('routine answers fit a narrow OAuth card and toggle with Space', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockHome(page);
  const project = {
    id: 'remote-project',
    name: 'Release' + 'x'.repeat(80),
    workspace: 'Team',
    remote: 'VM 1',
    enabled: true,
  };
  const changes: unknown[] = [];
  await page.route('**/api/operator-mcp/routine-answers', (route) => {
    if (route.request().method() === 'PUT') {
      const change = route.request().postDataJSON();
      changes.push(change);
      project.enabled = change.enabled;
    }
    return route.fulfill({ json: { unreadable: false, projects: [project] } });
  });
  await page.goto(operatorPath + '&mcp=oauth');
  const section = page.getByRole('region', { name: 'Routine questions' });
  const toggle = section.getByRole('switch', { name: /Release/ });
  await expect(toggle).toBeChecked();
  await new OperatorSettings(page).checkWidth(section);
  await toggle.press('Space');
  await expect(toggle).not.toBeChecked();
  expect(changes).toEqual([{ projectId: project.id, enabled: false }]);
});

// Confirm a user can review or cancel the opt-in without disturbing an active manual link.
test('OAuth workspace access and Full use Home permissions independently of the public link', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const home = await mockHome(page);
  Object.assign(home.config, publicLinkEnabled, {
    publicPermissionsSupported: true,
    publicPermissionsEnabled: false,
    publicControlEnabled: false,
    publicPermissionsPublishState: 'pending',
    publicPermissionsRevision: 'e'.repeat(64),
  });
  home.publish();
  const updates: unknown[] = [];
  await page.route('**/api/operator-mcp/permissions', (route) => {
    const change = route.request().postDataJSON();
    updates.push(change);
    Object.assign(home.config, {
      publicPermissionsEnabled: change.enabled,
      publicControlEnabled: change.controlEnabled,
      publicPermissionsPublishState: change.enabled ? 'accepted' : 'pending',
      publicPermissionsRevision: String(updates.length).repeat(64),
    });
    return route.fulfill({ json: home.config });
  });
  await page.goto(operatorPath + '&mcp=public');
  const settings = new OperatorSettings(page);
  const card = page.getByRole('region', { name: 'OAuth Connections' });
  await settings.checkPublicUrl(settings.access);
  await settings.select('OAuth Connections');
  await expect(card.getByRole('button', { name: 'Copy app URL' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Enable Read only' }).press('Enter');
  const trigger = card.getByRole('button', { name: 'Enable Full' });
  await expect(trigger).toBeEnabled();
  await trigger.press('Enter');
  await settings.dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(trigger).toBeFocused();
  expect(updates).toHaveLength(1);
  await trigger.press('Enter');
  await settings.dialog.getByRole('button', { name: 'Enable Full' }).press('Enter');
  await expect(card.getByText('Full ready')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Copy app URL' })).toHaveCount(1);
  await settings.checkWidth(card);
  await card.getByRole('button', { name: 'Turn off Full' }).press('Enter');
  await expect(card.getByText('Read only ready')).toBeVisible();
  await card.getByRole('button', { name: 'Pause workspace access' }).press('Enter');
  await settings.dialog.getByRole('button', { name: 'Pause workspace access' }).press('Enter');
  await expect(card.getByText('Workspace access off')).toBeVisible();
  await settings.select('Public access');
  await settings.checkPublicUrl(settings.access);
  expect(home.writes).toEqual([]);
  expect(updates).toEqual(
    [
      [true, false, 'e'],
      [true, true, '1'],
      [true, false, '2'],
      [false, false, '3'],
    ].map(([enabled, controlEnabled, revision]) => ({
      enabled,
      controlEnabled,
      expectedPermissionsRevision: String(revision).repeat(64),
      expectedPermissionsSupported: true,
      expectedPublicVersion: home.config.publicVersion,
      expectedStoppedAt: null,
    })),
  );
});

// Only a browser measures wrapping of unbroken values inside the VM flex row.
for (const [field, width] of [
  ['VM name', 375],
  ['VM address', 320],
  ['home address', 320],
] as const) {
  test(`Encrypted connection details fit a long ${field} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const home = await mockHome(page);
    const vm = {
      id: 'build-vm',
      name: field === 'VM name' ? 'devchainvm8507cf1c9a1a481091e08990f593cd15' : 'Build VM',
      online: true,
      versionMatches: true,
    };
    const connection = { at: device.lastSeenAt, ip: '2001:abcd:bafe:eeee:1234:5678:aaaa:aaaa' };
    await page.route('**/api/remotes', (route) =>
      route.fulfill({ json: { items: [vm], total: 1 } }),
    );
    home.config.publicEnabled = true;
    home.config.hasApprovedHelpers = true;
    home.config.publicLastConnection = field === 'home address' ? connection : null;
    home.config.publicVmStatuses = [
      {
        remoteId: vm.id,
        appliedRevision: 'revision',
        version: home.config.publicVersion,
        bound: true,
        eligible: true,
        lastConnection: field === 'VM address' ? connection : null,
      },
    ];
    home.publish();
    const settings = new OperatorSettings(page);
    await page.goto(operatorPath + '&mcp=public');
    await settings.access.getByRole('button', { name: 'Connection details' }).click();
    const list = settings.access.getByRole('list', { name: 'VMs' });
    await expect(list.getByText(vm.name, { exact: true })).toBeVisible();
    if (field !== 'VM name')
      await expect(settings.access.getByText(connection.ip, { exact: false })).toBeVisible();
    await settings.checkWidth(settings.access);
  });
}

for (const width of [1280, 375]) {
  test(
    'Operator MCP first connection and encrypted device at ' + width + 'px',
    async ({ page }) => {
      // Activation and both helper changes each wait for the real publication poll.
      test.slow();
      await page.setViewportSize({ width, height: 800 });
      const home = await mockHome(page);
      const settings = new OperatorSettings(page);
      const { access, dialog } = settings;
      await page.goto(operatorPath);
      const local = page.getByRole('region', { name: 'Local access' });
      const localUrl = await local.getByText(/^http:.*\/operator\/mcp$/).innerText();
      await settings.copy(local, 'Copy URL', localUrl);
      await settings.select('Public access');
      await access.getByRole('switch', { name: 'Public access' }).press('Space');
      await expect(dialog.getByText('Waiting for DevChain Cloud')).toBeVisible();
      await expect(dialog.getByText(token)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Copy URL' })).toHaveCount(0);
      await settings.copy(dialog, 'Copy token', token);
      await expect(dialog.getByText('Token copied.')).toBeVisible();
      home.publish();
      await expect(dialog).toHaveAccessibleName('Public access is ready', { timeout: 12000 });
      await expect(dialog.getByText(token)).toBeVisible();
      await settings.checkPublicUrl(dialog);
      await expect(dialog.getByText('URL copied.')).toBeVisible();
      await dialog.getByRole('button', { name: 'Reveal URL' }).click();
      await expect(dialog.getByText(publicUrl)).toBeVisible();
      await page.goBack();
      await expect(dialog.getByText(shortUrl)).toBeVisible();
      await page.goForward();
      await expect(dialog.getByText(token)).toBeVisible();
      await expect(dialog.getByText('Token copied.')).toBeVisible();
      await dialog.getByRole('button', { name: 'Client setup' }).press('Enter');
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText(token)).toHaveCount(0);
      const setup = access.getByRole('button', { name: 'Client setup' });
      await expect(setup).toHaveAttribute('aria-expanded', 'true');
      await expect(setup).toBeFocused();
      await page.keyboard.press('Enter');
      const encrypted = access.getByRole('button', { name: /End-to-end encrypted access/ });
      await page.keyboard.press('Tab');
      await expect(encrypted).toBeFocused();
      await page.keyboard.press('Enter');
      expect(home.writes).toEqual(['POST operator-mcp/enable-public']);
      await access.getByRole('button', { name: 'Add helper' }).press('Enter');
      await expect(access.getByText(/Expires/)).toBeVisible();
      await settings.copy(access, 'Copy setup command', installBlock);
      await settings.checkWidth(access);
      await encrypted.press('Enter');
      await home.requestApproval();
      await expect(dialog.getByText('845 317')).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(/every project on home and its VMs/);
      await page.keyboard.press('Escape');
      await expect(encrypted).toHaveAccessibleName(/1 pending request/);
      await encrypted.press('Enter');
      await expect(access.getByText('845 317')).toBeVisible();
      await access.getByRole('button', { name: 'Approve' }).press('Enter');
      const remove = access.getByRole('button', { name: 'Revoke ' + device.label });
      await expect(remove).toBeVisible();
      await expect(access.getByText(/Last seen/)).toBeVisible();
      const addresses = access.getByRole('textbox', { name: 'Allowed IP addresses' });
      await access.getByRole('button', { name: 'Allowed IP addresses' }).press('Enter');
      async function checkPublication(draft: string) {
        await expect(setup).toHaveCount(0);
        await addresses.fill(draft);
        home.publish();
        await expect(setup).toHaveAttribute('aria-expanded', 'false', { timeout: 12000 });
        await expect(addresses).toBeFocused();
        await expect(addresses).toHaveValue(draft);
        await settings.copy(access, 'Copy URL', publicUrl);
      }
      await checkPublication('192.0.2.1');
      await remove.press('Enter');
      await dialog.getByRole('button', { name: 'Revoke' }).press('Enter');
      await expect(remove).toHaveCount(0);
      await expect(access.getByRole('heading', { name: 'Approved helpers' })).toBeFocused();
      await checkPublication('192.0.2.2');
      await setup.press('Enter');
      await settings.copy(access, 'Copy Claude apps header', 'authorization: Bearer <token>');
      await settings.copy(access, 'Copy Claude apps URL', publicUrl);
      await settings.checkWidth(access);
      expect(home.writes).toEqual([
        'POST operator-mcp/enable-public',
        'POST operator-mcp/helpers/offer',
        'POST ' + home.approve,
        'DELETE ' + home.revoke,
      ]);
    },
  );
}

// Chromium drops focus when the confirmation trigger disappears or becomes disabled.
for (const [area, control, confirm, outcome] of [
  ['proxy', 'Custom HTTPS proxy', 'Turn off proxy', 'pending'],
  ['public', 'Public access', 'Turn off Public access', 'pending'],
  ['public', 'New link', 'New link', 'pending'],
  ['public', 'Disable public link', 'Disable public link', 'removed'],
  ['proxy', 'Remove token', 'Remove token', 'removed'],
  ['proxy', 'Replace token', 'Replace token', 'token'],
  ['public', 'Replace token', 'Replace token', 'token'],
] as const) {
  test(`Keyboard focus after ${area} ${confirm}`, async ({ page }) => {
    const home = await mockHome(page);
    Object.assign(home.config, publicLinkEnabled, { remoteEnabled: true });
    home.publish();
    const { pending, release } = deferResponse();
    await page.route('**/api/operator-mcp/**', async (route) => {
      const request = route.request();
      if (request.method() === 'GET') return route.fallback();
      if (outcome === 'pending') await pending;
      if (request.method() === 'PUT') Object.assign(home.config, request.postDataJSON());
      if (request.method() === 'DELETE')
        Object.assign(home.config, {
          hasToken: false,
          remoteEnabled: false,
          tokenAccessEnabled: false,
        });
      if (control === 'Replace token') {
        home.config.tokenCreatedAt = device.approvedAt;
        return route.fulfill({ json: { token, tokenCreatedAt: device.approvedAt } });
      }
      return route.fulfill({ json: control === 'New link' ? { linkId } : home.config });
    });
    await page.goto(operatorPath);
    const settings = new OperatorSettings(page);
    const { access, dialog } = settings;
    await settings.select(area === 'proxy' ? 'Advanced' : 'Public access');
    if (control === 'New link' || control === 'Disable public link')
      await access.getByRole('button', { name: 'Connection details' }).press('Enter');
    const title = area === 'proxy' ? 'Custom HTTPS proxy' : 'Public access';
    const region = page.getByRole('region', { name: title });
    const trigger = region.getByRole(control === title ? 'switch' : 'button', { name: control });
    const key = control === title ? 'Space' : 'Enter';
    await trigger.press(key);
    await dialog.getByRole('button', { name: 'Cancel' }).press('Enter');
    await expect(trigger).toBeFocused();
    await page.keyboard.press(key);
    await dialog.getByRole('button', { name: confirm }).press('Enter');
    if (outcome === 'token') {
      await expect(dialog.getByText(token)).toBeVisible();
      await expect(dialog).toHaveCount(1);
      await expect(dialog.locator(':focus')).toHaveCount(1);
      await page.keyboard.press('Tab');
      await expect(dialog.locator(':focus')).toHaveCount(1);
      return;
    }
    const heading = region.getByRole('heading', {
      name: control === 'Remove token' ? 'Access token' : title,
      exact: true,
    });
    try {
      if (outcome === 'pending') await expect(trigger).toBeDisabled();
      else await expect(trigger).toHaveCount(0);
      await expect(heading).toBeFocused();
    } finally {
      release();
    }
    if (outcome === 'pending') {
      await expect(trigger).toBeEnabled();
      await expect(heading).toBeFocused();
    }
  });
}

// Real history and portaled dialogs must agree on which panel can receive keyboard focus.
for (const [width, theme] of [
  [1440, 'dark'],
  [390, 'ocean'],
] as const) {
  test(`Settings history restores visible focus and masks the Public link at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript((value) => localStorage.setItem('devchain:theme', value), theme);
    const home = await mockHome(page);
    Object.assign(home.config, publicLinkEnabled);
    home.publish();
    const settings = new OperatorSettings(page);
    const { access, dialog } = settings;
    const index = page.getByRole('navigation', { name: 'Settings navigation' });
    const switcher = page.getByRole('button', { name: 'Operator MCP', exact: true });
    const local = page.getByRole('link', { name: 'Local access' });
    const oauth = page.getByRole('region', { name: 'OAuth Connections' });
    await page.goto('/settings');
    await expect(index.getByRole('link')).toHaveCount(10);
    await settings.checkWidth(index);
    await index.getByRole('link', { name: 'Operator MCP' }).press('Enter');
    await expect(local).toHaveAttribute('aria-current', 'page');
    await settings.checkWidth(page.getByRole('navigation', { name: 'Connection methods' }));
    await settings.select('Public access');
    await access.getByRole('button', { name: 'Allowed IP addresses' }).press('Enter');
    const draft = access.getByRole('textbox', { name: 'Allowed IP addresses' });
    await draft.fill('192.0.2.9');
    await page.goBack();
    await expect(local).toBeFocused();
    await page.goForward();
    await expect(draft).toHaveValue('192.0.2.9');
    await access.getByRole('button', { name: 'Client setup' }).press('Enter');
    const client = access.getByRole('tab', { name: 'Codex' });
    await client.click();
    await access.getByRole('button', { name: 'Reveal URL' }).press('Enter');
    await expect(access.getByText(publicUrl, { exact: true })).toBeVisible();
    await settings.select('OAuth Connections');
    await expect(oauth).toBeVisible();
    await expect(access).toBeHidden();
    await page.goBack();
    await expect(access.getByText(shortUrl, { exact: true })).toBeVisible();
    await expect(client).toHaveAttribute('aria-selected', 'true');
    await expect(access).not.toContainText(linkId);
    await settings.copy(access, 'Copy URL', publicUrl);
    const command = `codex mcp add devchain-operator-public --url ${publicUrl} --bearer-token-env-var DEVCHAIN_OPERATOR_TOKEN`;
    await settings.copy(access, 'Copy Codex snippet', command);
    await expect(access).not.toContainText(linkId);
    await access.getByRole('button', { name: 'Show full URL in examples' }).press('Enter');
    await expect(access.getByText(command, { exact: true })).toBeVisible();
    await expect(draft).toHaveValue('192.0.2.9');
    await access.getByRole('switch', { name: 'Public access' }).press('Space');
    await expect(dialog).toBeVisible();
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(local).toBeFocused();
    await page.goForward();
    await expect(access).not.toContainText(linkId);
    await expect(draft).toHaveValue('192.0.2.9');
    await expect(dialog).toHaveCount(0);
    await switcher.press('Enter');
    await expect(page.getByRole('menuitem')).toHaveCount(10);
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Checks' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Checks', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Manage providers' })).toBeVisible();
    await page.goBack();
    await expect(access).toBeVisible();
    await access.getByRole('switch', { name: 'Public access' }).press('Space');
    await expect(dialog).toBeVisible();
    await page.goForward();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Checks', exact: true })).toBeFocused();
    await page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Settings' })
      .click();
    await expect(index).toBeVisible();
    expect(home.writes).toEqual([]);
  });
}

// Only a browser exercises focus transfer between the two Radix portals during navigation.
test('a late token takes focus from the section menu and opens usable Public setup', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const home = await mockHome(page);
  const { access, dialog } = new OperatorSettings(page);
  const gate = deferResponse();
  await page.route('**/api/operator-mcp/enable-public', async (route) => {
    await gate.pending;
    await route.fallback();
  });
  await page.goto(operatorPath + '&mcp=public');
  await access.getByRole('switch', { name: 'Public access' }).press('Space');
  await page.getByRole('button', { name: 'Operator MCP', exact: true }).press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  gate.release();
  await expect(dialog.getByText(token)).toBeVisible();
  home.publish();
  const openSetup = dialog.getByRole('button', { name: 'Client setup' });
  await expect(openSetup).toBeVisible({ timeout: 12000 });
  await openSetup.press('Enter');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(access.getByRole('button', { name: 'Client setup' })).toBeFocused();
  await expect(access.getByRole('tab', { name: 'Claude apps' })).toBeVisible();
  expect(home.writes).toEqual(['POST operator-mcp/enable-public']);
});
