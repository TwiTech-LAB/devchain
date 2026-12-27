/**
 * Drives a project through the real MCP handlers, on Home or on a VM that owns it, for specs that
 * compare what the owner wrote with what Home reads.
 */
import type { z } from 'zod';
import { AgentMessageDeliveryService } from '../../modules/agent-message-delivery/agent-message-delivery.service';
import { LegacyDeliveryFormatterAdapter } from '../../modules/agent-message-delivery/adapters/legacy-delivery-formatter.adapter';
import { LegacyRecipientResolverAdapter } from '../../modules/agent-message-delivery/adapters/legacy-recipient-resolver.adapter';
import { EpicsService } from '../../modules/epics/services/epics.service';
import {
  CreateEpicParamsSchema,
  DeleteEpicParamsSchema,
  GetEpicByIdParamsSchema,
  SendMessageParamsSchema,
  UpdateEpicParamsSchema,
  type GetEpicByIdResponse,
  type McpResponse,
  type SendMessageParams,
  type SessionContext,
} from '../../modules/mcp/dtos/mcp.dto';
import { handleSendMessage } from '../../modules/mcp/services/handlers/chat-tools';
import type { EpicToolContext } from '../../modules/mcp/services/handlers/epic-context';
import {
  handleCreateEpic,
  handleDeleteEpic,
  handleGetEpicById,
  handleUpdateEpic,
} from '../../modules/mcp/services/handlers/epic-tools';
import { MessageActivityStreamService } from '../../modules/sessions/services/message-activity-stream.service';
import { MessageEnqueueService } from '../../modules/sessions/services/message-enqueue.service';
import { MessageLogService } from '../../modules/sessions/services/message-log.service';
import { SessionCoordinatorService } from '../../modules/sessions/services/session-coordinator.service';
import { SessionsMessagePoolService } from '../../modules/sessions/services/sessions-message-pool.service';
import type { RemoteOperation } from '../../modules/storage/models/domain.models';
import { ProjectWriteGate } from '../../modules/storage/write-gate/project-write-gate';
import { HumanPromptStateService } from '../../modules/terminal/services/human-prompt-state.service';
import { TerminalSessionRegistry } from '../../modules/terminal/services/terminal-session/terminal-session-registry';
import { seedRemoteProject } from './remote-project.fixture';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstanceOptions,
} from './two-instance.fixture';

export type Review = SendMessageParams['review'];

/** Gate facts break timestamp ties by UUID, so each step starts on a later millisecond. */
export async function tick() {
  const start = Date.now();
  await waitForValue(async () => Date.now() > start, 1000, 1);
}

/**
 * The MCP handlers of one instance, wired to that instance's storage and epic service, with a
 * real message pool in front of a synthetic terminal. `agents` are existing agents. The handlers
 * take the caller as resolved, so a `sessionId` needs a `sessions` row only for its usage run.
 */
