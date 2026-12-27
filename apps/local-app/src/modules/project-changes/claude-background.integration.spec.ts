import { EventEmitter2 } from '@nestjs/event-emitter';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import {
  SESSION_TURN_HOOK_SIGNAL,
  SESSION_TRANSCRIPT_TURN_SIGNAL,
  type SessionTurnHookSignal,
} from '../events/signals/session-turn-signals';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import type {
  ProjectProgress,
  ProjectProgressPage,
} from '../projects/services/project-progress.service';
import type { ProjectChangesPage } from './project-changes-read.service';

// Real curl, the hooks endpoint and the operator reads must agree on omission, zero and
// the extra idle observation. Only the API fixture's external processes are replaced.
describe('Claude background work', () => {
  let api: ApiTestApp;
  let events: EventEmitter2;
  let seed: ReturnType<typeof seedRemoteProject>;
  beforeAll(async () => {
    api = await createApiTestApp();
    events = api.app.get(EventEmitter2);
    await api.app.get(HooksConfigService).ensureHooksConfig(api.rootDir);
    await api.app.listen(0, '127.0.0.1');
  });
  beforeEach(() => {
    seed = seedRemoteProject(api.sqlite);
    api.sqlite.prepare('UPDATE project_workspaces SET name=id WHERE id=?').run(seed.workspaceId);
    api.sqlite
      .prepare(
        "UPDATE sessions SET status='running', ended_at=NULL, provider_name_at_launch='claude' WHERE id=?",
      )
      .run(seed.sessionId);
  });
  afterAll(() => api.close());

  async function relay(hook_event_name: 'UserPromptSubmit' | 'Stop', background_tasks?: unknown) {
    const received = new Promise<SessionTurnHookSignal>((resolve) =>
      events.once(SESSION_TURN_HOOK_SIGNAL, resolve),
    );
    execFileSync(join(api.rootDir, '.claude/hooks/devchain-relay.sh'), [], {
      cwd: api.rootDir,
      env: {
        PATH: process.env.PATH,
        HOME: api.rootDir,
        DEVCHAIN_API_URL: await api.app.getUrl(),
        DEVCHAIN_SESSION_ID: seed.sessionId,
        DEVCHAIN_PROJECT_ID: seed.projectId,
        DEVCHAIN_AGENT_ID: seed.leadAgentId,
        DEVCHAIN_TMUX_SESSION_NAME: 'background-fixture',
      },
      input: JSON.stringify({
        session_id: 'claude-session',
        hook_event_name,
        background_tasks,
        session_crons: [{ id: 'secret-cron' }],
      }),
    });
    return received;
  }

  async function read<T>(operation: string, after?: string): Promise<T> {
    const args = {
      operation,
      ...(operation !== 'projects.list-progress' && { params: { id: seed.projectId } }),
      ...(after && { query: { after } }),
    };
    const reply = await api.app.inject({
      method: 'POST',
      url: '/operator/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'devchain_operations_read', arguments: args },
      },
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain('secret-');
    const { result } = reply.json();
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as T;
  }
  const changes = (after?: string) => read<ProjectChangesPage>('projects.get-changes', after);
  async function agent() {
    const progress = await read<ProjectProgress>('projects.get-progress');
    return progress.agents.find((a) => a.id === seed.leadAgentId)!;
  }
  const task = { id: 'secret-agent', type: 'subagent', description: 'secret-description' };
  const shell = { id: 'secret-shell', type: 'shell', command: 'secret-command' };

  it('reports the same work across turns, then a known zero, without changing agent totals', async () => {
    await relay('UserPromptSubmit');
    const { cursor } = await changes();
    const signal = await relay('Stop', [task, shell]);
    expect(signal.backgroundTasks).toEqual([
      { id: task.id, type: task.type },
      { id: shell.id, type: shell.type },
    ]);
    const first = await agent();
    expect(first).toMatchObject({
      turnActivityState: 'idle',
      background: {
        subagents: 1,
        shells: 1,
        other: 0,
        oldestSince: expect.any(String),
        observedAt: expect.any(String),
      },
    });
    const oldestSince = first.background!.oldestSince;
    const page = await changes(cursor);
    expect(page.groups).toEqual([
      expect.objectContaining({
        kind: 'activity',
        state: 'idle',
        transitions: 1,
        background: { subagents: 1, shells: 1, other: 0, oldestSince },
      }),
    ]);
    await relay('Stop', [task, shell]);
    expect(await changes(page.cursor)).toEqual({ outcome: 'unchanged' });
    await relay('UserPromptSubmit');
    expect(await agent()).not.toHaveProperty('background');
    await relay('Stop', [task, { ...task, id: 'second' }, { ...task, id: 'third' }]);
    expect((await agent()).background).toMatchObject({ subagents: 3, oldestSince });
    const totals = await read<ProjectProgressPage>('projects.list-progress');
    expect(totals.items.find((row) => row.id === seed.projectId)?.live).toMatchObject({
      agentsOnline: 1,
      agentsBusy: 0,
    });
    await relay('UserPromptSubmit');
    await relay('Stop', [task]);
    expect((await agent()).background).toMatchObject({ subagents: 1, shells: 0, oldestSince });
    await relay('UserPromptSubmit');
    await relay('Stop', []);
    expect((await agent()).background).toMatchObject({
      subagents: 0,
      shells: 0,
      other: 0,
      oldestSince: null,
    });
    const final = await changes(page.cursor);
    expect(final.groups).toEqual([expect.objectContaining({ state: 'idle', transitions: 6 })]);
    expect(final.groups[0]).not.toHaveProperty('background');
    expect(api.sqlite.serialize().includes(Buffer.from('secret-'))).toBe(false);
  });

  it('publishes the transcript edge immediately and folds the late counts without another transition', async () => {
    const opened = await relay('UserPromptSubmit');
    const { cursor } = await changes();
    const transcript = (open: boolean) =>
      events.emit(SESSION_TRANSCRIPT_TURN_SIGNAL, {
        sessionId: seed.sessionId,
        providerName: 'claude',
        turn: { open, atMs: opened.firedAtMs },
        grew: true,
      });
    transcript(false);
    const edge = await changes(cursor);
    expect(edge.groups).toMatchObject([{ state: 'idle', transitions: 1 }]);
    expect(await agent()).not.toHaveProperty('background');
    await relay(
      'Stop',
      ['cloud session', 'MCP task', 'unfamiliar'].map((type) => ({ type, id: 'secret-' + type })),
    );
    transcript(true);
    const work = (await agent()).background!;
    expect(work).toMatchObject({ other: 3, subagents: 0, shells: 0 });
    const counts = { other: 3, subagents: 0, shells: 0, oldestSince: work.oldestSince };
    expect((await changes(edge.cursor)).groups).toEqual([
      expect.objectContaining({ state: 'idle', transitions: 0, background: counts }),
    ]);
    expect((await changes(cursor)).groups).toMatchObject([
      { state: 'idle', transitions: 1, background: counts },
    ]);
    await relay('UserPromptSubmit');
    const busy = await changes(cursor);
    expect(busy.groups).toMatchObject([{ state: 'busy', transitions: 2 }]);
    expect(busy.groups[0]).not.toHaveProperty('background');
  });

  // A direct POST bypasses the relay's filtering and checks the server's own bounds.
  it('accepts a Stop from an older or malformed sender without setting background counts', async () => {
    for (const backgroundTasks of [
      null,
      {},
      [{ id: 'test' }],
      Array(257).fill({ id: 's', type: 'shell' }),
      [{ id: 's'.repeat(129), type: 'shell' }],
    ]) {
      await relay('UserPromptSubmit');
      const response = await api.app.inject({
        method: 'POST',
        url: '/api/hooks/events',
        payload: {
          hookEventName: 'Stop',
          sessionId: seed.sessionId,
          projectId: seed.projectId,
          agentId: seed.leadAgentId,
          tmuxSessionName: 'fixture',
          backgroundTasks,
        },
      });
      expect(response.json()).toMatchObject({ handled: true });
      const current = await agent();
      expect(current.turnActivityState).toBe('idle');
      expect(current).not.toHaveProperty('background');
    }
  });

  it('does not count tasks for another provider', async () => {
    api.sqlite
      .prepare("UPDATE sessions SET provider_name_at_launch='copilot' WHERE id=?")
      .run(seed.sessionId);
    await relay('Stop', [task]);
    expect(await agent()).not.toHaveProperty('background');
  });

  it.each(
    [undefined, {}, [task, null], Array(257).fill(task), [{ ...task, id: 'x'.repeat(129) }]].map(
      (bad) => ({ bad }),
    ),
  )('still closes on missing or invalid Stop data (case %#)', async ({ bad }) => {
    await relay('UserPromptSubmit');
    await relay('Stop', bad);
    const current = await agent();
    expect(current.turnActivityState).toBe('idle');
    expect(current).not.toHaveProperty('background');
  });
});
