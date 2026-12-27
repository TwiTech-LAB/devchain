import { TranscriptPersistenceListener } from '../session-reader/services/transcript-persistence.listener';
import { reserveTransactionAdmission } from '../storage/db/transaction-admission';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { MessageLogService } from '../sessions/services/message-log.service';
import {
  buildForwardedOperatorRequest,
  OperatorMcpRequestHandler,
} from './operator-mcp-request-handler';
import type { ScopedOperatorCaller } from './operator-mcp.service';
import type { OperatorWorkspaceAuthority } from './operator-workspace-policy';
import { generateHostApiKey } from '../remotes/host-api-key';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { QuestionDeliveryService } from '../questions/question-delivery.service';
import { RemoteApiKeyService } from '../remotes/auth/remote-api-key.service';
import { QuestionsService } from '../questions/questions.service';
import { Controller, Get, Req, ServiceUnavailableException } from '@nestjs/common';
import {
  createOperatorProgressPolicy,
  HOW_IT_WORKS_TAG,
  OPERATOR_BRIEFING,
} from '@devchain/shared';
import { ProxmoxClient } from '@devchain/proxmox-client';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { TestingModuleBuilder } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createTrackInput } from '../../../test/factories/track';
import { resetEnvConfig } from '../../common/config/env.config';
import { ApiContract } from '../../common/http/api-contract';
import { ControllerRouteInventory } from '../../common/http/controller-route-inventory';
import { isOperatorRequest } from '../../common/http/operator-request';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import { TunnelProgressReadService } from '../cloud-tunnel/services/tunnel-progress-read.service';
import { CommittedEventStore } from '../events/services/committed-event.store';
import { EventsService } from '../events/services/events.service';
import { EventLogService } from '../events/services/event-log.service';
import {
  JIRA_SITE,
  recordingVendor,
} from '../external-integrations/testing/recording-vendor.fixture';
import { PendingAskUserQuestionService } from '../hooks/services/pending-ask-user-question.service';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { PROVIDER_USAGE_CHECKERS } from '../provider-usage/provider-usage.types';
import type {
  ProjectChangesPage,
  ProjectChangesReset,
  ProjectChangesResult,
} from '../project-changes/project-changes-read.service';
import { ProjectsService } from '../projects/services/projects.service';
import type {
  ProjectProgress,
  ProjectProgressContext,
} from '../projects/services/project-progress.service';
import { devinPcCredentialsPath } from '../provider-auth/devin-pc-login';
import { OpencodePcLoginsReader } from '../provider-auth/opencode-pc-logins.service';
import { ProviderAuthVaultService } from '../provider-auth/provider-auth-vault.service';
import { RegistryClientService } from '../registry/services/registry-client.service';
import { ProjectWriteAdmissionService } from '../remotes/admission/project-write-admission.service';
import { SshKeyService } from '../remotes/host-install/ssh-key.service';
import { SshRunner, type SshSession } from '../remotes/host-install/ssh-runner';
import { FileSyncHandoff } from '../remotes/operations/file-sync-handoff';
import { InstallHostOperation } from '../remotes/operations/install-host.operation';
import { RemoteOperationStepRefusedError } from '../remotes/operations/remote-operation.errors';
import { RemoteOperationRunner } from '../remotes/operations/remote-operation.runner';
import { HostSharedVmStore } from '../remotes/host/host-shared-vm.store';
import { RemoteHealthService } from '../remotes/services/remote-health.service';
import { TranscriptWatcherService } from '../session-reader/services/transcript-watcher.service';
import { readSettingValue, writeRawSettingValue } from '../settings/local/project-settings-slices';
import { SettingsService } from '../settings/services/settings.service';
import type { StorageService } from '../storage/interfaces/storage.interface';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import * as hostApiKey from '../remotes/host-api-key';
import { OperatorMcpAccessService } from './operator-mcp-access.service';
import { PtyService } from '../terminal/services/pty.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { SessionsService } from '../sessions/services/sessions.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { OperationCatalog } from './operation-catalog';
import { OperatorHttpDispatcher } from './operator-http-dispatcher';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';
import { OperatorMcpService } from './operator-mcp.service';
import { operationCallArgs, type OperationCallArgs } from './operator-mcp.tools';
import type { OperatorFallbackTarget } from './operator-target-resolver';
import {
  bundledTemplateSlug,
  connectFixtureJira,
  expectedBundledTemplate,
  fixtureRegistryMetadata,
  fixtureRegistrySecrets,
  fixtureRegistryUrls,
  fixtureScopeKey,
  fixtureTaskId,
  readArgsForFixture,
  seedSweepInputs,
  seedSweepProvider,
  stubOperatorFetch,
  sweepReadsWithoutEntity,
  type BundledTemplate,
} from './operator-mcp-sweep.fixture';

type Tool = 'find' | 'describe' | 'read' | 'write' | 'destroy';
type ToolResult = { isError?: boolean; content: [{ type: 'text'; text: string }] };

@Controller('operator-fixture')
class OperatorRequestFixtureController {
  @Get('projects/:projectId')
  @ApiContract({
    id: 'fixtures.operator-request',
    summary: 'Report the fixture request provenance.',
    routing: 'project',
    effect: 'read',
  })
  read(@Req() request: FastifyRequest) {
    return { isOperator: isOperatorRequest(request), port: request.socket.localPort };
  }
}

const secretValues = {
  env: 'fixture-environment-4c81',
  options: 'fixture-options-8d26',
  description: 'fixture-description-a314',
};
const secretFields = {
  env: { FIXTURE_SETTING: secretValues.env },
  options: `--fixture-note ${secretValues.options}`,
  description: secretValues.description,
};
const redacted = {
  env: { FIXTURE_SETTING: '[secret]' },
  options: '[secret]',
  description: '[secret]',
};
const templateRedacted = {
  profiles: [expect.objectContaining({ providerConfigs: [expect.objectContaining(redacted)] })],
};

function postTool(origin: string, tool: Tool, args: object, bearer?: string) {
  return fetch(new URL(bearer ? '/operator-remote/mcp' : '/operator/mcp', origin), {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: `devchain_operations_${tool}`, arguments: args },
    }),
  });
}

async function call(
  origin: string,
  tool: Tool,
  args: object,
  bearer?: string,
): Promise<ToolResult> {
  const response = await postTool(origin, tool, args, bearer);
  expect(response.status).toBe(200);
  const envelope = (await response.json()) as { result: ToolResult };
  expect(envelope).toMatchObject({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: expect.any(String) }] },
  });
  return envelope.result;
}

function readResult<T = unknown>(result: ToolResult): T {
  const { text } = result.content[0];
  if (result.isError) throw new Error(`Unexpected operator error: ${text}`);
  return JSON.parse(text) as T;
}

function readError(result: ToolResult, expected: object): void {
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content[0].text)).toMatchObject(expected);
}

function briefingExamples(exampleId: string) {
  return Array.from(
    Object.values(OPERATOR_BRIEFING)
      .join('\n')
      .matchAll(/^(Read|Write) (\{.*\})$/gm),
    ([, tool, json]) => ({
      effect: tool.toLowerCase(),
      args: operationCallArgs.parse(
        JSON.parse(
          json.replace(/<(project|agent|session|request|run|choice)Id>|<actionKey>/g, exampleId),
        ),
      ),
    }),
  );
}

async function callOnFallbackVm(
  app: NestFastifyApplication,
  tool: 'read' | 'write',
  args: OperationCallArgs,
  fallback: OperatorFallbackTarget,
): Promise<ToolResult> {
  const result = await app.get(OperatorMcpService).callTool(`devchain_operations_${tool}`, args, {
    kind: 'token',
    fallback: { ...fallback, confirmDestructive: false, codeReadingEnabled: true },
  });
  const content = result.content?.[0];
  if (content?.type !== 'text') throw new Error('Expected an operator text result');
  return { isError: result.isError, content: [content] };
}

const RESULT_PART_TRAILER = '\n===== result part =====\n';

async function readAllParts(
  origin: string,
  args: OperationCallArgs,
  firstResult?: ToolResult,
  run: typeof call = call,
): Promise<string> {
  type Trailer = {
    resultId: string;
    nextOffset: number | null;
    totalBytes: number;
    resultHash: string;
  };
  let firstTrailer: Trailer | undefined;
  let resultOffset: number | null = 0;
  const parts: string[] = [];
  while (resultOffset !== null) {
    const result = firstTrailer
      ? await run(origin, 'read', {
          operation: args.operation,
          resultId: firstTrailer.resultId,
          resultOffset,
        })
      : (firstResult ?? (await run(origin, 'read', args)));
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    const trailerStart = text.lastIndexOf(RESULT_PART_TRAILER);
    expect(trailerStart).toBeGreaterThanOrEqual(0);
    const part = text.slice(0, trailerStart);
    const rawTrailer = text.slice(trailerStart + RESULT_PART_TRAILER.length);
    const trailer = JSON.parse(rawTrailer) as Trailer;
    firstTrailer ??= trailer;
    expect(trailer).toMatchObject({
      resultId: firstTrailer.resultId,
      totalBytes: firstTrailer.totalBytes,
      resultHash: firstTrailer.resultHash,
    });
    expect(trailer.resultId).toEqual(expect.any(String));
    if (trailer.nextOffset !== null) expect(trailer.nextOffset).toBeGreaterThan(resultOffset);
    resultOffset = trailer.nextOffset;
    parts.push(part);
  }
  const text = parts.join('');
  expect(parts.length).toBeGreaterThan(1);
  expect(Buffer.byteLength(text)).toBe(firstTrailer?.totalBytes);
  expect(createHash('sha256').update(text).digest('hex')).toBe(firstTrailer?.resultHash);
  return text;
}

function assertScrubbed(
  operation: string,
  text: string,
  secrets: Record<string, string> = secretValues,
): void {
  for (const [field, secret] of Object.entries(secrets)) {
    if (text.includes(secret)) {
      throw new Error(`${operation} returned the seeded ${field} value`);
    }
  }
}

async function seedProject(storage: StorageService, root: string, name: string) {
  const rootPath = await mkdtemp(join(root, 'project-'));
  const project = await storage.createProject({
    rootPath,
    name,
    description: null,
    isTemplate: false,
  });
  const {
    items: [status],
  } = await storage.listStatuses(project.id);
  if (!status) throw new Error('Expected the project to have a default status');
  return { project, status };
}

async function seedAgent(
  storage: StorageService,
  projectId: string,
  providerId: string,
  configFields: {
    description?: string;
    options: string | null;
    env: Record<string, string> | null;
  },
  isProjectOwner = false,
) {
  const profile = await storage.createAgentProfile({ projectId, name: 'Operator fixture profile' });
  const config = await storage.createProfileProviderConfig({
    profileId: profile.id,
    providerId,
    name: 'Operator fixture config',
    ...configFields,
  });
  const agent = await storage.createAgent({
    projectId,
    profileId: profile.id,
    providerConfigId: config.id,
    name: 'Operator fixture agent',
    isProjectOwner,
  });
  return { agent, profile, config };
}

function configureSessionStandIn(builder: TestingModuleBuilder): TestingModuleBuilder {
  return (
    builder
      // Fixture terminals never create provider transcript files. Discovery would retry past teardown.
      .overrideProvider(TranscriptPersistenceListener)
      .useValue({})
      .overrideProvider(ProviderAdapterFactory)
      .useClass(ProviderAdapterFactory)
      .overrideProvider(PtyService)
      .useValue({
        setOutputHandler: jest.fn(),
        setExitHandler: jest.fn(),
        startStreaming: jest.fn().mockResolvedValue(undefined),
        stopStreaming: jest.fn(),
        isStreaming: jest.fn().mockReturnValue(false),
      })
  );
}

async function exerciseAgentSession(
  origin: string,
  owner: NestFastifyApplication,
  ids: { projectId: string; agentId: string; epicId: string },
  message: string,
  run: typeof call = call,
): Promise<string> {
  const terminal = owner.get(TerminalIOService);
  const screens = new Map<string, string>();
  const replyToMessage = async ({ name }: { name: string }, text: string) => {
    screens.set(name, `Fixture reply to: ${text}`);
    return { confirmed: true, nonce: 'operator-fixture', retryCount: 0 };
  };
  jest.mocked(terminal.deliver).mockImplementation(replyToMessage);
  jest.mocked(terminal.deliverImmediate).mockImplementation(replyToMessage);
  const captureHistory = jest.fn(async ({ name }: { name: string }) => ({
    ok: true,
    output: screens.get(name) ?? '',
  }));
  Object.assign(terminal, {
    startHealthCheck: jest.fn(),
    captureHistory,
  });

  const previousPreflight = process.env.SKIP_PREFLIGHT;
  process.env.SKIP_PREFLIGHT = '1';
  let sessionId: string | undefined;
  try {
    let markProviderReady!: () => void;
    const providerReady = new Promise<void>((resolve) => {
      markProviderReady = resolve;
    });
    jest.mocked(terminal.waitForOutput).mockImplementationOnce(async () => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask'],
      });
      markProviderReady();
      return true;
    });
    const launch = run(origin, 'write', {
      operation: 'sessions.launch',
      body: { ...ids, options: { silent: true } },
    });
    const first = await Promise.race([providerReady, launch]);
    if (first) {
      throw new Error(
        `Session launch failed before the provider started: ${first.content[0].text}`,
      );
    }
    await jest.advanceTimersByTimeAsync(7_000);
    jest.useRealTimers();
    const session = readResult<{ id: string }>(await launch);
    sessionId = session.id;
    expect(session).toMatchObject({ agentId: ids.agentId, epicId: ids.epicId, status: 'running' });

    expect(
      readResult(
        await run(origin, 'write', {
          operation: 'agents.send-message',
          params: { id: ids.agentId },
          body: { projectId: ids.projectId, text: message },
        }),
      ),
    ).toMatchObject({ status: 'delivered', messageId: expect.any(String) });
    const screenArgs = {
      operation: 'sessions.get-screen',
      params: { id: sessionId },
      query: { projectId: ids.projectId },
    };
    expect(readResult(await run(origin, 'read', screenArgs))).toMatchObject({
      text: expect.stringContaining(`Fixture reply to: ${message}`),
    });

    const screen = 'Résumé ☕ — a long screen from the fixture terminal.\n'.repeat(2_000);
    captureHistory.mockClear().mockResolvedValueOnce({ ok: true, output: screen });
    expect(
      await readAllParts(
        origin,
        { ...screenArgs, query: { ...screenArgs.query, lines: 2_000 } },
        undefined,
        run,
      ),
    ).toContain(screen);
    expect(captureHistory).toHaveBeenCalledTimes(1);
    return sessionId;
  } finally {
    jest.useRealTimers();
    if (previousPreflight === undefined) delete process.env.SKIP_PREFLIGHT;
    else process.env.SKIP_PREFLIGHT = previousPreflight;
    if (sessionId) owner.get(TerminalSessionRegistry).dispose(sessionId);
  }
}

