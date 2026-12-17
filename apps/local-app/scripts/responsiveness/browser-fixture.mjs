import { setTimeout as delay } from 'node:timers/promises';

const projectId = '55555555-5555-4555-8555-555555555555';
const stamp = '2024-01-01T00:00:00.000Z';
const timestamps = { createdAt: stamp, updatedAt: stamp };
const list = (items) => ({ items, total: items.length, limit: 1000, offset: 0 });
const id = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');

export async function install(page, count = 200, observe = {}) {
  const agents = Array.from({ length: 16 }, (_, i) => ({
    ...timestamps,
    projectId,
    id: id(1001 + i),
    trackId: null,
    name: 'Agent ' + i,
    profileId: id(2001 + i),
    type: 'agent',
    providerConfigId: null,
    providerConfig: null,
  }));
  const sessions = agents.map(({ id: agentId }, i) => ({
    ...timestamps,
    agentId,
    id: id(3001 + i),
    epicId: null,
    tmuxSessionId: 'synthetic-' + i,
    status: 'running',
    startedAt: stamp,
    endedAt: null,
    name: 'Session ' + i,
  }));
  const statuses = ['Draft', 'Backlog', 'Done'].map((label, position) => ({
    ...timestamps,
    projectId,
    id: id(4001 + position),
    label,
    position,
    color: '#378de0',
  }));
  const roots = Array.from({ length: count }, (_, i) => ({
    ...timestamps,
    projectId,
    id: id(i + 1),
    statusId: statuses[i < 3 ? 0 : i < 83 ? 1 : 2].id,
    trackId: null,
    parentId: null,
    agentId: agents[i % 16].id,
    title: 'Root ' + i,
    version: 1,
    tags: [],
    description: 'Synthetic root',
  }));
  const routes = {
    '/api/vault/requests': [],
    '/api/settings': { instanceMode: 'local', terminal: { inputMode: 'tty' } },
    '/api/runtime': { mode: 'main', version: '1.0.0' },
    '/api/workspaces': [
      {
        ...timestamps,
        id: 'workspace',
        name: 'Workspace',
        position: 0,
        isDefault: true,
        projectCount: 1,
        deviceGrantCount: 0,
      },
    ],
    '/api/projects': list([
      {
        ...timestamps,
        id: projectId,
        workspaceId: 'workspace',
        name: 'Project',
        rootPath: '/tmp/synthetic',
      },
    ]),
    [`/api/projects/${projectId}/presets`]: { presets: [], activePreset: null },
    [`/api/projects/${projectId}/stats`]: { epicsCount: count, agentsCount: 16 },
    '/api/agents': list(agents),
    '/api/sessions': sessions,
    '/api/sessions/agents/presence': Object.fromEntries(
      sessions.map((s) => [s.agentId, { online: true, sessionId: s.id, activityState: 'idle' }]),
    ),
    '/api/statuses': list(statuses),
    '/api/epics': list(roots),
  };
  const stats = {
    singles: 0,
    batches: 0,
    starts: 0,
    completed: 0,
    bodies: 0,
    ready: false,
    echoes: 0,
  };
  const covered = new Set();
  const latest = new Map();
  let send,
    revision = 0;
  await page.addInitScript(
    (project) => localStorage.setItem('devchain:selectedProjectId', project),
    projectId,
  );
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const summary = path.endsWith('/transcript/summary');
    const version = revision;
    if (summary) stats.starts++;
    else if (path.includes('/transcript/')) stats.bodies++;
    await delay(40);
    let json = routes[path] ?? list([]);
    if (path.endsWith('/sub-epics/counts')) {
      stats.singles++;
      covered.add(path.split('/')[3]);
      json = {};
    } else if (path.endsWith('/sub-epics/counts/batch')) {
      stats.batches++;
      json = list(
        route
          .request()
          .postDataJSON()
          .parentIds.map((parentId) => {
            covered.add(parentId);
            return { parentId, counts: {} };
          }),
      );
    } else if (summary) {
      const sessionId = path.split('/')[3];
      const messageCount = 12 + version;
      json = {
        sessionId,
        messageCount,
        isOngoing: true,
        providerName: 'claude',
        metrics: {
          messageCount,
          isOngoing: true,
          totalContextTokens: 20000 + version * 2000,
          contextWindowTokens: 200000,
          primaryModel: 'claude-sonnet-4-6',
          phaseBreakdowns: [],
          inputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 1100,
          totalContextConsumption: 20000,
          compactionCount: 0,
          visibleContextTokens: 1000,
          durationMs: 1000,
          costUsd: 0.1,
        },
      };
      latest.set(sessionId, version);
    }
    await route.fulfill({ json });
    if (summary) stats.completed++;
  });
  await page.routeWebSocket(/\/socket\.io\//, (socket) => {
    observe.socket?.(socket);
    let sequence = 0;
    send = (topic, type, payload) =>
      socket.send('42' + JSON.stringify(['message', { topic, type, payload, ts: stamp }]));
    socket.send('0{"sid":"fixture","upgrades":[],"pingInterval":60000,"pingTimeout":20000}');
    socket.onMessage((packet) => {
      if (packet === '40') return socket.send('40{"sid":"fixture"}');
      if (typeof packet !== 'string' || !packet.startsWith('42[')) return;
      const [event, payload] = JSON.parse(packet.slice(2));
      observe.packet?.(event, payload, socket);
      if (!payload?.sessionId) return;
      const { sessionId, data } = payload;
      const topic = 'terminal/' + sessionId;
      if (event === 'terminal:subscribe') {
        if (observe.withholdSubscribe?.(sessionId)) return;
        sequence = 0;
        stats.ready = false;
        send(topic, 'subscribed', {
          sessionId,
          currentSequence: 0,
          sequenceEpoch: 'fixture',
          terminalLifetimeId: observe.terminalLifetimeId?.(sessionId),
          replayStatus: 'seed',
          historyRefreshable: false,
        });
        send(topic, 'seed_empty', { capturedSequence: 0 });
      }
      if (event === 'terminal:restore_viewport_modes') stats.ready = true;
      if (event === 'terminal:input') {
        stats.echoes++;
        setTimeout(() => send(topic, 'data', { data, sequence: ++sequence }), 40);
      }
    });
  });
  return {
    stats,
    draft: statuses[0].id,
    covered: () => roots.filter((root) => covered.has(root.id)).length,
    fresh: () => sessions.filter((s) => latest.get(s.id) === revision).length,
    summaries() {
      revision++;
      for (const { id: sessionId } of sessions)
        send('session/' + sessionId + '/transcript', 'updated', {
          sessionId,
          kind: 'full-refetch-required',
          sourceChangeKind: 'unknown-full-parse',
        });
    },
    change() {
      const root = roots[0];
      root.title = 'Revision ' + ++root.version;
      send('project/' + projectId + '/epics', 'updated', {
        projectId,
        epicId: root.id,
        parentId: null,
      });
    },
  };
}
