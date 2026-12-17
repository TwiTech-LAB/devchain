/**
 * Layer: backend integration. A System assignment crosses the subscriber, delivery
 * mappings, pool, real agent locks and terminal FIFO. Only the process boundary
 * supplies synthetic foreground readings and records pane input.
 */
const mockLogger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.mock('../../common/logging/logger', () => ({ createLogger: () => mockLogger }));

import { FOLLOW_NOTE } from '../../common/follow-note';
import type { ActionContext } from '../subscribers/actions/action.interface';
import { sendMessageAction } from '../subscribers/actions/send-message.action';
import { createMockSession } from '../../../test/factories/session';
import { EpicAssignmentNotifierSubscriber } from '../epics/subscribers/epic-assignment-notifier.subscriber';
import { DeliveryFailureNotifierService } from '../sessions/services/delivery-failure-notifier.service';
import { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import { MessageLogService } from '../sessions/services/message-log.service';
import { MessageActivityStreamService } from '../sessions/services/message-activity-stream.service';
import {
  FAILURE_NOTICE_SOURCE,
  type MessageLogEntry,
} from '../sessions/services/message-pool.types';
import { SessionCoordinatorService } from '../sessions/services/session-coordinator.service';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { HumanPromptStateService } from '../terminal/services/human-prompt-state.service';
import { CliForegroundExecutor } from '../terminal/services/process-executor/fake-process-executor';
import type { ProcessExecutorOptions } from '../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { LegacyDeliveryFormatterAdapter } from './adapters/legacy-delivery-formatter.adapter';
import { LegacyRecipientResolverAdapter } from './adapters/legacy-recipient-resolver.adapter';
import { AgentMessageDeliveryService } from './agent-message-delivery.service';

const ids = ['assigner', 'worker', 'other'];
const projectId = 'project-1';
const epicId = 'epic-324';
const secret = '/private/path SECRET';
class AssignmentPanes extends CliForegroundExecutor {
  hideEcho = false;
  assignerPane = '%10';
  failCapture = false;
  readonly reads = new Map<string, number>();
  readonly pasted: string[] = [];
  private readonly buffers = new Map<string, string>();
  onRead: (agent: string, n: number) => 'shell' | 'failed' | 'timeout' | undefined = (agent) =>
    agent === 'worker' ? 'shell' : undefined;

  override async run(options: ProcessExecutorOptions) {
    const result = await super.run(options);
    const { argv } = options;
    const target = argv[argv.indexOf('-t') + 1];
    const buffer = argv[argv.indexOf('-b') + 1];
    if (argv[1] === 'display-message') {
      const pid = ids.findIndex((id) => target === '=' + id + ':') + 10;
      const paneId = pid === 10 ? this.assignerPane : '%' + pid;
      return {
        ...result,
        stdout:
          argv.at(-1) === '#{pane_pid}'
            ? String(pid)
            : argv.at(-1) === '#{pane_id}'
              ? paneId
              : pid + ' ' + paneId,
      };
    }
    if (argv[0] === 'ps') {
      const agent = ids[Number(argv.at(-1)) - 10];
      const n = (this.reads.get(agent) ?? 0) + 1;
      this.reads.set(agent, n);
      const state = this.onRead(agent, n);
      if (state === 'shell') return { ...result, stdout: String(argv.at(-1)) };
      if (state === 'failed') return { ...result, success: false, exitCode: 1, stderr: secret };
      if (state === 'timeout') return { ...result, success: false, timedOut: true, exitCode: null };
    }
    if (argv[1] === 'load-buffer') this.buffers.set(buffer, options.input ?? '');
    if (argv[1] === 'paste-buffer') this.pasted.push(target + ':' + this.buffers.get(buffer));
    if (argv[1] === 'capture-pane' && this.failCapture)
      return { ...result, success: false, exitCode: 1 };
    if (argv[1] === 'capture-pane')
      return { ...result, stdout: this.hideEcho ? '' : this.pasted.join('\n') };
    return result;
  }
}

function setup() {
  const pane = new AssignmentPanes();
  const prompt = new HumanPromptStateService();
  const registry = new TerminalSessionRegistry(undefined, prompt);
  const agents = new Map(ids.map((id) => [id, { id, projectId, name: id, disabled: false }]));
  const active = new Map(
    ids.map((agentId) => {
      const id = 'session-' + agentId;
      registry.create(id, agentId);
      return [
        agentId,
        createMockSession({ id, agentId, tmuxSessionId: agentId, activityState: 'idle' }),
      ];
    }),
  );
  const storage = {
    isAgentDisabled: (id: string) => agents.get(id)?.disabled === true,
    getAgent: async (id: string) => {
      const agent = agents.get(id);
      if (!agent) throw new Error(secret);
      return agent;
    },
  };
  const sessions = {
    getActiveSessionForAgent: (id: string) => active.get(id),
    getSession: (id: string) => [...active.values()].find((s) => s.id === id),
    listActiveSessions: async () => [...active.values()],
  };
  const config = {
    enabled: true,
    maxMessages: 10,
    delayMs: 10000,
    maxWaitMs: 30000,
    separator: '\n---\n',
  };
  const settings = {
    getEpicAssignedTemplate: () => '[Assignment] {epic_title}',
    getMessagePoolConfig: () => config,
    getMessagePoolConfigForProject: () => config,
    getFollowNoteEnabled: jest.fn(() => false),
  };
  const provider = {
    getRuntimePromptBehaviorForAgent: jest.fn(async () => ({ postPasteDelayMs: 0 })),
  };
  const outcomes: MessageLogEntry[] = [];
  const onOutcome = jest.fn<void, [MessageLogEntry]>();
  const activity = new MessageActivityStreamService({
    broadcastEvent(topic, type, payload) {
      if (topic !== 'messages/activity' || type === 'enqueued') return;
      const entries =
        type === 'failed'
          ? [payload as MessageLogEntry]
          : (payload as { entries: MessageLogEntry[] }).entries;
      for (const entry of entries) {
        outcomes.push({ ...entry });
        onOutcome(entry);
      }
    },
  });
  const terminal = new TerminalIOService(pane, {} as never, prompt, settings as never);
  const failureNotifier = new DeliveryFailureNotifierService(
    terminal,
    sessions as never,
    provider as never,
  );
  const coordinator = new SessionCoordinatorService();
  const pool = new SessionsMessagePoolService(
    sessions as never,
    coordinator,
    terminal,
    settings as never,
    storage as never,
    activity,
    provider as never,
    new MessageLogService(),
    failureNotifier,
    prompt,
    registry,
  );
  const ensureActiveSession = jest.fn();
  const delivery = new AgentMessageDeliveryService(
    new LegacyRecipientResolverAdapter(),
    { ensureActiveSession } as never,
    new LegacyDeliveryFormatterAdapter(),
    new MessageEnqueueService(pool),
    {} as never,
    {} as never,
    {} as never,
    storage as never,
  );
  const subscriber = new EpicAssignmentNotifierSubscriber(
    {} as never,
    settings as never,
    delivery,
    { getRecipientContext: async () => ({ teamNames: [], isTeamLead: false }) } as never,
    storage as never,
  );
  const created = (recipients = ['worker'], assigner = 'assigner') =>
    subscriber.handleEpicCreated({
      epicId,
      projectId,
      agentId: recipients[0],
      assignmentRecipientIds: recipients,
      actor: { type: 'agent', id: assigner },
      statusId: null,
      title: secret,
    });
  const notices = () => pool.getMessageLog({ source: FAILURE_NOTICE_SOURCE });
  return {
    pool,
    delivery,
    subscriber,
    created,
    notices,
    prompt,
    active,
    agents,
    pane,
    config,
    settings,
    sessions,
    registry,
    terminal,
    outcomes,
    onOutcome,
    ensureActiveSession,
    coordinator,
    provider,
  };
}

describe('assignment foreground failure notices', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    h = setup();
  });
  afterEach(async () => {
    await h.pool.onModuleDestroy();
    jest.useRealTimers();
  });

  it.each(['ordinary', 'immediate', 'max', 'deferred'] as const)(
    'reports a final %s refusal only after settlement',
    async (mode) => {
      if (mode === 'immediate') h.config.enabled = false;
      if (mode === 'max') h.config.maxMessages = 1;
      if (mode === 'deferred') h.prompt.recordPromptText('worker');
      const seen: number[] = [];
      h.pane.onRead = (agent) => {
        if (agent === 'worker') return 'shell';
        seen.push(h.pool.getPoolDetails().length);
        return undefined;
      };
      await h.created();
      if (mode === 'ordinary')
        await expect(h.pool.flushNow('worker')).resolves.toMatchObject({ success: false });
      if (mode === 'deferred') {
        expect(h.notices()).toEqual([]);
        await release('worker');
      }
      const [failed] = h.pool.getMessageLog({ source: 'epic.created' });
      expect(failed).toMatchObject({
        status: 'failed',
        failureCode: 'shell_foreground',
        text: '[Assignment] ' + secret,
      });
      expect(h.notices()).toHaveLength(1);
      const [notice] = h.notices();
      expect(notice).toMatchObject({ agentId: 'assigner', status: 'delivered', immediate: true });
      expect(notice.senderAgentId).toBeUndefined();
      expect(notice.text).toContain(epicId);
      expect(notice.text).toContain('worker');
      expect(notice.text).toMatch(/shell/i);
      expect(notice.text).toMatch(/no input/i);
      expect(notice.text).not.toContain(secret);
      expect(h.pane.pasted).toEqual(['%10:\x1b[200~' + notice.text + '\x1b[201~']);
      expect(seen).toEqual([0, 0, 0]);
      expect(h.ensureActiveSession).toHaveBeenCalledTimes(1);
      expect(h.outcomes.filter((entry) => entry.status === 'failed')).toHaveLength(1);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'worker',
          ...(failed.batchId
            ? { batchId: failed.batchId, receiptIds: [failed.id] }
            : { receiptId: failed.id }),
          foreground: { kind: 'shell', stage: 'entry', attempt: 1, writePossible: false },
        }),
        expect.any(String),
      );
      expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(secret);
    },
  );

  async function release(agent: string) {
    const transition = h.prompt.transitionToAwaiting(agent, h.prompt.getState(agent).generation);
    if (!transition.accepted) throw new Error('test draft was not held');
    await h.pool.handleHumanPromptStateChanged({
      sessionId: 'session-' + agent,
      tmuxSessionName: agent,
      generation: transition.state.generation,
      phase: 'awaiting_stable_idle',
    });
    await jest.advanceTimersByTimeAsync(2000);
  }

  it('links concurrent foreground failures to their own receipts with the assigner offline', async () => {
    h.active.delete('assigner');
    h.pane.onRead = (agent, n) => (n === (agent === 'worker' ? 2 : 3) ? 'failed' : undefined);
    await h.created(['worker', 'other']);
    await h.pool.flushAll();

    for (const agentId of ['worker', 'other']) {
      const [receipt] = h.pool.getMessageLog({ agentId, source: 'epic.created' });
      expect(receipt).toMatchObject({ status: 'failed', failureCode: 'tmux_error' });
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId,
          batchId: receipt.batchId,
          receiptIds: [receipt.id],
          foreground: {
            kind: 'unavailable',
            stage: agentId === 'worker' ? 'paste' : 'submit',
            writePossible: agentId === 'other',
            attempt: 1,
            step: 'ps',
            reason: 'nonzero_exit',
            exitCode: 1,
            elapsedMs: expect.any(Number),
          },
        }),
        expect.any(String),
      );
    }
    expect(h.notices()).toEqual([]);
    expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(secret);
  });

  it('distinguishes a failed check after a possible paste and deduplicates updated recipients', async () => {
    h.pane.onRead = (agent, n) => (agent !== 'assigner' && n === 3 ? 'failed' : undefined);
    await h.subscriber.handleEpicUpdated({
      epicId,
      projectId,
      projectName: 'Project',
      parentId: null,
      version: 2,
      epicTitle: secret,
      actor: { type: 'agent', id: 'assigner' },
      recipientIds: ['worker', 'other', 'worker', 'assigner'],
      changes: { agentId: { current: 'worker', previous: null, currentName: 'Worker' } },
    });
    await h.pool.flushAll();
    expect(h.notices()).toHaveLength(2);
    expect(h.notices().map((n) => n.text)).toEqual(
      expect.arrayContaining([expect.stringContaining('worker'), expect.stringContaining('other')]),
    );
    for (const notice of h.notices()) {
      expect(notice.text).toMatch(/inspect.*pane.*before retrying/i);
      expect(notice.text).not.toContain(secret);
      expect(notice.text).toMatch(/foreground/i);
    }
    expect(h.pane.pasted.filter((text) => text.startsWith('%10:'))).toHaveLength(2);
  });

  it.each(['active', 'during check'] as const)(
    'holds one notice for a draft that is %s',
    async (phase) => {
      if (phase === 'active') h.prompt.recordPromptText('assigner');
      h.pane.onRead = (agent, n) => {
        if (agent === 'worker') return 'shell';
        if (phase === 'during check' && n === 2) h.prompt.recordPromptText('assigner');
        return undefined;
      };
      await h.created();
      await h.pool.flushNow('worker');
      expect(h.notices()).toEqual([expect.objectContaining({ status: 'queued' })]);
      expect(h.pane.pasted).toEqual([]);
      await release('assigner');
      expect(h.notices()).toEqual([expect.objectContaining({ status: 'delivered' })]);
      expect(h.pane.pasted).toHaveLength(1);
    },
  );

  it.each(['missing', 'offline', 'disabled', 'moved', 'full', 'shutdown'] as const)(
    'keeps the original failed receipt when the assigner is %s',
    async (state) => {
      await h.created();
      if (state === 'missing') h.agents.delete('assigner');
      if (state === 'offline') h.active.delete('assigner');
      if (state === 'disabled') h.agents.get('assigner')!.disabled = true;
      if (state === 'moved') h.agents.get('assigner')!.projectId = 'foreign';
      if (state === 'full') {
        h.config.maxMessages = 1;
        h.prompt.recordPromptText('assigner');
        await h.pool.enqueue('assigner', 'draft held', { deferWhileHumanTyping: true });
      }
      if (state === 'shutdown') await h.pool.onModuleDestroy();
      else await h.pool.flushNow('worker');
      expect(h.pool.getMessageLog({ source: 'epic.created' })).toEqual([
        expect.objectContaining({ status: 'failed' }),
      ]);
      expect(h.notices()).toEqual([]);
      expect(h.pane.pasted).toEqual([]);
      expect(h.ensureActiveSession).toHaveBeenCalledTimes(1);
    },
  );

  it('rechecks the project after acquiring the assigner lock', async () => {
    await h.created();
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const owner = h.coordinator.withAgentLock('assigner', () => gate);
    const failed = h.pool.flushNow('worker');
    await jest.advanceTimersByTimeAsync(0);
    h.agents.get('assigner')!.projectId = 'foreign';
    unlock();
    await owner;
    await expect(failed).resolves.toMatchObject({ success: false });
    expect(h.notices()).toEqual([]);
    expect(h.pane.pasted).toEqual([]);
  });

  it('cancels a notice still waiting for the assigner lock during shutdown', async () => {
    await h.created();
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const owner = h.coordinator.withAgentLock('assigner', () => gate);
    let settled = false;
    const failure = h.pool.flushNow('worker').then((result) => {
      settled = true;
      return result;
    });
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await h.pool.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(5000);
      expect(settled).toBe(true);
    } finally {
      unlock();
      await owner;
      await failure;
    }
    await expect(failure).resolves.toMatchObject({ success: false });
    expect(h.notices()).toEqual([]);
    expect(h.pane.pasted).toEqual([]);
  });

  it('deduplicates the same event without merging a second assignment to that recipient', async () => {
    const send = (eventId: string) =>
      h.delivery.deliver(['worker'], {
        kind: 'pooled',
        senderName: 'System',
        projectId,
        source: 'epic.assigned',
        body: secret,
        assignment: { projectId, epicId, assignerAgentId: 'assigner', eventId },
      });
    await send('event-1');
    await send('event-1');
    await send('event-2');
    await h.pool.flushNow('worker');
    expect(h.notices()).toHaveLength(2);
    expect(h.pane.pasted).toHaveLength(2);
  });

  it('reports an exhausted check once and uses the original explicit immediate receipt', async () => {
    h.pane.onRead = (agent) => (agent === 'worker' ? 'timeout' : undefined);
    const work = h.delivery.deliver(
      ['worker'],
      {
        kind: 'pooled',
        senderName: 'System',
        projectId,
        source: 'epic.assigned',
        body: secret,
        assignment: { projectId, epicId, assignerAgentId: 'assigner' },
      },
      { deliveryMode: 'immediate' },
    );
    await jest.advanceTimersByTimeAsync(150);
    const [original] = h.pool.getMessageLog({ source: 'epic.assigned' });
    await expect(work).resolves.toMatchObject({
      status: 'failed',
      results: [{ agentId: 'worker', messageId: original.id, status: 'failed' }],
    });
    expect(h.pane.reads.get('worker')).toBe(2);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptId: original.id,
        foreground: {
          kind: 'unavailable',
          stage: 'entry',
          attempt: 2,
          step: 'ps',
          reason: 'timeout',
          elapsedMs: expect.any(Number),
          writePossible: false,
        },
      }),
      expect.any(String),
    );
    expect(h.notices()).toEqual([
      expect.objectContaining({ status: 'delivered', text: expect.stringContaining(original.id) }),
    ]);
    expect(h.pane.pasted).toHaveLength(1);
  });

  it('does not report a recovered foreground check', async () => {
    h.pane.onRead = (_, n) => (n === 1 ? 'timeout' : undefined);
    await h.created();
    const sent = h.pool.flushNow('worker');
    await jest.advanceTimersByTimeAsync(150);
    await expect(sent).resolves.toMatchObject({ success: true, deliveredCount: 1 });
    expect(h.notices()).toEqual([]);
    expect(h.pane.pasted).toHaveLength(1);
  });

  it('ignores a generic error with the same wording as a foreground refusal', async () => {
    await h.created();
    h.provider.getRuntimePromptBehaviorForAgent.mockRejectedValueOnce(
      new Error('Cannot verify the foreground program. Automated delivery refused.'),
    );
    await expect(h.pool.flushNow('worker')).resolves.toMatchObject({ success: false });
    expect(h.notices()).toEqual([]);
    expect(h.pane.pasted).toEqual([]);
  });

  describe('separate delivery groups on one input line', () => {
    const outside = 'outside event text';
    function automation(
      submitKey: 'none' | 'Enter' = 'none',
      deliveryMode: 'default' | 'immediate' | 'on_idle' = 'default',
      staticText?: string,
    ) {
      return sendMessageAction.execute(
        {
          amd: h.delivery,
          projectId,
          agentId: 'assigner',
          sessionId: 'session-assigner',
          event: { payload: {} },
          eventFieldInputs: new Set(staticText === undefined ? ['text'] : []),
          logger: mockLogger,
        } as unknown as ActionContext,
        { text: staticText ?? outside, submitKey, deliveryMode },
      );
    }

    async function warn() {
      await h.created();
      await h.pool.flushNow('worker');
    }

    const writes = () =>
      h.pane.calls
        .filter((call) => ['paste-buffer', 'send-keys'].includes(call.argv[1]))
        .map((call) => (call.argv[1] === 'paste-buffer' ? 'paste' : call.argv.at(-1)));
    const actions = () => h.pool.getMessageLog({ source: 'subscriber.action' });
    const heldIds = () =>
      h.pool.getPoolDetails().find((lane) => lane.agentId === 'assigner')?.deferredMessageIds ?? [];

    async function force() {
      await jest.advanceTimersByTimeAsync(30000);
      const state = h.prompt.getState('assigner');
      expect(h.prompt.transitionToAwaiting('assigner', state.generation).accepted).toBe(true);
      const work = h.pool.forceDeferredDelivery(
        'assigner',
        projectId,
        'session-assigner',
        heldIds(),
      );
      await jest.advanceTimersByTimeAsync(6000);
      return work;
    }

    function enableNotes() {
      h.settings.getFollowNoteEnabled.mockReturnValue(true);
      h.provider.getRuntimePromptBehaviorForAgent.mockImplementation(async () => ({
        postPasteDelayMs: 0,
        followNote: true,
      }));
    }

    async function ordinaryAssignment() {
      await h.created(['assigner'], 'other');
      const flush = h.pool.flushNow('assigner');
      await jest.advanceTimersByTimeAsync(1500);
      await expect(flush).resolves.toMatchObject({ success: true });
    }

    it.each([
      ['quiet', true],
      ['quiet', false],
      ['force', true],
      ['force', false],
    ] as const)(
      'limits follow notes to clean lines on %s release with outside text first %s',
      async (mode, outsideFirst) => {
        enableNotes();
        h.prompt.recordPromptText('assigner');
        if (!outsideFirst) await h.created(['assigner'], 'other');
        await expect(automation()).resolves.toMatchObject({ success: true });
        if (outsideFirst) await h.created(['assigner'], 'other');
        expect(heldIds()).toHaveLength(2);
        if (mode === 'force') {
          await expect(force()).resolves.toMatchObject({ status: 'delivered', deliveredCount: 2 });
        } else {
          await release('assigner');
          await jest.advanceTimersByTimeAsync(1500);
        }
        const initial = outsideFirst
          ? ['paste', 'paste', 'Enter']
          : ['paste', FOLLOW_NOTE, 'Enter', 'paste'];
        expect(writes()).toEqual(initial);
        expect(h.pane.pasted[outsideFirst ? 0 : 1]).toContain(outside);
        expect(h.outcomes).toHaveLength(2);
        expect(h.outcomes[0].batchId).not.toBe(h.outcomes[1].batchId);
        await ordinaryAssignment();
        expect(writes()).toEqual([
          ...initial,
          'paste',
          ...(outsideFirst ? [FOLLOW_NOTE] : []),
          'Enter',
        ]);
        expect(h.outcomes).toHaveLength(3);
        for (const entry of h.outcomes) {
          expect(entry.status).toBe('delivered');
          expect(entry.confirmedAt).toBeDefined();
          expect(entry.nonce).toBeTruthy();
        }
      },
    );

    it.each([
      ['quiet', '  /compact'],
      ['quiet', '!git status'],
      ['force', '  /compact'],
      ['force', '!git status'],
      ['immediate', '  /compact'],
      ['immediate', '!git status'],
    ] as const)(
      'submits a static command and assignment once without a note on %s delivery (%#)',
      async (mode, command) => {
        enableNotes();
        if (mode === 'immediate') h.settings.getFollowNoteEnabled.mockReturnValue(false);
        else h.prompt.recordPromptText('assigner');
        await expect(
          automation('none', mode === 'immediate' ? 'immediate' : 'default', command),
        ).resolves.toMatchObject({ success: true });
        if (mode === 'immediate') {
          expect(writes()).toEqual(['paste']);
          h.settings.getFollowNoteEnabled.mockReturnValue(true);
          await ordinaryAssignment();
        } else {
          await h.created(['assigner'], 'other');
          expect(heldIds()).toHaveLength(2);
          if (mode === 'force')
            await expect(force()).resolves.toMatchObject({
              status: 'delivered',
              deliveredCount: 2,
            });
          else {
            await release('assigner');
            await jest.advanceTimersByTimeAsync(1500);
          }
        }
        expect(writes()).toEqual(['paste', 'paste', 'Enter']);
        expect(h.outcomes.map((entry) => [entry.source, entry.status])).toEqual([
          ['subscriber.action', 'delivered'],
          ['epic.created', 'delivered'],
        ]);
        expect(h.outcomes[0].text).toBe(command);
        expect(h.outcomes[0].id).not.toBe(h.outcomes[1].id);
        if (mode !== 'immediate') expect(h.outcomes[0].confirmedAt).toBeDefined();
        expect(h.outcomes[1].confirmedAt).toBeDefined();
        await ordinaryAssignment();
        expect(writes().slice(3)).toEqual(['paste', FOLLOW_NOTE, 'Enter']);
      },
    );

    it.each(['default', 'immediate', 'pool disabled'] as const)(
      'keeps outside text from %s delivery through another trusted paste-only group',
      async (mode) => {
        h.config.enabled = mode !== 'pool disabled';
        const delivery = mode === 'immediate' ? 'immediate' : 'default';
        await expect(automation('none', delivery)).resolves.toMatchObject({ success: true });
        if (mode === 'default') await h.pool.flushNow('assigner');
        await h.pool.enqueue('assigner', 'trusted suffix', {
          projectId,
          outsideText: false,
          submitKeys: [],
          deliveryMode: 'immediate',
          deferWhileHumanTyping: true,
        });
        h.config.enabled = true;
        enableNotes();
        await ordinaryAssignment();
        expect(writes()).toEqual(['paste', 'paste', 'paste', 'Enter']);
      },
    );

    it.each([
      ['default', false],
      ['immediate', false],
      ['pool disabled', false],
      ['guarded', false],
      ['default', undefined],
    ] as const)(
      'preserves %s paste origin when notes are disabled and outsideText is %s',
      async (mode, outsideText) => {
        h.config.enabled = mode !== 'pool disabled';
        if (mode === 'guarded') h.prompt.recordPromptText('assigner');
        await h.pool.enqueue('assigner', 'prefix', {
          projectId,
          outsideText,
          submitKeys: [],
          deliveryMode: mode === 'immediate' ? 'immediate' : 'default',
          deferWhileHumanTyping: true,
        });
        if (mode === 'guarded') await release('assigner');
        if (mode === 'default') await h.pool.flushNow('assigner');
        expect(writes()).toEqual(['paste']);
        h.config.enabled = true;
        enableNotes();
        await ordinaryAssignment();
        expect(writes()).toEqual([
          'paste',
          'paste',
          ...(outsideText === false ? [FOLLOW_NOTE] : []),
          'Enter',
        ]);
      },
    );

    async function mixed(noticeFirst: boolean, submitKey: 'none' | 'Enter', idle = false) {
      h.prompt.recordPromptText('assigner');
      if (noticeFirst) await warn();
      await expect(automation(submitKey, idle ? 'on_idle' : 'default')).resolves.toMatchObject({
        success: true,
      });
      if (!noticeFirst) await warn();
      expect(heldIds()).toEqual(
        noticeFirst ? [h.notices()[0].id, actions()[0].id] : [actions()[0].id, h.notices()[0].id],
      );
    }

    it.each([
      ['quiet', true],
      ['quiet', false],
      ['force', true],
      ['force', false],
    ] as const)(
      'preserves paste-only text on %s release with notice first %s',
      async (mode, noticeFirst) => {
        h.active.get('assigner')!.activityState = 'busy';
        await mixed(noticeFirst, 'none', mode === 'force');
        if (mode === 'force') {
          const result = await force();
          expect(result).toMatchObject(
            noticeFirst ? { status: 'delivered', deliveredCount: 2 } : { status: 'failed' },
          );
        } else {
          await release('assigner');
          await jest.advanceTimersByTimeAsync(1000);
        }
        expect(writes()).toEqual(noticeFirst ? ['paste', 'Enter', 'paste'] : ['paste']);
        expect(h.pane.pasted.at(-1)).toContain(outside);
        expect(h.pane.pasted.at(-1)).not.toContain(epicId);
        expect(actions()[0].status).toBe('delivered');
        expect(h.notices()[0].status).toBe(noticeFirst ? 'delivered' : 'failed');
        if (!noticeFirst)
          expect(h.notices()[0]).toMatchObject({
            error: 'DELIVERY_FAILED',
            failureCode: 'project_delivery_failed',
          });
        expect(h.outcomes.filter((e) => e.agentId === 'assigner')).toHaveLength(2);
        expect(heldIds()).toEqual([]);
      },
    );

    it.each([true, false])(
      'gives both messages independent Enter and receipts with notice first %s',
      async (noticeFirst) => {
        await mixed(noticeFirst, 'Enter');
        await release('assigner');
        await jest.advanceTimersByTimeAsync(1000);
        expect(writes()).toEqual(['paste', 'Enter', 'paste', 'Enter']);
        expect(h.pane.pasted[0]).toContain(noticeFirst ? epicId : outside);
        expect(h.pane.pasted[1]).toContain(noticeFirst ? outside : epicId);
        expect(actions()[0].batchId).not.toBe(h.notices()[0].batchId);
      },
    );

    it.each(['quiet', 'force'])(
      'spends only one paste when %s release cannot see the notice echo',
      async (mode) => {
        h.prompt.recordPromptText('assigner');
        await warn();
        h.pane.hideEcho = true;
        if (mode === 'force')
          await expect(force()).resolves.toEqual({ status: 'unconfirmed', deliveredCount: 1 });
        else {
          await release('assigner');
          await jest.advanceTimersByTimeAsync(6000);
        }
        expect(writes()).toEqual(['paste', 'Enter']);
        expect(h.notices()[0]).toMatchObject({
          status: 'unconfirmed',
          retryCount: 0,
          failureCode: 'paste_not_confirmed',
        });
        expect(h.notices()[0].confirmedAt).toBeUndefined();
      },
    );

    it.each(['control', 'replacement'] as const)(
      'blocks later immediate notices after a pool paste until %s',
      async (reset) => {
        await automation();
        await h.pool.flushNow('assigner');
        h.prompt.recordExecutedInput('assigner');
        await warn();
        expect(writes()).toEqual(['paste']);
        expect(h.notices()[0].status).toBe('failed');
        if (reset === 'control') await h.terminal.sendControl({ name: 'assigner' }, ['Enter']);
        else {
          h.registry.dispose('session-assigner');
          h.registry.create('session-assigner', 'assigner');
        }
        await warn();
        expect(h.notices()[0].status).toBe('delivered');
        expect(h.notices()[0].confirmedAt).toBeUndefined();
        expect(h.notices()[0].nonce).toBeUndefined();
        expect(h.pane.pasted).toHaveLength(2);
      },
    );

    it.each(['default', 'immediate'] as const)(
      'pins a %s user submission to clear only the affected pane',
      async (deliveryMode) => {
        await automation('none', 'immediate');
        await warn();
        expect(h.notices()[0].status).toBe('failed');
        await expect(
          h.delivery.deliver(
            ['assigner'],
            {
              projectId,
              kind: 'mcp.direct',
              senderName: 'User',
              senderType: 'user',
              framing: 'plain',
              source: 'mobile',
              body: 'human',
            },
            { deliveryMode },
          ),
        ).resolves.toMatchObject({ status: 'delivered' });
        expect(h.pane.pasted.at(-1)).toMatch(/^%10:.*human/);
        expect(
          h.pane.calls.filter((call) => call.argv[1] === 'send-keys').map((call) => call.argv),
        ).toEqual([['tmux', 'send-keys', '-t', '%10', 'Enter']]);
        await warn();
        expect(h.notices()[0].status).toBe('delivered');
      },
    );

    it('does not direct a delayed user form submit at a restored terminal', async () => {
      const waiting = gate();
      const started = gate();
      h.provider.getRuntimePromptBehaviorForAgent.mockImplementationOnce(async () => {
        started.open();
        await waiting.wait;
        return { postPasteDelayMs: 0 };
      });
      const sent = h.delivery.deliver(
        ['assigner'],
        {
          projectId,
          kind: 'mcp.direct',
          senderName: 'User',
          senderType: 'user',
          framing: 'plain',
          source: 'mobile',
          body: 'human',
        },
        { deliveryMode: 'immediate' },
      );
      await started.wait;
      h.registry.dispose('session-assigner');
      h.registry.create('session-assigner', 'assigner');
      const draft = h.prompt.recordPromptText('assigner');
      waiting.open();
      await expect(sent).resolves.toMatchObject({ status: 'failed' });
      expect(h.pane.pasted).toEqual([]);
      expect(h.prompt.getState('assigner')).toEqual(draft);
    });

    it('fails the warning receipt before input after switching panes and back', async () => {
      await automation();
      await h.pool.flushNow('assigner');
      h.pane.assignerPane = '%43';
      await automation('Enter', 'immediate');
      expect(h.pane.pasted[1]).toMatch(/^%43:/);
      h.pane.assignerPane = '%10';
      await warn();
      expect(h.notices()).toEqual([
        expect.objectContaining({ status: 'failed', failureCode: 'project_delivery_failed' }),
      ]);
      expect(writes()).toEqual(['paste', 'paste', 'Enter']);
    });

    it('does not veto an immediate warning for refused paste-only input', async () => {
      h.pane.onRead = (agent, n) => (agent === 'worker' || n === 2 ? 'shell' : undefined);
      await expect(automation('none', 'immediate')).resolves.toMatchObject({ success: false });
      await warn();
      expect(writes()).toEqual(['paste', 'Enter']);
      expect(h.notices()[0].status).toBe('delivered');
    });

    it.each(['quiet', 'force'])(
      'retains the untouched remainder when typing interrupts %s between groups',
      async (mode) => {
        await mixed(true, 'Enter');
        h.onOutcome.mockImplementationOnce(() => {
          h.prompt.recordPromptText('assigner');
        });
        if (mode === 'force') await expect(force()).resolves.toMatchObject({ status: 'deferred' });
        else {
          await release('assigner');
          await jest.advanceTimersByTimeAsync(1000);
        }
        expect(h.notices()[0].status).toBe('delivered');
        expect(heldIds()).toEqual([actions()[0].id]);
        expect(actions()[0].status).toBe('queued');
        expect(writes()).toEqual(['paste', 'Enter']);
        await release('assigner');
        expect(writes()).toEqual(['paste', 'Enter', 'paste', 'Enter']);
        expect(h.notices()).toHaveLength(1);
        expect(heldIds()).toEqual([]);
      },
    );

    it('records unavailable capture without pretending that the held notice was confirmed', async () => {
      h.prompt.recordPromptText('assigner');
      await warn();
      h.pane.failCapture = true;
      await release('assigner');
      await jest.advanceTimersByTimeAsync(500);
      expect(writes()).toEqual(['paste', 'Enter']);
      expect(h.notices()[0].status).toBe('unconfirmed');
      expect(h.notices()[0].confirmedAt).toBeUndefined();
    });

    it('limits forced delivery to the ordered IDs approved before an append', async () => {
      h.active.get('assigner')!.activityState = 'busy';
      await mixed(true, 'Enter', true);
      const approved = heldIds();
      let appended: ReturnType<typeof automation> | undefined;
      h.onOutcome.mockImplementationOnce(() => {
        appended = automation('Enter', 'on_idle');
      });
      await expect(force()).resolves.toEqual({ status: 'delivered', deliveredCount: 2 });
      await appended;
      expect(h.outcomes.filter((e) => e.agentId === 'assigner').map((e) => e.id)).toEqual(approved);
      expect(heldIds()).toEqual([actions()[0].id]);
      expect(actions()[0].status).toBe('queued');
      expect(writes()).toEqual(['paste', 'Enter', 'paste', 'Enter']);
    });

    it.each(['quiet', 'force'])(
      'expires the %s input epoch before a busy on_idle remainder',
      async (mode) => {
        await mixed(true, 'Enter', true);
        h.onOutcome.mockImplementationOnce(() => {
          h.active.get('assigner')!.activityState = 'busy';
          h.prompt.recordExecutedInput('assigner');
        });
        if (mode === 'force') await expect(force()).resolves.toMatchObject({ status: 'deferred' });
        else await release('assigner');
        await jest.advanceTimersByTimeAsync(1000);
        expect(heldIds()).toEqual([actions()[0].id]);
        expect(writes()).toEqual(['paste', 'Enter']);
        h.active.get('assigner')!.activityState = 'idle';
        await h.pool.handleSessionActivityChanged({
          sessionId: 'session-assigner',
          state: 'idle',
          lastActivityAt: new Date().toISOString(),
          busySince: null,
        });
        expect(heldIds()).toEqual([]);
        expect(writes()).toEqual(['paste', 'Enter', 'paste', 'Enter']);
      },
    );

    it.each(['disable', 'replacement'])(
      'rechecks %s during the second group before forced input',
      async (loss) => {
        await mixed(true, 'Enter');
        h.pane.onRead = (_, n) => {
          if (n === 5) {
            if (loss === 'disable') h.pool.advanceDisableFence('assigner');
            else {
              h.registry.dispose('session-assigner');
              h.registry.create('session-assigner', 'assigner');
            }
          }
          return undefined;
        };
        await expect(force()).resolves.toMatchObject({ status: 'failed' });
        expect(writes()).toEqual(['paste', 'Enter']);
        expect(h.notices()[0].status).toBe('delivered');
        expect(actions()[0].status).toBe('failed');
      },
    );

    it('aggregates an unconfirmed warning and a confirmed ordinary group without another warning paste', async () => {
      await mixed(true, 'Enter');
      h.pane.hideEcho = true;
      h.onOutcome.mockImplementationOnce(() => {
        h.pane.hideEcho = false;
      });
      await expect(force()).resolves.toEqual({ status: 'unconfirmed', deliveredCount: 2 });
      expect(h.notices()[0].status).toBe('unconfirmed');
      expect(actions()[0].status).toBe('delivered');
      expect(writes()).toEqual(['paste', 'Enter', 'paste', 'Enter']);
    });

    it('returns a second-group failure without replaying the first forced receipt', async () => {
      await mixed(false, 'Enter');
      h.pane.onRead = (_, n) => (n === 4 ? 'shell' : undefined);
      await expect(force()).resolves.toMatchObject({ status: 'failed' });
      expect(actions()[0].status).toBe('delivered');
      expect(h.notices()[0].status).toBe('failed');
      expect(writes()).toEqual(['paste', 'Enter']);
    });
  });

  describe('interrupted automated paste', () => {
    const workerWrites = () =>
      h.pane.calls
        .filter(
          ({ argv }) => ['send-keys', 'paste-buffer'].includes(argv[1]) && argv.includes('%10'),
        )
        .map((c) => c.argv[1]);
    async function failureWarning(worker = 'worker') {
      await h.created([worker], 'assigner');
      await h.pool.flushNow(worker);
    }
    const assign = () => h.created(['assigner'], 'other');
    const interrupted = () => {
      h.pane.onRead = (agent, n) => (agent === 'assigner' && n === 3 ? 'failed' : undefined);
    };

    it.each([
      ['quiet', 'assignment first'],
      ['force', 'assignment first'],
      ['quiet', 'warning first'],
      ['force', 'warning first'],
      ['quiet', 'two warnings'],
      ['force', 'two warnings'],
    ] as const)(
      'blocks the next group after submit refusal on %s release, %s',
      async (mode, order) => {
        h.prompt.recordPromptText('assigner');
        if (order === 'assignment first') await assign();
        await failureWarning();
        if (order === 'warning first') await assign();
        if (order === 'two warnings') {
          h.pane.onRead = (agent) => (agent === 'other' ? 'shell' : undefined);
          await failureWarning('other');
        }
        interrupted();
        const before = h.pool
          .getPoolDetails()
          .find((p) => p.agentId === 'assigner')!.deferredMessageIds!;
        expect(before).toHaveLength(2);
        if (mode === 'force') {
          await jest.advanceTimersByTimeAsync(30000);
          const state = h.prompt.getState('assigner');
          h.prompt.transitionToAwaiting('assigner', state.generation);
          const result = h.pool.forceDeferredDelivery(
            'assigner',
            projectId,
            'session-assigner',
            before,
          );
          await jest.advanceTimersByTimeAsync(4000);
          await expect(result).resolves.toMatchObject({ status: 'failed' });
        } else {
          await release('assigner');
          await jest.advanceTimersByTimeAsync(4000);
        }
        expect(workerWrites()).toEqual(['paste-buffer']);
        const outcomes = h.outcomes.filter((e) => e.agentId === 'assigner');
        expect(outcomes.map((e) => e.id)).toEqual(before);
        expect(outcomes.map((e) => e.status)).toEqual(['failed', 'failed']);
        expect(h.pool.getPoolDetails()).toEqual([]);
        const peers = h.notices().filter((entry) => entry.agentId === 'other');
        if (order === 'two warnings') expect(peers).toHaveLength(0);
        else {
          expect(peers).toHaveLength(1);
          expect(peers[0].text).toContain(order === 'assignment first' ? before[0] : before[1]);
          expect(peers[0].text).toMatch(
            order === 'assignment first' ? /input may have reached/i : /earlier input/i,
          );
          expect(peers[0].text).not.toContain(secret);
        }
      },
    );

    it('allows the next independent group after a clean pre-paste refusal', async () => {
      h.prompt.recordPromptText('assigner');
      await assign();
      await failureWarning();
      h.pane.onRead = (agent, n) => (agent === 'assigner' && n === 2 ? 'shell' : undefined);
      await release('assigner');
      await jest.advanceTimersByTimeAsync(1000);
      expect(workerWrites()).toEqual(['paste-buffer', 'send-keys']);
      expect(h.pane.pasted.find((text) => text.startsWith('%10:'))).toContain(
        '[Assignment delivery failed]',
      );
      expect(h.outcomes.filter((e) => e.agentId === 'assigner').map((e) => e.status)).toEqual([
        'failed',
        'delivered',
      ]);
    });

    it.each(['active', 'offline'] as const)(
      'routes a later blocked assignment once to its own %s assigner',
      async (state) => {
        interrupted();
        const first = await h.pool.enqueue('assigner', secret, {
          deferWhileHumanTyping: true,
          deliveryMode: 'immediate',
        });
        expect(first.status).toBe('failed');
        const original = { ...h.pool.getMessageById(first.logEntryId!) };
        if (state === 'offline') h.active.delete('other');
        await assign();
        await h.pool.enqueue('assigner', secret, {
          source: 'mcp.project',
          senderAgentId: 'other',
          failureDisclosure: 'project-safe',
        });
        await expect(h.pool.flushNow('assigner')).resolves.toMatchObject({
          success: false,
          reason: 'DELIVERY_FAILED',
        });
        const [blocked] = h.pool.getMessageLog({ source: 'epic.created' });
        expect(blocked).toMatchObject({ status: 'failed', failureCode: 'tmux_error' });
        expect(h.pool.getMessageById(first.logEntryId!)).toEqual(original);
        expect(workerWrites()).toEqual(['paste-buffer']);
        expect(h.notices()).toHaveLength(state === 'active' ? 1 : 0);
        if (state === 'active') {
          expect(h.notices()[0].text).toContain(blocked.id);
          expect(h.notices()[0].text).toMatch(/no input.*earlier input/i);
          expect(h.pane.pasted).toHaveLength(2);
        }
        expect(h.outcomes.filter((e) => e.id === first.logEntryId)).toHaveLength(1);
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(secret);
      },
    );

    it('blocks resumed work and a separate automatic send until same-pane human recovery', async () => {
      h.prompt.recordPromptText('assigner');
      await h.pool.enqueue('assigner', 'first', { deferWhileHumanTyping: true });
      const preparation = gate();
      h.provider.getRuntimePromptBehaviorForAgent.mockImplementationOnce(async () => {
        await preparation.wait;
        return { postPasteDelayMs: 0 };
      });
      interrupted();
      await release('assigner');
      const later = await h.pool.enqueue('assigner', 'timer', {
        deliveryMode: 'on_idle',
        deferWhileHumanTyping: true,
      });
      preparation.open();
      await jest.advanceTimersByTimeAsync(3000);
      expect(h.pool.getMessageById(later.logEntryId!)?.status).toBe('failed');
      const send = () =>
        h.pool.enqueue('assigner', 'next', { deliveryMode: 'immediate', preKeys: ['Escape'] });
      await expect(send()).resolves.toMatchObject({ status: 'failed' });
      h.pane.assignerPane = '%43';
      await expect(send()).resolves.toMatchObject({ status: 'delivered' });
      h.pane.assignerPane = '%10';
      await expect(send()).resolves.toMatchObject({ status: 'failed' });
      expect(workerWrites()).toEqual(['paste-buffer']);
      await h.terminal.sendControl(
        { name: 'assigner' },
        ['Enter'],
        h.registry.get('session-assigner')!.disposedSignal,
      );
      await expect(send()).resolves.toMatchObject({ status: 'delivered' });
      expect(workerWrites()).toEqual([
        'paste-buffer',
        'send-keys',
        'send-keys',
        'paste-buffer',
        'send-keys',
      ]);
    });

    it('blocks generic peer input and command pre-keys after a refused submit', async () => {
      interrupted();
      await h.pool.enqueue('assigner', 'first', {
        deferWhileHumanTyping: true,
        deliveryMode: 'immediate',
      });
      await expect(
        h.pool.enqueue('assigner', 'command', {
          commandGuard: { sessionId: 'session-assigner' },
          preKeys: ['Escape'],
        }),
      ).resolves.toMatchObject({ status: 'failed' });
      h.pane.onRead = (agent) => (agent === 'worker' ? 'shell' : undefined);
      await direct('assigner');
      const work = h.pool.flushNow('worker');
      await jest.advanceTimersByTimeAsync(1000);
      await work;
      expect(workerWrites()).toEqual(['paste-buffer']);
    });
  });

  function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open };
  }

  function stallSenderLookup() {
    const lookup = gate();
    const started = gate();
    jest.spyOn(h.sessions, 'listActiveSessions').mockImplementationOnce(async () => {
      started.open();
      await lookup.wait;
      return [...h.active.values()];
    });
    return { started: started.wait, resume: lookup.open };
  }

  function stopWorker(crash = false) {
    h.registry.dispose('session-worker');
    return crash
      ? h.pool.handleSessionCrashed({ sessionId: 'session-worker', sessionName: 'worker' })
      : h.pool.handleSessionStopped({
          sessionId: 'session-worker',
          source: 'subscriber',
          reason: 'user-requested',
        });
  }

  const direct = (senderAgentId: string) =>
    h.pool.enqueue('worker', 'direct', { deferWhileHumanTyping: true, senderAgentId });

  it.each([
    ['stop', false],
    ['crash', true],
  ] as const)(
    'settles the worker once before a slow sender lookup and %s',
    async (kind, alsoDirect) => {
      h.prompt.recordPromptText('worker');
      h.prompt.recordPromptText('assigner');
      await h.created();
      await direct('other');
      if (alsoDirect) await direct('assigner');
      const lookup = stallSenderLookup();
      await release('worker');
      await lookup.started;
      const first = h.outcomes.filter((entry) => entry.agentId === 'worker');
      const stillQueued = h.pool.getPoolDetails().some((lane) => lane.agentId === 'worker');
      let finished = false;
      const stopped = stopWorker(kind === 'crash').then(() => {
        finished = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      const stoppedBeforeResume = finished;
      lookup.resume();
      await jest.advanceTimersByTimeAsync(1000);
      await stopped;
      expect(stillQueued).toBe(false);
      expect(stoppedBeforeResume).toBe(true);
      expect(first).toHaveLength(alsoDirect ? 3 : 2);
      expect(h.outcomes).toEqual(first);
      expect(first[0].batchId).toEqual(expect.any(String));
      for (const entry of first) {
        expect(h.pool.getMessageById(entry.id)).toMatchObject({
          status: 'failed',
          failureCode: 'shell_foreground',
          batchId: first[0].batchId,
        });
      }
      expect(h.pane.pasted).toEqual([expect.stringMatching(/^%12:.*Delivery Failed/)]);
      expect(h.notices()).toEqual([expect.objectContaining({ status: 'queued' })]);
      await release('assigner');
      expect(h.pane.pasted).toHaveLength(2);
      expect(h.pane.pasted[1]).toMatch(/^%10:.*Assignment delivery failed/);
      expect(h.notices()).toEqual([expect.objectContaining({ status: 'delivered' })]);
    },
  );

  it.each(['shell', 'disabled', 'stale', 'delivered', 'unconfirmed', 'post-write'] as const)(
    'preserves a %s outcome when detachment queues during publication before locked removal',
    async (outcome) => {
      h.prompt.recordPromptText('worker');
      const original = await h.pool.enqueue('worker', 'claimed', { deferWhileHumanTyping: true });
      const preparation = gate();
      h.provider.getRuntimePromptBehaviorForAgent.mockImplementationOnce(async () => {
        await preparation.wait;
        return { postPasteDelayMs: 0 };
      });
      h.pane.hideEcho = outcome === 'unconfirmed';
      h.pane.onRead = (_, n) =>
        outcome === 'shell' ? 'shell' : outcome === 'post-write' && n === 3 ? 'failed' : undefined;
      await release('worker');
      const late = await h.pool.enqueue('worker', 'later', {
        deliveryMode: 'on_idle',
        deferWhileHumanTyping: true,
      });
      let stopped: Promise<void> | undefined;
      h.onOutcome.mockImplementationOnce(() => {
        stopped = stopWorker();
      });
      if (outcome === 'disabled') h.pool.advanceDisableFence('worker');
      if (outcome === 'stale') h.registry.dispose('session-worker');
      preparation.open();
      await jest.advanceTimersByTimeAsync(6000);
      await stopped;
      const status = outcome === 'delivered' || outcome === 'unconfirmed' ? outcome : 'failed';
      expect(h.outcomes.map((entry) => [entry.id, entry.status])).toEqual([
        [original.logEntryId, status],
        [late.logEntryId, 'failed'],
      ]);
      expect(h.pool.getMessageById(original.logEntryId!)).toEqual(h.outcomes[0]);
      expect(h.pool.getMessageById(late.logEntryId!)).toMatchObject({
        failureCode: 'no_active_session',
      });
      if (outcome === 'shell') expect(h.outcomes[0].failureCode).toBe('shell_foreground');
      if (outcome === 'disabled') expect(h.outcomes[0].error).toBe('AGENT_DISABLED');
      if (outcome === 'post-write') expect(h.outcomes[0].failureCode).toBe('tmux_error');
      expect(h.pool.getPoolDetails()).toEqual([]);
    },
  );

  it('gives detachment sole ownership before refusal and never sends an unguarded assigner notice', async () => {
    h.prompt.recordPromptText('worker');
    h.prompt.recordPromptText('assigner');
    await h.created();
    await direct('assigner');
    await direct('other');
    const preparation = gate();
    h.provider.getRuntimePromptBehaviorForAgent.mockImplementationOnce(async () => {
      await preparation.wait;
      return { postPasteDelayMs: 0 };
    });
    await release('worker');
    const stopped = stopWorker();
    await jest.advanceTimersByTimeAsync(1000);
    await stopped;
    preparation.open();
    await jest.advanceTimersByTimeAsync(500);
    expect(h.outcomes.map((entry) => entry.failureCode)).toEqual(
      Array(3).fill('no_active_session'),
    );
    expect(h.pane.pasted).toEqual([expect.stringMatching(/^%12:.*Delivery Failed/)]);
    expect(h.notices()).toEqual([]);
  });

  it.each(['ordinary', 'size-triggered', 'missing'] as const)(
    'releases the recipient lock before %s sender delivery',
    async (mode) => {
      if (mode === 'size-triggered') h.config.maxMessages = 1;
      const lookup = stallSenderLookup();
      const sent = direct('other');
      const work =
        mode === 'size-triggered'
          ? sent
          : sent.then(() => {
              if (mode === 'missing') h.registry.dispose('session-worker');
              return h.pool.flushNow('worker');
            });
      await lookup.started;
      let available = false;
      const next = h.coordinator.withAgentLock('worker', async () => {
        available = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      const unlocked = available;
      lookup.resume();
      await jest.advanceTimersByTimeAsync(500);
      await Promise.all([next, work]);
      expect(unlocked).toBe(true);
      expect(h.outcomes).toHaveLength(1);
      expect(h.pane.pasted).toHaveLength(1);
    },
  );

  it('keeps strict batch disclosure for sender failures after the assigner is filtered out', async () => {
    await h.created();
    await h.pool.enqueue('worker', secret, {
      senderAgentId: 'assigner',
      failureDisclosure: 'project-safe',
    });
    await direct('other');
    jest.spyOn(h.sessions, 'listActiveSessions').mockRejectedValueOnce(new Error(secret));
    await expect(h.pool.flushNow('worker')).resolves.toMatchObject({
      success: false,
      reason: 'DELIVERY_FAILED',
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ senderAgentId: 'other', error: 'DELIVERY_FAILED' }),
      expect.any(String),
    );
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(secret);
    expect(h.notices()).toHaveLength(1);
  });

  it('bounds a stalled generic lookup at shutdown and prevents late input', async () => {
    await direct('other');
    const lookup = stallSenderLookup();
    const work = h.pool.flushNow('worker');
    await lookup.started;
    let closed = false;
    const closing = h.pool.onModuleDestroy().then(() => {
      closed = true;
    });
    await jest.advanceTimersByTimeAsync(4999);
    const waited = !closed;
    await jest.advanceTimersByTimeAsync(1);
    await closing;
    lookup.resume();
    await jest.advanceTimersByTimeAsync(500);
    await work;
    expect(h.pane.pasted).toEqual([]);
    expect(waited).toBe(true);
    expect(h.outcomes).toHaveLength(1);
  });

  it('fences the generic sender at the last foreground read if shutdown wins', async () => {
    await direct('other');
    let closing: Promise<void> | undefined;
    h.pane.onRead = (agent, n) => {
      if (agent === 'worker') return 'shell';
      if (n === 2) closing = h.pool.onModuleDestroy();
      return undefined;
    };
    const failure = h.pool.flushNow('worker');
    await jest.advanceTimersByTimeAsync(500);
    await failure;
    await closing;
    expect(h.pane.reads.get('other')).toBe(2);
    expect(h.pane.pasted).toEqual([]);
    expect(h.outcomes).toHaveLength(1);
  });

  it.each(['generic', 'protected'])(
    'does not start a later %s peer write when shutdown begins after paste',
    async (path) => {
      if (path === 'protected') await h.created();
      else await direct('other');
      let closing: Promise<void> | undefined;
      h.pane.onRead = (agent, n) => {
        if (agent === 'worker') return 'shell';
        if (n === 3) closing = h.pool.onModuleDestroy();
        return undefined;
      };
      const work = h.pool.flushNow('worker');
      await jest.advanceTimersByTimeAsync(500);
      await work;
      await closing;
      expect(h.pane.pasted).toHaveLength(1);
      expect(h.pane.calls.filter((call) => call.argv[1] === 'send-keys')).toHaveLength(0);
      expect(h.outcomes.filter((entry) => entry.agentId === 'worker')).toEqual([
        expect.objectContaining({ failureCode: 'shell_foreground' }),
      ]);
    },
  );

  it('discloses only the safe reason to a remaining generic sender', async () => {
    await h.created();
    await h.pool.enqueue('worker', secret, {
      senderAgentId: 'assigner',
      failureDisclosure: 'project-safe',
    });
    await direct('other');
    const work = h.pool.flushNow('worker');
    await jest.advanceTimersByTimeAsync(500);
    await work;
    expect(h.pane.pasted.filter((text) => text.includes('[Delivery Failed]'))).toEqual([
      expect.stringMatching(/^%12:.*DELIVERY_FAILED/),
    ]);
    expect(h.pane.pasted).toHaveLength(2);
    expect(h.pane.pasted.join('')).not.toContain(secret);
    expect(h.notices()).toHaveLength(1);
  });

  it('settles reciprocal assignment failures without nesting agent locks', async () => {
    await h.created(['worker'], 'other');
    await h.created(['other'], 'worker');
    h.pane.onRead = (_, n) => (n === 1 ? 'shell' : undefined);
    const work = h.pool.flushAll();
    await jest.advanceTimersByTimeAsync(500);
    await work;
    expect(
      h
        .notices()
        .map((n) => n.agentId)
        .sort(),
    ).toEqual(['other', 'worker']);
    expect(h.pane.pasted).toHaveLength(2);
  });

  it('never retries or recursively reports a failed notice', async () => {
    h.pane.onRead = (agent) => (agent === 'worker' ? 'shell' : 'timeout');
    await h.created();
    await expect(h.pool.flushNow('worker')).resolves.toMatchObject({
      success: false,
      reason: expect.stringContaining('shell'),
    });
    expect(h.notices()).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(h.pane.reads.get('assigner')).toBe(1);
    expect(h.pane.pasted).toEqual([]);
  });

  it('keeps the strict shared disclosure and avoids a direct second notice to the assigner', async () => {
    await h.created();
    await h.pool.enqueue('worker', secret, {
      source: 'mcp.project',
      senderAgentId: 'assigner',
      failureDisclosure: 'project-safe',
    });
    await expect(h.pool.flushNow('worker')).resolves.toMatchObject({
      success: false,
      reason: 'DELIVERY_FAILED',
    });
    expect(h.pool.getMessageLog({ source: 'mcp.project' })[0].failureCode).toBe(
      'project_delivery_failed',
    );
    expect(h.notices()).toHaveLength(1);
    expect(h.pane.pasted).toEqual(['%10:\x1b[200~' + h.notices()[0].text + '\x1b[201~']);
  });
});
