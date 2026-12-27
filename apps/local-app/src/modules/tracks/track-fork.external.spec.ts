// Real Git checkouts and isolated tmux panes exercise the launch script, caller routing and recovery together.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { TRACK_MCP_SESSION_HEADER, trackMcpPath } from '../../common/track-mcp';
import { McpToolBindingRegistry } from '../mcp/services/mcp-tool-binding.registry';
import { SessionContextResolver } from '../mcp/services/utils/session-context-resolver';
import { SessionsService } from '../sessions/services/sessions.service';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { RuntimeDirectoryService } from '../runtime-directory/runtime-directory.service';
import type { SessionDto } from '../sessions/dtos/sessions.dto';
import { PreflightService } from '../core/services/preflight.service';
import { ProviderMcpEnsureService } from '../providers/services/provider-mcp-ensure.service';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { PtyService } from '../terminal/services/pty.service';
import { quoteShellArg } from '../terminal/services/terminal-io/quote-shell-arg';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import type { TrackForkResult } from './tracks.service';

jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), homedir: () => process.env.HOME }));

it('keeps Main and two track terminals and MCP scopes independent through retry, restore and replacement', async () => {
  const api = await createApiTestApp();
  const { app, storage, sqlite, rootDir } = api;
  const root = join(rootDir, 'main');
  const socket = join(rootDir, 'tmux.sock');
  const env = { HOME: rootDir, PATH: process.env.PATH, SHELL: '/bin/sh', TERM: 'xterm' };
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env, encoding: 'utf8' });
  const send = (name: string, line: string) => {
    tmux('send-keys', '-t', '=' + name + ':', '-l', line);
    tmux('send-keys', '-t', '=' + name + ':', 'Enter');
  };
  async function output(file: string) {
    const until = Date.now() + 5000;
    while (!existsSync(file) && Date.now() < until) await delay(25);
    return readFile(file, 'utf8');
  }
  try {
    const executor = jest.mocked(app.get(ProcessExecutor));
    const fallback = executor.run.getMockImplementation()!;
    const child = new ChildProcessExecutor();
    executor.run.mockImplementation((request) =>
      request.argv[0] === 'git' ? child.run(request) : fallback(request),
    );
    await mkdir(root);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    await writeFile(join(root, 'shared.txt'), 'base\n');
    git('add', 'shared.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');
    await writeFile(join(root, 'shared.txt'), 'Main draft\n');

    const seed = seedRemoteProject(sqlite);
    const { projectId, memberAgentId: agentId } = seed;
    const sourceSessionId = randomUUID();
    const provider = join(rootDir, 'claude');
    // Leave the pane interactive and record the actual provider argv and hook identity.
    await writeFile(
      provider,
      `#!/bin/sh
printf '%s\\n' "$DEVCHAIN_AGENT_ID" "$DEVCHAIN_SESSION_ID" "$DEVCHAIN_SESSION_START_SOURCE" "$PWD" "$@" > "$HOME/$DEVCHAIN_SESSION_ID.tmp"
mv "$HOME/$DEVCHAIN_SESSION_ID.tmp" "$HOME/$DEVCHAIN_SESSION_ID.launch"
exec /bin/sh -i
`,
      { mode: 0o700 },
    );
    sqlite.prepare('UPDATE projects SET root_path=? WHERE id=?').run(root, projectId);
    sqlite.prepare('DELETE FROM team_members WHERE agent_id=?').run(agentId);
    sqlite.prepare("UPDATE providers SET bin_path=? WHERE name='claude'").run(provider);
    const dir = join(rootDir, '.claude', 'projects', 'main');
    await mkdir(dir, { recursive: true });
    const transcript = join(dir, 'native.jsonl');
    await writeFile(
      transcript,
      JSON.stringify({ sessionId: 'native', cwd: root, message: { text: 'Read shared.txt' } }) +
        '\n',
    );
    sqlite
      .prepare(
        `INSERT INTO sessions(id,agent_id,tmux_session_id,status,activity_state,provider_name_at_launch,provider_session_id,transcript_path,started_at,created_at,updated_at)
      VALUES (?,?,'main','running','idle','claude','native',?,datetime('now'),datetime('now'),datetime('now'))`,
      )
      .run(sourceSessionId, agentId, transcript);
    jest.mocked(app.get(ProviderAdapterFactory).getAdapter).mockReturnValue(new ClaudeAdapter());
    jest
      .spyOn(app.get(RuntimeDirectoryService), 'resolve')
      .mockResolvedValue({ path: rootDir, protection: 'disk', lingerHint: false });
    const { providerId } = await storage.getProfileProviderConfig(seed.configId);
    jest.spyOn(app.get(PreflightService), 'runChecks').mockResolvedValue({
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
          binPath: provider,
          binaryStatus: 'pass',
          binaryMessage: 'ok',
          mcpStatus: 'pass',
        },
      ],
    });
    jest
      .spyOn(app.get(ProviderMcpEnsureService), 'ensureProjectProvisioning')
      .mockResolvedValue({ success: true, warnings: [] });
    jest.spyOn(app.get(HooksConfigService), 'ensureHooksConfig').mockResolvedValue();
    jest.spyOn(app.get(PtyService), 'startStreaming').mockResolvedValue();
    const terminal = jest.mocked(app.get(TerminalIOService));
    terminal.startHealthCheck = jest.fn();
    terminal.createEmptySession.mockImplementation(async (name, opts) => {
      tmux('new-session', '-d', '-s', name, '-c', opts?.cwd ?? root, '/bin/sh', '-i');
      return { name };
    });
    terminal.typeCommand.mockImplementation(async ({ name }, argv) =>
      send(name, argv.map(quoteShellArg).join(' ')),
    );
    terminal.checkSession.mockImplementation(async ({ name }) =>
      spawnSync('tmux', ['-S', socket, 'has-session', '-t', '=' + name], { env }).status === 0
        ? 'alive'
        : 'gone',
    );
    terminal.destroyExpectedSession.mockImplementation(async ({ name }) => {
      tmux('kill-session', '-t', '=' + name);
      return { outcome: 'destroyed' };
    });
    await terminal.createEmptySession('main', { cwd: root });
    const fork = (name: string) => {
      const payload = {
        projectId,
        sourceSessionId,
        expectedAgentId: agentId,
        requestId: randomUUID(),
        name,
        baseBranch: 'main',
      };
      return () => app.inject({ method: 'POST', url: '/api/tracks/fork-session', payload });
    };
    const alpha = fork('Alpha');
    const beta = fork('Beta');
    // The browser lost a successful response and retries with the same request ID.
    expect((await alpha()).statusCode).toBe(201);
    const a = (await alpha()).json<TrackForkResult>();
    expect(a.session).toMatchObject({ status: 'running', agentId: a.copiedAgentId });
    terminal.typeCommand.mockRejectedValueOnce(new Error('simulated launch failure'));
    const failed = await beta();
    expect(failed.json()).toMatchObject({
      details: { retryable: true, childSessionId: expect.any(String) },
    });
    const b = (await beta()).json<TrackForkResult>();
    expect(failed.json()).toMatchObject({
      details: { trackId: b.track.id, childSessionId: b.session.id },
    });
    expect(await storage.listTracks(projectId)).toHaveLength(2);
    expect(
      sqlite.prepare('SELECT id FROM sessions WHERE parent_session_id=?').all(sourceSessionId),
    ).toHaveLength(2);
    expect(await readFile(join(root, 'shared.txt'), 'utf8')).toBe('Main draft\n');
    const newcomers = [];
    for (const { track, session, copiedAgentId } of [a, b]) {
      expect(copiedAgentId).not.toBe(track.ownerAgentId);
      expect(await readFile(join(track.checkoutPath, 'shared.txt'), 'utf8')).toBe('base\n');
      expect(await readFile(session.transcriptPath!, 'utf8')).toContain('Read shared.txt');
      newcomers.push(
        await storage.createAgent({
          projectId,
          trackId: track.id,
          name: 'Offline ' + track.name,
          profileId: seed.profileId,
          providerConfigId: seed.configId,
        }),
      );
    }
    const main = {
      session: { id: sourceSessionId, tmuxSessionId: 'main' },
      copiedAgentId: agentId,
      track: null,
    };
    async function checkScope(
      { track, session, copiedAgentId }: TrackForkResult | typeof main,
      restored = false,
    ) {
      const path = track?.checkoutPath ?? root;
      const name = track?.name ?? 'Main';
      const url = track ? trackMcpPath(track.id) : '/mcp';
      const headers: Record<string, string> = { accept: 'application/json, text/event-stream' };
      if (track) {
        const [agent, caller, hook, cwd, ...args] = (
          await output(join(rootDir, session.id + '.launch'))
        )
          .trim()
          .split('\n');
        expect([agent, caller, cwd]).toEqual([copiedAgentId, session.id, path]);
        if (!restored) expect(hook).toBe('fork');
        expect(args.join(' ')).toContain(url);
        expect(args.join(' ')).toContain(TRACK_MCP_SESSION_HEADER);
        headers[TRACK_MCP_SESSION_HEADER] = caller;
      }
      const marker = randomUUID();
      send(
        session.tmuxSessionId!,
        `printf ${marker} > ${marker}.tmp && mv ${marker}.tmp ${marker}`,
      );
      expect(await output(join(path, marker))).toBe(marker);
      const call = async <T>(tool: string, args: object = {}): Promise<T> => {
        const reply = await app.inject({
          method: 'POST',
          url,
          headers,
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'devchain_' + tool,
              arguments: { sessionId: sourceSessionId, ...args },
            },
          },
        });
        expect(reply.statusCode).toBe(200);
        const { result } = reply.json<{
          result: { isError?: boolean; content: Array<{ text: string }> };
        }>();
        expect(result).not.toMatchObject({ isError: true });
        return JSON.parse(result.content[0].text) as T;
      };
      const roster = await call<{ agents: Array<{ id: string; name: string; online: boolean }> }>(
        'list_agents',
      );
      expect(roster.agents.filter((agent) => agent.online).map((agent) => agent.id)).toEqual([
        copiedAgentId,
      ]);
      expect(
        roster.agents
          .filter((agent) => agent.name.startsWith('Offline '))
          .map((agent) => agent.name),
      ).toEqual(track ? ['Offline ' + name] : []);
      const { id } = await call<{ id: string }>('create_epic', {
        title: 'Probe ' + name,
        statusName: 'New',
      });
      expect(await storage.getEpic(id)).toMatchObject({ trackId: track?.id ?? null });
      const caller = track
        ? await app
            .get(McpToolBindingRegistry)
            .verifyTrackCaller({ trackId: track.id, sessionId: session.id })
        : null;
      const context = track
        ? await caller?.resolveSessionContext(session.id)
        : await new SessionContextResolver(
            storage,
            app.get(SessionsService),
            undefined,
            terminal,
          ).resolve(sourceSessionId);
      expect(context).toMatchObject({
        success: true,
        data: { project: { rootPath: path }, agent: { id: copiedAgentId } },
      });
      const { epics } = await call<{ epics: Array<{ id: string }> }>('list_epics');
      if (track) expect(epics.map((epic) => epic.id)).toEqual([id]);
      else expect(epics.map((epic) => epic.id)).toContain(id);
      expect(await call('delete_epic', { id })).toMatchObject({ id, deleted: true });
    }
    await Promise.all([main, a, b].map((scope) => checkScope(scope)));
    expect(tmux('list-sessions', '-F', '#{session_name}').trim().split('\n').sort()).toEqual(
      ['main', a.session.tmuxSessionId, b.session.tmuxSessionId].sort(),
    );
    const stop = async (id: string) =>
      expect((await app.inject({ method: 'DELETE', url: '/api/sessions/' + id })).statusCode).toBe(
        200,
      );
    await stop(sourceSessionId);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/sessions/' + sourceSessionId + '/record?projectId=' + projectId,
        })
      ).statusCode,
    ).toBe(200);
    await stop(a.session.id);
    await unlink(join(rootDir, a.session.id + '.launch'));
    const restored = await app.inject({
      method: 'POST',
      url: '/api/sessions/' + a.session.id + '/restore',
      payload: { projectId },
    });
    expect(restored.json()).toMatchObject({ id: a.session.id, status: 'running' });
    await checkScope(a, true);
    const replaced = await app.inject({
      method: 'POST',
      url: '/api/sessions/' + a.session.id + '/start',
      payload: {
        projectId,
        expectedAgentId: a.copiedAgentId,
        replaceRunningSessionId: a.session.id,
      },
    });
    expect(replaced.json()).toMatchObject({ agentId: a.copiedAgentId, status: 'running' });
    await checkScope({ ...a, session: replaced.json<SessionDto>() });
    await checkScope(b);
    for (const newcomer of newcomers) {
      const launched = await app.inject({
        method: 'POST',
        url: '/api/sessions/launch',
        payload: { projectId, agentId: newcomer.id, options: { silent: true } },
      });
      expect(launched.json()).toMatchObject({ status: 'running', agentId: newcomer.id });
      const { id } = launched.json<SessionDto>();
      const launch = await output(join(rootDir, id + '.launch'));
      expect(launch).toContain(trackMcpPath(newcomer.trackId!));
      expect(launch).toContain(id);
    }
  } finally {
    spawnSync('tmux', ['-S', socket, 'kill-server'], { env });
    jest.restoreAllMocks();
    await api.close();
  }
}, 45000);
