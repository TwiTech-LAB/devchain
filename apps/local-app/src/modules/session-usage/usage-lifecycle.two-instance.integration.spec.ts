import { RemoteHostClient } from '../remotes/operations/remote-host.client';
import { RemoteLiveSyncService } from '../remotes/sync/remote-live-sync.service';
import type { RemoteOperation } from '../storage/models/domain.models';
import { SessionUsageDrainService } from './session-usage-drain.service';
import { TeamsStore } from '../teams/storage/teams.store';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { NativeChildUsageReader } from './native-child-usage.reader';
import { basename, dirname, join } from 'node:path';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import { createTerminalIOMock } from '../../common/test/app-bootstrap.helper';
import { EpicsService } from '../epics/services/epics.service';
import { EventLogService } from '../events/services/event-log.service';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { PtyService } from '../terminal/services/pty.service';
import { SessionRuntime } from '../sessions/services/session-runtime/session-runtime.service';
import { SessionsService } from '../sessions/services/sessions.service';
import { ConversationCopyService } from '../sessions/services/conversation-copy/conversation-copy.service';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { SessionUsageCaptureService } from './session-usage-capture.service';

jest.mock('../../common/logging/logger', () => {
  const pino = jest.requireActual<typeof import('pino')>('pino').default;
  const lines: string[] = [];
  const logger = pino(
    { level: 'debug' },
    {
      write: (line: string) => {
        lines.push(line);
      },
    },
  );
  return { logger, createLogger: (context: string) => logger.child({ context }), lines };
});

const markers = [
  'PRIVATE_PROMPT_407',
  'PRIVATE_ANSWER_407',
  'PRIVATE_TOOL_407',
  'PRIVATE_PATH_407',
];
const lines: string[] = jest.requireMock('../../common/logging/logger').lines;
const reset = 'Coder reset on Phase Done';
const modelB = 'claude-fable-5-2';
const modelC = 'claude-sonnet-4-6';
function request(sessionId: string, input: number, model = modelB) {
  return (
    JSON.stringify({
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId,
      message: {
        role: 'assistant',
        stop_reason: 'end_turn',
        id: randomUUID(),
        model,
        content: [
          { type: 'text', text: markers[1] },
          { type: 'tool_use', id: randomUUID(), name: 'Read', input: { file_path: markers[2] } },
        ],
        usage: { input_tokens: input, output_tokens: 2 },
      },
    }) + '\n'
  );
}

