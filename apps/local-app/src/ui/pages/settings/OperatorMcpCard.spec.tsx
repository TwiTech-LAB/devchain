import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import {
  persistCloudTarget,
  readPersistedCloudTarget,
  CLOUD_TARGET_STORAGE_KEY,
} from '@/ui/lib/cloud-target';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { BackendBoundary } from '@/ui/components/BackendBoundary';
import { buildApiUrl, createApiFetch } from '@/ui/lib/api-transport';
import { BackendContext } from '@/ui/lib/backend-context';
import {
  operatorMcpConfigKey,
  operatorMcpPublicLinkKey,
  operatorMcpRemotesKey,
} from '@/ui/lib/operator-mcp';
import type { McpMethod } from './settingsNavigation';
import { OperatorMcpCard } from './OperatorMcpCard';
import { useOperatorActions } from './operator-mcp/useOperatorActions';

const config: OperatorMcpConfig = {
  localEnabled: true,
  remoteEnabled: false,
  confirmDestructive: true,
  codeReadingEnabled: true,
  hasToken: false,
  tokenCreatedAt: null,
  claimedHost: false,
  publicEnabled: false,
  tokenAccessEnabled: false,
  publicStoppedAt: null,
  publicAllowlist: [],
  publicLastConnection: null,
  hasPublicLink: false,
  hasApprovedHelpers: false,
  publicEnableBlocker: null,
  publicStatus: 'off',
  publicUrlBase: null,
  publicVersion: 'a'.repeat(64),
  publicProgressSupported: false,
  publicFallbackSupported: null,
  publicPublishState: 'pending',
  publicVmStatuses: [],
};
const configUrl = '/api/operator-mcp/config';
const enableUrl = '/api/operator-mcp/enable-public';
let mockCloudUi = true;
jest.mock('@/ui/hooks/useRuntime', () => ({ useRuntime: () => ({ cloudUiEnabled: mockCloudUi }) }));

function Location() {
  const { pathname, search } = useLocation();
  return (
    <span>
      {pathname}
      {search}
    </span>
  );
}

async function expand(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) }));
}

const tokenUrl = '/api/operator-mcp/token';
const publicLinkUrl = '/api/operator-mcp/public-link';
const fetchMock = jest.fn();
const remotesFetchMock = jest.fn();
const helperFetchMock = jest.fn();
const routineUrl = '/api/operator-mcp/routine-answers';
const routineFetch = jest.fn();
const helpersUrl = '/api/operator-mcp/helpers';
const originalFetch = global.fetch;

function response(data: unknown) {
  return { ok: true, json: async () => data };
}

function pendingResponse() {
  let respond!: (result: ReturnType<typeof response>) => void;
  const promise = new Promise<ReturnType<typeof response>>((resolve) => {
    respond = resolve;
  });
  return { promise, respond };
}

function refused(message: string, code?: string) {
  return { ok: false, status: 409, json: async () => ({ message, code }) };
}

/**
 * React can wait for its next step on the simulated clock. If the clock goes first, that step is
 * lost, and React renders nothing more in this file.
 */
async function restoreRealClock() {
  cleanup();
  await act(async () => {
    jest.runOnlyPendingTimers();
  });
  jest.useRealTimers();
}

function selectMethod(name: string) {
  fireEvent.click(screen.getByRole('link', { name }));
}

