import type { Page } from '@playwright/test';

export function dispatchReconnect() {
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
}

// Let the test release a held route at a specific point in the interaction.
export function deferResponse<T = void>() {
  let release!: (value: T) => void;
  const pending = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

export async function installProjectPages(page: Page) {
  const project = { id: 'p1', name: 'Layout', workspaceId: 'w1', rootPath: '/tmp/layout' };
  const statuses = ['New', 'In Progress', 'Review', 'Done', 'Blocked', 'Archive'].map(
    (label, position) => ({
      id: 's' + position,
      label,
      position,
      color: '#457abc',
      projectId: 'p1',
    }),
  );
  const epics = Array.from({ length: 24 }, (_, i) => ({
    id: 'e' + i,
    title: 'Review task ' + (i + 1),
    statusId: 's0',
    projectId: 'p1',
    parentId: null,
    agentId: null,
    tags: [],
    version: 1,
    updatedAt: '2026-01-03T00:00:00Z',
    createdAt: '2026-01-03T00:00:00Z',
  }));
  const responses: Record<string, unknown> = {
    runtime: { features: { cloudUi: true }, integrationAdmission: { allowed: true } },
    workspaces: [{ id: 'w1', name: 'Layout', isDefault: true }],
    projects: { items: [project], total: 1 },
    statuses: { items: statuses, total: statuses.length },
    tracks: { items: [{ id: 't1', projectId: 'p1', status: 'active', name: 'Feature' }], total: 1 },
    skills: [
      { id: 'skill', name: 'Design', source: 'studio', status: 'available', disabled: false },
    ],
    'provider-plugins': {
      items: [
        {
          name: 'Design',
          providerName: 'Claude',
          providerId: 'p',
          pluginId: 'design',
          installationScopes: [],
        },
      ],
    },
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
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const key = url.pathname.split('/api/')[1];
    if (key === 'epics') {
      const items = epics.slice(0, Number(url.searchParams.get('limit') ?? epics.length));
      return route.fulfill({ json: { items, total: items.length } });
    }
    return route.fulfill({ json: responses[key] ?? { items: [], total: 0 } });
  });
}