// Real HTTP, storage and route composition matter here because each component
// can succeed on its own while dispatch reaches the wrong route or instance.
import { VM_SIGN_INS_LOST_TEXT } from '../remotes/dtos/shared-vm.dto';
describe('Operator MCP over HTTP', () => {
  let operatorFetch: ReturnType<typeof stubOperatorFetch>;

  beforeAll(() => {
    operatorFetch = stubOperatorFetch();
  });

  afterAll(() => {
    operatorFetch.mockRestore();
  });

  describe('at home', () => {
    let api: ApiTestApp;
    let origin: string;
    const vendor = recordingVendor({ timeTracking: true });

    beforeAll(async () => {
      vendor.issues.add(fixtureTaskId);
      api = await createApiTestApp((builder) =>
        vendor
          .configure(configureSessionStandIn(builder), 'home')
          .overrideProvider(ProxmoxClient)
          .useValue({
            getVersion: async () => ({ version: '9.0.0' }),
            getNextId: async () => 100,
            listStorageContent: async () => [],
            request: async () => ({}),
          })
          .overrideProvider(PROVIDER_USAGE_CHECKERS)
          .useValue([]),
      );
      await api.app.listen(0, '127.0.0.1');
      origin = await api.app.getUrl();
    });

    afterAll(async () => {
      await api?.close();
    });

    function setRemoteAccess(remoteEnabled: boolean) {
      return fetch(new URL('/api/operator-mcp/config', origin), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ remoteEnabled }),
      });
    }

    async function enableRemoteAccess(): Promise<string> {
      const issued = await fetch(new URL('/api/operator-mcp/token', origin), { method: 'POST' });
      expect(issued.status).toBe(201);
      const { token } = (await issued.json()) as { token: string };
      expect((await setRemoteAccess(true)).status).toBe(200);
      return token;
    }

    it('discovers and runs the project, epic and agent workflow', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator home');
      const status = await api.storage.createStatus({
        projectId: project.id,
        label: 'Implementing together',
        color: '#113355',
        position: 100,
      });
      const provider = await api.storage.createProvider({
        name: 'codex',
        binPath: process.execPath,
      });
      const { agent } = await seedAgent(api.storage, project.id, provider.id, {
        options: null,
        env: null,
      });
      const found = readResult<{ operations: Array<{ id: string }> }>(
        await call(origin, 'find', { query: 'List projects' }),
      );
      const listProjects = found.operations.find(({ id }) => id === 'projects.list');
      if (!listProjects) throw new Error('Project listing missing from Operator MCP discovery');
      expect(readResult(await call(origin, 'describe', { ids: [listProjects.id] }))).toMatchObject({
        operations: [
          {
            id: 'projects.list',
            query: { type: 'object', properties: { limit: { type: 'string' } } },
          },
        ],
      });
      expect(readResult(await call(origin, 'read', { operation: listProjects.id }))).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ id: project.id })]),
      });

      const progressOperations = [
        {
          id: 'projects.get-context',
          path: '/api/projects/:id/context',
          routing: 'project',
          projectParam: 'id',
        },
        {
          id: 'projects.get-progress',
          path: '/api/projects/:id/progress',
          routing: 'project',
          projectParam: 'id',
        },
        { id: 'projects.list-progress', path: '/api/projects/progress', routing: 'instance' },
      ];
      const ids = progressOperations.map(({ id }) => id);
      expect(
        readResult(await call(origin, 'find', { domain: 'projects', query: 'progress' })),
      ).toMatchObject({
        operations: expect.arrayContaining(
          ids.map((id) => expect.objectContaining({ id, effect: 'read' })),
        ),
      });
      expect(readResult(await call(origin, 'describe', { ids }))).toMatchObject({
        operations: progressOperations.map((operation) => ({
          ...operation,
          method: 'GET',
          effect: 'read',
        })),
      });

      const params = { id: project.id };
      const readContext = async () =>
        readResult(await call(origin, 'read', { operation: 'projects.get-context', params }));
      const readProgress = async (limit?: number | string) =>
        readResult<ProjectProgress>(
          await call(origin, 'read', {
            operation: 'projects.get-progress',
            params,
            ...(limit !== undefined && { query: { limit } }),
          }),
        );
      expect(await readContext()).toMatchObject({
        project: { id: project.id, name: project.name, templateMetadata: null },
        howItWorks: null,
        statuses: expect.arrayContaining([
          { id: status.id, label: status.label, position: status.position, hidden: false },
        ]),
      });
      const guide = await api.storage.createPrompt({
        projectId: project.id,
        title: 'Workflow guide',
        content: 'Draft project workflow.',
        tags: [HOW_IT_WORKS_TAG],
      });
      const content = 'Follow the edited project workflow.';
      await api.storage.updatePrompt(guide.id, { content }, guide.version);
      expect(await readContext()).toMatchObject({
        howItWorks: { promptId: guide.id, title: guide.title, content },
      });

      const title = 'Operator workflow epic';
      const epic = readResult<{ id: string }>(
        await call(origin, 'write', {
          operation: 'epics.create',
          body: { projectId: project.id, statusId: status.id, title },
        }),
      );
      const epicTarget = { target: { projectId: project.id }, params: { id: epic.id } };
      expect(
        readResult(await call(origin, 'read', { operation: 'epics.get', ...epicTarget })),
      ).toMatchObject({ id: epic.id, title });

      const sessionId = await exerciseAgentSession(
        origin,
        api.app,
        { projectId: project.id, agentId: agent.id, epicId: epic.id },
        'Summarize the home fixture work.',
      );

      // A question counts only in a session with a terminal, as in the question list.
      api.app
        .get(TerminalSessionRegistry)
        .create(
          sessionId,
          api.app.get(SessionsService).getActiveSessionForAgent(agent.id)!.tmuxSessionId!,
        );
      api.app.get(PendingAskUserQuestionService).set({
        projectId: project.id,
        agentId: agent.id,
        sessionId,
        claudeSessionId: 'fixture-provider-session',
        toolUseId: 'fixture-question',
        questions: [],
        now: Date.now(),
      });
      await api.storage.runInSyncTransaction(() => {
        for (let index = 0; index < 50; index++) {
          api.storage.createEpicInTransaction({
            projectId: project.id,
            statusId: status.id,
            title: `Workflow epic ${index}`,
            parentId: index === 0 ? epic.id : null,
            description: 'Details should stay out of progress reads.',
            data: null,
            tags: [],
          });
        }
      });
      const progress = await readProgress();
      expect(progress).toMatchObject({
        statuses: expect.arrayContaining([
          expect.objectContaining({
            id: status.id,
            label: status.label,
            topLevel: 50,
            subEpics: 1,
          }),
        ]),
        agents: [
          expect.objectContaining({ id: agent.id, sessionId, online: true, waitingQuestion: true }),
        ],
        waitingOnUser: {
          questions: 1,
          oldestQuestionAgeMs: expect.any(Number),
          vaultRequests: 0,
          items: [expect.objectContaining({ agentId: agent.id, sessionId, answerBy: 'user' })],
        },
      });
      api.app.get(TerminalSessionRegistry).dispose(sessionId);
      expect(progress).not.toHaveProperty('howItWorks');
      expect(progress.recentEpics.total).toBe(51);
      expect(progress.recentEpics.items).toHaveLength(20);
      expect(progress.recentEpics.items[0]).not.toHaveProperty('description');
      expect((await readProgress('99')).recentEpics.items).toHaveLength(50);
      expect((await readProgress(1)).recentEpics.items).toHaveLength(1);
      expect(readResult(await call(origin, 'read', { operation: 'projects.get', params }))).toEqual(
        { ...project, templateMetadata: null },
      );
      expect(
        readResult(await call(origin, 'read', { operation: 'projects.get-stats', params })),
      ).toEqual({ epicsCount: 51, agentsCount: 1 });

      const remove = { operation: 'epics.delete', ...epicTarget };
      readError(await call(origin, 'write', remove), { code: 'EFFECT_MISMATCH' });
      const deleted = await call(origin, 'destroy', remove);
      readError(await call(origin, 'read', { operation: 'epics.get', ...epicTarget }), {
        status: 404,
      });
      expect(readResult(deleted)).toEqual({ ok: true });
    });

    // A successful HTTP receipt alone cannot distinguish delivery to the two terminals.
    it('delivers only to the selected track owner when the same-named Main owner is online', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator track delivery');
      const projectId = project.id;
      const provider = await api.storage.createProvider({ name: 'opencode' });
      const { agent: main, config } = await seedAgent(api.storage, projectId, provider.id, {
        options: null,
        env: null,
      });
      await api.storage.updateAgent(main.id, { isProjectOwner: true });
      const track = await api.storage.createTrack(createTrackInput(projectId, 'inbox'));
      const copy = await api.storage.createAgent({
        projectId,
        trackId: track.id,
        profileId: main.profileId,
        providerConfigId: config.id,
        name: main.name,
      });
      await api.storage.updateTrack(track.id, { ownerAgentId: copy.id });
      const seedRunningSession = async (agentId: string, tmuxSessionName: string) => {
        const sessionId = randomUUID();
        await api.app.get(SessionRowStore).insertSession({
          agentId,
          sessionId,
          tmuxSessionName,
          epicId: null,
          providerName: provider.name,
          now: new Date().toISOString(),
          admit: () => undefined,
        });
        return { sessionId, tmuxSessionName };
      };
      const mainSession = await seedRunningSession(main.id, 'main-owner');
      const trackSession = await seedRunningSession(copy.id, 'inbox-owner');

      const params = { id: projectId };
      const context = readResult<ProjectProgressContext>(
        await call(origin, 'read', { operation: 'projects.get-context', params }),
      );
      expect(context.agents).toMatchObject([
        { id: main.id, name: main.name, isProjectOwner: true },
      ]);
      const selected = context.tracks.find(({ slug }) => slug === 'inbox');
      if (!selected) throw new Error('Missing inbox track in project context');
      expect(selected).toMatchObject({
        id: track.id,
        status: 'active',
        ownerAgentId: copy.id,
        agents: [{ id: copy.id, name: main.name }],
      });
      const progress = readResult<ProjectProgress>(
        await call(origin, 'read', { operation: 'projects.get-progress', params }),
      );
      expect(progress.agents).toMatchObject([
        { id: main.id, name: main.name, online: true, sessionId: mainSession.sessionId },
      ]);
      const group = progress.tracks.find(({ id }) => id === selected.id);
      expect(group?.ownerAgentId).toBe(selected.ownerAgentId);
      const owner = group?.agents.find(({ id }) => id === selected.ownerAgentId);
      if (!owner) throw new Error('Missing inbox owner in project progress');
      expect(owner).toMatchObject({
        id: copy.id,
        name: main.name,
        online: true,
        sessionId: trackSession.sessionId,
      });

      const found = readResult<{ operations: Array<{ id: string }> }>(
        await call(origin, 'find', { domain: 'agents', query: 'send-message' }),
      );
      const send = found.operations.find(({ id }) => id === 'agents.send-message');
      if (!send) throw new Error('Missing agents.send-message in Operator discovery');
      expect(send).toMatchObject({ effect: 'write', routing: 'project' });
      const terminal = jest.mocked(api.app.get(TerminalIOService));
      terminal.deliver.mockClear();
      terminal.deliverImmediate.mockClear();
      const marker = `track-delivery-${randomUUID()}`;
      const sent = await call(origin, 'write', {
        operation: send.id,
        params: { id: owner.id },
        body: { projectId, text: marker },
      });
      expect(readResult(sent)).toMatchObject({ status: 'delivered' });
      const deliveries = [...terminal.deliver.mock.calls, ...terminal.deliverImmediate.mock.calls];
      expect(deliveries.map(([target, text]) => [target.name, text])).toEqual([
        [trackSession.tmuxSessionName, marker],
      ]);
    });

    it('requires both time-entry headers and replays the receipt without a second vendor write', async () => {
      const { project } = await seedProject(
        api.storage,
        api.rootDir,
        'Operator time entry headers',
      );
      const connection = await connectFixtureJira(api.storage, project.id);
      const args = {
        operation: 'integrations.create-time-entry',
        params: { provider: 'jira', taskId: fixtureTaskId },
        query: { projectId: project.id, scopeKey: fixtureScopeKey },
        body: { startedAt: '2026-01-01T10:00:00Z', durationMs: 60_000 },
      };
      const epoch = { 'x-devchain-connection-epoch': String(connection.generation) };
      const key = { 'idempotency-key': 'fixture-entry' };
      const firstCall = vendor.calls.length;
      for (const headers of [
        undefined,
        epoch,
        key,
        { ...epoch, ...key, 'x-unexpected': 'value' },
      ]) {
        readError(await call(origin, 'write', { ...args, headers }), {
          code: 'VALIDATION_ERROR',
          details: { path: ['headers'] },
        });
      }
      expect(vendor.callsAfter(firstCall)).toEqual([]);

      const authenticated = { ...args, headers: { ...epoch, ...key } };
      const first = readResult(await call(origin, 'write', authenticated));
      expect(first).toMatchObject({ outcome: 'created', remoteEntryId: 'fixture-worklog' });
      expect(readResult(await call(origin, 'write', authenticated))).toEqual(first);
      expect(vendor.callsAfter(firstCall, { opPrefix: 'POST ' })).toEqual([
        expect.objectContaining({ op: `POST /rest/api/3/issue/${fixtureTaskId}/worklog` }),
      ]);
    });

    // The full app inventory is needed to validate examples against actual route contracts.
    it.each(briefingExamples('00000000-0000-4000-8000-000000000001'))(
      'matches the briefing example for $args.operation to the operation catalog',
      ({ effect, args }) => {
        const catalog = api.app.get(OperationCatalog);
        const entry = catalog.get(args.operation);
        if (!entry) throw new Error(`The briefing names an unknown operation: ${args.operation}`);

        expect(entry.effect).toBe(effect);
        expect(Object.keys(args.params ?? {}).sort()).toEqual([...entry.pathParams].sort());
        for (const field of ['query', 'body', 'headers'] as const) {
          expect(
            entry[field]?.validate(args[field] ?? {}) ?? { valid: args[field] === undefined },
          ).toMatchObject({ valid: true });
        }
      },
    );

    it('describes the exact local-only operation list and keeps integrations routed to home', async () => {
      const localOnlyIds = [
        'integrations.disconnect',
        'integrations.disconnect-legacy',
        'provider-auth.cancel-generation',
        'provider-auth.delete',
        'provider-auth.generate',
        'provider-auth.import-devin',
        'provider-auth.import-opencode',
        'provider-auth.release',
        'provider-auth.rename',
        'remotes.install-host',
        'remotes.list-ssh-keys',
        'remotes.list-ssh-public-keys',
      ];
      const operations = api.app.get(OperationCatalog).list();
      expect(operations.filter(({ localOnly }) => localOnly).map(({ id }) => id)).toEqual(
        localOnlyIds,
      );
      for (let offset = 0; offset < operations.length; offset += 10) {
        const ids = operations.slice(offset, offset + 10).map(({ id }) => id);
        expect(readResult(await call(origin, 'describe', { ids }))).toMatchObject({
          operations: ids.map((id) => ({ id, localOnly: localOnlyIds.includes(id) })),
        });
      }

      const integrations = operations.filter(({ path }) => path.startsWith('/api/integrations/'));
      expect(integrations.length).toBeGreaterThan(0);
      expect(integrations.filter(({ routing }) => routing !== 'home')).toEqual([]);
      expect(
        integrations.some(
          ({ method, path }) => method === 'PUT' && path === '/api/integrations/connections',
        ),
      ).toBe(false);
    });

    it('keeps internal host protocols and human access decisions out of discovery', async () => {
      const operations = api.app.get(OperationCatalog).list();
      expect(
        operations
          .filter(({ path }) => path === '/api/host' || path.startsWith('/api/host/'))
          .map(({ method, path }) => `${method} ${path}`)
          .sort(),
      ).toEqual(['GET /api/host/projects/:id/worktrees', 'GET /api/host/sync/device']);
      expect(
        operations.filter(
          ({ method, path }) =>
            (path.startsWith('/api/vault/') && method !== 'GET') ||
            /^\/api\/e2ee\/devices\/[^/]+\/verify$/.test(path) ||
            path === '/api/e2ee/pairing/complete' ||
            (method === 'PUT' && /^\/api\/e2ee\/devices\/[^/]+\/workspaces$/.test(path)),
        ),
      ).toEqual([]);

      expect(
        api.app
          .get(ControllerRouteInventory)
          .listRoutes()
          .find(
            ({ method, path }) => method === 'POST' && path === '/api/vault/requests/:id/approve',
          ),
      ).toMatchObject({ classification: 'excluded', exclusion: { reason: 'human-only' } });
      const excludedOperation = 'vault.approve-request';
      expect(readResult(await call(origin, 'find', { query: excludedOperation }))).toMatchObject({
        operations: [],
        total: 0,
      });
      readError(await call(origin, 'describe', { ids: [excludedOperation] }), {
        code: 'UNKNOWN_OPERATION',
      });
    });

    it('requires the destructive tool for subscriber requests that can arm or change a delete rule', async () => {
      const { project } = await seedProject(
        api.storage,
        api.rootDir,
        'Operator subscriber effects',
      );
      const body = {
        projectId: project.id,
        name: 'Delete rule fixture',
        enabled: false,
        eventName: 'epic.updated',
        actionType: 'delete_agent',
        actionInputs: {},
      };
      const mismatch = {
        code: 'EFFECT_MISMATCH',
        details: { expectedTool: 'devchain_operations_destroy' },
      };
      readError(await call(origin, 'write', { operation: 'subscribers.create', body }), mismatch);
      expect(await api.storage.listSubscribers(project.id)).toEqual([]);

      const rest = await api.app.inject({ method: 'POST', url: '/api/subscribers', payload: body });
      expect(rest.statusCode).toBe(201);
      const { id } = rest.json<{ id: string }>();
      const scope = { params: { id }, target: { projectId: project.id } };
      for (const [operation, patch] of [
        ['subscribers.toggle', { enabled: true }],
        ['subscribers.update', { name: 'Changed delete rule', enabled: true }],
        ['subscribers.update', { actionType: 'delete_agent', actionInputs: {} }],
      ] as const) {
        readError(await call(origin, 'write', { ...scope, operation, body: patch }), mismatch);
      }
      expect(await api.storage.getSubscriber(id)).toMatchObject({
        name: body.name,
        enabled: false,
        actionType: body.actionType,
      });

      const messageRule = {
        ...body,
        name: 'Message rule fixture',
        actionType: 'send_agent_message',
        actionInputs: { text: { source: 'custom', customValue: 'Fixture message' } },
      };
      expect(
        readResult(
          await call(origin, 'write', { operation: 'subscribers.create', body: messageRule }),
        ),
      ).toMatchObject(messageRule);
    });

    it('updates provider metadata through MCP while preserving its secret settings', async () => {
      // Exercise the HTTP boundary and inspect the stored row to detect unintended changes.
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator provider settings');
      const providerSecrets = {
        env: { FIXTURE_PROVIDER_KEY: 'fixture-provider-environment' },
        claudeLaunchSettingsJson: JSON.stringify({
          env: { FIXTURE_LAUNCH_KEY: 'fixture-launch-environment' },
          apiKeyHelper: 'fixture-launch-helper',
        }),
      };
      const provider = await api.storage.createProvider({ name: 'claude', ...providerSecrets });
      try {
        const args = { operation: 'providers.update', params: { id: provider.id } };
        const refusedFields = {
          env: null,
          claudeLaunchSettingsJson: null,
          envScopes: { FIXTURE_PROVIDER_KEY: [project.id] },
        };
        for (const [field, value] of Object.entries(refusedFields)) {
          readError(await call(origin, 'write', { ...args, body: { [field]: value } }), {
            code: 'SECRET_INPUT_REFUSED',
            details: { path: field },
          });
        }

        const update = await call(origin, 'write', { ...args, body: { autoCompactThreshold: 81 } });
        expect(readResult(update)).toMatchObject({
          id: provider.id,
          autoCompactThreshold: 81,
          env: { FIXTURE_PROVIDER_KEY: '[secret]' },
          claudeLaunchSettingsJson: '[secret]',
          envScopes: {},
        });
        expect(await api.storage.getProvider(provider.id)).toMatchObject({
          autoCompactThreshold: 81,
          ...providerSecrets,
        });
      } finally {
        await api.storage.deleteProvider(provider.id);
      }
    });

    it('keeps seeded secrets out of catalog reads, including template parts and error results', async () => {
      const { project, status } = await seedProject(
        api.storage,
        api.rootDir,
        'Operator secret fixture',
      );
      const provider = await seedSweepProvider(api.storage);
      const { agent, profile, config } = await seedAgent(
        api.storage,
        project.id,
        provider.id,
        secretFields,
        true,
      );
      const ids = {
        projectId: project.id,
        workspaceId: project.workspaceId,
        agentId: agent.id,
        profileId: profile.id,
        configId: config.id,
        providerId: provider.id,
        statusId: status.id,
      };
      const target = { projectId: project.id };
      const fixture = await seedSweepInputs(api, ids, origin);
      const secrets = { ...secretValues, ...fixture.secrets };

      const rawExport = await fetch(new URL(`/api/projects/${project.id}/export`, origin));
      expect(rawExport.status).toBe(200);
      const template = await rawExport.text();
      for (const secret of Object.values(secretValues)) expect(template).toContain(secret);
      const templatePath = join(api.rootDir, 'operator-fixture-template.json');
      await writeFile(templatePath, template);
      const rawBundled = await api.app.inject(`/api/templates/${bundledTemplateSlug}`);
      expect(rawBundled.statusCode).toBe(200);
      const bundled = rawBundled.json<BundledTemplate>();
      const templateVersion = bundled.content._manifest.version;

      const results = new Map<string, { text: string; isError: boolean; multipart: boolean }>();
      const skipped = { id: [] as string[], input: [] as string[] };
      const preflightEnv = jest.replaceProperty(process, 'env', {
        ...process.env,
        SKIP_PREFLIGHT: '1',
      });
      try {
        for (const operation of api.app.get(OperationCatalog).list()) {
          const prepared = readArgsForFixture(operation, {
            ...fixture,
            rootPath: project.rootPath,
            status,
            templatePath,
            templateVersion,
          });
          if (!prepared) continue;
          if ('missing' in prepared) {
            skipped[prepared.missing].push(operation.id);
            continue;
          }
          const { args } = prepared;
          const result = await call(origin, 'read', args);
          const firstText = result.content[0].text;
          const multipart = !result.isError && firstText.includes(RESULT_PART_TRAILER);
          const text = multipart ? await readAllParts(origin, args, result) : firstText;
          assertScrubbed(args.operation, text, secrets);
          if (result.isError) {
            const error = JSON.parse(text);
            expect({ operation: args.operation, error }).not.toMatchObject({
              error: {
                code: expect.stringMatching(
                  /^(UNKNOWN_OPERATION|VALIDATION_ERROR|EFFECT_MISMATCH|TARGET_.*|OPERATOR_ROUTE_MISMATCH)$/,
                ),
              },
            });
          }
          results.set(args.operation, { text, isError: Boolean(result.isError), multipart });
        }
      } finally {
        preflightEnv.restore();
      }
      // A read that the fixture cannot call is listed with the entity that it needs. A new read
      // with an input that the fixture does not resolve fails here: it cannot pass without a call.
      expect({ id: [...skipped.id].sort(), input: skipped.input }).toEqual({
        id: [...sweepReadsWithoutEntity].sort(),
        input: [],
      });

      const resultFor = (id: string) => {
        const result = results.get(id);
        if (!result) throw new Error(`The seeded reads did not exercise ${id}`);
        expect(result.isError).toBe(false);
        return JSON.parse(result.text);
      };
      expect(resultFor('projects.get-context')).toMatchObject({
        project: { id: project.id },
        howItWorks: { promptId: fixture.ids.promptId },
      });
      expect(resultFor('projects.get-progress')).toMatchObject({
        project: { id: project.id },
        recentEpics: { items: [expect.objectContaining({ id: fixture.ids.epicId })], total: 1 },
        agentReports: {
          items: [{ reportId: fixture.ids.reportId, summary: 'Synthetic owner reply.' }],
        },
      });
      expect(resultFor('sessions.get-final-response')).toMatchObject({
        reportId: fixture.ids.reportId,
        sessionId: fixture.ids.sessionId,
        text: 'Synthetic owner reply.',
      });
      expect(resultFor('projects.list-progress')).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ id: project.id, remote: null, live: expect.any(Object) }),
        ]),
      });
      expect(resultFor('preflight.check')).toMatchObject({
        overall: 'pass',
        checks: [{ name: 'preflight', message: 'Preflight checks skipped (test mode)' }],
      });
      expect(resultFor('provider-usage.get')).toMatchObject({
        accounts: expect.any(Array),
        config: api.app.get(SettingsService).getProviderUsageConfig(),
      });
      expect(resultFor('projects.import')).toMatchObject({
        dryRun: true,
        counts: { toDelete: { agents: 1 } },
      });
      expect(await api.storage.getProject(project.id)).toEqual(project);
      expect(await api.storage.getAgent(agent.id)).toEqual(agent);
      expect(resultFor('provider-configs.get')).toMatchObject(redacted);
      expect(resultFor('profiles.list-provider-configs')).toMatchObject([redacted]);
      expect(resultFor('agents.get')).toMatchObject({ providerConfig: { options: '[secret]' } });
      expect(resultFor('projects.export')).toMatchObject(templateRedacted);
      expect(resultFor('projects.export-with-overrides')).toMatchObject(templateRedacted);
      expect(resultFor('projects.preview-setup')).toMatchObject({ payload: templateRedacted });
      expect(resultFor('templates.preview')).toMatchObject(templateRedacted);
      expect(resultFor('providers.get')).toMatchObject({
        env: { FIXTURE_PROVIDER_KEY: '[secret]' },
        claudeLaunchSettingsJson: '[secret]',
      });
      expect(resultFor('vault.get-status')).toMatchObject({
        recoveryCodePending: true,
        recoveryCode: '[secret]',
      });
      expect(resultFor('vault.list-entries')).toContainEqual(
        expect.objectContaining({ id: fixture.ids.vaultEntryId, name: 'FIXTURE_SWEEP_VALUE' }),
      );
      expect(resultFor('provider-auth.list')).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ id: fixture.providerLoginId })]),
      });
      const token = await enableRemoteAccess();
      for (const operation of ['vault.get-status', 'vault.list-entries', 'provider-auth.list']) {
        const remote = await call(origin, 'read', { operation }, token);
        assertScrubbed(operation, remote.content[0].text, secrets);
        expect(readResult(remote)).toEqual(resultFor(operation));
      }
      expect(resultFor('vm-providers.list')).toMatchObject({
        items: [expect.objectContaining({ id: fixture.ids.vmProviderId })],
      });
      expect(resultFor('integrations.list-connections')).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ provider: 'jira', connectionId: fixture.ids.connectionId }),
        ]),
      });
      expect(resultFor('remotes.list')).toMatchObject({
        items: [expect.objectContaining({ id: fixture.ids.remoteId })],
      });
      expect(resultFor('settings.get')).toMatchObject({
        registry: { url: '[secret]' },
        registryTemplates: {
          [project.id]: { ...fixtureRegistryMetadata, registryUrl: '[secret]' },
        },
      });
      expect(resultFor('projects.preview-template-upgrade')).toMatchObject({
        success: false,
        mutationStarted: false,
        error: '[secret]',
      });
      expect(results.get('templates.get')).toMatchObject({
        isError: false,
        multipart: true,
        text: formatToolResultText(expectedBundledTemplate(bundled)),
      });

      const missing = await call(origin, 'read', {
        operation: 'provider-configs.get',
        params: { id: randomUUID() },
        target,
      });
      readError(missing, { status: 404 });
      assertScrubbed('provider-configs.get error', missing.content[0].text, secrets);

      const update = { operation: 'provider-configs.update', params: { id: config.id }, target };
      const refusedUpdates = {
        env: { FIXTURE_SETTING: 'replacement-environment' },
        options: '--fixture-note replacement-options',
        description: 'replacement-description',
      };
      for (const [field, value] of Object.entries(refusedUpdates)) {
        const result = await call(origin, 'write', { ...update, body: { [field]: value } });
        readError(result, { code: 'SECRET_INPUT_REFUSED', details: { path: field } });
        assertScrubbed(`provider-configs.update ${field} error`, result.content[0].text, secrets);
      }
      const renamed = await call(origin, 'write', {
        ...update,
        body: { name: 'Renamed fixture config' },
      });
      expect(readResult(renamed)).toMatchObject({ name: 'Renamed fixture config', ...redacted });
      assertScrubbed('provider-configs.update', renamed.content[0].text, secrets);
      expect(await api.storage.getProfileProviderConfig(config.id)).toMatchObject({
        name: 'Renamed fixture config',
        ...secretFields,
      });
    }, 30_000);

    it('admits a bearer for the core loop and stops admitting it when remote access is disabled', async () => {
      const { project, status } = await seedProject(api.storage, api.rootDir, 'Operator bearer');
      const token = await enableRemoteAccess();

      const list = { operation: 'projects.list' };
      expect(readResult(await call(origin, 'read', list, token))).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ id: project.id })]),
      });
      const epic = readResult<{ id: string }>(
        await call(
          origin,
          'write',
          {
            operation: 'epics.create',
            body: { projectId: project.id, statusId: status.id, title: 'Bearer-created epic' },
          },
          token,
        ),
      );
      expect(
        readResult(
          await call(
            origin,
            'read',
            {
              operation: 'epics.get',
              target: { projectId: project.id },
              params: { id: epic.id },
            },
            token,
          ),
        ),
      ).toMatchObject({ id: epic.id, title: 'Bearer-created epic' });
      expect((await setRemoteAccess(false)).status).toBe(200);
      expect((await postTool(origin, 'read', list, token)).status).toBe(404);
    });

    it('lets a bearer read and update integrations and import and read an epic link', async () => {
      const { project, status } = await seedProject(
        api.storage,
        api.rootDir,
        'Operator bearer integrations',
      );
      const connection = await connectFixtureJira(api.storage, project.id);
      await api.storage.updateIntegrationConnectionSyncSettingById(connection.id, true);
      const token = await enableRemoteAccess();
      const listConnections = {
        operation: 'integrations.list-connections',
        query: { projectId: project.id },
      };
      const jira = { provider: 'jira', connectionId: connection.id, connected: true };
      expect(readResult(await call(origin, 'read', listConnections, token))).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ ...jira, subtaskSyncEnabled: true }),
        ]),
      });

      expect(
        readResult(
          await call(
            origin,
            'write',
            {
              operation: 'integrations.update-sync-settings',
              params: { provider: 'jira' },
              body: { projectId: project.id, subtaskSyncEnabled: false },
            },
            token,
          ),
        ),
      ).toMatchObject({ ...jira, subtaskSyncEnabled: false });
      expect(
        await api.storage.getIntegrationConnection({ projectId: project.id, provider: 'jira' }),
      ).toMatchObject({ id: connection.id, subtaskSyncEnabled: false });

      const webUrl = `${JIRA_SITE}/browse/${fixtureTaskId}`;
      const imported = readResult<{ epic: { id: string; projectId: string }; created: boolean }>(
        await call(
          origin,
          'write',
          {
            operation: 'epics.import-external-task',
            body: {
              projectId: project.id,
              statusId: status.id,
              agentId: null,
              title: 'Bearer-imported Jira task',
              description: null,
              remote: {
                provider: 'jira',
                scopeKey: fixtureScopeKey,
                taskId: fixtureTaskId,
                remoteKey: fixtureTaskId,
                title: 'Remote fixture task',
                description: null,
                webUrl,
                workAreaId: 'p1',
                workAreaName: 'Engineering',
                statusName: 'In Progress',
              },
            },
          },
          token,
        ),
      );
      expect(imported).toMatchObject({
        created: true,
        epic: { id: expect.any(String), projectId: project.id },
      });
      expect(
        readResult(
          await call(
            origin,
            'read',
            { operation: 'epics.list-external-sources', params: { id: imported.epic.id } },
            token,
          ),
        ),
      ).toMatchObject({ items: [{ provider: 'jira', remoteTaskId: fixtureTaskId, webUrl }] });
    });

    it('dispatches the 12 local-only operations only for local callers', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator local only');
      const connection = await connectFixtureJira(api.storage, project.id);
      const { project: legacyProject } = await seedProject(api.storage, api.rootDir, 'Legacy Jira');
      const legacy = await connectFixtureJira(api.storage, legacyProject.id);
      api.sqlite
        .prepare('UPDATE integration_connections SET project_id = NULL WHERE id = ?')
        .run(legacy.id);
      const vault = api.app.get(ProviderAuthVaultService);
      const login = await vault.createStatic({
        provider: 'claude',
        label: 'Operator local login',
        token: 'fixture-local-provider-login',
      });
      const token = await enableRemoteAccess();
      const authConfig = { XDG_DATA_HOME: join(api.rootDir, 'operator-data') };
      const devinPath = devinPcCredentialsPath(authConfig, api.rootDir);
      await mkdir(dirname(devinPath), { recursive: true });
      await writeFile(devinPath, 'windsurf_api_key = "fixture-devin-login"\n');

      const providerParams = { id: login.id };
      const disconnected = { provider: 'jira', connected: false };
      const operations: Array<{
        tool: Tool;
        args: OperationCallArgs;
        expected: object;
        routeError?: true;
      }> = [
        {
          tool: 'destroy',
          args: {
            operation: 'integrations.disconnect',
            params: { provider: 'jira' },
            query: { projectId: project.id },
          },
          expected: disconnected,
        },
        {
          tool: 'destroy',
          args: {
            operation: 'integrations.disconnect-legacy',
            params: { connectionId: legacy.id },
          },
          expected: disconnected,
        },
        {
          tool: 'write',
          args: {
            operation: 'provider-auth.cancel-generation',
            params: { generationId: randomUUID() },
          },
          expected: {
            status: 404,
            code: 'not_found',
            message: expect.stringContaining('generation'),
          },
          routeError: true,
        },
        {
          tool: 'write',
          args: { operation: 'provider-auth.generate', body: { provider: 'fixture-unsupported' } },
          expected: {
            status: 400,
            code: 'validation_error',
            details: { reason: 'provider_not_supported' },
          },
          routeError: true,
        },
        {
          tool: 'write',
          args: {
            operation: 'provider-auth.import-devin',
            body: { label: 'Imported fixture login' },
          },
          expected: { provider: 'devin', label: 'Imported fixture login' },
        },
        {
          tool: 'write',
          args: { operation: 'provider-auth.import-opencode', body: { providerIds: ['fixture'] } },
          expected: { results: [{ providerId: 'fixture', outcome: 'imported' }] },
        },
        {
          tool: 'write',
          args: {
            operation: 'provider-auth.rename',
            params: providerParams,
            body: { label: 'Renamed' },
          },
          expected: { id: login.id, label: 'Renamed' },
        },
        {
          tool: 'write',
          args: { operation: 'provider-auth.release', params: providerParams },
          expected: { entry: { id: login.id }, pullStatus: 'not-needed' },
        },
        {
          tool: 'destroy',
          args: { operation: 'provider-auth.delete', params: providerParams },
          expected: { ok: true },
        },
        {
          tool: 'write',
          args: {
            operation: 'remotes.install-host',
            body: {
              address: 'vm.example.test',
              minDiskGib: 8,
              ssh: { user: 'operator', keyName: randomUUID() },
            },
          },
          expected: {
            status: 400,
            code: 'validation_error',
            details: {
              reason: expect.stringMatching(
                /^(claim_(home_path|user_name)_invalid|ssh_key_unavailable)$/,
              ),
            },
          },
          routeError: true,
        },
        {
          tool: 'read',
          args: { operation: 'remotes.list-ssh-keys' },
          expected: { available: true, keys: [] },
        },
        {
          tool: 'read',
          args: { operation: 'remotes.list-ssh-public-keys' },
          expected: { available: true, keys: [] },
        },
      ];

      const env = jest.replaceProperty(process, 'env', { ...process.env, ...authConfig });
      const readOpencode = jest
        .spyOn(api.app.get(OpencodePcLoginsReader), 'read')
        .mockResolvedValue({
          fixture: { type: 'api', key: 'fixture-key' },
        });
      const sshKeys = api.app.get(SshKeyService);
      const listSshKeys = jest.spyOn(sshKeys, 'list').mockResolvedValue([]);
      const listSshPublicKeys = jest.spyOn(sshKeys, 'listPublic').mockResolvedValue([]);
      try {
        for (const { tool, args } of operations) {
          readError(await call(origin, tool, args, token), {
            status: 403,
            code: 'LOCAL_CALLER_REQUIRED',
            message: `"${args.operation}" requires a local caller.`,
          });
        }
        expect(await api.storage.getIntegrationConnectionById(connection.id)).toEqual(connection);
        expect(await vault.get(login.id)).toEqual(login);
        expect(listSshKeys).not.toHaveBeenCalled();

        for (const { tool, args, expected, routeError } of operations) {
          const result = await call(origin, tool, args);
          if (routeError) readError(result, expected);
          else expect(readResult(result)).toMatchObject(expected);
        }
        expect(await api.storage.getIntegrationConnectionById(connection.id)).toBeNull();
        expect(await vault.list()).not.toContainEqual(expect.objectContaining({ id: login.id }));
        expect(listSshKeys).toHaveBeenCalledTimes(1);
      } finally {
        listSshPublicKeys.mockRestore();
        listSshKeys.mockRestore();
        readOpencode.mockRestore();
        env.restore();
      }
    });

    it('applies the integration bind guard to both local and token callers', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator non-loopback bind');
      const args = { operation: 'integrations.list-connections', query: { projectId: project.id } };
      const token = await enableRemoteAccess();
      const env = jest.replaceProperty(process, 'env', { ...process.env, HOST: '0.0.0.0' });
      resetEnvConfig();
      try {
        for (const bearer of [undefined, token]) {
          readError(await call(origin, 'read', args, bearer), {
            status: 403,
            code: 'forbidden',
            details: { code: 'INTEGRATIONS_UNAVAILABLE', reason: 'non_loopback_host' },
          });
        }
      } finally {
        env.restore();
        resetEnvConfig();
      }
    });

    it('describes Reset and Destroy with the sign-ins that are lost', async () => {
      for (const id of ['remotes.reset', 'remotes.destroy-vm']) {
        const described = await call(origin, 'describe', { ids: [id] });
        expect(JSON.stringify(readResult(described))).toContain(VM_SIGN_INS_LOST_TEXT);
      }
    });

    it('requires the destructive tool for VM operations that can remove or overwrite data', async () => {
      // The MCP boundary must reject the wrong tool before dispatching to any VM handler.
      const id = randomUUID();
      const projectId = randomUUID();
      const destructiveCalls = [
        { operation: 'remotes.reset', params: { id } },
        { operation: 'remotes.destroy-vm', params: { id } },
        { operation: 'remotes.retry-operation', params: { operationId: id } },
        { operation: 'remotes.cancel-operation', params: { operationId: id } },
        { operation: 'remotes.force-sync', params: { id }, body: { projectId, source: 'vm' } },
        { operation: 'remotes.detach', params: { id }, body: { projectId, force: true } },
        {
          operation: 'remotes.disconnect-all',
          params: { id },
          body: { projects: [{ projectId }], force: true },
        },
      ];
      for (const args of destructiveCalls) {
        readError(await call(origin, 'write', args), {
          code: 'EFFECT_MISMATCH',
          details: { expectedTool: 'devchain_operations_destroy' },
        });
      }
      readError(
        await call(origin, 'destroy', {
          operation: 'remotes.detach',
          params: { id },
          body: { projectId },
        }),
        { code: 'EFFECT_MISMATCH', details: { expectedTool: 'devchain_operations_write' } },
      );
    });

    it('refuses remote API keys and SSH credentials before handing a request to the controller', async () => {
      readError(
        await call(origin, 'write', {
          operation: 'remotes.register',
          body: { apiKey: 'fixture-api-key' },
        }),
        { code: 'SECRET_INPUT_REFUSED', details: { path: 'apiKey' } },
      );
      for (const field of ['password', 'privateKey', 'passphrase', 'sudoPassword']) {
        const body = { ssh: { user: 'operator', [field]: 'fixture-secret' } };
        readError(await call(origin, 'write', { operation: 'remotes.install-host', body }), {
          code: 'SECRET_INPUT_REFUSED',
          details: { path: `ssh.${field}` },
        });
        readError(
          await call(origin, 'destroy', {
            operation: 'remotes.retry-operation',
            params: { operationId: randomUUID() },
            body,
          }),
          { code: 'SECRET_INPUT_REFUSED', details: { path: `ssh.${field}` } },
        );
      }
    });

    it('refuses to save a login of a VM as a new one, which needs a person', async () => {
      const remote = await api.storage.createRemote({
        name: 'Operator save fixture',
        kind: 'address',
        baseUrl: 'https://remote-save.example.test',
      });
      try {
        const login = { name: 'codex', id: 'a'.repeat(32) };
        const operation = await api.storage.createRemoteOperation({
          kind: 'reset_vm',
          remoteId: remote.id,
          projectId: null,
          steps: [],
          details: { familyPull: { unsavedLogins: [{ ...login, savable: true }] } },
        });
        await api.storage.updateRemoteOperation(operation.id, { state: 'failed' });
        const before = await api.storage.getRemoteOperation(operation.id);
        const entries = await api.storage.listProviderAuthEntries();
        readError(
          await call(origin, 'destroy', {
            operation: 'remotes.retry-operation',
            params: { operationId: operation.id },
            body: { vm: { saveAsNewLogins: [login] } },
          }),
          { code: 'SECRET_INPUT_REFUSED', details: { path: 'vm.saveAsNewLogins' } },
        );
        expect(await api.storage.getRemoteOperation(operation.id)).toEqual(before);
        expect(await api.storage.listProviderAuthEntries()).toEqual(entries);
      } finally {
        await api.storage.deleteRemote(remote.id);
      }
    });

    it('masks registry URLs recorded in host installation diagnostics', async () => {
      // The persisted operation feeds the real HTTP result, where masking is applied.
      const remote = await api.storage.createRemote({
        name: 'Operator diagnostic fixture',
        kind: 'address',
        baseUrl: 'https://remote-diagnostics.example.test',
      });
      try {
        const message = 'Cannot reach https://registry.example.test/?token=fixture-registry-secret';
        const operation = await api.storage.createRemoteOperation({
          kind: 'install_host',
          remoteId: remote.id,
          projectId: null,
          steps: [
            {
              id: 'check',
              label: 'Check the VM requirements',
              state: 'failed',
              startedAt: null,
              endedAt: null,
              error: { code: 'HOST_INSTALL_CHECK_FAILED', message },
            },
          ],
          details: {
            install: { tail: message },
            checkWarnings: [message],
            cancelError: { code: 'HOST_JOIN_CANCEL_FAILED', message },
          },
        });
        const rest = await api.app.inject(`/api/remotes/operations/${operation.id}`);
        expect(rest.statusCode).toBe(200);
        expect(rest.json().details.cancelError).toEqual({
          code: 'HOST_JOIN_CANCEL_FAILED',
          message,
        });
        const expected = {
          id: operation.id,
          details: {
            install: { tail: '[secret]' },
            checkWarnings: ['[secret]'],
            cancelError: { code: 'HOST_JOIN_CANCEL_FAILED', message: '[secret]' },
          },
          steps: [
            expect.objectContaining({
              error: { code: 'HOST_INSTALL_CHECK_FAILED', message: '[secret]' },
            }),
          ],
        };
        expect(
          readResult(
            await call(origin, 'read', {
              operation: 'remotes.get-operation',
              params: { operationId: operation.id },
            }),
          ),
        ).toMatchObject(expected);
        expect(
          readResult(
            await call(origin, 'read', {
              operation: 'remotes.list-operations',
              query: { limit: '1' },
            }),
          ),
        ).toMatchObject({ items: [expected] });
      } finally {
        await api.storage.deleteRemote(remote.id);
      }
    });

    it.each(['MCP', 'REST'] as const)('returns rollback failures through %s', async (transport) => {
      // Only SSH is simulated so storage, cancellation and both HTTP error formatters run.
      const remote = await api.storage.createRemote({
        name: `Operator rollback fixture ${transport}`,
        kind: 'address',
        baseUrl: 'https://remote-rollback.example.test',
      });
      const operationId = randomUUID();
      const runner = api.app.get(RemoteOperationRunner);
      const install = api.app.get(InstallHostOperation);
      const code = 'HOST_JOIN_CANCEL_FAILED';
      const message = 'Could not stop the install using registry token fixture-rollback-secret';
      const expectedMessage = transport === 'MCP' ? '[secret]' : message;
      let markCheckStarted!: () => void;
      const checkStarted = new Promise<void>((resolve) => {
        markCheckStarted = resolve;
      });
      const session: SshSession = {
        fingerprint: 'SHA256:fixture',
        exec: async (_command, _stdin, options) => {
          const signal = options?.signal;
          if (!signal) throw new Error('Expected the install check cancellation signal');
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('SSH check interrupted')), {
              once: true,
            });
            markCheckStarted();
          });
        },
        uploadTemp: async () => {
          throw new Error('Unexpected install upload');
        },
      };
      const ssh = jest
        .spyOn(api.app.get(SshRunner), 'withSession')
        .mockImplementationOnce((_options, use) => use(session))
        .mockImplementationOnce((_options, use) => use(session))
        .mockRejectedValue(new RemoteOperationStepRefusedError(code, message));
      install.seedCredentials(operationId, { user: 'operator', password: 'fixture-password' });

      const cancel = async (expected: object) => {
        if (transport === 'MCP') {
          readError(
            await call(origin, 'destroy', {
              operation: 'remotes.cancel-operation',
              params: { operationId },
            }),
            { status: 409, ...expected },
          );
        } else {
          const response = await api.app.inject({
            method: 'POST',
            url: `/api/remotes/operations/${operationId}/cancel`,
          });
          expect(response.statusCode).toBe(409);
          expect(response.json()).toMatchObject(expected);
        }
      };

      try {
        await runner.start({
          id: operationId,
          kind: 'install_host',
          remoteId: remote.id,
          projectId: null,
          details: { address: 'remote-rollback.example.test', installStopRequired: true },
        });
        await checkStarted;
        await cancel({
          code: 'conflict',
          details: {
            code: 'REMOTE_OPERATION_CANCEL_FAILED',
            operationId,
            error: { code, message: expectedMessage },
          },
        });
        await cancel({ code, message: expectedMessage });
      } finally {
        await install.interrupt(operationId);
        await runner.whenIdle(operationId);
        install.forget(operationId);
        ssh.mockRestore();
        await api.storage.deleteRemote(remote.id);
      }
    });

    it('accepts the text form of every numeric or boolean query field', () => {
      // REST sends query values as text and the handlers coerce them.
      const typesOf = (schema: unknown): string[] => {
        if (schema === null || typeof schema !== 'object') return [];
        const { type, anyOf, oneOf } = schema as {
          type?: string | string[];
          anyOf?: unknown[];
          oneOf?: unknown[];
        };
        return [
          [type ?? []].flat(),
          (anyOf ?? []).flatMap(typesOf),
          (oneOf ?? []).flatMap(typesOf),
        ].flat();
      };
      const offenders = (kinds: string[]) =>
        api.app
          .get(OperationCatalog)
          .list()
          .flatMap(({ id, query }) =>
            Object.entries(query?.jsonSchema.properties ?? {})
              .filter(([, schema]) => {
                const allowed = typesOf(schema);
                return kinds.some((kind) => allowed.includes(kind)) && !allowed.includes('string');
              })
              .map(([field]) => `${id}.${field}`),
          );
      expect(offenders(['number', 'integer', 'boolean'])).toEqual([]);
    });

    it('refuses the readiness check through the read tool before file sync starts', async () => {
      const ensureAvailable = jest
        .spyOn(api.app.get(FileSyncHandoff), 'ensureAvailable')
        .mockResolvedValue(undefined);
      try {
        readError(await call(origin, 'read', { operation: 'remotes.check-readiness' }), {
          code: 'EFFECT_MISMATCH',
          details: { expectedTool: 'devchain_operations_write' },
        });
        expect(ensureAvailable).not.toHaveBeenCalled();

        expect(
          readResult(await call(origin, 'write', { operation: 'remotes.check-readiness' })),
        ).toMatchObject({ syncthing: { ok: true } });
        expect(ensureAvailable).toHaveBeenCalledTimes(1);
      } finally {
        ensureAvailable.mockRestore();
      }
    });

    it('describes every operation with the JSON Schemas of the catalog', async () => {
      const operations = api.app.get(OperationCatalog).list();
      for (let start = 0; start < operations.length; start += 10) {
        const batch = operations.slice(start, start + 10);
        const described = readResult<{ operations: Array<Record<string, unknown>> }>(
          await call(origin, 'describe', { ids: batch.map(({ id }) => id) }),
        );
        expect(
          described.operations.map(({ id, query, body, headers }) => ({
            id,
            query,
            body,
            headers,
          })),
        ).toEqual(
          batch.map(({ id, query, body, headers }) => ({
            id,
            query: query?.jsonSchema,
            body: body?.jsonSchema,
            headers: headers?.jsonSchema,
          })),
        );
      }
    });

    it('reassembles a project export from a single read', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator export pagination');
      const prompt = await api.storage.createPrompt({
        projectId: project.id,
        title: 'Long export prompt',
        content: 'Résumé ☕ — a line in the exported prompt.\n'.repeat(4_000),
        tags: [],
      });
      const exported = jest.spyOn(api.app.get(ProjectsService), 'exportProject');
      try {
        const text = await readAllParts(origin, {
          operation: 'projects.export',
          params: { id: project.id },
          target: { projectId: project.id },
        });
        expect(text).toContain(prompt.content);
        expect(exported).toHaveBeenCalledTimes(1);
      } finally {
        exported.mockRestore();
      }
    });

    it('reassembles a long prompt from all parts of its read result', async () => {
      const { project } = await seedProject(api.storage, api.rootDir, 'Operator pagination');
      const prompt = await api.storage.createPrompt({
        projectId: project.id,
        title: 'Long fixture prompt',
        content: 'Résumé ☕ — a line in the fixture prompt.\n'.repeat(3_000),
        tags: [],
      });
      const assembled = await readAllParts(origin, {
        operation: 'prompts.get',
        params: { id: prompt.id },
        target: { projectId: project.id },
      });
      const [metadata, moved] = assembled.split('\n===== content =====\n');
      expect(JSON.parse(metadata)).toMatchObject({ id: prompt.id, title: prompt.title });
      expect(moved).toBe(`${prompt.content}\n===== end content =====`);
    });

    it('preserves direct REST handling of extra keys and rejects the same input through MCP', async () => {
      const { project, status } = await seedProject(
        api.storage,
        api.rootDir,
        'Operator REST parity',
      );
      const body = {
        projectId: project.id,
        statusId: status.id,
        title: 'Extra key fixture',
        extra: true,
      };
      const rest = await fetch(new URL('/api/epics', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(rest.status).toBe(201);
      const created = await rest.json();
      expect(created).toMatchObject({ title: body.title, projectId: project.id });
      expect(created).not.toHaveProperty('extra');
      readError(await call(origin, 'write', { operation: 'epics.create', body }), {
        code: 'VALIDATION_ERROR',
      });
      expect((await api.storage.listEpics(project.id)).items).toHaveLength(1);
    });

    describe.each(Object.entries(fixtureRegistryUrls))('registry URL with %s', (_form, url) => {
      let projectId: string;
      const metadata = { ...fixtureRegistryMetadata, registryUrl: url };

      beforeAll(async () => {
        const { project } = await seedProject(api.storage, api.rootDir, 'Tracked registry project');
        projectId = project.id;
        const direct = await api.app.inject({
          method: 'PUT',
          url: '/api/settings',
          payload: { registry: { url } },
        });
        expect(direct.statusCode).toBe(200);
        expect(direct.json()).toMatchObject({ registry: { url } });
        await api.app.get(SettingsService).setProjectTemplateMetadata(projectId, metadata);
      });

      it('masks the registry status URL and exposes availability', async () => {
        const result = await call(origin, 'read', { operation: 'registry.get-status' });
        assertScrubbed('registry.get-status', result.content[0].text, fixtureRegistrySecrets);
        expect(readResult(result)).toEqual({ available: expect.any(Boolean), url: '[secret]' });
      });

      it('masks both settings URL fields while REST returns the stored values', async () => {
        const result = await call(origin, 'read', { operation: 'settings.get' });
        assertScrubbed('settings.get', result.content[0].text, fixtureRegistrySecrets);
        expect(readResult(result)).toMatchObject({
          registry: { url: '[secret]' },
          registryTemplates: { [projectId]: { ...metadata, registryUrl: '[secret]' } },
        });
        const direct = await api.app.inject('/api/settings');
        expect(direct.statusCode).toBe(200);
        expect(direct.json()).toMatchObject({
          registry: { url },
          registryTemplates: { [projectId]: metadata },
        });
      });

      it('masks both URLs in the result of an unrelated settings update', async () => {
        const cacheDir = join(api.rootDir, 'operator-registry-cache', projectId);
        const result = await call(origin, 'write', {
          operation: 'settings.update',
          body: { registry: { cacheDir } },
        });
        assertScrubbed('settings.update', result.content[0].text, fixtureRegistrySecrets);
        expect(readResult(result)).toMatchObject({
          registry: { cacheDir, url: '[secret]' },
          registryTemplates: { [projectId]: { ...metadata, registryUrl: '[secret]' } },
        });
        expect((await api.app.inject('/api/settings')).json()).toMatchObject({
          registry: { cacheDir, url },
          registryTemplates: { [projectId]: metadata },
        });
      });

      it('refuses the registry URL and template metadata without changing either', async () => {
        const before = (await api.app.inject('/api/settings')).json();
        const replacement =
          url === fixtureRegistryUrls.query
            ? fixtureRegistryUrls.credentials
            : fixtureRegistryUrls.query;
        // The UI has no control for either field, so each refusal names the way that exists.
        for (const [path, body, guidance] of [
          ['registry.url', { registry: { url: replacement } }, 'PUT /api/settings'],
          [
            'registryTemplates',
            { registryTemplates: { [projectId]: { ...metadata, registryUrl: replacement } } },
            'Template operations maintain',
          ],
        ] as const) {
          readError(await call(origin, 'write', { operation: 'settings.update', body }), {
            code: 'SECRET_INPUT_REFUSED',
            message: expect.stringContaining(guidance),
            details: { path },
          });
          expect((await api.app.inject('/api/settings')).json()).toEqual(before);
        }
      });
    });

    it('describes the template metadata URL as a schema field', async () => {
      const described = await call(origin, 'describe', { ids: ['settings.update'] });
      expect(readResult(described)).toMatchObject({
        operations: [
          {
            id: 'settings.update',
            description: expect.stringMatching(
              /^(?!.*\bUI\b).*PUT \/api\/settings.*Template operations maintain registryTemplates/s,
            ),
            body: {
              properties: {
                registryTemplates: {
                  additionalProperties: { properties: { registryUrl: expect.any(Object) } },
                },
              },
            },
          },
        ],
      });
    });

    describe('registry diagnostics', () => {
      let projectId: string;
      const registryUrl = fixtureRegistryUrls.query;
      const slug = bundledTemplateSlug;
      const version = '1.2.3';

      beforeAll(async () => {
        const { project } = await seedProject(api.storage, api.rootDir, 'Registry upgrade project');
        projectId = project.id;
        const settings = api.app.get(SettingsService);
        await settings.updateSettings({ registry: { url: registryUrl } });
        await settings.setProjectTemplateMetadata(projectId, {
          ...fixtureRegistryMetadata,
          registryUrl,
        });
      });

      async function callWithRegistryResponse(
        tool: Tool,
        args: OperationCallArgs,
        response: Response,
      ) {
        const fetch = operatorFetch.getMockImplementation()!;
        operatorFetch.mockImplementation((input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          return url.hostname === fixtureRegistrySecrets.registryHost
            ? Promise.resolve(response)
            : fetch(input, init);
        });
        try {
          return await call(origin, tool, args);
        } finally {
          operatorFetch.mockImplementation(fetch);
        }
      }

      const downloads = [
        ['registry.download-template', () => ({ params: { slug, version } })],
        [
          'projects.create-from-registry',
          () => ({
            body: {
              slug,
              version,
              projectName: 'Fixture registry import',
              rootPath: join(api.rootDir, 'registry-import'),
            },
          }),
        ],
      ] as const;

      it.each([
        ['registry.list-templates', 'read', () => ({})],
        ['registry.get-template', 'read', () => ({ params: { slug } })],
        ...downloads.map(([operation, args]) => [operation, 'write', args] as const),
      ] as const)('masks a URL echoed in %s failure text', async (operation, tool, args) => {
        const result = await callWithRegistryResponse(
          tool,
          { operation, ...args() },
          new Response(null, { status: 502, statusText: `Could not reach ${registryUrl}` }),
        );
        assertScrubbed(operation, result.content[0].text, fixtureRegistrySecrets);
        readError(result, { status: 502, code: 'registry_error', message: '[secret]' });
      });

      it.each(downloads)('masks a URL echoed in %s checksum details', async (operation, args) => {
        const result = await callWithRegistryResponse(
          'write',
          { operation, ...args() },
          new Response('{}', { headers: { 'x-checksum-sha256': registryUrl } }),
        );
        assertScrubbed(operation, result.content[0].text, fixtureRegistrySecrets);
        readError(result, {
          status: 400,
          code: 'checksum_mismatch',
          details: { expected: '[secret]' },
        });
      });

      it.each([
        ['projects.preview-template-upgrade', 'read'],
        ['projects.upgrade-template', 'destroy'],
      ] as const)('masks a registry URL echoed by %s', async (operation, tool) => {
        const result = await callWithRegistryResponse(
          tool,
          { operation, params: { id: projectId }, body: { targetVersion: version } },
          new Response(null, { status: 502, statusText: `Could not reach ${registryUrl}` }),
        );
        assertScrubbed(operation, result.content[0].text, fixtureRegistrySecrets);
        expect(readResult(result)).toMatchObject({
          success: false,
          mutationStarted: false,
          error: '[secret]',
        });
      });
    });
  });

  // Only the real watcher, session rows and HTTP dispatcher together prove that the selected
  // native reply survives later writes and is read from the instance owning the project.
  describe('automatic owner reports', () => {
    let pair: TwoInstances;
    let home: TestInstance;
    let host: TestInstance;
    const timestamp = '2026-03-01T10:00:00.000Z';
    const operation = 'sessions.get-final-response';

    beforeAll(async () => {
      pair = await startTwoInstances({
        healthIntervalMs: 600_000,
        syncIntervalMs: 600_000,
        reconcileIntervalMs: 600_000,
        transcriptRoots: (_, dataDir) => ({ codex: [join(dataDir, 'rollouts')] }),
      });
      ({ home, host } = pair);
      for (const instance of [home, host]) {
        await mkdir(join(instance.dataDir, 'rollouts'));
        await instance.storage.createProvider({ name: 'codex', binPath: process.execPath });
      }
    }, 30_000);

    afterAll(async () => {
      await pair?.close();
    });

    async function projectWithOwner(instance: TestInstance, name: string) {
      const { storage, dataDir } = instance;
      const { project } = await seedProject(storage, dataDir, name);
      const provider = (await storage.listProviders()).items.find((p) => p.name === 'codex')!;
      const { agent, config } = await seedAgent(
        storage,
        project.id,
        provider.id,
        { env: null, options: null },
        true,
      );
      return { projectId: project.id, agent, config };
    }

    const record = (type: string, payload: object) =>
      JSON.stringify({ timestamp, type, payload }) + '\n';
    const begin = (turn_id: string) => record('event_msg', { type: 'task_started', turn_id });
    const message = (text: string, phase = 'final_answer') =>
      record('response_item', {
        type: 'message',
        role: 'assistant',
        phase,
        content: [{ type: 'output_text', text }],
      });
    const complete = (turn_id: string, last_agent_message?: string) =>
      record('event_msg', { type: 'task_complete', turn_id, last_agent_message });
    const turn = (id: string, text: string) => begin(id) + message(text) + complete(id);
    const progressArgs = (id: string, reportsAfter?: string) => ({
      operation: 'projects.get-progress',
      params: { id },
      ...(reportsAfter && { query: { reportsAfter } }),
    });
    const progress = async (id: string, after?: string) =>
      readResult<ProjectProgress>(await call(home.url, 'read', progressArgs(id, after)))
        .agentReports;
    const select = (projectId: string, sessionId: string, reportId: string) => ({
      operation,
      params: { id: sessionId },
      query: { projectId, reportId },
    });

    async function discover(
      instance: TestInstance,
      projectId: string,
      agentId: string,
      content: string,
    ) {
      const sessionId = randomUUID();
      const providerSessionId = randomUUID();
      const transcriptPath = join(instance.dataDir, 'rollouts', providerSessionId + '.jsonl');
      await writeFile(transcriptPath, record('session_meta', { id: providerSessionId }) + content);
      const rows = instance.app.get(SessionRowStore);
      await rows.insertSession({
        agentId,
        sessionId,
        tmuxSessionName: 'fixture-' + sessionId,
        epicId: null,
        providerName: 'codex',
        now: timestamp,
        admit: () => undefined,
      });
      await rows.bindDiscoveredTranscript({
        sessionId,
        providerSessionId,
        transcriptPath,
        updatedAt: timestamp,
      });
      await instance.app.get(EventsService).publish('session.transcript.discovered', {
        sessionId,
        agentId,
        projectId,
        providerName: 'codex',
        providerSessionId,
        transcriptPath,
      });
      const watcher = instance.app.get(TranscriptWatcherService);
      await waitForValue(async () => watcher.getLastKnownSummaryMetrics(sessionId), 5000);
      return {
        sessionId,
        transcriptPath,
        stop: async () => {
          rows.stopSession(sessionId, timestamp, null);
          await watcher.stopWatching(sessionId);
        },
      };
    }

    it('keeps the trailing recommendation after later tools and pages independently for two readers', async () => {
      const { projectId, agent } = await projectWithOwner(home, 'Delayed answer');
      const recommendation = 'Recommendation: Wait for approval to release.';
      const answer = 'All checks passed.\n'.padEnd(1149, '.') + '\n' + recommendation;
      expect(answer).toHaveLength(1195);
      expect(answer.indexOf(recommendation)).toBe(1150);
      const session = await discover(
        home,
        projectId,
        agent.id,
        begin('missing') +
          message('commentary only', 'commentary') +
          complete('missing', 'commentary only') +
          begin('release') +
          message('Working on it', 'commentary') +
          message(answer),
      );
      const baseline = await progress(projectId);
      expect(baseline).toEqual({ items: [], hasMore: false, nextCursor: expect.any(String) });
      await appendFile(
        session.transcriptPath,
        record('token_usage_record', {
          turn_id: 'release',
          usage: { input_tokens: 430, output_tokens: 8, total_tokens: 438 },
        }) +
          record('event_msg', { type: 'token_count' }) +
          complete('release', answer) +
          begin('tools') +
          record('response_item', {
            type: 'function_call',
            name: 'inspect',
            call_id: 'call-1',
            arguments: '{}',
          }) +
          record('response_item', {
            type: 'function_call_output',
            call_id: 'call-1',
            output: 'tool-only content',
          }) +
          complete('tools'),
      );
      const first = await waitForValue(async () => {
        const page = await progress(projectId, baseline.nextCursor);
        return page.items.length > 0 && page;
      }, 6000);
      const { reportId } = first.items[0];
      const identity = {
        projectId,
        agentId: agent.id,
        trackId: null,
        sessionId: session.sessionId,
        reportId,
        turnId: 'release',
        completedAt: timestamp,
      };
      expect(first.items).toEqual([
        { ...identity, summary: expect.stringContaining(recommendation), truncated: true },
      ]);
      await appendFile(
        session.transcriptPath,
        Array.from({ length: 6 }, (_, i) => turn('later-' + i, 'Reply ' + i)).join(''),
      );
      await session.stop();
      const next = await progress(projectId, first.nextCursor);
      expect(next.items.map((item) => item.turnId)).toEqual([
        'later-0',
        'later-1',
        'later-2',
        'later-3',
        'later-4',
      ]);
      expect(next.hasMore).toBe(true);
      const other = await progress(projectId, baseline.nextCursor);
      expect(other.items[0]).toEqual(first.items[0]);
      const last = await progress(projectId, next.nextCursor);
      expect(last.items.map((item) => item.turnId)).toEqual(['later-5']);
      expect(last.hasMore).toBe(false);
      expect((await progress(projectId, last.nextCursor)).items).toEqual([]);
      expect(
        readResult(await call(home.url, 'read', select(projectId, session.sessionId, reportId))),
      ).toEqual({ ...identity, text: answer });
    }, 15000);

    it('rechecks project and designated track ownership for a fast reply after a same-name worker turn', async () => {
      const { projectId, agent, config } = await projectWithOwner(home, 'Track scope');
      const other = await seedProject(home.storage, home.dataDir, 'Other scope');
      const track = await home.storage.createTrack(createTrackInput(projectId, 'reports'));
      const copy = (name: string) =>
        home.storage.createAgent({
          projectId,
          trackId: track.id,
          profileId: agent.profileId,
          providerConfigId: config.id,
          name,
        });
      const worker = await copy(agent.name);
      const owner = await copy('Designated owner');
      await home.storage.updateTrack(track.id, { ownerAgentId: owner.id });
      const ignored = await discover(home, projectId, worker.id, turn('ignored', 'Worker text'));
      await ignored.stop();
      const session = await discover(home, projectId, owner.id, turn('fast', 'Only this reply'));
      const page = await waitForValue(async () => {
        const observed = await progress(projectId);
        return observed.items.length > 0 && observed;
      }, 5000);
      await session.stop();
      expect(page.items).toEqual([
        expect.objectContaining({ agentId: owner.id, trackId: track.id, turnId: 'fast' }),
      ]);
      const { reportId } = page.items[0];
      const args = select(projectId, session.sessionId, reportId);
      expect(readResult(await call(home.url, 'read', args))).toMatchObject({
        text: 'Only this reply',
        trackId: track.id,
      });
      readError(await call(home.url, 'read', select(projectId, ignored.sessionId, reportId)), {
        status: 404,
      });
      readError(
        await call(home.url, 'read', select(other.project.id, session.sessionId, reportId)),
        { status: 403 },
      );
      readError(await call(home.url, 'read', progressArgs(other.project.id, page.nextCursor)), {
        status: 400,
      });
      readError(
        await call(home.url, 'read', { ...args, target: { projectId: other.project.id } }),
        { code: 'TARGET_MISMATCH' },
      );
      readError(await call(home.url, 'write', args), { code: 'EFFECT_MISMATCH' });
      const hidden = async () => {
        expect((await progress(projectId)).items).toEqual([]);
        const denied = await call(home.url, 'read', args);
        readError(denied, { status: 404 });
        expect(denied.content[0].text).not.toContain('Only this reply');
      };
      await home.storage.updateTrack(track.id, { ownerAgentId: worker.id });
      await hidden();
      await home.storage.updateTrack(track.id, { ownerAgentId: owner.id, status: 'removing' });
      await hidden();
      await home.storage.runInSyncTransaction(() =>
        home.storage.deleteTrackStackInTransaction(track.id),
      );
      await hidden();
    }, 15000);

    it('routes progress and the selected response through home to the VM, including fallback reads', async () => {
      const { projectId, agent } = await projectWithOwner(host, 'VM answer');
      const vm = await pair.registerRemote('report-vm');
      expect(await home.app.get(RemoteHealthService).refresh(vm.id)).toMatchObject({
        online: true,
        versionMatches: true,
      });
      await pair.bindProject(projectId, vm.id);
      const session = await discover(host, projectId, agent.id, turn('vm-turn', 'VM only'));
      await session.stop();
      expect(
        (await home.app.inject('/api/projects/' + projectId + '/progress')).json().agentReports
          .items,
      ).toEqual([]);
      const page = await progress(projectId);
      expect(page.items).toEqual([
        expect.objectContaining({ turnId: 'vm-turn', summary: 'VM only' }),
      ]);
      const args = select(projectId, session.sessionId, page.items[0].reportId);
      const result = readResult(await call(home.url, 'read', args));
      expect(result).toMatchObject({ projectId, agentId: agent.id, text: 'VM only' });
      const fallback = { remoteId: vm.id, peers: [{ remoteId: vm.id, name: vm.name }] };
      expect(readResult(await callOnFallbackVm(host.app, 'read', args, fallback))).toEqual(result);
      expect(
        readResult<ProjectProgress>(
          await callOnFallbackVm(host.app, 'read', progressArgs(projectId), fallback),
        ).agentReports,
      ).toEqual(page);
      readError(await call(home.url, 'read', { ...args, target: { remoteId: randomUUID() } }), {
        code: 'TARGET_MISMATCH',
      });
    }, 15000);

    it('keeps a sanitized large snapshot bound to the operation and caller after fresh access changes', async () => {
      const { projectId, agent } = await projectWithOwner(home, 'Long response');
      const text =
        'Delivery detail ✓\n'.repeat(5000) + 'token=synthetic-fixture-value\nFinal decision.';
      const session = await discover(home, projectId, agent.id, turn('large', text));
      await session.stop();
      const {
        items: [item],
      } = await progress(projectId);
      expect(item.summary).not.toContain('synthetic-fixture-value');
      const args = select(projectId, session.sessionId, item.reportId);
      const first = await call(home.url, 'read', args);
      const trailer = JSON.parse(first.content[0].text.split(RESULT_PART_TRAILER).at(-1)!) as {
        resultId: string;
        nextOffset: number;
      };
      const continuation = {
        operation,
        resultId: trailer.resultId,
        resultOffset: trailer.nextOffset,
      };
      readError(
        await call(home.url, 'read', { ...continuation, operation: 'projects.get-progress' }),
        { code: 'RESULT_EXPIRED' },
      );
      const issued = await home.app.inject({ method: 'POST', url: '/api/operator-mcp/token' });
      const { token } = issued.json<{ token: string }>();
      await home.app.inject({
        method: 'PUT',
        url: '/api/operator-mcp/config',
        payload: { remoteEnabled: true },
      });
      try {
        readError(await call(home.url, 'read', continuation, token), { code: 'RESULT_EXPIRED' });
      } finally {
        await home.app.inject({
          method: 'PUT',
          url: '/api/operator-mcp/config',
          payload: { remoteEnabled: false },
        });
      }
      await home.storage.updateAgent(agent.id, { isProjectOwner: false });
      readError(await call(home.url, 'read', args), { status: 404 });
      const joined = await readAllParts(home.url, args, first);
      const [header, body] = joined.split('\n===== text =====\n');
      expect(JSON.parse(header)).toMatchObject({
        reportId: item.reportId,
        sessionId: session.sessionId,
      });
      expect(body).toBe(
        text.replace('synthetic-fixture-value', '[secret]') + '\n===== end text =====',
      );
    }, 15000);

    it('keeps the legacy progress-only reply limited to the project name and count', async () => {
      const { projectId, agent } = await projectWithOwner(home, 'Progress only');
      const session = await discover(
        home,
        projectId,
        agent.id,
        turn('private', 'Selected text only'),
      );
      await session.stop();
      expect((await progress(projectId)).items[0].summary).toBe('Selected text only');
      const allowlist = ['192.0.2.0/24'];
      const policy = createOperatorProgressPolicy({
        v: 2,
        homeInstanceId: randomUUID(),
        baseVersion: 'a'.repeat(64),
        allowlist,
        assignments: [],
      });
      const settings = home.app.get(SettingsService);
      const before = settings.getOperatorMcpSettings();
      const accepted = jest
        .spyOn(home.app.get(OperatorMcpTunnelStatus), 'getAcceptedProgress')
        .mockReturnValue({ policy, confirmedAt: timestamp });
      try {
        await settings.updateOperatorMcpSettings((s) => ({
          ...s,
          publicEnabled: true,
          publicAllowlist: allowlist,
        }));
        const { result } = await home.app.get(TunnelProgressReadService).handle(
          {
            type: 'operator_progress_read',
            v: 2,
            op: 'home-page',
            homeInstanceId: policy.homeInstanceId,
            baseVersion: policy.baseVersion,
            revision: policy.revision,
            id: randomUUID(),
            clientIp: '192.0.2.4',
            limit: 100,
            offset: 0,
            expiresAt: Date.now() + 10000,
          },
          () => true,
        );
        if (result.op !== 'home-page') throw new Error('Legacy progress page unavailable');
        expect(result.items.find((row) => row.projectId === projectId)).toEqual({
          projectId,
          name: 'Progress only',
          remoteId: null,
          waitingQuestions: 0,
        });
        expect(JSON.stringify(result)).not.toContain('Selected text only');
      } finally {
        accepted.mockRestore();
        await settings.updateOperatorMcpSettings(() => before);
      }
    }, 15000);
  });

  // Two real instances exercise the VM's project routes and home's persisted project mirror.
  it('serves the opted-in project reads on the selected fallback VM and on home when the VM is offline', async () => {
    const instances = await startTwoInstances({
      healthIntervalMs: 600_000,
      syncIntervalMs: 600_000,
      reconcileIntervalMs: 600_000,
    });
    try {
      const { home, host } = instances;
      const { project } = await seedProject(host.storage, host.dataDir, 'Fallback project');
      const vm = await instances.registerRemote('operator-vm');
      await instances.bindProject(project.id, vm.id);

      const peers = [
        { remoteId: vm.id, name: vm.name },
        { remoteId: randomUUID(), name: 'Other VM' },
      ];
      const target = { remoteId: vm.id };
      const params = { id: project.id };
      const projectReads = [
        ['projects.get', `/api/projects/${project.id}`],
        ['projects.get-stats', `/api/projects/${project.id}/stats`],
        ['projects.list-statuses', `/api/projects/${project.id}/statuses`],
      ] as const;
      const readOnVm = (args: OperationCallArgs, eligiblePeers = peers) =>
        callOnFallbackVm(host.app, 'read', args, { ...target, peers: eligiblePeers });

      const ids = projectReads.map(([id]) => id);
      expect(
        home.app
          .get(OperationCatalog)
          .list()
          .filter(({ homeOfflineVm }) => homeOfflineVm)
          .map(({ id }) => id),
      ).toEqual(ids);
      expect(readResult(await call(home.url, 'describe', { ids }))).toMatchObject({
        operations: ids.map((id) => ({
          id,
          routing: 'home',
          homeOfflineVm: true,
          projectParam: 'id',
          targetRule: expect.stringContaining(
            'While home is offline, a VM answers for its own projects.',
          ),
        })),
      });
      for (const [operation, path] of projectReads) {
        const expected = await host.app.inject(path);
        expect(expected.statusCode).toBe(200);
        expect(readResult(await readOnVm({ operation, params }, peers.slice(0, 1)))).toEqual(
          expected.json(),
        );
        expect(readResult(await readOnVm({ operation, params, target }))).toEqual(expected.json());
        readError(await readOnVm({ operation, params }), {
          status: 400,
          code: 'TARGET_REQUIRED',
          details: { peers },
        });
      }
      readError(await readOnVm({ operation: 'projects.get-template-manifest', params, target }), {
        status: 503,
        code: 'HOME_OFFLINE',
      });
      const statuses = { projectId: project.id };
      expect(
        readResult(await readOnVm({ operation: 'statuses.list', query: statuses, target })),
      ).toEqual((await host.app.inject(`/api/statuses?projectId=${project.id}`)).json());
      expect(
        readResult(
          await readOnVm({ operation: 'health.check', target: { ...target, ...statuses } }),
        ),
      ).toMatchObject({ status: 'ok' });

      await host.close();
      const health = home.app.get(RemoteHealthService);
      expect(await health.refresh(vm.id)).toMatchObject({ online: false });
      for (const [operation, path] of projectReads) {
        const expected = await home.app.inject(path);
        expect(expected.statusCode).toBe(200);
        expect(readResult(await call(home.url, 'read', { operation, params }))).toEqual(
          expected.json(),
        );
        readError(await call(home.url, 'read', { operation, params, target }), {
          status: 400,
          code: 'TARGET_NOT_ALLOWED',
        });
      }
    } finally {
      await instances.close();
    }
  }, 30_000);

  // Separate SQLite stores prove that the real operation routes refuse an ID that exists on home.
  describe('fallback for a project that exists only on home', () => {
    let instances: Awaited<ReturnType<typeof startTwoInstances>>;
    let projectId: string;
    let statusId: string;
    let fallback: OperatorFallbackTarget;

    beforeAll(async () => {
      instances = await startTwoInstances({
        healthIntervalMs: 600_000,
        syncIntervalMs: 600_000,
        reconcileIntervalMs: 600_000,
      });
      const { home } = instances;
      const { project, status } = await seedProject(
        home.storage,
        home.dataDir,
        'Home-only project',
      );
      const vm = await instances.registerRemote('operator-vm');
      projectId = project.id;
      statusId = status.id;
      fallback = { remoteId: vm.id, peers: [{ remoteId: vm.id, name: vm.name }] };
    }, 30_000);

    afterAll(async () => {
      await instances?.close();
    });

    const calls: Array<{
      operation: string;
      tool: 'read' | 'write';
      input: () => Omit<OperationCallArgs, 'operation'>;
    }> = [
      ...['projects.get', 'projects.list-statuses', 'projects.get-stats'].map((operation) => ({
        operation,
        tool: 'read' as const,
        input: () => ({ params: { id: projectId } }),
      })),
      { operation: 'statuses.list', tool: 'read', input: () => ({ query: { projectId } }) },
      {
        operation: 'epics.create',
        tool: 'write',
        input: () => ({ body: { projectId, statusId, title: 'Home-only epic' } }),
      },
      { operation: 'health.check', tool: 'read', input: () => ({ target: { projectId } }) },
    ];

    it.each(calls)(
      'returns 404 before dispatching $operation',
      async ({ operation, tool, input }) => {
        const { app } = instances.host;
        const dispatch = jest.spyOn(app.get(OperatorHttpDispatcher), 'dispatch');
        try {
          readError(await callOnFallbackVm(app, tool, { operation, ...input() }, fallback), {
            status: 404,
            code: 'PROJECT_NOT_ON_VM',
            message: 'Home DevChain is offline. The project is not on this VM.',
            details: { peers: fallback.peers },
          });
          expect(dispatch).not.toHaveBeenCalled();
        } finally {
          dispatch.mockRestore();
        }
      },
    );
  });

  // A forced disconnect leaves the project's rows on the VM. The VM no longer owns that copy.
  describe('fallback for a project that the VM abandoned', () => {
    let instances: Awaited<ReturnType<typeof startTwoInstances>>;
    let abandonedId: string;
    let ownedId: string;
    let fallback: OperatorFallbackTarget;

    beforeAll(async () => {
      instances = await startTwoInstances({
        healthIntervalMs: 600_000,
        syncIntervalMs: 600_000,
        reconcileIntervalMs: 600_000,
      });
      const { host } = instances;
      const abandoned = await seedProject(host.storage, host.dataDir, 'Abandoned on VM');
      const owned = await seedProject(host.storage, host.dataDir, 'Still owned on VM');
      await host.storage.createPrompt({
        projectId: abandoned.project.id,
        title: 'Workflow guide',
        content: 'Old workflow',
        tags: [HOW_IT_WORKS_TAG],
      });
      await host.app.get(HostSharedVmStore).abandon(abandoned.project.id);
      const vm = await instances.registerRemote('operator-vm');
      abandonedId = abandoned.project.id;
      ownedId = owned.project.id;
      fallback = { remoteId: vm.id, peers: [{ remoteId: vm.id, name: vm.name }] };
    }, 30_000);

    afterAll(async () => {
      await instances?.close();
    });

    it.each(['projects.get-context', 'projects.get-progress'])(
      'refuses %s for the abandoned copy and serves the project the VM still owns',
      async (operation) => {
        const { app } = instances.host;
        const dispatch = jest.spyOn(app.get(OperatorHttpDispatcher), 'dispatch');
        try {
          readError(
            await callOnFallbackVm(
              app,
              'read',
              { operation, params: { id: abandonedId } },
              fallback,
            ),
            {
              status: 404,
              code: 'PROJECT_NOT_ON_VM',
              message: 'Home DevChain is offline. The project is not on this VM.',
              details: { peers: fallback.peers },
            },
          );
          expect(dispatch).not.toHaveBeenCalled();
        } finally {
          dispatch.mockRestore();
        }
        const served = readResult<{ project: { id: string } }>(
          await callOnFallbackVm(app, 'read', { operation, params: { id: ownedId } }, fallback),
        );
        expect(served.project.id).toBe(ownedId);
      },
    );
  });

  it('runs the VM workflow through home and passes through proxy failures', async () => {
    const instances = await startTwoInstances({
      controllers: [OperatorRequestFixtureController],
      healthIntervalMs: 600_000,
      syncIntervalMs: 600_000,
      reconcileIntervalMs: 600_000,
      configureModule: (builder, instance) => {
        const fixture = builder
          .overrideProvider(RegistryClientService)
          .useValue({ isAvailable: async () => false });
        return instance === 'host' ? configureSessionStandIn(fixture) : fixture;
      },
    });
    try {
      const { home, host } = instances;
      const { project: homeProject } = await seedProject(
        home.storage,
        home.dataDir,
        'Operator home owner',
      );
      const { project, status } = await seedProject(
        host.storage,
        host.dataDir,
        'Operator VM owner',
      );
      const provider = await host.storage.createProvider({
        name: 'codex',
        binPath: process.execPath,
      });
      const { agent } = await seedAgent(host.storage, project.id, provider.id, secretFields);
      const remote = await instances.registerRemote('operator-vm');
      const health = home.app.get(RemoteHealthService);
      expect(await health.refresh(remote.id)).toMatchObject({ online: true, versionMatches: true });

      const vmTarget = { remoteId: remote.id };
      for (const healthTarget of [undefined, vmTarget]) {
        expect(
          readResult(
            await call(home.url, 'read', { operation: 'health.check', target: healthTarget }),
          ),
        ).toMatchObject({ status: 'ok', timestamp: expect.any(String) });
      }
      const hostDevice = await host.app.inject('/api/host/sync/device');
      const homeDevice = await home.app.inject('/api/host/sync/device');
      expect(hostDevice.statusCode).toBe(200);
      expect(homeDevice.statusCode).toBe(200);
      expect(homeDevice.json().deviceId).not.toBe(hostDevice.json().deviceId);
      for (const [device, target] of [
        [hostDevice, vmTarget],
        [homeDevice, undefined],
      ] as const) {
        expect(
          readResult(await call(home.url, 'read', { operation: 'file-sync.get-device', target })),
        ).toEqual(device.json());
      }
      expect(
        readResult(
          await call(home.url, 'read', {
            operation: 'worktrees.list-on-instance',
            target: vmTarget,
            params: { id: project.id },
          }),
        ),
      ).toEqual({ lanes: [] });
      // Seed the Home copy before handing write ownership to the VM.
      await instances.bindProject(project.id, remote.id, 'failed');
      const homeGuide = await home.storage.createPrompt({
        projectId: project.id,
        title: 'Home copy of the guide',
        content: 'Workflow before moving the project to the VM.',
        tags: [HOW_IT_WORKS_TAG],
      });
      await home.storage.updateRemoteProjectBinding(project.id, { state: 'remote' });
      await home.app.get(ProjectWriteAdmissionService).refreshBindings();

      const target = { projectId: project.id };
      const params = { id: project.id };
      const vmPrompt = await host.storage.createPrompt({
        projectId: project.id,
        title: 'VM initial prompt',
        content: 'VM-only initial prompt.',
        tags: [HOW_IT_WORKS_TAG],
      });
      expect((await home.app.inject(`/api/projects/${project.id}/context`)).json()).toMatchObject({
        howItWorks: { promptId: homeGuide.id, content: homeGuide.content },
      });
      expect(
        readResult(await call(home.url, 'read', { operation: 'projects.get-context', params })),
      ).toMatchObject({
        howItWorks: { promptId: vmPrompt.id, title: vmPrompt.title, content: vmPrompt.content },
      });
      expect(
        readResult(
          await call(home.url, 'write', {
            operation: 'settings.update',
            body: { projectId: project.id, initialSessionPromptId: vmPrompt.id },
          }),
        ),
      ).toMatchObject({ initialSessionPromptIds: { [project.id]: vmPrompt.id } });
      const vmSettings = (await host.app.inject('/api/settings')).json();
      expect(vmSettings).toMatchObject({ initialSessionPromptIds: { [project.id]: vmPrompt.id } });
      expect((await home.app.inject('/api/settings')).json()).not.toHaveProperty([
        'initialSessionPromptIds',
        project.id,
      ]);

      const providerUsage = { enabled: false, hoverMaxAgeSec: 321 };
      expect(
        readResult(
          await call(home.url, 'write', { operation: 'settings.update', body: { providerUsage } }),
        ),
      ).toMatchObject({ providerUsage });
      expect((await home.app.inject('/api/settings')).json()).toMatchObject({ providerUsage });
      expect((await host.app.inject('/api/settings')).json().providerUsage).toEqual(
        vmSettings.providerUsage,
      );
      expect(
        readResult(
          await call(home.url, 'read', {
            operation: 'fixtures.operator-request',
            target,
            params: { projectId: project.id },
          }),
        ),
      ).toEqual({ isOperator: true, port: Number(new URL(host.url).port) });
      expect(
        readResult(await call(home.url, 'read', { operation: 'projects.list', target })),
      ).toMatchObject({ items: [expect.objectContaining({ id: project.id })] });

      // The proxy library repeats a GET that the VM answers with 503. An operator read runs once.
      const limit = '7';
      const listProjects = host.storage.listProjects.bind(host.storage);
      const listedForRetryCheck = jest.fn(listProjects);
      // Other consumers of storage can read projects while the proxy request is in flight.
      const listSpy = jest
        .spyOn(host.storage, 'listProjects')
        .mockImplementation((options) =>
          options?.limit === Number(limit) ? listedForRetryCheck(options) : listProjects(options),
        );
      listedForRetryCheck.mockRejectedValueOnce(new ServiceUnavailableException('Fixture busy'));
      readError(
        await call(home.url, 'read', { operation: 'projects.list', target, query: { limit } }),
        { status: 503 },
      );
      expect(listedForRetryCheck).toHaveBeenCalledTimes(1);
      // A request that is not an operator call keeps the retry.
      listedForRetryCheck.mockClear();
      listedForRetryCheck.mockRejectedValueOnce(new ServiceUnavailableException('Fixture busy'));
      const viaProxy = await fetch(
        new URL(`/r/${remote.id}/api/projects?limit=${limit}`, home.url),
      );
      expect(viaProxy.status).toBe(200);
      expect(listedForRetryCheck).toHaveBeenCalledTimes(2);
      listSpy.mockRestore();

      const body = { projectId: project.id, statusId: status.id, title: 'VM-owned epic' };
      const epic = readResult<{ id: string }>(
        await call(home.url, 'write', {
          operation: 'epics.create',
          target,
          body,
        }),
      );
      expect(await host.storage.getEpic(epic.id)).toMatchObject({
        title: body.title,
        projectId: project.id,
      });
      const eventRead = briefingExamples(project.id).find(
        ({ args }) => args.operation === 'events.list',
      )?.args;
      if (!eventRead) throw new Error('Expected the briefing to include an event polling example');
      const { id: eventId } = await host.app.get(EventLogService).recordPublished({
        name: 'fixture.vm-project-event',
        payload: { ownerProjectId: project.id },
      });
      const vmEvents = {
        items: expect.arrayContaining([
          expect.objectContaining({
            id: eventId,
            payload: { ownerProjectId: project.id },
          }),
        ]),
      };
      expect(readResult(await call(home.url, 'read', eventRead))).toMatchObject(vmEvents);
      await host.app.get(EventLogService).recordHandled({
        eventId,
        handler: 'SubscriberExecutorService:execute',
        status: 'skipped',
        detail: { skipped: true, skipReason: 'cooldown' },
      });
      const byStatus = (status: string) => ({
        ...eventRead,
        query: { ...eventRead.query, status },
      });
      expect(readResult(await call(home.url, 'read', byStatus('skipped')))).toMatchObject({
        items: [
          expect.objectContaining({
            id: eventId,
            handlers: [expect.objectContaining({ status: 'skipped' })],
          }),
        ],
      });
      expect(
        readResult<{ items: Array<{ id: string }> }>(
          await call(home.url, 'read', byStatus('failure')),
        ).items.map((item) => item.id),
      ).not.toContain(eventId);
      const fallback = {
        remoteId: remote.id,
        peers: [
          { remoteId: remote.id, name: remote.name },
          { remoteId: randomUUID(), name: 'Other VM' },
        ],
      };
      readError(await callOnFallbackVm(host.app, 'read', eventRead, fallback), {
        code: 'TARGET_REQUIRED',
      });
      const fallbackEventRead = { ...eventRead, target: { ...eventRead.target, ...vmTarget } };
      expect(
        readResult(await callOnFallbackVm(host.app, 'read', fallbackEventRead, fallback)),
      ).toMatchObject(vmEvents);
      expect(
        readResult(
          await call(home.url, 'read', {
            operation: 'epics.get',
            target,
            params: { id: epic.id },
          }),
        ),
      ).toMatchObject({ id: epic.id, title: body.title });
      const sessionId = await exerciseAgentSession(
        home.url,
        host.app,
        { projectId: project.id, agentId: agent.id, epicId: epic.id },
        'Summarize the VM fixture work.',
      );
      expect((await home.app.inject(`/api/projects/${project.id}/progress`)).json()).toMatchObject({
        agents: [],
        recentEpics: { total: 0 },
      });
      expect(
        readResult(await call(home.url, 'read', { operation: 'projects.get-progress', params })),
      ).toMatchObject({
        agents: [expect.objectContaining({ id: agent.id, sessionId, online: true })],
        recentEpics: { items: [expect.objectContaining({ id: epic.id })], total: 1 },
      });
      const listProgress = { operation: 'projects.list-progress' };
      expect(readResult(await call(home.url, 'read', listProgress))).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            id: project.id,
            remote: { id: remote.id, name: remote.name },
            live: null,
          }),
        ]),
      });
      const vmListProgress = {
        ...listProgress,
        target: vmTarget,
        query: { workspaceId: project.workspaceId, limit: '1', offset: '0' },
      };
      expect(readResult(await call(home.url, 'read', vmListProgress))).toMatchObject({
        limit: 1,
        offset: 0,
        total: 1,
        items: [
          expect.objectContaining({
            id: project.id,
            remote: null,
            live: expect.objectContaining({ agentsOnline: 1 }),
          }),
        ],
      });
      expect(
        readResult(
          await call(home.url, 'read', {
            ...vmListProgress,
            query: { ...vmListProgress.query, offset: '1' },
          }),
        ),
      ).toMatchObject({ limit: 1, offset: 1, total: 1, items: [] });
      expect(
        readResult(
          await call(home.url, 'read', {
            operation: 'sessions.list',
            query: { projectId: project.id },
          }),
        ),
      ).toEqual([expect.objectContaining({ id: sessionId, agentId: agent.id })]);
      const exported = await call(home.url, 'read', {
        operation: 'projects.export',
        params: { id: project.id },
      });
      assertScrubbed('VM projects.export', exported.content[0].text);
      expect(readResult(exported)).toMatchObject(templateRedacted);

      readError(
        await call(home.url, 'read', {
          operation: 'projects.get',
          target,
          params: { id: project.id },
        }),
        { code: 'TARGET_NOT_ALLOWED' },
      );
      readError(
        await call(home.url, 'write', {
          operation: 'epics.create',
          target: { projectId: homeProject.id },
          body,
        }),
        { code: 'TARGET_MISMATCH' },
      );
      readError(
        await call(home.url, 'read', {
          operation: 'epics.get',
          params: { id: epic.id },
        }),
        { code: 'TARGET_REQUIRED' },
      );

      await host.close();
      expect(await health.refresh(remote.id)).toMatchObject({ online: false });
      readError(await call(home.url, 'read', { operation: 'health.check', target: vmTarget }), {
        status: 503,
        message: 'Remote "operator-vm" is offline',
      });
      for (const operation of ['projects.get-context', 'projects.get-progress']) {
        readError(await call(home.url, 'read', { operation, params }), {
          status: 503,
          code: 'HTTP_ERROR',
          remoteId: remote.id,
        });
      }
      readError(
        await call(home.url, 'write', {
          operation: 'epics.create',
          target,
          body: { ...body, title: 'Must not fall back' },
        }),
        {
          status: 503,
          code: 'HTTP_ERROR',
          message: 'Remote "operator-vm" is offline',
          remoteId: remote.id,
          remoteName: remote.name,
        },
      );
      expect((await home.storage.listEpics(project.id)).items).toEqual([]);
    } finally {
      await instances.close();
    }
  }, 30_000);
});

