import { randomUUID } from 'node:crypto';
import { createReviewInput } from '../../../test/factories/review';
import { createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { waitForValue } from '../../common/test/two-instance.fixture';
import { EpicsService } from '../epics/services/epics.service';
import { EventsService } from '../events/services/events.service';
import { McpService } from '../mcp/services/mcp.service';
import {
  OperatorMcpService,
  type ScopedOperatorCaller,
} from '../operator-mcp/operator-mcp.service';
import type { OperatorWorkspaceAuthority } from '../operator-mcp/operator-workspace-policy';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { TranscriptPersistenceListener } from '../session-reader/services/transcript-persistence.listener';
import { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { SettingsService } from '../settings/services/settings.service';
import { HumanPromptStateService } from '../terminal/services/human-prompt-state.service';
import {
  FakeProcessExecutor,
  UNCLEAR_TMUX_REPLIES,
} from '../terminal/services/process-executor/fake-process-executor';
import { checkSession } from '../terminal/services/terminal-io/lifecycle';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';

/** Marks message text and error text, which no entry can hold. */
const PRIVATE = 'PRIVATE-MARKER';

// Layer: the whole app over SQLite. Which layer records an outcome is decided between the tools,
// the delivery service and the pool, and the journal is optional in their constructors, so only
// the real module graph proves both. The terminal is the replaced process boundary.
describe('message failures in the project changes', () => {
  let api: ApiTestApp;
  let journal: ProjectChangeJournal;
  let pool: SessionsMessagePoolService;
  let terminal: jest.Mocked<
    Pick<TerminalIOService, 'deliver' | 'deliverImmediate' | 'checkSession'>
  >;
  let seed: SeededRemoteProject;
  let lead: string;
  let member: string;
  let leadSession: string;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      // Fixture terminals create no transcript files. Discovery would retry past teardown.
      builder.overrideProvider(TranscriptPersistenceListener).useValue({}),
    );
    journal = api.app.get(ProjectChangeJournal);
    pool = api.app.get(SessionsMessagePoolService);
    terminal = api.app.get(TerminalIOService);
  });
  afterAll(() => api.close());

  beforeEach(() => {
    seed = seedProject();
    ({ leadAgentId: lead, memberAgentId: member } = seed);
    leadSession = run(lead);
    jest.spyOn(terminal, 'checkSession').mockResolvedValue('alive');
    jest.spyOn(terminal, 'deliver').mockResolvedValue(delivered(true));
    jest.spyOn(terminal, 'deliverImmediate').mockResolvedValue(delivered(true));
  });
  afterEach(async () => {
    await pool.flushAll();
    expect(JSON.stringify(entries())).not.toContain(PRIVATE);
    journal.forget(seed.projectId);
    api.sqlite.exec("UPDATE sessions SET status = 'stopped' WHERE status = 'running'");
    jest.restoreAllMocks();
  });

  const delivered = (confirmed: boolean) => ({ confirmed, nonce: 'n', retryCount: 0 });
  const paneGone = () => new Error(`${PRIVATE} pane is gone`);

  function seedProject() {
    const seeded = seedRemoteProject(api.sqlite);
    // The fixture reuses one workspace name, which must be unique in an instance.
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(seeded.workspaceId);
    return seeded;
  }
  /** A running session with a terminal, as a launch leaves it. */
  function run(agentId: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(id, agentId, id, now, now, now);
    api.app.get(TerminalSessionRegistry).create(id, id);
    return id;
  }
  const createAgent = async (name: string, trackId: string | null = null) => {
    const { projectId, profileId, configId: providerConfigId } = seed;
    return (
      await api.storage.createAgent({ projectId, profileId, providerConfigId, name, trackId })
    ).id;
  };
  const disable = (agentId: string) =>
    api.sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(agentId);
  const send = async (input: Record<string, unknown>) => {
    const result = await api.app.get(McpService).handleToolCall('devchain_send_message', {
      sessionId: leadSession,
      message: `${PRIVATE} message`,
      ...input,
    });
    expect(result).toMatchObject({ success: true });
  };
  const operatorMessage = (agentId: string) =>
    api.app.inject({
      method: 'POST',
      url: `/api/agents/${agentId}/messages`,
      payload: { projectId: seed.projectId, text: `${PRIVATE} instruction` },
    });

  const entries = (projectId = seed.projectId) => {
    const { generation, floor } = journal.readAfter(projectId, null, 0);
    return journal.readAfter(projectId, generation, floor).entries;
  };
  /** The message entries without their position, so that each test compares complete entries. */
  const failures = (projectId = seed.projectId) =>
    entries(projectId)
      .filter(({ kind }) => kind === 'message')
      .map(({ seq: _seq, at: _at, key: _key, kind: _kind, ...entry }) => entry);
  const failed = (recipient: string, failure: string, related: Record<string, string> = {}) => ({
    code: 'failed',
    ref: recipient,
    trackId: null,
    related: { sender: lead, recipient, ...related },
    details: { failure },
  });
  const messageId = (agentId: string) => pool.getMessageLog({ agentId })[0].id;

  it('records a message to a disabled agent once', async () => {
    disable(lead);
    // The tool refuses a disabled agent by name, but a team message still goes to its lead.
    await send({ sessionId: run(member), teamName: 'Builders' });
    expect(failures()).toEqual([failed(lead, 'agent_disabled', { sender: member })]);
  });

  it('puts a failure into the track of the recipient', async () => {
    const track = await api.storage.createTrack(createTrackInput(seed.projectId));
    const worker = await createAgent('Track worker', track.id);
    run(worker);
    disable(worker);
    await operatorMessage(worker);
    expect(failures()).toEqual([
      { ...failed(worker, 'agent_disabled', { sender: 'operator' }), trackId: track.id },
    ]);
  });

  it('records an operator message that fails at once exactly once', async () => {
    run(member);
    terminal.deliverImmediate.mockRejectedValue(paneGone());
    expect((await operatorMessage(member)).statusCode).toBe(502);
    expect(failures()).toEqual([
      failed(member, 'tmux_error', { sender: 'operator', messageId: messageId(member) }),
    ]);
  });

  it.each(['launch', 'terminal'] as const)(
    'records an assignment notice that the %s stops once',
    async (stop) => {
      if (stop === 'terminal') run(member);
      const { projectId, statusIds } = seed;
      await api.app.get(EpicsService).createEpicForProject(projectId, {
        title: `${PRIVATE} epic`,
        statusId: statusIds[0],
        agentId: member,
      });
      if (stop === 'terminal') {
        await waitForValue(async () => pool.getMessageLog({ agentId: member }).length > 0, 5000);
        terminal.deliver.mockRejectedValue(paneGone());
        await pool.flushNow(member);
      }
      await waitForValue(async () => failures().length > 0, 5000);
      expect(failures()).toEqual([
        stop === 'launch'
          ? failed(member, 'launch_failed', { sender: 'system' })
          : failed(member, 'tmux_error', { sender: 'system', messageId: messageId(member) }),
      ]);
    },
  );

  it.each(UNCLEAR_TMUX_REPLIES)(
    'starts no CLI for a notice while tmux gives %s, and records a failed launch',
    async (_name, reply) => {
      const session = run(member);
      const executor = new FakeProcessExecutor();
      executor.setDefaultResponse(reply);
      terminal.checkSession.mockImplementation((target) => checkSession(executor, target));
      const { projectId, statusIds } = seed;
      const start = jest.spyOn(api.app.get(TerminalIOService), 'createEmptySession');

      await expect(
        api.app.get(SessionLauncherFacade).ensureActiveSession(member, projectId),
      ).rejects.toThrow(new RegExp(`^Unable to ensure active session for agent ${member}$`));
      await api.app.get(EpicsService).createEpicForProject(projectId, {
        title: `${PRIVATE} epic`,
        statusId: statusIds[0],
        agentId: member,
      });
      await waitForValue(async () => failures().length > 0, 5000);

      expect(failures()).toEqual([failed(member, 'launch_failed', { sender: 'system' })]);
      expect(start).not.toHaveBeenCalled();
      expect(
        api.sqlite.prepare('SELECT id, status FROM sessions WHERE agent_id = ?').all(member),
      ).toEqual([{ id: session, status: 'running' }]);
    },
  );

  it.each([
    ['fails', 'failed', 'tmux_error'],
    ['is not confirmed', 'unconfirmed', 'paste_not_confirmed'],
    ['meets a disabled agent', 'failed', 'agent_disabled'],
  ])('records a queued message once when it later %s', async (end, code, failure) => {
    run(member);
    await send({ recipientAgentNames: ['Member'] });
    expect(failures()).toEqual([]);

    if (end === 'fails') terminal.deliver.mockRejectedValue(paneGone());
    if (end === 'is not confirmed') terminal.deliver.mockResolvedValue(delivered(false));
    if (end === 'meets a disabled agent') disable(member);
    await pool.flushNow(member);
    await pool.flushNow(member);
    expect(failures()).toEqual([
      { ...failed(member, failure, { messageId: messageId(member) }), code },
    ]);
  });

  it('records a message that the pool refuses before it has a log entry', async () => {
    const tmuxSession = run(member);
    await api.app
      .get(SettingsService)
      .updateSettings({ messagePool: { projects: { [seed.projectId]: { maxMessages: 1 } } } });
    // A draft of a person holds the first message, and the second one finds the pool full.
    api.app.get(HumanPromptStateService).recordPromptText(tmuxSession);
    await send({ recipientAgentNames: ['Member'] });
    await send({ recipientAgentNames: ['Member'] });
    expect(pool.getMessageLog({ agentId: member })).toHaveLength(1);
    expect(failures()).toEqual([failed(member, 'pool_capacity_exceeded')]);
  });

  it('names the review request of a review message that fails', async () => {
    run(member);
    terminal.deliver.mockRejectedValue(paneGone());
    const { projectId, rootEpicId } = seed;
    await send({
      recipientAgentNames: ['Member'],
      review: { request: { epicIds: [rootEpicId] } },
    });
    await pool.flushNow(member);
    const request = api.storage.listGateEvents(projectId).find(({ fact }) => fact === 'request')!;
    expect(failures()).toEqual([
      failed(member, 'tmux_error', {
        messageId: messageId(member),
        reviewRequestId: request.id,
      }),
    ]);
  });

  it('records only the two failures of a message to three agents', async () => {
    const [worker, critic] = [await createAgent('Worker'), await createAgent('Critic')];
    run(member);
    const workerTerminal = run(worker);
    terminal.deliver.mockImplementation(async ({ name }) => {
      if (name === workerTerminal) throw paneGone();
      return delivered(true);
    });
    await send({ recipientAgentNames: ['Member', 'Worker', 'Critic'] });
    await Promise.all([member, worker].map((id) => pool.flushNow(id)));
    expect(pool.getMessageLog({ agentId: member })).toMatchObject([{ status: 'delivered' }]);
    expect(failures()).toEqual([
      // This agent has no session, and the fixture project has no folder to launch one in.
      failed(critic, 'launch_failed'),
      failed(worker, 'tmux_error', { messageId: messageId(worker) }),
    ]);
  });

  it.each(['admission', 'pool'] as const)(
    'reports a cross-project failure in %s to the sender only, without a foreign ID',
    async (stage) => {
      const target = seedProject();
      api.sqlite
        .prepare('UPDATE projects SET workspace_id = ? WHERE id = ?')
        .run(seed.workspaceId, target.projectId);
      if (stage === 'admission') disable(target.leadAgentId);
      else run(target.leadAgentId);
      terminal.deliver.mockRejectedValue(paneGone());
      const { cursor } = await operatorRead();

      await api.app.get(McpService).handleToolCall('devchain_send_message', {
        sessionId: leadSession,
        message: `${PRIVATE} message`,
        recipientProjectId: target.projectId,
      });
      await pool.flushNow(target.leadAgentId);

      expect(failures(target.projectId)).toEqual([]);
      const failure = stage === 'admission' ? 'agent_disabled' : 'project_delivery_failed';
      expect(failures()).toEqual([failed('other_project', failure)]);
      const page = await operatorRead({ after: cursor });
      expect(page.groups).toMatchObject([
        { kind: 'message', steps: [{ code: 'failed', sender: lead, recipient: 'other_project' }] },
      ]);
      const log = pool.getMessageLog({ agentId: target.leadAgentId }).map(({ id }) => id);
      const text = JSON.stringify([page, entries()]);
      for (const id of [target.projectId, target.leadAgentId, ...log])
        expect(text).not.toContain(id);
    },
  );

  // The service refuses such a comment, but a row can come from another writer.
  it.each([
    ['cannot start', 'launch_failed'],
    ['fails after the message was queued', 'tmux_error'],
  ])('hides a comment author of another project when the recipient %s', async (_when, failure) => {
    const foreign = seedProject();
    const queued = failure === 'tmux_error';
    if (queued) run(member);
    terminal.deliver.mockRejectedValue(paneGone());
    const { cursor } = await operatorRead();
    const review = await api.storage.createReview(createReviewInput(seed.projectId));
    const comment = await api.storage.createReviewComment(
      {
        reviewId: review.id,
        filePath: null,
        parentId: null,
        lineStart: null,
        lineEnd: null,
        side: null,
        content: `${PRIVATE} comment`,
        commentType: 'comment',
        status: 'open',
        authorType: 'agent',
        authorAgentId: foreign.leadAgentId,
      },
      [member],
    );
    await api.app.get(EventsService).publish('review.comment.created', {
      ...comment,
      commentId: comment.id,
      projectId: seed.projectId,
      targetAgentIds: [member],
    });
    if (queued) {
      await waitForValue(async () => pool.getMessageLog({ agentId: member }).length > 0, 5000);
      await pool.flushNow(member);
    }
    await waitForValue(async () => failures().length > 0, 5000);

    expect(failures()).toEqual([failed(member, failure, { sender: 'other_project' })]);
    const page = await operatorRead({ after: cursor });
    // A failed launch also ends a session of the recipient, in a group of its own.
    expect(page.groups[page.groups.length - 1]).toMatchObject({
      kind: 'message',
      ref: member,
      steps: [{ sender: 'other_project', recipient: member }],
    });
    expect(JSON.stringify([page, entries()])).not.toContain(foreign.leadAgentId);
  });

  /** `projects.get-changes` as a caller that is limited to the workspace of the project. */
  async function operatorRead(query: Record<string, string> = {}) {
    const workspaces = { kind: 'selected' as const, workspaceIds: [seed.workspaceId] };
    const authority: OperatorWorkspaceAuthority = {
      owner: { kind: 'home' },
      context: {
        accountId: 'user',
        homeInstanceId: 'home',
        connectionTag: 'connection',
        permission: 'operator.read',
        policy: { v: 1, approved: workspaces, effective: workspaces, revision: 1 },
      },
    };
    const caller: ScopedOperatorCaller = {
      kind: 'oauth',
      authority,
      currentAuthority: () => authority,
    };
    const args = {
      operation: 'projects.get-changes',
      params: { id: seed.projectId },
      query,
    };
    const { isError, content } = await api.app
      .get(OperatorMcpService)
      .callTool('devchain_operations_read', args, caller);
    expect(isError).toBeUndefined();
    return JSON.parse((content[0] as { text: string }).text) as {
      cursor: string;
      groups: unknown[];
    };
  }
});
