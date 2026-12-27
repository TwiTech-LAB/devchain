// SQLite and the real queue exercise the race between a flush and send_message's
// fan-out result. The terminal and session launch boundaries are synthetic.
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { AgentMessageDeliveryService } from '../../../agent-message-delivery/agent-message-delivery.service';
import { LegacyDeliveryFormatterAdapter } from '../../../agent-message-delivery/adapters/legacy-delivery-formatter.adapter';
import { LegacyRecipientResolverAdapter } from '../../../agent-message-delivery/adapters/legacy-recipient-resolver.adapter';
import {
  replicaSeeder,
  ensureProvider,
  T,
  stamps,
} from '../../../remotes/replica/__fixtures__/replica-seed';
import { gateStates } from '../../../review-gates/gate-state';
import { MessageActivityStreamService } from '../../../sessions/services/message-activity-stream.service';
import { MessageEnqueueService } from '../../../sessions/services/message-enqueue.service';
import { MessageLogService } from '../../../sessions/services/message-log.service';
import { SessionCoordinatorService } from '../../../sessions/services/session-coordinator.service';
import { SessionsMessagePoolService } from '../../../sessions/services/sessions-message-pool.service';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { HumanPromptStateService } from '../../../terminal/services/human-prompt-state.service';
import { TerminalSessionRegistry } from '../../../terminal/services/terminal-session/terminal-session-registry';
import {
  SendMessageParamsSchema,
  type SendMessageParams,
  type McpResponse,
} from '../../dtos/mcp.dto';
import { handleSendMessage } from './chat-tools';