function scopedCaller(workspaceIds?: string[], readOnly = false): ScopedOperatorCaller {
  const selector = workspaceIds
    ? { kind: 'selected' as const, workspaceIds }
    : { kind: 'entire' as const };
  const authority: OperatorWorkspaceAuthority = {
    owner: { kind: 'home' },
    context: {
      accountId: 'user',
      homeInstanceId: 'home',
      connectionTag: 'connection',
      permission: readOnly ? 'operator.read' : 'operator.control',
      policy: { v: 1, approved: selector, effective: selector, revision: 1 },
    },
  };
  return { kind: 'oauth', authority, currentAuthority: () => authority };
}

async function scopedRpc<T>(
  app: NestFastifyApplication,
  caller: ScopedOperatorCaller,
  modern: boolean,
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (modern) {
    headers.accept = 'application/json';
    headers['mcp-protocol-version'] = '2026-07-28';
    headers['mcp-method'] = method;
    if (typeof params.name === 'string') headers['mcp-name'] = params.name;
    params = {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
  }
  const body = { jsonrpc: '2.0', id: 1, method, params };
  const request = buildForwardedOperatorRequest(headers, JSON.stringify(body));
  const { response, projectAccess } = await app
    .get(OperatorMcpRequestHandler)
    .handleScoped(request, body, caller);
  expect(response.status).toBe(200);
  const envelope = (await response.json()) as { result: T };
  return { result: envelope.result, projectAccess };
}

function scopedCall(app: NestFastifyApplication, caller: ScopedOperatorCaller, modern = false) {
  return async (tool: Tool, args: object) =>
    (
      await scopedRpc<ToolResult>(app, caller, modern, 'tools/call', {
        name: 'devchain_operations_' + tool,
        arguments: args,
      })
    ).result;
}

// These invariants cross the real HTTP controller, SQLite write queue and project teardown.
describe('Home routine answers', () => {
  const url = '/api/operator-mcp/routine-answers';
  const key = 'operatorMcp.routineAnswersOff';
  let api: ApiTestApp;
  const add = async (name: string) =>
    (await seedProject(api.storage, api.rootDir, name)).project.id;
  const put = (payload: object) => api.app.inject({ method: 'PUT', url, payload });
  const raw = () => readSettingValue(api.sqlite, key);
  const enabled = (id: string) => api.app.get(SettingsService).isOperatorRoutineAnswersEnabled(id);

  beforeEach(async () => {
    api = await createApiTestApp(configureSessionStandIn);
  });
  afterEach(async () => api.close());

  it('defaults to on without writing and keeps two simultaneous changes across deletion of a third project', async () => {
    const a = await add('A');
    const b = await add('B');
    const c = await add('C');
    expect((await api.app.inject(url)).json()).toMatchObject({
      unreadable: false,
      projects: expect.arrayContaining([
        { id: a, enabled: true, name: 'A', workspace: expect.any(String), remote: null },
      ]),
    });
    expect(enabled(a)).toBe(true);
    expect(raw()).toBeUndefined();
    expect((await put({ projectId: randomUUID(), enabled: false })).statusCode).toBe(404);
    expect((await put({ projectId: c, enabled: false })).statusCode).toBe(200);
    const access = api.app.get(OperatorMcpAccessService);
    const gate = reserveTransactionAdmission(api.sqlite);
    await gate.previous;
    const pending = Promise.all([
      access.updateRoutineAnswers({ projectId: a, enabled: false }),
      api.storage.deleteProject(c),
      access.updateRoutineAnswers({ projectId: b, enabled: false }),
    ]);
    gate.release();
    await pending;
    expect(new Set(JSON.parse(raw()!))).toEqual(new Set([a, b]));
    expect([enabled(a), enabled(b)]).toEqual([false, false]);
    expect((await put({ projectId: a, enabled: true })).statusCode).toBe(200);
    expect([enabled(a), enabled(b)]).toEqual([true, false]);
    expect((await put({ repair: true })).statusCode).toBe(409);
    expect(enabled(a)).toBe(true);
  });

  it.each(['{', '{}', '[false]'])(
    'leaves unreadable data untouched until repair and disables every remaining project (%s)',
    async (value) => {
      const a = await add('A');
      const b = await add('B');
      writeRawSettingValue(api.sqlite, key, value);
      expect(enabled(a)).toBe(false);
      expect((await api.app.inject(url)).json()).toMatchObject({
        unreadable: true,
        projects: expect.arrayContaining([expect.objectContaining({ id: b, enabled: false })]),
      });
      expect((await put({ projectId: b, enabled: true })).statusCode).toBe(409);
      await api.storage.deleteProject(a);
      expect(raw()).toBe(value);
      const c = await add('C');
      expect((await put({ repair: true })).json()).toMatchObject({ unreadable: false });
      expect(JSON.parse(raw()!)).toEqual([b, c]);
      expect([enabled(b), enabled(c)]).toEqual([false, false]);
    },
  );

  // A real failed settings write must roll back the project deletion too.
  it('rolls back project deletion if the opt-out cleanup fails', async () => {
    const id = await add('Rollback');
    expect((await put({ projectId: id, enabled: false })).statusCode).toBe(200);
    api.sqlite.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE UPDATE ON settings
      WHEN OLD.key = 'operatorMcp.routineAnswersOff'
      BEGIN SELECT RAISE(ABORT, 'opt-out cleanup failed'); END`);
    await expect(api.storage.deleteProject(id)).rejects.toThrow('opt-out cleanup failed');
    expect((await api.storage.getProject(id)).id).toBe(id);
    expect(enabled(id)).toBe(false);
  });

  // Exercise the same Full caller and export codec used by approved apps.
  it('isolates opt-outs from ordinary saves, exports and Full catalog operations', async () => {
    const id = await add('Protected');
    const invoke = scopedCall(api.app, scopedCaller());
    const readSettings = async () =>
      readResult(await invoke('read', { operation: 'settings.get' }));
    const before = await readSettings();
    expect((await put({ projectId: id, enabled: false })).statusCode).toBe(200);
    const saved = raw();
    expect(
      api.app
        .get(OperationCatalog)
        .list()
        .some((op) => op.path.startsWith('/api/operator-mcp')),
    ).toBe(false);
    expect(
      (
        await api.app.inject({
          method: 'PUT',
          url: '/api/operator-mcp/config',
          payload: { localEnabled: false },
        })
      ).statusCode,
    ).toBe(200);
    for (const input of [
      { operation: 'settings.update' },
      { operation: 'projects.update', params: { id } },
    ]) {
      await invoke('write', { ...input, body: { [key]: [], routineAnswers: true } });
      expect(raw()).toBe(saved);
    }
    expect(await readSettings()).toEqual(before);
    const exported = readResult(
      await invoke('read', { operation: 'projects.export', params: { id } }),
    );
    expect(JSON.stringify(exported)).not.toContain('routineAnswers');
    expect(enabled(id)).toBe(false);
  });
});

// The route, the access rules and the journal wiring only prove themselves together.
describe('project changes', () => {
  type Invoke = (tool: Tool, args: object) => Promise<ToolResult>;

  const changesArgs = (projectId: string, query: Record<string, string> = {}) => ({
    operation: 'projects.get-changes',
    params: { id: projectId },
    query,
  });
  const readChanges = async <T extends ProjectChangesResult>(
    invoke: Invoke,
    projectId: string,
    query: Record<string, string> = {},
  ) => readResult<T>(await invoke('read', changesArgs(projectId, query)));
  const bootstrap = (invoke: Invoke, projectId: string, query: Record<string, string> = {}) =>
    readChanges<ProjectChangesReset>(invoke, projectId, query);

  const openReviewsArgs = (projectId: string) => ({
    operation: 'analytics.list-open-reviews',
    query: { projectId },
  });
  const requestReview = ({ storage }: Pick<ApiTestApp, 'storage'>, projectId: string, id: string) =>
    storage.runInSyncTransaction(() =>
      storage.appendGateRequestInTransaction({
        projectId,
        agentId: 'reviewed-agent',
        epics: [{ epicId: id, phaseRootId: id }],
        attemptId: 'one',
        recipientIds: ['reviewer'],
      }),
    );

  async function expectRecoverable(invoke: Invoke, { recover }: ProjectChangesReset) {
    expect(recover.length).toBeGreaterThan(0);
    for (const args of recover) {
      const { isError } = await invoke('read', args);
      expect({ operation: args.operation, isError }).toEqual({
        operation: args.operation,
        isError: undefined,
      });
    }
  }

  describe('at home', () => {
    let api: ApiTestApp;
    let a: ReturnType<typeof seedRemoteProject>;
    let b: ReturnType<typeof seedRemoteProject>;
    let local: Invoke;
    let selected: Invoke;

    beforeAll(async () => {
      api = await createApiTestApp(configureSessionStandIn);
      a = seedRemoteProject(api.sqlite);
      api.sqlite
        .prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?")
        .run(a.workspaceId);
      b = seedRemoteProject(api.sqlite);
      await api.app.listen(0, '127.0.0.1');
      const origin = await api.app.getUrl();
      local = (tool, args) => call(origin, tool, args);
      selected = scopedCall(api.app, scopedCaller([a.workspaceId]));
    });
    afterAll(async () => api.close());

    const createEpic = async (projectId: string) =>
      readResult<{ id: string }>(
        await local('write', {
          operation: 'epics.create',
          body: { projectId, statusId: a.statusIds[0], title: 'Changed epic' },
        }),
      );
    /** Skips the service, because an assignment through it also launches the agent. */
    const assign = async (epicId: string, agentId: string) =>
      api.storage.updateEpic(epicId, { agentId }, (await api.storage.getEpic(epicId)).version);

    it('starts with a cursor, gives the changes after it and then nothing new', async () => {
      const found = readResult(await local('find', { query: 'projects.get-changes' }));
      expect(JSON.stringify(found)).toContain('"projects.get-changes"');

      const first = await bootstrap(local, a.projectId);
      expect(first).toMatchObject({
        outcome: 'reset',
        reason: 'bootstrap',
        cursor: expect.any(String),
        coverage: { version: 7 },
      });
      await expectRecoverable(local, first);

      const epic = await createEpic(a.projectId);
      const { version } = await assign(epic.id, a.leadAgentId);
      readResult(
        await local('write', {
          operation: 'epics.update',
          target: { projectId: a.projectId },
          params: { id: epic.id },
          body: { agentId: null, version },
        }),
      );
      const page = await readChanges<ProjectChangesPage>(local, a.projectId, {
        after: first.cursor,
        limit: '30',
      });
      expect(page).toMatchObject({
        outcome: 'changes',
        hasMore: false,
        groups: [{ kind: 'epic', ref: epic.id, title: 'Changed epic', track: 'main' }],
        labels: { [a.statusIds[0]]: expect.any(String), [a.leadAgentId]: expect.any(String) },
      });
      expect(await readChanges(local, a.projectId, { after: page.cursor })).toEqual({
        outcome: 'unchanged',
      });
    });

    it('answers REST uncached and refuses a cursor or a limit that is not valid', async () => {
      const url = `/api/projects/${a.projectId}/changes`;
      const response = await api.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      for (const query of [
        'after=nonsense',
        'after=',
        'range=nonsense',
        'limit=31',
        'track=x',
        'waitMs=soon',
      ]) {
        expect((await api.app.inject(`${url}?${query}`)).statusCode).toBe(400);
      }
    });

    it('returns the changes of deleted epics, agents and tracks to a selected workspace', async () => {
      const track = await api.storage.createTrack(createTrackInput(a.projectId, 'short-lived'));
      const agent = await api.storage.createAgent({
        projectId: a.projectId,
        profileId: a.profileId,
        providerConfigId: a.configId,
        name: 'Short-lived agent',
      });
      const start = await bootstrap(selected, a.projectId);
      const trackStart = await bootstrap(selected, a.projectId, { track: track.id });
      await expectRecoverable(selected, trackStart);

      const epic = await createEpic(a.projectId);
      await assign(epic.id, agent.id);
      await api.storage.deleteAgent(agent.id, { presets: 'keep' });
      const remove = {
        operation: 'epics.delete',
        target: { projectId: a.projectId },
        params: { id: epic.id },
      };
      expect((await local('destroy', remove)).isError).toBeUndefined();
      await api.storage.updateTrack(track.id, { status: 'removing' });
      // The transaction of a track removal. The service around it also needs a Git checkout.
      const { projectId } = a;
      const removal = { projectId, trackId: track.id };
      await api.storage.runInSyncTransaction(() => {
        api.storage.deleteTrackStackInTransaction(track.id);
        api.app
          .get(CommittedEventStore)
          .appendInCurrentTransaction(
            api.app.get(EventsService).prepareCommitted('track.removed', removal),
          );
      });

      const page = await readChanges<ProjectChangesPage>(selected, a.projectId, {
        after: start.cursor,
      });
      expect(page.groups).toMatchObject([
        {
          ref: epic.id,
          steps: [
            { code: 'created' },
            { code: 'updated', assignee: { from: null, to: agent.id } },
            { code: 'updated', assignee: { from: agent.id, to: null } },
            { code: 'deleted' },
          ],
        },
        { kind: 'agent', ref: agent.id, steps: [{ code: 'deleted' }] },
        { kind: 'track', ref: track.id, steps: [{ code: 'board_and_roster_invalidated' }] },
        { kind: 'track', ref: track.id, steps: [{ code: 'removed' }] },
      ]);
      const removed = await readChanges<ProjectChangesPage>(selected, a.projectId, {
        track: track.id,
        after: trackStart.cursor,
      });
      expect(removed.groups).toMatchObject([{ ref: track.id, steps: [{ code: 'removed' }] }]);
      await expectRecoverable(
        selected,
        await bootstrap(selected, a.projectId, { track: track.id }),
      );
    });

    it('keeps the projects of other workspaces out', async () => {
      const foreign = await api.storage.createTrack(createTrackInput(b.projectId, 'foreign'));
      const start = await bootstrap(selected, a.projectId, { track: foreign.id });
      const own = await createEpic(a.projectId);
      await api.storage.createEpic({
        projectId: b.projectId,
        statusId: b.statusIds[0],
        title: 'Foreign epic',
        description: null,
        tags: [],
        data: {},
        trackId: foreign.id,
      });

      const page = await readChanges<ProjectChangesPage>(selected, a.projectId, {
        track: foreign.id,
        after: start.cursor,
      });
      expect(page).toEqual({
        outcome: 'changes',
        cursor: expect.any(String),
        groups: [],
        hasMore: false,
      });
      const all = await bootstrap(selected, a.projectId);
      for (const foreignId of [b.projectId, foreign.id])
        expect(JSON.stringify([start, page, all])).not.toContain(foreignId);
      expect(own.id).toEqual(expect.any(String));
      readError(await selected('read', changesArgs(b.projectId)), {
        code: 'OPERATOR_ACCESS_DENIED',
      });
    });

    it('lists the open reviews of a project only to its own workspace', async () => {
      const own = await createEpic(a.projectId);
      const { id } = await requestReview(api, a.projectId, own.id);
      await requestReview(api, b.projectId, b.rootEpicId);

      expect(readResult(await selected('read', openReviewsArgs(a.projectId)))).toMatchObject({
        items: [{ requestId: id, epicIds: [own.id] }],
        total: 1,
      });
      readError(await selected('read', openReviewsArgs(b.projectId)), {
        code: 'OPERATOR_ACCESS_DENIED',
      });
    });

    it('never answers unchanged for a deleted project', async () => {
      const project = await api.storage.createProject({
        rootPath: `/tmp/deleted-project-${randomUUID()}`,
        name: 'Deleted project',
        description: null,
        isTemplate: false,
        workspaceId: a.workspaceId,
      });
      const { cursor } = await bootstrap(selected, project.id);
      expect(await readChanges(local, project.id, { after: cursor })).toEqual({
        outcome: 'unchanged',
      });

      await api.storage.deleteProject(project.id);

      const args = changesArgs(project.id, { after: cursor });
      readError(await local('read', args), { status: 404 });
      readError(await selected('read', args), { code: 'OPERATOR_ACCESS_DENIED' });
    });
  });

  it('is answered by the VM that owns the project and never by the copy at home', async () => {
    const pair = await startTwoInstances({
      claimedHost: { key: generateHostApiKey() },
      syncIntervalMs: 600_000,
      healthIntervalMs: 600_000,
    });
    try {
      const { home, host } = pair;
      const { projectId, statusIds } = seedRemoteProject(host.sqlite);
      const vm = await pair.registerRemote('changes-vm');
      await pair.bindProject(projectId, vm.id);
      const health = home.app.get(RemoteHealthService);
      expect(await health.refresh(vm.id)).toMatchObject({ online: true, versionMatches: true });
      const { workspaceId } = await home.storage.getProject(projectId);
      const callers: Record<string, Invoke> = {
        local: (tool, args) => call(home.url, tool, args),
        scoped: scopedCall(home.app, scopedCaller([workspaceId]), true),
        fallback: (_tool, args) =>
          callOnFallbackVm(host.app, 'read', args as OperationCallArgs, {
            remoteId: vm.id,
            peers: [{ remoteId: vm.id, name: vm.name }],
          }),
      };
      const starts = new Map<string, string>();
      for (const [name, invoke] of Object.entries(callers)) {
        const start = await bootstrap(invoke, projectId);
        starts.set(name, start.cursor);
        await expectRecoverable(invoke, start);
      }

      const epic = await host.storage.createEpic({
        projectId,
        statusId: statusIds[0],
        title: 'Written on the VM',
        description: null,
        tags: [],
        data: {},
      });
      const edited = await host.app.inject({
        method: 'PUT',
        url: `/api/epics/${epic.id}`,
        payload: { statusId: statusIds[1], version: epic.version },
      });
      expect(edited.statusCode).toBe(200);
      const review = await requestReview(host, projectId, epic.id);
      for (const [name, invoke] of Object.entries(callers)) {
        expect(readResult(await invoke('read', openReviewsArgs(projectId)))).toMatchObject({
          items: [{ requestId: review.id, epicIds: [epic.id] }],
        });
        const page = await readChanges<ProjectChangesPage>(invoke, projectId, {
          after: starts.get(name)!,
        });
        expect(page.groups).toMatchObject([
          { ref: epic.id, title: 'Written on the VM', steps: [{ code: 'updated' }] },
          { kind: 'review_request', ref: review.id, steps: [{ code: 'requested' }] },
        ]);
      }
      const direct = await home.app.inject(`/api/projects/${projectId}/changes`);
      expect(direct.statusCode).toBe(423);
      expect(direct.json()).toMatchObject({ code: 'PROJECT_REMOTE' });

      await host.app.get(HostSharedVmStore).abandon(projectId);
      const args = changesArgs(projectId, { after: starts.get('fallback')! });
      readError(await callers.fallback('read', args), { status: 404, code: 'PROJECT_NOT_ON_VM' });
      expect((await host.app.inject(`/api/projects/${projectId}/changes`)).statusCode).toBe(404);

      await host.close();
      expect(await health.refresh(vm.id)).toMatchObject({ online: false });
      const after = { after: starts.get('local')! };
      readError(await callers.local('read', changesArgs(projectId, after)), { status: 503 });
      readError(await callers.scoped('read', changesArgs(projectId, after)), {
        code: expect.any(String),
      });
    } finally {
      await pair.close();
    }
  }, 30_000);
});

describe('scoped collections', () => {
  let api: ApiTestApp;
  let a: ReturnType<typeof seedRemoteProject>;
  let b: ReturnType<typeof seedRemoteProject>;
  const remoteId = randomUUID();
  const data = {
    external: {
      projectId: 'tracker-project',
      sessionId: 'tracker-session',
      apiKey: 'fixture-value',
    },
  };
  const visible = { external: { ...data.external, apiKey: '[secret]' } };
  beforeAll(async () => {
    api = await createApiTestApp(configureSessionStandIn);
    a = seedRemoteProject(api.sqlite);
    api.sqlite.prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?").run(a.workspaceId);
    b = seedRemoteProject(api.sqlite);
    const child = await api.storage.getEpic(a.childEpicId);
    await api.storage.updateEpic(child.id, { data }, child.version);
  });
  afterAll(async () => api.close());

  function viewer(
    vm: boolean,
    readOnly: boolean,
    projectId = a.projectId,
    workspaceId = a.workspaceId,
  ) {
    const actor = scopedCaller([workspaceId], readOnly);
    if (vm) {
      actor.authority.owner = {
        kind: 'vm',
        remoteId,
        peerId: randomUUID(),
        projects: [{ projectId, workspaceId }],
      };
      actor.fallback = {
        remoteId,
        peers: [{ remoteId, name: 'VM' }],
        confirmDestructive: true,
        codeReadingEnabled: true,
      };
    }
    const invoke = scopedCall(api.app, actor);
    return (tool: Tool, args: object) =>
      invoke(tool, { ...args, target: vm ? { remoteId } : { projectId } });
  }

  it.each([false, true])(
    'returns committed epic metadata on create and update, VM=%s',
    async (vm) => {
      const invoke = viewer(vm, false);
      const title = randomUUID();
      const created = readResult<{ id: string; version: number }>(
        await invoke('write', {
          operation: 'epics.create',
          body: { title, data, projectId: a.projectId, statusId: a.statusIds[0] },
        }),
      );
      expect(created).toMatchObject({ title, data: visible });
      expect(await api.storage.getEpic(created.id)).toMatchObject({ title, data, version: 1 });
      const updated = readResult(
        await invoke('write', {
          operation: 'epics.update',
          params: { id: created.id },
          body: { version: created.version, data: { ...data, note: 'changed' } },
        }),
      );
      expect(updated).toMatchObject({ version: 2, data: { ...visible, note: 'changed' } });
      expect(await api.storage.getEpic(created.id)).toMatchObject({
        version: 2,
        data: { ...data, note: 'changed' },
      });
    },
  );

  it.each([false, true])(
    'reads the same metadata on detail and both epic list shapes, VM=%s',
    async (vm) => {
      const invoke = viewer(vm, true);
      const child = { id: a.childEpicId, data: visible };
      expect(
        readResult(await invoke('read', { operation: 'epics.get', params: { id: a.childEpicId } })),
      ).toMatchObject(child);
      for (const args of [
        { operation: 'epics.list', query: { projectId: a.projectId, parentId: a.rootEpicId } },
        { operation: 'epics.list-children', params: { id: a.rootEpicId } },
      ]) {
        expect(readResult(await invoke('read', args))).toMatchObject({ total: 1, items: [child] });
      }
      readError(await invoke('read', { operation: 'epics.get', params: { id: b.rootEpicId } }), {
        code: 'OPERATOR_ACCESS_DENIED',
      });
    },
  );

  it.each(['recipient', 'sender'])(
    'omits a deleted %s before preview, total and limit while keeping ordinary history',
    async (deleted) => {
      const { app, storage } = api;
      const { project } = await seedProject(storage, api.rootDir, randomUUID());
      const projectId = project.id;
      const provider = (await storage.listProviders()).items[0];
      const { agent, config } = await seedAgent(storage, projectId, provider.id, {
        options: null,
        env: null,
      });
      const removed = await storage.createAgent({
        projectId,
        profileId: agent.profileId,
        providerConfigId: config.id,
        name: 'Removed',
      });
      const invoke = viewer(false, false, projectId, project.workspaceId);
      const send = async (agentId: string, text: string) => {
        const sessionId = randomUUID();
        await app.get(SessionRowStore).insertSession({
          agentId,
          sessionId,
          tmuxSessionName: randomUUID(),
          epicId: null,
          providerName: provider.name,
          now: new Date().toISOString(),
          admit: () => undefined,
        });
        const sent = readResult<{ messageId: string }>(
          await invoke('write', {
            operation: 'agents.send-message',
            params: { id: agentId },
            body: { projectId, text },
          }),
        );
        expect(sent).toMatchObject({ status: 'delivered' });
        if (agentId === removed.id)
          app.get(SessionRowStore).stopSession(sessionId, new Date().toISOString(), null);
        return sent.messageId;
      };
      const live = await send(agent.id, 'live');
      const stale =
        deleted === 'recipient'
          ? await send(removed.id, 'stale')
          : (
              await app.get(SessionsMessagePoolService).enqueue(agent.id, 'stale', {
                source: 'mcp.send_message',
                senderAgentId: removed.id,
                immediate: true,
                projectId,
                agentName: agent.name,
              })
            ).logEntryId!;
      const ordinary = async () =>
        (
          await app.inject({
            method: 'GET',
            url: '/api/sessions/messages',
            query: { projectId, status: 'delivered' },
          })
        ).json();
      const history = await ordinary();
      expect(history).toMatchObject({ total: 2, messages: [{ id: stale }, { id: live }] });
      expect(
        readResult(
          await invoke('destroy', { operation: 'agents.delete', params: { id: removed.id } }),
        ),
      ).toEqual({ ok: true });
      expect(await ordinary()).toEqual(history);
      for (const vm of [false, true])
        for (const readOnly of [true, false]) {
          const read = viewer(vm, readOnly, projectId, project.workspaceId);
          const detail = (id: string) =>
            read('read', { operation: 'sessions.get-message', params: { id } });
          readError(await detail(stale), { code: 'OPERATOR_ACCESS_DENIED' });
          expect(readResult(await detail(live))).toMatchObject({
            message: { id: live, text: 'live' },
          });
          for (const limit of ['1', '100']) {
            expect(
              readResult(
                await read('read', {
                  operation: 'sessions.list-messages',
                  query: { projectId, limit },
                }),
              ),
            ).toMatchObject({ total: 1, messages: [{ id: live, preview: 'live' }] });
          }
        }
    },
  );
});

describe('retained event history', () => {
  let api: ApiTestApp;
  let a: ReturnType<typeof seedRemoteProject>;
  let b: ReturnType<typeof seedRemoteProject>;
  const remoteId = randomUUID();
  let older: string, neighbor: string, child: string, trackId: string, removed: string;
  type Page = {
    total: number;
    items: {
      id: string;
      name: string;
      payload: { projectId: string; epicId?: string; changes?: unknown };
    }[];
  };
  const ordinary = async (name: string) =>
    (
      await api.app.inject({
        method: 'GET',
        url: '/api/events',
        query: { name, ownerProjectId: a.projectId },
      })
    ).json<Page>();
  beforeAll(async () => {
    api = await createApiTestApp(configureSessionStandIn);
    a = seedRemoteProject(api.sqlite);
    api.sqlite.prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?").run(a.workspaceId);
    b = seedRemoteProject(api.sqlite);
    const projectId = a.projectId;
    const target = { projectId };
    const invoke = scopedCall(api.app, scopedCaller([a.workspaceId]));
    const create = async (title: string, parentId?: string) =>
      readResult<{ id: string }>(
        await invoke('write', {
          operation: 'epics.create',
          body: { title, projectId, statusId: a.statusIds[0], ...(parentId && { parentId }) },
        }),
      ).id;
    older = await create('Older');
    for (const [index, patch] of [
      { agentId: a.memberAgentId },
      { agentId: null },
      { title: 'Renamed' },
    ].entries()) {
      expect(
        readResult(
          await invoke('write', {
            operation: 'epics.update',
            target,
            params: { id: older },
            body: { version: index + 1, ...patch },
          }),
        ),
      ).toMatchObject(patch);
    }
    neighbor = await create('Live neighbor');
    child = await create('Child', neighbor);
    trackId = (await api.storage.createTrack(createTrackInput(projectId, 'poll'))).id;
    const moved = readResult<{ trackId: string }[]>(
      await invoke('write', {
        operation: 'epics.update-batch',
        target,
        body: {
          parentId: neighbor,
          targetTrackId: trackId,
          updates: [neighbor, child].map((id) => ({ id, version: 1, agentId: null })),
        },
      }),
    );
    expect(moved.map((row) => row.trackId)).toEqual([trackId, trackId]);
    expect(
      readResult(
        await invoke('destroy', { operation: 'epics.delete', target, params: { id: older } }),
      ),
    ).toEqual({ ok: true });
    removed = a.memberAgentId;
    await api.app.get(EventsService).publish('session.started', {
      projectId,
      agentId: removed,
      sessionId: randomUUID(),
      epicId: null,
      tmuxSessionName: 'retained',
    });
    expect(
      readResult(
        await invoke('destroy', { operation: 'agents.delete', target, params: { id: removed } }),
      ),
    ).toEqual({ ok: true });
    const independent = await api.storage.createAgent({
      projectId: b.projectId,
      profileId: b.profileId,
      providerConfigId: b.configId,
      name: 'Ordinary',
    });
    expect(
      (await api.app.inject({ method: 'DELETE', url: '/api/agents/' + independent.id })).statusCode,
    ).toBe(200);
    const log = api.app.get(EventLogService);
    await log.recordPublished({ name: 'fixture.sibling', payload: { projectId: b.projectId } });
    for (const payload of [
      {},
      { projectId, ownerProjectId: b.projectId },
      { projectId, epicId: b.rootEpicId },
      { projectId, epicId: neighbor, agentId: b.memberAgentId },
    ])
      await log.recordPublished({ name: 'epic.created', payload });
    for (const changes of [
      { agentId: { previous: null, current: b.leadAgentId } },
      { agentId: { previous: null } },
      { trackId: { previous: null, current: [] } },
    ])
      await log.recordPublished({
        name: 'epic.updated',
        payload: { projectId, epicId: neighbor, changes },
      });
    await log.recordPublished({
      name: 'session.started',
      payload: { projectId, sessionId: b.sessionId, agentId: a.memberAgentId },
    });
  });
  afterAll(async () => api.close());
  function viewer(vm: boolean, readOnly: boolean, entire: boolean) {
    const actor = scopedCaller(entire ? undefined : [a.workspaceId], readOnly);
    if (vm) {
      actor.authority.owner = {
        kind: 'vm',
        remoteId,
        peerId: randomUUID(),
        projects: [a, b].map(({ projectId, workspaceId }) => ({ projectId, workspaceId })),
      };
      actor.fallback = {
        remoteId,
        peers: [{ remoteId, name: 'VM' }],
        confirmDestructive: true,
        codeReadingEnabled: true,
      };
    }
    const call = (args: object) =>
      scopedRpc<ToolResult>(api.app, actor, false, 'tools/call', {
        name: 'devchain_operations_read',
        arguments: { operation: 'events.list', ...args },
      });
    return {
      actor,
      call,
      read: (query: object) => call({ query, ...(vm && { target: { remoteId } }) }),
    };
  }

  it('persists each notification once for a committed member deletion', () => {
    expect(api.sqlite.prepare('SELECT id FROM agents WHERE id=?').get(removed)).toBeUndefined();
    const rows = api.sqlite
      .prepare(
        "SELECT name,payload_json FROM events WHERE name IN ('agent.deleted','team.member.removed') AND json_extract(payload_json,'$.projectId')=? ORDER BY name",
      )
      .all(a.projectId) as { name: string; payload_json: string }[];
    expect(
      rows.map((row) => ({ name: row.name, payload: JSON.parse(row.payload_json) })),
    ).toMatchObject([
      {
        name: 'agent.deleted',
        payload: { agentId: removed, projectId: a.projectId, teamId: a.teamId },
      },
      {
        name: 'team.member.removed',
        payload: { removedAgentId: removed, projectId: a.projectId, teamId: a.teamId },
      },
    ]);
  });

  it('keeps ordinary retained history and live neighbors', async () => {
    for (const name of ['epic.created', 'epic.updated', 'epic.deleted']) {
      const page = await ordinary(name);
      expect(page.items.some((item) => item.payload.epicId === older)).toBe(true);
      if (name !== 'epic.deleted')
        expect(page.items.some((item) => item.payload.epicId === neighbor)).toBe(true);
    }
    expect((await ordinary('session.started')).total).toBe(2);
    expect(await ordinary('agent.deleted')).toMatchObject({
      total: 1,
      items: [{ payload: { agentId: removed, projectId: a.projectId } }],
    });
    expect(await ordinary('team.member.removed')).toMatchObject({
      total: 1,
      items: [{ payload: { removedAgentId: removed, projectId: a.projectId } }],
    });
    const control = await api.app.inject({
      method: 'GET',
      url: '/api/events',
      query: { name: 'agent.deleted', ownerProjectId: b.projectId },
    });
    expect(control.json()).toMatchObject({
      total: 1,
      items: [{ payload: { projectId: b.projectId } }],
    });
  });

  it.each([
    ['Home selected read', false, true, false],
    ['Home selected Full', false, false, false],
    ['Home Entire', false, false, true],
    ['VM selected read', true, true, false],
    ['VM selected Full', true, false, false],
    ['VM Entire', true, false, true],
  ] as const)('pages retained events on %s', async (_label, vm, readOnly, entire) => {
    const { read } = viewer(vm, readOnly, entire);
    for (const filterOwner of [false, true]) {
      const filter = filterOwner ? { ownerProjectId: a.projectId } : {};
      const poll = async (name: string, query: object = {}) => {
        const { result, projectAccess } = await read({ ...filter, name, ...query });
        const page = readResult<Page>(result);
        expect(projectAccess.returnedProjectIds).toEqual([a.projectId]);
        expect(JSON.stringify(page)).not.toContain(b.projectId);
        return page;
      };
      for (const [name, count] of [
        ['epic.created', 3],
        ['epic.updated', 5],
        ['epic.deleted', 1],
      ] as const) {
        const full = await poll(name);
        expect(full.total).toBe(count);
        expect(full.items).toHaveLength(count);
        expect(full.items.some((item) => item.payload.epicId === older)).toBe(true);
        if (name === 'epic.updated') {
          expect(full.items.map((item) => item.payload.changes)).toEqual(
            expect.arrayContaining([
              { agentId: expect.objectContaining({ previous: null, current: a.memberAgentId }) },
              { agentId: expect.objectContaining({ previous: a.memberAgentId, current: null }) },
              { title: { previous: 'Older', current: 'Renamed' } },
              { trackId: { previous: null, current: trackId } },
            ]),
          );
          expect(
            full.items.filter(
              (item) => item.payload.changes && 'trackId' in (item.payload.changes as object),
            ),
          ).toHaveLength(2);
        }
        for (const [offset, item] of full.items.entries()) {
          const page = await poll(name, { limit: '1', offset: String(offset) });
          expect(page).toMatchObject({ total: count, items: [{ id: item.id }] });
        }
      }
      const deleted = await read({ ...filter, name: 'agent.deleted' });
      const agents = readResult<Page>(deleted.result);
      expect(agents.total).toBe(entire && !filterOwner ? 2 : 1);
      expect(agents.items.filter((row) => row.payload.projectId === a.projectId)).toMatchObject([
        { payload: { agentId: removed } },
      ]);
      expect(await poll('team.member.removed')).toMatchObject({
        total: 1,
        items: [{ payload: { removedAgentId: removed, teamId: a.teamId } }],
      });
      expect(await poll('session.started')).toMatchObject({
        total: 1,
        items: [{ payload: { agentId: removed } }],
      });
      const mixed = await read(filter);
      const page = readResult<Page>(mixed.result);
      expect(page.total).toBe(page.items.length);
      expect(page.items.filter((item) => item.name === 'epic.updated')).toHaveLength(5);
      const both = entire && !filterOwner;
      expect(mixed.projectAccess.returnedProjectIds).toEqual(
        (both ? [a.projectId, b.projectId] : [a.projectId]).sort(),
      );
      expect(page.items.some((item) => item.name === 'fixture.sibling')).toBe(both);
    }
  });
  it.each([false, true])(
    'discards an event page if ownership changes after querying, VM=%s',
    async (vm) => {
      const { actor, read } = viewer(vm, true, false);
      let live = actor.authority;
      actor.currentAuthority = () => live;
      const service = api.app.get(EventLogService);
      const original = service.listEvents.bind(service);
      const move = api.sqlite.prepare('UPDATE projects SET workspace_id=? WHERE id=?');
      const transition = jest
        .spyOn(service, 'listEvents')
        .mockImplementationOnce(async (filters) => {
          const page = await original(filters);
          expect(page.total).toBe(1);
          if (vm) {
            const { owner } = actor.authority;
            if (owner.kind !== 'vm') throw new Error('Expected VM');
            live = { ...actor.authority, owner: { ...owner, projects: [] } };
          } else move.run(b.workspaceId, a.projectId);
          return page;
        });
      try {
        const { result, projectAccess } = await read({
          name: 'epic.deleted',
          ownerProjectId: a.projectId,
        });
        readError(result, { code: 'OPERATOR_ACCESS_DENIED' });
        expect(projectAccess.returnedProjectIds).toEqual([]);
        expect(transition).toHaveBeenCalledTimes(1);
      } finally {
        transition.mockRestore();
        if (!vm) move.run(a.workspaceId, a.projectId);
      }
    },
  );

  it('carries proof of retained owners to continuations and refuses changes to VM assignments', async () => {
    const { actor, read, call } = viewer(true, true, false);
    const name = 'fixture.long-history';
    await api.app.get(EventLogService).recordPublished({
      name,
      payload: { projectId: a.projectId, epicId: older, description: 'retained'.repeat(12000) },
    });
    const first = await read({ name, ownerProjectId: a.projectId });
    expect(first.projectAccess).toEqual({
      targetProjectIds: [a.projectId],
      returnedProjectIds: [a.projectId],
    });
    const { resultId, nextOffset } = JSON.parse(
      first.result.content[0].text.split(RESULT_PART_TRAILER)[1],
    );
    const args = { resultId, resultOffset: nextOffset };
    const next = await call(args);
    expect(next.result.isError).toBeUndefined();
    expect(next.projectAccess).toEqual(first.projectAccess);
    const { owner } = actor.authority;
    if (owner.kind !== 'vm') throw new Error('Expected VM');
    actor.currentAuthority = () => ({ ...actor.authority, owner: { ...owner, projects: [] } });
    expect((await call(args)).result.isError).toBe(true);
  });

  it('counts only eligible rows across tied timestamps and internal batch boundaries', async () => {
    const insert = api.sqlite.prepare(
      "INSERT INTO events(id,name,payload_json,published_at) VALUES (?, 'fixture.paging', ?, ?)",
    );
    const stamp = new Date().toISOString();
    for (let i = 0; i < 520; i++) {
      insert.run(
        'page-' + String(i).padStart(3, '0'),
        JSON.stringify({ projectId: a.projectId, epicId: i % 2 ? older : b.rootEpicId }),
        stamp,
      );
    }
    const { read } = viewer(false, true, false);
    const { result } = await read({ name: 'fixture.paging', limit: '2', offset: '255' });
    expect(readResult(result)).toMatchObject({
      total: 260,
      items: [{ id: 'page-009' }, { id: 'page-007' }],
    });
  });
});

describe('real event polling', () => {
  let api: ApiTestApp;
  let a: ReturnType<typeof seedRemoteProject>;
  let b: ReturnType<typeof seedRemoteProject>;
  const visible: string[] = [];
  const remoteId = randomUUID();
  beforeAll(async () => {
    api = await createApiTestApp(configureSessionStandIn);
    a = seedRemoteProject(api.sqlite);
    api.sqlite.prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?").run(a.workspaceId);
    b = seedRemoteProject(api.sqlite);
    const invoke = scopedCall(api.app, scopedCaller());
    for (const row of [a, a, b]) {
      const projectId = row.projectId;
      const title = randomUUID();
      const { id } = readResult<{ id: string }>(
        await invoke('write', {
          operation: 'epics.create',
          body: { projectId, statusId: row.statusIds[0], title },
        }),
      );
      readResult(
        await invoke('write', {
          operation: 'epics.update',
          target: { projectId },
          params: { id },
          body: { version: 1, title: title + ' updated' },
        }),
      );
      if (row === a) visible.push(id);
    }
  });
  afterAll(async () => api.close());

  it('counts project messages only for the requested source and authorized destination', async () => {
    api.sqlite.prepare("UPDATE project_workspaces SET name='Beta' WHERE id=?").run(b.workspaceId);
    const c = seedRemoteProject(api.sqlite);
    await api.storage.updateProject(c.projectId, { workspaceId: a.workspaceId });
    const name = 'agent.message.sent';
    const publish = async (
      source: typeof a,
      target: typeof a,
      sender = source.leadAgentId,
      recipient = target.leadAgentId,
    ) =>
      api.app.get(EventsService).publish(name, {
        projectId: source.projectId,
        routingKind: 'project',
        sourceProjectId: source.projectId,
        sourceProjectName: 'Source',
        targetProjectId: target.projectId,
        targetProjectName: 'Destination',
        senderAgentId: sender,
        senderAgentName: 'Sender',
        recipients: [{ agentId: recipient, agentName: 'Recipient', status: 'queued' }],
        recipientCount: 1,
        deliveryStatus: 'queued',
      });
    await publish(a, c);
    await publish(c, a);
    await publish(a, b);
    // Both projects are visible, but these participants belong to the wrong end.
    await publish(a, c, c.leadAgentId);
    await publish(a, c, a.leadAgentId, a.leadAgentId);
    const invoke = scopedCall(api.app, scopedCaller([a.workspaceId], true));
    const poll = async (ownerProjectId?: string) =>
      readResult(
        await invoke('read', {
          operation: 'events.list',
          query: { name, limit: '1', ...(ownerProjectId && { ownerProjectId }) },
        }),
      );
    expect(await poll(a.projectId)).toMatchObject({
      total: 1,
      items: [{ payload: { sourceProjectId: a.projectId, targetProjectId: c.projectId } }],
    });
    const all = await poll();
    expect(all).toMatchObject({ total: 2, limit: 1 });
    expect(JSON.stringify(all)).not.toContain(b.projectId);
  });

  it.each(['epic.created', 'epic.updated'])(
    'filters ordinary %s polls by actual owner',
    async (name) => {
      const poll = async (ownerProjectId?: string) =>
        (
          await api.app.inject({
            method: 'GET',
            url: '/api/events',
            query: { name, ...(ownerProjectId && { ownerProjectId }) },
          })
        ).json();
      expect(await poll()).toMatchObject({ total: 3 });
      expect(await poll(a.projectId)).toMatchObject({
        total: 2,
        items: visible
          .slice()
          .reverse()
          .map((epicId) => ({ name, payload: { projectId: a.projectId, epicId } })),
      });
    },
  );

  it.each([
    ['Home selected read', false, true, false],
    ['Home selected Full', false, false, false],
    ['Home Entire', false, false, true],
    ['VM selected read', true, true, false],
    ['VM selected Full', true, false, false],
    ['VM Entire', true, false, true],
  ] as const)('pages emitted events on %s', async (_label, vm, readOnly, entire) => {
    const actor = scopedCaller(entire ? undefined : [a.workspaceId], readOnly);
    if (vm) {
      actor.authority.owner = {
        kind: 'vm',
        remoteId,
        peerId: randomUUID(),
        projects: [a, b].map(({ projectId, workspaceId }) => ({ projectId, workspaceId })),
      };
      actor.fallback = {
        remoteId,
        peers: [{ remoteId, name: 'VM' }],
        confirmDestructive: true,
        codeReadingEnabled: true,
      };
    }
    const poll = async (query: object) =>
      scopedRpc<ToolResult>(api.app, actor, false, 'tools/call', {
        name: 'devchain_operations_read',
        arguments: { operation: 'events.list', ...(vm && { target: { remoteId } }), query },
      });
    for (const name of ['epic.created', 'epic.updated']) {
      for (const ownerProjectId of [undefined, a.projectId]) {
        const { result, projectAccess } = await poll({
          name,
          ...(ownerProjectId && { ownerProjectId }),
          limit: '1',
          offset: '1',
        });
        const both = entire && !ownerProjectId;
        expect(readResult(result)).toMatchObject({
          total: both ? 3 : 2,
          limit: 1,
          offset: 1,
          items: [{ name, payload: { projectId: a.projectId, epicId: visible[both ? 1 : 0] } }],
        });
        expect(projectAccess.returnedProjectIds).toEqual([a.projectId]);
        expect(projectAccess.targetProjectIds).toContain(a.projectId);
        if (!entire) expect(projectAccess.targetProjectIds).not.toContain(b.projectId);
        expect(JSON.stringify(result)).not.toContain(b.projectId);
      }
      if (!entire)
        readError((await poll({ name, ownerProjectId: b.projectId })).result, {
          code: 'OPERATOR_ACCESS_DENIED',
        });
    }
  });
});

// Real SDK transports, project stores and REST routes must agree on identity and access.
describe('scoped Operator dispatch', () => {
  let api: ApiTestApp;
  let a: ReturnType<typeof seedRemoteProject>;
  let b: ReturnType<typeof seedRemoteProject>;
  beforeAll(async () => {
    api = await createApiTestApp(configureSessionStandIn);
    a = seedRemoteProject(api.sqlite);
    api.sqlite.prepare("UPDATE project_workspaces SET name='Alpha' WHERE id=?").run(a.workspaceId);
    b = seedRemoteProject(api.sqlite);
  });
  afterAll(async () => api.close());

  it.each([false, true])(
    'filters discovery, execution and counts with modern=%s',
    async (modern) => {
      const actor = scopedCaller([a.workspaceId], true);
      const invoke = scopedCall(api.app, actor, modern);
      const list = await scopedRpc<{ tools: Array<{ name: string }> }>(
        api.app,
        actor,
        modern,
        'tools/list',
      );
      expect(list.result.tools.map((tool) => tool.name)).toEqual([
        'devchain_operations_find',
        'devchain_operations_describe',
        'devchain_operations_read',
      ]);
      const briefing = readResult<{ start: object }>(await invoke('find', {}));
      expect(JSON.stringify(briefing.start)).not.toContain('devchain_operations_write');
      const operations = readResult<{ operations: Array<{ id: string }> }>(
        await invoke('find', { domain: 'questions' }),
      );
      expect(operations.operations.map((o) => o.id)).toEqual(['questions.get', 'questions.list']);
      for (const id of ['settings.get', 'agents.send-message', 'remotes.list-ssh-keys']) {
        const error = await invoke('describe', { ids: [id] });
        expect(error.isError).toBe(true);
        expect(JSON.stringify(error)).not.toContain(id);
      }
      for (const operation of ['projects.list', 'projects.list-progress']) {
        const page = readResult(
          await invoke('read', { operation, query: { limit: '1', offset: '0' } }),
        );
        expect(page).toMatchObject({ total: 1, items: [{ id: a.projectId }] });
        expect(
          readResult(await invoke('read', { operation, query: { limit: '1', offset: '1' } })),
        ).toMatchObject({ total: 1, items: [] });
      }
      const target = { projectId: a.projectId };
      const denied = await invoke('read', {
        operation: 'epics.get',
        target,
        params: { id: b.rootEpicId },
      });
      readError(denied, { code: 'OPERATOR_ACCESS_DENIED' });
      expect(JSON.stringify(denied)).not.toContain(b.projectId);
      expect(
        readResult(
          await invoke('read', { operation: 'epics.get', target, params: { id: a.rootEpicId } }),
        ),
      ).toMatchObject({ id: a.rootEpicId });
      const dryRun = {
        operation: 'projects.import',
        params: { id: a.projectId },
        body: { statuses: [{ label: 'New', color: '#ffffff', position: 0 }] },
      };
      expect(
        (await invoke('read', { ...dryRun, query: { dryRun: 'true' } })).isError,
      ).toBeUndefined();
      readError(await invoke('read', dryRun), { code: 'OPERATOR_ACCESS_DENIED' });
    },
  );

  function vmActor(selected: boolean) {
    const actor = scopedCaller(selected ? [a.workspaceId] : undefined);
    const remoteId = randomUUID();
    actor.authority.owner = {
      kind: 'vm',
      remoteId,
      peerId: randomUUID(),
      projects: [a, b].map(({ projectId, workspaceId }) => ({ projectId, workspaceId })),
    };
    actor.fallback = {
      remoteId,
      peers: [{ remoteId, name: 'VM' }],
      confirmDestructive: true,
      codeReadingEnabled: true,
    };
    return { actor, remoteId };
  }

  it.each(['settings.get', 'health.check', 'providers.update'])(
    'reports routing evidence for %s without inventing returned projects',
    async (operation) => {
      const { actor, remoteId } = vmActor(false);
      const projectId = a.projectId;
      const write = operation === 'providers.update';
      const provider = (await api.storage.listProviders()).items[0];
      for (const target of [{ remoteId }, { projectId }, { projectId, remoteId }]) {
        const { result, projectAccess } = await scopedRpc<ToolResult>(
          api.app,
          actor,
          true,
          'tools/call',
          {
            name: write ? 'devchain_operations_write' : 'devchain_operations_read',
            arguments: {
              operation,
              target,
              ...(write && { params: { id: provider.id }, body: { autoCompactThreshold: 82 } }),
            },
          },
        );
        expect(readResult(result)).toBeDefined();
        expect(projectAccess).toEqual({
          targetProjectIds: target.projectId ? [projectId] : [],
          returnedProjectIds: [],
        });
      }
    },
  );

  it.each(['projects.list', 'projects.list-progress'])(
    'accepts initial read offset zero for %s without narrowing results to the routing hint',
    async (operation) => {
      const { app } = api;
      for (const selected of [true, false]) {
        const { actor, remoteId } = vmActor(selected);
        for (const caller of [actor, scopedCaller(selected ? [a.workspaceId] : undefined, true)]) {
          const input = {
            operation,
            ...(caller.fallback && { target: { remoteId, projectId: a.projectId } }),
          };
          const invoke = scopedCall(app, caller, true);
          const initial = readResult<{ items: { id: string }[] }>(await invoke('read', input));
          expect(initial.items.map((row) => row.id).sort()).toEqual(
            selected ? [a.projectId] : [a.projectId, b.projectId].sort(),
          );
          const zero = await invoke('read', { ...input, resultOffset: 0 });
          expect(readResult<{ items: { id: string }[] }>(zero).items.map((row) => row.id)).toEqual(
            initial.items.map((row) => row.id),
          );
          for (const resultOffset of [1, -1, 0.5, '0', null]) {
            expect((await invoke('read', { ...input, resultOffset })).isError).toBe(true);
          }
        }
      }
      const { actor } = vmActor(false);
      for (const args of [{ operation }, { operation, resultOffset: 0 }]) {
        const legacy = await callOnFallbackVm(app, 'read', args, actor.fallback!);
        expect(readResult(legacy)).toMatchObject({ total: 2 });
        const local = await app
          .get(OperatorMcpService)
          .callTool('devchain_operations_read', args, { kind: 'local' });
        expect(readResult(local as ToolResult)).toMatchObject({ total: 2 });
      }
    },
  );

  it('retains routing evidence across stored instance reads and rechecks the live assignment', async () => {
    const { actor } = vmActor(false);
    const { sqlite, app } = api;
    const provider = (await api.storage.listProviders()).items[0];
    const update = sqlite.prepare('UPDATE providers SET bin_path=? WHERE id=?');
    const operation = 'providers.list';
    const target = { projectId: a.projectId };
    const read = (args: object) =>
      scopedRpc<ToolResult>(app, actor, true, 'tools/call', {
        name: 'devchain_operations_read',
        arguments: { operation, ...args },
      });
    try {
      update.run('Fixture'.repeat(20000), provider.id);
      const first = await read({ target });
      const { resultId, nextOffset } = JSON.parse(
        first.result.content[0].text.split(RESULT_PART_TRAILER)[1],
      );
      const more = { resultId, resultOffset: nextOffset };
      const part = await read(more);
      expect(part.result.isError).toBeUndefined();
      expect(part.projectAccess.targetProjectIds).toEqual([a.projectId]);
      expect((await read({ ...more, target })).result.isError).toBe(true);
      const { owner } = actor.authority;
      if (owner.kind !== 'vm') throw new Error('Expected VM authority');
      actor.currentAuthority = () => ({
        ...actor.authority,
        owner: { ...owner, projects: [{ projectId: a.projectId, workspaceId: b.workspaceId }] },
      });
      expect((await read(more)).result.isError).toBe(true);
    } finally {
      update.run(provider.binPath, provider.id);
    }
  });

  it.each([false, true])(
    'supports assignments, launches, messages and delegated answers with selected=%s',
    async (selected) => {
      const { app, storage, sqlite } = api;
      const { project, status } = await seedProject(storage, api.rootDir, randomUUID());
      const provider =
        (await storage.listProviders()).items.find((p) => p.name === 'codex') ??
        (await storage.createProvider({ name: 'codex', binPath: process.execPath }));
      const { agent } = await seedAgent(storage, project.id, provider.id, {
        env: null,
        options: null,
      });
      const workspaceIds = selected ? [project.workspaceId] : undefined;
      const actor = scopedCaller(workspaceIds);
      const invoke = scopedCall(app, actor, selected);
      const tools = await scopedRpc<{ tools: Array<{ name: string; description: string }> }>(
        app,
        actor,
        selected,
        'tools/list',
      );
      expect(tools.result.tools).toHaveLength(5);
      expect(
        tools.result.tools.find((t) => t.name === 'devchain_operations_destroy')?.description,
      ).toContain('ask the user to confirm');
      if (!selected)
        expect(readResult(await invoke('find', {}))).toMatchObject({ start: OPERATOR_BRIEFING });
      const projectId = project.id;
      const { id: epicId } = readResult<{ id: string }>(
        await invoke('write', {
          operation: 'epics.create',
          body: { projectId, statusId: status.id, title: 'Scope' },
        }),
      );
      const input = {
        operation: 'epics.update',
        params: { id: epicId },
        target: { projectId },
        body: { version: 1, agentId: agent.id },
      };
      expect(readResult(await invoke('write', input))).toMatchObject({ agentId: agent.id });
      const sessionId = await exerciseAgentSession(
        '',
        app,
        { projectId, agentId: agent.id, epicId },
        'Test delivery',
        async (_origin, tool, args) => invoke(tool, args),
      );
      const session = app.get(TerminalSessionRegistry);
      const current = sqlite
        .prepare('SELECT tmux_session_id AS name,started_at AS startedAt FROM sessions WHERE id=?')
        .get(sessionId) as { name: string; startedAt: string };
      session.create(sessionId, current.name);
      try {
        const questions = app.get(QuestionsService);
        const q = await questions.ask(
          { projectId, agentId: agent.id, sessionId, trackId: null, startedAt: current.startedAt },
          { requestKey: randomUUID(), text: 'Choose' },
        );
        const params = { projectId, requestId: q.requestId };
        const apply = { operation: 'questions.apply-action', params };
        const target = { sessionId, runId: q.runId, revision: q.revision, actionKey: randomUUID() };
        expect(
          readResult(await invoke('read', { operation: 'questions.get', params })),
        ).toMatchObject({ actions: [] });
        readError(await invoke('write', { ...apply, body: { ...target, action: 'delegate' } }), {
          code: 'OPERATOR_ACCESS_DENIED',
        });
        const grant = await questions.act(projectId, q.requestId, 'User', {
          ...target,
          action: 'delegate',
        });
        const answer = await invoke('write', {
          ...apply,
          body: {
            ...target,
            actionKey: randomUUID(),
            revision: grant.revision,
            action: 'answer',
            text: 'Approved',
          },
        });
        expect(readResult(answer)).toMatchObject({
          state: 'answered',
          result: { responder: 'Operator' },
        });
      } finally {
        session.dispose(sessionId);
      }
    },
    30000,
  );

  it('refuses a mixed batch before any assignment, including for Entire', async () => {
    const args = {
      operation: 'epics.update-batch',
      target: { projectId: a.projectId },
      body: {
        updates: [
          { id: a.rootEpicId, agentId: a.memberAgentId, version: 1 },
          { id: a.peerEpicId, agentId: b.memberAgentId, version: 1 },
        ],
      },
    };
    for (const actor of [scopedCaller([a.workspaceId]), scopedCaller()]) {
      readError(await scopedCall(api.app, actor)('write', args), {
        code: 'OPERATOR_ACCESS_DENIED',
      });
      expect(await api.storage.getEpic(a.rootEpicId)).toMatchObject({
        version: 1,
        agentId: a.leadAgentId,
      });
    }
  });

  it('retains the next page of the same app when routine answers turn off', async () => {
    api.sqlite
      .prepare('UPDATE epics SET description=? WHERE id=?')
      .run('Long detail '.repeat(11000), a.spareEpicId);
    const actor = scopedCaller([a.workspaceId]);
    actor.authority.context.routineAnswers = true;
    const operation = 'epics.get';
    const result = await scopedCall(api.app, actor)('read', {
      operation,
      params: { id: a.spareEpicId },
      target: { projectId: a.projectId },
    });
    const { resultId, nextOffset } = JSON.parse(
      result.content[0].text.split(RESULT_PART_TRAILER)[1],
    );
    const narrowed = scopedCaller([a.workspaceId]);
    const page = await scopedCall(api.app, narrowed)('read', {
      operation,
      resultId,
      resultOffset: nextOffset,
    });
    expect(page.isError).toBeFalsy();
    expect(page.content[0].text).toContain('Long detail');
  });

  it('checks grant and membership on each continuation without replaying the read', async () => {
    const { app, sqlite } = api;
    sqlite
      .prepare('UPDATE epics SET description=? WHERE id=?')
      .run('Long detail '.repeat(11000), a.spareEpicId);
    const actor = scopedCaller([a.workspaceId], true);
    const operation = 'epics.get';
    const result = await scopedCall(app, actor)('read', {
      operation,
      params: { id: a.spareEpicId },
      target: { projectId: a.projectId },
    });
    const { resultId, nextOffset } = JSON.parse(
      result.content[0].text.split(RESULT_PART_TRAILER)[1],
    );
    const args = { operation, resultId, resultOffset: nextOffset };
    const stranger = scopedCaller([a.workspaceId], true);
    stranger.authority.context.connectionTag = 'another';
    const edited = scopedCaller([a.workspaceId], true);
    edited.authority.context.policy.revision++;
    for (const other of [stranger, edited])
      readError(await scopedCall(app, other)('read', args), { code: 'OPERATOR_ACCESS_DENIED' });
    expect(
      (await scopedCall(app, scopedCaller([a.workspaceId], true), true)('read', args)).isError,
    ).toBeUndefined();
    await expect(
      scopedCall(app, { ...actor, currentAuthority: () => null })('read', args),
    ).rejects.toMatchObject({ status: 403 });
    const move = sqlite.prepare('UPDATE projects SET workspace_id=? WHERE id=?');
    move.run(b.workspaceId, a.projectId);
    try {
      readError(await scopedCall(app, actor)('read', args), { code: 'OPERATOR_ACCESS_DENIED' });
    } finally {
      move.run(a.workspaceId, a.projectId);
    }
  });

  it('scopes direct VM results by trusted Home assignments and emits actual access evidence', async () => {
    const { actor, remoteId } = vmActor(true);
    const input = { operation: 'epics.get', params: { id: a.rootEpicId }, target: { remoteId } };
    const { result, projectAccess } = await scopedRpc<ToolResult>(
      api.app,
      actor,
      false,
      'tools/call',
      { name: 'devchain_operations_read', arguments: input },
    );
    expect(readResult(result)).toMatchObject({ id: a.rootEpicId });
    expect(projectAccess).toEqual({
      targetProjectIds: [a.projectId],
      returnedProjectIds: [a.projectId],
    });
    const invoke = scopedCall(api.app, actor, true);
    readError(await invoke('read', { ...input, params: { id: b.rootEpicId } }), {
      code: 'OPERATOR_ACCESS_DENIED',
    });
    const config = await invoke('read', {
      operation: 'provider-configs.get',
      params: { id: a.configId },
      target: { remoteId },
    });
    expect(readResult(config)).toMatchObject({ env: { CONFIG_SECRET: '[secret]' } });
    expect(
      readResult(
        await invoke('read', { operation: 'projects.list-progress', target: { remoteId } }),
      ),
    ).toMatchObject({ total: 1, items: [{ id: a.projectId }] });
  });

  it.each([false, true])(
    'rechecks a project move after REST dispatch, already queued=%s',
    async (queued) => {
      const { app, sqlite, storage } = api;
      const original = storage.updateProject.bind(storage);
      const move = sqlite.prepare('UPDATE projects SET workspace_id=? WHERE id=?');
      const before = await storage.getProject(a.projectId);
      // Let a competing workspace move precede admission or complete ahead of a queued update.
      const transition = jest
        .spyOn(storage, 'updateProject')
        .mockImplementationOnce(async (id, body) => {
          if (!queued) {
            move.run(b.workspaceId, id);
            return original(id, body);
          }
          const reservation = reserveTransactionAdmission(sqlite);
          try {
            await reservation.previous;
            const pending = original(id, body);
            move.run(b.workspaceId, id);
            return pending;
          } finally {
            reservation.release();
          }
        });
      try {
        const result = await scopedCall(app, scopedCaller([a.workspaceId]))('write', {
          operation: 'projects.update',
          params: { id: a.projectId },
          body: { name: 'Not permitted' },
        });
        readError(result, { code: 'OPERATOR_ACCESS_DENIED' });
        expect(await storage.getProject(a.projectId)).toMatchObject({
          workspaceId: b.workspaceId,
          name: before.name,
        });
      } finally {
        transition.mockRestore();
        move.run(a.workspaceId, a.projectId);
      }
    },
  );

  it('scopes project messages and event totals before applying their limits', async () => {
    const actor = scopedCaller([a.workspaceId], true);
    const invoke = scopedCall(api.app, actor);
    const messages = api.app.get(MessageLogService);
    for (const [index, row] of [a, b].entries()) {
      messages.addEntry({
        id: randomUUID(),
        text: row.projectId,
        agentId: row.memberAgentId,
        agentName: 'Member',
        status: 'queued',
        timestamp: index,
        projectId: row.projectId,
        source: 'rest',
        immediate: false,
      });
      await api.app.get(EventLogService).recordPublished({
        name: 'fixture.event',
        payload: { ownerProjectId: row.projectId },
      });
    }
    for (const payload of [
      {},
      { projectId: a.projectId, ownerProjectId: b.projectId },
      { projectId: b.projectId, ownerProjectId: a.projectId },
      { projectId: null, ownerProjectId: a.projectId },
    ]) {
      await api.app.get(EventLogService).recordPublished({ name: 'fixture.event', payload });
    }
    const log = await invoke('read', {
      operation: 'sessions.list-messages',
      query: { limit: '1' },
    });
    expect(readResult(log)).toMatchObject({ total: 1, messages: [{ projectId: a.projectId }] });
    const events = await invoke('read', {
      operation: 'events.list',
      query: { name: 'fixture.event', limit: '1' },
    });
    expect(readResult(events)).toMatchObject({
      total: 1,
      items: [{ payload: { ownerProjectId: a.projectId } }],
    });
    expect(JSON.stringify(events)).not.toContain(b.projectId);
  });

  it('uses the live switch and VM capability only on the authenticated Home route', async () => {
    const pair = await startTwoInstances({
      claimedHost: { key: generateHostApiKey() },
      syncIntervalMs: 600000,
      healthIntervalMs: 600000,
    });
    const { home, host } = pair;
    const sessionId = randomUUID();
    try {
      const { projectId, memberAgentId: agentId } = seedRemoteProject(host.sqlite);
      const vm = await pair.registerRemote('questions');
      await pair.bindProject(projectId, vm.id);
      const health = home.app.get(RemoteHealthService);
      const state = await health.refresh(vm.id);
      expect(state).toMatchObject({
        online: true,
        versionMatches: true,
        operatorRoutineAnswers: true,
      });
      const { workspaceId } = await home.storage.getProject(projectId);
      const actor = scopedCaller([workspaceId]);
      actor.authority.context.routineAnswers = true;
      const invoke = scopedCall(home.app, actor);
      const startedAt = new Date().toISOString();
      host.sqlite
        .prepare(
          "INSERT INTO sessions(id,agent_id,tmux_session_id,status,started_at,created_at,updated_at) VALUES (?,?,'picker','running',?,?,?)",
        )
        .run(sessionId, agentId, startedAt, startedAt, startedAt);
      host.app.get(TerminalSessionRegistry).create(sessionId, 'picker');
      const service = host.app.get(QuestionsService);
      const q = await service.ask(
        { projectId, sessionId, agentId, startedAt, trackId: null },
        { requestKey: randomUUID(), text: 'Which?' },
      );
      const params = { projectId, requestId: q.requestId };
      const read = { operation: 'questions.get', params };
      const write = {
        operation: 'questions.apply-action',
        params,
        body: {
          sessionId,
          runId: q.runId,
          revision: q.revision,
          actionKey: randomUUID(),
          action: 'answer',
          text: 'red',
        },
      };
      const actions = async () =>
        readResult<{ actions: string[] }>(await invoke('read', read)).actions;
      expect(await actions()).toEqual(['answer']);
      const direct = scopedCaller([workspaceId]);
      direct.authority.context.routineAnswers = true;
      direct.authority.owner = {
        kind: 'vm',
        remoteId: vm.id,
        peerId: vm.tlsFingerprint!,
        projects: [{ projectId, workspaceId }],
      };
      expect((await scopedCall(host.app, direct)('write', write)).isError).toBe(true);

      // Older VMs can have exactly the same version. Their strict request parser rejects unknown fields.
      const legacy = jest
        .spyOn(health, 'getState')
        .mockReturnValue({ ...state, operatorRoutineAnswers: undefined });
      expect(await actions()).toEqual([]);
      expect((await invoke('write', write)).isError).toBe(true);
      expect(
        readResult(await invoke('read', { operation: 'questions.list', params: { projectId } })),
      ).toMatchObject({ items: [{ actions: [] }] });
      legacy.mockRestore();

      const settings = home.app.get(SettingsService);
      const keys = home.app.get(RemoteApiKeyService);
      const get = keys.get.bind(keys);
      jest.spyOn(keys, 'get').mockImplementationOnce(async (id) => {
        const key = await get(id);
        await settings.updateOperatorRoutineAnswers({ projectId, enabled: false }, () => {});
        return key;
      });
      expect((await invoke('write', write)).isError).toBe(true);
      expect(settings.isOperatorRoutineAnswersEnabled(projectId)).toBe(false);
      expect(await actions()).toEqual([]);
      await settings.updateOperatorRoutineAnswers({ projectId, enabled: true }, () => {});
      const send = jest
        .spyOn(host.app.get(QuestionDeliveryService), 'send')
        .mockResolvedValue('sent');
      expect(readResult(await invoke('write', write))).toMatchObject({
        state: 'answered',
        result: { responder: 'Operator' },
      });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      host.app.get(TerminalSessionRegistry).dispose(sessionId);
      await pair.close();
    }
  }, 30000);

  it('checks the actual VM row over the authenticated proxy and refuses unrelated VM rows', async () => {
    const pair = await startTwoInstances({
      claimedHost: { key: generateHostApiKey() },
      syncIntervalMs: 600000,
      healthIntervalMs: 600000,
    });
    try {
      const { home, host } = pair;
      const local = seedRemoteProject(host.sqlite);
      const vm = await pair.registerRemote('authorized');
      await pair.bindProject(local.projectId, vm.id);
      expect(await home.app.get(RemoteHealthService).refresh(vm.id)).toMatchObject({
        online: true,
        versionMatches: true,
      });
      const { workspaceId } = await home.storage.getProject(local.projectId);
      const actor = scopedCaller([workspaceId]);
      const invoke = scopedCall(home.app, actor, true);
      const target = { remoteId: vm.id };
      const health = await scopedRpc<ToolResult>(home.app, scopedCaller(), true, 'tools/call', {
        name: 'devchain_operations_read',
        arguments: { operation: 'health.check', target: { ...target, projectId: local.projectId } },
      });
      expect(readResult(health.result)).toMatchObject({ status: 'ok' });
      expect(health.projectAccess).toEqual({
        targetProjectIds: [local.projectId],
        returnedProjectIds: [],
      });
      const params = { id: local.rootEpicId };
      const forged = await home.app.inject({
        method: 'POST',
        url: '/r/' + vm.id + '/api/host/operator/scoped',
        headers: { 'x-devchain-scoped-operator': vm.tlsFingerprint! },
        payload: {
          v: 1,
          id: randomUUID(),
          context: actor.authority.context,
          owner: {
            kind: 'vm',
            remoteId: vm.id,
            peerId: vm.tlsFingerprint,
            projects: [{ projectId: local.projectId, workspaceId }],
          },
          method: 'GET',
          path: '/api/epics/:id',
          tool: 'devchain_operations_read',
          args: { operation: 'epics.get', target, params },
        },
      });
      expect(forged.statusCode).toBe(403);
      expect(
        readResult(await invoke('read', { operation: 'epics.get', target, params })),
      ).toMatchObject({ id: local.rootEpicId });
      const output = await invoke('write', {
        operation: 'epics.update',
        params,
        target,
        body: { agentId: local.memberAgentId, version: 1 },
      });
      expect(readResult(output)).toMatchObject({ agentId: local.memberAgentId });
      expect(await host.storage.getEpic(local.rootEpicId)).toMatchObject({
        agentId: local.memberAgentId,
      });
      host.sqlite
        .prepare("UPDATE project_workspaces SET name='First' WHERE id=?")
        .run(local.workspaceId);
      const other = seedRemoteProject(host.sqlite);
      readError(
        await invoke('read', { operation: 'epics.get', target, params: { id: other.rootEpicId } }),
        { code: 'OPERATOR_ACCESS_DENIED' },
      );
      expect(
        readResult(await invoke('read', { operation: 'projects.list', target })),
      ).toMatchObject({ total: 1, items: [{ id: local.projectId, workspaceId }] });
      host.sqlite
        .prepare('UPDATE epics SET description=? WHERE id=?')
        .run('VM detail '.repeat(13000), local.spareEpicId);
      const large = await invoke('read', {
        operation: 'epics.get',
        target,
        params: { id: local.spareEpicId },
      });
      const trailer = JSON.parse(large.content[0].text.split(RESULT_PART_TRAILER)[1]);
      const more = {
        operation: 'epics.get',
        resultId: trailer.resultId,
        resultOffset: trailer.nextOffset,
      };
      expect((await invoke('read', more)).isError).toBeUndefined();
      // Acknowledgment races with detachment after the VM has already persisted the assignment.
      const dispatch = host.app.get(OperatorHttpDispatcher);
      const realDispatch = dispatch.dispatch.bind(dispatch);
      const writes = jest.spyOn(dispatch, 'dispatch').mockImplementationOnce(async (...args) => {
        const result = await realDispatch(...args);
        home.sqlite
          .prepare('DELETE FROM remote_project_bindings WHERE project_id=?')
          .run(local.projectId);
        return result;
      });
      try {
        await expect(
          invoke('write', {
            operation: 'epics.update',
            target,
            params,
            body: { agentId: local.leadAgentId, version: 2 },
          }),
        ).rejects.toThrow('Operator write outcome unknown');
        expect(writes).toHaveBeenCalledTimes(1);
        expect(await host.storage.getEpic(local.rootEpicId)).toMatchObject({
          agentId: local.leadAgentId,
          version: 3,
        });
      } finally {
        writes.mockRestore();
      }
      readError(await invoke('read', more), { code: 'OPERATOR_ACCESS_DENIED' });
      readError(await invoke('read', { operation: 'epics.get', target, params }), {
        code: 'OPERATOR_ACCESS_DENIED',
      });
    } finally {
      await pair.close();
    }
  }, 30000);
});

describe('code reading for a Read only connection', () => {
  let api: ApiTestApp;
  let rootPath: string;
  let project: { id: string; workspaceId: string };
  let read: (operation: string, body: object) => Promise<ToolResult>;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      configureSessionStandIn(builder)
        .overrideProvider(ProcessExecutor)
        .useValue(new ChildProcessExecutor()),
    );
    rootPath = await mkdtemp(join(api.rootDir, 'code-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=R', '-c', 'user.email=r@example.test', ...args], {
        cwd: rootPath,
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'main');
    await mkdir(join(rootPath, 'src'));
    await writeFile(join(rootPath, 'src', 'main.ts'), 'export {};\n');
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    await mkdir(join(rootPath, '.aws'));
    await writeFile(join(rootPath, '.aws', 'config'), '[default]\n');
    project = await api.storage.createProject({
      rootPath,
      name: 'Operator code fixture',
      description: null,
      isTemplate: false,
    });
    const invoke = scopedCall(api.app, scopedCaller([project.workspaceId], true));
    read = (operation, body) =>
      invoke('read', {
        operation,
        body: { projectId: project.id, ...body },
        target: { projectId: project.id },
      });
  });
  afterAll(async () => api.close());

  async function withCodeReadingOff(run: () => Promise<void>) {
    const access = api.app.get(OperatorMcpAccessService);
    await access.updateConfig({ codeReadingEnabled: false });
    try {
      await run();
    } finally {
      await access.updateConfig({ codeReadingEnabled: true });
    }
  }

  it('refuses a code call with the generic access error while code reading is off on home', async () => {
    await withCodeReadingOff(async () => {
      const refused = await read('code.get-tree', {});
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0].text)).toMatchObject({
        code: 'OPERATOR_ACCESS_DENIED',
      });
    });
    expect(readResult(await read('code.get-tree', {}))).toMatchObject({ outcome: 'ok' });
  }, 30_000);

  it('serves a call that home admitted on the VM, whatever the VM holds itself', async () => {
    await withCodeReadingOff(async () => {
      const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
      try {
        const actor = scopedCaller([project.workspaceId], true);
        actor.authority.owner = {
          kind: 'vm',
          remoteId: randomUUID(),
          peerId: randomUUID(),
          projects: [{ projectId: project.id, workspaceId: project.workspaceId }],
        };
        const proxied = await scopedCall(api.app, actor)('read', {
          operation: 'code.get-tree',
          body: { projectId: project.id },
          target: { projectId: project.id },
        });
        expect(readResult(proxied)).toMatchObject({ outcome: 'ok' });
      } finally {
        claimed.mockRestore();
      }
    });
  }, 30_000);

  it('returns the unavailable outcome as a result, not as an access error', async () => {
    expect(readResult(await read('code.get-tree', {}))).toMatchObject({
      outcome: 'ok',
      tree: expect.stringContaining('src/ (1 file)'),
    });
    expect(readResult(await read('code.get-tree', { path: '.aws' }))).toEqual({
      outcome: 'unavailable',
      path: '.aws',
    });
  }, 30_000);

  it('returns the changed outcome as a result, not as an access error', async () => {
    const path = 'src/main.ts';
    const { version } = readResult<{ version: string }>(await read('code.read-file', { path }));
    await writeFile(join(rootPath, path), 'export const changed = true;\n');
    expect(readResult(await read('code.read-file', { path, expectedVersion: version }))).toEqual({
      outcome: 'changed',
      path,
      version: expect.not.stringMatching(version),
      totalLines: 1,
    });
  }, 30_000);
});
