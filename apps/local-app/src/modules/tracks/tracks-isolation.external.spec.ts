// Real Git in disposable checkouts is the cheapest way to verify that HTTP and MCP
// operations preserve track isolation through merges, conflicts, and removal.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApiTestApp } from '../../common/test/api-test-app';
import { McpService } from '../mcp/services/mcp.service';
import type { SessionHistoryResponseDto } from '../sessions/dtos/sessions.dto';
import { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import { SettingsService } from '../settings/services/settings.service';
import { TeamsStore } from '../teams/storage/teams.store';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import type { TrackDetails, TrackMergeResult } from './tracks.service';

function git(path: string, ...args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commitFile(path: string, file: string, contents: string): Promise<string> {
  await writeFile(join(path, file), contents);
  git(path, 'add', '--', file);
  git(path, 'commit', '-m', file);
  return git(path, 'rev-parse', 'HEAD');
}

async function checkoutSnapshot(path: string, file: string) {
  return {
    head: git(path, 'rev-parse', 'HEAD'),
    branch: git(path, 'symbolic-ref', 'HEAD'),
    status: git(path, 'status', '--porcelain'),
    index: git(path, 'ls-files', '--stage'),
    contents: await readFile(join(path, file), 'utf8'),
  };
}

it('isolates two parallel tracks across MCP delivery, Git merges, and track removal', async () => {
  const api = await createApiTestApp();
  try {
    const executor = api.app.get<jest.Mocked<ProcessExecutor>>(ProcessExecutor);
    const fakeRun = executor.run.getMockImplementation()!;
    const child = new ChildProcessExecutor();
    executor.run.mockImplementation((request) =>
      request.argv[0] === 'git' ? child.run(request) : fakeRun(request),
    );

    const root = join(api.rootDir, 'project');
    await mkdir(root);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.name', 'Track Isolation');
    git(root, 'config', 'user.email', 'track-isolation@example.test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'config', 'core.hooksPath', join(api.rootDir, 'hooks'));
    const base = await commitFile(root, 'shared.txt', 'base\n');

    const project = await api.storage.createProject({
      name: 'Parallel tracks',
      description: null,
      rootPath: root,
      isTemplate: false,
    });
    const projectId = project.id;
    const profile = await api.storage.createAgentProfile({ projectId, name: 'Coder' });
    const provider = await api.storage.createProvider({ name: 'track-test-provider' });
    const config = await api.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'default',
      options: null,
      env: null,
    });
    const agentFields = { projectId, profileId: profile.id, providerConfigId: config.id };
    const lead = await api.storage.createAgent({
      ...agentFields,
      name: 'Lead',
      isProjectOwner: true,
    });
    const member = await api.storage.createAgent({ ...agentFields, name: 'Member' });
    const teams = api.app.get(TeamsStore);
    await teams.createTeam({
      projectId,
      name: 'Builders',
      teamLeadAgentId: lead.id,
      memberAgentIds: [lead.id, member.id],
    });
    const settings = api.app.get(SettingsService);
    await settings.setProjectPresets(projectId, [
      {
        name: 'Daily',
        agentConfigs: [{ agentName: member.name, providerConfigName: config.name }],
        teamConfigs: [{ teamName: 'Builders', profileSelections: [] }],
      },
    ]);
    await settings.setProjectActivePreset(projectId, 'Daily');

    const now = new Date().toISOString();
    const liveTerminals = new Set<string>();
    const terminal = api.app.get<jest.Mocked<TerminalIOService>>(TerminalIOService);
    terminal.checkSession.mockImplementation(async ({ name }) =>
      liveTerminals.has(name) ? 'alive' : 'gone',
    );
    function seedSession(agentId: string, status: 'running' | 'stopped'): string {
      const sessionId = randomUUID();
      const tmux = `track-test-${sessionId}`;
      api.sqlite
        .prepare(
          `INSERT INTO sessions
            (id, agent_id, tmux_session_id, status, started_at, ended_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(sessionId, agentId, tmux, status, now, status === 'stopped' ? now : null, now, now);
      if (status === 'running') liveTerminals.add(tmux);
      return sessionId;
    }
    const mainSessionId = seedSession(lead.id, 'stopped');
    seedSession(member.id, 'running');

    async function mainHistory() {
      const response = await api.app.inject(
        `/api/sessions/agents/${lead.id}/history?projectId=${projectId}`,
      );
      expect(response.statusCode).toBe(200);
      return response.json<SessionHistoryResponseDto>();
    }
    const snapshotMain = async () => ({
      agents: (await api.storage.listAgents(projectId, 'main')).items,
      teams: teams.listTeamsSync(projectId, 'main').items.map(({ id }) => teams.getTeamSync(id)),
      presets: settings.getProjectPresets(projectId),
      activePreset: settings.getProjectActivePreset(projectId),
      history: await mainHistory(),
    });
    const originalMain = await snapshotMain();
    expect(originalMain.history).toMatchObject({ items: [{ id: mainSessionId }], total: 1 });

    async function createTrack(name: string): Promise<TrackDetails> {
      const response = await api.app.inject({
        method: 'POST',
        url: '/api/tracks',
        payload: { projectId, name, launch: 'none' },
      });
      expect(response.statusCode).toBe(201);
      return response.json<TrackDetails>();
    }
    async function merge(track: TrackDetails, expectedHead: string) {
      const response = await api.app.inject({
        method: 'POST',
        url: `/api/tracks/${track.id}/merge`,
        payload: { projectId, expectedHead, removeAfterMerge: false },
      });
      expect(response.statusCode).toBe(200);
      return response.json<TrackMergeResult>();
    }

    const a = await createTrack('A');
    const b = await createTrack('B');
    await writeFile(join(root, 'main-only.txt'), 'Main draft\n');
    await writeFile(join(a.checkoutPath, 'track-only.txt'), 'Track draft\n');
    for (const [query, file, draft] of [
      ['', 'main-only.txt', 'Main draft'],
      [`&trackId=${a.id}`, 'track-only.txt', 'Track draft'],
    ]) {
      const response = await api.app.inject(`/api/git/working-tree?projectId=${projectId}${query}`);
      expect(response.statusCode).toBe(200);
      expect(response.json().changes.untracked).toEqual([file]);
      expect(response.json().diff).toContain(`+${draft}`);
    }
    await unlink(join(root, 'main-only.txt'));
    await unlink(join(a.checkoutPath, 'track-only.txt'));
    const [agentsA, agentsB] = await Promise.all(
      [a, b].map((track) => api.storage.listAgents(projectId, { trackId: track.id })),
    );
    for (const [track, agents] of [
      [a, agentsA],
      [b, agentsB],
    ] as const) {
      expect(track).toMatchObject({ baseSha: base, status: 'active', checkoutState: 'clean' });
      expect(git(track.checkoutPath, 'rev-parse', 'HEAD')).toBe(base);
      expect(agents.items.map(({ name }) => name).sort()).toEqual(['Lead', 'Member']);
    }
    const memberA = agentsA.items.find(({ name }) => name === member.name)!;
    const memberB = agentsB.items.find(({ name }) => name === member.name)!;
    expect(new Set([member.id, memberA.id, memberB.id]).size).toBe(3);
    const sessionId = seedSession(a.ownerCopy!.id, 'running');
    seedSession(memberA.id, 'running');
    seedSession(memberB.id, 'running');

    // Keep routing and session lookup real while capturing delivery before the
    // pooled terminal timer can run.
    const enqueue = jest
      .spyOn(api.app.get(MessageEnqueueService), 'enqueue')
      .mockImplementation(async (messages) =>
        messages.map(({ agentId }) => ({ agentId, status: 'queued' })),
      );
    const mcp = api.app.get(McpService);
    const message = 'Deliver only inside track A';
    const sent = await mcp.handleToolCall('devchain_send_message', {
      sessionId,
      recipientAgentNames: [member.name],
      message,
    });
    expect(sent).toMatchObject({
      success: true,
      data: { queued: [{ name: member.name, status: 'queued' }], queuedCount: 1 },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith([
      expect.objectContaining({
        agentId: memberA.id,
        senderAgentId: a.ownerCopy!.id,
        text: expect.stringContaining(message),
      }),
    ]);

    const created = await mcp.handleToolCall('devchain_create_epic', {
      sessionId,
      title: 'Keep A work',
      agentName: member.name,
    });
    expect(created).toMatchObject({ success: true, data: { id: expect.any(String) } });
    const { id: epicId } = created.data as { id: string };
    expect(await api.storage.getEpic(epicId)).toMatchObject({ trackId: a.id, agentId: memberA.id });

    const aHead = await commitFile(a.checkoutPath, 'a.txt', 'from A\n');
    const bHead = await commitFile(b.checkoutPath, 'b.txt', 'from B\n');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(base);
    expect(existsSync(join(a.checkoutPath, 'b.txt'))).toBe(false);
    expect(existsSync(join(b.checkoutPath, 'a.txt'))).toBe(false);

    expect(await merge(a, aHead)).toMatchObject({ outcome: 'merged', oldSha: base, newSha: aHead });
    expect(git(root, 'rev-parse', 'refs/heads/main')).toBe(aHead);
    expect(git(root, 'rev-list', '--left-right', '--count', 'main...' + b.branch)).toBe('1\t1');

    const merged = await merge(b, bHead);
    const landed = git(b.checkoutPath, 'rev-parse', 'HEAD');
    expect(merged).toMatchObject({ outcome: 'merged', oldSha: aHead, newSha: landed });
    expect(git(b.checkoutPath, 'log', '-1', '--format=%P')).toBe(`${bHead} ${aHead}`);
    expect(git(root, 'rev-parse', 'refs/heads/main')).toBe(landed);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('from A\n');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('from B\n');

    const c = await createTrack('C');
    const cHead = await commitFile(c.checkoutPath, 'shared.txt', 'from C\n');
    await commitFile(root, 'shared.txt', 'from Main\n');
    const beforeConflict = await Promise.all(
      [root, c.checkoutPath].map((path) => checkoutSnapshot(path, 'shared.txt')),
    );
    expect(await merge(c, cHead)).toMatchObject({ outcome: 'conflicts', files: ['shared.txt'] });
    expect(
      await Promise.all([root, c.checkoutPath].map((path) => checkoutSnapshot(path, 'shared.txt'))),
    ).toEqual(beforeConflict);

    const removed = await api.app.inject({
      method: 'DELETE',
      url: `/api/tracks/${a.id}?projectId=${projectId}`,
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ outcome: 'removed', trackId: a.id });
    expect(existsSync(a.checkoutPath)).toBe(false);
    expect((await api.storage.listTracks(projectId)).map(({ id }) => id).sort()).toEqual(
      [b.id, c.id].sort(),
    );
    expect(await snapshotMain()).toEqual(originalMain);
    expect(await api.storage.getEpic(epicId)).toMatchObject({
      title: 'Keep A work',
      trackId: null,
      agentId: null,
    });
  } finally {
    jest.restoreAllMocks();
    await api.close();
  }
}, 30_000);
