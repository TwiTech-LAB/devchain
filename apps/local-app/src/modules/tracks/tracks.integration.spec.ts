// HTTP injection and real SQLite cover query validation, project lookup and
// JSON serialization together. The worktree boundary keeps Git out of these tests.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createTrackCheckoutFixture } from '../../../test/factories/track';
import { EpicsService } from '../epics/services/epics.service';
import { OpencodeAdapter } from '../providers/adapters/opencode.adapter';
import { ProviderCliVersionProbe } from '../providers/services/provider-cli-version-probe.service';
import { CodexAdapter } from '../providers/adapters/codex.adapter';
import { CodexAppServerClient } from '../providers/services/codex-app-server.client';
import { ensureProvider } from '../remotes/replica/__fixtures__/replica-seed';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { ClaudeLaunchSettingsMaterializerService } from '../runtime-context-capture/claude-launch-settings-materializer.service';
import { RuntimeDirectoryService } from '../runtime-directory/runtime-directory.service';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { PreflightService } from '../core/services/preflight.service';
import { ProviderMcpEnsureService } from '../providers/services/provider-mcp-ensure.service';
import { PtyService } from '../terminal/services/pty.service';
import type { TrackForkRequest } from '../storage/models/domain.models';
import { join } from 'node:path';
import { createReviewInput } from '../../../test/factories/review';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { REALTIME_BROADCASTER } from '../realtime/ports/realtime-broadcaster.port';
import { ReviewSuggestionApplier } from '../reviews/services/review-suggestion-applier.service';
import type { SessionDetailDto } from '../sessions/dtos/sessions.dto';
import { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import { SessionLifecycleFacade } from '../sessions/services/session-lifecycle-facade.service';
import { SessionRuntime } from '../sessions/services/session-runtime/session-runtime.service';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { TeamsStore } from '../teams/storage/teams.store';
import {
  FakeProcessExecutor,
  UNCLEAR_TMUX_REPLIES,
} from '../terminal/services/process-executor/fake-process-executor';
import { checkSession } from '../terminal/services/terminal-io/lifecycle';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { WorktreeError } from '../worktrees/worktrees.errors';
import { WorktreesService } from '../worktrees/worktrees.service';
import type { TrackCheckoutInspection } from '../worktrees/worktrees.types';
import type { TrackDetails, TrackForkResult, TrackLaunch } from './tracks.service';

const baseSha = 'a'.repeat(40);
const trackSha = 'b'.repeat(40);
const now = '2026-01-01T00:00:00.000Z';

describe('Tracks lifecycle over HTTP', () => {
  let api: ApiTestApp;
  let seed: SeededRemoteProject;
  const folders = createTrackCheckoutFixture();
  let checkoutPath: string | undefined;
  let checkouts: Set<string>;
  let git: ReturnType<typeof mockWorktrees>;
  const broadcastEvent = jest.fn();

  function mockWorktrees() {
    return {
      inspectMain: jest.fn(),
      planTrackCheckout: jest.fn().mockResolvedValue({ baseBranch: 'main', baseSha }),
      createTrackCheckout: jest.fn(async (projectId: string, trackId: string) => {
        const track = await api.storage.getTrack(trackId);
        const existing = await api.storage.getWorktreeByName(projectId, track.slug);
        const row =
          existing ??
          (await api.storage.createWorktree({
            projectId,
            trackId,
            name: track.slug,
            path: checkoutPath ?? join(api.rootDir, 'worktrees', track.slug),
            branch: track.branch,
            baseBranch: track.baseBranch,
            baseSha: track.baseSha,
            createdByType: 'user',
          }));
        checkouts.add(trackId);
        return row;
      }),
      inspectTrackCheckout: jest.fn(
        async (_projectId: string, trackId: string): Promise<TrackCheckoutInspection> => {
          const track = await api.storage.getTrack(trackId);
          const present = checkouts.has(trackId);
          return {
            status: present ? 'clean' : 'missing',
            path: checkoutPath ?? join(api.rootDir, 'worktrees', track.slug),
            expectedBranch: track.branch,
            registered: present,
            setupIncomplete: false,
            directoryPresent: present,
            currentBranch: present ? track.branch : null,
            headSha: present ? trackSha : null,
            ahead: present ? 1 : null,
            behind: present ? 0 : null,
            dirtyFiles: [],
            mergeInProgress: present ? false : null,
            differingEnvFiles: [],
            unsavedWork: [],
          };
        },
      ),
      mergeTrackCheckout: jest
        .fn()
        .mockResolvedValue({ baseBranch: 'main', oldSha: baseSha, newSha: trackSha }),
      removeTrackCheckout: jest.fn(async (_projectId: string, trackId: string) => {
        checkouts.delete(trackId);
      }),
      previewTrackMerge: jest.fn(),
    };
  }

  beforeEach(async () => {
    broadcastEvent.mockClear();
    checkouts = new Set();
    git = mockWorktrees();
    api = await createApiTestApp((builder) =>
      builder
        .overrideProvider(TranscriptPathValidator)
        .useFactory({
          factory: () =>
            new TranscriptPathValidator({
              claude: [join(process.env.HOME!, '.claude', 'projects')],
            }),
        })
        .overrideProvider(WorktreesService)
        .useValue(git)
        .overrideProvider(REALTIME_BROADCASTER)
        .useValue({ broadcastEvent }),
    );
    seed = seedRemoteProject(api.sqlite);
  });

  afterEach(async () => {
    await api.close();
    await folders.cleanup();
    checkoutPath = undefined;
    jest.restoreAllMocks();
  });

  async function create(name = 'Review Queue', launch?: TrackLaunch): Promise<TrackDetails> {
    const response = await api.app.inject({
      method: 'POST',
      url: '/api/tracks',
      payload: { projectId: seed.projectId, name, launch },
    });
    expect(response.statusCode).toBe(201);
    return response.json<TrackDetails>();
  }

  function post(track: TrackDetails, suffix: string, input: Record<string, unknown> = {}) {
    return api.app.inject({
      method: 'POST',
      url: `/api/tracks/${track.id}/${suffix}`,
      payload: { projectId: seed.projectId, ...input },
    });
  }

  function remove(track: TrackDetails, discard = false) {
    return api.app.inject({
      method: 'DELETE',
      url: `/api/tracks/${track.id}?projectId=${seed.projectId}&discard=${discard}`,
    });
  }

  function runningSession(agentId: string, tmux: string): string {
    const id = randomUUID();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(id, agentId, tmux, now, now, now);
    return id;
  }

  describe('POST /api/tracks/fork-session', () => {
    const url = '/api/tracks/fork-session';
    let body: TrackForkRequest;
    let terminal: jest.Mocked<TerminalIOService>;
    let copy: jest.SpiedFunction<ClaudeAdapter['prepareForkLaunch']>;
    const submit = (changes: Record<string, unknown> = {}) =>
      api.app.inject({ method: 'POST', url, payload: { ...body, ...changes } });
    const availability = () =>
      api.app.inject({
        method: 'GET',
        url: url + '/availability',
        query: {
          projectId: body.projectId,
          sourceSessionId: body.sourceSessionId,
          expectedAgentId: body.expectedAgentId,
        },
      });
    const result = () => api.storage.findTrackFork(body);
    const sessionRow = (id: string) =>
      api.sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id);

    beforeEach(async () => {
      checkoutPath = await folders.create();
      const { memberAgentId, projectId } = seed;
      api.sqlite.prepare('DELETE FROM team_members WHERE agent_id = ?').run(memberAgentId);
      api.sqlite
        .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
        .run(api.rootDir, projectId);
      api.sqlite.exec("UPDATE providers SET bin_path='/bin/true' WHERE name='claude'");
      api.sqlite
        .prepare('UPDATE profile_provider_configs SET options = ? WHERE id = ?')
        .run('--model sonnet startup-prompt', seed.configId);
      const sourceSessionId = runningSession(memberAgentId, 'main');
      body = {
        projectId,
        sourceSessionId,
        expectedAgentId: memberAgentId,
        name: 'My Fork',
        baseBranch: 'main',
        requestId: randomUUID(),
      };
      const dir = join(api.rootDir, '.claude', 'projects', 'main');
      const transcript = join(dir, 'native.jsonl');
      await mkdir(dir, { recursive: true });
      await writeFile(
        transcript,
        JSON.stringify({
          sessionId: 'native',
          cwd: api.rootDir,
          message: { text: 'earlier turn' },
        }) + '\n',
      );
      api.sqlite
        .prepare(
          `UPDATE sessions SET epic_id=?, provider_name_at_launch='claude', provider_session_id='native', transcript_path=?, activity_state='idle' WHERE id=?`,
        )
        .run(seed.rootEpicId, transcript, sourceSessionId);

      const adapter = new ClaudeAdapter();
      copy = jest.spyOn(adapter, 'prepareForkLaunch');
      jest.mocked(api.app.get(ProviderAdapterFactory).getAdapter).mockReturnValue(adapter);
      jest
        .spyOn(api.app.get(RuntimeDirectoryService), 'resolve')
        .mockResolvedValue({ path: api.rootDir, protection: 'disk', lingerHint: false });
      const { providerId } = await api.storage.getProfileProviderConfig(seed.configId);
      jest.spyOn(api.app.get(PreflightService), 'runChecks').mockResolvedValue({
        overall: 'pass',
        timestamp: now,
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
        .spyOn(api.app.get(ProviderMcpEnsureService), 'ensureProjectProvisioning')
        .mockResolvedValue({ success: true, warnings: [] });
      jest.spyOn(api.app.get(HooksConfigService), 'ensureHooksConfig').mockResolvedValue();
      jest.spyOn(api.app.get(PtyService), 'startStreaming').mockResolvedValue();
      terminal = jest.mocked(api.app.get(TerminalIOService));
      terminal.startHealthCheck = jest.fn();
      terminal.checkSession.mockResolvedValue('alive');
    });

    // Read each protected script before the terminal consumes it. A correct pane cwd alone
    // cannot detect a CLI that switches directories after startup.
    it('pins the Codex checkout across retry, restore, config switch, fork, rollback and restart', async () => {
      const { projectId, profileId, configId } = seed;
      const providerId = ensureProvider(api.sqlite, randomUUID(), 'codex', null);
      api.sqlite.prepare("UPDATE providers SET bin_path='/bin/true' WHERE id=?").run(providerId);
      api.sqlite
        .prepare('UPDATE profile_provider_configs SET provider_id=?, options=? WHERE id=?')
        .run(providerId, '--cd /main --model first startup-greeting --image start.png', configId);
      api.sqlite
        .prepare("UPDATE sessions SET provider_name_at_launch='codex' WHERE id=?")
        .run(body.sourceSessionId);
      const next = await api.storage.createProfileProviderConfig({
        profileId,
        providerId,
        name: 'second',
        options: '-C/other --model second switched-greeting -i switched.png',
        env: null,
      });
      const appServer = new CodexAppServerClient();
      const request = jest.spyOn(appServer, 'request').mockImplementation(async ({ params }) => {
        const id = randomUUID();
        return { thread: { id, cwd: params.cwd, path: join(api.rootDir, id + '.jsonl') } };
      });
      jest
        .mocked(api.app.get(ProviderAdapterFactory).getAdapter)
        .mockReturnValue(new CodexAdapter(appServer));
      const preflight = jest.mocked(api.app.get(PreflightService).runChecks);
      const checks = await preflight();
      preflight.mockResolvedValue({
        ...checks,
        providers: [{ ...checks.providers[0], name: 'codex', id: providerId }],
      });
      const scripts: string[] = [];
      terminal.typeCommand.mockImplementation(async (_target, argv) => {
        scripts.push(await readFile(argv[1], 'utf8'));
        if (scripts.length === 1) throw new Error('test launch failure');
      });
      const failure = await submit();
      expect(failure.json()).toMatchObject({
        details: { retryable: true, childSessionId: expect.any(String) },
      });
      const configure = api.sqlite.prepare(
        'UPDATE profile_provider_configs SET options=? WHERE id=?',
      );
      configure.run('--cd --model first', configId);
      expect((await submit()).json()).toMatchObject({
        details: { retryable: true, childSessionId: failure.json().details.childSessionId },
      });
      expect(scripts).toHaveLength(1);
      configure.run('--cd=/main --model first startup-greeting --image start.png', configId);
      const retry = await submit();
      const { track, session, copiedAgentId: agentId } = retry.json<TrackForkResult>();
      expect(session.status).toBe('running');
      const launched = async (url: string, input: Record<string, unknown> = {}) => {
        const res = await api.app.inject({
          method: 'POST',
          url: '/api/sessions/' + url,
          payload: { projectId, ...input },
        });
        expect(res.json()).toMatchObject({ status: 'running', agentId });
        return res.json<SessionDetailDto>();
      };
      const replacement = { replaceRunningSessionId: session.id };
      const stop = async (id: string) =>
        expect(
          (await api.app.inject({ method: 'DELETE', url: '/api/sessions/' + id })).statusCode,
        ).toBe(200);
      await stop(session.id);
      await launched(session.id + '/restore');
      await stop(session.id);
      await launched(session.id + '/restore', { switchToProviderConfigId: next.id });
      expect(request).toHaveBeenCalledTimes(1);
      const savePointId = randomUUID();
      api.sqlite
        .prepare(
          `INSERT INTO sessions(id,agent_id,parent_session_id,kind,status,provider_name_at_launch,provider_session_id,transcript_path,started_at,created_at,updated_at)
        VALUES(?,?,?,'save_point','stopped','codex','saved','/saved',?,?,?)`,
        )
        .run(savePointId, agentId, session.id, now, now, now);
      await launched(session.id + '/rollback', { ...replacement, savePointId, keepCurrent: false });
      const local = await launched(session.id + '/start', replacement);
      expect(request).toHaveBeenCalledTimes(3);
      expect(request.mock.calls.slice(1).map(([{ params }]) => params.cwd)).toEqual([
        undefined,
        undefined,
      ]);

      const currentTime = Date.now;
      let elapsed = 0;
      jest.spyOn(Date, 'now').mockImplementation(() => currentTime() + elapsed);
      terminal.waitForOutput.mockImplementation(async () => {
        elapsed += 7000;
        return true;
      });
      await stop(local.id);
      await launched('launch', { agentId, options: { silent: true } });
      await api.app.get(SessionLifecycleFacade).restart(agentId, projectId);
      expect(scripts).toHaveLength(8);
      // Compare the stored snapshots to the actual launch scripts across retries and config switches.
      const runs = api.sqlite.prepare(
        'SELECT ordinal,kind,configured_model,provider_config_name,track_id FROM usage_runs WHERE session_id=? ORDER BY ordinal',
      );
      expect(runs.all(session.id)).toMatchObject([
        { ordinal: 0, kind: 'fork', configured_model: 'first', track_id: track.id },
        { ordinal: 1, kind: 'fork', configured_model: 'first' },
        { ordinal: 2, kind: 'restore', configured_model: 'first' },
        { ordinal: 3, kind: 'restore', configured_model: 'second', provider_config_name: 'second' },
        { ordinal: 4, kind: 'rollback', configured_model: 'second' },
      ]);
      expect(runs.all(local.id)).toMatchObject([
        { ordinal: 0, kind: 'fork', configured_model: 'second' },
      ]);
      expect(runs.all(savePointId)).toEqual([]);

      const journal = api.app.get(ProjectChangeJournal);
      const { generation } = journal.readAfter(projectId, null, 0);
      const steps = journal
        .readAfter(projectId, generation, 0)
        .entries.flatMap((entry) => (entry.kind === 'session' ? [entry] : []));
      expect(steps.every(({ trackId }) => trackId === track.id)).toBe(true);
      expect(steps.every(({ related }) => related?.agentId === agentId)).toBe(true);
      const codesOf = (id: string) =>
        steps
          .filter(({ ref }) => ref === id)
          .map((entry) => (entry.code === 'ended' ? entry.reason : entry.code));
      const start = ['starting', 'started'];
      const restore = ['starting', 'restored'];
      expect(codesOf(session.id)).toEqual([
        ...['starting', 'launch_failed'],
        ...[...start, 'stopped'],
        ...[...restore, 'stopped'],
        ...[...restore, 'stopped'],
        ...[...restore, 'stopped'],
      ]);
      expect(codesOf(local.id)).toEqual([...start, 'stopped']);

      for (const [index, script] of scripts.entries()) {
        expect(script).toContain("'--cd' '" + track.checkoutPath + "'");
        expect(script).not.toContain('/main');
        expect(script).not.toContain('/other');
        expect(script).toContain('/mcp/track/' + track.id);
        expect(script).toContain("'--model' '" + (index < 3 ? 'first' : 'second') + "'");
        if (index < 4) expect(script).toContain(session.providerSessionId);
        if (index < 6) expect(script).not.toMatch(/-greeting|start.png|switched.png/);
        else expect(script).toContain('switched-greeting');
      }
    });

    it('forks the non-owner once under concurrent submission and replays the stopped child', async () => {
      expect((await availability()).json()).toEqual({ available: true });
      const [first, repeated] = await Promise.all([submit(), submit()]);
      expect(first.json()).toMatchObject({ session: { status: 'running' } });
      expect(first.statusCode).toBe(201);
      const { track, copiedAgentId, session } = first.json<TrackForkResult>();
      expect(repeated.json()).toMatchObject({
        copiedAgentId,
        session: { id: session.id },
        track: { id: track.id },
      });
      expect(track.ownerAgentId).not.toBe(copiedAgentId);
      expect(await api.storage.getAgent(copiedAgentId)).toMatchObject({
        trackId: track.id,
        name: 'Member',
      });
      expect(sessionRow(body.sourceSessionId)).toMatchObject({
        status: 'running',
        tmux_session_id: 'main',
        epic_id: seed.rootEpicId,
        provider_session_id: 'native',
      });
      expect(sessionRow(session.id)).toMatchObject({
        agent_id: copiedAgentId,
        status: 'running',
        parent_session_id: body.sourceSessionId,
        epic_id: null,
        inherited_session_ids: null,
        provider_session_id: session.providerSessionId,
      });
      expect(session.providerSessionId).not.toBe('native');
      expect(
        api.sqlite
          .prepare("SELECT COUNT(*) AS count FROM sessions WHERE kind = 'save_point'")
          .get(),
      ).toEqual({ count: 0 });
      expect(copy).toHaveBeenCalledTimes(1);
      expect(git.createTrackCheckout).toHaveBeenCalledTimes(1);
      expect(terminal.createEmptySession).toHaveBeenCalledWith(session.tmuxSessionId, {
        cwd: checkoutPath,
      });
      expect(api.app.get(PtyService).startStreaming).toHaveBeenCalledWith(
        session.id,
        session.tmuxSessionId,
      );
      expect(terminal.destroyExpectedSession).not.toHaveBeenCalled();
      expect(terminal.deliverImmediate).not.toHaveBeenCalled();
      expect(terminal.deliver).not.toHaveBeenCalled();
      const script = await readFile(terminal.typeCommand.mock.calls[0][1][1], 'utf8');
      expect(script).toContain('--resume');
      expect(script).toContain(session.providerSessionId);
      expect(script).toContain('DEVCHAIN_SESSION_START_SOURCE');
      expect(script).toContain('/mcp/track/' + track.id);
      expect(script).toContain('x-devchain-session-id');
      expect(script).not.toContain('startup-prompt');
      expect((await submit({ name: 'Changed' })).statusCode).toBe(409);
      api.sqlite.prepare("UPDATE sessions SET status='stopped' WHERE id=?").run(session.id);
      expect((await submit()).json()).toMatchObject({
        session: { id: session.id, status: 'stopped' },
      });
      api.sqlite.prepare('DELETE FROM sessions WHERE id=?').run(session.id);
      expect((await submit()).json()).toMatchObject({
        details: { reason: 'TRACK_FORK_CHILD_MISSING', retryable: false },
      });
      expect(terminal.typeCommand).toHaveBeenCalledTimes(1);
    });

    it('reconciles an orphaned child without starting another provider', async () => {
      const first = await submit();
      const { session } = first.json<TrackForkResult>();
      terminal.checkSession.mockResolvedValueOnce('gone');
      expect((await submit()).json()).toMatchObject({
        session: { id: session.id, status: 'stopped' },
      });
      expect(sessionRow(session.id)).toMatchObject({ status: 'stopped' });
      expect(
        api.sqlite
          .prepare('SELECT ordinal,capture_state,ended_at FROM usage_runs WHERE session_id=?')
          .all(session.id),
      ).toEqual([{ ordinal: 0, capture_state: 'final_pending', ended_at: expect.any(String) }]);
      expect(terminal.typeCommand).toHaveBeenCalledTimes(1);
    });

    it.each(UNCLEAR_TMUX_REPLIES)(
      'changes no source or child session when tmux gives %s',
      async (_name, reply) => {
        const executor = new FakeProcessExecutor();
        executor.enqueueResponse(reply);
        terminal.checkSession.mockImplementationOnce((target) => checkSession(executor, target));
        const refused = await submit();
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ code: 'TERMINAL_CHECK_FAILED' });
        expect(await result()).toBeNull();

        const { session } = (await submit()).json<TrackForkResult>();
        executor.enqueueResponse(reply);
        terminal.checkSession.mockImplementationOnce((target) => checkSession(executor, target));
        expect((await submit()).statusCode).toBe(409);
        expect(sessionRow(session.id)).toMatchObject({ status: 'running' });
        expect(terminal.typeCommand).toHaveBeenCalledTimes(1);
      },
    );

    it('refuses a replacement with the same name after destination preflight failed', async () => {
      const preflight = jest.mocked(api.app.get(PreflightService).runChecks);
      preflight.mockRejectedValueOnce(new Error('private details'));
      const failure = await submit();
      const state = await result();
      expect(failure.json()).toMatchObject({
        details: { trackStatus: 'active', childSessionId: null, retryable: true },
      });
      expect(preflight).toHaveBeenCalledWith(
        checkoutPath,
        expect.objectContaining({
          session: expect.objectContaining({ forkTrackId: state?.track.id }),
        }),
      );
      api.sqlite.prepare('DELETE FROM agents WHERE id=?').run(state!.copiedAgentId);
      await api.storage.createAgent({
        name: 'Member',
        projectId: seed.projectId,
        profileId: seed.profileId,
        providerConfigId: seed.configId,
        trackId: state!.track.id,
      });
      expect((await submit()).json()).toMatchObject({
        details: { reason: 'TRACK_FORK_TARGET_INVALID', retryable: false },
      });
      expect(copy).not.toHaveBeenCalled();
      expect(terminal.typeCommand).not.toHaveBeenCalled();
    });

    it('refuses invalid, foreign, stale, busy or ineligible sources before planning a checkout', async () => {
      expect((await submit({ launch: 'all' })).statusCode).toBe(400);
      expect((await submit({ expectedAgentId: seed.leadAgentId })).statusCode).toBe(409);
      expect((await submit({ sourceSessionId: randomUUID() })).statusCode).toBe(404);
      const other = await api.storage.createProject({
        name: 'Other project',
        rootPath: join(api.rootDir, 'other'),
        description: null,
        isTemplate: false,
      });
      expect((await submit({ projectId: other.id })).statusCode).toBe(403);
      terminal.checkSession.mockResolvedValueOnce('gone');
      expect((await submit()).statusCode).toBe(409);
      api.sqlite
        .prepare("UPDATE sessions SET activity_state='busy' WHERE id=?")
        .run(body.sourceSessionId);
      expect((await availability()).json()).toEqual({ available: false, reason: 'SESSION_BUSY' });
      expect((await submit()).statusCode).toBe(409);
      api.sqlite
        .prepare("UPDATE sessions SET activity_state='idle' WHERE id=?")
        .run(body.sourceSessionId);
      api.sqlite
        .prepare('INSERT INTO team_members(team_id,agent_id,created_at) VALUES (?,?,?)')
        .run(seed.teamId, seed.memberAgentId, now);
      expect((await availability()).json()).toEqual({
        available: false,
        reason: 'SAVE_POINTS_TEAM_MEMBER',
      });
      api.sqlite.prepare('DELETE FROM team_members WHERE agent_id = ?').run(seed.memberAgentId);
      api.sqlite
        .prepare("UPDATE profile_provider_configs SET options = '--resume stale' WHERE id=?")
        .run(seed.configId);
      expect((await submit()).statusCode).toBe(400);
      expect(git.planTrackCheckout).not.toHaveBeenCalled();
      expect(await result()).toBeNull();
    });

    it('refuses an OpenCode separator directory before a CLI probe or track reservation', async () => {
      const providerId = ensureProvider(api.sqlite, randomUUID(), 'opencode', null);
      api.sqlite.prepare("UPDATE providers SET bin_path='/bin/true' WHERE id=?").run(providerId);
      api.sqlite
        .prepare('UPDATE profile_provider_configs SET provider_id=?, options=? WHERE id=?')
        .run(providerId, '--standalone -- "' + api.rootDir + '"', seed.configId);
      api.sqlite
        .prepare("UPDATE sessions SET provider_name_at_launch='opencode' WHERE id=?")
        .run(body.sourceSessionId);
      jest
        .mocked(api.app.get(ProviderAdapterFactory).getAdapter)
        .mockReturnValue(new OpencodeAdapter());
      const probe = jest
        .spyOn(api.app.get(ProviderCliVersionProbe), 'probeForFork')
        .mockResolvedValue(null);
      expect((await availability()).json()).toEqual({
        available: false,
        reason: 'TRACK_FORK_UNSUPPORTED',
      });
      expect((await submit()).statusCode).toBe(400);
      expect(probe).not.toHaveBeenCalled();
      expect(git.planTrackCheckout).not.toHaveBeenCalled();
      expect(terminal.createEmptySession).not.toHaveBeenCalled();
      expect(await result()).toBeNull();
    });

    it('refuses Claude safe mode before reserving a track because it disables MCP', async () => {
      api.sqlite
        .prepare('UPDATE profile_provider_configs SET options = ? WHERE id = ?')
        .run('--model sonnet --safe-mode', seed.configId);
      expect((await availability()).json()).toEqual({
        available: false,
        reason: 'TRACK_MCP_UNAVAILABLE',
      });
      const response = await submit();
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ details: { code: 'TRACK_MCP_UNAVAILABLE' } });
      expect(await result()).toBeNull();
    });

    it('continues interrupted setup with the reserved track after rechecking Main', async () => {
      git.createTrackCheckout.mockRejectedValueOnce(new Error('private details'));
      const failure = await submit();
      const state = await result();
      expect(failure.json()).toMatchObject({
        code: 'track_fork_incomplete',
        details: { trackStatus: 'failed', trackId: state?.track.id, retryable: true },
      });
      expect(failure.body).not.toContain('private details');
      expect(copy).not.toHaveBeenCalled();
      terminal.checkSession.mockResolvedValueOnce('gone');
      expect((await submit()).statusCode).toBe(409);
      expect(git.createTrackCheckout).toHaveBeenCalledTimes(1);
      expect((await submit()).json()).toMatchObject({
        track: { id: state?.track.id, status: 'active' },
      });
      expect(git.planTrackCheckout).toHaveBeenCalledTimes(1);
      expect(copy).toHaveBeenCalledTimes(1);
    });

    it.each(['turn', 'occupied', 'settings', 'rollback'])(
      'discards the unbound copy on %s and retries on the same track',
      async (race) => {
        let transcript = '';
        let occupant: string | undefined;
        copy.mockImplementationOnce(async (input) => {
          expect(api.sqlite.inTransaction).toBe(false);
          const prepared = await new ClaudeAdapter().prepareForkLaunch(input);
          transcript = prepared.transcriptPath;
          if (race === 'turn') {
            const transition = api.sqlite.prepare(
              'UPDATE sessions SET activity_state=?, busy_since=? WHERE id=?',
            );
            transition.run('busy', now, body.sourceSessionId);
            transition.run('idle', now, body.sourceSessionId);
          } else if (race === 'occupied') {
            occupant = runningSession((await result())!.copiedAgentId!, 'occupied');
          } else if (race === 'settings') {
            api.sqlite
              .prepare("UPDATE profile_provider_configs SET options='--model opus' WHERE id=?")
              .run(seed.configId);
          } else {
            api.sqlite.exec(
              "CREATE TRIGGER refuse_binding BEFORE UPDATE OF fork_child_session_id ON tracks BEGIN SELECT RAISE(ABORT,'rollback'); END",
            );
          }
          return prepared;
        });
        const failure = await submit();
        const state = await result();
        expect(failure.json()).toMatchObject({
          details: {
            code: 'TRACK_FORK_INCOMPLETE',
            trackId: state?.track.id,
            retryable: true,
            childSessionId: null,
            ...(race === 'turn' && { reason: 'SESSION_BUSY' }),
          },
        });
        expect(state?.childSessionId).toBeNull();
        expect(
          api.sqlite
            .prepare('SELECT id FROM sessions WHERE parent_session_id = ?')
            .all(body.sourceSessionId),
        ).toHaveLength(0);
        await expect(readFile(transcript)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(terminal.typeCommand).not.toHaveBeenCalled();
        if (occupant) {
          expect((await submit()).statusCode).toBe(409);
          expect(copy).toHaveBeenCalledTimes(1);
          api.sqlite.prepare("UPDATE sessions SET status='stopped' WHERE id=?").run(occupant);
        }
        api.sqlite.exec('DROP TRIGGER IF EXISTS refuse_binding');
        expect((await submit()).json()).toMatchObject({
          track: { id: state?.track.id },
          session: { status: 'running' },
        });
        expect(git.createTrackCheckout).toHaveBeenCalledTimes(1);
        expect(terminal.destroyExpectedSession).not.toHaveBeenCalled();
      },
    );

    it('keeps a bound Claude child restorable after managed command construction fails', async () => {
      const first = await submit();
      const { session } = first.json<TrackForkResult>();
      const { id, providerSessionId, transcriptPath } = session;
      expect(
        (await api.app.inject({ method: 'DELETE', url: '/api/sessions/' + id })).statusCode,
      ).toBe(200);
      const restore = () =>
        api.app.inject({
          method: 'POST',
          url: '/api/sessions/' + id + '/restore',
          payload: { projectId: seed.projectId },
        });
      const settings = jest.spyOn(api.app.get(ClaudeLaunchSettingsMaterializerService), 'prepare');
      settings.mockRejectedValueOnce(new Error('managed settings unavailable'));
      expect((await restore()).statusCode).toBe(500);
      expect(sessionRow(id)).toMatchObject({
        status: 'stopped',
        provider_session_id: providerSessionId,
        transcript_path: transcriptPath,
      });
      expect(terminal.typeCommand).toHaveBeenCalledTimes(1);
      expect(await readFile(transcriptPath!, 'utf8')).toContain('earlier turn');

      settings.mockResolvedValueOnce({
        optionArgs: ['--settings', '/private/managed.json'],
        runtimeEnv: {},
      });
      expect((await restore()).json()).toMatchObject({ id, status: 'running' });
      expect(sessionRow(id)).toMatchObject({
        provider_session_id: providerSessionId,
        transcript_path: transcriptPath,
      });
      const script = await readFile(terminal.typeCommand.mock.calls[1][1][1], 'utf8');
      expect(script).toContain("'--resume' '" + providerSessionId + "'");
      expect(script).toContain('/private/managed.json');
      expect(script).toContain('DEVCHAIN_SESSION_START_SOURCE=fork');
      expect(script).not.toContain('startup-prompt');
      expect(copy).toHaveBeenCalledTimes(1);
      expect(terminal.deliverImmediate).not.toHaveBeenCalled();
    });

    it('resumes the bound failed child once even after Main stops, without a second copy', async () => {
      terminal.typeCommand.mockRejectedValueOnce(new Error('private command'));
      const failure = await submit();
      const state = await result();
      const id = state!.childSessionId!;
      expect(failure.json()).toMatchObject({ details: { childSessionId: id, retryable: true } });
      expect(failure.body).not.toContain('private command');
      expect(sessionRow(id)).toMatchObject({ status: 'failed' });
      const { providerSessionId, transcriptPath } = await copy.mock.results[0].value;
      expect(await readFile(transcriptPath, 'utf8')).toContain('earlier turn');
      api.sqlite
        .prepare("UPDATE sessions SET status='stopped' WHERE id=?")
        .run(body.sourceSessionId);
      const retry = await submit();
      expect(retry.json()).toMatchObject({
        track: { id: state?.track.id },
        session: { id, providerSessionId, transcriptPath, status: 'running' },
      });
      const script = await readFile(terminal.typeCommand.mock.calls[1][1][1], 'utf8');
      expect(script).toContain(providerSessionId);
      expect(script).not.toContain('startup-prompt');
      expect(copy).toHaveBeenCalledTimes(1);
      expect(terminal.destroyExpectedSession).toHaveBeenCalledTimes(1);
      expect(terminal.deliverImmediate).not.toHaveBeenCalled();
    });
  });

  it('returns Main status or JSON null for the requested project without any tracks', async () => {
    const path = `/api/tracks/main-status?projectId=${seed.projectId}`;
    const status = {
      branch: 'main',
      comparisonBranch: 'origin/main',
      ahead: 0,
      behind: 2,
      uncommittedFileCount: null,
    };
    const { rootPath } = await api.storage.getProject(seed.projectId);
    git.inspectMain.mockImplementation(async (root: string) => (root === rootPath ? status : null));
    const response = await api.app.inject(path);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status });
    git.inspectMain.mockResolvedValueOnce(null);
    const unavailable = await api.app.inject(path);
    expect(unavailable.statusCode).toBe(200);
    expect(unavailable.json()).toEqual({ status: null });
  });

  describe('GET /api/tracks/epic-summary', () => {
    const path = '/api/tracks/epic-summary';
    const later = '2026-01-02T00:00:00.000Z';

    it('returns only project parents across tracks and counts all direct children', async () => {
      const track = await create();
      git.inspectTrackCheckout.mockClear();
      const { projectId, rootEpicId, peerEpicId, spareEpicId, childEpicId, statusIds } = seed;
      const [backlog, done, archived] = statusIds;
      const rename = api.sqlite.prepare('UPDATE statuses SET label = ? WHERE id = ?');
      rename.run('Backlog', backlog);
      rename.run(' dOnE ', done);
      rename.run('Archived work', archived);
      api.sqlite.prepare('UPDATE epics SET updated_at = ? WHERE id = ?').run(later, rootEpicId);
      api.sqlite.prepare('UPDATE epics SET status_id = ? WHERE id = ?').run(archived, spareEpicId);
      api.sqlite
        .prepare('UPDATE epics SET track_id = ?, status_id = ?, updated_at = ? WHERE id = ?')
        .run(track.id, done, now, peerEpicId);

      const other = await api.storage.createProject({
        name: 'Other project',
        rootPath: api.rootDir,
        description: null,
        isTemplate: false,
      });
      const [otherStatus] = (await api.storage.listStatuses(other.id)).items;
      const insert = api.sqlite.prepare(`
        INSERT INTO epics (id, project_id, title, status_id, parent_id, created_at, updated_at)
        VALUES (?, ?, 'Excluded from parent list', ?, ?, ?, ?)
      `);
      insert.run(randomUUID(), projectId, archived, rootEpicId, now, now);
      insert.run(randomUUID(), projectId, backlog, rootEpicId, now, now);
      insert.run(randomUUID(), projectId, done, childEpicId, now, now);
      insert.run(randomUUID(), other.id, otherStatus.id, null, now, now);
      insert.run(randomUUID(), other.id, done, rootEpicId, now, now);
      insert.run(randomUUID(), other.id, backlog, null, now, now);
      insert.run(randomUUID(), projectId, otherStatus.id, null, now, now);
      insert.run(randomUUID(), projectId, otherStatus.id, rootEpicId, now, now);

      const response = await api.app.inject(`${path}?projectId=${projectId}`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        items: [
          {
            id: rootEpicId,
            trackId: null,
            title: 'Root',
            statusId: backlog,
            statusLabel: 'Backlog',
            statusColor: '#ffffff',
            statusPosition: 0,
            agentId: seed.leadAgentId,
            doneChildren: 1,
            totalChildren: 3,
          },
          {
            id: peerEpicId,
            trackId: track.id,
            title: 'Peer',
            statusId: done,
            statusLabel: ' dOnE ',
            statusColor: '#ffffff',
            statusPosition: 1,
            agentId: null,
            doneChildren: 0,
            totalChildren: 0,
          },
        ],
      });
      expect(git.inspectTrackCheckout).not.toHaveBeenCalled();
    });

    it('orders tied parents by descending ID beyond the Board page limit', async () => {
      api.sqlite
        .prepare('UPDATE epics SET updated_at = ? WHERE project_id = ?')
        .run(later, seed.projectId);
      const insert = api.sqlite.prepare(`
        WITH RECURSIVE seq(n) AS (VALUES(1000) UNION ALL SELECT n + 1 FROM seq WHERE n < 2000)
        INSERT INTO epics (id, project_id, title, status_id, created_at, updated_at)
        SELECT 'parent-' || n, ?, 'Parent', ?, ?, ? FROM seq
      `);
      insert.run(seed.projectId, seed.statusIds[0], now, now);
      const response = await api.app.inject(`${path}?projectId=${seed.projectId}`);
      expect(response.statusCode).toBe(200);
      const { items } = response.json<{ items: { id: string }[] }>();
      expect(items.map(({ id }) => id)).toEqual([
        ...[seed.rootEpicId, seed.peerEpicId, seed.spareEpicId].sort().reverse(),
        ...Array.from({ length: 1001 }, (_, index) => `parent-${2000 - index}`),
      ]);
    });
  });

  describe.each(['epic-summary', 'main-status'])('GET /api/tracks/%s', (route) => {
    const path = `/api/tracks/${route}`;

    it('requires a project UUID and rejects pagination', async () => {
      for (const query of ['', '?projectId=invalid', `?projectId=${seed.projectId}&limit=1`]) {
        const response = await api.app.inject(path + query);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'validation_error' });
      }
    });

    it('reports an unknown project like the track list', async () => {
      const projectId = randomUUID();
      const response = await api.app.inject(`${path}?projectId=${projectId}`);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        code: 'not_found',
        message: `Project with identifier ${projectId} not found`,
      });
    });
  });

  it('creates and lists a separate stack with exact agent and team mappings, then broadcasts it', async () => {
    api.sqlite
      .prepare(
        'UPDATE agents SET disabled = 1, description = ?, model_override = ?, effort_override = ? WHERE id = ?',
      )
      .run('Fixture description', 'fixture-model', 'high', seed.memberAgentId);
    const main = (await api.storage.listAgents(seed.projectId, 'main')).items;
    const launch = jest
      .spyOn(api.app.get(SessionLifecycleFacade), 'launch')
      .mockResolvedValue({ id: randomUUID() } as SessionDetailDto);
    const track = await create('Review Queue', 'all');
    const copied = (await api.storage.listAgents(seed.projectId, { trackId: track.id })).items;
    const owner = copied.find((agent) => agent.name === 'Lead')!;
    const member = copied.find((agent) => agent.name === 'Member')!;
    expect(launch.mock.calls).toEqual([[owner.id, seed.projectId]]);
    expect(track).toMatchObject({
      slug: 'review-queue',
      branch: `devchain/review-queue-${track.id.slice(0, 6)}`,
      status: 'active',
      ownerAgentId: owner.id,
      agentCount: 2,
    });
    for (const original of main) {
      const { id, createdAt, updatedAt, ...fields } = original;
      const copy = copied.find((agent) => agent.name === original.name);
      expect(copy).toMatchObject({ ...fields, isProjectOwner: false, trackId: track.id });
      expect(copy?.id).not.toBe(id);
    }

    const teams = api.app.get(TeamsStore);
    const [clonedTeam] = teams.listTeamsSync(seed.projectId, { trackId: track.id }).items;
    const sourceTeam = teams.getTeamSync(seed.teamId)!;
    expect(clonedTeam).toMatchObject({
      name: sourceTeam.name,
      teamLeadAgentId: owner.id,
      maxMembers: sourceTeam.maxMembers,
      maxConcurrentTasks: sourceTeam.maxConcurrentTasks,
      allowTeamLeadCreateAgents: sourceTeam.allowTeamLeadCreateAgents,
    });
    const clonedDetails = teams.getTeamSync(clonedTeam.id)!;
    expect(clonedDetails.members.map((entry) => entry.agentId).sort()).toEqual(
      [owner.id, member.id].sort(),
    );
    expect(clonedDetails.profileIds).toEqual(sourceTeam.profileIds);
    expect(clonedDetails.profileConfigSelections).toEqual(sourceTeam.profileConfigSelections);

    const listed = await api.app.inject(`/api/tracks?projectId=${seed.projectId}&limit=1&offset=0`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      total: 1,
      limit: 1,
      offset: 0,
      items: [
        {
          id: track.id,
          checkoutState: 'clean',
          ahead: 1,
          behind: 0,
          uncommittedFileCount: 0,
          ownerCopy: { id: owner.id, name: owner.name },
          agentCount: 2,
        },
      ],
    });
    expect(broadcastEvent).toHaveBeenCalledWith(
      `project/${seed.projectId}/state`,
      'track.created',
      { trackId: track.id },
    );
    expect(broadcastEvent).toHaveBeenCalledWith(
      `project/${seed.projectId}/state`,
      'agent.created',
      { agentId: owner.id, agentName: owner.name },
    );
    expect((await api.storage.listAgents(seed.projectId, 'main')).items).toEqual(main);
  });

  it('rolls back a failed clone and retries it on the existing checkout', async () => {
    api.sqlite.exec(`
      CREATE TRIGGER reject_track_team BEFORE INSERT ON teams
      WHEN NEW.track_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'fixture clone failure'); END;
    `);
    const failed = await api.app.inject({
      method: 'POST',
      url: '/api/tracks',
      payload: { projectId: seed.projectId, name: 'Retry' },
    });
    expect(failed.statusCode).toBe(500);
    const [track] = await api.storage.listTracks(seed.projectId);
    expect(track.status).toBe('failed');
    expect((await api.storage.listAgents(seed.projectId, { trackId: track.id })).total).toBe(0);
    expect(api.app.get(TeamsStore).listTeamsSync(seed.projectId, { trackId: track.id }).total).toBe(
      0,
    );
    expect(checkouts.has(track.id)).toBe(true);

    api.sqlite.exec('DROP TRIGGER reject_track_team');
    const reopened = await post(track as TrackDetails, 'retry');
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({ id: track.id, status: 'active', agentCount: 2 });
  });

  it.each([
    ['WORKTREE_DIRTY', 'dirty'],
    ['MERGE_IN_PROGRESS', 'merge_in_progress'],
    ['HEAD_MISMATCH', 'head_mismatch'],
    ['TARGET_NOT_CHECKED_OUT', 'target_not_checked_out'],
    ['WORKTREE_MERGE_CONFLICTS', 'conflicts'],
    ['WORKTREE_PREVIEW_UNAVAILABLE', 'preview_unavailable'],
    ['WORKTREE_UPDATE_FAILED', 'update_failed'],
    ['WORKTREE_UNTRACKED_OVERWRITE', 'untracked_overwrite'],
    ['ROOT_REFUSED', 'root_refused'],
  ] as const)('reports %s as the %s merge outcome', async (code, outcome) => {
    const track = await create();
    const details = { files: ['file.txt'], path: track.checkoutPath };
    git.mergeTrackCheckout.mockRejectedValueOnce(
      new WorktreeError(code, 'Git refused', 409, details),
    );
    const response = await post(track, 'merge', { expectedHead: trackSha, removeAfterMerge: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ outcome, files: details.files, details });
    expect(git.removeTrackCheckout).not.toHaveBeenCalled();
    expect(git.mergeTrackCheckout).toHaveBeenCalledWith(seed.projectId, track.id, trackSha, {
      updateFromBase: true,
    });
  });

  it('reports an already integrated head and can remove a successfully merged track', async () => {
    const track = await create();
    git.mergeTrackCheckout.mockResolvedValueOnce({
      baseBranch: 'main',
      oldSha: trackSha,
      newSha: trackSha,
    });
    expect((await post(track, 'merge', { expectedHead: trackSha })).json()).toMatchObject({
      outcome: 'nothing_to_merge',
    });
    const response = await post(track, 'merge', { expectedHead: trackSha, removeAfterMerge: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      outcome: 'merged',
      removal: { outcome: 'removed', trackId: track.id },
    });
    expect(await api.storage.listTracks(seed.projectId)).toHaveLength(0);
  });

  it('keeps review history and threads in Main when removing a merged track', async () => {
    const track = await create();
    const input = createReviewInput(seed.projectId);
    const main = await api.storage.createReview(input);
    const closed = await api.storage.createReview({
      ...input,
      trackId: track.id,
      status: 'closed',
    });
    const active = await api.storage.createReview({ ...input, trackId: track.id });
    api.sqlite.prepare('UPDATE reviews SET updated_at = ? WHERE track_id = ?').run(now, track.id);
    const comment = {
      reviewId: active.id,
      filePath: null,
      parentId: null,
      lineStart: null,
      lineEnd: null,
      side: null,
      content: 'Open thread',
      commentType: 'comment',
      status: 'open',
      authorType: 'user',
      authorAgentId: null,
    } as const;
    const parent = await api.storage.createReviewComment(comment);
    const resolved = await api.storage.createReviewComment({
      ...comment,
      status: 'resolved',
      content: 'Resolved thread',
    });
    const reply = await api.storage.createReviewComment({
      ...comment,
      parentId: parent.id,
      status: 'resolved',
      content: 'Resolved reply',
    });
    const suggestion = await api.storage.createReviewComment({
      ...comment,
      filePath: 'shared.txt',
      lineStart: 1,
      lineEnd: 1,
      commentType: 'suggestion',
      content: '```suggestion\ntrack-only replacement\n```',
    });

    const response = await post(track, 'merge', { expectedHead: trackSha, removeAfterMerge: true });
    expect(response.json()).toMatchObject({ removal: { outcome: 'removed' } });
    expect(await api.storage.getReview(main.id)).toMatchObject(main);
    for (const review of [active, closed]) {
      const saved = await api.storage.getReview(review.id);
      expect(saved).toMatchObject({ status: 'closed', trackId: null, version: review.version + 1 });
      expect(saved.updatedAt).not.toBe(now);
    }
    for (const original of [parent, resolved, reply, suggestion]) {
      expect(await api.storage.getReviewComment(original.id)).toEqual(original);
    }

    // Main has no open review after this close, so only the closed status keeps a Main
    // caller from applying the suggestion that was written for the removed track.
    await api.storage.updateReview(main.id, { status: 'closed' }, main.version);
    const detached = await api.storage.getReview(active.id);
    const reopen = await api.app.inject({
      method: 'PUT',
      url: `/api/reviews/${active.id}`,
      payload: { status: 'pending', version: detached.version },
    });
    expect(reopen.statusCode).toBe(400);
    expect(await api.storage.getReview(active.id)).toEqual(detached);
    await expect(
      api.app.get(ReviewSuggestionApplier).apply({
        commentId: suggestion.id,
        projectId: seed.projectId,
        projectRootPath: api.rootDir,
        version: suggestion.version,
      }),
    ).rejects.toMatchObject({ code: 'REVIEW_CLOSED' });
  });

  it('leaves a merged track active when its checkout refuses removal', async () => {
    const track = await create();
    git.removeTrackCheckout.mockRejectedValueOnce(
      new WorktreeError('WORKTREE_LOCAL_ENV', 'Track-only env file'),
    );
    const response = await post(track, 'merge', { expectedHead: trackSha, removeAfterMerge: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      outcome: 'merged',
      removal: { outcome: 'failed', error: 'WORKTREE_LOCAL_ENV' },
    });
    expect((await api.storage.getTrack(track.id)).status).toBe('active');
  });

  it('starts the offline owner through normal delivery and refuses a brief for a track without an owner', async () => {
    const track = await create();
    git.previewTrackMerge.mockResolvedValue({
      row: { path: track.checkoutPath, branch: track.branch, baseBranch: 'main' },
      preview: { status: 'conflicts', files: ['file.txt'] },
    });
    const launch = jest.spyOn(api.app.get(SessionRuntime), 'launch').mockImplementation(
      async ({ agentId }) =>
        ({
          id: runningSession(agentId, 'brief-session'),
        }) as SessionDetailDto,
    );
    const enqueue = jest
      .spyOn(api.app.get(MessageEnqueueService), 'enqueue')
      .mockResolvedValue([{ agentId: track.ownerAgentId!, status: 'queued' }]);
    const sent = await post(track, 'conflict-brief');
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ status: 'queued' });
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: track.ownerAgentId, projectId: seed.projectId }),
    );
    expect(enqueue.mock.calls[0][0]).toHaveLength(1);
    const [brief] = enqueue.mock.calls[0][0];
    expect(brief.agentId).toBe(track.ownerAgentId);
    expect(brief.text).toMatch(/preview[\s\S]*file\.txt/i);
    expect(brief.text).toMatch(/git -C .* status.*MERGE_HEAD[\s\S]*continue the existing merge/i);
    expect(brief.text).toMatch(/only if no merge is in progress.*git -C .* merge -- 'main'/i);
    expect(brief.text).toMatch(/resolve the conflicts[\s\S]*commit/i);

    git.previewTrackMerge.mockResolvedValueOnce({ preview: { status: 'clean', files: [] } });
    const clean = await post(track, 'conflict-brief');
    expect(clean.statusCode).toBe(409);
    expect(clean.json()).toMatchObject({ code: 'TRACK_NO_CONFLICTS' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    await api.storage.updateTrack(track.id, { ownerAgentId: null });
    expect((await post(track, 'conflict-brief')).statusCode).toBe(409);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each(['WORKTREE_DIRTY', 'MERGE_IN_PROGRESS', 'WORKTREE_LOCAL_ENV'])(
    'reports all protected files for %s before stopping sessions and allows explicit discard',
    async (code) => {
      const track = await create();
      const sessionId = runningSession(track.ownerAgentId!, 'track-runtime');
      const state = await git.inspectTrackCheckout(seed.projectId, track.id);
      const files = code === 'WORKTREE_LOCAL_ENV' ? [] : [{ path: 'file.txt', status: '??' }];
      const differingEnvFiles = ['.env.local'];
      const dirty = {
        ...state,
        status: 'dirty' as const,
        mergeInProgress: code === 'MERGE_IN_PROGRESS',
        dirtyFiles: files,
        differingEnvFiles,
      };
      git.inspectTrackCheckout.mockResolvedValueOnce(dirty);
      const refused = await remove(track);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code, details: { files, differingEnvFiles } });
      expect(api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId)).toEqual(
        {
          status: 'running',
        },
      );
      expect(api.app.get(TerminalIOService).destroyExpectedSession).not.toHaveBeenCalled();
      expect(git.removeTrackCheckout).not.toHaveBeenCalled();
      expect((await api.storage.getTrack(track.id)).status).toBe('active');

      git.inspectTrackCheckout.mockResolvedValueOnce(dirty);
      expect((await remove(track, true)).json()).toMatchObject({
        outcome: 'removed',
        trackId: track.id,
      });
      expect(checkouts.has(track.id)).toBe(false);
    },
  );

  it('seals inaccessible pending usage in the same transaction that removes a track', async () => {
    const track = await create();
    const id = runningSession(track.ownerAgentId!, 'track-runtime');
    api.sqlite
      .prepare(
        "INSERT INTO usage_runs(id,project_id,session_id,ordinal,kind,started_at,updated_at,track_id) VALUES (?,?,?,0,'launch','0','0',?)",
      )
      .run(id, seed.projectId, id, track.id);
    api.sqlite
      .prepare(
        "INSERT INTO usage_run_models(run_id,observed_model,model_evidence,input) VALUES (?,'model','request',30)",
      )
      .run(id);
    expect((await remove(track, true)).json()).toMatchObject({ outcome: 'removed' });
    expect(api.sqlite.prepare('SELECT id FROM sessions WHERE id=?').get(id)).toBeUndefined();
    expect(
      api.sqlite
        .prepare(
          'SELECT capture_state,limitations,input FROM usage_runs JOIN usage_run_models ON run_id=id WHERE session_id=?',
        )
        .get(id),
    ).toEqual({ capture_state: 'partial', limitations: '["source_gone_at_cleanup"]', input: 30 });
  });

  it('returns protected files and restores active status when a merge starts after preflight', async () => {
    const track = await create();
    const id = runningSession(track.ownerAgentId!, 'track-runtime');
    const details = { files: [], differingEnvFiles: ['.env.local'] };
    git.removeTrackCheckout.mockRejectedValueOnce(
      new WorktreeError('MERGE_IN_PROGRESS', 'Unfinished merge', 409, details),
    );
    const refused = await remove(track);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'MERGE_IN_PROGRESS', details });
    expect(api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(id)).toEqual({
      status: 'stopped',
    });
    expect((await api.storage.getTrack(track.id)).status).toBe('active');
  });

  it.each([
    { problem: 'detached', discard: false },
    { problem: 'detached', discard: true },
    { problem: 'locked', discard: false },
    { problem: 'locked', discard: true },
  ])(
    'refuses a $problem checkout preflight with discard=$discard',
    async ({ problem, discard }) => {
      const track = await create();
      const sessionId = runningSession(track.ownerAgentId!, `${problem}-track-runtime`);
      const state = await git.inspectTrackCheckout(seed.projectId, track.id);
      git.inspectTrackCheckout.mockResolvedValueOnce({
        ...state,
        ...(problem === 'locked'
          ? { locked: true }
          : { status: 'wrong_branch' as const, currentBranch: null }),
      });

      const refused = await remove(track, discard);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject(
        problem === 'locked'
          ? { code: 'WORKTREE_STATE_UNKNOWN', details: { path: state.path } }
          : {
              code: 'WORKTREE_WRONG_BRANCH',
              details: { expectedBranch: track.branch, currentBranch: null },
            },
      );
      expect(api.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId)).toEqual(
        {
          status: 'running',
        },
      );
      expect(api.app.get(TerminalIOService).destroyExpectedSession).not.toHaveBeenCalled();
      expect(git.removeTrackCheckout).not.toHaveBeenCalled();
      expect((await api.storage.getTrack(track.id)).status).toBe('active');
    },
  );

  it('retries teardown after removing the checkout and keeps Main and the detached epics', async () => {
    const track = await create();
    const review = await api.storage.createReview(
      createReviewInput(seed.projectId, { trackId: track.id }),
    );
    const trackSessionId = runningSession(track.ownerAgentId!, 'track-runtime');
    const main = await api.storage.listAgents(seed.projectId, 'main');
    const mainSession = api.sqlite
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(seed.sessionId);
    const mainTeam = api.app.get(TeamsStore).getTeamSync(seed.teamId);
    api.sqlite
      .prepare('UPDATE epics SET track_id = ?, agent_id = ? WHERE id = ?')
      .run(track.id, track.ownerAgentId, seed.spareEpicId);
    api.sqlite.exec(`
      CREATE TRIGGER reject_track_delete BEFORE DELETE ON tracks
      BEGIN SELECT RAISE(ABORT, 'fixture teardown failure'); END;
    `);
    const pool = jest.spyOn(api.app.get(SessionsMessagePoolService), 'discardPooledMessages');
    expect((await remove(track, true)).statusCode).toBe(500);
    expect(await api.storage.getReview(review.id)).toMatchObject(review);
    expect(checkouts.has(track.id)).toBe(false);
    expect((await api.storage.getTrack(track.id)).status).toBe('removing');
    expect((await api.storage.listAgents(seed.projectId, { trackId: track.id })).total).toBe(2);
    expect(pool).toHaveBeenCalledWith(track.ownerAgentId);
    expect(git.removeTrackCheckout).toHaveBeenCalledWith(seed.projectId, track.id, {
      discard: true,
      retainRecord: true,
    });

    api.sqlite.exec('DROP TRIGGER reject_track_delete');
    const retried = await post(track, 'retry');
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual({ outcome: 'removed', trackId: track.id });
    expect(await api.storage.listTracks(seed.projectId)).toHaveLength(0);
    expect(await api.storage.listWorktrees(seed.projectId)).toHaveLength(0);
    expect((await api.storage.listAgents(seed.projectId, { trackId: track.id })).total).toBe(0);
    expect(api.app.get(TeamsStore).listTeamsSync(seed.projectId, { trackId: track.id }).total).toBe(
      0,
    );
    expect(await api.storage.getEpic(seed.spareEpicId)).toMatchObject({
      trackId: null,
      agentId: null,
    });
    expect(
      api.sqlite.prepare('SELECT id FROM sessions WHERE id = ?').get(trackSessionId),
    ).toBeUndefined();
    expect(api.sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(seed.sessionId)).toEqual(
      mainSession,
    );
    expect(await api.storage.listAgents(seed.projectId, 'main')).toEqual(main);
    expect(api.app.get(TeamsStore).getTeamSync(seed.teamId)).toEqual(mainTeam);
    expect(broadcastEvent).toHaveBeenCalledWith(
      `project/${seed.projectId}/state`,
      'track.removed',
      { trackId: track.id },
    );
  });

  it('restores a missing checkout from its stored branch and refuses a different project', async () => {
    const track = await create();
    checkouts.delete(track.id);
    const restored = await post(track, 'restore');
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ id: track.id, checkoutState: 'clean' });
    expect(git.createTrackCheckout).toHaveBeenLastCalledWith(seed.projectId, track.id, {
      existingBranch: track.branch,
    });
    expect(broadcastEvent).toHaveBeenCalledWith(
      `project/${seed.projectId}/state`,
      'track.updated',
      { trackId: track.id },
    );
    const wrong = await post(track, 'restore', { projectId: randomUUID() });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json()).toMatchObject({ details: { code: 'PROJECT_MISMATCH' } });
  });

  it('journals each step of the track lifecycle once, in commit order', async () => {
    const { projectId, peerEpicId } = seed;
    const journal = api.app.get(ProjectChangeJournal);
    const lead = await api.storage.getAgent(seed.leadAgentId);
    await api.storage.createAgent({
      projectId,
      name: 'Third',
      profileId: lead.profileId,
      providerConfigId: lead.providerConfigId,
    });
    const { generation, head } = journal.readAfter(projectId, null, 0);
    const track = await create();
    const copies = (await api.storage.listAgents(projectId, { trackId: track.id })).items;
    const teams = (await api.app.get(TeamsStore).listTeams(projectId, { trackId: track.id })).items;
    expect(copies).toHaveLength(3);
    expect(teams).toHaveLength(1);
    const announced = broadcastEvent.mock.calls.map(([, name]) => name as string);
    expect(announced.filter((name) => name.endsWith('.created'))).toEqual([
      ...copies.map(() => 'agent.created'),
      'track.created',
    ]);
    expect((await post(track, 'restore')).statusCode).toBe(200);
    await api.app.get(EpicsService).transferEpicGroup({
      parentId: peerEpicId,
      targetTrackId: track.id,
      updates: [{ id: peerEpicId, version: 1, agentId: track.ownerAgentId }],
    });
    await api.storage.createReview(
      createReviewInput(projectId, { trackId: track.id, status: 'pending' }),
    );
    const merged = await post(track, 'merge', { expectedHead: trackSha, removeAfterMerge: true });
    expect(merged.json()).toMatchObject({ removal: { outcome: 'removed' } });

    // The assignment starts the agent, which has no real checkout here. That start fails, which
    // the session and message entries report.
    const entries = journal
      .readAfter(projectId, generation, head)
      .entries.filter(({ kind }) => kind !== 'session' && kind !== 'message')
      .map(({ seq: _seq, at: _at, ...entry }) => entry);
    const step = { kind: 'track', ref: track.id, trackId: track.id };
    const rosterEntry = (kind: string, { id }: { id: string }) => ({
      kind,
      code: 'created',
      ref: id,
      trackId: track.id,
    });
    expect(entries).toEqual([
      { ...step, code: 'created' },
      ...copies.map((copy) => rosterEntry('agent', copy)),
      ...teams.map((team) => rosterEntry('team', team)),
      {
        kind: 'owner',
        code: 'changed',
        ref: track.id,
        trackId: track.id,
        changes: { owner: { before: null, after: track.ownerAgentId } },
      },
      { ...step, code: 'updated', reason: 'restored' },
      {
        kind: 'epic',
        code: 'updated',
        ref: peerEpicId,
        trackId: track.id,
        changes: {
          assignee: { before: null, after: track.ownerAgentId },
          track: { before: null, after: track.id },
        },
      },
      { ...step, code: 'updated', reason: 'merged' },
      {
        ...step,
        code: 'updated',
        reason: 'status',
        changes: { status: { before: 'active', after: 'removing' } },
      },
      {
        ...step,
        code: 'board_and_roster_invalidated',
        trackId: null,
        counters: { epics: 1, agents: 3, reviews: 1 },
      },
      { ...step, code: 'removed' },
    ]);
  });

  it('retries setup when a previous Restore registered the checkout before failing', async () => {
    const track = await create();
    checkouts.delete(track.id);
    const setupFailure = new WorktreeError('WORKTREE_SETUP_FAILED', 'Checkout setup failed.', 409);
    const createCheckout = git.createTrackCheckout.getMockImplementation()!;
    git.createTrackCheckout
      .mockClear()
      .mockImplementationOnce(async (projectId, trackId) => {
        await createCheckout(projectId, trackId);
        throw setupFailure;
      })
      .mockRejectedValueOnce(setupFailure);

    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await post(track, 'restore');
      expect(failed.statusCode).toBe(409);
      expect(failed.json()).toMatchObject({ code: 'WORKTREE_SETUP_FAILED' });
    }

    const restored = await post(track, 'restore');
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ id: track.id, checkoutState: 'clean' });
    const checkoutRequest = [seed.projectId, track.id, { existingBranch: track.branch }];
    expect(git.createTrackCheckout.mock.calls).toEqual([
      checkoutRequest,
      checkoutRequest,
      checkoutRequest,
    ]);
  });
});