function renderCard(method: McpMethod = 'public') {
  let navigate!: NavigateFunction;
  const entry = '/settings?section=system&tab=operator-mcp&mcp=' + method;
  const bindings = new Map([['project-fixture', 'remote-fixture']]);
  const apiFetch = createApiFetch(() => ({
    activeProjectId: 'project-fixture',
    bindings,
    authority: 'known',
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onTokenCreated = jest.fn();
  function TestCard() {
    navigate = useNavigate();
    const actions = useOperatorActions(onTokenCreated);
    return <OperatorMcpCard actions={actions} />;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <BackendContext.Provider
        value={{
          activeBackend: 'remote-fixture',
          activeRemote: null,
          bindings,
          ready: true,
          bindingsError: null,
          retry: jest.fn(),
          apiFetch,
          buildApiUrl,
        }}
      >
        <BackendBoundary>
          <MemoryRouter initialEntries={[entry]}>
            <Location />
            <TestCard />
          </MemoryRouter>
        </BackendBoundary>
      </BackendContext.Provider>
    </QueryClientProvider>,
  );
  return {
    ...view,
    client,
    onTokenCreated,
    go: (delta: number) => act(async () => navigate(delta)),
  };
}

beforeEach(() => {
  routineFetch.mockReset().mockResolvedValue(response({ unreadable: false, projects: [] }));
  fetchMock.mockReset();
  remotesFetchMock.mockReset().mockResolvedValue(response({ items: [], total: 0 }));
  helperFetchMock.mockReset().mockResolvedValue(response([]));
  global.fetch = (...args) => {
    const url = String(args[0]);
    if (url === routineUrl) return routineFetch(...args);
    if (url.startsWith('/api/remotes')) return remotesFetchMock(...args);
    if (url.startsWith(helpersUrl)) return helperFetchMock(...args);
    return fetchMock(...args);
  };
});

afterEach(() => {
  mockCloudUi = true;
  window.localStorage.removeItem(CLOUD_TARGET_STORAGE_KEY);
  global.fetch = originalFetch;
});

function getSnippet(panel: HTMLElement) {
  const snippet = panel.querySelector('pre')?.textContent ?? '';
  expect(snippet).not.toMatch(/(?:^|[\s"])devchain(?=[\s"]|$)/);
  return snippet;
}

describe('Operator MCP helpers', () => {
  const helperReady = {
    ...config,
    publicEnabled: true,
    publicStatus: 'active',
    publicPublishState: 'accepted',
    publicUrlBase: 'https://bridge.example/v1/operator-links/c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9',
  } satisfies OperatorMcpConfig;

  it.each([
    [config, 'Turn on Public access to add a helper.'],
    [{ ...helperReady, publicStatus: 'connecting' }, 'Connect to DevChain Cloud to add a helper.'],
    [{ ...helperReady, publicUrlBase: null }, 'Connect to DevChain Cloud to add a helper.'],
    [
      { ...helperReady, publicUrlBase: 'https://bridge.example/v1/operator-links/invalid' },
      'Connect to DevChain Cloud to add a helper.',
    ],
    [
      { ...helperReady, publicStatus: 'unsupported' },
      'This DevChain Cloud bridge does not support encrypted helpers.',
    ],
  ] as const)('explains why helper setup is disabled (%j)', async (settings, reason) => {
    fetchMock.mockResolvedValue(response(settings));
    renderCard();
    await expand('End-to-end encrypted access');
    const button = await screen.findByRole('button', { name: 'Add helper' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(reason);
  });

  it('displays and copies the server-provided install block with its expiration', async () => {
    const user = userEvent.setup();
    const writeText = jest.spyOn(navigator.clipboard, 'writeText');
    const installBlock = 'example install command\nexample setup line';
    const expiresAt = new Date(Date.now() + 60_000);
    fetchMock.mockResolvedValue(response(helperReady));
    helperFetchMock.mockImplementation(async (url) =>
      url === `${helpersUrl}/offer`
        ? response({ offer: 'setup', installBlock, expiresAt: expiresAt.getTime() })
        : response([]),
    );
    renderCard();
    await expand('End-to-end encrypted access');
    await user.click(await screen.findByRole('button', { name: 'Add helper' }));
    expect(await screen.findByText('example install command example setup line')).toBeVisible();
    expect(screen.getByText(expiresAt.toLocaleString())).toHaveAttribute(
      'datetime',
      expiresAt.toISOString(),
    );
    expect(helperFetchMock).toHaveBeenCalledWith(`${helpersUrl}/offer`, { method: 'POST' });
    await user.click(screen.getByRole('button', { name: 'Copy setup command' }));
    expect(writeText).toHaveBeenCalledWith(installBlock);
  });

  it.each([204, 409])(
    'confirms the displayed approval and refreshes after a %s response',
    async (status) => {
      const helper = {
        kid: '1a2b3c4d'.repeat(4),
        label: 'Build workstation',
        approvedAt: '2026-02-01T10:20:30.000Z',
        lastSeenAt: '2026-02-02T10:20:30.000Z',
      };
      const user = userEvent.setup();
      const changedMessage = 'This helper approval changed. Review the current list.';
      const replacement = {
        ...helper,
        label: 'New approval for Build workstation',
        approvedAt: '2026-02-03T10:20:30.000Z',
      };
      let approved = [helper];
      fetchMock.mockImplementation(async () =>
        response({ ...config, hasApprovedHelpers: approved.length > 0 }),
      );
      helperFetchMock.mockImplementation(async (url, init) => {
        if (init?.method === 'DELETE') {
          if (status === 409) {
            approved = [replacement];
            return refused(changedMessage, 'OPERATOR_HELPER_NOT_APPROVED');
          }
          approved = [];
          return { ok: true, status: 204 };
        }
        return response(url === helpersUrl ? approved : []);
      });
      renderCard();
      await expand('End-to-end encrypted access');
      const revoke = await screen.findByRole('button', { name: 'Revoke Build workstation' });
      expect(screen.getByText(helper.kid.slice(0, 8))).toBeVisible();
      expect(screen.getByText(new Date(helper.approvedAt).toLocaleString())).toBeVisible();
      expect(screen.getByText(new Date(helper.lastSeenAt).toLocaleString())).toBeVisible();
      await user.click(revoke);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(revoke).toHaveFocus());
      await user.keyboard('{Enter}');
      const dialog = within(screen.getByRole('dialog', { name: 'Revoke helper access?' }));
      expect(dialog.getByText('Build workstation will lose Operator MCP access.')).toBeVisible();
      expect(helperFetchMock).not.toHaveBeenCalledWith(expect.anything(), { method: 'DELETE' });
      await user.click(dialog.getByRole('button', { name: 'Revoke' }));
      if (status === 409) {
        expect(await screen.findByText(replacement.label)).toBeVisible();
        expect(screen.getByText(changedMessage)).toBeVisible();
      } else {
        expect(await screen.findByText('No approved helpers.')).toBeVisible();
      }
      await waitFor(() =>
        expect(screen.getByRole('switch', { name: 'Public access' })).toHaveAccessibleDescription(
          status === 409 ? /resume encrypted access only/ : /create a public link/,
        ),
      );
      const query = new URLSearchParams({ approvedAt: helper.approvedAt });
      expect(helperFetchMock).toHaveBeenCalledWith(`${helpersUrl}/${helper.kid}?${query}`, {
        method: 'DELETE',
      });
    },
  );
});

describe('Operator MCP relay state', () => {
  const endsAt = '2030-01-01T10:20:30.000Z';
  const shownTime = new Date(endsAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
  const on = {
    ...config,
    publicEnabled: true,
    publicStatus: 'active',
    publicPublishState: 'accepted',
    publicUrlBase: 'https://bridge.example/v1/operator-links/c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9',
  } satisfies OperatorMcpConfig;
  type Relay = NonNullable<OperatorMcpConfig['publicRelay']>;
  const relay = (patch: Partial<Relay>) => ({
    publicRelay: { problem: null, endsAt: null, changeWaits: false, ...patch },
  });
  const outage = `The DevChain sign-in service is not reachable. Connected apps can keep working until about ${shownTime}. If this connection drops or you restart DevChain, it comes back only when the service works again. You can remove access at any time. New VMs, helpers and wider access start when the service is back. The same is true for new projects in connected apps. You stay signed in.`;
  const paused =
    'The relay is paused until the sign-in service is back. You stay signed in. Local work continues.';
  const tooOld =
    'The relay server is too old for this version of DevChain. Update the server. You stay signed in.';
  const heldInOutage =
    'Your change is saved here. Access that you removed has ended. New access starts when the sign-in service is back. Everything else keeps working.';
  const held =
    'Your change is saved here. Access that you removed has ended. New access starts when the sign-in service has confirmed it. After many quick changes, this can take up to about a minute. Everything else keeps working.';
  const down = 'sign-in-unreachable';

  it.each([
    ['an open tunnel in an outage', relay({ problem: down, endsAt }), outage],
    [
      'a held change in an outage',
      relay({ problem: down, endsAt, changeWaits: true }),
      outage + heldInOutage,
    ],
    ['a held change', relay({ changeWaits: true }), held],
    [
      'an outage without a tunnel',
      { publicStatus: 'connecting', ...relay({ problem: down }) },
      paused,
    ],
    [
      'an old server',
      { publicStatus: 'connecting', ...relay({ problem: 'server-too-old' }) },
      tooOld,
    ],
  ] as const)('explains %s under Public access and under OAuth', async (_name, patch, text) => {
    fetchMock.mockResolvedValue(response({ ...on, ...patch }));
    renderCard();
    const notice = async (region: string) =>
      (
        await within(await screen.findByRole('region', { name: region })).findAllByRole('status')
      ).map(({ textContent }) => textContent);
    expect(await notice('Public access')).toContain(text);
    selectMethod('OAuth Connections');
    expect(await notice('OAuth Connections')).toEqual([text]);
    // Nobody has to sign in again, and no dialog asks for anything.
    expect(screen.queryByRole('button', { name: /sign in/i })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows nothing while the relay works, or while only the phone uses an open tunnel', async () => {
    for (const settings of [
      on,
      { ...config, ...relay({ problem: down, endsAt, changeWaits: true }) },
      { ...on, claimedHost: true, ...relay({ problem: down }) },
    ]) {
      fetchMock.mockResolvedValue(response(settings));
      const { unmount } = renderCard();
      await screen.findByRole('switch', { name: 'Public access' });
      expect(document.body).not.toHaveTextContent(/sign-in service|is saved here/);
      unmount();
    }
  });

  it('shows the paused relay also while Public access is off, because the phone uses it too', async () => {
    fetchMock.mockResolvedValue(response({ ...config, ...relay({ problem: down }) }));
    renderCard();
    const card = within(await screen.findByRole('region', { name: 'Public access' }));
    expect(card.getByText(paused)).toBeVisible();
  });

  it.each(['waiting', 'approved'])('explains the wait next to an %s helper', async (state) => {
    const helper = {
      pendingId: 'test',
      kid: '1a2b3c4d'.repeat(4),
      label: 'Workstation',
      safetyCode: '123456',
      createdAt: 0,
      approvedAt: '2026-02-01T10:20:30.000Z',
      lastSeenAt: '2026-02-02T10:20:30.000Z',
    };
    let list = [helper];
    fetchMock.mockResolvedValue(
      response({ ...on, ...relay({ problem: down, endsAt, changeWaits: true }) }),
    );
    helperFetchMock.mockImplementation(async (url) =>
      response(url === helpersUrl + (state === 'waiting' ? '/pending' : '') ? list : []),
    );
    const { unmount } = renderCard();
    await expand('End-to-end encrypted access');
    expect(await screen.findByText('Workstation')).toBeVisible();
    const notes = () =>
      screen
        .getAllByRole('note')
        .filter(({ textContent }) => textContent === outage + heldInOutage);
    expect(notes()).toHaveLength(1);
    unmount();
    list = [];
    renderCard();
    await expand('End-to-end encrypted access');
    expect(await screen.findByText('No approved helpers.')).toBeVisible();
    expect(notes()).toHaveLength(0);
  });
});

it.each([
  ['configured development backend', 'http://127.0.0.1:39123'],
  ['production page origin', ''],
])('uses the %s in the displayed endpoint and all client examples', async (_label, devOrigin) => {
  Object.defineProperty(globalThis, '__DEVCHAIN_DEV_API_ORIGIN__', {
    value: devOrigin,
    configurable: true,
  });
  try {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(response(config));
    renderCard('local');
    const url = new URL('/operator/mcp', devOrigin || window.location.origin).href;
    const local = within(await screen.findByRole('region', { name: 'Local access' }));
    expect(local.getByText(url)).toBeVisible();
    const copy = jest.spyOn(navigator.clipboard, 'writeText');
    await user.click(local.getByRole('button', { name: 'Copy URL' }));
    expect(copy).toHaveBeenCalledWith(url);
    expect(local.queryByRole('tablist', { name: 'MCP client' })).not.toBeInTheDocument();
    await user.click(local.getByText('Client setup'));
    const tabs = within(await local.findByRole('tablist', { name: 'MCP client' }));
    expect(tabs.getByRole('tab', { name: 'Claude Code', selected: true })).toBeVisible();
    expect(getSnippet(local.getByRole('tabpanel', { name: 'Claude Code' }))).toBe(
      `claude mcp add --transport http devchain-operator ${url}`,
    );
    await user.click(tabs.getByRole('tab', { name: 'Codex' }));
    expect(getSnippet(local.getByRole('tabpanel', { name: 'Codex' }))).toBe(
      `codex mcp add devchain-operator --url ${url}`,
    );
    await user.click(tabs.getByRole('tab', { name: 'Cursor' }));
    expect(JSON.parse(getSnippet(local.getByRole('tabpanel', { name: 'Cursor' })))).toEqual({
      mcpServers: { 'devchain-operator': { url } },
    });
  } finally {
    Reflect.deleteProperty(globalThis, '__DEVCHAIN_DEV_API_ORIGIN__');
  }
});

it('shows remote setup for each client with the remote entry name and a token reference', async () => {
  const user = userEvent.setup();
  const url = 'https://your-proxy.example/operator-remote/mcp';
  fetchMock.mockResolvedValue(response({ ...config, remoteEnabled: true, hasToken: true }));
  renderCard();
  await waitFor(() =>
    expect(screen.getByRole('link', { name: 'Advanced' })).toHaveAccessibleDescription(
      'Proxy active',
    ),
  );
  selectMethod('Advanced');
  const remote = within(await screen.findByRole('region', { name: 'Custom HTTPS proxy' }));
  expect(remote.getByText(url)).toBeVisible();
  expect(remote.getByRole('note')).toHaveTextContent(/Use an HTTPS reverse proxy or tunnel/);
  await user.click(remote.getByText('Client setup'));
  const tabs = within(await remote.findByRole('tablist', { name: 'MCP client' }));

  const claudeCode = remote.getByRole('tabpanel', { name: 'Claude Code' });
  const hint = within(claudeCode).getByText('.mcp.json');
  expect(hint.parentElement).toHaveTextContent('Add the entry to .mcp.json in your project.');
  expect(JSON.parse(getSnippet(claudeCode))).toEqual({
    mcpServers: {
      'devchain-operator-remote': {
        type: 'http',
        url,
        headers: { Authorization: 'Bearer ${DEVCHAIN_OPERATOR_TOKEN}' },
      },
    },
  });
  await user.click(tabs.getByRole('tab', { name: 'Codex' }));
  expect(getSnippet(remote.getByRole('tabpanel', { name: 'Codex' }))).toBe(
    `codex mcp add devchain-operator-remote --url ${url} --bearer-token-env-var DEVCHAIN_OPERATOR_TOKEN`,
  );
  await user.click(tabs.getByRole('tab', { name: 'Cursor' }));
  expect(JSON.parse(getSnippet(remote.getByRole('tabpanel', { name: 'Cursor' })))).toEqual({
    mcpServers: {
      'devchain-operator-remote': {
        url,
        headers: { Authorization: 'Bearer ${env:DEVCHAIN_OPERATOR_TOKEN}' },
      },
    },
  });
});

it('waits for home settings before offering activation and shows proxy settings only in Advanced', async () => {
  const initial = pendingResponse();
  fetchMock.mockReturnValueOnce(initial.promise);
  renderCard();
  expect(screen.queryByRole('switch')).toBeNull();
  initial.respond(response(config));
  expect(await screen.findByRole('switch', { name: 'Public access' })).toBeEnabled();
  expect(screen.queryByRole('switch', { name: 'Custom HTTPS proxy' })).toBeNull();
  selectMethod('Advanced');
  const proxy = screen.getByRole('switch', { name: 'Custom HTTPS proxy' });
  expect(proxy).toBeDisabled();
  expect(proxy).toHaveAccessibleDescription(/Create an access token/);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('reads and updates the home switch with a VM project open', async () => {
  fetchMock
    .mockResolvedValueOnce(response(config))
    .mockResolvedValueOnce(response({ ...config, localEnabled: false }));
  renderCard('local');
  const local = await screen.findByRole('switch', { name: 'Local access' });
  expect(local).toBeChecked();
  fireEvent.click(local);
  await waitFor(() => expect(local).not.toBeChecked());
  expect(screen.queryByRole('button', { name: 'Client setup' })).toBeNull();
  expect(fetchMock).toHaveBeenNthCalledWith(1, configUrl, {});
  expect(fetchMock).toHaveBeenNthCalledWith(
    2,
    configUrl,
    expect.objectContaining({ method: 'PUT', body: JSON.stringify({ localEnabled: false }) }),
  );
});

it('updates the token controls after creating a token', async () => {
  const token = 'dco_fixture';
  const tokenCreatedAt = '2026-01-01T00:00:00.000Z';
  fetchMock
    .mockResolvedValueOnce(response(config))
    .mockResolvedValueOnce(response({ token, tokenCreatedAt }))
    .mockResolvedValueOnce(response({ ...config, hasToken: true, tokenCreatedAt }));
  renderCard();
  selectMethod('Advanced');
  const card = within(await screen.findByRole('region', { name: 'Custom HTTPS proxy' }));
  expect(card.getByText('No token')).toBeVisible();
  fireEvent.click(card.getByRole('button', { name: 'Create token' }));
  expect(await card.findByRole('button', { name: 'Replace token' })).toBeVisible();
  const date = card.getByText(new Date(tokenCreatedAt).toLocaleString());
  expect(date).toHaveAttribute('datetime', tokenCreatedAt);
  expect(date.parentElement).toHaveTextContent(/^Created /);
  expect(fetchMock).toHaveBeenCalledWith(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"createOnly":true}',
  });
});

it('refreshes the token card when another window has already created a token', async () => {
  const message = 'An Operator MCP token already exists. Replace it to create a new one.';
  const tokenCreatedAt = '2026-01-01T00:00:00.000Z';
  fetchMock
    .mockResolvedValueOnce(response(config))
    .mockResolvedValueOnce(refused(message, 'OPERATOR_TOKEN_EXISTS'))
    .mockResolvedValueOnce(response({ ...config, hasToken: true, tokenCreatedAt }));
  const { onTokenCreated } = renderCard();
  selectMethod('Advanced');

  fireEvent.click(await screen.findByRole('button', { name: 'Create token' }));

  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Replace token' })).toBeEnabled());
  expect(screen.getByText(new Date(tokenCreatedAt).toLocaleString())).toHaveAttribute(
    'datetime',
    tokenCreatedAt,
  );
  expect(fetchMock).toHaveBeenNthCalledWith(3, configUrl, {});
  expect(onTokenCreated).not.toHaveBeenCalled();
});

// The component test exercises both the proxy controls and the home query after a stale write.
it.each(['immediate', 'retry'])(
  'reconciles a removed proxy token after a conflict with %s reload',
  async (reload) => {
    fetchMock
      .mockResolvedValueOnce(response({ ...config, hasToken: true }))
      .mockResolvedValueOnce(refused('dco_private_response', 'OPERATOR_TOKEN_REQUIRED'));
    if (reload === 'retry') fetchMock.mockRejectedValueOnce(new Error('offline'));
    fetchMock.mockResolvedValueOnce(response(config));
    const { client } = renderCard();
    selectMethod('Advanced');
    const proxy = await screen.findByRole('switch', { name: 'Custom HTTPS proxy' });
    fireEvent.click(proxy);

    expect(await screen.findByText(/create an access token in advanced settings/i)).toBeVisible();
    if (reload === 'retry') {
      const retry = await screen.findByRole('button', { name: 'Retry loading settings' });
      expect(proxy).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Replace token' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Remove token' })).toBeDisabled();
      fireEvent.click(retry);
    }

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create token' })).toBeEnabled());
    expect(proxy).toBeDisabled();
    expect(proxy).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Remove token' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(
      reload === 'retry' ? ['GET', 'PUT', 'GET', 'GET'] : ['GET', 'PUT', 'GET'],
    );
    expect(client.getMutationCache().getAll()[0].state.error?.message).not.toContain(
      'dco_private_response',
    );
  },
);

it.each([
  ['Replace token', 'POST', /Update every client using the public link or your custom HTTPS proxy/],
  [
    'Remove token',
    'DELETE',
    /Public access keeps its current setting and approved encrypted devices keep their access/,
  ],
] as const)('confirms %s before sending a request', async (action, method, description) => {
  const user = userEvent.setup();
  fetchMock
    .mockResolvedValueOnce(response({ ...config, hasToken: true }))
    .mockResolvedValueOnce(
      response(
        method === 'POST'
          ? { token: 'dco_fixture', tokenCreatedAt: '2026-01-01T00:00:00.000Z' }
          : config,
      ),
    )
    .mockResolvedValue(response({ ...config, hasToken: true }));
  renderCard();
  selectMethod('Advanced');
  const card = within(await screen.findByRole('region', { name: 'Custom HTTPS proxy' }));
  expect(card.getByText('Token active')).toBeVisible();
  const button = card.getByRole('button', { name: action });

  await user.click(button);
  const dialog = within(screen.getByRole('dialog', { name: `${action}?` }));
  expect(dialog.getByText(description)).toBeVisible();
  await user.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(button).toHaveFocus());

  await user.click(button);
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: action }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(tokenUrl, { method }));
});