// A full app restart on the same SQLite file proves that neither the watcher
// cache nor the event log is the source of the surviving run.
describe('Usage across the session lifecycle', () => {
  let pair: TwoInstances;
  let home: TestInstance;
  let projectId: string;
  let coder: { id: string; name: string; profileId: string; providerConfigId: string };
  let live: boolean;
  const skip = process.env.SKIP_PREFLIGHT;
  const store = () => home.app.get(SessionUsageStore);
  const rows = () => home.app.get(SessionRowStore);
  const runtime = () => home.app.get(SessionRuntime);
  const sessions = () => home.app.get(SessionsService);
  const stop = (id: string) =>
    sessions().terminateSession(id, { source: 'web-api', reason: 'user-requested' });

  beforeEach(async () => {
    lines.length = 0;
    process.env.SKIP_PREFLIGHT = '1';
    live = true;
    const clock = Date.now;
    let elapsed = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + elapsed);
    pair = await startTwoInstances({
      syncIntervalMs: 600_000,
      transcriptRoots: (_, dir) => ({ claude: [join(dir, 'claude')] }),
      configureModule: (builder) => {
        const terminal = createTerminalIOMock();
        terminal.checkSession.mockImplementation(async () => (live ? 'alive' : 'gone'));
        terminal.waitForOutput.mockImplementation(async () => {
          elapsed += 7000;
          return true;
        });
        terminal.startHealthCheck = jest.fn();
        terminal.stopHealthCheck = jest.fn();
        return builder.overrideProvider(TerminalIOService).useValue(terminal);
      },
    });
    home = pair.home;
    mkdirSync(join(home.dataDir, 'claude'));
    mkdirSync(join(pair.host.dataDir, 'claude'));
    const rootPath = join(home.dataDir, 'workspace');
    mkdirSync(rootPath);
    await home.storage.createProvider({ name: 'claude', binPath: '/bin/true' });
    const created = await home.app.inject({
      method: 'POST',
      url: '/api/projects/from-template',
      payload: { name: 'Usage test', rootPath, templateId: 'teams-dev' },
    });
    if (created.statusCode !== 201) throw new Error(created.body);
    projectId = created.json().project.id;
    // Keep only the shipped reset so unrelated automation cannot launch more agents.
    home.sqlite
      .prepare('UPDATE automation_subscribers SET enabled=(name=?) WHERE project_id=?')
      .run(reset, projectId);
    const profile = (await home.storage.listAgentProfiles({ projectId })).items.find(
      (p) => p.familySlug === 'coder',
    )!;
    const [config] = await home.storage.listProfileProviderConfigsByProfile(profile.id);
    coder = await home.storage.createAgent({
      name: 'Coder (1)',
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      modelOverride: 'fable',
    });
    for (const instance of [home, pair.host]) {
      jest
        .mocked(instance.app.get(ProviderAdapterFactory).getAdapter)
        .mockReturnValue(new ClaudeAdapter());
      jest.spyOn(instance.app.get(PtyService), 'startStreaming').mockResolvedValue();
    }
  }, 30000);

  function checkPrivacy(instance: TestInstance) {
    const data = JSON.stringify(
      ['usage_runs', 'usage_run_models'].map((table) =>
        instance.sqlite.prepare('SELECT * FROM ' + table).all(),
      ),
    );
    for (const marker of markers) expect(data.includes(marker)).toBe(false);
  }

  afterEach(async () => {
    try {
      for (const instance of [home, pair.host]) if (!instance.isClosed()) checkPrivacy(instance);
    } finally {
      await pair.close();
      if (skip === undefined) delete process.env.SKIP_PREFLIGHT;
      else process.env.SKIP_PREFLIGHT = skip;
      jest.restoreAllMocks();
    }
    expect(lines.length).toBeGreaterThan(0);
    for (const marker of markers)
      expect(
        lines.filter((line) => line.includes(marker)).map((line) => JSON.parse(line).context),
      ).toEqual([]);
  }, 30000);

  async function launch(instance = home) {
    const { id } = await instance.app.get(SessionRuntime).launch({
      projectId,
      agentId: coder.id,
      options: { silent: true },
    });
    const providerSessionId = randomUUID();
    const transcriptPath = join(
      instance.dataDir,
      'claude',
      markers[3] + providerSessionId + '.jsonl',
    );
    const source = { providerName: 'claude', providerSessionId, transcriptPath };
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        sessionId: providerSessionId,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        type: 'user',
        message: { role: 'user', content: markers[0] },
      }) +
        '\n' +
        request(providerSessionId, 40),
    );
    await instance.app.get(SessionRowStore).bindDiscoveredTranscript({
      sessionId: id,
      providerSessionId,
      transcriptPath,
      updatedAt: new Date().toISOString(),
    });
    const run = instance.app.get(SessionUsageStore).currentRunSync(id)!;
    expect(run.configuredModel).toBe('fable');
    return { id, run, source };
  }

  it.each([true, false])(
    'keeps the original Coder after Done, log expiry and restart (heir: %s)',
    async (withHeir) => {
      let heirId: string | undefined;
      if (withHeir) {
        // Disabled family members can inherit sessions but the reset targets enabled Coders only.
        const heir = await home.storage.createAgent({
          projectId,
          profileId: coder.profileId,
          providerConfigId: coder.providerConfigId,
          name: 'Coder (2)',
        });
        await home.app.get(TeamsStore).createTeam({
          projectId,
          name: 'Standby',
          teamLeadAgentId: null,
          memberAgentIds: [heir.id],
          maxMembers: 2,
        });
        await home.storage.disableAgent(heir.id);
        heirId = heir.id;
      }
      const statuses = (await home.storage.listStatuses(projectId)).items;
      const phase = await home.storage.createEpicForProject(projectId, {
        title: 'Phase',
        kind: 'phase',
        statusId: statuses.find((s) => s.label === 'Review')!.id,
      });
      const { id, run, source } = await launch();
      appendFileSync(source.transcriptPath, request(source.providerSessionId, 60, modelC));
      let atStop: unknown;
      // Cleanup can retry a pending read. Observe the commit before deletion to
      // distinguish the awaited stop capture from a later successful retry.
      home.app.get(EventEmitter2).setMaxListeners(30);
      home.app.get(EventEmitter2).on('session.stopped', (event: { sessionId: string }) => {
        if (event.sessionId === id) atStop = store().getRunSync(run.id)?.captureState;
      });
      await home.app
        .get(EpicsService)
        .updateEpic(
          phase.id,
          { statusId: statuses.find((s) => s.label === 'Done')!.id },
          phase.version,
        );
      const log = home.app.get(EventLogService);
      const completed = await waitForValue(async () => {
        const events = await log.listEvents({ name: 'epic.updated', limit: 20 });
        return events.items.find((event) =>
          event.handlers?.some(
            (h) =>
              (h.detail as { subscriberName?: string })?.subscriberName === reset &&
              h.status === 'success',
          ),
        );
      }, 5000);
      expect(atStop).toBe('complete');
      expect(rows().getSession(id)?.agentId).toBe(heirId);
      expect(home.sqlite.prepare('SELECT id FROM agents WHERE id=?').get(coder.id)).toBeUndefined();
      rmSync(source.transcriptPath);
      home.sqlite.exec("UPDATE events SET published_at='2000-01-01T00:00:00.000Z'");
      await waitForValue(async () => {
        await log.cleanupExpiredEvents();
        return !home.sqlite
          .prepare("SELECT 1 FROM events WHERE published_at='2000-01-01T00:00:00.000Z'")
          .get();
      }, 8000);
      expect(
        home.sqlite.prepare('SELECT id FROM events WHERE id=?').get(completed.id),
      ).toBeUndefined();
      home = await pair.restartHome();
      home.app.get(SessionUsageDrainService).start();
      expect(store().currentRunSync(id)).toMatchObject({
        id: run.id,
        agentId: coder.id,
        agentName: 'Coder (1)',
        agentRole: 'coder',
        configuredModel: 'fable',
        captureState: 'complete',
      });
      expect(
        store()
          .modelRowsSync([run.id])
          .sort((a, b) => a.model.localeCompare(b.model)),
      ).toMatchObject([
        { model: modelB, evidence: 'request', input: 40, output: 2, requestCount: 1 },
        { model: modelC, evidence: 'request', input: 60, output: 2, requestCount: 1 },
      ]);
    },
    30000,
  );

  it('keeps the original snapshot when a template replaces the owner of the same session', async () => {
    const { id, run, source } = await launch();
    await stop(id);
    const exported = await home.app.inject({
      method: 'GET',
      url: '/api/projects/' + projectId + '/export',
    });
    expect(exported.statusCode).toBe(200);
    const imported = await home.app.inject({
      method: 'POST',
      url: '/api/projects/' + projectId + '/import?dryRun=false',
      payload: exported.json(),
    });
    if (!imported.json().success) throw new Error(imported.body);
    const owner = rows().getSession(id)?.agentId;
    expect(owner).toEqual(expect.any(String));
    expect(owner).not.toBe(coder.id);
    expect(await home.app.get(SessionUsageCaptureService).captureRun(run.id, source)).toEqual({
      status: 'stale',
    });
    expect(store().projectRunsSync(projectId)).toMatchObject([
      { id: run.id, agentId: coder.id, agentName: coder.name, configuredModel: 'fable' },
    ]);
    expect(store().modelRowsSync([run.id])).toMatchObject([{ model: modelB, input: 40 }]);
  }, 30000);

  it('counts copied prefixes once through fork, restore and rollback and retains the abandoned branch', async () => {
    const root = await launch();
    await stop(root.id);
    const fork = await runtime().startFromSavePoint(root.id, { projectId });
    function append(count: number) {
      const session = rows().getSession(fork.id)!;
      appendFileSync(session.transcriptPath!, request(session.providerSessionId!, count));
    }
    append(10);
    await waitForValue(async () => store().currentRunSync(fork.id)!.revision > 2, 5000);
    rows().markIdle(fork.id, new Date().toISOString());
    const saved = await home.app.get(ConversationCopyService).createSavePoint(fork.id, projectId);
    await stop(fork.id);
    await runtime().restore(fork.id, projectId);
    append(20);
    await stop(fork.id);
    await runtime().rollback(fork.id, { projectId, savePointId: saved.id, keepCurrent: true });
    append(30);
    await stop(fork.id);
    const runs = store().projectRunsSync(projectId);
    expect(
      runs.map((r) => [
        r.kind,
        store()
          .modelRowsSync([r.id])
          .map((m) => m.input),
      ]),
    ).toEqual([
      ['launch', [40]],
      ['fork', [10]],
      ['restore', [20]],
      ['rollback', [30]],
    ]);
  }, 45000);

  it('continues a living terminal through restart and drains it after a dead restart', async () => {
    const { id, run, source } = await launch();
    await home.app.get(SessionUsageCaptureService).captureRun(run.id, source);
    appendFileSync(source.transcriptPath, request(source.providerSessionId, 10));
    home = await pair.restartHome();
    home.app.get(SessionUsageDrainService).start();
    expect(rows().getSession(id)?.status).toBe('running');
    await waitForValue(async () => store().modelRowsSync([run.id])[0]?.input === 50, 5000);
    expect(store().projectRunsSync(projectId)).toMatchObject([
      { id: run.id, captureState: 'open' },
    ]);
    live = false;
    home = await pair.restartHome();
    home.app.get(SessionUsageDrainService).start();
    await waitForValue(async () => store().getRunSync(run.id)?.captureState === 'complete', 5000);
    expect(rows().getSession(id)?.status).toBe('failed');
    expect(store().modelRowsSync([run.id])).toMatchObject([
      { model: modelB, input: 50, requestCount: 2 },
    ]);
  }, 30000);

  it('reads native children of a VM-owned session only on its owner', async () => {
    const host = pair.host;
    await host.storage.createProvider({ name: 'claude', binPath: '/bin/true' });
    const remote = await pair.registerRemote('usage-host');
    await waitForValue(
      async () =>
        (await home.app.inject({ method: 'GET', url: '/api/remotes' })).json().items[0]?.online,
      10000,
    );
    const attach = await home.app.inject({
      method: 'POST',
      url: `/api/remotes/${remote.id}/attach`,
      payload: { projectId },
    });
    const operationId = attach.json().id;
    if (!operationId) throw new Error(attach.body);
    await waitForValue(async () => {
      const result = (
        await home.app.inject({ method: 'GET', url: '/api/remotes/operations/' + operationId })
      ).json<RemoteOperation>();
      if (result.state === 'failed') throw new Error(JSON.stringify(result.steps));
      return result.state === 'done';
    }, 20000);
    const { id, source } = await launch(host);
    const parent = basename(source.transcriptPath, '.jsonl');
    const folder = join(dirname(source.transcriptPath), parent, 'subagents');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'agent-x.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: parent,
        agentId: 'x',
        isSidechain: true,
        requestId: 'child-request',
        message: {
          id: 'child-request',
          role: 'assistant',
          model: modelC,
          content: [{ type: 'text', text: 'done' }],
          usage: { input_tokens: 25, output_tokens: 2 },
        },
      }) + '\n',
    );
    const homeReads = jest.spyOn(home.app.get(NativeChildUsageReader), 'read');
    const hostReads = jest.spyOn(host.app.get(NativeChildUsageReader), 'read');
    const homeCaptures = jest.spyOn(home.app.get(SessionUsageCaptureService), 'captureRun');
    const response = await fetch(
      `${home.url}/r/${remote.id}/api/sessions/${id}/transcript/summary`,
    );
    expect(response.status).toBe(200);
    const { metrics } = await response.json();
    expect(metrics).toMatchObject({
      inputTokens: 65,
      outputTokens: 4,
      nativeChildren: { count: 1, state: 'complete', models: [{ model: modelC, input: 25 }] },
    });

    // The owner stores the run; Home only mirrors it.
    const run = host.app.get(SessionUsageStore).currentRunSync(id)!;
    await host.app.get(SessionUsageCaptureService).captureRun(run.id, source);
    await home.app.get(RemoteLiveSyncService).pullNow(projectId);
    const rowsOf = (instance: TestInstance) =>
      instance.app
        .get(SessionUsageStore)
        .modelRowsSync([run.id])
        .map(({ model, input, output }) => ({ model, input, output }))
        .sort((a, b) => a.model.localeCompare(b.model));
    // Parent and child at their models, as the session view shows them.
    const expected = [
      { model: modelB, input: 40, output: 2 },
      { model: modelC, input: 25, output: 2 },
    ];
    expect(rowsOf(host)).toEqual(expected);
    expect(rowsOf(home)).toEqual(expected);
    const usage = await home.app.inject({
      method: 'GET',
      url: `/api/analytics/usage?projectId=${projectId}&track=all`,
    });
    expect(
      usage
        .json()
        .models.map(({ model, input, output }: (typeof expected)[number]) => ({
          model,
          input,
          output,
        }))
        .sort((a: { model: string }, b: { model: string }) => a.model.localeCompare(b.model)),
    ).toEqual(expected);
    expect(hostReads).toHaveBeenCalled();
    expect(homeReads).not.toHaveBeenCalled();
    expect(homeCaptures).not.toHaveBeenCalled();
  }, 60000);

  it('repairs a dropped VM final capture and seals the last mirror on forced disconnect', async () => {
    const host = pair.host;
    await host.storage.createProvider({ name: 'claude', binPath: '/bin/true' });
    const remote = await pair.registerRemote('usage-host');
    async function operation(kind: 'attach' | 'detach', force = false) {
      const start = await home.app.inject({
        method: 'POST',
        url: `/api/remotes/${remote.id}/${kind}`,
        payload: { projectId, ...(force ? { force: true } : {}) },
      });
      const id = start.json().id;
      if (!id) throw new Error(start.body);
      await waitForValue(async () => {
        const result = (
          await home.app.inject({ method: 'GET', url: '/api/remotes/operations/' + id })
        ).json<RemoteOperation>();
        if (result.state === 'failed') throw new Error(JSON.stringify(result.steps));
        return result.state === 'done';
      }, 20000);
    }
    await waitForValue(
      async () =>
        (await home.app.inject({ method: 'GET', url: '/api/remotes' })).json().items[0]?.online,
      10000,
    );
    const local = await launch();
    await stop(local.id);
    await operation('attach');
    const remoteStore = host.app.get(SessionUsageStore);
    expect(remoteStore.modelRowsSync([local.run.id])).toMatchObject([{ input: 40 }]);
    const sync = home.app.get(RemoteLiveSyncService);
    const active = await launch(host);
    const captures = host.app.get(SessionUsageCaptureService);
    await captures.captureRun(active.run.id, active.source);
    await sync.pullNow(projectId);
    expect(store().modelRowsSync([active.run.id])).toMatchObject([{ input: 40 }]);
    const client = home.app.get(RemoteHostClient);
    const snapshot = jest.spyOn(client, 'exportReplica');
    const changes = client.changes.bind(client);
    const dropped = jest.spyOn(client, 'changes').mockImplementation(async (...args) => {
      const feed = await changes(...args);
      feed.replica.tables.usage_runs = feed.replica.tables.usage_runs?.filter(
        (row) => row.id !== active.run.id,
      );
      feed.replica.tables.usage_run_models = feed.replica.tables.usage_run_models?.filter(
        (row) => row.run_id !== active.run.id,
      );
      return feed;
    });
    appendFileSync(active.source.transcriptPath, request(active.source.providerSessionId, 35));
    await host.app
      .get(SessionsService)
      .terminateSession(active.id, { source: 'web-api', reason: 'user-requested' });
    await sync.pullNow(projectId);
    dropped.mockRestore();
    expect(snapshot).toHaveBeenCalledWith(remote.id, projectId, 'attach');
    expect(store().modelRowsSync([active.run.id])).toMatchObject([{ input: 75 }]);
    expect(store().getRunSync(active.run.id)?.captureState).toBe('complete');
    checkPrivacy(host);
    await operation('detach');
    expect(store().modelRowsSync([active.run.id])).toMatchObject([{ input: 75 }]);
    await operation('attach');
    const lost = await launch(host);
    await captures.captureRun(lost.run.id, lost.source);
    await sync.pullNow(projectId);
    expect(store().getRunSync(lost.run.id)?.captureState).toBe('open');
    checkPrivacy(host);
    await host.close();
    await operation('detach', true);
    expect(store().getRunSync(lost.run.id)).toMatchObject({
      captureState: 'partial',
      limitations: ['owner_lost'],
    });
    expect(store().modelRowsSync([lost.run.id])).toMatchObject([{ input: 40 }]);
  }, 60000);
});