const phase = '11111111-1111-4111-8111-111111111111';
const remediation = '22222222-2222-4222-8222-222222222222';
const foreign = '33333333-3333-4333-8333-333333333333';
const second = '44444444-4444-4444-8444-444444444444';
const request = { epicIds: [phase, remediation] };
const projectId = 'p';
const name = (id: string) => 'Agent ' + id;
function setup() {
  const { db, sqlite } = createTestDatabase();
  const gate = new ProjectWriteGate();
  const storage = new LocalStorageService(db, undefined, undefined, gate);
  const seed = replicaSeeder(sqlite);
  seed.seedProject(projectId);
  seed.seedProject('other');
  seed.seedEpic(phase, projectId, { kind: 'phase' });
  seed.seedEpic(remediation, projectId, { kind: 'remediation', remediates_epic_id: phase });
  seed.insert('work_events', {
    id: 'created',
    source_event_id: 'created',
    project_id: projectId,
    recorded_at: T,
    occurred_at: T,
    fact: 'epic_created',
    epic_id: remediation,
    root_epic_id: remediation,
    remediates_epic_id: phase,
  });
  seed.seedEpic(foreign, 'other');
  seed.seedProfile('profile', projectId, ensureProvider(sqlite, 'provider', 'claude', null));
  seed.insert('guests', {
    id: 'guest',
    project_id: projectId,
    name: name('guest'),
    tmux_session_id: 'guest',
    last_seen_at: T,
    ...stamps,
  });
  const prompt = new HumanPromptStateService();
  const terminals = new TerminalSessionRegistry(undefined, prompt);
  const active = ['sender', 'a', 'b', 'c'].map((agentId) => {
    seed.seedAgent(agentId, projectId, 'profile');
    const id = 'session-' + agentId;
    terminals.create(id, agentId);
    return {
      id,
      agentId,
      tmuxSessionId: agentId,
      status: 'running',
      activityState: 'idle',
      projectId,
    };
  });
  const sessions = {
    getActiveSessionForAgent: (id: string) => active.find((a) => a.agentId === id),
    getSession: (id: string) => active.find((a) => a.id === id),
    listActiveSessions: async () => active,
  };
  const config = {
    enabled: true,
    maxMessages: 20,
    delayMs: 60000,
    maxWaitMs: 120000,
    separator: '\n',
  };
  const settings = {
    getMessagePoolConfig: () => config,
    getMessagePoolConfigForProject: () => config,
  };
  const terminal = {
    deliver: jest.fn().mockResolvedValue({ confirmed: true }),
    deliverImmediate: jest.fn().mockResolvedValue({ confirmed: true }),
  };
  const activity = new MessageActivityStreamService({ broadcastEvent: jest.fn() }, storage);
  const pool = new SessionsMessagePoolService(
    sessions as never,
    new SessionCoordinatorService(),
    terminal as never,
    settings as never,
    storage,
    activity,
    { getRuntimePromptBehaviorForAgent: async () => ({}) } as never,
    new MessageLogService(),
    { notifySendersOfFailure: jest.fn() } as never,
    prompt,
    terminals,
  );
  const launch = jest.fn().mockResolvedValue(undefined);
  const delivery = new AgentMessageDeliveryService(
    new LegacyRecipientResolverAdapter(),
    { ensureActiveSession: launch } as never,
    new LegacyDeliveryFormatterAdapter(),
    new MessageEnqueueService(pool),
    {} as never,
    {} as never,
    { publish: async () => {} } as never,
    storage,
  );
  const projectRoute = jest.fn();
  const send = (
    sender: string,
    review: SendMessageParams['review'],
    targets = ['sender'],
    extra: Partial<SendMessageParams> = {},
  ) => {
    const sessionId = 'session-' + sender;
    const project = { id: projectId };
    const identity =
      sender === 'guest'
        ? { type: 'guest', guest: { id: 'guest', name: name('guest') }, project }
        : {
            type: 'agent',
            session: { id: sessionId },
            agent: { id: sender, name: name(sender), trackId: null, projectId },
            project,
          };
    return handleSendMessage(
      {
        storage,
        // No reply here asks for a status, so no epic moves.
        epicsService: {} as never,
        settingsService: settings as never,
        teamsService: {} as never,
        agentMessageDelivery: delivery,
        projectCommunicationService: { sendToProject: projectRoute } as never,
        projectWriteGate: gate,
        resolveSessionContext: async () => ({ success: true, data: identity }),
      },
      SendMessageParamsSchema.parse({
        sessionId,
        message: 'synthetic',
        recipientAgentNames: targets.map(name),
        review,
        ...extra,
      }),
    );
  };
  const history = () => storage.listGateEvents(projectId);
  const state = () => gateStates(history())[0];
  const drain = () => storage.runInSyncTransaction(() => undefined);
  return {
    send,
    history,
    state,
    drain,
    gate,
    pool,
    delivery,
    sqlite,
    launch,
    terminal,
    projectRoute,
    config,
  };
}