it('allows changing destructive call confirmation on a claimed VM', async () => {
  const claimed = { ...config, claimedHost: true, confirmDestructive: false };
  fetchMock
    .mockResolvedValueOnce(response(claimed))
    .mockResolvedValueOnce(response({ ...claimed, confirmDestructive: true }));
  renderCard();
  selectMethod('Advanced');
  const confirmation = await screen.findByRole('switch', { name: 'Ask before destructive calls' });
  expect(confirmation).toBeVisible();
  expect(confirmation).not.toBeChecked();
  expect(confirmation).toHaveAccessibleDescription(/The server does not enforce it/);
  fireEvent.click(confirmation);
  await waitFor(() => expect(confirmation).toBeChecked());
  expect(fetchMock).toHaveBeenLastCalledWith(
    configUrl,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ confirmDestructive: true }),
    }),
  );
});

it('reads and writes the code reading switch on home', async () => {
  fetchMock
    .mockResolvedValueOnce(response(config))
    .mockResolvedValueOnce(response({ ...config, codeReadingEnabled: false }));
  renderCard();
  selectMethod('Advanced');
  const codeReading = await screen.findByRole('switch', { name: 'Allow code reading' });
  expect(codeReading).toBeChecked();
  expect(codeReading).toHaveAccessibleDescription(/DevChain Cloud accepts it/);
  fireEvent.click(codeReading);
  await waitFor(() => expect(codeReading).not.toBeChecked());
  expect(fetchMock).toHaveBeenLastCalledWith(
    configUrl,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ codeReadingEnabled: false }),
    }),
  );
});

