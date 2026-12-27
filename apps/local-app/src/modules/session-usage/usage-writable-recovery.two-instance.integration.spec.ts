import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import { createTerminalIOMock } from '../../common/test/app-bootstrap.helper';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { ProjectFreezeService } from '../remotes/host/project-freeze.service';
import { RemoteHostClient } from '../remotes/operations/remote-host.client';
import { RemoteLiveSyncService } from '../remotes/sync/remote-live-sync.service';
import { SessionRuntime } from '../sessions/services/session-runtime/session-runtime.service';
import { SessionsService } from '../sessions/services/sessions.service';
import type { RemoteOperation } from '../storage/models/domain.models';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { TerminalGateway } from '../terminal/gateways/terminal.gateway';
import { PtyService } from '../terminal/services/pty.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import { SessionUsageDrainService } from './session-usage-drain.service';

function request(sessionId: string, input: number) {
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
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: input, output_tokens: 2 },
      },
    }) + '\n'
  );
}

// A whole app per instance: the failures happen in start-up hooks and in the
// thaw and ownership listeners, which only a real boot wires together.
describe('Sessions and usage runs when a project is blocked or becomes writable', () => {
  let pair: TwoInstances;
  let home: TestInstance;
  let projectId: string;
  let agents: Array<{ id: string }>;
  // Home tmux sessions that no longer exist; the VM keeps every terminal.
  const dead = new Set<string>();
  const skip = process.env.SKIP_PREFLIGHT;
  const store = () => home.app.get(SessionUsageStore);
  const rows = () => home.app.get(SessionRowStore);
  const freezer = () => home.app.get(ProjectFreezeService);
  const tmuxOf = (id: string) => rows().getSession(id)!.tmuxSessionId!;
  const runsOf = (id: string) =>
    home.sqlite
      .prepare('SELECT id, kind, capture_state, revision FROM usage_runs WHERE session_id=?')
      .all(id);

  async function restart() {
    home = await pair.restartHome();
    home.app.get(SessionUsageDrainService).start();
  }

  beforeEach(async () => {
    process.env.SKIP_PREFLIGHT = '1';
    dead.clear();
    const clock = Date.now;
    let elapsed = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + elapsed);
    pair = await startTwoInstances({
      syncIntervalMs: 600_000,
      transcriptRoots: (_, dir) => ({ claude: [join(dir, 'claude')] }),
      configureModule: (builder, instance) => {
        const terminal = createTerminalIOMock();
        terminal.checkSession.mockImplementation(async ({ name }: { name: string }) =>
          instance === 'host' || !dead.has(name) ? 'alive' : 'gone',
        );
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
      payload: { name: 'Recovery test', rootPath, templateId: 'teams-dev' },
    });
    if (created.statusCode !== 201) throw new Error(created.body);
    projectId = created.json().project.id;
    home.sqlite
      .prepare('UPDATE automation_subscribers SET enabled=0 WHERE project_id=?')
      .run(projectId);
    const profile = (await home.storage.listAgentProfiles({ projectId })).items.find(
      (p) => p.familySlug === 'coder',
    )!;
    const [config] = await home.storage.listProfileProviderConfigsByProfile(profile.id);
    agents = [];
    for (const name of ['Coder (1)', 'Coder (2)']) {
      agents.push(
        await home.storage.createAgent({
          name,
          projectId,
          profileId: profile.id,
          providerConfigId: config.id,
        }),
      );
    }
    for (const instance of [home, pair.host]) {
      jest
        .mocked(instance.app.get(ProviderAdapterFactory).getAdapter)
        .mockReturnValue(new ClaudeAdapter());
      jest.spyOn(instance.app.get(PtyService), 'startStreaming').mockResolvedValue();
    }
  }, 30000);

  afterEach(async () => {
    try {
      await pair.close();
    } finally {
      if (skip === undefined) delete process.env.SKIP_PREFLIGHT;
      else process.env.SKIP_PREFLIGHT = skip;
      jest.restoreAllMocks();
    }
  }, 30000);

  async function launch(instance = home, agentId = agents[0].id) {
    const { id } = await instance.app.get(SessionRuntime).launch({
      projectId,
      agentId,
      options: { silent: true },
    });
    const providerSessionId = randomUUID();
    const transcriptPath = join(instance.dataDir, 'claude', providerSessionId + '.jsonl');
    const source = { providerName: 'claude', providerSessionId, transcriptPath };
    writeFileSync(transcriptPath, request(providerSessionId, 40));
    await instance.app.get(SessionRowStore).bindDiscoveredTranscript({
      sessionId: id,
      providerSessionId,
      transcriptPath,
      updatedAt: new Date().toISOString(),
    });
    return { id, run: instance.app.get(SessionUsageStore).currentRunSync(id)!, source };
  }

  function crash(id: string) {
    home.app.get(TerminalGateway).handleSessionCrashed({ sessionId: id, sessionName: tmuxOf(id) });
  }

  it('defers a dead terminal of a frozen project at start-up, then retires and drains it on thaw', async () => {
    const { id, run } = await launch();
    await freezer().freeze(projectId);
    dead.add(tmuxOf(id));
    const before = { session: rows().getSession(id), run: store().getRunSync(run.id) };

    await restart();

    expect({ session: rows().getSession(id), run: store().getRunSync(run.id) }).toEqual(before);
    const closed: Array<string | undefined> = [];
    store().onRunClosed((runId) => closed.push(store().getRunSync(runId)?.captureState));
    await freezer().thaw(projectId);
    expect(rows().getSession(id)?.status).toBe('failed');
    await waitForValue(async () => store().getRunSync(run.id)?.captureState === 'complete', 5000);
    expect(closed[0]).toBe('final_pending');
    expect(store().getRunSync(run.id)).toMatchObject({ endReason: 'terminal_lost' });
    expect(store().modelRowsSync([run.id])).toMatchObject([{ input: 40 }]);
  }, 30000);

  it('keeps a crashed terminal of a frozen project as it was and retires it on thaw', async () => {
    home.app.get(SessionUsageDrainService).start();
    const { id, run } = await launch();
    await freezer().freeze(projectId);
    dead.add(tmuxOf(id));
    const before = { session: rows().getSession(id), run: store().getRunSync(run.id) };

    crash(id);

    expect({ session: rows().getSession(id), run: store().getRunSync(run.id) }).toEqual(before);
    await freezer().thaw(projectId);
    expect(rows().getSession(id)?.status).toBe('failed');
    await waitForValue(async () => store().getRunSync(run.id)?.captureState === 'complete', 5000);
  }, 30000);

  it('adopts both sessions that survived the upgrade freeze and retires the dead one, once', async () => {
    const living = await launch(home, agents[0].id);
    const lost = await launch(home, agents[1].id);
    // Sessions from before usage capture have no run.
    home.sqlite.exec('DELETE FROM usage_run_models; DELETE FROM usage_runs;');
    await freezer().freeze(projectId);
    dead.add(tmuxOf(lost.id));
    const lostBefore = rows().getSession(lost.id);

    await restart();

    expect(rows().getSession(lost.id)).toEqual(lostBefore);
    expect([...runsOf(living.id), ...runsOf(lost.id)]).toEqual([]);
    const closed: Array<string | undefined> = [];
    store().onRunClosed((runId) => closed.push(store().getRunSync(runId)?.captureState));
    await freezer().thaw(projectId);
    expect(rows().getSession(living.id)?.status).toBe('running');
    expect(runsOf(living.id)).toMatchObject([{ kind: 'adopted', capture_state: 'open' }]);
    expect(rows().getSession(lost.id)?.status).toBe('failed');
    const [lostRun] = runsOf(lost.id) as Array<{ id: string }>;
    expect(runsOf(lost.id)).toMatchObject([{ kind: 'adopted' }]);
    expect(closed).toEqual(['final_pending']);
    await waitForValue(
      async () => store().getRunSync(lostRun.id)?.captureState !== 'final_pending',
      5000,
    );
    // Adoption never saw the start of the session, so the drained run is partial.
    expect(store().getRunSync(lostRun.id)).toMatchObject({
      captureState: 'partial',
      endReason: 'terminal_lost',
      limitations: ['adopted_running'],
    });
    expect(store().modelRowsSync([lostRun.id])).toMatchObject([{ input: 40, requestCount: 1 }]);

    const snapshot = () => ({
      runs: [...runsOf(living.id), ...runsOf(lost.id)],
      sessions: [rows().getSession(living.id), rows().getSession(lost.id)],
    });
    const settled = snapshot();
    await freezer().thaw(projectId);
    expect(snapshot()).toEqual(settled);

    await home.app
      .get(SessionsService)
      .terminateSession(living.id, { source: 'web-api', reason: 'user-requested' });
    const [adopted] = runsOf(living.id) as Array<{ id: string }>;
    // An adopted run never saw its start, so its stop capture is partial.
    expect(store().getRunSync(adopted.id)).toMatchObject({
      captureState: 'partial',
      endReason: 'stopped',
      limitations: ['adopted_running'],
    });
    expect(store().modelRowsSync([adopted.id])).toMatchObject([{ input: 40, requestCount: 1 }]);
  }, 30000);

  it('leaves a mirrored running VM session and its run unchanged at a Home restart', async () => {
    const host = pair.host;
    await host.storage.createProvider({ name: 'claude', binPath: '/bin/true' });
    const remote = await pair.registerRemote('recovery-host');
    await waitForValue(
      async () =>
        (await home.app.inject({ method: 'GET', url: '/api/remotes' })).json().items[0]?.online,
      10000,
    );
    const start = await home.app.inject({
      method: 'POST',
      url: `/api/remotes/${remote.id}/attach`,
      payload: { projectId },
    });
    const operationId = start.json().id;
    if (!operationId) throw new Error(start.body);
    await waitForValue(async () => {
      const result = (
        await home.app.inject({ method: 'GET', url: '/api/remotes/operations/' + operationId })
      ).json<RemoteOperation>();
      if (result.state === 'failed') throw new Error(JSON.stringify(result.steps));
      return result.state === 'done';
    }, 20000);
    const active = await launch(host);
    await host.app.get(SessionUsageCaptureService).captureRun(active.run.id, active.source);
    // A change feed that loses the run fails the digest, and the repair
    // snapshot is the one that copies the running session row to Home.
    const client = home.app.get(RemoteHostClient);
    const snapshot = jest.spyOn(client, 'exportReplica');
    const changes = client.changes.bind(client);
    const dropped = jest.spyOn(client, 'changes').mockImplementation(async (...args) => {
      const feed = await changes(...args);
      feed.replica.tables.usage_runs = feed.replica.tables.usage_runs?.filter(
        (row) => row.id !== active.run.id,
      );
      return feed;
    });
    await home.app.get(RemoteLiveSyncService).pullNow(projectId);
    dropped.mockRestore();
    expect(snapshot).toHaveBeenCalledWith(remote.id, projectId, 'attach');
    dead.add(tmuxOf(active.id));
    const mirror = () => ({
      session: rows().getSession(active.id),
      run: store().getRunSync(active.run.id),
    });
    const before = mirror();
    expect(before).toMatchObject({
      session: { status: 'running' },
      run: { captureState: 'open', revision: expect.any(Number) },
    });

    await restart();
    expect(mirror()).toEqual(before);
    crash(active.id);
    await home.app.get(SessionUsageDrainService).pass();
    expect(mirror()).toEqual(before);

    home.sqlite.prepare('DELETE FROM usage_run_models WHERE run_id=?').run(active.run.id);
    home.sqlite.prepare('DELETE FROM usage_runs WHERE id=?').run(active.run.id);
    await restart();
    expect(rows().getSession(active.id)).toEqual(before.session);
    expect(runsOf(active.id)).toEqual([]);
  }, 60000);
});