export function mcpAgents<Name extends string>(
  side: TestInstance,
  projectId: string,
  agents: ReadonlyMap<Name, { id: string; sessionId: string }>,
) {
  const { storage } = side;
  const id = (name: Name) => agents.get(name)!.id;
  const prompt = new HumanPromptStateService();
  const terminals = new TerminalSessionRegistry(undefined, prompt);
  const active = [...agents.values()].map(({ id: agentId, sessionId }) => {
    const tmuxSessionId = `tmux-${sessionId}`;
    terminals.create(sessionId, tmuxSessionId);
    return {
      id: sessionId,
      agentId,
      tmuxSessionId,
      status: 'running',
      activityState: 'idle',
      projectId,
    };
  });
  const sessionOf = (name: Name) => active.find((s) => s.agentId === id(name))!;
  const sessions = {
    getActiveSessionForAgent: (agentId: string) => active.find((s) => s.agentId === agentId),
    getSession: (sessionId: string) => active.find((s) => s.id === sessionId),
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
  const delivery = new AgentMessageDeliveryService(
    new LegacyRecipientResolverAdapter(),
    { ensureActiveSession: jest.fn().mockResolvedValue(undefined) } as never,
    new LegacyDeliveryFormatterAdapter(),
    new MessageEnqueueService(pool),
    {} as never,
    {} as never,
    { publish: async () => {} } as never,
    storage,
  );
  const project = { id: projectId, name: 'Handoff project', rootPath: `/tmp/${projectId}` };
  const identity = (name: Name): SessionContext => ({
    type: 'agent',
    session: {
      id: sessionOf(name).id,
      agentId: id(name),
      status: 'running',
      startedAt: '2026-01-01',
    },
    agent: { id: id(name), name, projectId, trackId: null },
    project,
  });
  const [reading] = agents.keys();
  let caller = reading;
  const epicContext = (epics: EpicsService, store = storage): EpicToolContext =>
    ({
      storage: store,
      epicsService: epics,
      gateEvents: store,
      resolveSessionContext: async () => ({ success: true, data: identity(caller) }),
    }) as unknown as EpicToolContext;
  const epicsService = side.app.get(EpicsService);
  const epicTools = epicContext(epicsService);
  const drain = () => storage.runInSyncTransaction(() => undefined);

  async function call(
    schema: z.ZodTypeAny,
    run: (params: unknown) => Promise<McpResponse>,
    name: Name,
    params: Record<string, unknown>,
  ) {
    caller = name;
    const result = await run(schema.parse({ sessionId: sessionOf(name).id, ...params }));
    await drain();
    await tick();
    return result;
  }
  const ok = <T>(result: McpResponse) => {
    if (!result.success) throw new Error(JSON.stringify(result.error));
    return result.data as T;
  };

  /** send_message as `from`; returns the review ref of a request or a reply. */
  async function send(from: Name, to: Name[], review: Review) {
    const result = await call(
      SendMessageParamsSchema,
      (params) =>
        handleSendMessage(
          {
            storage,
            epicsService,
            settingsService: settings as never,
            teamsService: {} as never,
            agentMessageDelivery: delivery,
            projectCommunicationService: {} as never,
            projectWriteGate: new ProjectWriteGate(),
            resolveSessionContext: async () => ({ success: true, data: identity(from) }),
          },
          params,
        ),
      from,
      { message: 'synthetic', recipientAgentNames: to, review },
    );
    return result;
  }
  const ref = async (from: Name, to: Name[], review: Review) =>
    ok<{ review: { ref: string } }>(await send(from, to, review)).review.ref;

  /** Flushes the pool of each agent; a name in `failing` fails in the pool. */
  async function flush(names: Name[], failing: Name[] = []) {
    for (const name of names) {
      if (failing.includes(name)) terminal.deliver.mockRejectedValueOnce(new Error('pane gone'));
      await pool.flushNow(id(name));
    }
    await drain();
    await tick();
  }

  const createEpic = async (name: Name, params: Record<string, unknown>) =>
    ok<{ id: string }>(
      await call(CreateEpicParamsSchema, (p) => handleCreateEpic(epicTools, p), name, params),
    ).id;
  async function setStatus(name: Name, epicId: string, statusName: string) {
    const { version } = await storage.getEpic(epicId);
    ok(
      await call(UpdateEpicParamsSchema, (p) => handleUpdateEpic(epicTools, p), name, {
        id: epicId,
        version,
        statusName,
      }),
    );
  }
  const deleteEpic = async (name: Name, epicId: string) =>
    ok(
      await call(DeleteEpicParamsSchema, (p) => handleDeleteEpic(epicTools, p), name, {
        id: epicId,
      }),
    );
  /** get_epic_by_id on any instance's storage (Home reads a VM project from its mirror). */
  const reader = (instance: TestInstance) => {
    const context = epicContext(instance.app.get(EpicsService), instance.storage);
    return async (epicId: string) => {
      caller = reading;
      const result = await handleGetEpicById(
        context,
        GetEpicByIdParamsSchema.parse({ sessionId: sessionOf(reading).id, id: epicId }),
      );
      return ok<GetEpicByIdResponse>(result);
    };
  };
  /** What the terminal of the agent got, also in a delivery that failed. */
  const texts = (name: Name) =>
    terminal.deliver.mock.calls
      .filter(([target]) => JSON.stringify(target).includes(sessionOf(name).tmuxSessionId))
      .map((args) => String(args[1]));

  return {
    send,
    ref,
    flush,
    createEpic,
    setStatus,
    deleteEpic,
    reader,
    read: reader(side),
    gateRowCount: () => storage.listGateEvents(projectId).length,
    texts,
    id,
    close: () => pool.onModuleDestroy(),
  };
}

/** Reads one Analytics route of Home, for a project on Home or through the proxy of its VM. */
export type AnalyticsGet = <T>(path: string) => Promise<T>;

/** Home and one claimed VM named `remoteName`. The projects of a spec share both. */
export async function startOwnerPair(remoteName: string, options: TwoInstanceOptions = {}) {
  const pair = await startTwoInstances({
    claimedHost: { key: `dck_${'r'.repeat(43)}` },
    syncIntervalMs: 600000,
    reconcileIntervalMs: 600000,
    ...options,
  });

  async function fetchJson<T>(url: string, body?: object): Promise<T> {
    const response = await fetch(
      url,
      body
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {},
    );
    if (!response.ok)
      throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
    return response.json() as Promise<T>;
  }
  const analytics =
    (prefix: string): AnalyticsGet =>
    <T>(path: string) =>
      fetchJson<T>(`${pair.home.url}${prefix}/api/analytics/${path}`);

  /** The fixture names every workspace alike; each project here gets its own workspace name. */
  function seedProject() {
    const seed = seedRemoteProject(pair.home.sqlite);
    pair.home.sqlite
      .prepare('update project_workspaces set name = ? where id = ?')
      .run(`Scenario ${seed.workspaceId}`, seed.workspaceId);
    return seed;
  }

  let registered: ReturnType<typeof pair.registerRemote> | undefined;
  const onlineRemote = async () => {
    const remote = await (registered ??= pair.registerRemote(remoteName));
    await waitForValue(
      async () =>
        (await fetchJson<{ items: { online: boolean }[] }>(`${pair.home.url}/api/remotes`)).items[0]
          ?.online,
      10000,
    );
    return remote;
  };

  /** Moves the project to the VM. `get` then reads through the proxy, until `detach`. */
  async function attach(projectId: string) {
    const remote = await onlineRemote();
    async function transfer(action: 'attach' | 'detach') {
      const started = await fetchJson<RemoteOperation>(
        `${pair.home.url}/api/remotes/${remote.id}/${action}`,
        { projectId },
      );
      await waitForValue(async () => {
        const op = await pair.home.storage.getRemoteOperation(started.id);
        if (op.state === 'failed') throw new Error(JSON.stringify(op.steps));
        return op.state === 'done';
      }, 20000);
    }
    await transfer('attach');
    return { get: analytics(`/r/${remote.id}`), detach: () => transfer('detach') };
  }

  return {
    home: pair.home,
    host: pair.host,
    get: analytics(''),
    seedProject,
    attach,
    close: () => pair.close(),
  };
}