it('hides the remote access, token card, and allowlist editor on a claimed VM', async () => {
  fetchMock.mockResolvedValue(response({ ...config, claimedHost: true, hasToken: true }));
  renderCard();
  selectMethod('Local access');
  expect(await screen.findByRole('switch', { name: 'Local access' })).toBeVisible();
  selectMethod('Advanced');
  expect(screen.queryByRole('region', { name: 'Custom HTTPS proxy' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Allow code reading' })).not.toBeInTheDocument();
  selectMethod('Public access');
  expect(screen.queryByRole('button', { name: 'Allowed IP addresses' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Allowed IP addresses' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save allowed addresses' })).not.toBeInTheDocument();
});

// Render the real card with its query client to prove that home HTTP responses reach the
// controls, accessible labels, and clipboard without launching the backend or a browser.
describe('Operator MCP public access', () => {
  const publicConfig = { ...config, hasToken: true };
  const connectedConfig: OperatorMcpConfig = {
    ...publicConfig,
    publicEnabled: true,
    tokenAccessEnabled: true,
    hasPublicLink: true,
    publicStatus: 'active',
    publicPublishState: 'accepted',
    publicUrlBase: 'https://bridge.example/v1/operator-links/c65e5fe4-a00d-403b-bdad-7a4ec8fe2cb9',
  };
  const firstLinkId = `dcl_${'a'.repeat(43)}`;
  const nextLinkId = `dcl_${'b'.repeat(43)}`;
  const fullUrl = `${connectedConfig.publicUrlBase}/${firstLinkId}/mcp`;

  const shortUrl = 'https://bridge.example/…/mcp';
  const appHome = {
    ...config,
    publicProgressSupported: true,
    publicProgressReference: 'ABCD-1234-EF12-4321',
    publicProgressPublishState: 'pending',
    publicUrlBase: connectedConfig.publicUrlBase,
  } satisfies OperatorMcpConfig;

  const appRegion = () => within(screen.getByRole('region', { name: 'OAuth Connections' }));
  const workspaceHome = {
    ...appHome,
    publicEnabled: true,
    publicStatus: 'active',
    publicPublishState: 'accepted',
    publicProgressSupported: false,
    publicPermissionsSupported: true,
    publicPermissionsEnabled: false,
    publicControlEnabled: false,
    publicPermissionsRevision: 'e'.repeat(64),
    publicPermissionsPublishState: 'pending',
  } satisfies OperatorMcpConfig;
  const readReady = {
    ...workspaceHome,
    publicPermissionsEnabled: true,
    publicPermissionsPublishState: 'accepted',
  } satisfies OperatorMcpConfig;
  const permissionsUrl = '/api/operator-mcp/permissions';

  // The card runs with an active remote binding. Only the Home API may receive these changes.
  it('updates just the VM project on Home and waits for confirmation', async () => {
    fetchMock.mockResolvedValue(response(readReady));
    const local = { id: 'local', name: 'Local', workspace: 'Main', remote: null, enabled: true };
    const vm = {
      id: 'project-fixture',
      name: 'Remote',
      workspace: 'Main',
      remote: 'VM 1',
      enabled: true,
    };
    const next = { unreadable: false, projects: [local, { ...vm, enabled: false }] };
    const pending = pendingResponse();
    routineFetch
      .mockResolvedValueOnce(response({ unreadable: false, projects: [local, vm] }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(response(next));
    renderCard('oauth');
    const remote = await appRegion().findByRole('switch', { name: /routine questions for Remote/ });
    expect(remote).toBeChecked();
    fireEvent.click(remote);
    await waitFor(() => expect(remote).toBeDisabled());
    expect(routineFetch).toHaveBeenCalledWith(
      routineUrl,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ projectId: vm.id, enabled: false }),
      }),
    );
    await act(async () => pending.respond(response(next)));
    await waitFor(() => expect(remote).toBeEnabled());
    expect(remote).not.toBeChecked();
    expect(appRegion().getByRole('switch', { name: /routine questions for Local/ })).toBeChecked();
  });

  // Exercise the real portaled confirmation and ensure cancel never submits a repair.
  it('locks unreadable switches and confirms a repair that leaves all projects off', async () => {
    fetchMock.mockResolvedValue(response(readReady));
    const projects = [
      { id: 'p', name: 'Project', workspace: 'Main', remote: null, enabled: false },
    ];
    routineFetch
      .mockResolvedValueOnce(response({ unreadable: true, projects }))
      .mockResolvedValue(response({ unreadable: false, projects }));
    renderCard('oauth');
    const repair = await screen.findByRole('button', { name: 'Repair settings' });
    const toggle = appRegion().getByRole('switch', { name: /routine questions for Project/ });
    expect(toggle).toBeDisabled();
    fireEvent.click(repair);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(routineFetch).toHaveBeenCalledTimes(1);
    fireEvent.click(repair);
    fireEvent.click(screen.getByRole('button', { name: 'Repair and keep all off' }));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(routineFetch).toHaveBeenCalledWith(
      routineUrl,
      expect.objectContaining({ method: 'PUT', body: '{"repair":true}' }),
    );
  });

  // MemoryRouter exercises history changes while a portaled dialog owns keyboard focus.
  it.each([
    ['Public access', 'switch', 'Public access'],
    ['Public access', 'button', 'Replace token'],
    ['Public access', 'button', 'Revoke Workstation'],
    ['OAuth Connections', 'button', 'Enable Full'],
    ['Advanced', 'switch', 'Custom HTTPS proxy'],
    ['Advanced', 'button', 'Remove token'],
  ])(
    'dismisses the %s confirmation for %s %s on Back without replaying it on Forward',
    async (method, role, name) => {
      fetchMock.mockResolvedValue(
        response({
          ...readReady,
          hasToken: true,
          remoteEnabled: true,
          tokenAccessEnabled: true,
        }),
      );
      helperFetchMock.mockImplementation(async (url) =>
        response(
          url === helpersUrl
            ? [
                {
                  kid: '1a2b3c4d'.repeat(4),
                  label: 'Workstation',
                  approvedAt: '2026-02-01T10:20:30.000Z',
                  lastSeenAt: '2026-02-02T10:20:30.000Z',
                },
              ]
            : [],
        ),
      );
      const { go } = renderCard('local');
      await screen.findByRole('switch', { name: 'Local access' });
      selectMethod(method);
      if (name === 'Revoke Workstation') await expand('End-to-end encrypted access');
      fireEvent.click(await screen.findByRole(role, { name }));
      expect(await screen.findByRole('dialog')).toBeVisible();
      await go(-1);
      await waitFor(() =>
        expect(screen.getByRole('link', { name: 'Local access', current: 'page' })).toHaveFocus(),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      await go(1);
      expect(screen.getByRole('link', { name: method, current: 'page' })).toBeVisible();
      expect(screen.getByRole(role, { name })).toBeVisible();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(helperFetchMock.mock.calls.every(([, options]) => !options.method)).toBe(true);
    },
  );

  // The method link and helper list must observe one Home request, even with Public hidden.
  it('surfaces pending helpers on the Public link and preserves an unsaved draft across methods', async () => {
    fetchMock.mockResolvedValue(response(readReady));
    helperFetchMock.mockImplementation(async (url) =>
      response(
        url === helpersUrl + '/pending'
          ? [{ pendingId: 'test', label: 'Workstation', createdAt: 0, safetyCode: '123456' }]
          : [],
      ),
    );
    renderCard('local');
    const link = screen.getByRole('link', { name: 'Public access' });
    await waitFor(() => expect(link).toHaveAccessibleDescription(/Active.*1 pending request/));
    expect(screen.queryByRole('switch', { name: 'Public access' })).toBeNull();
    fireEvent.click(link);
    await expand('End-to-end encrypted access');
    expect(screen.getByText('Workstation')).toBeVisible();
    await expand('Allowed IP addresses');
    const addresses = { name: 'Allowed IP addresses' };
    fireEvent.change(screen.getByRole('textbox', addresses), { target: { value: '192.0.2.3' } });
    selectMethod('Advanced');
    expect(screen.queryByRole('textbox', addresses)).toBeNull();
    fireEvent.click(link);
    expect(screen.getByRole('textbox', addresses)).toHaveValue('192.0.2.3');
    expect(
      helperFetchMock.mock.calls.filter(([url]) => url === helpersUrl + '/pending'),
    ).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the OAuth entry during loading and stale Home reads and recovers without a write', async () => {
    const initial = pendingResponse();
    fetchMock
      .mockReturnValueOnce(initial.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(response(readReady));
    const { client } = renderCard('oauth');
    expect(appRegion().getByText('Checking')).toBeVisible();
    await act(async () => initial.respond(response(readReady)));
    expect(await appRegion().findByRole('button', { name: 'Copy app URL' })).toBeEnabled();
    await act(async () => {
      await client.invalidateQueries({ queryKey: operatorMcpConfigKey });
    });
    const retry = await screen.findByRole('button', { name: 'Retry loading settings' });
    for (const link of within(
      screen.getByRole('navigation', { name: 'Connection methods' }),
    ).getAllByRole('link')) {
      expect(link).toHaveAccessibleDescription('Unavailable');
    }
    expect(appRegion().queryByRole('button', { name: 'Copy app URL' })).toBeNull();
    expect(appRegion().queryByRole('link')).toBeNull();
    fireEvent.click(retry);
    expect(await appRegion().findByText('Read only ready')).toBeVisible();
    expect(fetchMock.mock.calls.every(([url]) => url === configUrl)).toBe(true);
  });

  it.each([
    ['connecting', { publicPermissionsSupported: null }, 'Connecting'],
    ['signed out', { publicEnableBlocker: 'not-signed-in' }, 'Signed out'],
    ['claimed VM', { claimedHost: true }, 'Managed on Home'],
    ['unsupported', { publicStatus: 'unsupported' }, 'Unsupported'],
    ['missing publication', { publicPermissionsPublishState: undefined }, 'Unavailable'],
    ['missing revision', { publicPermissionsRevision: null }, 'Unavailable'],
    ['pending base', { publicPublishState: 'pending' }, 'Pending sync'],
    ['pending permissions', { publicPermissionsPublishState: 'pending' }, 'Pending sync'],
    [
      'paused',
      { publicEnabled: false, publicStoppedAt: '2026-02-01T10:00:00Z' },
      'Stopped from phone',
    ],
    ['invalid bridge', { publicUrlBase: 'http://bridge.example' }, 'HTTPS required'],
  ] as const)('shows %s without offering the OAuth URL', async (reason, patch, label) => {
    fetchMock.mockResolvedValue(response({ ...readReady, ...patch }));
    renderCard('oauth');
    expect(await appRegion().findByText(label)).toBeVisible();
    expect(screen.getByRole('link', { name: 'OAuth Connections' })).toHaveAccessibleDescription(
      label,
    );
    expect(appRegion().queryByRole('button', { name: 'Copy app URL' })).toBeNull();
    if (reason.startsWith('pending'))
      expect(appRegion().getByRole('button', { name: 'Enable Full' })).toBeDisabled();
    else expect(appRegion().queryByRole('button', { name: 'Enable Full' })).toBeNull();
  });

  it('enables Read on Home with the opaque disabled revision, then explicitly confirms Full and pauses both', async () => {
    let current: OperatorMcpConfig = workspaceHome;
    const user = userEvent.setup();
    const writes: unknown[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      if (url === configUrl) return response(current);
      if (url !== permissionsUrl || init.method !== 'PUT')
        throw new Error('Expected Home permissions');
      const body = JSON.parse(init.body);
      writes.push(body);
      current = {
        ...current,
        publicPermissionsEnabled: body.enabled,
        publicControlEnabled: body.controlEnabled,
        publicPermissionsRevision: String(writes.length).repeat(64),
        publicPermissionsPublishState: body.enabled ? 'accepted' : 'pending',
      };
      return response(current);
    });
    const { onTokenCreated } = renderCard('oauth');
    const card = appRegion();
    expect(await card.findByText('Workspace access off')).toBeVisible();
    expect(card.queryByRole('button', { name: 'Copy app URL' })).toBeNull();
    await user.click(card.getByRole('button', { name: 'Enable Read only' }));
    expect(await card.findByText('Read only ready')).toBeVisible();
    expect(writes[0]).toEqual({
      enabled: true,
      controlEnabled: false,
      expectedPublicVersion: workspaceHome.publicVersion,
      expectedPermissionsRevision: workspaceHome.publicPermissionsRevision,
      expectedStoppedAt: null,
      expectedPermissionsSupported: true,
    });
    const enableFull = card.getByRole('button', { name: 'Enable Full' });
    await user.click(enableFull);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(enableFull).toHaveFocus());
    expect(writes).toHaveLength(1);
    await user.click(enableFull);
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Enable Full' }),
    );
    expect(await card.findByText('Full ready')).toBeVisible();
    expect(card.getAllByRole('button', { name: 'Copy app URL' })).toHaveLength(1);
    expect(writes[1]).toMatchObject({
      enabled: true,
      controlEnabled: true,
      expectedPermissionsRevision: '1'.repeat(64),
    });
    await user.click(card.getByRole('button', { name: 'Pause workspace access' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Pause workspace access' }),
    );
    expect(await card.findByText('Workspace access off')).toBeVisible();
    expect(writes[2]).toMatchObject({
      enabled: false,
      controlEnabled: false,
      expectedPermissionsRevision: '2'.repeat(64),
    });
    expect(onTokenCreated).not.toHaveBeenCalled();
  });

  it.each([
    ['Turn off Full', { enabled: true, controlEnabled: false }],
    ['Pause workspace access', { enabled: false, controlEnabled: false }],
  ])('offers "%s" while another change waits for Cloud', async (name, expected) => {
    const waiting = {
      ...readReady,
      publicControlEnabled: true,
      publicStatus: 'pending',
      publicPublishState: 'pending',
      publicPermissionsPublishState: 'pending',
    };
    fetchMock.mockResolvedValue(response(waiting));
    renderCard('oauth');
    fireEvent.click(await appRegion().findByRole('button', { name }));
    const dialog = screen.queryByRole('dialog');
    if (dialog) fireEvent.click(within(dialog).getByRole('button', { name }));
    await waitFor(() => {
      const write = fetchMock.mock.calls.find(([url]) => url === permissionsUrl);
      expect(JSON.parse(write![1].body)).toMatchObject(expected);
    });
  });

  it('refreshes after encrypted-only setup and waits for accepted Public access before a permissions write', async () => {
    const off = {
      ...workspaceHome,
      publicEnabled: false,
      publicStatus: 'off',
      publicPublishState: 'pending',
    };
    const pending = { ...workspaceHome, publicStatus: 'pending', publicPublishState: 'pending' };
    const accepted = {
      ...workspaceHome,
      publicVersion: 'b'.repeat(64),
      publicPermissionsRevision: 'c'.repeat(64),
    };
    fetchMock
      .mockResolvedValueOnce(response(off))
      .mockResolvedValueOnce(response({ config: workspaceHome, linkId: null, token: null }))
      .mockResolvedValueOnce(response(pending))
      .mockResolvedValueOnce(response(accepted))
      .mockResolvedValue(response(readReady));
    const { onTokenCreated } = renderCard('oauth');
    const card = appRegion();
    fireEvent.click(await card.findByRole('button', { name: 'Turn on for apps' }));
    await card.findByText('Pending sync');
    expect(card.queryByRole('button', { name: 'Enable Read only' })).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([configUrl, enableUrl, configUrl]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).method).toBe('encrypted-only');
    fireEvent.click(card.getByRole('button', { name: 'Check again' }));
    fireEvent.click(await card.findByRole('button', { name: 'Enable Read only' }));
    await card.findByText('Read only ready');
    expect(JSON.parse(fetchMock.mock.calls[4][1].body)).toMatchObject({
      expectedPublicVersion: accepted.publicVersion,
      expectedPermissionsRevision: accepted.publicPermissionsRevision,
    });
    expect(onTokenCreated).not.toHaveBeenCalled();
  });

  it('invalidates an open Full decision on an account change and never replays a 409', async () => {
    const next = { ...readReady, publicPermissionsRevision: 'f'.repeat(64) };
    fetchMock
      .mockResolvedValueOnce(response(readReady))
      .mockResolvedValueOnce(response(next))
      .mockResolvedValueOnce(refused('stale'))
      .mockResolvedValue(response(workspaceHome));
    const { client } = renderCard('oauth');
    const card = appRegion();
    fireEvent.click(await card.findByRole('button', { name: 'Enable Full' }));
    await act(async () => {
      await client.invalidateQueries({ queryKey: operatorMcpConfigKey });
    });
    const prompt = within(screen.getByRole('dialog'));
    await prompt.findByText(/Home settings changed/);
    expect(prompt.getByRole('button', { name: 'Enable Full' })).toBeDisabled();
    fireEvent.click(prompt.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(card.getByRole('button', { name: 'Enable Full' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Enable Full' }),
    );
    expect(await card.findByText('Workspace access off')).toBeVisible();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      configUrl,
      configUrl,
      permissionsUrl,
      configUrl,
    ]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).expectedPermissionsRevision).toBe(
      next.publicPermissionsRevision,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Settings changed');
  });
  it.each([
    ['no negotiation', connectedConfig],
    ['claimed VM', { ...appHome, claimedHost: true }],
    ['unsupported bridge', { ...appHome, publicEnableBlocker: 'unsupported' }],
    ['missing origin', { ...appHome, publicUrlBase: null }],
    ['invalid origin', { ...appHome, publicUrlBase: 'invalid' }],
    ['insecure origin', { ...appHome, publicUrlBase: 'http://bridge.test' }],
    ['embedded credentials', { ...appHome, publicUrlBase: 'https://owner:secret@bridge.test' }],
  ] as const)('keeps app setup visible without unsafe links for %s', async (_, settings) => {
    fetchMock.mockResolvedValue(response(settings));
    renderCard('oauth');
    await waitFor(() => expect(appRegion().queryByText('Checking')).toBeNull());
    expect(appRegion().queryByRole('button', { name: 'Copy app URL' })).toBeNull();
    expect(appRegion().queryByRole('link')).toBeNull();
  });

  it('tracks startup and reconnect while off without changing the displayed revision', async () => {
    jest.useFakeTimers();
    try {
      let support: boolean | null = null;
      fetchMock.mockImplementation(async () =>
        response({ ...appHome, publicProgressSupported: support }),
      );
      renderCard();
      const toggle = await screen.findByRole('switch', { name: 'Public access' });
      await expand('End-to-end encrypted access');
      const checkPending = () => {
        expect(toggle).toBeDisabled();
        expect(toggle).toHaveAccessibleDescription(/checking/i);
        expect(
          screen.queryByRole('button', {
            name: /Turn on for apps|Use encrypted access only|Enable devices and apps|Allowed IP addresses/,
          }),
        ).toBeNull();
        expect(screen.getByRole('link', { name: 'Local access' })).toHaveAccessibleDescription(
          'Enabled',
        );
        expect(screen.getByRole('link', { name: 'OAuth Connections' })).toHaveAccessibleDescription(
          'Connecting',
        );
      };
      const refresh = async (value: boolean | null) => {
        support = value;
        await act(() => jest.advanceTimersByTimeAsync(5000));
      };
      checkPending();
      await refresh(true);
      selectMethod('OAuth Connections');
      expect(await screen.findByRole('button', { name: /Turn on for apps/ })).toBeEnabled();
      selectMethod('Public access');
      expect(toggle).toHaveAccessibleDescription(/apps and encrypted connections/i);
      expect(toggle).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Enable devices and apps' })).toBeEnabled();
      await expand('Allowed IP addresses');
      const draft = '192.0.2.41';
      fireEvent.change(screen.getByRole('textbox', { name: 'Allowed IP addresses' }), {
        target: { value: draft },
      });
      await refresh(null);
      await waitFor(checkPending);
      await refresh(false);
      expect(
        await screen.findByRole('button', { name: 'Use encrypted access only' }),
      ).toBeEnabled();
      expect(toggle).toHaveAccessibleDescription(/create a public link and an access token/i);
      expect(
        screen.queryByRole('button', { name: /Turn on for apps|Allowed IP addresses/ }),
      ).toBeNull();
      await refresh(true);
      await expand('Allowed IP addresses');
      expect(screen.getByRole('textbox', { name: 'Allowed IP addresses' })).toHaveValue(draft);
      expect(fetchMock.mock.calls.every(([url, init]) => url === configUrl && !init.method)).toBe(
        true,
      );
    } finally {
      await restoreRealClock();
    }
  });

  it('keeps the active pause action available without claiming encrypted-only status during a reconnect', async () => {
    fetchMock.mockResolvedValue(
      response({
        ...appHome,
        publicEnabled: true,
        publicStatus: 'connecting',
        publicProgressSupported: null,
      }),
    );
    renderCard();
    const toggle = await screen.findByRole('switch', { name: 'Public access' });
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
    expect(toggle).not.toHaveAccessibleDescription(/only/i);
    expect(screen.queryByText('Encrypted only')).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByRole('button', { name: 'Turn off Public access' })).toBeEnabled();
  });

  it('recovers a stale helper choice with reads only and keeps the IP draft', async () => {
    const paused = { ...config, hasToken: true, hasPublicLink: true, tokenAccessEnabled: true };
    fetchMock
      .mockResolvedValueOnce(response(paused))
      .mockResolvedValueOnce(refused('stale', 'OPERATOR_PUBLIC_SETTINGS_CHANGED'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        response({
          ...paused,
          publicProgressSupported: true,
          publicUrlBase: appHome.publicUrlBase,
        }),
      );
    const { onTokenCreated } = renderCard();
    await expand('Allowed IP addresses');
    const input = screen.getByRole('textbox', { name: 'Allowed IP addresses' });
    fireEvent.change(input, { target: { value: '192.0.2.8' } });
    await expand('End-to-end encrypted access');
    fireEvent.click(screen.getByRole('button', { name: 'Use encrypted access only' }));
    const retry = await screen.findByRole('button', { name: 'Retry loading settings' });
    expect(screen.getByRole('switch', { name: 'Public access' })).toBeDisabled();
    expect(input).toHaveValue('192.0.2.8');
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'Enable devices and apps' })).toBeEnabled();
    expect(input).toHaveValue('192.0.2.8');
    expect(input).toHaveAccessibleDescription(/OAuth app calls/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      configUrl,
      enableUrl,
      configUrl,
      configUrl,
    ]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
      method: 'encrypted-only',
      expectedProgressSupported: false,
    });
    expect(onTokenCreated).not.toHaveBeenCalled();
  });

  it('copies the home OAuth URL and links to owner management without touching a live link', async () => {
    const user = userEvent.setup();
    const write = jest.spyOn(navigator.clipboard, 'writeText');
    const active = {
      ...connectedConfig,
      publicProgressSupported: true,
      publicProgressReference: 'A559-0E73-ADB9-8711',
      publicProgressPublishState: 'accepted',
      remoteEnabled: true,
    };
    fetchMock
      .mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(
        response({ linkId: firstLinkId, publicVersion: active.publicVersion }),
      );
    const { onTokenCreated } = renderCard();
    await screen.findByText(shortUrl);
    selectMethod('OAuth Connections');
    await screen.findByRole('link', { name: 'Connected apps' });
    expect(screen.getByText(active.publicProgressReference)).toBeVisible();
    const management = appRegion().getByRole('link', { name: 'Connected apps' });
    expect(management).toHaveAttribute('rel', 'noopener noreferrer');
    expect(management).toHaveAttribute('href', 'https://bridge.example/oauth/connected');
    expect(management).toHaveAttribute('target', '_blank');
    expect(management).toHaveAccessibleDescription(/opens in a new tab/i);
    expect(appRegion().queryByText(/last successful activity/)).toBeNull();
    expect(appRegion().queryByText(/ChatGPT/)).toBeNull();
    await user.click(appRegion().getByRole('button', { name: 'Copy app URL' }));
    expect(write).toHaveBeenLastCalledWith('https://bridge.example/v1/operator/mcp');
    await user.tab();
    expect(management).toHaveFocus();
    await expand('How approval and coverage work');
    expect(
      appRegion().getByText(/VM coverage.*last successful activity.*expiry.*offline/),
    ).toBeVisible();
    expect(appRegion().getByText(/ChatGPT/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Turn on for apps' })).toBeNull();
    selectMethod('Public access');
    expect(screen.getByText(shortUrl)).toBeVisible();
    await expand('Allowed IP addresses');
    expect(
      screen.getByRole('textbox', { name: 'Allowed IP addresses' }),
    ).toHaveAccessibleDescription(/OAuth app calls.*public token link/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([configUrl, publicLinkUrl]);
    expect(onTokenCreated).not.toHaveBeenCalled();
  });

  it('starts apps without creating a manual token and retries a stale paused link only on request', async () => {
    const user = userEvent.setup();
    const paused = {
      ...appHome,
      hasPublicLink: true,
      hasToken: true,
      remoteEnabled: true,
      tokenAccessEnabled: true,
    };
    const stopped = {
      ...paused,
      hasPublicLink: false,
      tokenAccessEnabled: false,
      publicStoppedAt: '2026-02-01T10:00:00Z',
      publicVersion: 'c'.repeat(64),
    };
    const active = {
      ...stopped,
      publicStoppedAt: null,
      publicEnabled: true,
      publicStatus: 'active',
      publicPublishState: 'accepted',
    };
    fetchMock
      .mockResolvedValueOnce(response(paused))
      .mockResolvedValueOnce(refused('stale'))
      .mockResolvedValueOnce(response(stopped))
      .mockResolvedValueOnce(response({ config: active, linkId: null, token: null }))
      .mockResolvedValueOnce(response(active));
    const { onTokenCreated } = renderCard('oauth');
    await screen.findByRole('link', { name: 'Connected apps' });
    const enable = screen.getByRole('button', { name: 'Turn on for apps' });
    expect(enable).toHaveAccessibleDescription(/saved link.*proxy/i);
    await user.click(enable);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Settings changed. Review and try again.',
    );
    await waitFor(() => expect(enable).toBeEnabled());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await user.click(enable);
    selectMethod('Public access');
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Public access' })).toBeChecked(),
    );
    for (const [index, snapshot] of [
      [2, paused],
      [4, stopped],
    ] as const) {
      expect(fetchMock).toHaveBeenNthCalledWith(
        index,
        enableUrl,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            method: 'encrypted-only',
            expectedPublicVersion: snapshot.publicVersion,
            expectedStoppedAt: snapshot.publicStoppedAt,
            expectedProgressSupported: true,
          }),
        }),
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(onTokenCreated).not.toHaveBeenCalled();
    expect(screen.queryByText('Encrypted only')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Public access' })).toHaveAccessibleDescription(
      /app.*public link.*off/i,
    );
    selectMethod('Advanced');
    expect(screen.getByRole('switch', { name: 'Custom HTTPS proxy' })).toBeChecked();
  });

  const vm = {
    id: 'build-vm',
    name: 'Build VM',
    online: true,
    version: '1.0.0',
    versionMatches: true,
  };
  const readyVm = {
    remoteId: vm.id,
    appliedRevision: 'revision',
    version: 'current',
    bound: true,
    eligible: true,
    lastConnection: null,
  } satisfies OperatorMcpConfig['publicVmStatuses'][number];
  const fallbackConfig = {
    ...publicConfig,
    publicEnabled: true,
    tokenAccessEnabled: true,
    publicVersion: 'current',
    publicFallbackSupported: true,
    publicPublishState: 'accepted',
  } satisfies OperatorMcpConfig;

  // The card combines home queries, offer expiry and client controls in one view.
  it('retries and expires setup without changing an active link or proxy', async () => {
    jest.useFakeTimers();
    try {
      const current = { ...connectedConfig, remoteEnabled: true };
      fetchMock.mockImplementation(async (url) =>
        response(
          url === configUrl
            ? current
            : { linkId: firstLinkId, publicVersion: current.publicVersion },
        ),
      );
      let attempts = 0;
      helperFetchMock.mockImplementation(async (url) => {
        if (url !== helpersUrl + '/offer') return response([]);
        if (++attempts === 1) return refused('Setup unavailable');
        return response({ installBlock: 'setup fixture', expiresAt: Date.now() + 1000 });
      });
      const { onTokenCreated } = renderCard();
      expect(await screen.findByText(shortUrl)).toBeVisible();
      await expand('End-to-end encrypted access');
      expect(attempts).toBe(0);
      fireEvent.click(screen.getByRole('button', { name: 'Add helper' }));
      expect(await screen.findByText('Setup unavailable')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Add helper' }));
      expect(await screen.findByText('setup fixture')).toBeVisible();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1100);
      });
      expect(screen.queryByText('setup fixture')).not.toBeInTheDocument();
      expect(attempts).toBe(2);
      expect(screen.getByText(shortUrl)).toBeVisible();
      selectMethod('Advanced');
      expect(screen.getByRole('switch', { name: 'Custom HTTPS proxy' })).toBeChecked();
      expect(onTokenCreated).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [configUrl, undefined],
        [publicLinkUrl, undefined],
      ]);
    } finally {
      await restoreRealClock();
    }
  });

  it('shows VM readiness and helper setup without link controls for encrypted access', async () => {
    remotesFetchMock.mockResolvedValue(response({ items: [vm], total: 1 }));
    fetchMock.mockResolvedValue(
      response({
        ...fallbackConfig,
        tokenAccessEnabled: false,
        publicStatus: 'pending',
        publicPublishState: 'pending',
        publicUrlBase: connectedConfig.publicUrlBase,
        publicVmStatuses: [readyVm],
      }),
    );
    renderCard();
    await expand('End-to-end encrypted access');
    expect(screen.getByRole('button', { name: 'Add helper' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Allowed IP addresses' })).not.toBeInTheDocument();
    await expand('Connection details');
    expect(await screen.findByText('Settings pending')).toBeVisible();
  });

  it.each([
    ['Ready', readyVm],
    ['Settings pending', { ...readyVm, version: 'previous' }],
    ['Not signed in to DevChain Cloud', { ...readyVm, bound: false, eligible: null }],
    ['Not signed in to DevChain Cloud with this account', { ...readyVm, eligible: false }],
    ['Checking DevChain Cloud', { ...readyVm, eligible: null }],
    ['Offline or another DevChain version', undefined],
  ] as const)('shows %s for a registered VM', async (message, vmStatus) => {
    remotesFetchMock.mockResolvedValue(response({ items: [vm], total: 1 }));
    fetchMock.mockResolvedValue(
      response({ ...fallbackConfig, publicVmStatuses: vmStatus ? [vmStatus] : [] }),
    );
    renderCard();
    await expand('Connection details');

    const list = await screen.findByRole('list', { name: 'VMs' });
    expect(screen.getByRole('heading', { name: 'VMs', level: 4 })).toBeVisible();
    const row = within(list).getByRole('listitem');
    expect(within(row).getByText(vm.name)).toBeVisible();
    expect(within(row).getByText(message)).toBeVisible();
  });

  it('shows only the off message for registered VMs when Public access is off', async () => {
    remotesFetchMock.mockResolvedValue(response({ items: [vm], total: 1 }));
    fetchMock.mockResolvedValue(
      response({ ...fallbackConfig, publicEnabled: false, publicVmStatuses: [readyVm] }),
    );
    renderCard();
    await expand('Connection details');

    const section = within(await screen.findByRole('region', { name: 'Public access' }));
    expect(
      await section.findByText('Public access is off. The VMs do not answer the link.'),
    ).toBeVisible();
    expect(section.queryByRole('list', { name: 'VMs' })).not.toBeInTheDocument();
    expect(section.queryByText(/sign(ed)? in to DevChain Cloud/i)).not.toBeInTheDocument();
  });

  it('keeps a previously accepted VM pending until the bridge accepts the current publication', async () => {
    const configWithVm = { ...fallbackConfig, publicVmStatuses: [readyVm] };
    remotesFetchMock.mockResolvedValue(response({ items: [vm], total: 1 }));
    fetchMock.mockResolvedValue(response({ ...configWithVm, publicPublishState: 'pending' }));
    const { client } = renderCard();
    await expand('Connection details');

    const list = await screen.findByRole('list', { name: 'VMs' });
    expect(within(list).getByText('Settings pending')).toBeVisible();
    const waiting = 'Waiting for DevChain Cloud to accept the new settings.';
    expect(screen.getByText(waiting)).toBeVisible();

    fetchMock.mockResolvedValue(response(configWithVm));
    await act(async () => {
      await client.invalidateQueries({ queryKey: operatorMcpConfigKey });
    });

    expect(await within(list).findByText('Ready')).toBeVisible();
    expect(screen.queryByText(waiting)).not.toBeInTheDocument();
  });

  it('lists every page of registrations and shows a cached last connection for an offline VM', async () => {
    const lastConnection = { at: '2026-01-02T03:04:00.000Z', ip: '192.0.2.1' };
    const secondVm = { ...vm, id: 'test-vm', name: 'Test VM', online: false };
    remotesFetchMock
      .mockResolvedValueOnce(response({ items: [vm], total: 2 }))
      .mockResolvedValueOnce(response({ items: [secondVm], total: 2 }));
    fetchMock.mockResolvedValue(
      response({
        ...fallbackConfig,
        publicPublishState: 'pending',
        publicVmStatuses: [readyVm, { ...readyVm, remoteId: secondVm.id, lastConnection }],
      }),
    );
    renderCard();
    await expand('Connection details');

    const list = await screen.findByRole('list', { name: 'VMs' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText(secondVm.name)).toBeVisible();
    expect(within(rows[1]).getByText('Offline or another DevChain version')).toBeVisible();
    expect(within(rows[1]).getByText(/Last connection/)).toHaveTextContent(lastConnection.ip);
    expect(within(rows[1]).getByText(new Date(lastConnection.at).toLocaleString())).toHaveAttribute(
      'datetime',
      lastConnection.at,
    );
    expect(remotesFetchMock).toHaveBeenLastCalledWith('/api/remotes?offset=1', expect.anything());
    expect(screen.getByText(/ready VMs can handle encrypted connections/)).toBeVisible();
  });

  it.each([
    [true, 'Waiting for DevChain Cloud to accept the new settings.'],
    [false, 'This DevChain Cloud version does not support VM fallback.'],
  ] as const)('shows the bridge status when fallback support is %s', async (supported, message) => {
    fetchMock.mockResolvedValue(
      response({
        ...fallbackConfig,
        publicFallbackSupported: supported,
        publicPublishState: 'pending',
      }),
    );
    renderCard();
    await expand('Connection details');

    expect(await screen.findByText(message)).toBeVisible();
  });

  it('omits the VM list when there are no registered VMs', async () => {
    fetchMock.mockResolvedValue(response(fallbackConfig));
    const { client } = renderCard();
    await expand('Connection details');

    await waitFor(() =>
      expect(client.getQueryState(operatorMcpRemotesKey)?.status).toBe('success'),
    );
    expect(screen.queryByRole('list', { name: 'VMs' })).not.toBeInTheDocument();
  });

  it.each([
    ['first use', {}, 'link'],
    ['a test home with apps and no token', appHome, 'encrypted-only'],
    ['app support without a usable URL', { ...appHome, publicUrlBase: null }, 'encrypted-only'],
    [
      'a paused link with apps',
      { ...appHome, hasToken: true, hasPublicLink: true, tokenAccessEnabled: true },
      'link',
    ],
    [
      'a paused link',
      { hasToken: true, hasPublicLink: true, tokenAccessEnabled: true, hasApprovedHelpers: true },
      'link',
    ],
    ['approved devices only', { hasApprovedHelpers: true }, 'encrypted-only'],
    ['a phone stop', { publicStoppedAt: '2026-12-09T14:00:00.123Z', hasToken: true }, 'link'],
    [
      'a phone stop with devices',
      { publicStoppedAt: '2026-12-09T14:00:00.123Z', hasApprovedHelpers: true },
      'encrypted-only',
    ],
  ] as const)('uses the displayed snapshot on %s', async (_, overrides, method) => {
    const before = { ...config, ...overrides };
    const linked = method === 'link';
    const token = linked && !before.hasToken ? 'dco_fixture' : null;
    const after = {
      ...connectedConfig,
      hasPublicLink: linked,
      tokenAccessEnabled: linked,
      hasToken: linked || before.hasToken,
      publicProgressSupported: before.publicProgressSupported,
    };
    fetchMock
      .mockResolvedValueOnce(response(before))
      .mockResolvedValueOnce(
        response({ config: after, token, linkId: linked ? firstLinkId : null }),
      );
    const { client, onTokenCreated } = renderCard();
    const toggle = await screen.findByRole('switch', { name: 'Public access' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const withoutLink = before.publicProgressSupported
      ? /apps and encrypted connections/i
      : /encrypted access only/i;
    expect(toggle).toHaveAccessibleDescription(linked ? /link/i : withoutLink);
    if (before.publicStoppedAt) {
      expect(screen.getByText(new Date(before.publicStoppedAt).toLocaleString())).toHaveAttribute(
        'datetime',
        before.publicStoppedAt,
      );
      expect(
        within(screen.getByRole('region', { name: 'Public access' })).getByRole('status'),
      ).toHaveTextContent(/old URL is gone/);
      if (!linked)
        expect(screen.getByRole('button', { name: 'Restart with a new link' })).toBeEnabled();
    }
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      enableUrl,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          method,
          expectedPublicVersion: before.publicVersion,
          expectedStoppedAt: before.publicStoppedAt,
          expectedProgressSupported: before.publicProgressSupported,
        }),
      }),
    );
    if (token) {
      expect(onTokenCreated).toHaveBeenCalledWith(
        expect.objectContaining({ token, source: 'public' }),
      );
      expect(
        JSON.stringify(
          client
            .getMutationCache()
            .getAll()
            .map((m) => m.state),
        ),
      ).not.toContain(token);
    } else expect(onTokenCreated).not.toHaveBeenCalled();
    if (linked) expect(screen.getByText(shortUrl)).toBeVisible();
    else expect(screen.queryByText(shortUrl)).not.toBeInTheDocument();
  });

  it('resumes a paused link as encrypted only without looking up the link or requesting a helper command', async () => {
    const paused = {
      ...connectedConfig,
      publicEnabled: false,
      publicStatus: 'off',
      remoteEnabled: true,
    };
    fetchMock.mockResolvedValueOnce(response(paused)).mockResolvedValueOnce(
      response({
        config: { ...connectedConfig, tokenAccessEnabled: false },
        token: null,
        linkId: null,
      }),
    );
    renderCard();
    expect(
      await screen.findByText(/shares the token used by your custom HTTPS proxy/),
    ).toBeVisible();
    await expand('End-to-end encrypted access');
    fireEvent.click(screen.getByRole('button', { name: 'Use encrypted access only' }));
    expect(await screen.findByRole('button', { name: 'Add public link' })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      enableUrl,
      expect.objectContaining({ body: expect.stringContaining('"method":"encrypted-only"') }),
    );
    expect(helperFetchMock).not.toHaveBeenCalledWith(helpersUrl + '/offer', expect.anything());
  });

  it('adds and disables a link while keeping encrypted access available and clearing the cached URL', async () => {
    const encrypted = { ...connectedConfig, tokenAccessEnabled: false };
    fetchMock
      .mockResolvedValueOnce(response(encrypted))
      .mockResolvedValueOnce(
        response({ config: connectedConfig, token: null, linkId: firstLinkId }),
      )
      .mockResolvedValueOnce(response(encrypted));
    const { client } = renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Add public link' }));
    expect(await screen.findByText(shortUrl)).toBeVisible();
    await expand('Connection details');
    fireEvent.click(screen.getByRole('button', { name: 'Disable public link' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Disable public link' }),
    );
    await waitFor(() => expect(screen.queryByText(shortUrl)).not.toBeInTheDocument());
    expect(screen.getByRole('switch', { name: 'Public access' })).toBeChecked();
    expect(fetchMock).toHaveBeenLastCalledWith(
      configUrl,
      expect.objectContaining({ body: '{"tokenAccessEnabled":false}' }),
    );
    expect(
      JSON.stringify(client.getQueriesData({ queryKey: operatorMcpPublicLinkKey })),
    ).not.toContain(firstLinkId);
  });

  it('keeps the active switch available to pause both methods when Cloud is unavailable', async () => {
    const unsupported = {
      ...connectedConfig,
      publicEnableBlocker: 'unsupported',
      publicStatus: 'unsupported',
    };
    fetchMock.mockImplementation(async (url, init) => {
      if (url === publicLinkUrl) {
        return response({ linkId: firstLinkId, publicVersion: connectedConfig.publicVersion });
      }
      if (init?.method === 'PUT') {
        return response({ ...unsupported, publicEnabled: false, publicStatus: 'off' });
      }
      return response(unsupported);
    });
    renderCard();
    const toggle = await screen.findByRole('switch', { name: 'Public access' });
    expect(
      within(screen.getByRole('region', { name: 'Public access' })).getByRole('status'),
    ).toHaveTextContent(/Update DevChain Cloud/);
    fireEvent.click(toggle);
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off Public access' }),
    );
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle).toBeDisabled();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Public access' })).toHaveFocus(),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      configUrl,
      expect.objectContaining({ body: '{"publicEnabled":false}' }),
    );
  });

  it.each([true, false])(
    'handles home sign-in when Cloud UI availability is %s',
    async (enabled) => {
      mockCloudUi = enabled;
      persistCloudTarget({ backend: 'remote-fixture', remoteName: 'VM' });
      fetchMock.mockResolvedValue(response({ ...config, publicEnableBlocker: 'not-signed-in' }));
      renderCard();
      expect(await screen.findByRole('switch', { name: 'Public access' })).toBeDisabled();
      if (enabled) {
        fireEvent.click(screen.getByRole('button', { name: 'Sign in on this PC' }));
        expect(await screen.findByText('/cloud?section=account')).toBeVisible();
        expect(readPersistedCloudTarget().backend).toBe('home');
      } else {
        expect(screen.queryByRole('button', { name: 'Sign in on this PC' })).toBeNull();
        expect(screen.getByText(/Cloud page is unavailable/)).toBeVisible();
        expect(readPersistedCloudTarget().backend).toBe('remote-fixture');
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['conflict', 'lost response'])('refetches without rotating on %s', async (failure) => {
    fetchMock.mockResolvedValueOnce(response(config));
    if (failure === 'conflict') fetchMock.mockResolvedValueOnce(refused('stale'));
    else fetchMock.mockRejectedValueOnce(new Error('dco_sensitive'));
    fetchMock
      .mockResolvedValueOnce(response(connectedConfig))
      .mockResolvedValueOnce(
        response({ linkId: firstLinkId, publicVersion: connectedConfig.publicVersion }),
      );
    const { client, onTokenCreated } = renderCard();
    fireEvent.click(await screen.findByRole('switch', { name: 'Public access' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      failure === 'conflict' ? 'Settings changed. Review and try again.' : /Replace token/,
    );
    expect(await screen.findByText(shortUrl)).toBeVisible();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      configUrl,
      enableUrl,
      configUrl,
      publicLinkUrl,
    ]);
    expect(onTokenCreated).not.toHaveBeenCalled();
    expect(client.getMutationCache().getAll()[0].state.error?.message).not.toContain(
      'dco_sensitive',
    );
  });

  it('keeps stop controls usable during token recovery without treating a patch as a fresh read', async () => {
    const saved = { ...connectedConfig, remoteEnabled: true };
    const pending = pendingResponse();
    fetchMock
      .mockResolvedValueOnce(response(saved))
      .mockResolvedValueOnce(response({ linkId: firstLinkId, publicVersion: saved.publicVersion }))
      .mockRejectedValueOnce(new Error('dco_sensitive'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(response({ ...saved, tokenAccessEnabled: false }))
      .mockResolvedValueOnce(response({ ...saved, tokenAccessEnabled: false }));
    const { client } = renderCard();
    const section = within(await screen.findByRole('region', { name: 'Public access' }));
    fireEvent.click(await section.findByRole('button', { name: 'Replace token' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace token' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/Replace token/);
    await expand('Connection details');
    selectMethod('Advanced');
    expect(client.isMutating()).toBe(1);
    expect(screen.getByRole('switch', { name: 'Custom HTTPS proxy' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Replace token' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove token' })).toBeDisabled();
    selectMethod('Public access');
    expect(screen.getByRole('switch', { name: 'Public access' })).toBeEnabled();
    for (const button of screen.getAllByRole('button', {
      name: /Replace token|Remove token|New link/,
    })) {
      expect(button).toBeDisabled();
    }
    fireEvent.click(section.getByRole('button', { name: 'Disable public link' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Disable public link' }),
    );
    const add = await section.findByRole('button', { name: 'Add public link' });
    expect(add).toBeDisabled();
    await act(async () => pending.respond(response(saved)));
    expect(add).toBeDisabled();
    expect(screen.queryByText(/Replace token in Advanced settings/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading settings' }));
    await waitFor(() => expect(add).toBeEnabled());
  });

  it('disables the public switch on a claimed VM and explains why', async () => {
    fetchMock.mockResolvedValue(
      response({ ...connectedConfig, claimedHost: true, remoteEnabled: true }),
    );
    renderCard();
    const toggle = await screen.findByRole('switch', { name: 'Public access' });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription('Manage Public access on home DevChain.');
    expect(screen.getByRole('link', { name: 'Public access' })).toHaveAccessibleDescription(
      'Managed on Home',
    );
    expect(screen.getByRole('link', { name: 'Advanced' })).toHaveAccessibleDescription('Safety');
    expect(screen.queryByRole('region', { name: 'Helpers' })).not.toBeInTheDocument();
    expect(helperFetchMock).not.toHaveBeenCalled();
  });

  it('refreshes tunnel status and last connection while public access is enabled', async () => {
    jest.useFakeTimers();
    const lastConnection = { at: '2026-02-01T10:20:30.000Z', ip: '2001:db8::1' };
    fetchMock.mockResolvedValueOnce(
      response({ ...connectedConfig, hasPublicLink: false, publicStatus: 'pending' }),
    );
    fetchMock.mockResolvedValue(
      response({ ...connectedConfig, hasPublicLink: false, publicLastConnection: lastConnection }),
    );
    renderCard();
    try {
      const section = within(await screen.findByRole('region', { name: 'Public access' }));
      await expand('Connection details');
      expect(section.getByText('No connection yet')).toBeVisible();
      expect(section.getByText(/Waiting for DevChain Cloud to accept the settings/)).toBeVisible();
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      await section.findByText(/2001:db8::1/);
      expect(section.getByText(/2001:db8::1/)).toBeVisible();
      expect(section.getByText(new Date(lastConnection.at).toLocaleString())).toHaveAttribute(
        'datetime',
        lastConnection.at,
      );
    } finally {
      await restoreRealClock();
    }
  });

  it('withholds a link rotated in another tab until its version is accepted', async () => {
    jest.useFakeTimers();
    const savedClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    let link = { linkId: firstLinkId, publicVersion: connectedConfig.publicVersion };
    let settings = connectedConfig;
    fetchMock.mockImplementation(async (input: string) =>
      response(input === publicLinkUrl ? link : settings),
    );
    const view = renderCard();
    try {
      expect(await screen.findByText(shortUrl)).toBeVisible();
      expect(fetchMock).toHaveBeenNthCalledWith(2, publicLinkUrl, { cache: 'no-store' });
      fireEvent.click(
        within(screen.getByRole('region', { name: 'Public access' })).getByRole('button', {
          name: 'Copy URL',
        }),
      );
      expect(await screen.findByText('URL copied.')).toBeVisible();
      expect(writeText).toHaveBeenCalledWith(fullUrl);

      link = { linkId: nextLinkId, publicVersion: 'b'.repeat(64) };
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      const nextUrl = `${connectedConfig.publicUrlBase}/${nextLinkId}/mcp`;
      const section = within(screen.getByRole('region', { name: 'Public access' }));
      await waitFor(() => expect(section.queryByText(shortUrl)).not.toBeInTheDocument());
      expect(section.queryByText(nextUrl)).not.toBeInTheDocument();
      expect(section.queryByRole('button', { name: 'Copy URL' })).toBeNull();
      expect(section.queryByText('Client setup')).toBeNull();
      expect(view.client.getQueryData(operatorMcpConfigKey)).toEqual(connectedConfig);

      settings = { ...connectedConfig, publicVersion: link.publicVersion };
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      expect(await screen.findByText(shortUrl)).toBeVisible();
      expect(section.queryByText(nextUrl)).toBeNull();
      fireEvent.click(
        within(screen.getByRole('region', { name: 'Public access' })).getByRole('button', {
          name: 'Copy URL',
        }),
      );
      expect(writeText).toHaveBeenLastCalledWith(nextUrl);
    } finally {
      await restoreRealClock();
      if (savedClipboard) Object.defineProperty(navigator, 'clipboard', savedClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('replaces the public URL only after confirmation', async () => {
    fetchMock
      .mockResolvedValueOnce(response(connectedConfig))
      .mockResolvedValueOnce(
        response({ linkId: firstLinkId, publicVersion: connectedConfig.publicVersion }),
      )
      .mockResolvedValueOnce(response({ linkId: nextLinkId }))
      .mockResolvedValueOnce(response({ ...connectedConfig, publicVersion: 'b'.repeat(64) }))
      .mockResolvedValueOnce(response({ linkId: nextLinkId, publicVersion: 'b'.repeat(64) }));
    renderCard();
    await expand('Connection details');
    fireEvent.click(await screen.findByRole('button', { name: 'Reveal URL' }));
    const button = await screen.findByRole('button', { name: 'New link' });
    fireEvent.click(button);
    let dialog = within(screen.getByRole('dialog', { name: 'Replace public link?' }));
    expect(dialog.getByText(/The current link stops working/)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText(fullUrl)).toBeVisible();
    await waitFor(() => expect(button).toHaveFocus());
    fireEvent.click(button);
    dialog = within(screen.getByRole('dialog', { name: 'Replace public link?' }));
    fireEvent.click(dialog.getByRole('button', { name: 'New link' }));
    const nextUrl = `${connectedConfig.publicUrlBase}/${nextLinkId}/mcp`;
    expect(await screen.findByText(shortUrl)).toBeVisible();
    expect(screen.queryByText(nextUrl)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal URL' }));
    expect(screen.getByText(nextUrl)).toBeVisible();
    expect(screen.queryByText(fullUrl)).toBeNull();
    expect(fetchMock).toHaveBeenNthCalledWith(3, publicLinkUrl, { method: 'POST' });
  });

  it('keeps the previous URL hidden while recovering from a lost rotation response', async () => {
    const recovery = pendingResponse();
    const link = { linkId: firstLinkId, publicVersion: connectedConfig.publicVersion };
    fetchMock
      .mockResolvedValueOnce(response(connectedConfig))
      .mockResolvedValueOnce(response(link))
      .mockRejectedValueOnce(new Error('dco_private_response'))
      .mockResolvedValueOnce(response(connectedConfig))
      .mockReturnValueOnce(recovery.promise)
      .mockResolvedValueOnce(response({ ...connectedConfig, localEnabled: false }));
    const { client } = renderCard();
    const section = within(await screen.findByRole('region', { name: 'Public access' }));
    expect(await section.findByText(shortUrl)).toBeVisible();
    await expand('Connection details');
    fireEvent.click(section.getByRole('button', { name: 'New link' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'New link' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(section.queryByText(fullUrl)).toBeNull();
    expect(section.queryByRole('button', { name: 'Copy URL' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not confirm the new public link/);
    expect(client.getMutationCache().getAll()[0].state.error?.message).not.toContain(
      'dco_private_response',
    );
    recovery.respond(response(link));
    expect(await section.findByText(shortUrl)).toBeVisible();
    selectMethod('Local access');
    fireEvent.click(screen.getByRole('switch', { name: 'Local access' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it.each([
    ['token link', { ...publicConfig, tokenAccessEnabled: true }],
    [
      'OAuth without a token',
      { ...appHome, publicEnabled: true, publicStatus: 'active', publicPublishState: 'accepted' },
    ],
  ] as const)(
    'saves nonempty allowlist lines and preserves a refused draft for %s',
    async (_, snapshot) => {
      const badDraft = 'invalid address';
      const reason = 'Enter a valid IP address or CIDR range.';
      const allowed = ['192.0.2.1', '2001:db8::/32'];
      fetchMock
        .mockResolvedValueOnce(response(snapshot))
        .mockResolvedValueOnce(refused('dco_private_response', 'OPERATOR_INVALID_ALLOWLIST_ENTRY'))
        .mockResolvedValueOnce(response({ ...snapshot, publicAllowlist: allowed }));
      renderCard();
      await expand('Allowed IP addresses');
      const input = await screen.findByRole('textbox', { name: 'Allowed IP addresses' });
      const save = screen.getByRole('button', { name: 'Save allowed addresses' });
      expect(input).toHaveAccessibleDescription(/Leave empty to allow every address\./);
      fireEvent.change(input, { target: { value: badDraft } });
      fireEvent.click(save);
      expect(await screen.findByRole('alert')).toHaveTextContent(reason);
      expect(input).toHaveValue(badDraft);
      fireEvent.change(input, { target: { value: ' 192.0.2.1 \n\n 2001:db8::/32\n ' } });
      fireEvent.click(save);
      await waitFor(() => expect(input).toHaveValue(allowed.join('\n')));
      expect(fetchMock).toHaveBeenLastCalledWith(
        configUrl,
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ publicAllowlist: allowed }),
        }),
      );
    },
  );

  it.each([
    ['hasPublicLink', { ...connectedConfig, hasPublicLink: false }, firstLinkId],
    ['linkId', connectedConfig, null],
    ['publicVersion', { ...connectedConfig, publicVersion: null }, firstLinkId],
    ['accepted publication', { ...connectedConfig, publicPublishState: 'pending' }, firstLinkId],
    ['active status', { ...connectedConfig, publicStatus: 'connecting' }, firstLinkId],
    ['publicUrlBase', { ...connectedConfig, publicUrlBase: null }, firstLinkId],
  ] as const)('omits public setup and Copy URL without %s', async (_missing, settings, linkId) => {
    fetchMock
      .mockResolvedValueOnce(response(settings))
      .mockResolvedValueOnce(response({ linkId, publicVersion: settings.publicVersion }));
    const { client } = renderCard();
    const section = within(await screen.findByRole('region', { name: 'Public access' }));
    if (settings.hasPublicLink) {
      await waitFor(() =>
        expect(
          client.getQueryState([...operatorMcpPublicLinkKey, settings.publicVersion])?.status,
        ).toBe('success'),
      );
    } else {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    expect(section.queryByText('Client setup')).not.toBeInTheDocument();
    expect(section.queryByRole('button', { name: 'Copy URL' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Public access' })).not.toHaveAccessibleDescription(
      'Active',
    );
  });

  // The card owns the field lifetime while the router keeps both panels mounted.
  it('masks the URL on link and history departures while preserving the Public client choice', async () => {
    const user = userEvent.setup();
    const write = jest.spyOn(navigator.clipboard, 'writeText');
    fetchMock
      .mockResolvedValueOnce(response(connectedConfig))
      .mockResolvedValueOnce(
        response({ linkId: firstLinkId, publicVersion: connectedConfig.publicVersion }),
      );
    const { go } = renderCard();
    const panel = await screen.findByRole('region', { name: 'Public access' });
    const access = within(panel);
    const client = await access.findByRole('button', { name: 'Client setup' });
    await user.click(client);
    await user.click(access.getByRole('tab', { name: 'Codex' }));
    const codex = access.getByRole('tabpanel', { name: 'Codex' });
    const example = getSnippet(codex);
    expect(example).toContain(fullUrl);
    async function reveal() {
      expect(access.getByText(shortUrl)).toBeVisible();
      await user.click(access.getByRole('button', { name: 'Reveal URL' }));
      expect(access.getByText(fullUrl)).toBeVisible();
    }
    await reveal();
    selectMethod('OAuth Connections');
    expect(panel.innerHTML).not.toContain(firstLinkId);
    await go(-1);
    expect(client).toHaveAttribute('aria-expanded', 'true');
    expect(access.getByRole('tab', { name: 'Codex', selected: true })).toBeVisible();
    expect(getSnippet(codex)).toContain(shortUrl);
    await user.click(access.getByRole('button', { name: 'Copy Codex snippet' }));
    expect(write).toHaveBeenLastCalledWith(example);
    for (const name of ['Claude apps', 'Claude Code', 'Cursor', 'Codex']) {
      await user.click(access.getByRole('tab', { name }));
      expect(panel.innerHTML).not.toContain(firstLinkId);
    }
    await user.click(access.getByRole('button', { name: 'Show full URL in examples' }));
    expect(getSnippet(access.getByRole('tabpanel', { name: 'Codex' }))).toBe(example);
    await go(1);
    selectMethod('Public access');
    await reveal();
    await go(-1);
    expect(panel.innerHTML).not.toContain(firstLinkId);
    await go(-1);
    await reveal();
    await go(1);
    expect(panel.innerHTML).not.toContain(firstLinkId);
    await go(1);
    expect(access.getByText(shortUrl)).toBeVisible();
    await user.click(access.getByRole('button', { name: 'Copy URL' }));
    expect(write).toHaveBeenLastCalledWith(fullUrl);
    expect(access.getByRole('tab', { name: 'Codex', selected: true })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows the Token access disclosure and copies the exact text for each client tab', async () => {
    const user = userEvent.setup();
    const writeText = jest.spyOn(navigator.clipboard, 'writeText');
    fetchMock
      .mockResolvedValueOnce(response(connectedConfig))
      .mockResolvedValueOnce(
        response({ linkId: firstLinkId, publicVersion: connectedConfig.publicVersion }),
      );
    renderCard();
    const section = within(await screen.findByRole('region', { name: 'Public access' }));
    expect(await section.findByText(shortUrl)).toBeVisible();
    expect(document.body.innerHTML).not.toContain(firstLinkId);
    await user.click(section.getByRole('button', { name: 'Copy URL' }));
    expect(writeText).toHaveBeenLastCalledWith(fullUrl);
    expect(section.queryByText(fullUrl)).toBeNull();
    await user.click(section.getByRole('button', { name: 'Reveal URL' }));
    expect(section.getByText(fullUrl)).toBeVisible();
    await user.click(section.getByRole('button', { name: 'Hide URL' }));
    expect(section.queryByText(fullUrl)).toBeNull();
    expect(section.getByText(/DevChain Cloud can read calls and the access token/)).toBeVisible();
    expect(section.queryByRole('tablist', { name: 'MCP client' })).not.toBeInTheDocument();
    await user.click(section.getByText('Client setup'));
    const tabs = within(await section.findByRole('tablist', { name: 'MCP client' }));
    expect(tabs.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Claude apps',
      'Claude Code',
      'Codex',
      'Cursor',
    ]);

    await user.click(tabs.getByRole('tab', { name: 'Claude apps' }));
    const connector = within(section.getByRole('tabpanel', { name: 'Claude apps' }));
    const header = 'authorization: Bearer <token>';
    expect(connector.getByText(fullUrl)).toBeVisible();
    expect(connector.getByText(header)).toBeVisible();
    await user.click(connector.getByRole('button', { name: 'Copy Claude apps URL' }));
    expect(writeText).toHaveBeenLastCalledWith(fullUrl);
    await user.click(connector.getByRole('button', { name: 'Copy Claude apps header' }));
    expect(writeText).toHaveBeenLastCalledWith(header);

    for (const [client, tokenReference] of [
      ['Claude Code', 'Bearer ${DEVCHAIN_OPERATOR_TOKEN}'],
      ['Codex', '--bearer-token-env-var DEVCHAIN_OPERATOR_TOKEN'],
      ['Cursor', 'Bearer ${env:DEVCHAIN_OPERATOR_TOKEN}'],
    ]) {
      await user.click(tabs.getByRole('tab', { name: client }));
      const panel = section.getByRole('tabpanel', { name: client });
      const snippet = getSnippet(panel);
      expect(snippet).toContain(fullUrl);
      expect(snippet).toContain('devchain-operator-public');
      expect(snippet).toContain(tokenReference);
      expect(snippet).not.toMatch(/dco_[\w-]{43}/);
      await user.click(within(panel).getByRole('button', { name: `Copy ${client} snippet` }));
      expect(writeText).toHaveBeenLastCalledWith(snippet);
    }
  });
});
