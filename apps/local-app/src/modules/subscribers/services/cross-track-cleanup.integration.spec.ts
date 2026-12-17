import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { createTrackInput } from '../../../../test/factories/track';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { CommittedEventStore } from '../../events/services/committed-event.store';
import { DurableEventRegistryService } from '../../events/services/durable-event-registry.service';
import { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import { EventsStreamService } from '../../events/services/events-stream.service';
import type { EventHandlerLogDto } from '../../events/dtos/event-log.dto';
import { HooksService } from '../../hooks/services/hooks.service';
import { createMockSession } from '../../../../test/factories/session';
import type { SessionDto } from '../../sessions/dtos/sessions.dto';
import { SessionCoordinatorService } from '../../sessions/services/session-coordinator.service';
import { SessionRuntime } from '../../sessions/services/session-runtime';
import { SessionsService } from '../../sessions/services/sessions.service';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type {
  CreateSubscriber,
  Epic,
  EventFilter,
  Status,
} from '../../storage/models/domain.models';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createProjectWriteGateStub } from '../../storage/write-gate/testing/project-write-gate.stub';
import { TeamsService } from '../../teams/services/teams.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import { SubscriberExecutorService } from './subscriber-executor.service';

/**
 * Layer: backend integration. The incident needs the real scheduler, executor, actions, event
 * log and SQLite storage together; only the agent, session and delivery effects are inert.
 *
 * Fixture: Main holds six top-level epics in Review. Track A holds a parent and child In
 * Progress and a child in Review. The five subscribers copy the teams-dev template that matches a
 * top-level epic moving to Done (templates-src/teams-dev/template.json).
 */
