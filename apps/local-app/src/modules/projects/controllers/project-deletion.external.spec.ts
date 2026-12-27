// The HTTP refusal, SQLite rollback and real Git registrations must agree across retries.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TracksService } from '../../tracks/tracks.service';
import { WorktreesService } from '../../worktrees/worktrees.service';
import type { ProjectCheckoutInspection } from '../../worktrees/worktrees.types';

// The longest test runs 231 real Git processes in sequence, so a busy machine can exceed Jest's
// 5 s default. The limit stays above the 30 s that WorktreeGitRunner allows one Git command.
jest.setTimeout(60_000);

describe('Project deletion over HTTP', () => {
  let api: ApiTestApp;
  let projectId: string;
  let root: string;
  let lane: string;
  let track: string;
  let offline: string;
  let stopped: string;
  let terminal: jest.Mocked<TerminalIOService>;

  function git(...args: string[]) {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  }

  const remove = (discardToken?: string) =>
    api.app.inject({
      method: 'DELETE',
      url: '/api/projects/' + projectId,
      query: discardToken ? { discardToken } : {},
    });
  const running = () =>
    api.sqlite
      .prepare(
        "SELECT tmux_session_id AS name FROM sessions WHERE status = 'running' ORDER BY name",
      )
      .all();

  beforeEach(async () => {
    api = await createApiTestApp();
    jest.spyOn(os, 'homedir').mockReturnValue(api.rootDir);
    const executor = api.app.get<jest.Mocked<ProcessExecutor>>(ProcessExecutor);
    const fallback = executor.run.getMockImplementation()!;
    const child = new ChildProcessExecutor();
    executor.run.mockImplementation((req) =>
      req.argv[0] === 'git' ? child.run(req) : fallback(req),
    );
    terminal = api.app.get(TerminalIOService);
    root = join(api.rootDir, 'repo');
    await mkdir(root);
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.test');
    git('config', 'core.hooksPath', join(api.rootDir, 'hooks'));
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'base');
  });

  async function createCheckouts(folder = root) {
    await mkdir(folder, { recursive: true });
    const seed = seedRemoteProject(api.sqlite);
    projectId = seed.projectId;
    stopped = seed.sessionId;
    offline = seed.memberAgentId;
    api.sqlite.prepare('UPDATE projects SET root_path = ? WHERE id = ?').run(folder, projectId);
    const topic = await api.app
      .get(TracksService)
      .create(projectId, { name: 'Topic', launch: 'none' });
    track = topic.checkoutPath;
    lane = (
      await api.app.get(WorktreesService).create(projectId, seed.leadAgentId, { name: 'lane' })
    ).path;
    const now = new Date().toISOString();
    for (const [agentId, name] of [
      [seed.leadAgentId, 'main'],
      [topic.ownerAgentId, 'track'],
    ]) {
      api.sqlite
        .prepare(
          `INSERT INTO sessions
        (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
        VALUES (?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(randomUUID(), agentId, name, now, now, now);
    }
  }

  afterEach(async () => {
    await api.close();
    jest.restoreAllMocks();
  });

  function expectUntouched() {
    expect(terminal.destroyExpectedSession).not.toHaveBeenCalled();
    expect(running()).toEqual([{ name: 'main' }, { name: 'track' }]);
    for (const path of [lane, track]) expect(existsSync(path)).toBe(true);
  }

  it.each(['failed binding', 'frozen', 'integration'])(
    'refuses a %s before cleanup',
    async (kind) => {
      await createCheckouts();
      if (kind === 'failed binding') {
        const remote = await api.storage.createRemote({
          name: 'VM',
          baseUrl: 'http://10.0.0.1',
          kind: 'address',
        });
        await api.storage.createRemoteProjectBinding({ projectId, remoteId: remote.id });
        api.sqlite
          .prepare("UPDATE remote_project_bindings SET state = 'failed' WHERE project_id = ?")
          .run(projectId);
        await api.app.get(ProjectWriteGate).refresh();
      } else if (kind === 'frozen') {
        api.app.get(ProjectWriteGate).markFrozen(projectId, new Date().toISOString());
      } else {
        await api.storage.replaceIntegrationConnection(
          {
            projectId,
            provider: 'clickup',
            credentials: { provider: 'clickup', token: 'test-token' },
          },
          async () => undefined,
        );
      }
      const response = await remove();
      if (kind === 'frozen') {
        expect(response.statusCode).toBe(423);
        expect(response.json()).toMatchObject({ code: 'PROJECT_FROZEN' });
      } else {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
          details: {
            code:
              kind === 'integration'
                ? 'PROJECT_HAS_INTEGRATION_CONNECTIONS'
                : 'PROJECT_HAS_REMOTE_BINDING',
          },
        });
      }
      expectUntouched();
    },
  );

  it.each(['clean', 'dirty', 'clean subfolder'])(
    'stops Main and track sessions and removes %s checkouts',
    async (kind) => {
      await createCheckouts(kind === 'clean subfolder' ? join(root, 'apps', 'web') : root);
      let token: string | undefined;
      if (kind === 'dirty') {
        await writeFile(join(lane, 'mine'), 'work');
        const refusal = await remove();
        expect(refusal.statusCode).toBe(409);
        expect(refusal.json()).toMatchObject({
          code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
          details: {
            checkouts: [{ path: lane, files: [{ path: 'mine' }] }],
          },
        });
        token = refusal.json<{ details: ProjectCheckoutInspection }>().details.discardToken;
        expectUntouched();
        expect(await readFile(join(lane, 'mine'), 'utf8')).toBe('work');
      }
      const response = await remove(token);
      expect(response.statusCode).toBe(200);
      expect(
        terminal.destroyExpectedSession.mock.calls.map(([session]) => session.name).sort(),
      ).toEqual(['main', 'track']);
      await expect(api.storage.getProject(projectId)).rejects.toMatchObject({ code: 'not_found' });
      expect(existsSync(dirname(track))).toBe(false);
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
      expect(api.app.get(ProjectWriteGate).isDeleting(projectId)).toBe(false);
    },
  );

  it.each(['repository root', 'project subfolder', 'symlinked worktrees'])(
    'protects a staged index after both checkout folders disappear (%s)',
    async (layout) => {
      if (layout === 'symlinked worktrees') {
        const physical = join(api.rootDir, 'physical');
        await mkdir(physical);
        await mkdir(join(api.rootDir, '.devchain'), { recursive: true });
        await symlink(physical, join(api.rootDir, '.devchain', 'worktrees'));
      }
      await createCheckouts(layout === 'project subfolder' ? join(root, 'apps', 'web') : root);
      const admin = git('-C', lane, 'rev-parse', '--absolute-git-dir').trim();
      await writeFile(join(lane, 'saved'), 'index only');
      git('-C', lane, 'add', 'saved');
      for (const path of [lane, track]) await rm(path, { recursive: true });

      const refusal = await remove();
      expect(refusal.statusCode).toBe(409);
      const { details } = refusal.json<{ details: ProjectCheckoutInspection }>();
      expect(details.checkouts).toMatchObject([
        {
          kind: 'lane',
          path: lane,
          state: 'work',
          files: [],
          localWork: [{ path: 'saved', reason: expect.stringMatching(/staged/i) }],
        },
      ]);
      expect(terminal.destroyExpectedSession).not.toHaveBeenCalled();
      expect(await api.storage.getProject(projectId)).toMatchObject({ id: projectId });
      expect(git('--git-dir=' + admin, 'show', ':saved')).toBe('index only');
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(3);

      expect((await remove(details.discardToken)).statusCode).toBe(200);
      await expect(api.storage.getProject(projectId)).rejects.toMatchObject({ code: 'not_found' });
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
      expect(existsSync(admin)).toBe(false);
    },
  );

  // A commit made on the detached HEAD of an initialized submodule stays needed by the parent
  // branch that pins it. After the parent switches back and updates the submodule, only the
  // submodule's HEAD reflog in this checkout still reaches that commit.
  it.each(['present', 'missing', 'broken link'])(
    'protects a submodule commit that only a retained parent branch pins (%s checkout)',
    async (layout) => {
      const origin = join(api.rootDir, 'lib-origin');
      await mkdir(origin);
      const at = (dir: string, ...args: string[]) =>
        execFileSync(
          'git',
          ['-C', dir, '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.test',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.test',
            },
          },
        );
      at(origin, 'init', '-b', 'main');
      await writeFile(join(origin, 'part'), 'published');
      at(origin, 'add', 'part');
      at(origin, 'commit', '-m', 'published');
      at(root, 'submodule', 'add', 'file://' + origin, 'lib');
      at(root, 'commit', '-m', 'add library');
      await createCheckouts();

      const branch = at(lane, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
      const lib = join(lane, 'lib');
      at(lane, 'submodule', 'update', '--init');
      at(lane, 'switch', '-c', 'saved');
      await writeFile(join(lib, 'only'), 'private revision');
      at(lib, 'add', 'only');
      at(lib, 'commit', '-m', 'private');
      const id = at(lib, 'rev-parse', 'HEAD').trim();
      const admin = at(lib, 'rev-parse', '--absolute-git-dir').trim();
      at(lane, 'commit', '-am', 'pin private revision');
      at(lane, 'switch', branch);
      at(lane, 'submodule', 'update');
      expect(at(lane, 'status', '--porcelain')).toBe('');
      expect(at(lane, 'rev-parse', 'saved:lib').trim()).toBe(id);
      // core.worktree of the submodule names its folder, which the missing layout removes.
      const privateCopy = () =>
        at(root, '--git-dir=' + admin, '--work-tree=' + root, 'show', id + ':only');
      expect(privateCopy()).toBe('private revision');

      if (layout === 'missing') await rm(lane, { recursive: true });
      if (layout === 'broken link')
        await writeFile(join(lane, '.git'), 'gitdir: ' + join(api.rootDir, 'gone') + '\n');

      const refusal = await remove();
      expect(refusal.statusCode).toBe(409);
      const { details } = refusal.json<{ details: ProjectCheckoutInspection }>();
      expect(details.checkouts).toEqual([
        expect.objectContaining({
          path: lane,
          localWork: expect.arrayContaining([
            expect.objectContaining({
              path: 'lib',
              reason: expect.stringMatching(/unpublished commits/),
            }),
          ]),
        }),
      ]);
      expect(await api.storage.getProject(projectId)).toMatchObject({ id: projectId });
      expect(privateCopy()).toBe('private revision');

      let token = details.discardToken;
      if (layout === 'present') {
        // Another private commit changes the confirmed work, so the older token no longer applies.
        at(lib, 'switch', '--detach', id);
        await writeFile(join(lib, 'only'), 'second private revision');
        at(lib, 'commit', '-am', 'second private');
        at(lib, 'switch', '--detach', at(lane, 'rev-parse', 'HEAD:lib').trim());
        expect(at(lane, 'status', '--porcelain')).toBe('');
        const stale = await remove(token);
        expect(stale.statusCode).toBe(409);
        const fresh = stale.json<{ details: ProjectCheckoutInspection }>().details;
        expect(fresh.discardToken).not.toBe(token);
        expect(privateCopy()).toBe('private revision');
        token = fresh.discardToken;
      }
      expect((await remove(token)).statusCode).toBe(200);
      await expect(api.storage.getProject(projectId)).rejects.toMatchObject({ code: 'not_found' });
    },
  );

  it('blocks launches, restores and offline delivery during shutdown and retries a late write', async () => {
    await createCheckouts();
    let entered!: () => void;
    let resume!: () => void;
    const stopping = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    terminal.destroyExpectedSession.mockImplementationOnce(async () => {
      entered();
      await pause;
      return { outcome: 'destroyed' };
    });
    const deleting = remove().then((response) => response);
    await Promise.race([
      stopping,
      deleting.then(() => {
        throw new Error('Deletion skipped session shutdown');
      }),
    ]);
    try {
      for (const [url, payload] of [
        ['/api/sessions/launch', { projectId, agentId: offline }],
        ['/api/sessions/' + stopped + '/restore', { projectId }],
      ] as const) {
        const response = await api.app.inject({ method: 'POST', url, payload });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'PROJECT_BEING_DELETED' });
      }
      const result = await api.app.get(AgentMessageDeliveryService).deliver([offline], {
        kind: 'mcp.direct',
        body: 'Hello',
        source: 'test',
        projectId,
        senderName: 'Lead',
      });
      expect(result.results).toMatchObject([{ agentId: offline, status: 'failed' }]);
      expect(terminal.createEmptySession).not.toHaveBeenCalled();
      await writeFile(join(track, 'late'), 'late edit');
    } finally {
      resume();
    }
    const refusal = await deleting;
    expect(refusal.statusCode).toBe(409);
    expect(refusal.json()).toMatchObject({
      code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
      details: {
        checkouts: [{ path: track, files: [{ path: 'late' }] }],
      },
    });
    expect(running()).toEqual([]);
    expect(api.app.get(ProjectWriteGate).isDeleting(projectId)).toBe(false);
    expect(await readFile(join(track, 'late'), 'utf8')).toBe('late edit');
    const { discardToken } = refusal.json<{ details: ProjectCheckoutInspection }>().details;
    expect((await remove(discardToken)).statusCode).toBe(200);
  });

  it('can retry after SQLite rolls back the project deletion with the checkouts gone', async () => {
    await createCheckouts();
    api.sqlite.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON projects
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
    expect((await remove()).statusCode).toBe(500);
    expect(api.app.get(ProjectWriteGate).isDeleting(projectId)).toBe(false);
    expect(await api.storage.listTracks(projectId)).toHaveLength(1);
    expect(await api.storage.listWorktrees(projectId)).toEqual([]);
    for (const path of [lane, track]) expect(existsSync(path)).toBe(false);
    api.sqlite.exec('DROP TRIGGER reject_delete');
    expect((await remove()).statusCode).toBe(200);
  });
});
