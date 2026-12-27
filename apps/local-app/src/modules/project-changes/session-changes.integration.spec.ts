import type { ProjectFactEntry } from './project-change-entry';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { createTrackInput } from '../../../test/factories/track';
import { PreflightService } from '../core/services/preflight.service';
import { EventsService } from '../events/services/events.service';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { ProviderMcpEnsureService } from '../providers/services/provider-mcp-ensure.service';
import { ProjectFreezeService } from '../remotes/host/project-freeze.service';
import { RuntimeDirectoryService } from '../runtime-directory/runtime-directory.service';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { PtyService } from '../terminal/services/pty.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalRegistryRehydrator } from '../terminal/services/terminal-registry-rehydrator.service';
import { ProjectChangeJournal } from './project-change-journal';

// The real pipelines, crash listener and recovery run over real rows. Only the terminal and the
// provider preflight are replaced.
describe('Session changes in the project change journal', () => {
  let api: ApiTestApp;
  let seed: SeededRemoteProject;
  let journal: ProjectChangeJournal;
  let generation: string;
  let terminal: jest.Mocked<TerminalIOService>;
  let preflight: jest.SpiedFunction<PreflightService['runChecks']>;

  beforeAll(async () => {
    api = await createApiTestApp();
    journal = api.app.get(ProjectChangeJournal);
    terminal = jest.mocked(api.app.get(TerminalIOService));
  });

  afterAll(() => api.close());

  beforeEach(async () => {
    seed = seedRemoteProject(api.sqlite);
    // The fixture reuses one workspace name, which must be unique in an instance.
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(seed.workspaceId);
    api.sqlite
      .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
      .run(api.rootDir, seed.projectId);
    api.sqlite.exec("UPDATE providers SET bin_path = '/bin/true' WHERE name = 'claude'");
    ({ generation } = journal.readAfter(seed.projectId, null, 0));

    const get = api.app.get.bind(api.app);
    jest.mocked(get(ProviderAdapterFactory).getAdapter).mockReturnValue(new ClaudeAdapter());
    jest
      .spyOn(get(RuntimeDirectoryService), 'resolve')
      .mockResolvedValue({ path: api.rootDir, protection: 'disk', lingerHint: false });
    const { providerId } = await api.storage.getProfileProviderConfig(seed.configId);
    preflight = jest.spyOn(get(PreflightService), 'runChecks').mockResolvedValue({
      overall: 'pass',
      timestamp: new Date().toISOString(),
      checks: [],
      supportedMcpProviders: ['claude'],
      providers: [
        {
          id: providerId,
          name: 'claude',
          status: 'pass',
          message: 'ok',
          binPath: '/bin/true',
          binaryStatus: 'pass',
          binaryMessage: 'ok',
          mcpStatus: 'pass',
        },
      ],
    });
    jest
      .spyOn(get(ProviderMcpEnsureService), 'ensureProjectProvisioning')
      .mockResolvedValue({ success: true, warnings: [] });
    jest.spyOn(get(HooksConfigService), 'ensureHooksConfig').mockResolvedValue();
    jest.spyOn(get(PtyService), 'startStreaming').mockResolvedValue();
    terminal.startHealthCheck = jest.fn();
    terminal.checkSession.mockResolvedValue('alive');
    // A launch waits for a minimum time after the first output.
    const clock = Date.now;
    let elapsed = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + elapsed);
    terminal.waitForOutput.mockImplementation(async () => {
      elapsed += 7000;
      return true;
    });
  });

  afterEach(() => {
    api.sqlite.exec("UPDATE sessions SET status = 'stopped' WHERE status = 'running'");
    jest.restoreAllMocks();
  });

  it('does not take an instance-level event for a change of a project', async () => {
    journal.append(seed.projectId, {
      kind: 'epic',
      code: 'created',
      trackId: null,
      ref: randomUUID(),
    });
    const before = journal.readAfter(seed.projectId, null, 0);
    const changedAt = journal.lastChangeAt(seed.projectId);

    const heard = jest.fn();
    api.app.get(EventEmitter2).once('settings.activity.changed', heard);

    await api.app.get(EventsService).publish('settings.activity.changed', {});

    expect(heard).toHaveBeenCalled();
    expect(journal.readAfter(seed.projectId, null, 0)).toEqual(before);
    expect(journal.lastChangeAt(seed.projectId)).toBe(changedAt);
  });

  /** The session steps of the project, as `[code or end reason, session ID, agent ID]`. */
  function steps(): Array<[string, string, string | undefined]> {
    const { entries } = journal.readAfter(seed.projectId, generation, 0);
    return (entries as ProjectFactEntry[]).map((entry) => [
      entry.code === 'ended' ? entry.reason : entry.code,
      entry.ref,
      entry.related?.agentId,
    ]);
  }

  function sessionRow(status: 'running' | 'stopped' | 'failed', agentId = seed.memberAgentId) {
    const id = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, provider_name_at_launch,
                               provider_session_id, started_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'claude', ?, ?, ?, ?)`,
      )
      .run(id, agentId, id, status, id, now, now, now);
    return id;
  }

  const post = (path: string, payload: Record<string, unknown> = {}) =>
    api.app.inject({
      method: 'POST',
      url: `/api/sessions/${path}`,
      payload: { projectId: seed.projectId, ...payload },
    });
  const launch = () => post('launch', { agentId: seed.memberAgentId });
  const stop = (id: string) => api.app.inject({ method: 'DELETE', url: `/api/sessions/${id}` });
  const crash = (sessionId: string) =>
    api.app.get(EventsService).publish('session.crashed', { sessionId, sessionName: sessionId });

  it('records a launch from its claim to its start', async () => {
    const response = await launch();
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    expect(steps()).toEqual([
      ['starting', id, seed.memberAgentId],
      ['started', id, seed.memberAgentId],
    ]);
  });

  it('records a failure after the claim once and never as a start', async () => {
    terminal.typeCommand.mockRejectedValueOnce(new Error('no pane'));
    expect((await launch()).statusCode).toBe(500);
    const { id } = api.sqlite
      .prepare("SELECT id FROM sessions WHERE agent_id = ? AND status = 'failed'")
      .get(seed.memberAgentId) as { id: string };
    expect(steps()).toEqual([
      ['starting', id, seed.memberAgentId],
      ['launch_failed', id, seed.memberAgentId],
    ]);
  });

  it('records a preflight failure for the agent, without a session', async () => {
    preflight.mockRejectedValueOnce(new Error('no provider'));
    expect((await launch()).statusCode).toBe(500);
    expect(steps()).toEqual([['launch_failed', seed.memberAgentId, seed.memberAgentId]]);
  });

  it('records a launch that fails before the preflight, in the track of the agent', async () => {
    const track = await api.storage.createTrack(createTrackInput(seed.projectId, 'no-checkout'));
    const move = api.sqlite.prepare('UPDATE agents SET track_id = ? WHERE id = ?');
    move.run(track.id, seed.memberAgentId);
    try {
      const response = await launch();
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'TRACK_CHECKOUT_MISSING' });
      expect(steps()).toEqual([['launch_failed', seed.memberAgentId, seed.memberAgentId]]);
      const { entries } = journal.readAfter(seed.projectId, generation, 0);
      expect(entries.map((entry) => entry.trackId)).toEqual([track.id]);
    } finally {
      move.run(null, seed.memberAgentId);
    }
  });

  it('records no failure for a launch that was refused', async () => {
    api.sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(seed.memberAgentId);
    expect((await launch()).statusCode).toBeGreaterThanOrEqual(400);
    const other = seedRemoteProject(api.sqlite);
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(other.workspaceId);
    expect((await post('launch', { agentId: other.memberAgentId })).statusCode).toBeGreaterThan(
      399,
    );
    expect(steps()).toEqual([]);
    expect(journal.readAfter(other.projectId, null, 0).head).toBe(0);
  });

  it('does not record a start of a run that crashed while the pipeline still ran', async () => {
    terminal.waitForOutput.mockImplementationOnce(async () => {
      const { id } = api.sqlite
        .prepare("SELECT id FROM sessions WHERE agent_id = ? AND status = 'running'")
        .get(seed.memberAgentId) as { id: string };
      await crash(id);
      throw new Error('pane lost');
    });
    expect((await launch()).statusCode).toBe(500);
    expect(steps().map(([step]) => step)).toEqual(['starting', 'crashed']);
  });

  it('records one end per run of a session that survived an app restart', async () => {
    const id = sessionRow('running');
    await api.app.get(TerminalRegistryRehydrator).onApplicationBootstrap();
    expect(steps()).toEqual([]);

    expect((await stop(id)).statusCode).toBe(200);
    expect((await stop(id)).statusCode).toBe(200);
    expect((await post(`${id}/restore`)).json()).toMatchObject({ id, status: 'running' });
    await crash(id);
    await crash(id);
    await stop(id);
    expect(api.app.get(SessionRowStore).getSession(id)?.status).toBe('failed');
    expect(steps()).toEqual(
      ['stopped', 'starting', 'restored', 'crashed'].map((step) => [step, id, seed.memberAgentId]),
    );
  });

  it('records a failed restore against the agent that tried it, not the owner that gets it back', async () => {
    const id = sessionRow('stopped');
    terminal.typeCommand.mockRejectedValueOnce(new Error('no pane'));
    const response = await post(`${id}/restore`, { targetAgentId: seed.leadAgentId });
    expect(response.statusCode).toBe(500);
    expect(api.app.get(SessionRowStore).getSession(id)).toMatchObject({
      status: 'stopped',
      agentId: seed.memberAgentId,
    });
    expect(steps()).toEqual([
      ['starting', id, seed.leadAgentId],
      ['restore_rolled_back', id, seed.leadAgentId],
    ]);
  });

  it('records a dead terminal of a frozen project only after the thaw', async () => {
    const id = sessionRow('running');
    const freezer = api.app.get(ProjectFreezeService);
    await freezer.freeze(seed.projectId);
    terminal.checkSession.mockResolvedValue('gone');
    await crash(id);
    const frozen = ['frozen', seed.projectId, undefined];
    expect(steps()).toEqual([frozen]);
    await freezer.thaw(seed.projectId);
    expect(steps()).toEqual([
      frozen,
      ['thawed', seed.projectId, undefined],
      ['retired', id, seed.memberAgentId],
    ]);
  });

  it.each(['stopSession', 'stopOrphan', 'markLaunchFailed', 'retireConfirmedLoss'] as const)(
    '%s records nothing for an ended row or a transaction that rolls back',
    async (method) => {
      const rows = api.app.get(SessionRowStore);
      const now = new Date().toISOString();
      const end = (id: string) =>
        method === 'stopSession' ? rows.stopSession(id, now, null) : rows[method](id, now);
      for (const status of ['stopped', 'failed'] as const) {
        const ended = sessionRow(status);
        end(ended);
        expect(rows.getSession(ended)?.status).toBe(status);
      }
      const id = sessionRow('running');
      await expect(
        api.app.get(TransactionRunner).runImmediateQueued(() => {
          end(id);
          throw new Error('caller failed');
        }),
      ).rejects.toThrow('caller failed');
      expect(rows.getSession(id)?.status).toBe('running');
      expect(steps()).toEqual([]);

      end(id);
      expect(steps()).toHaveLength(1);
    },
  );
});