describe('Six Main completions with open track A blockers', () => {
  const START = Date.parse('2026-12-14T12:54:00.000Z');
  const SPACING_MS = 500;
  const COMPACT_DELAY_MS = 60_000;

  let sqlite: Database.Database;
  let module: TestingModule;
  let storage: LocalStorageService;
  let projectId: string;
  let statuses: Record<'Review' | 'Done' | 'In Progress', Status>;
  let agents: Record<string, string>;
  let mainEpics: Epic[];
  let trackAEpics: Epic[];
  let sessionsByAgent: Map<string, SessionDto>;
  const terminated: Array<{ sessionId: string; expectedAgentId?: string }> = [];
  const deleted: string[] = [];
  const delivered: Array<{ agentId: string; body: string; deliveryMode?: string }> = [];

  const doneFilter: EventFilter = {
    combinator: 'and',
    filters: [
      { field: 'changes.statusId.currentName', operator: 'equals', value: 'Done' },
      { field: 'parentId', operator: 'is_null', value: '' },
    ],
  };
  const custom = (customValue: string) => ({ source: 'custom' as const, customValue });
  const subscribers: Array<
    Pick<
      CreateSubscriber,
      | 'name'
      | 'actionType'
      | 'actionInputs'
      | 'delayMs'
      | 'cooldownMs'
      | 'groupName'
      | 'position'
      | 'priority'
    >
  > = [
    {
      name: 'Coder reset on Phase Done',
      actionType: 'delete_agent',
      actionInputs: {
        familySlug: custom('coder'),
        skipWhileEpicsInStatuses: custom('In Progress, Review'),
      },
      delayMs: 0,
      cooldownMs: 0,
      groupName: 'Reset',
      position: 0,
      priority: 0,
    },
    {
      name: 'Epic Status Update',
      actionType: 'send_agent_message',
      actionInputs: {
        agentName: custom('Brainstormer'),
        text: custom(
          '{{epicId}} - {{epicTitle}} has been marked as {{changes.statusId.currentName}}',
        ),
        submitKey: custom('Enter'),
        deliveryMode: custom('default'),
      },
      delayMs: 0,
      cooldownMs: 0,
      groupName: null,
      position: 0,
      priority: 0,
    },
    {
      name: 'Epic Manage compact on Phase',
      actionType: 'send_agent_message',
      actionInputs: {
        agentName: custom('Epic Manager'),
        text: custom('/compact'),
        deliveryMode: custom('on_idle'),
        submitKey: custom('Enter'),
      },
      delayMs: COMPACT_DELAY_MS,
      cooldownMs: 5000,
      groupName: 'Reset',
      position: 1,
      priority: 10,
    },
    {
      name: 'Code Reviewer compact on Phase',
      actionType: 'send_agent_message',
      actionInputs: {
        agentName: custom('Code Reviewer'),
        text: custom('/compact'),
        deliveryMode: custom('on_idle'),
        submitKey: custom('Enter'),
      },
      delayMs: COMPACT_DELAY_MS,
      cooldownMs: 5000,
      groupName: 'Reset',
      position: 2,
      priority: 10,
    },
    {
      name: 'Peer Reviewer Cleanup on Phase',
      actionType: 'terminate_session',
      actionInputs: {
        familySlug: custom('sub-reviewer'),
        skipWhileEpicsInStatuses: custom('Review'),
        skipWhileAgentsBusy: custom('true'),
      },
      delayMs: 0,
      cooldownMs: 5000,
      groupName: 'Reset',
      position: 5,
      priority: 50,
    },
  ];

  function idleSession(agentId: string): SessionDto {
    const at = new Date(START).toISOString();
    return createMockSession({
      id: `session-${agentId}`,
      agentId,
      tmuxSessionId: `tmux-${agentId}`,
      activityState: 'idle',
      startedAt: at,
      createdAt: at,
      updatedAt: at,
    });
  }

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'], now: START });
    terminated.length = 0;
    deleted.length = 0;
    delivered.length = 0;
    sqlite = createTestDatabase().sqlite;
    const db = drizzle(sqlite);
    storage = new LocalStorageService(db);

    const project = await storage.createProject({
      name: 'Cross-track cleanup',
      description: null,
      rootPath: '/test/cross-track-cleanup',
      isTemplate: false,
    });
    projectId = project.id;
    const byLabel = new Map(
      (await storage.listStatuses(projectId)).items.map((status) => [status.label, status]),
    );
    statuses = {
      Review: byLabel.get('Review')!,
      Done: byLabel.get('Done')!,
      'In Progress': byLabel.get('In Progress')!,
    };
    const trackA = await storage.createTrack(createTrackInput(projectId, 'mcp-system-page'));

    const provider = await storage.createProvider({ name: 'claude' });
    const profile = async (name: string, familySlug: string | null) => {
      const created = await storage.createAgentProfile({ projectId, name, familySlug });
      const config = await storage.createProfileProviderConfig({
        profileId: created.id,
        providerId: provider.id,
        name: 'Default',
        options: null,
        env: null,
      });
      return { profileId: created.id, providerConfigId: config.id };
    };
    const coder = await profile('Coder', 'coder');
    const subReviewer = await profile('Sub Reviewer', 'sub-reviewer');
    const lead = await profile('Lead', null);
    agents = {};
    const agent = async (name: string, ids: typeof coder, trackId: string | null = null) => {
      agents[name] = (await storage.createAgent({ projectId, name, ...ids, trackId })).id;
    };
    await agent('Brainstormer', lead);
    await agent('Epic Manager', lead);
    await agent('Code Reviewer', lead);
    await agent('Coder (1)', coder);
    await agent('Coder (2)', coder);
    await agent('Sub Reviewer (1)', subReviewer);
    await agent('Coder A', coder, trackA.id);
    await agent('Sub Reviewer A', subReviewer, trackA.id);
    sessionsByAgent = new Map(
      ['Coder (1)', 'Coder (2)', 'Sub Reviewer (1)', 'Coder A', 'Sub Reviewer A'].map((name) => [
        agents[name],
        idleSession(agents[name]),
      ]),
    );

    mainEpics = [];
    for (let index = 1; index <= 6; index += 1) {
      mainEpics.push(
        await storage.createEpicForProject(projectId, {
          title: `Main phase ${index}`,
          statusId: statuses.Review.id,
        }),
      );
    }
    const parentA = await storage.createEpicForProject(projectId, {
      title: 'Track A phase',
      trackId: trackA.id,
      statusId: statuses['In Progress'].id,
    });
    trackAEpics = [
      parentA,
      await storage.createEpicForProject(projectId, {
        title: 'Track A task in progress',
        trackId: trackA.id,
        parentId: parentA.id,
        statusId: statuses['In Progress'].id,
      }),
      await storage.createEpicForProject(projectId, {
        title: 'Track A task in review',
        trackId: trackA.id,
        parentId: parentA.id,
        statusId: statuses.Review.id,
      }),
    ];
    for (const subscriber of subscribers) {
      await storage.createSubscriber({
        projectId,
        description: null,
        enabled: true,
        eventName: 'epic.updated',
        eventFilter: doneFilter,
        retryOnError: false,
        ...subscriber,
      });
    }

    const sessions = {
      listActiveSessions: jest.fn(async (_projectId: string, agentIds: Set<string>) =>
        [...agentIds].flatMap((id) => sessionsByAgent.get(id) ?? []),
      ),
      terminateSession: jest.fn(
        async (sessionId: string, _context: unknown, options: { expectedAgentId?: string }) => {
          terminated.push({ sessionId, expectedAgentId: options?.expectedAgentId });
        },
      ),
      getSession: jest.fn(() => null),
      getActiveSessionForAgent: jest.fn(() => null),
    };
    module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot({ wildcard: false, maxListeners: 20 })],
      providers: [
        { provide: DB_CONNECTION, useValue: db },
        { provide: STORAGE_SERVICE, useValue: storage },
        { provide: ProjectWriteGate, useValue: createProjectWriteGateStub() },
        DurableEventRegistryService,
        {
          provide: CommittedEventStore,
          useFactory: (registry: DurableEventRegistryService) =>
            new CommittedEventStore(db, registry),
          inject: [DurableEventRegistryService],
        },
        {
          provide: EventsStreamService,
          useValue: { broadcastEventCreated: jest.fn(), broadcastHandlerResult: jest.fn() },
        },
        EventLogService,
        EventsService,
        AutomationSchedulerService,
        SubscriberExecutorService,
        { provide: HooksService, useValue: { firedBeforeFence: () => false } },
        { provide: TerminalIOService, useValue: {} },
        { provide: SessionsService, useValue: sessions },
        {
          provide: SessionCoordinatorService,
          useValue: { withAgentLock: async (_id: string, fn: () => unknown) => fn() },
        },
        { provide: SessionRuntime, useValue: {} },
        {
          provide: AgentMessageDeliveryService,
          useValue: {
            deliver: jest.fn(
              async (
                [agentId]: string[],
                message: { body: string },
                policy: { deliveryMode?: string },
              ) => {
                delivered.push({ agentId, body: message.body, deliveryMode: policy.deliveryMode });
                return { status: 'queued', results: [{ agentId, status: 'queued' }] };
              },
            ),
          },
        },
        {
          provide: TeamsService,
          useValue: {
            listTeamsByAgent: jest.fn(async () => []),
            listTeamsLedByAgent: jest.fn(async () => []),
            deleteAgentForAutomation: jest.fn(async ({ agentId }: { agentId: string }) => {
              deleted.push(agentId);
            }),
          },
        },
      ],
    }).compile();
    await module.init();
  });

  afterEach(async () => {
    await module.close();
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
    sqlite.close();
  });

  /** Moves one Main epic to Done the way EpicsService does: the event commits with the row. */
  async function complete(epic: Epic): Promise<void> {
    const events = module.get(EventsService);
    let prepared: ReturnType<EventsService['prepareCommitted']> | null = null;
    await storage.updateEpic(epic.id, { statusId: statuses.Done.id }, epic.version, (current) => {
      prepared = events.prepareCommitted('epic.updated', {
        epicId: current.id,
        projectId: current.projectId,
        trackId: current.trackId,
        parentId: current.parentId ?? null,
        version: current.version,
        epicTitle: current.title,
        actor: null,
        changes: {
          statusId: {
            previous: statuses.Review.id,
            current: statuses.Done.id,
            previousName: 'Review',
            currentName: 'Done',
          },
        },
      });
      return prepared;
    });
    events.emitCommitted(prepared!);
  }

  /** Raw execute rows per event, in completion order. */
  async function executeRows(): Promise<EventHandlerLogDto[][]> {
    const { items } = await module.get(EventLogService).listEvents({
      name: 'epic.updated',
      limit: 100,
    });
    const byEpic = new Map(
      items.map((item) => [(item.payload as { epicId: string }).epicId, item]),
    );
    return mainEpics.map((epic) =>
      (byEpic.get(epic.id)?.handlers ?? []).filter(
        (handler) => handler.handler === 'SubscriberExecutorService:execute',
      ),
    );
  }

  /** Keys one event's execute rows by subscriber name; a duplicate row keeps only the last. */
  function bySubscriber(handlers: EventHandlerLogDto[]): Map<string, EventHandlerLogDto> {
    return new Map(
      handlers.map((handler) => [
        (handler.detail as { subscriberName: string }).subscriberName,
        handler,
      ]),
    );
  }

  /** Both cleanups wait for the Main reviews and run on the sixth completion. */
  const GUARDED_CLEANUPS = ['Peer Reviewer Cleanup on Phase', 'Coder reset on Phase Done'];

  function outcome(handler: EventHandlerLogDto | undefined) {
    const detail = (handler?.detail ?? {}) as { skipReason?: string; skipCount?: number };
    return [handler?.status, detail.skipReason ?? null, detail.skipCount ?? null];
  }

  // The repeat runs the same burst in a new module and database: it proves that no timer, cooldown
  // or effect leaks from the first run.
  it.each(['first run', 'repeat run'])(
    'cleans up Main once its own blockers clear and records no failure (%s)',
    async () => {
      const scheduler = module.get(AutomationSchedulerService);
      const reviewerSessions = () =>
        terminated.filter(({ sessionId }) => sessionId.includes(agents['Sub Reviewer (1)']));

      for (const [index, epic] of mainEpics.entries()) {
        await complete(epic);
        // Each burst member finishes its immediate checks before the next completion.
        await jest.advanceTimersByTimeAsync(SPACING_MS);
        expect(Date.now() - START).toBeLessThan(5000);
        const remainingReviews = mainEpics.length - index - 1;
        const rows = bySubscriber((await executeRows())[index]);
        if (remainingReviews > 0) {
          for (const name of GUARDED_CLEANUPS) {
            expect(outcome(rows.get(name))).toEqual(['skipped', 'epic_status', remainingReviews]);
          }
          expect(terminated).toEqual([]);
          expect(deleted).toEqual([]);
        }
      }

      // Only the two delayed compacts per event remain.
      expect(scheduler.getQueueLength()).toBe(12);
      await jest.advanceTimersByTimeAsync(COMPACT_DELAY_MS + SPACING_MS);
      expect(scheduler.getQueueLength()).toBe(0);
      expect(scheduler.getExecutingCount()).toBe(0);

      const raw = await executeRows();
      // Count raw rows first: keying by subscriber would hide a duplicate row.
      expect(raw.map((handlers) => handlers.length)).toEqual([5, 5, 5, 5, 5, 5]);
      const rows = raw.map(bySubscriber);
      const column = (name: string) => rows.map((byName) => outcome(byName.get(name)));
      const skip = (reason: string, count: number | null = null) => ['skipped', reason, count];
      const ok = ['success', null, null];
      expect(rows.map((byName) => byName.size)).toEqual([5, 5, 5, 5, 5, 5]);
      for (const name of GUARDED_CLEANUPS) {
        expect(column(name)).toEqual([
          ...[5, 4, 3, 2, 1].map((count) => skip('epic_status', count)),
          ok,
        ]);
      }
      expect(column('Epic Status Update')).toEqual(Array(6).fill(ok));
      for (const compact of ['Epic Manage compact on Phase', 'Code Reviewer compact on Phase']) {
        expect(column(compact)).toEqual([ok, ...Array(5).fill(skip('cooldown'))]);
      }
      const log = module.get(EventLogService);
      expect((await log.listEvents({ status: 'failure' })).total).toBe(0);
      expect((await log.listEvents({ name: 'epic.updated', status: 'skipped' })).total).toBe(6);
      for (const event of (await log.listEvents({ name: 'epic.updated' })).items) {
        const schedule = event.handlers.find(
          (handler) => handler.handler === 'SubscriberExecutorService:schedule',
        );
        expect(schedule?.detail).toMatchObject({ matched: 5, scheduled: 5, skipped: 0 });
      }

      // Recorded outcomes match the inert effects, and nothing reaches track A.
      expect(reviewerSessions()).toEqual([
        {
          sessionId: `session-${agents['Sub Reviewer (1)']}`,
          expectedAgentId: agents['Sub Reviewer (1)'],
        },
      ]);
      expect(deleted.sort()).toEqual([agents['Coder (1)'], agents['Coder (2)']].sort());
      expect(terminated.map(({ sessionId }) => sessionId).sort()).toEqual(
        ['Coder (1)', 'Coder (2)', 'Sub Reviewer (1)']
          .map((name) => `session-${agents[name]}`)
          .sort(),
      );
      const deliveriesTo = (name: string) =>
        delivered.filter(({ agentId }) => agentId === agents[name]);
      expect(deliveriesTo('Brainstormer').map(({ body }) => body)).toEqual(
        mainEpics.map((epic) => `${epic.id} - ${epic.title} has been marked as Done`),
      );
      for (const name of ['Epic Manager', 'Code Reviewer']) {
        expect(deliveriesTo(name)).toEqual([
          { agentId: agents[name], body: '/compact', deliveryMode: 'on_idle' },
        ]);
      }
      expect(delivered).toHaveLength(8);
      for (const epic of trackAEpics) {
        expect((await storage.getEpic(epic.id)).statusId).toBe(epic.statusId);
      }
    },
  );
});
