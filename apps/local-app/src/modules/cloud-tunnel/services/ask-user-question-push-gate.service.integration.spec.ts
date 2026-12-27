import { createTestDatabase } from '../../../common/test/test-database.helper';
// Backend integration: real SQLite is the cheapest reliable proof of this persisted contract.
import { randomUUID } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { QuestionsService } from '../../questions/questions.service';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../../storage/db/schema';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import Database from 'better-sqlite3';
import { type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { AskUserQuestionPushGateService } from './ask-user-question-push-gate.service';
import { NATIVE_PUSH_GRACE_MS } from './native-push-gate';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { EgressQueueService } from '../../cloud/services/egress-queue.service';
import { EventMapperService } from '../../cloud/services/event-mapper.service';
import { ProjectEgressConfigService } from '../../cloud/services/project-egress-config.service';
import { TunnelClientService } from './tunnel-client.service';
import type { ClaudeHooksAskUserQuestionPendingEventPayload } from '../../events/catalog/claude.hooks.ask_user_question.pending';
import type { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
const DEFAULT_ENABLED_KEY = 'cloud.egress.newProjectsDefaultEnabled';
const DEFAULT_PROJECT_ID = '11111111-1111-1111-1111-111111111111';
const TS = '2026-07-31T00:00:00.000Z';

function makePayload(
  overrides: Partial<ClaudeHooksAskUserQuestionPendingEventPayload> = {},
): ClaudeHooksAskUserQuestionPendingEventPayload {
  return {
    projectId: DEFAULT_PROJECT_ID,
    agentId: '22222222-2222-2222-2222-222222222222',
    sessionId: '33333333-3333-3333-3333-333333333333',
    claudeSessionId: 'claude-sess-1',
    toolUseId: 'tool-use-1',
    questions: [
      {
        question: 'Pick one',
        header: 'Choice',
        multiSelect: false,
        options: [{ label: 'A', description: '' }],
      },
    ],
    createdAt: 1,
    expiresAt: 2,
    ...overrides,
  };
}

describe('AskUserQuestionPushGateService', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let gate: AskUserQuestionPushGateService;
  let cloudSession: { getStatus: jest.Mock };
  let egressQueue: EgressQueueService;
  let enqueue: jest.SpiedFunction<EgressQueueService['enqueue']>;
  let store: PendingAskUserQuestionService;
  let questions: QuestionsService;
  let devices: E2eeDeviceStoreService;
  let grants: PairedDeviceWorkspaceAccessService;
  const sessionId = makePayload().sessionId!;
  const agentId = makePayload().agentId!;
  const projectId = DEFAULT_PROJECT_ID;
  const scope = { projectId, agentId, trackId: null };
  const lookup = jest.fn(async () => ({
    workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
    name: 'Project',
  }));
  const route = 'r'.repeat(43);
  const bind = (kid = 'new', native = true, routingKid = route) => {
    devices.add({ kid, publicKeyB64: Buffer.alloc(32, kid.length).toString('base64') });
    devices.setNotificationRoutingKid(kid, routingKid, native);
  };
  const permission = (id: string | null, uncertain = false) => {
    const { requestId } = store.requestPermission({
      sessionId,
      subagent: id ? { id, type: 'Worker' } : null,
      tool: 'Tool',
    })!;
    expect(store.openPermission(sessionId, requestId, uncertain)).toBe(true);
    return requestId;
  };
  const read = async (id: string) => {
    const item = await questions.get(projectId, id, 'User');
    questions.markRead(item, 'web');
    return item;
  };
  let projectConfig: ProjectEgressConfigService;
  let tunnelClient: { querySseLiveness: jest.Mock; getInstanceId: jest.Mock };
  let workspaceMode: { getSnapshot: jest.Mock };
  const eventMapper = new EventMapperService();

  beforeEach(() => {
    jest.useFakeTimers();
    ({ sqlite, db } = createTestDatabase());
    upsertSetting(DEFAULT_ENABLED_KEY, true);
    insertProject(DEFAULT_PROJECT_ID, '/tmp/default-project');

    cloudSession = {
      getStatus: jest.fn().mockReturnValue({ connected: true, userId: 'user-1' }),
    };
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}'));
    egressQueue = new EgressQueueService(
      { ...cloudSession, getAccessToken: () => 'fake' } as never,
      {} as never,
      {} as never,
    );
    enqueue = jest.spyOn(egressQueue, 'enqueue');
    devices = new E2eeDeviceStoreService(db);
    grants = new PairedDeviceWorkspaceAccessService(db, devices, new EventEmitter2());
    const recipients = new NotificationRecipientResolverService(
      { getProject: lookup } as never,
      devices,
      grants,
    );
    store = new PendingAskUserQuestionService({ getSessionProjectScope: () => scope } as never);
    const terminals = new TerminalSessionRegistry();
    terminals.create(sessionId, 'pane');
    questions = new QuestionsService(
      {
        getProject: lookup,
        getAgentSync: () => ({ ...scope, id: agentId, name: 'Agent' }),
        listAgentsSync: () => ({ items: [] }),
      } as never,
      new ProjectWriteGate(),
      {
        getActiveSessionForAgent: () => ({
          id: sessionId,
          agentId,
          status: 'running',
          startedAt: TS,
          tmuxSessionId: 'pane',
        }),
      } as never,
      terminals,
      store,
      { send: async () => 'uncertain' } as never,
      new ProjectChangeJournal(),
      new QuestionAnswerService(store),
    );
    projectConfig = new ProjectEgressConfigService(db);
    tunnelClient = {
      querySseLiveness: jest.fn().mockResolvedValue({ live: false, lastSeenAt: null }),
      getInstanceId: jest.fn().mockReturnValue('inst-1'),
    };
    workspaceMode = {
      getSnapshot: jest
        .fn()
        .mockResolvedValue({ multiWorkspaceMode: false, failClosedPending: false }),
    };

    gate = new AskUserQuestionPushGateService(
      cloudSession as unknown as CloudSessionManagerService,
      egressQueue,
      eventMapper,
      projectConfig,
      tunnelClient as unknown as TunnelClientService,
      workspaceMode as unknown as WorkspaceModeCoordinatorService,
      store,
      questions,
      recipients,
    );
  });

  afterEach(() => {
    gate.onModuleDestroy();
    egressQueue.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
    sqlite.close();
  });

  function insertProject(id: string, rootPath: string): void {
    sqlite
      .prepare(
        `INSERT INTO projects
         (id, name, root_path, is_template, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
      .run(id, id, rootPath, TS, TS);
  }

  function upsertSetting(key: string, value: unknown): void {
    sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), key, JSON.stringify(value), TS, TS);
  }

  async function fireAndSettle(payload = makePayload()) {
    store.set({ ...payload, sessionId });
    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);
  }

  it('SUPPRESSES the native push when SSE is live (foreground)', async () => {
    tunnelClient.querySseLiveness.mockResolvedValue({ live: true, lastSeenAt: Date.now() });

    await fireAndSettle();

    expect(tunnelClient.querySseLiveness).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('ALLOWS a new implicitly enabled project through the unchanged liveness flow', async () => {
    tunnelClient.querySseLiveness.mockResolvedValue({ live: false, lastSeenAt: null });

    await fireAndSettle();

    expect(enqueue).toHaveBeenCalledTimes(1);
    const payload = enqueue.mock.calls[0][0];
    expect(payload.sourceEventType).toBe('claude.hooks.ask_user_question.pending');
    // Stable, question-scoped idempotency key.
    expect(payload.sourceEventId).toBe('auq.pending:tool-use-1');
    // Identifiers only — NEVER the question content.
    expect(payload.payload).toMatchObject({
      sessionId: '33333333-3333-3333-3333-333333333333',
      toolUseId: 'tool-use-1',
      instanceId: 'inst-1',
    });
    expect(payload.payload.questions).toBeUndefined();
  });

  it('emits only a content-free account notice in multi-workspace mode', async () => {
    workspaceMode.getSnapshot.mockResolvedValue({
      multiWorkspaceMode: true,
      failClosedPending: false,
    });

    await fireAndSettle();

    expect(tunnelClient.querySseLiveness).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const ingest = enqueue.mock.calls[0][0];
    expect(ingest).toMatchObject({
      sourceEventId: 'auq.pending:tool-use-1',
      projectId: null,
      payload: { accountLevel: true },
    });
    expect(JSON.stringify(ingest.payload)).not.toMatch(
      /project|workspace|agent|session|tool|thread|question|deep.?link/i,
    );
  });

  it('switches to the generic notice when mode changes during the liveness query', async () => {
    workspaceMode.getSnapshot
      .mockResolvedValueOnce({ multiWorkspaceMode: false, failClosedPending: false })
      .mockResolvedValue({ multiWorkspaceMode: true, failClosedPending: false });

    await fireAndSettle();

    expect(tunnelClient.querySseLiveness).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].payload).toEqual({ accountLevel: true });
  });

  it('does not query or enqueue before the grace window elapses', async () => {
    store.set({ ...makePayload(), sessionId });
    jest.advanceTimersByTime(NATIVE_PUSH_GRACE_MS - 1);
    await Promise.resolve();

    expect(tunnelClient.querySseLiveness).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('skips entirely when the cloud session is disconnected', async () => {
    cloudSession.getStatus.mockReturnValue({ connected: false });
    await fireAndSettle();
    expect(tunnelClient.querySseLiveness).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('skips a current project with an explicit disabled override', async () => {
    projectConfig.setEnabled(DEFAULT_PROJECT_ID, false);

    store.set({ ...makePayload(), sessionId });

    expect(tunnelClient.querySseLiveness).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('delivers native push (fail-open) when the liveness query throws', async () => {
    tunnelClient.querySseLiveness.mockRejectedValue(new Error('tunnel gone'));
    await fireAndSettle();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(['installed', 'marked', 'both'])(
    'keeps one account event for Claude with %s devices',
    async (phones) => {
      if (phones !== 'installed') bind();
      if (phones !== 'marked') bind('older', false, 'o'.repeat(43));
      const entry = store.set({ ...makePayload(), sessionId })!;
      await fireAndSettle();
      expect(enqueue).toHaveBeenCalledTimes(1);
      const [event] = enqueue.mock.calls[0];
      expect(event).not.toHaveProperty('recipientDeviceKids');
      expect(event.occurredAt).toBe(new Date(entry.createdAt).toISOString());
    },
  );

  it.each([true, false])(
    'targets only marked phones with workspace access (generic %s)',
    async (generic) => {
      workspaceMode.getSnapshot.mockResolvedValue({ multiWorkspaceMode: generic });
      bind();
      bind('older', false, 'o'.repeat(43));
      bind('excluded', true, 'x'.repeat(43));
      sqlite
        .prepare(
          "INSERT INTO project_workspaces(id,name,is_default,position,created_at,updated_at) VALUES ('other','Other',0,1,?,?)",
        )
        .run(TS, TS);
      await grants.updateAccess('excluded', ['other']);
      const id = permission(null);
      const started = Date.now();
      store.requestPermission({ sessionId, tool: 'Another', subagent: null });
      await jest.advanceTimersByTimeAsync(29_999);
      expect(enqueue).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][0]).toMatchObject({
        occurredAt: new Date(started).toISOString(),
        recipientDeviceKids: [route],
        sourceEventId: 'auq.pending:' + id,
        payload: generic
          ? { accountLevel: true }
          : { toolUseId: id, sessionId, agentId, projectId },
      });
    },
  );

  it.each(['read', 'end', 'neither'])(
    'chooses the oldest confirmed unread Claude permission after %s',
    async (change) => {
      bind();
      const first = permission('first');
      await jest.advanceTimersByTimeAsync(10);
      const second = permission(null);
      permission('third');
      await jest.advanceTimersByTimeAsync(10);
      if (change === 'read') await read(first);
      if (change === 'end') store.endSubagentPermission(sessionId, 'first');
      await jest.advanceTimersByTimeAsync(30_000);
      expect(enqueue.mock.calls.map(([event]) => event.payload.toolUseId)).toEqual([
        change === 'neither' ? first : second,
      ]);
    },
  );

  // One rule for every way in which the older prompt can end its turn without an alert.
  describe.each([10_000, 35_000])('with a second Claude permission after %i ms', (gap) => {
    const ask = (id: string) =>
      store.requestPermission({ sessionId, subagent: { id, type: 'Worker' }, tool: 'Tool' })!
        .requestId;
    let isReadable: boolean;
    beforeEach(() => (isReadable = true));
    /** What the watcher reports after it read the state of Claude. */
    const reading = () => {
      if (isReadable) store.confirmPermissions(sessionId, performance.now());
      for (const { requestId } of store.listPermissionRequests(sessionId))
        store.openPermission(sessionId, requestId, !isReadable);
      store.markPermissions(sessionId, !isReadable);
    };
    /** Both prompts wait, and at 37 s the reason ends. */
    async function run(reasonEnds: () => void) {
      const first = ask('first');
      await jest.advanceTimersByTimeAsync(1000);
      reading();
      await jest.advanceTimersByTimeAsync(gap - 1000);
      const second = ask('second');
      await jest.advanceTimersByTimeAsync(1000);
      reading();
      await jest.advanceTimersByTimeAsync(37_000 - gap - 1000);
      reasonEnds();
      await jest.advanceTimersByTimeAsync(40_000);
      expect(store.confirmedPermissions(sessionId)).toEqual([first, second]);
      return { first, second, sent: enqueue.mock.calls.map(([event]) => event.payload.toolUseId) };
    }

    it.each<[string, () => () => void]>([
      [
        'the app was open',
        () => {
          tunnelClient.querySseLiveness.mockResolvedValue({ live: true });
          return () => tunnelClient.querySseLiveness.mockResolvedValue({ live: false });
        },
      ],
      [
        'no phone was bound',
        () => {
          devices.revoke('new');
          return () => bind();
        },
      ],
      [
        'the lookup of the devices failed',
        () => {
          lookup.mockRejectedValue(new Error('locked'));
          return () =>
            lookup.mockResolvedValue({ workspaceId: DEFAULT_PROJECT_WORKSPACE_ID, name: 'P' });
        },
      ],
      [
        'Claude was unreadable',
        () => {
          isReadable = false;
          return () => {
            isReadable = true;
            reading();
          };
        },
      ],
    ])('sends one alert for it, because at the turn of the first %s', async (_reason, begin) => {
      bind();
      const { second, sent } = await run(begin());
      expect(sent).toEqual([second]);
    });

    it('sends none for it after an alert for the first', async () => {
      bind();
      const { first, sent } = await run(() => undefined);
      expect(sent).toEqual([first]);
    });

    it('sends none while the app stays open', async () => {
      bind();
      tunnelClient.querySseLiveness.mockResolvedValue({ live: true });
      expect((await run(() => undefined)).sent).toEqual([]);
    });
  });

  it('sends the alert when the cloud connects after the start of the first permission', async () => {
    bind();
    cloudSession.getStatus.mockReturnValue({ connected: false });
    permission('first');
    cloudSession.getStatus.mockReturnValue({ connected: true, userId: 'user-1' });
    await jest.advanceTimersByTimeAsync(5000);
    const second = permission('second');
    await jest.advanceTimersByTimeAsync(31_000);
    expect(enqueue.mock.calls.map(([event]) => event.payload.toolUseId)).toEqual([second]);
  });

  it('sends the next alert when the queue dropped the first one before any attempt', async () => {
    bind();
    const status = { connected: true, userId: 'user-1' };
    jest.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 503 }));
    egressQueue.enqueue({ sourceEventId: 'other', forwardingUserId: status.userId } as never);
    const first = permission('first');
    await jest.advanceTimersByTimeAsync(30_050);
    expect(enqueue.mock.calls.map(([event]) => event.sourceEventId)).toEqual([
      'other',
      'auq.pending:' + first,
    ]);
    store.markPermissions(sessionId, true);
    jest.mocked(global.fetch).mockImplementation(async () => new Response('{}'));
    await jest.advanceTimersByTimeAsync(40_000);
    expect(egressQueue.length).toBe(0);
    const second = permission('second');
    store.confirmPermissions(sessionId, performance.now());
    expect(store.confirmedPermissions(sessionId)).toEqual([first, second]);
    await jest.advanceTimersByTimeAsync(31_000);
    expect(enqueue.mock.calls.at(-1)?.[0].payload.toolUseId).toBe(second);
    expect(enqueue).toHaveBeenCalledTimes(3);
  });

  it('sends one alert when two decisions overlap', async () => {
    bind();
    const both = [permission('first'), permission('second')];
    const answers: Array<(value: { live: boolean }) => void> = [];
    tunnelClient.querySseLiveness.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    await jest.advanceTimersByTimeAsync(31_000);
    expect(answers).toHaveLength(2);
    answers[1]({ live: false });
    answers[0]({ live: false });
    await jest.advanceTimersByTimeAsync(100);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(both).toContain(enqueue.mock.calls[0][0].payload.toolUseId);
  });

  it.each(['unknown', 'released', 'unmarked', 'uncertain', 'agent'])(
    'sends nothing for %s',
    async (reason) => {
      if (reason !== 'unmarked') bind();
      else bind('old', false);
      if (reason === 'agent')
        await questions.ask(
          { ...scope, sessionId, startedAt: TS },
          { requestKey: 'ask', text: 'Question' },
        );
      else permission(null, reason === 'unknown');
      if (reason === 'released')
        expect(store.releasePermissions(sessionId, store.permissionMarks(sessionId))).toBe(true);
      if (reason === 'uncertain') store.markPermissions(sessionId, true);
      await jest.advanceTimersByTimeAsync(31_000);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  const discover = (provider: string, call: string | null, createdAt: number, ended?: string) =>
    store.reconcileLog(
      sessionId,
      provider,
      'conversation',
      [
        {
          id: JSON.stringify(['child', 3, call]),
          createdAt,
          kind: 'question',
          question: { parts: [] },
          subagent: { id: 'child', type: 'Task' },
        },
      ],
      new Map(ended ? [[ended, null]] : []),
    );

  // Without a source time the reader uses the time of the discovery.
  it.each(
    ['opencode', 'antigravity', 'copilot', 'codex', 'devin'].flatMap((provider) =>
      [true, false].map((hasTime) => ({ provider, hasTime })),
    ),
  )(
    'keeps the $provider key through rediscovery, source time $hasTime',
    async ({ provider, hasTime }) => {
      bind();
      const createdAt = Date.now() - 40_000;
      const open = () => discover(provider, 'call', hasTime ? createdAt : Date.now());
      open();
      const [first] = store.getOpenEntries(sessionId);
      // A later reading of the same prompt never starts it again.
      await jest.advanceTimersByTimeAsync(1000);
      open();
      await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 100);
      expect(enqueue).toHaveBeenCalledTimes(1);
      store.clearBySession(sessionId);
      open();
      const [next] = store.getOpenEntries(sessionId);
      expect(next.requestId).not.toBe(first.requestId);
      const row = await questions.get(projectId, next.requestId, 'User');
      await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 100);
      expect(enqueue).toHaveBeenCalledTimes(2);
      const [event] = enqueue.mock.calls[0];
      const [repeat] = enqueue.mock.calls[1];
      // The push service refuses the same key with another time, so it never alerts twice.
      expect(repeat).toEqual({ ...event, occurredAt: repeat.occurredAt });
      expect(repeat.occurredAt === event.occurredAt).toBe(hasTime);
      if (hasTime) expect(event.occurredAt).toBe(new Date(createdAt).toISOString());
      expect(event.payload.toolUseId).toBe(row.toolUseId);
      expect(event.sourceEventId).toMatch(/^auq\.pending:[0-9a-f]{64}$/);
    },
  );

  it('alerts opted-in phones for a repeated Devin question and a permission', async () => {
    bind();
    bind('older', false, 'o'.repeat(43));
    for (const n of [0, 1]) {
      const previous = store.getLogEntries(sessionId)[0];
      store.reconcileLog(
        sessionId,
        'devin',
        'one-colour',
        [
          {
            id: JSON.stringify(['call', n]),
            createdAt: Date.now(),
            subagent: null,
            kind: 'question',
            question: { parts: [] },
          },
        ],
        new Map(previous ? [[previous.requestId, null]] : []),
      );
      await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 1);
    }
    const { requestId } = store.requestPermission({
      sessionId,
      provider: 'devin',
      subagent: null,
      tool: 'exec',
    })!;
    store.openPermission(sessionId, requestId);
    await jest.advanceTimersByTimeAsync(30001);
    expect(enqueue).toHaveBeenCalledTimes(3);
    const events = enqueue.mock.calls.map(([event]) => event);
    expect(new Set(events.map((event) => event.sourceEventId)).size).toBe(3);
    for (const event of events) expect(event.recipientDeviceKids).toEqual([route]);
  });

  // Real captures of Antigravity 1.6.4: after /rewind a new prompt has the old step number.
  it('alerts for a new prompt that reuses a step number, and once for a late call ID', async () => {
    bind();
    discover('antigravity', 'first', Date.now());
    const [first] = store.getOpenEntries(sessionId);
    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 100);
    discover('antigravity', null, Date.now(), first.requestId);
    const [unnamed] = store.getOpenEntries(sessionId);
    await jest.advanceTimersByTimeAsync(1000);
    discover('antigravity', 'second', Date.now(), unnamed.requestId);
    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 100);
    expect(enqueue).toHaveBeenCalledTimes(2);
    const [a, b] = enqueue.mock.calls.map(([event]) => event.sourceEventId);
    expect(a).not.toBe(b);
  });

  it.each(
    ['grace', 'workspace', 'liveness', 'retry'].flatMap((stage) =>
      ['read', 'answered', 'replaced', 'escape', 'claim'].map((end) => ({ stage, end })),
    ),
  )('drops Claude after $end during $stage', async ({ stage, end }) => {
    const entry = store.set({ ...makePayload(), sessionId })!;
    const endPrompt = async () => {
      if (end === 'read') await read(entry.requestId);
      else if (end === 'replaced') store.set({ ...makePayload(), sessionId, toolUseId: 'other' });
      else if (end === 'claim') {
        const binding = questions.nativeBinding(entry)!;
        await questions.replyToAskQuestion(
          {
            ...binding,
            projectId,
            sessionId,
            toolUseId: entry.toolUseId,
            reply: { action: 'skip' },
          },
          agentId,
          async () => undefined,
        );
      } else
        store.clearByToolUseId(
          sessionId,
          entry.toolUseId,
          end === 'escape' ? 'turn_ended' : 'answered',
        );
    };
    if (stage === 'grace') {
      await jest.advanceTimersByTimeAsync(500);
      await endPrompt();
    }
    if (stage === 'workspace')
      workspaceMode.getSnapshot.mockImplementationOnce(async () => {
        await endPrompt();
        return { multiWorkspaceMode: true };
      });
    if (stage === 'liveness')
      tunnelClient.querySseLiveness.mockImplementationOnce(async () => {
        await endPrompt();
        return { live: false };
      });
    if (stage === 'retry') {
      jest.mocked(global.fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }));
      await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS + 200);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await endPrompt();
      await jest.advanceTimersByTimeAsync(2000);
      expect(egressQueue.length).toBe(0);
    } else {
      await jest.advanceTimersByTimeAsync(
        NATIVE_PUSH_GRACE_MS + 200 - (stage === 'grace' ? 500 : 0),
      );
    }
    expect(global.fetch).toHaveBeenCalledTimes(stage === 'retry' ? 1 : 0);
  });

  it('rechecks release during recipient lookup before the generic notice', async () => {
    bind();
    permission(null);
    workspaceMode.getSnapshot.mockResolvedValue({ multiWorkspaceMode: true });
    lookup.mockImplementationOnce(async () => {
      store.releasePermissions(sessionId, store.permissionMarks(sessionId));
      return { workspaceId: DEFAULT_PROJECT_WORKSPACE_ID, name: 'Project' };
    });
    await jest.advanceTimersByTimeAsync(31_000);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('clears pending timers on destroy without firing', async () => {
    store.set({ ...makePayload(), sessionId });
    gate.onModuleDestroy();
    jest.advanceTimersByTime(NATIVE_PUSH_GRACE_MS * 2);
    await Promise.resolve();
    expect(tunnelClient.querySseLiveness).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