describe('send_message review facts', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });
  afterEach(async () => {
    await h.pool.onModuleDestroy();
    await h.drain();
    h.sqlite.close();
    jest.restoreAllMocks();
  });
  const start = async () => {
    const result = await h.send('sender', { request }, ['a', 'b']);
    expect(result).toMatchObject({
      success: true,
      data: { review: { ref: expect.stringMatching(/^rv-[a-f0-9]{8}$/) } },
    });
    return (result.data as { review: { ref: string } }).review.ref;
  };
  async function refused(call: () => Promise<McpResponse>, code: string) {
    const before = h.history();
    const launches = h.launch.mock.calls.length;
    expect(await call()).toMatchObject({ success: false, error: { code } });
    expect(h.history()).toEqual(before);
    expect(h.launch).toHaveBeenCalledTimes(launches);
    expect(h.projectRoute).not.toHaveBeenCalled();
  }
  it('keeps early pool failure while another recipient launches, queues and delivers', async () => {
    h.terminal.deliver.mockRejectedValueOnce(new Error('pane gone'));
    let duringLaunch: ReturnType<typeof h.state> | undefined;
    h.launch.mockImplementation(async (id: string) => {
      if (id === 'b') {
        await h.pool.flushNow('a');
        await h.drain();
        duringLaunch = h.state();
      }
    });
    const ref = await start();
    expect(duringLaunch!.recipients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentId: 'a', state: 'failed' }),
        expect.objectContaining({ agentId: 'b', state: 'not_confirmed' }),
      ]),
    );
    expect(h.state().delivery).toBe('delivery_not_confirmed');
    expect(h.history()).toContainEqual(
      expect.objectContaining({ agentId: 'b', outcome: 'queued' }),
    );
    await h.pool.flushNow('b');
    await h.drain();
    expect(h.state().delivery).toBe('open');
    expect(h.state().recipients.find((r) => r.agentId === 'a')?.state).toBe('failed');
    expect(h.terminal.deliver.mock.calls[1][1]).toContain(
      `synthetic\nReview request ${ref} covers ${phase}, ${remediation}. Answer with review.reply.to = "${ref}".`,
    );
  });
  it('keeps the ref of an unanswered request that is sent again, and gives another set a new one', async () => {
    const ref = await start();
    // The remediation waits in the status of the phase, so either name gives the same set.
    for (const epicIds of [[remediation.slice(0, 8)], [phase]])
      expect(await h.send('sender', { request: { epicIds } }, ['a'])).toMatchObject({
        success: true,
        data: { review: { ref, epicIds: [phase, remediation] } },
      });
    const attempts = () =>
      Object.fromEntries(h.state().recipients.map((r) => [r.agentId, r.attempts.size]));
    expect(attempts()).toEqual({ a: 3, b: 1 });
    expect(h.history().filter((r) => r.fact === 'request_epic')).toMatchObject([
      { phaseRootId: phase },
      { phaseRootId: phase },
    ]);

    const other = await h.send('c', { request }, ['a']);
    expect(other).toMatchObject({ success: true });
    expect((other.data as { review: { ref: string } }).review.ref).not.toBe(ref);
    replicaSeeder(h.sqlite).seedEpic(second, projectId, { kind: 'phase' });
    const wider = await h.send('sender', { request: { epicIds: [phase, second] } }, ['a']);
    expect(wider).toMatchObject({
      data: {
        review: { ref: expect.not.stringMatching(ref), epicIds: [phase, remediation, second] },
      },
    });
    expect(attempts()).toEqual({ a: 3, b: 1 });
  });
  it('counts an unconfirmed paste as delivered and excludes guests', async () => {
    h.terminal.deliver.mockResolvedValueOnce({ confirmed: false });
    await h.send('sender', { request }, ['a', 'guest']);
    await expect(h.pool.flushNow('a')).resolves.toMatchObject({ outcome: 'unconfirmed' });
    await h.drain();
    expect(h.state().recipients.map((r) => [r.agentId, r.state])).toEqual([['a', 'delivered']]);
  });
  it('keeps the first decision when two invited reviewers answer concurrently', async () => {
    const to = await start();
    const results = await Promise.all(
      ['a', 'b'].map((agent) => h.send(agent, { reply: { to, decision: 'approved' } })),
    );
    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.find((result) => !result.success)?.error?.code).toBe('REVIEW_ALREADY_ANSWERED');
    expect(h.history().filter((r) => r.fact === 'reply')).toHaveLength(1);
  });

  it('records immediate receipts when pooling is disabled', async () => {
    h.config.enabled = false;
    await start();
    await h.drain();
    expect(h.state().recipients.map((r) => r.state)).toEqual(['delivered', 'delivered']);
  });

  it('records failed launch results even when the tool succeeds', async () => {
    h.launch.mockRejectedValue(new Error('launch failed'));
    await start();
    expect(h.state().delivery).toBe('undelivered');
  });
  it('settles only pending recipients on a thrown dispatch', async () => {
    jest
      .spyOn(h.delivery, 'deliverAgentMessage')
      .mockImplementationOnce(async (_agents, _routing, message) => {
        await h.delivery.deliver(['a'], message);
        h.terminal.deliver.mockRejectedValueOnce(new Error('failed'));
        await h.pool.flushNow('a');
        throw new Error('interrupted');
      });
    expect(await h.send('sender', { request }, ['a', 'b'])).toMatchObject({
      success: false,
      error: { code: 'SEND_MESSAGE_FAILED' },
    });
    expect(h.state().delivery).toBe('undelivered');
  });
  it('leaves delivery unconfirmed when the project freezes before the pool reports success', async () => {
    await start();
    h.gate.markFrozen(projectId, T);
    await expect(h.pool.flushNow('a')).resolves.toMatchObject({ success: true });
    await h.drain();
    expect(h.state().delivery).toBe('delivery_not_confirmed');
  });
  it('records the first decision before a failed delivery and accepts only the same answer again', async () => {
    const to = await start();
    const reply = { to, decision: 'changes_requested' as const, findings: ['D1', 'C1'] };
    await refused(() => h.send('c', { reply }), 'REVIEW_NOT_INVITED');
    h.launch.mockRejectedValueOnce(new Error('offline'));
    expect(await h.send('a', { reply })).toMatchObject({
      success: true,
      data: { queued: [{ status: 'failed' }] },
    });
    const recorded = h.history();
    expect(
      await h.send('a', { reply: { ...reply, findings: ['C1', 'D1', 'D1'] } }, ['c'], {
        message: 'retry',
      }),
    ).toMatchObject({
      success: true,
      data: { review: { ref: to, epicIds: [phase, remediation] }, queued: [{ status: 'queued' }] },
    });
    expect(h.history()).toEqual(recorded);
    for (const other of [{ findings: ['D1'] }, { findings: [], decision: 'approved' as const }])
      await refused(
        () => h.send('a', { reply: { ...reply, ...other } }),
        'REVIEW_ALREADY_ANSWERED',
      );
    await refused(() => h.send('b', { reply }), 'REVIEW_ALREADY_ANSWERED');
    expect(await start()).not.toBe(to);
  });
  it('tells the next reviewer which findings are still open', async () => {
    const round = async (findings: string[], decision: 'approved' | 'changes_requested') => {
      const to = await start();
      await h.pool.flushNow('a');
      const text = String(h.terminal.deliver.mock.calls.at(-1)?.[1]);
      expect(await h.send('a', { reply: { to, decision, findings } })).toMatchObject({
        success: true,
      });
      return /Open findings: (.*?)\./.exec(text)?.[1];
    };
    expect(await round(['D2', 'C1', 'D10'], 'changes_requested')).toBeUndefined();
    expect(await round(['D2', 'D11'], 'changes_requested')).toBe('C1, D2, D10');
    expect(await round([], 'changes_requested')).toBe('D2, D11');
    expect(await round([], 'approved')).toBe('D2, D11');
    expect(await round([], 'approved')).toBeUndefined();
  });
  it('records nothing of an answer when one of its findings cannot be written', async () => {
    const to = await start();
    h.sqlite.exec(
      "CREATE TRIGGER reject_finding BEFORE INSERT ON gate_events WHEN NEW.fact='finding' BEGIN SELECT RAISE(ABORT,'finding refused'); END",
    );
    const reply = { to, decision: 'changes_requested' as const, findings: ['D1'] };
    await refused(() => h.send('a', { reply }), 'SEND_MESSAGE_FAILED');
  });
  it('sends nothing when writing an invitation fails', async () => {
    h.sqlite.exec(
      "CREATE TRIGGER reject_invitation BEFORE INSERT ON gate_events WHEN NEW.fact='delivery' BEGIN SELECT RAISE(ABORT,'invitation refused'); END",
    );
    await refused(() => h.send('sender', { request }, ['a']), 'SEND_MESSAGE_FAILED');
  });
  it('refuses guest, project route and out-of-scope requests before dispatch', async () => {
    await refused(() => h.send('guest', { request }, ['a']), 'REVIEW_AGENT_ONLY');
    await refused(
      () =>
        h.send('sender', { request }, [], {
          recipientAgentNames: undefined,
          recipientProjectId: foreign,
        }),
      'REVIEW_PROJECT_ROUTE',
    );
    await refused(
      () => h.send('sender', { request: { epicIds: [foreign] } }, ['a']),
      'EPIC_NOT_FOUND',
    );
  });
});
