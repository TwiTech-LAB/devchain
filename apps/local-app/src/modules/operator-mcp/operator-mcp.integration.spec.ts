import { HostApiKeyService } from '../remotes/host/host-api-key.service';
import { OperatorWorkspaceModule } from './operator-workspace.module';
import { OperatorWorkspacePolicy } from './operator-workspace-policy';
import { OperatorWorkspaceReader } from './operator-workspace-resources';
import {
  base64UrlToBytes,
  buildOperatorEnrollTranscript,
  bytesToBase64,
  bytesToBase64Url,
  computePairingMac,
  CryptoEnvelopeService,
  E2eeAuthenticationError,
  deriveOperatorSharedKey,
  deriveSafetyNumber,
  deriveSharedKey,
  fromX25519PrivateKey,
  generateOperatorRequestId,
  isTunnelOperatorAnswerFrame,
  OPERATOR_BRIEFING,
  OPERATOR_READ_SCOPE,
  operatorAnswerContext,
  operatorRequestContext,
  parseOperatorHelperOffer,
  readOperatorBearerToken,
  readOperatorResultOwner,
  type OperatorCallAnswer,
  type OperatorCallPlaintext,
  type OperatorHelperOffer,
  type OperatorSealedRequest,
  type OperatorVmDirectory,
  type TunnelOperatorRequestFrame,
  type TunnelOperatorSealedRequestFrame,
} from '@devchain/shared';
import { Server, type Tool } from '@modelcontextprotocol/server';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Module,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { MOVED_TEXT_THRESHOLD_BYTES } from '../../common/constants/client-line-limits';
import { AllExceptionsFilter } from '../../common/filters/http-exception.filter';
import { IntegrationAdmissionGuard } from '../../common/guards/integration-admission.guard';
import { ApiContract, ApiExcluded } from '../../common/http/api-contract';
import { isOperatorRequest } from '../../common/http/operator-request';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { fixtureTls } from '../../common/test/tls-fixture';
import { certificateFingerprint } from '../../common/tls/certificate';
import type {
  MobileRpcMethod,
  MobileRpcParams,
  MobileRpcResult,
} from '../cloud-tunnel/services/mobile-rpc-contract.generated';
import { MobileRpcWorkspaceAccessService } from '../cloud-tunnel/services/mobile-rpc-workspace-access.service';
import { TunnelHandlerService } from '../cloud-tunnel/services/tunnel-handler.service';
import { TunnelOperatorService } from '../cloud-tunnel/services/tunnel-operator.service';
import {
  TunnelRpcCryptoService,
  type SealedRpcResult,
} from '../cloud-tunnel/services/tunnel-rpc-crypto.service';
import { E2eeDeviceStoreService } from '../e2ee/services/e2ee-device-store.service';
import { E2eeKeypairService } from '../e2ee/services/e2ee-keypair.service';
import { PairedDeviceWorkspaceAccessService } from '../e2ee/services/paired-device-workspace-access.service';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import * as hostApiKey from '../remotes/host-api-key';
import { operatorPublicSettingsRevision } from '../remotes/host/host-operator-public-settings-revision';
import type { OperatorHelperApproval } from '../settings/operator-helper-settings';
import type { OperatorPublicSettings } from '../settings/operator-public-settings';
import { OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT } from '../settings/local/delegates/operator-mcp-settings.delegate';
import { readSettingValue, writeSettingValue } from '../settings/local/project-settings-slices';
import { SettingsService } from '../settings/services/settings.service';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { StorageModule } from '../storage/storage.module';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { WorkspaceModeCoordinatorService } from '../workspaces/services/workspace-mode-coordinator.service';
import { OperationCatalog } from './operation-catalog';
import { OperatorHelperService } from './operator-helper.service';
import { OperatorHttpDispatcher } from './operator-http-dispatcher';
import {
  OperatorMcpAccessService,
  type OperatorEnablePublicRequest,
  type OperatorMcpConfig,
  type OperatorMcpConfigPatch,
} from './operator-mcp-access.service';
import { OperatorMcpRequestHandler } from './operator-mcp-request-handler';
import { operatorBriefing, type ScopedOperatorCaller } from './operator-scoped-caller';
import * as helperInstallPins from './operator-helper-install-pins';
import { OPERATOR_RESULT_PART_BYTES } from './operator-mcp-results';
import { OPERATOR_SECRET_MARKER } from './operator-mcp-secrets';
import { OperatorMcpService, type OperatorCaller } from './operator-mcp.service';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';
import { OperatorMcpModule } from './operator-mcp.module';
import {
  OperatorPublicLinkService,
  operatorPublicSettingsVersion,
} from './operator-public-link.service';
import { OperatorResultStore } from './operator-result.store';

const echoBody = z
  .object({
    value: z.string().trim(),
    dryRun: z.boolean().optional(),
    nested: z.object({ known: z.string() }).passthrough().optional(),
  })
  .refine(() => true);
const briefingInstructions = Object.values(OPERATOR_BRIEFING).join('\n\n');
const report = { report: 'Résumé ☕\nSecond line\n'.repeat(10_000) };
let echoCalls = 0;
let previewCalls = 0;
let writes = 0;
let projectReads = 0;
let reportReads = 0;
let codeReads = 0;
let proxyResult: { status: number; body: Record<string, unknown> };
const proxyCalls: Array<{ url: string; identity: string | undefined }> = [];
const getRemoteProjectBinding = jest.fn();
const getProject = jest.fn(async (id: string) => ({ id }));
const isProjectAbandoned = jest.fn(async () => false);

@Module({
  providers: [
    {
      provide: STORAGE_SERVICE,
      useValue: { getRemoteProjectBinding, getProject, isProjectAbandoned },
    },
    { provide: ProjectWriteGate, useValue: { assertWritable: jest.fn() } },
  ],
  exports: [STORAGE_SERVICE, ProjectWriteGate],
})
class FixtureStorageModule {}

// This standalone legacy catalog deliberately has no application controllers or OAuth stores.
@Module({
  providers: [
    HostApiKeyService,
    { provide: OperatorWorkspacePolicy, useValue: null },
    { provide: OperatorWorkspaceReader, useValue: null },
  ],
  exports: [HostApiKeyService, OperatorWorkspacePolicy, OperatorWorkspaceReader],
})
class LegacyCatalogModule {}

@Controller('operator-fixture')
class FixtureController {
  @Get('progress')
  @ApiContract({
    id: 'projects.list-progress',
    summary: 'Return private and public project fields together.',
    routing: 'instance',
    effect: 'read',
  })
  progress(@Query() query: { limit: string; offset: string }) {
    const limit = Number(query.limit);
    const offset = Number(query.offset);
    const rows = [
      { name: 'Waiting', remote: null, live: { waitingQuestions: 2, vaultRequests: 7 } },
      { name: 'Clear', remote: null, live: { waitingQuestions: 0 } },
      { name: 'VM', remote: { id: 'private' }, live: null },
      { name: 'Missing', remote: null, live: {} },
    ];
    return {
      asOf: '2026-01-01T00:00:00.000Z',
      total: rows.length,
      limit,
      offset,
      items: rows.slice(offset, offset + limit).map((row) => ({
        ...row,
        id: 'private',
        statuses: ['private'],
        templateMetadata: { slug: 'private' },
      })),
      privateField: 'private',
    };
  }

  @Post('echo/:id')
  @ApiContract({
    id: 'fixtures.echo',
    summary: 'Echo a wire request.',
    routing: 'home',
    effect: ({ body }) => ((body as { dryRun?: boolean } | undefined)?.dryRun ? 'read' : 'write'),
    query: z.object({ q: z.string().trim() }),
    body: echoBody,
    headers: { 'x-mode': z.literal('wire') },
    secrets: { response: ['privateField'], request: ['privateInput', 'nested.privateInput'] },
    localOnly: true,
  })
  echo(
    @Param('id') id: string,
    @Query('q') q: string,
    @Body() body: unknown,
    @Headers('x-mode') mode: string,
    @Headers('x-undeclared') undeclared: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    echoCalls++;
    return {
      id,
      q,
      body,
      mode,
      undeclared,
      privateField: 'fixture-only',
      isOperator: isOperatorRequest(request),
    };
  }

  @Post('echo/preview')
  @ApiExcluded({ reason: 'presentation', note: 'Serves the fixture preview.' })
  preview() {
    previewCalls++;
    return { preview: true };
  }

  @Get('project/:projectId')
  @ApiContract({
    id: 'fixtures.project',
    summary: 'Read the project.',
    effect: 'read',
    routing: 'project',
    secrets: { response: ['privateField'] },
  })
  project(
    @Param('projectId') projectId: string,
    @Headers('x-devchain-operator-route') identity: string | undefined,
  ) {
    projectReads++;
    if (projectId === 'large-report') return report;
    return { projectId, identity };
  }

  @Get('report')
  @ApiContract({
    id: 'fixtures.report',
    summary: 'Read the report.',
    effect: 'read',
    routing: 'home',
    secrets: { response: ['privateField'] },
  })
  report() {
    return {
      ...report,
      capturedAt: new Date(reportReads++).toISOString(),
      privateField: 'fixture-only',
      endpoint: 'https://reader:fixture-only@example.test/report',
    };
  }

  @Post('report')
  @ApiContract({
    id: 'fixtures.save',
    summary: 'Save the report.',
    effect: 'write',
    routing: 'home',
  })
  save() {
    writes++;
    return report;
  }

  @HttpCode(204)
  @Delete('report')
  @ApiContract({
    id: 'fixtures.delete',
    summary: 'Delete the report.',
    effect: 'destructive',
    routing: 'home',
  })
  remove() {}

  @Delete('report-response')
  @ApiContract({
    id: 'fixtures.delete-with-response',
    summary: 'Return a deletion response.',
    effect: 'destructive',
    routing: 'home',
    query: z.object({ body: z.string().optional() }),
  })
  removeWithResponse(@Query('body') body?: string): string | undefined {
    return body;
  }

  @HttpCode(409)
  @Get('conflict')
  @UseGuards(IntegrationAdmissionGuard)
  @ApiContract({
    id: 'fixtures.conflict',
    summary: 'Read an unavailable item.',
    effect: 'read',
    routing: 'home',
    secrets: { response: ['details.privateField'] },
  })
  conflict() {
    return {
      code: 'FIXTURE_CONFLICT',
      message: 'Fixture conflict.',
      details: { fixture: true, privateField: 'fixture-only' },
    };
  }

  @Get('excluded')
  @ApiExcluded({ reason: 'machine', note: 'Serves an internal check.' })
  excluded() {
    return { excluded: true };
  }
}

@UseGuards(IntegrationAdmissionGuard)
@Controller('operator-code-fixture')
class CodeFixtureController {
  @Get(':projectId')
  @ApiContract({
    id: 'code.fixture',
    summary: 'Read the project code.',
    effect: 'read',
    routing: 'project',
  })
  read(@Param('projectId') projectId: string) {
    codeReads++;
    return projectId === 'large-report' ? report : { projectId };
  }
}

@Controller('operator-integration-fixture')
class FixtureIntegrationController {
  @Get()
  @ApiContract({
    id: 'fixtures.integration',
    summary: 'Read an integration.',
    routing: 'home',
    effect: 'read',
  })
  integration() {
    return { integration: true };
  }
}

@Controller('invalid-operator-fixture')
class InvalidSchemaController {
  @Post()
  @ApiContract({
    id: 'fixtures.invalid',
    summary: 'Use an unconvertible schema.',
    effect: 'write',
    routing: 'home',
    body: z.object({ unsupported: z.function() }),
  })
  invalid() {}
}

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
}

const operation = {
  operation: 'fixtures.echo',
  params: { id: 'element /?#' },
  query: { q: '  original query  ' },
  body: { value: '  original body  ', dryRun: true },
  headers: { 'x-mode': 'wire' },
};

const operatorHomeKey = fromX25519PrivateKey(new Uint8Array(32).fill(11));

async function createApp(
  controller: typeof FixtureController | typeof InvalidSchemaController,
  { db, sqlite } = createTestDatabase(),
) {
  const storage = new LocalStorageService(db);
  const moduleRef = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot(), OperatorMcpModule],
    providers: [TunnelOperatorService],
    controllers:
      controller === FixtureController
        ? [controller, FixtureIntegrationController, CodeFixtureController]
        : [controller],
  })
    .overrideModule(OperatorWorkspaceModule)
    .useModule(LegacyCatalogModule)
    .overrideModule(StorageModule)
    .useModule(FixtureStorageModule)
    .overrideProvider(DB_CONNECTION)
    .useValue(db)
    .overrideProvider(STORAGE_SERVICE)
    .useValue({
      getRemoteProjectBinding,
      getProject,
      isProjectAbandoned,
      listRemoteOperatorLinkRegistrations: () => storage.listRemoteOperatorLinkRegistrations(),
    })
    .overrideProvider(E2eeKeypairService)
    .useValue({ getOrCreate: async () => operatorHomeKey, getCached: () => operatorHomeKey })
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
    logger: false,
  });
  app.useGlobalFilters(new AllExceptionsFilter());
  if (controller === FixtureController) {
    const fastify = app.getHttpAdapter().getInstance();
    fastify.get('/r/:remoteId/*', (request, reply) => {
      const identity = request.headers['x-devchain-operator-route'];
      proxyCalls.push({
        url: request.url,
        identity: typeof identity === 'string' ? identity : undefined,
      });
      return reply.code(proxyResult.status).send(proxyResult.body);
    });
  }
  return { app, sqlite };
}

const configUrl = '/api/operator-mcp/config';
const enablePublicUrl = '/api/operator-mcp/enable-public';

// Fastify injection proves both MCP framing and dispatch through the real REST routes.
describe('Operator MCP', () => {
  let app: NestFastifyApplication;
  let service: OperatorMcpService;
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];

  beforeAll(async () => {
    ({ app, sqlite } = await createApp(FixtureController));
    await app.init();
    service = app.get(OperatorMcpService);
  });

  afterAll(async () => {
    await app?.close();
    sqlite?.close();
  });

  beforeEach(() => {
    sqlite.prepare("DELETE FROM settings WHERE key = 'operatorMcp'").run();
    sqlite.prepare("DELETE FROM settings WHERE key = 'hostOperatorPublicSettings'").run();
    echoCalls = 0;
    previewCalls = 0;
    writes = 0;
    projectReads = 0;
    reportReads = 0;
    codeReads = 0;
    proxyCalls.length = 0;
    proxyResult = { status: 200, body: { backend: 'vm', privateField: 'fixture-only' } };
    getRemoteProjectBinding.mockReset().mockResolvedValue(null);
  });

  async function rpc<T>(
    method: string,
    params?: object,
    headers?: Record<string, string>,
    token?: string,
  ) {
    const response = await app.inject({
      method: 'POST',
      url: token ? '/operator-remote/mcp' : '/operator/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        ...headers,
        ...(token && { authorization: `Bearer ${token}` }),
      },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
    const envelope = response.json<{ jsonrpc: string; id: number; result: T }>();
    expect(envelope).toEqual({ jsonrpc: '2.0', id: 1, result: expect.any(Object) });
    return envelope.result;
  }

  const tool = (name: string, args: object, token?: string) =>
    rpc<ToolResult>('tools/call', { name, arguments: args }, undefined, token);

  it('initializes and serves five stateless tools with effect hints', async () => {
    expect(
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'operator-test', version: '1' },
        capabilities: {},
      }),
    ).toMatchObject({
      protocolVersion: '2025-06-18',
      instructions: briefingInstructions,
      capabilities: { tools: {} },
    });
    const { tools } = await rpc<{
      tools: Tool[];
    }>('tools/list');
    expect(
      tools.map(({ name, annotations, inputSchema }) => ({ name, annotations, inputSchema })),
    ).toEqual(
      [
        ['find', true, false],
        ['describe', true, false],
        ['read', true, false],
        ['write', false, false],
        ['destroy', false, true],
      ].map(([name, readOnlyHint, destructiveHint]) => ({
        name: `devchain_operations_${name}`,
        annotations: { readOnlyHint, destructiveHint },
        inputSchema: expect.objectContaining({ additionalProperties: false }),
      })),
    );
    for (const name of ['devchain_operations_find', 'devchain_operations_read']) {
      expect(tools.find((entry) => entry.name === name)?.description).toContain(
        'with no arguments for the operator briefing',
      );
    }
  });

  const statelessParams = {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'operator-test', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  };

  /** A request in the stateless form of the protocol, with the headers that it requires. */
  const statelessRpc = <T>(method: string, token?: string) =>
    rpc<T>(
      method,
      statelessParams,
      { accept: 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method },
      token,
    );

  it('serves modern stateless discovery as JSON', async () => {
    expect(await statelessRpc('server/discover')).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      instructions: briefingInstructions,
    });
  });

  // The actual HTTP reply and a direct Request expose any differences at the transport boundary.
  it.each(['legacy', 'modern'] as const)(
    'serves the same %s JSON directly and over HTTP',
    async (protocol) => {
      const caller: OperatorCaller = { kind: protocol === 'legacy' ? 'local' : 'token' };
      const url = caller.kind === 'local' ? '/operator/mcp' : '/operator-remote/mcp';
      const headers: Record<string, string> = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      };
      if (caller.kind === 'token') {
        const token = await createToken();
        expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
        headers.authorization = `Bearer ${token}`;
      }
      if (protocol === 'modern') {
        headers.accept = 'application/json';
        headers['mcp-protocol-version'] = '2026-07-28';
        headers['mcp-method'] = 'tools/list';
      }
      const payload = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        ...(protocol === 'modern' && { params: statelessParams }),
      };
      const http = await app.inject({ method: 'POST', url, headers, payload });
      const close = jest.spyOn(Server.prototype, 'close');
      try {
        const handler = app.get(OperatorMcpRequestHandler);
        const request = new Request(`http://localhost${url}`, { method: 'POST', headers });
        const direct = await handler.handle(request, payload, caller);
        if (protocol === 'legacy') expect(close).toHaveBeenCalledTimes(1);
        expect(direct.status).toBe(200);
        expect(http.statusCode).toBe(direct.status);
        expect(direct.headers.get('content-type')).toMatch(/^application\/json(?:;|$)/);
        expect(http.headers['content-type']).toBe(direct.headers.get('content-type'));
        const answer: unknown = await direct.json();
        expect(answer).toMatchObject({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: expect.any(Array) },
        });
        expect(answer).toEqual(http.json());
      } finally {
        close.mockRestore();
      }
    },
  );

  // Aborting a direct Request exercises legacy cleanup while the SDK is dispatching a tool call.
  it('closes the legacy server when a request is aborted during dispatch', async () => {
    const abort = new AbortController();
    const request = new Request('http://localhost/operator/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      signal: abort.signal,
    });
    const close = jest.spyOn(Server.prototype, 'close');
    const dispatch = jest.spyOn(service, 'callTool').mockImplementationOnce(async () => {
      abort.abort();
      return { content: [] };
    });
    try {
      const handler = app.get(OperatorMcpRequestHandler);
      const reply = handler.handle(
        request,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'devchain_operations_find', arguments: {} },
        },
        { kind: 'local' },
      );
      await expect(reply).rejects.toMatchObject({ name: 'AbortError' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      dispatch.mockRestore();
      close.mockRestore();
    }
  });

  // Fastify injection checks the HTTP status, content type, and MCP error together.
  it.each([
    ['legacy', { accept: 'application/json' }, 406, -32000],
    ['modern', { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }, 400, -32020],
  ] as const)(
    'preserves the %s protocol error as JSON',
    async (protocol, headers, status, code) => {
      const response = await app.inject({
        method: 'POST',
        url: '/operator/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: protocol === 'legacy' ? 'tools/list' : 'server/discover',
          ...(protocol === 'modern' && { params: statelessParams }),
        },
      });
      expect(response.statusCode).toBe(status);
      expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
      expect(response.json()).toMatchObject({ jsonrpc: '2.0', error: { code } });
    },
  );

  it('counts, filters, and describes only declared catalog entries', async () => {
    const catalog = app.get(OperationCatalog);
    expect(
      catalog
        .list()
        .filter(({ domain }) => domain === 'fixtures')
        .map(({ id }) => id),
    ).toEqual([
      'fixtures.conflict',
      'fixtures.delete',
      'fixtures.delete-with-response',
      'fixtures.echo',
      'fixtures.integration',
      'fixtures.project',
      'fixtures.report',
      'fixtures.save',
    ]);
    expect(
      JSON.parse(
        (
          await tool('devchain_operations_find', {
            domain: 'fixtures',
            effect: 'dynamic',
            query: 'wire',
          })
        ).content[0].text,
      ),
    ).toMatchObject({
      operations: [
        {
          id: 'fixtures.echo',
          summary: 'Echo a wire request.',
          effect: 'dynamic',
          routing: 'home',
          localOnly: true,
        },
      ],
    });
    expect(
      JSON.parse(
        (await tool('devchain_operations_describe', { ids: ['fixtures.echo'] })).content[0].text,
      ),
    ).toMatchObject({
      operations: [
        {
          id: 'fixtures.echo',
          method: 'POST',
          path: '/operator-fixture/echo/:id',
          pathParams: ['id'],
          routing: 'home',
          effect: 'dynamic',
          localOnly: true,
          targetRule: 'Runs at home and rejects a target.',
          query: { additionalProperties: false, properties: { q: { type: 'string' } } },
          body: { additionalProperties: false, properties: { value: { type: 'string' } } },
          headers: { additionalProperties: false, required: ['x-mode'] },
          secrets: { response: ['privateField'], request: ['privateInput', 'nested.privateInput'] },
        },
      ],
    });
    const excluded = await tool('devchain_operations_read', { operation: 'fixtures.excluded' });
    expect(excluded.isError).toBe(true);
    expect(JSON.parse(excluded.content[0].text)).toMatchObject({ code: 'UNKNOWN_OPERATION' });
  });

  it('hides and refuses code operations for a local caller while code reading is off', async () => {
    const find = async (args: object) =>
      JSON.parse((await tool('devchain_operations_find', args)).content[0].text);
    const failure = (result: ToolResult) => {
      expect(result.isError).toBe(true);
      return JSON.parse(result.content[0].text);
    };
    const large = { operation: 'code.fixture', params: { projectId: 'large-report' } };
    const [, trailer] = (await tool('devchain_operations_read', large)).content[0].text.split(
      '\n===== result part =====\n',
    );
    const { resultId, nextOffset } = JSON.parse(trailer) as {
      resultId: string;
      nextOffset: number;
    };
    expect(await find({ domain: 'code' })).toMatchObject({ total: 1 });

    const off = await patchConfig({ codeReadingEnabled: false });
    expect(off.json()).toMatchObject({ codeReadingEnabled: false });

    expect((await find({})).domains).not.toContainEqual(
      expect.objectContaining({ domain: 'code' }),
    );
    expect(await find({ domain: 'code' })).toMatchObject({ operations: [], total: 0 });
    expect(
      failure(await tool('devchain_operations_read', { operation: 'code.fixtur' })),
    ).toMatchObject({
      code: 'UNKNOWN_OPERATION',
      details: { suggestions: expect.not.arrayContaining(['code.fixture']) },
    });
    const disabled = {
      status: 403,
      code: 'CODE_READING_DISABLED',
      message: 'Code reading is turned off in Settings → Operator MCP → Advanced.',
    };
    for (const refused of [
      await tool('devchain_operations_describe', { ids: ['code.fixture'] }),
      await tool('devchain_operations_read', {
        operation: 'code.fixture',
        params: { projectId: 'p' },
      }),
      await tool('devchain_operations_read', {
        operation: 'code.fixture',
        resultId,
        resultOffset: nextOffset,
      }),
    ]) {
      expect(failure(refused)).toMatchObject(disabled);
    }
    expect(codeReads).toBe(1);
    const other = await tool('devchain_operations_read', {
      operation: 'fixtures.project',
      params: { projectId: 'project-1' },
    });
    expect(JSON.parse(other.content[0].text)).toMatchObject({ projectId: 'project-1' });
  });

  // Read the wire result to catch pagination and moved-text formatting together.
  it('keeps the briefing short, because every operator connection carries it', () => {
    expect(briefingInstructions.length).toBeLessThanOrEqual(6700);
  });

  it('returns the briefing as JSON only on the first page of the domain list', async () => {
    const find = async (args: object) =>
      JSON.parse((await tool('devchain_operations_find', args)).content[0].text);

    expect(await find({})).toMatchObject({
      start: OPERATOR_BRIEFING,
      offset: 0,
      domains: expect.arrayContaining([{ domain: 'fixtures', count: 8 }]),
    });
    expect(await find({ limit: 1, offset: 0 })).toMatchObject({ start: OPERATOR_BRIEFING });
    expect(await find({ limit: 1, offset: 1 })).not.toHaveProperty('start');
    expect(await find({ domain: 'fixtures' })).not.toHaveProperty('start');
    for (const field of Object.values(OPERATOR_BRIEFING)) {
      expect(Buffer.byteLength(JSON.stringify(field), 'utf8')).toBeLessThanOrEqual(
        MOVED_TEXT_THRESHOLD_BYTES,
      );
    }
  });

  // Measured: Codex 0.180.0 passes on about 245 characters, Claude Code 2.1.281 2,048 and 2.1.358 4,096.
  it.each([
    ['local and token callers', null],
    ['a selected-workspace app', { permission: 'operator.write', scope: 'selected' }],
    ['a read-only app', { permission: OPERATOR_READ_SCOPE, scope: 'selected' }],
  ])('keeps the essential rules inside the instruction cut of each client for %s', (_name, app) => {
    const caller = app
      ? ({
          kind: 'oauth',
          authority: {
            context: { permission: app.permission, policy: { effective: { kind: app.scope } } },
          },
        } as unknown as ScopedOperatorCaller)
      : { kind: 'token' };
    const instructions = Object.values(operatorBriefing(caller)).join('\n\n');
    const head = instructions.slice(0, 4_096);

    expect(instructions.slice(0, 240)).toContain(
      'call devchain_operations_find once with no arguments, not for each status',
    );
    expect(instructions.slice(0, 2_000)).toContain(OPERATOR_BRIEFING.rules);
    for (const rule of [
      'Never answer or approve a permission prompt, not even with keys',
      'Answer only routine questions when questions.get, read immediately before, lists answer in actions',
      'If in doubt, tell the user',
      'Never answer critical, irreversible, personal, security, purchase or credential decisions, or an item marked uncertain',
      'After OUTCOME_UNKNOWN, a lost reply or an unconfirmed answer, read questions.get and tell the user',
      'Never replay it',
      'No item does not mean that nothing waits',
      'Type text only when the user asks',
    ]) {
      expect(OPERATOR_BRIEFING.rules).toContain(rule);
    }

    for (const rule of [
      '"operation":"projects.get-changes"',
      'only if you can send another call while one is open',
      'is never "unchanged"',
      'A quiet entry means only',
      'no authority to restart, answer or reassign',
    ]) {
      expect(head).toContain(rule);
    }
    // A longer block before it must not push its end past the cut.
    expect(head).toContain(OPERATOR_BRIEFING.changes);
    if (app?.permission === OPERATOR_READ_SCOPE) {
      expect(instructions).not.toContain('devchain_operations_write {');
      expect(instructions).not.toMatch(/^Write \{/m);
    }
  });

  describe('claimed VM public fallback', () => {
    const vmSettings: OperatorPublicSettings = {
      publicEnabled: true,
      tokenAccessEnabled: true,
      version: 'a'.repeat(64),
      linkHash: 'b'.repeat(64),
      remoteId: '23b3fea4-e315-4368-8091-b8b5a16b3726',
      name: 'VM A',
      confirmDestructive: false,
      allowlist: ['192.0.2.0/24'],
    };
    const vm = { remoteId: vmSettings.remoteId, name: vmSettings.name };
    const peer = { remoteId: 'e9887398-b9ca-481f-8f83-4525969d0ce5', name: 'VM B' };
    let claimed: jest.SpiedFunction<typeof hostApiKey.isClaimedHost>;

    async function applySettings(overrides: Partial<OperatorPublicSettings> = {}) {
      const settings = { ...vmSettings, ...overrides };
      return app.get(SettingsService).updateHostOperatorPublicSettings((current) => ({
        revision: operatorPublicSettingsRevision(settings),
        settings,
        lastConnection: current?.lastConnection ?? null,
      }));
    }

    beforeEach(async () => {
      claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
      await applySettings();
    });

    afterEach(() => {
      claimed.mockRestore();
    });

    function frame(
      body: unknown = readOperation(projectCall),
      peers = [vm],
    ): TunnelOperatorRequestFrame {
      return {
        type: 'operator',
        v: 1,
        id: 'public-vm',
        linkHash: vmSettings.linkHash!,
        clientIp: '192.0.2.10',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body,
        fallback: { version: vmSettings.version, tokenChecked: true, peers },
      };
    }

    async function vmTool(name: string, args: object, peers = [vm]): Promise<ToolResult> {
      const answer = await app
        .get(TunnelOperatorService)
        .handle(
          frame(
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
            peers,
          ),
          () => true,
          nothingHeld,
        );
      expect(answer.status).toBe(200);
      return (JSON.parse(answer.body!) as { result: ToolResult }).result;
    }

    function peerListFrame(name = 'devchain_operations_write'): TunnelOperatorRequestFrame {
      const request = frame(undefined, [vm, peer]);
      request.fallback!.peerListOnly = true;
      request.body = { jsonrpc: '2.0', id: request.id, method: 'tools/call', params: { name } };
      return request;
    }

    it('serves code operations to a fallback caller only while the pushed settings allow them', async () => {
      const code = { operation: 'code.fixture', params: { projectId: 'project-1' } };
      // A snapshot without the field is one that home pushed while code reading was on.
      const served = await vmTool('devchain_operations_read', code);
      expect(JSON.parse(served.content[0].text)).toEqual({ projectId: 'project-1' });

      await applySettings({ codeReadingEnabled: false });
      const refused = await vmTool('devchain_operations_read', code);
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0].text)).toMatchObject({ code: 'CODE_READING_DISABLED' });
      expect((await vmTool('devchain_operations_read', projectCall)).isError).toBeUndefined();

      sqlite.prepare("DELETE FROM settings WHERE key = 'hostOperatorPublicSettings'").run();
      const unpublished = await app
        .get(TunnelOperatorService)
        .handle(frame(readOperation(code)), () => true, nothingHeld);
      expect(unpublished.status).toBe(404);
      expect(codeReads).toBe(1);
    });

    // Both wire formats must accept the argument-free frame and return the normal tool error.
    it.each(['legacy', 'modern'] as const)(
      'answers an admitted peer-list-only %s call without dispatching or storing a result',
      async (protocol) => {
        const request = peerListFrame();
        if (protocol === 'modern') {
          request.headers.accept = 'application/json';
          request.headers['mcp-protocol-version'] = '2026-07-28';
          request.headers['mcp-method'] = 'tools/call';
          request.headers['mcp-name'] = 'devchain_operations_write';
        }
        const dispatch = jest.spyOn(app.get(OperatorHttpDispatcher), 'dispatch');
        const save = jest.spyOn(app.get(OperatorResultStore), 'save');
        try {
          const answer = await app
            .get(TunnelOperatorService)
            .handle(request, () => true, nothingHeld);
          expect(answer).toMatchObject({ status: 200, id: request.id });
          const reply = JSON.parse(answer.body!) as { id: string; result: ToolResult };
          expect(reply).toMatchObject({
            jsonrpc: '2.0',
            id: request.id,
            result: { isError: true },
          });
          expect(JSON.parse(reply.result.content[0].text)).toEqual({
            status: 400,
            code: 'TARGET_REQUIRED',
            message: 'Set target.remoteId to an available VM ID while home is offline.',
            details: { peers: [vm, peer] },
          });
          expect(dispatch).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          expect(app.get(SettingsService).getHostOperatorPublicSettings()?.lastConnection).toEqual({
            at: expect.any(String),
            ip: request.clientIp,
          });
        } finally {
          dispatch.mockRestore();
          save.mockRestore();
        }
      },
    );

    it.each(['devchain_operations_write', 'unknown-tool'])(
      'returns the peer list for %s before looking at its arguments',
      async (name) => {
        const readOperation = jest.fn(() => 'fixtures.save');
        const args = Object.defineProperty({}, 'operation', { get: readOperation });
        const result = await service.callTool(name, args, {
          kind: 'token',
          fallback: {
            remoteId: vm.remoteId,
            confirmDestructive: false,
            codeReadingEnabled: true,
            peers: [vm, peer],
            peerListOnly: true,
          },
        });
        expect(result.isError).toBe(true);
        const [part] = result.content;
        if (part.type !== 'text') throw new Error('Expected a text tool error');
        expect(JSON.parse(part.text)).toMatchObject({
          code: 'TARGET_REQUIRED',
          details: { peers: [vm, peer] },
        });
        expect(readOperation).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['refused IP', 403],
      ['wrong link hash', 404],
      ['wrong version', 404],
      ['missing token confirmation', 404],
    ] as const)('withholds the peer list for %s on a marked call', async (reason, status) => {
      const request = peerListFrame();
      if (reason === 'refused IP') request.clientIp = '198.51.100.10';
      if (reason === 'wrong link hash') request.linkHash = 'c'.repeat(64);
      if (reason === 'wrong version') request.fallback!.version = 'd'.repeat(64);
      if (reason === 'missing token confirmation')
        Reflect.deleteProperty(request.fallback!, 'tokenChecked');

      const answer = await app.get(TunnelOperatorService).handle(request, () => true, nothingHeld);
      expect(answer).toMatchObject({
        status,
        body:
          status === 403
            ? JSON.stringify({
                statusCode: 403,
                code: 'OPERATOR_IP_NOT_ALLOWED',
                message: 'Client IP is not allowed.',
              })
            : null,
      });
      expect(app.get(SettingsService).getHostOperatorPublicSettings()?.lastConnection).toBeNull();
    });

    it('ignores a peer-list-only marker on home and dispatches the admitted call', async () => {
      claimed.mockReturnValue(false);
      const request = await operatorFrame({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'devchain_operations_write', arguments: { operation: 'fixtures.save' } },
      });
      request.fallback = peerListFrame().fallback;
      const answer = await app.get(TunnelOperatorService).handle(request, () => true, nothingHeld);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body!)).toMatchObject({
        id: 1,
        result: { content: expect.any(Array) },
      });
      expect(writes).toBe(1);
    });

    it.each([
      'missing fallback',
      'disabled snapshot',
      'token access off',
      'wrong link hash',
      'wrong version',
      'unclaimed instance',
    ] as const)('answers 404 and admits no call for %s', async (reason) => {
      const request = frame();
      if (reason === 'missing fallback') delete request.fallback;
      if (reason === 'disabled snapshot') await applySettings({ publicEnabled: false });
      if (reason === 'token access off') await applySettings({ tokenAccessEnabled: false });
      if (reason === 'wrong link hash') request.linkHash = 'c'.repeat(64);
      if (reason === 'wrong version') request.fallback!.version = 'd'.repeat(64);
      if (reason === 'unclaimed instance') claimed.mockReturnValue(false);

      const answer = await app.get(TunnelOperatorService).handle(request, () => true, nothingHeld);
      expect(answer).toMatchObject({ status: 404, body: null });
      expect(projectReads).toBe(0);
      expect(app.get(SettingsService).getHostOperatorPublicSettings()?.lastConnection).toBeNull();
    });

    it('refuses IPs outside the VM snapshot allowlist and records only admitted IP changes', async () => {
      const tunnel = app.get(TunnelOperatorService);
      const now = Date.parse('2026-01-01T00:00:00Z');
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const last = () => app.get(SettingsService).getHostOperatorPublicSettings()?.lastConnection;
      try {
        const refused = await tunnel.handle(
          { ...frame(), clientIp: '198.51.100.10' },
          () => true,
          nothingHeld,
        );
        expect(refused.status).toBe(403);
        expect(JSON.parse(refused.body!)).toMatchObject({ code: 'OPERATOR_IP_NOT_ALLOWED' });
        expect(projectReads).toBe(0);
        expect(last()).toBeNull();

        expect(
          (
            await tunnel.handle(
              { ...frame(), clientIp: '::ffff:192.0.2.10' },
              () => true,
              nothingHeld,
            )
          ).status,
        ).toBe(200);
        expect(last()).toEqual({ at: new Date(now).toISOString(), ip: '192.0.2.10' });
        clock.mockReturnValue(now + 59_000);
        await tunnel.handle(frame(), () => true, nothingHeld);
        expect(last()?.at).toBe(new Date(now).toISOString());
        clock.mockReturnValue(now + 61_000);
        await tunnel.handle(frame(), () => true, nothingHeld);
        expect(last()?.at).toBe(new Date(now + 61_000).toISOString());
        await tunnel.handle({ ...frame(), clientIp: '192.0.2.11' }, () => true, nothingHeld);
        expect(last()?.ip).toBe('192.0.2.11');
      } finally {
        clock.mockRestore();
      }
    });

    it('rechecks the snapshot version before recording a queued connection', async () => {
      const changed = applySettings({ version: 'e'.repeat(64) });
      expect(app.get(SettingsService).getHostOperatorPublicSettings()?.settings.version).toBe(
        vmSettings.version,
      );
      const answer = app.get(TunnelOperatorService).handle(frame(), () => true, nothingHeld);
      await changed;
      expect(await answer).toMatchObject({ status: 404, body: null });
      expect(app.get(SettingsService).getHostOperatorPublicSettings()?.lastConnection).toBeNull();
      expect(projectReads).toBe(0);
    });

    it('returns HOME_OFFLINE for a home write and runs the same write on the local endpoint', async () => {
      const result = await vmTool('devchain_operations_write', { operation: 'fixtures.save' });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({
        status: 503,
        code: 'HOME_OFFLINE',
        message: 'Home DevChain is offline.',
        details: null,
      });
      expect(writes).toBe(0);
      const local = await tool('devchain_operations_write', { operation: 'fixtures.save' });
      expect(local.isError).toBeUndefined();
      expect(writes).toBe(1);
    });

    it.each([
      ['one peer and no target', undefined, [vm]],
      ['the receiving VM ID', { remoteId: vm.remoteId }, [vm, peer]],
      [
        'the receiving VM ID and the agreeing project ID',
        { remoteId: vm.remoteId, projectId: 'project-1' },
        [vm, peer],
      ],
    ] as const)('runs the project read locally for %s', async (_label, target, peers) => {
      const result = await vmTool('devchain_operations_read', { ...projectCall, target }, [
        ...peers,
      ]);
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ projectId: 'project-1' });
      expect(projectReads).toBe(1);
      expect(proxyCalls).toEqual([]);
    });

    it.each([
      ['another VM ID', { remoteId: peer.remoteId }],
      ['no target with two VMs', undefined],
      ['a project ID without a VM ID with two VMs', { projectId: 'project-1' }],
    ] as const)('returns the eligible peers for %s', async (_label, target) => {
      const result = await vmTool('devchain_operations_read', { ...projectCall, target }, [
        vm,
        peer,
      ]);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        code: 'TARGET_REQUIRED',
        details: { peers: [vm, peer] },
      });
      expect(projectReads).toBe(0);
    });

    it('still requires project IDs to agree when the target names this VM', async () => {
      const result = await vmTool(
        'devchain_operations_read',
        {
          ...projectCall,
          target: { remoteId: vm.remoteId, projectId: 'different-project' },
        },
        [vm, peer],
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'TARGET_MISMATCH' });
      expect(projectReads).toBe(0);
    });

    it('keeps discovery available with multiple peers and no target', async () => {
      const found = await vmTool('devchain_operations_find', { query: 'fixtures.project' }, [
        vm,
        peer,
      ]);
      const described = await vmTool(
        'devchain_operations_describe',
        { ids: ['fixtures.project'] },
        [vm, peer],
      );
      for (const result of [found, described]) {
        expect(result.isError).toBeUndefined();
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          operations: [expect.objectContaining({ id: 'fixtures.project' })],
        });
      }
      expect(projectReads).toBe(0);
    });

    it('issues a VM-prefixed result ID and continues the read without a target', async () => {
      const { operation } = projectCall;
      const initial = await vmTool(
        'devchain_operations_read',
        {
          operation,
          params: { projectId: 'large-report' },
          target: { remoteId: vm.remoteId },
        },
        [vm, peer],
      );
      const [first, rawTrailer] = initial.content[0].text.split('\n===== result part =====\n');
      const { resultId, nextOffset } = JSON.parse(rawTrailer) as {
        resultId: string;
        nextOffset: number;
      };
      expect(readOperatorResultOwner(resultId)).toBe(vm.remoteId);
      expect(nextOffset).toBe(Buffer.byteLength(first));

      const next = await vmTool(
        'devchain_operations_read',
        { operation, resultId, resultOffset: nextOffset },
        [vm, peer],
      );
      expect(next.isError).toBeUndefined();
      const [second] = next.content[0].text.split('\n===== result part =====\n');
      expect(first + second).toBe(
        formatToolResultText(report).slice(0, first.length + second.length),
      );
      expect(projectReads).toBe(1);

      const local = await tool('devchain_operations_read', {
        operation,
        resultId,
        resultOffset: nextOffset,
      });
      expect(JSON.parse(local.content[0].text)).toMatchObject({ code: 'RESULT_EXPIRED' });
    });

    it.each(['legacy', 'modern'] as const)(
      'uses the VM confirmation setting and keeps authorization out of the %s request handler',
      async (protocol) => {
        const body = {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          ...(protocol === 'modern' && { params: statelessParams }),
        };
        const request = frame(body);
        const bearer = 'Bearer unexpected-secret-from-bridge';
        request.headers.Authorization = bearer;
        if (protocol === 'modern') {
          request.headers.accept = 'application/json';
          request.headers['mcp-protocol-version'] = '2026-07-28';
          request.headers['mcp-method'] = 'tools/list';
        }
        const handle = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
        try {
          const answer = await app
            .get(TunnelOperatorService)
            .handle(request, () => true, nothingHeld);
          expect(answer.status).toBe(200);
          const { result } = JSON.parse(answer.body!) as { result: { tools: Tool[] } };
          expect(
            result.tools.find(({ name }) => name === 'devchain_operations_destroy')?.description,
          ).not.toContain('ask the user to confirm');
          expect(answer.body).not.toContain(bearer);
          expect(handle.mock.calls[0][0].headers.has('authorization')).toBe(false);
          expect(handle.mock.calls[0][2]).toEqual({
            kind: 'token',
            fallback: {
              remoteId: vm.remoteId,
              confirmDestructive: false,
              codeReadingEnabled: true,
              peers: [vm],
            },
          });
        } finally {
          handle.mockRestore();
        }
      },
    );

    it('keeps local-only operations and the direct bearer endpoint closed to public VM callers', async () => {
      const result = await vmTool('devchain_operations_read', operation);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        code: 'LOCAL_CALLER_REQUIRED',
        status: 403,
      });
      expect(echoCalls).toBe(0);

      claimed.mockReturnValue(false);
      const token = await createToken();
      expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
      claimed.mockReturnValue(true);
      const direct = await app.inject({
        method: 'POST',
        url: '/operator-remote/mcp',
        headers: { authorization: `Bearer ${token}` },
        payload: readOperation(projectCall),
      });
      expect(direct.statusCode).toBe(404);
      expect(projectReads).toBe(0);
    });
  });

  const marker = '[moved: full text in section «description» below]';
  const denied: OperatorCaller = { kind: 'token' };

  it.each([
    [
      'unknown ID',
      'read',
      { ...operation, operation: 'fixtures.ech', body: { value: marker } },
      denied,
      {
        code: 'UNKNOWN_OPERATION',
        details: { suggestions: expect.arrayContaining(['fixtures.echo']) },
      },
    ],
    [
      'moved text marker',
      'read',
      { ...operation, params: {}, body: { value: marker } },
      denied,
      { code: 'VALIDATION_ERROR', details: { path: ['body', 'value'] } },
    ],
    [
      'secret marker',
      'read',
      { ...operation, body: { ...operation.body, value: OPERATOR_SECRET_MARKER } },
      denied,
      { code: 'VALIDATION_ERROR', details: { path: ['body', 'value'] } },
    ],
    [
      'nested secret input',
      'read',
      {
        ...operation,
        body: { ...operation.body, nested: { known: 'a', privateInput: 'fixture-only' } },
      },
      { kind: 'local' } as const,
      {
        code: 'SECRET_INPUT_REFUSED',
        message: 'A person must set "nested.privateInput" in the DevChain UI.',
      },
    ],
    [
      'missing path parameter',
      'write',
      { ...operation, params: {} },
      denied,
      { code: 'VALIDATION_ERROR', details: { path: ['params', 'id'] } },
    ],
    [
      'invalid body schema',
      'write',
      { ...operation, body: { value: 42, dryRun: true } },
      denied,
      { code: 'VALIDATION_ERROR', details: { path: ['body'] } },
    ],
    [
      'effect mismatch',
      'write',
      operation,
      denied,
      { code: 'EFFECT_MISMATCH', details: { expectedTool: 'devchain_operations_read' } },
    ],
    ['caller authorization', 'read', operation, denied, { code: 'LOCAL_CALLER_REQUIRED' }],
  ])(
    'stops at the first failing call rule for %s',
    async (_label, name, args, caller, expected) => {
      const result = await service.callTool(`devchain_operations_${name}`, args, caller);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text' });
      expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject(expected);
      expect(echoCalls).toBe(0);
    },
  );

  it('sends encoded parameters and original body, query and declared headers', async () => {
    const result = await tool('devchain_operations_read', operation);
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: operation.params.id,
      q: operation.query.q,
      body: operation.body,
      mode: 'wire',
      privateField: OPERATOR_SECRET_MARKER,
      isOperator: true,
    });
    expect(echoCalls).toBe(1);
    const direct = await app.inject({
      method: 'POST',
      url: '/operator-fixture/echo/direct?q=query',
      headers: { 'x-mode': 'wire' },
      payload: operation.body,
    });
    expect(direct.json()).toMatchObject({ isOperator: false });
  });

  const projectCall = { operation: 'fixtures.project', params: { projectId: 'project-1' } };

  it('uses the owner on each call and checks the forwarded identity on the receiving instance', async () => {
    for (const state of ['remote', 'detaching']) {
      getRemoteProjectBinding.mockResolvedValueOnce({ state, remoteId: 'vm' });
      const result = await tool('devchain_operations_read', projectCall);
      expect(JSON.parse(result.content[0].text)).toEqual({
        backend: 'vm',
        privateField: OPERATOR_SECRET_MARKER,
      });
    }
    expect(proxyCalls.map(({ url }) => url)).toEqual([
      '/r/vm/operator-fixture/project/project-1',
      '/r/vm/operator-fixture/project/project-1',
    ]);
    expect(projectReads).toBe(0);

    getRemoteProjectBinding.mockResolvedValueOnce({ state: 'failed', remoteId: 'vm' });
    const local = await tool('devchain_operations_read', projectCall);
    expect(JSON.parse(local.content[0].text)).toEqual({ projectId: 'project-1' });
    expect(getRemoteProjectBinding.mock.calls).toEqual([
      ['project-1'],
      ['project-1'],
      ['project-1'],
    ]);
    expect(proxyCalls).toHaveLength(2);

    const { identity } = proxyCalls[0];
    expect(identity).toEqual(expect.any(String));
    const headers = { 'x-devchain-operator-route': identity };
    const vm = await app.inject({ url: '/operator-fixture/project/project-1', headers });
    expect(vm.json()).toEqual({ projectId: 'project-1' });
    const mismatch = await app.inject({ url: '/operator-fixture/report', headers });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json()).toMatchObject({ code: 'OPERATOR_ROUTE_MISMATCH' });
  });

  it.each([
    [404, { message: 'Remote not found', remoteId: 'vm' }],
    [503, { message: 'Remote is offline', remoteId: 'vm' }],
    [503, { message: 'Remote is provisioning', remoteId: 'vm' }],
    [401, { message: 'Key rejected', code: 'HOST_API_KEY_REJECTED' }],
    [409, { message: 'Remote needs update', homeVersion: '1', remoteVersion: '2' }],
    [409, { message: 'Missing pinned certificate', code: 'REMOTE_TLS_CERTIFICATE_MISSING' }],
    [
      423,
      { message: 'Project frozen', code: 'PROJECT_FROZEN', details: { projectId: 'project-1' } },
    ],
  ])('propagates remote HTTP %d without a home call', async (status, body) => {
    getRemoteProjectBinding.mockResolvedValue({ state: 'remote', remoteId: 'vm' });
    proxyResult = {
      status,
      body: { ...body, privateField: 'fixture-only', apiKey: 'fixture-only' },
    };
    const result = await tool('devchain_operations_read', projectCall);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status,
      ...body,
      privateField: OPERATOR_SECRET_MARKER,
      apiKey: OPERATOR_SECRET_MARKER,
    });
    expect(proxyCalls).toEqual([
      { url: '/r/vm/operator-fixture/project/project-1', identity: expect.any(String) },
    ]);
    expect(projectReads).toBe(0);
  });

  it('refuses dispatch when Fastify selects a different registered route', async () => {
    const preview = await app.inject({ method: 'POST', url: '/operator-fixture/echo/preview' });
    expect(preview.json()).toEqual({ preview: true });

    const result = await tool('devchain_operations_read', {
      ...operation,
      params: { id: 'preview' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 409,
      code: 'OPERATOR_ROUTE_MISMATCH',
    });
    expect(previewCalls).toBe(1);
    expect(echoCalls).toBe(0);
  });

  it.each([
    ['header', { ...operation, headers: { ...operation.headers, 'x-undeclared': 'input' } }],
    ['body key', { ...operation, body: { ...operation.body, nested: { known: 'a', extra: 'b' } } }],
    ['query key', { ...operation, query: { ...operation.query, unknown: 'value' } }],
    ['path parameter', { ...operation, params: { ...operation.params, unknown: 'value' } }],
    ['URL', { ...operation, url: '/operator-fixture/excluded' }],
  ])('refuses an undeclared %s before dispatch', async (_label, args) => {
    const result = await tool('devchain_operations_read', args);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(echoCalls).toBe(0);
  });

  it('reports the REST error contract', async () => {
    const rest = await app.inject({ url: '/operator-fixture/conflict' });
    expect(rest.json()).toMatchObject({ details: { privateField: 'fixture-only' } });

    const conflict = await tool('devchain_operations_read', { operation: 'fixtures.conflict' });
    expect(conflict.isError).toBe(true);
    expect(JSON.parse(conflict.content[0].text)).toEqual({
      status: 409,
      code: 'FIXTURE_CONFLICT',
      message: 'Fixture conflict.',
      details: { fixture: true, privateField: OPERATOR_SECRET_MARKER },
    });
  });

  it.each([
    { status: 200, path: 'report-response', operation: 'fixtures.delete-with-response' },
    { status: 204, path: 'report', operation: 'fixtures.delete' },
  ])('acknowledges an empty HTTP $status as MCP success', async ({ status, path, operation }) => {
    const rest = await app.inject({ method: 'DELETE', url: `/operator-fixture/${path}` });
    expect(rest.statusCode).toBe(status);
    expect(rest.body).toBe('');

    for (const confirmDestructive of [true, false]) {
      expect((await patchConfig({ confirmDestructive })).statusCode).toBe(200);
      const result = await tool('devchain_operations_destroy', { operation });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({ ok: true });
    }
  });

  it.each([
    ['malformed JSON', '{'],
    ['whitespace only', ' \n'],
  ])('reports %s in a nonempty response as an error', async (_label, body) => {
    const query = { body };
    const rest = await app.inject({
      method: 'DELETE',
      url: '/operator-fixture/report-response',
      query,
    });
    expect(rest.statusCode).toBe(200);
    expect(rest.body).toBe(body);

    const result = await tool('devchain_operations_destroy', {
      operation: 'fixtures.delete-with-response',
      query,
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 502,
      code: 'INVALID_REST_RESPONSE',
    });
  });

  it('reassembles a single timestamped and scrubbed read using UTF-8 byte offsets', async () => {
    const expected = formatToolResultText({
      ...report,
      capturedAt: new Date(0).toISOString(),
      privateField: OPERATOR_SECRET_MARKER,
      endpoint: 'https://example.test/report',
    });
    const hash = createHash('sha256').update(expected).digest('hex');
    let resultId: string | undefined;
    let offset: number | null = 0;
    let text = '';
    while (offset !== null) {
      const { content, isError } = await tool('devchain_operations_read', {
        operation: 'fixtures.report',
        ...(resultId ? { resultId, resultOffset: offset } : {}),
      });
      expect(isError).toBeUndefined();
      const [part, rawTrailer] = content[0].text.split('\n===== result part =====\n');
      const trailer = JSON.parse(rawTrailer) as { resultId: string; nextOffset: number | null };
      expect(trailer.resultId).toEqual(expect.any(String));
      resultId ??= trailer.resultId;
      expect(trailer).toMatchObject({
        resultId,
        totalBytes: Buffer.byteLength(expected),
        resultHash: hash,
      });
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(OPERATOR_RESULT_PART_BYTES);
      if (trailer.nextOffset !== null) {
        expect(part.endsWith('\n')).toBe(true);
        expect(trailer.nextOffset).toBe(offset + Buffer.byteLength(part));
        expect(trailer.nextOffset).toBeGreaterThan(offset);
      }
      offset = trailer.nextOffset;
      text += part;
    }
    expect(text).toBe(expected);
    expect(reportReads).toBe(1);
  });

  it('declines continuation input that can change the original read', async () => {
    const initial = await tool('devchain_operations_read', { operation: 'fixtures.report' });
    const [, trailer] = initial.content[0].text.split('\n===== result part =====\n');
    const { resultId, nextOffset } = JSON.parse(trailer) as {
      resultId: string;
      nextOffset: number;
    };
    const continuation = { operation: 'fixtures.report', resultId, resultOffset: nextOffset };

    const withoutId = await tool('devchain_operations_read', {
      operation: continuation.operation,
      resultOffset: nextOffset,
    });
    expect(withoutId.isError).toBe(true);
    expect(JSON.parse(withoutId.content[0].text)).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('resultId'),
    });

    for (const extra of ['target', 'params', 'query', 'body', 'headers']) {
      const result = await tool('devchain_operations_read', { ...continuation, [extra]: {} });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }

    const marker = await tool('devchain_operations_read', {
      ...continuation,
      resultId: OPERATOR_SECRET_MARKER,
    });
    expect(marker.isError).toBe(true);
    expect(JSON.parse(marker.content[0].text)).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { path: ['resultId'] },
    });
    expect(reportReads).toBe(1);
  });

  it('binds a result to the original operation and caller kind', async () => {
    const initial = await tool('devchain_operations_read', { operation: 'fixtures.report' });
    const [, trailer] = initial.content[0].text.split('\n===== result part =====\n');
    const { resultId, nextOffset } = JSON.parse(trailer) as {
      resultId: string;
      nextOffset: number;
    };
    const continuation = { operation: 'fixtures.report', resultId, resultOffset: nextOffset };
    const otherOperation = await tool('devchain_operations_read', {
      ...continuation,
      operation: 'fixtures.project',
    });
    const otherCaller = await service.callTool('devchain_operations_read', continuation, {
      kind: 'token',
    });
    for (const failure of [otherOperation, otherCaller]) {
      expect(failure.isError).toBe(true);
      expect(JSON.parse((failure.content[0] as { text: string }).text)).toMatchObject({
        status: 410,
        code: 'RESULT_EXPIRED',
        message: expect.stringContaining('without a resultId'),
      });
    }
    expect(reportReads).toBe(1);
  });

  it('returns a write trailer with a read instruction and refuses a write offset', async () => {
    const args = { operation: 'fixtures.save' };
    const result = await tool('devchain_operations_write', args);
    const [, trailer] = result.content[0].text.split('\n===== result part =====\n');
    expect(JSON.parse(trailer)).toMatchObject({
      nextOffset: null,
      instruction: 'Use a read operation to retrieve the entity.',
    });
    expect(JSON.parse(trailer)).not.toHaveProperty('resultId');
    expect(writes).toBe(1);
    const continuation = await tool('devchain_operations_write', { ...args, resultOffset: 80_000 });
    expect(continuation.isError).toBe(true);
    expect(writes).toBe(1);
  });

  it.each(['GET', 'DELETE'] as const)('returns 405 for %s', async (method) => {
    const result = await app.inject({ method, url: '/operator/mcp' });
    expect([result.statusCode, result.headers.allow]).toEqual([405, 'POST']);
  });

  it('refuses a non-local socket even with a forwarded loopback address', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/operator/mcp',
      remoteAddress: '192.0.2.10',
      headers: { 'x-forwarded-for': '127.0.0.1' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(result.statusCode).toBe(403);
    expect(result.json()).toMatchObject({ code: 'OPERATOR_LOCAL_ONLY' });
  });

  it('refuses an untrusted browser origin on a local socket', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/operator/mcp',
      headers: { origin: 'https://example.test' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(result.statusCode).toBe(403);
    expect(result.json()).toMatchObject({ code: 'BROWSER_ORIGIN_REJECTED' });
  });

  const tokenUrl = '/api/operator-mcp/token';
  const publicLinkUrl = '/api/operator-mcp/public-link';
  const publicDefaults = {
    publicEnabled: false,
    tokenAccessEnabled: false,
    publicStoppedAt: null,
    publicAllowlist: [],
    publicLastConnection: null,
    hasPublicLink: false,
    hasApprovedHelpers: false,
    publicEnableBlocker: 'not-signed-in',
    publicStatus: 'off',
    publicUrlBase: null,
    publicVersion: null,
    publicFallbackSupported: null,
    publicProgressSupported: null,
    publicProgressPublishState: 'pending',
    publicPermissionsSupported: null,
    publicPermissionsEnabled: false,
    publicControlEnabled: false,
    publicPermissionsRevision: null,
    publicPermissionsPublishState: 'pending',
    publicPublishState: 'pending',
    publicVmStatuses: [],
  };

  function patchConfig(payload: OperatorMcpConfigPatch) {
    return app.inject({ method: 'PUT', url: configUrl, payload });
  }

  async function createToken(payload?: { createOnly?: boolean }): Promise<string> {
    const response = await app.inject({ method: 'POST', url: tokenUrl, payload });
    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const { token } = response.json<{ token: string }>();
    expect(token).toMatch(/^dco_[A-Za-z0-9_-]{43}$/);
    return token;
  }

  it('lets only the first queued create-only request change the stored token', async () => {
    const access = app.get(OperatorMcpAccessService);
    const emitter = app.get(EventEmitter2);
    const changed = jest.fn(() => readSettingValue(sqlite, 'operatorMcp'));
    emitter.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    try {
      const [{ token }] = await Promise.all([
        access.replaceToken({ createOnly: true }),
        expect(access.replaceToken({ createOnly: true })).rejects.toMatchObject({
          statusCode: 409,
          code: 'OPERATOR_TOKEN_EXISTS',
        }),
      ]);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(readSettingValue(sqlite, 'operatorMcp')).toBe(changed.mock.results[0].value);

      await access.updateConfig({ remoteEnabled: true });
      expect(access.checkRemote(`Bearer ${token}`)).toBe('admitted');
      const replacement = await access.replaceToken();
      expect(access.checkRemote(`Bearer ${token}`)).toBe('unauthorized');
      expect(access.checkRemote(`Bearer ${replacement.token}`)).toBe('admitted');
    } finally {
      emitter.off(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    }
  });

  it('refuses a stale Create token action while preserving bodyless rotation', async () => {
    const [windowA, windowB] = await Promise.all([app.inject(configUrl), app.inject(configUrl)]);
    expect(windowA.json()).toMatchObject({ hasToken: false });
    expect(windowB.json()).toMatchObject({ hasToken: false });

    const original = await createToken({ createOnly: true });
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
    const staleCreate = await app.inject({
      method: 'POST',
      url: tokenUrl,
      payload: { createOnly: true },
    });
    expect(staleCreate.statusCode).toBe(409);
    expect(staleCreate.json()).toMatchObject({
      code: 'OPERATOR_TOKEN_EXISTS',
      message: 'An Operator MCP token already exists. Replace it to create a new one.',
    });
    expect(staleCreate.json()).not.toHaveProperty('token');
    await rpc('tools/list', undefined, undefined, original);

    const replacement = await createToken();
    expect(replacement).not.toBe(original);
  });

  it.each([{}, { createOnly: false }])('allows token rotation with body %j', async (payload) => {
    const original = await createToken();
    expect(await createToken(payload)).not.toBe(original);
  });

  it.each([{ createOnly: 'yes' }, { createOnly: true, extra: true }])(
    'rejects invalid token options %j',
    async (payload) => {
      const invalid = await app.inject({ method: 'POST', url: tokenUrl, payload });
      expect(invalid.statusCode).toBe(400);
      expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
    },
  );

  it('updates only the destroy description on the next local and remote tool listings', async () => {
    const config = await app.inject(configUrl);
    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({ confirmDestructive: true });
    const token = await createToken();
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);

    const listLocal = () => rpc<{ tools: Tool[] }>('tools/list');
    const listRemote = () => statelessRpc<{ tools: Tool[] }>('tools/list', token);
    const destroy = 'devchain_operations_destroy';
    const baseDescription =
      'Run a destructive operation. Use the operation description to supply its wire inputs.';
    const instruction =
      'Before each call, tell the user the operation and its target, and ask the user to confirm. Call this tool only after the user agrees.';
    const enabled = (await listLocal()).tools;
    expect(enabled.find(({ name }) => name === destroy)?.description).toBe(
      `${baseDescription} ${instruction}`,
    );
    expect(enabled.filter(({ name }) => name !== destroy)).toHaveLength(4);
    for (const { description } of enabled.filter(({ name }) => name !== destroy)) {
      expect(description).not.toContain(instruction);
    }
    expect((await listRemote()).tools).toEqual(enabled);

    const disabled = enabled.map((entry) =>
      entry.name === destroy ? { ...entry, description: baseDescription } : entry,
    );
    const off = await patchConfig({ confirmDestructive: false });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ confirmDestructive: false });
    expect((await listLocal()).tools).toEqual(disabled);
    expect((await listRemote()).tools).toEqual(disabled);
    const { instructions } = await statelessRpc<{ instructions: string }>('server/discover', token);
    expect(instructions).toContain(
      'follow the confirmation instruction in devchain_operations_destroy if one is present',
    );
    expect(instructions).not.toMatch(
      /ask (?:the user to confirm|first)|only after the user agrees/i,
    );

    const on = await patchConfig({ confirmDestructive: true });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ confirmDestructive: true });
    expect((await listLocal()).tools).toEqual(enabled);
    expect((await listRemote()).tools).toEqual(enabled);
  });

  it.each([undefined, false])(
    'reads a legacy access row with confirmation set to %s',
    async (confirmDestructive) => {
      const token = `dco_${'x'.repeat(43)}`;
      const tokenCreatedAt = '2026-01-01T00:00:00.000Z';
      writeSettingValue(sqlite, 'operatorMcp', {
        localEnabled: true,
        remoteEnabled: true,
        confirmDestructive,
        tokenSha256: createHash('sha256').update(token).digest('hex'),
        tokenCreatedAt,
      });

      const config = await app.inject(configUrl);
      expect(config.statusCode).toBe(200);
      expect(config.json()).toEqual({
        localEnabled: true,
        remoteEnabled: true,
        confirmDestructive: confirmDestructive ?? true,
        codeReadingEnabled: true,
        hasToken: true,
        tokenCreatedAt,
        claimedHost: false,
        ...publicDefaults,
      });
      await rpc('tools/list', undefined, undefined, token);
    },
  );

  it('rejects a non-boolean confirmation setting without changing the stored row', async () => {
    expect((await patchConfig({ confirmDestructive: false })).statusCode).toBe(200);
    const saved = readSettingValue(sqlite, 'operatorMcp');
    expect(saved).toEqual(expect.any(String));

    const invalid = await app.inject({
      method: 'PUT',
      url: configUrl,
      payload: { localEnabled: false, confirmDestructive: 'true' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(readSettingValue(sqlite, 'operatorMcp')).toBe(saved);
  });

  it.each([
    ['local on with a local peer', '/operator/mcp', undefined, 'local', 'none', 200],
    ['local on with a remote peer', '/operator/mcp', true, 'remote', 'right', 403],
    ['local off', '/operator/mcp', false, 'local', 'none', 404],
    ['remote off by default', '/operator-remote/mcp', undefined, 'local', 'none', 404],
    ['remote explicitly off', '/operator-remote/mcp', false, 'remote', 'right', 404],
    [
      'remote on with a remote peer and no bearer',
      '/operator-remote/mcp',
      true,
      'remote',
      'none',
      401,
    ],
    [
      'remote on with a local peer and no bearer',
      '/operator-remote/mcp',
      true,
      'local',
      'none',
      401,
    ],
    ['remote on with a wrong bearer', '/operator-remote/mcp', true, 'remote', 'wrong', 401],
    ['remote on with the right bearer', '/operator-remote/mcp', true, 'remote', 'right', 200],
  ] as const)('checks admission for %s', async (_label, url, enabled, peer, bearer, status) => {
    const token = enabled === undefined ? undefined : await createToken();
    if (enabled !== undefined) {
      expect(
        (
          await patchConfig(
            url === '/operator/mcp' ? { localEnabled: enabled } : { remoteEnabled: enabled },
          )
        ).statusCode,
      ).toBe(200);
    }
    const result = await app.inject({
      method: 'POST',
      url,
      remoteAddress: peer === 'remote' ? '192.0.2.10' : '127.0.0.1',
      headers: {
        accept: 'application/json, text/event-stream',
        ...(bearer !== 'none'
          ? { authorization: `Bearer ${bearer === 'right' ? token : 'dco_' + 'w'.repeat(43)}` }
          : {}),
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(result.statusCode).toBe(status);
    if (status === 401) expect(result.headers['www-authenticate']).toBe('Bearer');
  });

  it.each([
    ['GET', '/api/operator-mcp/routine-answers'],
    ['PUT', '/api/operator-mcp/routine-answers'],
    ['GET', configUrl],
    ['PUT', configUrl],
    ['POST', enablePublicUrl],
    ['POST', tokenUrl],
    ['DELETE', tokenUrl],
    ['GET', publicLinkUrl],
    ['POST', publicLinkUrl],
    ['DELETE', publicLinkUrl],
  ] as const)('refuses a non-local peer on %s %s', async (method, url) => {
    const result = await app.inject({
      method,
      url,
      remoteAddress: '192.0.2.10',
      headers: { 'x-forwarded-for': '127.0.0.1' },
      ...(method === 'PUT' ? { payload: { localEnabled: false } } : {}),
    });
    expect(result.statusCode).toBe(403);
  });

  it.each([
    ['remoteEnabled', 'OPERATOR_REMOTE_HOME_ONLY'],
    ['tokenAccessEnabled', 'OPERATOR_PUBLIC_HOME_ONLY'],
  ] as const)(
    'requires a token for %s and refuses to enable it on a claimed VM',
    async (field, homeOnlyCode) => {
      const missing = await patchConfig({ [field]: true });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toMatchObject({ code: 'OPERATOR_TOKEN_REQUIRED' });
      await createToken();
      const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
      try {
        const refusal = await patchConfig({ [field]: true });
        expect(refusal.statusCode).toBe(409);
        expect(refusal.json()).toMatchObject({ code: homeOnlyCode });
        expect((await app.inject(configUrl)).json()).toMatchObject({
          claimedHost: true,
          [field]: false,
        });
      } finally {
        claimed.mockRestore();
      }
    },
  );

  it('enables Public access with no token or link and refuses that change on a claimed VM', async () => {
    const enabled = await patchConfig({ publicEnabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({
      publicEnabled: true,
      tokenAccessEnabled: false,
      hasToken: false,
      hasPublicLink: false,
    });
    const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
    try {
      const refusal = await patchConfig({ publicEnabled: true });
      expect(refusal.statusCode).toBe(409);
      expect(refusal.json()).toMatchObject({ code: 'OPERATOR_PUBLIC_HOME_ONLY' });
    } finally {
      claimed.mockRestore();
    }
  });

  it('stores only the digest, replaces the bearer, and disables remote access immediately', async () => {
    const original = await createToken();
    expect(readOperatorBearerToken(`Bearer ${original}`)).toBe(original);
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
    const replacement = await createToken();
    const { value } = sqlite
      .prepare("SELECT value FROM settings WHERE key = 'operatorMcp'")
      .get() as { value: string };
    const tokenSha256 = createHash('sha256').update(replacement).digest('hex');
    expect(JSON.parse(value)).toEqual({
      localEnabled: true,
      remoteEnabled: true,
      confirmDestructive: true,
      codeReadingEnabled: true,
      tokenSha256,
      tokenCreatedAt: expect.any(String),
      publicEnabled: false,
      tokenAccessEnabled: false,
      publicLinkId: null,
      publicStoppedAt: null,
      publicResumeOf: null,
      publicAllowlist: [],
      publicLastConnection: null,
      approvedHelpers: [],
      revokedHelpers: [],
    });
    const config = await app.inject(configUrl);
    expect(config.json()).toEqual({
      localEnabled: true,
      remoteEnabled: true,
      confirmDestructive: true,
      codeReadingEnabled: true,
      hasToken: true,
      tokenCreatedAt: expect.any(String),
      claimedHost: false,
      ...publicDefaults,
    });

    const remote = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/operator-remote/mcp',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
    expect((await remote(original)).statusCode).toBe(401);
    expect((await remote(replacement)).statusCode).toBe(200);
    expect((await patchConfig({ remoteEnabled: false })).statusCode).toBe(200);
    expect((await remote(replacement)).statusCode).toBe(404);
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
    expect((await patchConfig({ publicEnabled: true, tokenAccessEnabled: true })).statusCode).toBe(
      200,
    );
    const removed = await app.inject({ method: 'DELETE', url: tokenUrl });
    expect(removed.json()).toMatchObject({
      remoteEnabled: false,
      publicEnabled: true,
      tokenAccessEnabled: false,
      hasToken: false,
      tokenCreatedAt: null,
    });
    expect((await remote(replacement)).statusCode).toBe(404);
  });

  // The link routes and admission must agree on the row committed to SQLite.
  async function enablePublic(publicAllowlist: string[] = []) {
    const token = await createToken();
    expect(
      (await patchConfig({ publicEnabled: true, tokenAccessEnabled: true, publicAllowlist }))
        .statusCode,
    ).toBe(200);
    const { linkId } = (await app.inject(publicLinkUrl)).json<{ linkId: string }>();
    return {
      access: app.get(OperatorMcpAccessService),
      frame: {
        linkHash: createHash('sha256').update(linkId).digest('hex'),
        authorization: `Bearer ${token}`,
      },
    };
  }

  // The config routes and after-commit event must agree with the persisted stop and resume.
  it('resumes only the named stop and keeps the token with token access off', async () => {
    const { access } = await enablePublic();
    const settings = app.get(SettingsService);
    const original = settings.getOperatorMcpSettings();
    const emitter = app.get(EventEmitter2);
    const changed = jest.fn();
    emitter.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    try {
      const stoppedAt = '2026-12-09T14:00:00.123Z';
      await access.applyPublicLinkStop(stoppedAt);
      expect((await app.inject(configUrl)).json()).toMatchObject({
        publicEnabled: false,
        publicStoppedAt: stoppedAt,
        hasPublicLink: false,
      });
      const stopped = settings.getOperatorMcpSettings();
      expect(stopped).toMatchObject({ publicLinkId: null, publicResumeOf: null });
      await access.applyPublicLinkStop('2026-12-09T15:00:00.123+01:00');
      expect(settings.getOperatorMcpSettings()).toEqual(stopped);
      expect(changed).toHaveBeenCalledTimes(1);

      expect((await patchConfig({ publicEnabled: true })).statusCode).toBe(200);
      const resuming = settings.getOperatorMcpSettings();
      expect(resuming).toMatchObject({
        publicStoppedAt: stoppedAt,
        publicResumeOf: stoppedAt,
        publicLinkId: null,
        tokenAccessEnabled: false,
        tokenSha256: original.tokenSha256,
        tokenCreatedAt: original.tokenCreatedAt,
      });
      expect(resuming.publicLinkId).not.toBe(original.publicLinkId);
      await access.applyPublicLinkStop('2026-12-09T15:00:00.123+01:00');
      expect(settings.getOperatorMcpSettings()).toEqual(resuming);
      expect(changed).toHaveBeenCalledTimes(2);

      const newStop = '2026-12-09T14:00:01.123Z';
      await access.applyPublicLinkStop(newStop);
      expect(settings.getOperatorMcpSettings()).toMatchObject({
        publicEnabled: false,
        publicLinkId: null,
        publicStoppedAt: newStop,
        publicResumeOf: null,
      });
      const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
      try {
        expect((await app.inject(configUrl)).json()).toMatchObject({ publicStoppedAt: null });
      } finally {
        claimed.mockRestore();
      }

      expect((await patchConfig({ publicEnabled: true })).statusCode).toBe(200);
      await access.acknowledgePublicLinkResume(stoppedAt);
      expect(settings.getOperatorMcpSettings().publicResumeOf).toBe(newStop);
      await access.acknowledgePublicLinkResume(newStop);
      expect(settings.getOperatorMcpSettings()).toMatchObject({
        publicEnabled: true,
        publicStoppedAt: null,
        publicResumeOf: null,
      });
      expect(changed).toHaveBeenCalledTimes(4);
    } finally {
      emitter.off(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    }
  });

  async function operatorFrame(body: unknown): Promise<TunnelOperatorRequestFrame> {
    const { frame } = await enablePublic(['192.0.2.0/24']);
    return {
      type: 'operator',
      v: 1,
      id: 'public-operator-test',
      linkHash: frame.linkHash,
      clientIp: '192.0.2.10',
      headers: {
        authorization: frame.authorization,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body,
    };
  }

  function readOperation(operation: object) {
    return {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'devchain_operations_read', arguments: operation },
    };
  }

  // The actual SDK response and persisted settings establish the tunnel's public contract.
  it.each(['legacy', 'modern'] as const)(
    'returns a %s MCP tool listing through an operator frame',
    async (protocol) => {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        ...(protocol === 'modern' && { params: statelessParams }),
      };
      const frame = await operatorFrame(body);
      frame.headers.cookie = 'unused=test';
      if (protocol === 'modern') {
        frame.headers.accept = 'application/json';
        frame.headers['mcp-protocol-version'] = '2026-07-28';
        frame.headers['mcp-method'] = 'tools/list';
      }
      const handle = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
      try {
        const answer = await app.get(TunnelOperatorService).handle(frame, () => true, nothingHeld);
        expect(isTunnelOperatorAnswerFrame(answer)).toBe(true);
        expect(answer).toMatchObject({ type: 'operator', id: frame.id, status: 200 });
        expect(JSON.parse(answer.body!)).toMatchObject({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: expect.any(Array) },
        });
        expect(answer.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
        const [request, parsedBody, caller] = handle.mock.calls[0];
        expect(request.headers.has('authorization')).toBe(false);
        expect(request.headers.has('cookie')).toBe(false);
        expect(parsedBody).toEqual(body);
        expect(caller).toEqual({
          kind: 'token',
          held: expect.any(Function),
          isAdmitted: expect.any(Function),
        });
        expect((await app.inject(configUrl)).json()).toMatchObject({
          publicLastConnection: { ip: frame.clientIp, at: expect.any(String) },
          publicStatus: 'not-signed-in',
          publicUrlBase: null,
        });
      } finally {
        handle.mockRestore();
      }
    },
  );

  it('runs real reads and enforces local-only operations on token calls through the tunnel', async () => {
    const frame = await operatorFrame(readOperation(projectCall));
    const tunnel = app.get(TunnelOperatorService);
    const answer = await tunnel.handle(frame, () => true, nothingHeld);
    const content = (JSON.parse(answer.body!) as { result: { content: { text: string }[] } }).result
      .content;
    expect(answer.status).toBe(200);
    expect(JSON.parse(content[0].text)).toEqual({ projectId: 'project-1' });
    expect(projectReads).toBe(1);

    const refused = await tunnel.handle(
      { ...frame, body: readOperation(operation) },
      () => true,
      nothingHeld,
    );
    expect(refused.status).toBe(200);
    const result = (
      JSON.parse(refused.body!) as { result: { isError: boolean; content: { text: string }[] } }
    ).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: 'LOCAL_CALLER_REQUIRED',
      status: 403,
    });
    expect(echoCalls).toBe(0);
  });

  it.each([
    ['switch off', 404],
    ['token access off', 404],
    ['wrong link', 404],
    ['IP not allowed', 403],
    ['wrong token', 401],
    ['claimed VM', 404],
  ] as const)('answers %s with %s before running the handler', async (reason, status) => {
    const frame = await operatorFrame(readOperation(projectCall));
    if (reason === 'switch off') await patchConfig({ publicEnabled: false });
    if (reason === 'token access off') await patchConfig({ tokenAccessEnabled: false });
    if (reason === 'wrong link') frame.linkHash = 'f'.repeat(64);
    if (reason === 'IP not allowed') frame.clientIp = '198.51.100.10';
    if (reason === 'wrong token') frame.headers.authorization = 'Bearer dco_' + 'w'.repeat(43);
    const claimed =
      reason === 'claimed VM'
        ? jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true)
        : undefined;
    const handle = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    try {
      const answer = await app.get(TunnelOperatorService).handle(frame, () => true, nothingHeld);
      expect(answer).toMatchObject({ status, id: frame.id });
      if (status === 404) expect(answer.body).toBeNull();
      if (status === 403)
        expect(JSON.parse(answer.body!)).toMatchObject({
          statusCode: 403,
          code: 'OPERATOR_IP_NOT_ALLOWED',
        });
      if (status === 401) expect(answer.headers['www-authenticate']).toBe('Bearer');
      expect(handle).not.toHaveBeenCalled();
      expect(projectReads).toBe(0);
    } finally {
      claimed?.mockRestore();
      handle.mockRestore();
    }
  });

  it('creates, reads, rotates, and deletes the link through uncached local routes', async () => {
    expect((await app.inject(publicLinkUrl)).json()).toEqual({ linkId: null });
    const { access, frame } = await enablePublic();

    const current = await app.inject(publicLinkUrl);
    expect(current.statusCode).toBe(200);
    expect(current.headers['cache-control']).toBe('no-store');
    const { linkId } = current.json<{ linkId: string }>();
    expect(linkId).toMatch(/^dcl_[A-Za-z0-9_-]{43}$/);
    const config = await app.inject(configUrl);
    expect(config.json()).toMatchObject({ publicEnabled: true, hasPublicLink: true });
    expect(config.body).not.toContain(linkId);

    const created = await app.inject({ method: 'POST', url: publicLinkUrl });
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const replacement = created.json<{ linkId: string }>().linkId;
    expect(replacement).toMatch(/^dcl_[A-Za-z0-9_-]{43}$/);
    expect(replacement).not.toBe(linkId);
    expect(await access.checkPublic(frame)).toBe('disabled');
    expect(
      await access.checkPublic({
        ...frame,
        linkHash: createHash('sha256').update(replacement).digest('hex'),
      }),
    ).toBe('admitted');

    const removed = await app.inject({ method: 'DELETE', url: publicLinkUrl });
    expect(removed.statusCode).toBe(200);
    expect(removed.headers['cache-control']).toBe('no-store');
    expect(removed.json()).toMatchObject({
      publicEnabled: true,
      tokenAccessEnabled: false,
      hasPublicLink: false,
    });
    expect((await app.inject(publicLinkUrl)).json()).toEqual({ linkId: null });
  });

  it.each(['GET', 'POST', 'DELETE'] as const)(
    'rejects a foreign browser origin on %s public-link',
    async (method) => {
      const response = await app.inject({
        method,
        url: publicLinkUrl,
        headers: { origin: 'https://example.test' },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ details: { code: 'BROWSER_ORIGIN_REJECTED' } });
    },
  );

  it('stores trimmed unique entries and rejects an invalid entry without applying any changes', async () => {
    const response = await patchConfig({
      publicAllowlist: [' 192.0.2.0/24 ', '192.0.2.0/24', ' ::1 '],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ publicAllowlist: ['192.0.2.0/24', '::1'] });
    const saved = readSettingValue(sqlite, 'operatorMcp');

    const invalid = await patchConfig({
      localEnabled: false,
      publicAllowlist: ['::1', '192.0.2.0/33'],
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ message: expect.stringContaining('192.0.2.0/33') });
    expect(readSettingValue(sqlite, 'operatorMcp')).toBe(saved);
  });

  const translatedIpv6 = '::ffff:0:192.0.2.1';
  const translatedIpv6Range = '::ffff:0:192.0.2.0/120';

  // The settings update runs Node's subnet validation before writing the row.
  it('saves translated IPv6 addresses and ranges in the public allowlist', async () => {
    const access = app.get(OperatorMcpAccessService);
    const settings = app.get(SettingsService);
    for (const entry of [translatedIpv6, translatedIpv6Range]) {
      await access.updateConfig({ publicAllowlist: [entry] });
      expect(settings.getOperatorMcpSettings().publicAllowlist).toEqual([entry]);
    }
  });

  // A generic IPv6 rule isolates caller classification before trying the translated range.
  it('matches a translated IPv6 caller against IPv6 ranges only', async () => {
    const { access, frame } = await enablePublic(['::/0']);
    const call = { ...frame, clientIp: translatedIpv6 };
    await expect(access.checkPublic(call)).resolves.toBe('admitted');

    await access.updateConfig({ publicAllowlist: [translatedIpv6Range] });
    await expect(access.checkPublic(call)).resolves.toBe('admitted');

    await access.updateConfig({ publicAllowlist: ['192.0.2.0/24'] });
    await expect(access.checkPublic(call)).resolves.toBe('forbidden');
  });

  // Read the committed row to verify the address that the settings card receives.
  it('records a translated IPv6 caller in canonical form', async () => {
    const { access, frame } = await enablePublic();
    await expect(access.checkPublic({ ...frame, clientIp: translatedIpv6 })).resolves.toBe(
      'admitted',
    );
    const ip = app.get(SettingsService).getOperatorMcpSettings().publicLastConnection?.ip;
    expect(ip).toBe('::ffff:0:c000:201');
    expect(isIP(ip ?? '')).toBe(6);
  });

  it.each(['claimed VM', 'switch off', 'no link', 'wrong hash'] as const)(
    'disables public admission for %s before checking the IP or token',
    async (reason) => {
      const { access, frame } = await enablePublic(['192.0.2.99']);
      const settings = app.get(SettingsService);
      const claimed =
        reason === 'claimed VM'
          ? jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true)
          : undefined;
      try {
        if (reason === 'switch off') await access.updateConfig({ publicEnabled: false });
        if (reason === 'no link')
          await settings.updateOperatorMcpSettings((current) => ({
            ...current,
            publicLinkId: null,
          }));
        const linkHash = reason === 'wrong hash' ? 'f'.repeat(64) : frame.linkHash;
        expect(await access.checkPublic({ linkHash, clientIp: '192.0.2.1' })).toBe('disabled');
      } finally {
        claimed?.mockRestore();
      }
    },
  );

  it.each([
    ['IPv4 address', ['192.0.2.7'], '192.0.2.7', 'admitted'],
    ['IPv6 address', ['2001:db8::7'], '2001:db8::7', 'admitted'],
    ['IPv4 range', ['192.0.2.0/24'], '192.0.2.8', 'admitted'],
    ['IPv6 range', ['2001:db8::/32'], '2001:db8::8', 'admitted'],
    ['mapped IPv6 peer', ['192.0.2.0/24'], '::ffff:192.0.2.8', 'admitted'],
    [
      'expanded mapped IPv6 peer and range',
      ['::ffff:192.0.2.0/120'],
      '0:0:0:0:0:ffff:c000:208',
      'admitted',
    ],
    ['empty list', [], undefined, 'admitted'],
    ['missing peer', ['192.0.2.0/24'], undefined, 'forbidden'],
    ['invalid peer', ['192.0.2.0/24'], 'broken', 'forbidden'],
    ['unlisted peer', ['192.0.2.0/24'], '198.51.100.8', 'forbidden'],
    ['mismatched families', ['::/0'], '192.0.2.8', 'forbidden'],
  ] satisfies Array<[string, string[], string | undefined, string]>)(
    'checks the public allowlist for %s',
    async (_label, allowlist, clientIp, expected) => {
      const { access, frame } = await enablePublic(allowlist);
      expect(await access.checkPublic({ ...frame, clientIp })).toBe(expected);
    },
  );

  it('checks the IP before the bearer and rejects a missing or invalid bearer for an allowed IP', async () => {
    const { access, frame } = await enablePublic(['192.0.2.0/24']);
    const wrongToken = `Bearer dco_${'w'.repeat(43)}`;
    expect(
      await access.checkPublic({ ...frame, clientIp: '198.51.100.1', authorization: wrongToken }),
    ).toBe('forbidden');
    expect(
      await access.checkPublic({ ...frame, clientIp: '192.0.2.1', authorization: wrongToken }),
    ).toBe('unauthorized');
    expect(await access.checkPublic({ linkHash: frame.linkHash, clientIp: '192.0.2.1' })).toBe(
      'unauthorized',
    );
  });

  it('records only admitted connection changes and refreshes the same IP after one minute', async () => {
    const { access, frame } = await enablePublic(['192.0.2.0/24']);
    const totalWrites = sqlite.prepare('SELECT total_changes()').pluck();
    const start = Date.parse('2026-01-01T00:00:00Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const check = (clientIp: string) => access.checkPublic({ ...frame, clientIp });
    try {
      expect(await check('192.0.2.1')).toBe('admitted');
      expect(access.getConfig().publicLastConnection).toEqual({
        at: new Date(start).toISOString(),
        ip: '192.0.2.1',
      });
      const writesAfterFirstCall = totalWrites.get();
      clock.mockReturnValue(start + 59_000);
      expect(await check('192.0.2.1')).toBe('admitted');
      expect(await check('198.51.100.1')).toBe('forbidden');
      expect(totalWrites.get()).toBe(writesAfterFirstCall);

      clock.mockReturnValue(start + 61_000);
      expect(await check('192.0.2.1')).toBe('admitted');
      expect(access.getConfig().publicLastConnection).toEqual({
        at: new Date(start + 61_000).toISOString(),
        ip: '192.0.2.1',
      });
      expect(await check('192.0.2.2')).toBe('admitted');
      expect(access.getConfig().publicLastConnection?.ip).toBe('192.0.2.2');
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves a queued config change and rechecks admission before writing a connection', async () => {
    const { access, frame } = await enablePublic();
    const updated = access.updateConfig({ confirmDestructive: false });
    const admitted = access.checkPublic({ ...frame, clientIp: '192.0.2.1' });
    await updated;
    expect(await admitted).toBe('admitted');
    expect(access.getConfig()).toMatchObject({
      confirmDestructive: false,
      publicLastConnection: { ip: '192.0.2.1' },
    });

    const revoked = access.updateConfig({ tokenAccessEnabled: false });
    const refused = access.checkPublic({ ...frame, clientIp: '192.0.2.2' });
    await revoked;
    expect(await refused).toBe('disabled');
    expect(access.getConfig().publicLastConnection?.ip).toBe('192.0.2.1');
  });

  it('emits one event for each committed public setting change and skips last connection and sort-only writes', async () => {
    const emitter = app.get(EventEmitter2);
    const access = app.get(OperatorMcpAccessService);
    const listener = jest.fn(() => access.getConfig().tokenAccessEnabled);
    emitter.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, listener);
    try {
      const { frame } = await enablePublic();
      expect(listener.mock.results.map(({ value }) => value)).toEqual([false, true]);
      expect(listener).toHaveLastReturnedWith(true);
      await access.updateConfig({
        publicEnabled: true,
        publicAllowlist: ['192.0.2.0/24', '2001:db8::/32'],
      });
      expect(await access.checkPublic({ ...frame, clientIp: '192.0.2.1' })).toBe('admitted');
      await access.updateConfig({ publicAllowlist: ['2001:db8::/32', '192.0.2.0/24'] });
      expect(listener).toHaveBeenCalledTimes(3);

      await access.updateConfig({ tokenAccessEnabled: false });
      await access.updateConfig({ tokenAccessEnabled: true });
      await access.updateConfig({ confirmDestructive: false });
      await access.updateConfig({ codeReadingEnabled: false });
      await access.updateConfig({ codeReadingEnabled: false });
      await createToken();
      await access.replacePublicLink();
      await access.removeToken();
      await access.removePublicLink();
      await access.removePublicLink();
      expect(listener.mock.results.map(({ value }) => value)).toEqual([
        false,
        true,
        true,
        false,
        true,
        true,
        true,
        true,
        true,
        false,
        false,
      ]);
    } finally {
      emitter.off(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, listener);
    }
  });

  it('refuses a code reading change on a claimed VM without changing the stored row', async () => {
    const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
    try {
      const refused = await patchConfig({ codeReadingEnabled: false });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'OPERATOR_CODE_READING_HOME_ONLY' });
      expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
    } finally {
      claimed.mockRestore();
    }
  });

  it('derives local-only access from declarations even when a route has an integration guard', async () => {
    const token = await createToken();
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
    const ids = ['fixtures.integration', 'fixtures.conflict', 'fixtures.echo'];
    const description = await tool('devchain_operations_describe', { ids }, token);
    expect(JSON.parse(description.content[0].text)).toMatchObject({
      operations: [
        { id: 'fixtures.integration', localOnly: false },
        { id: 'fixtures.conflict', localOnly: false },
        { id: 'fixtures.echo', localOnly: true },
      ],
    });
    const catalog = app.get(OperationCatalog);
    expect(catalog.list().some(({ path }) => path.startsWith('/api/operator-mcp'))).toBe(false);
    const read = await tool(
      'devchain_operations_read',
      { operation: 'fixtures.integration' },
      token,
    );
    expect(read.isError).toBeUndefined();
    expect(JSON.parse(read.content[0].text)).toEqual({ integration: true });

    const failure = await tool('devchain_operations_read', operation, token);
    expect(failure.isError).toBe(true);
    expect(JSON.parse(failure.content[0].text)).toMatchObject({
      status: 403,
      code: 'LOCAL_CALLER_REQUIRED',
      message: '"fixtures.echo" requires a local caller.',
    });
    expect(echoCalls).toBe(0);
  });

  it('keeps the previous access row when a replacement write fails', async () => {
    const token = await createToken();
    expect((await patchConfig({ remoteEnabled: true })).statusCode).toBe(200);
    sqlite.exec(`
      CREATE TEMP TRIGGER reject_operator_mcp_update BEFORE UPDATE ON settings
      WHEN NEW.key = 'operatorMcp'
      BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END
    `);
    try {
      expect((await app.inject({ method: 'POST', url: tokenUrl })).statusCode).toBe(500);
      expect((await app.inject(configUrl)).json()).toMatchObject({
        remoteEnabled: true,
        hasToken: true,
      });
      const current = app.get(OperatorMcpAccessService);
      expect(current.checkRemote(`Bearer ${token}`)).toBe('admitted');
    } finally {
      sqlite.exec('DROP TRIGGER reject_operator_mcp_update');
    }
  });
});

it('fails application bootstrap when a declared schema cannot be converted', async () => {
  const { app, sqlite } = await createApp(InvalidSchemaController);
  try {
    await expect(app.init()).rejects.toThrow(
      'Cannot build body schema for operator operation "fixtures.invalid"',
    );
  } finally {
    await app.close();
    sqlite.close();
  }
});

// Fastify and SQLite exercise the wire response, queued writes and commit notifications together.
describe('Public access activation', () => {
  let app: NestFastifyApplication;
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let access: OperatorMcpAccessService;
  let settings: SettingsService;
  let readiness: 'not-signed-in' | 'unsupported' | 'connecting' | 'pending';
  let progress: boolean | null;

  beforeAll(async () => {
    ({ app, sqlite } = await createApp(FixtureController));
    await app.init();
    access = app.get(OperatorMcpAccessService);
    settings = app.get(SettingsService);
    const link = app.get(OperatorPublicLinkService);
    app.get(OperatorMcpTunnelStatus).bind(
      (_, snapshot) => ({
        publicStatus: readiness,
        publicProgressSupported: progress,
        publicVersion: link.read(snapshot).version,
        publicUrlBase: null,
        publicFallbackSupported: null,
        publicPublishState: 'pending',
      }),
      () => false,
    );
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  beforeEach(() => {
    sqlite.prepare("DELETE FROM settings WHERE key = 'operatorMcp'").run();
    readiness = 'connecting';
    progress = false;
  });

  function request(method: OperatorEnablePublicRequest['method'] = 'link') {
    const { publicVersion, publicStoppedAt } = access.getConfig();
    return { method, expectedPublicVersion: publicVersion, expectedStoppedAt: publicStoppedAt };
  }

  function post(payload: object) {
    return app.inject({ method: 'POST', url: enablePublicUrl, payload });
  }

  it.each([
    ['link', false, true],
    ['encrypted-only', false, true],
    ['encrypted-only', undefined, true],
    ['encrypted-only', true, null],
    ['encrypted-only', true, false],
  ] as const)('rejects stale %s when app support goes from %s to %s', async (method, from, to) => {
    readiness = 'pending';
    progress = from ?? false;
    const stale = { ...request(method), expectedProgressSupported: from };
    progress = to;
    const result = await post(stale);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'OPERATOR_PUBLIC_SETTINGS_CHANGED' });
    expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
    const current = access.getConfig();
    expect(current.publicVersion).toBe(stale.expectedPublicVersion);
    if (to === true) {
      const confirmed = await post({
        ...request('encrypted-only'),
        expectedProgressSupported: true,
      });
      expect(confirmed.statusCode).toBe(201);
      expect(confirmed.json()).toMatchObject({
        token: null,
        linkId: null,
        config: {
          publicEnabled: true,
          tokenAccessEnabled: false,
          hasToken: false,
          hasApprovedHelpers: false,
        },
      });
    }
  });

  it('creates one secret and publishes the committed link once for competing first requests', async () => {
    const payload = request();
    const emitter = app.get(EventEmitter2);
    const changed = jest.fn(() => [sqlite.inTransaction, readSettingValue(sqlite, 'operatorMcp')]);
    emitter.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    try {
      const responses = await Promise.all([post(payload), post(payload)]);
      const [created, stale] = responses.sort((a, b) => a.statusCode - b.statusCode);
      expect([created.statusCode, stale.statusCode]).toEqual([201, 409]);
      expect(created.headers['cache-control']).toBe('no-store');
      expect(stale.json()).toMatchObject({ code: 'OPERATOR_PUBLIC_SETTINGS_CHANGED' });
      expect(stale.json()).not.toHaveProperty('token');
      const { token, linkId, config } = created.json<{
        token: string;
        linkId: string;
        config: OperatorMcpConfig;
      }>();
      expect(token).toMatch(/^dco_[A-Za-z0-9_-]{43}$/);
      expect(linkId).toMatch(/^dcl_[A-Za-z0-9_-]{43}$/);
      const raw = readSettingValue(sqlite, 'operatorMcp');
      expect(raw).not.toContain(token);
      expect(changed.mock.results.map(({ value }) => value)).toEqual([[false, raw]]);
      expect(settings.getOperatorMcpSettings()).toMatchObject({
        tokenSha256: createHash('sha256').update(token).digest('hex'),
        tokenCreatedAt: expect.any(String),
        publicLinkId: linkId,
        publicEnabled: true,
        tokenAccessEnabled: true,
      });
      expect(config).toMatchObject({
        publicStatus: 'connecting',
        publicEnableBlocker: null,
        hasToken: true,
        hasPublicLink: true,
      });
      expect(config).toEqual((await app.inject(configUrl)).json());
      expect((await app.inject('/api/operator-mcp/public-link')).json()).toEqual({
        linkId,
        publicVersion: config.publicVersion,
      });
      expect(JSON.stringify(config)).not.toContain(token);
      expect(JSON.stringify(config)).not.toContain(linkId);
      expect((await post(request())).json()).toEqual({ token: null, linkId, config });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      emitter.off(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    }
  });

  it.each([
    { method: 'unknown' },
    { expectedStoppedAt: undefined },
    { expectedStoppedAt: 'yesterday' },
    { expectedPublicVersion: undefined },
    { expectedPublicVersion: 'invalid' },
    { expectedProgressSupported: null },
    { token: 'unexpected' },
  ])('refuses malformed activation input %j before writing', async (invalid) => {
    expect((await post({ ...request(), ...invalid })).statusCode).toBe(400);
    expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
  });

  it.each([
    ['not-signed-in', 'OPERATOR_PUBLIC_NOT_SIGNED_IN'],
    ['unsupported', 'OPERATOR_PUBLIC_UNSUPPORTED'],
  ] as const)('reports %s while off and refuses activation', async (blocker, code) => {
    readiness = blocker;
    expect((await app.inject(configUrl)).json()).toMatchObject({
      publicStatus: 'off',
      publicEnableBlocker: blocker,
    });
    const result = await post(request());
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code });
    expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
  });

  it('refuses activation on a claimed VM', async () => {
    const claimed = jest.spyOn(hostApiKey, 'isClaimedHost').mockReturnValue(true);
    try {
      const result = await post({ ...request(), expectedPublicVersion: null });
      expect(result.statusCode).toBe(409);
      expect(result.json()).toMatchObject({ code: 'OPERATOR_PUBLIC_HOME_ONLY' });
      expect(readSettingValue(sqlite, 'operatorMcp')).toBeUndefined();
    } finally {
      claimed.mockRestore();
    }
  });

  it('enables encrypted access without credentials and adds a link only when requested', async () => {
    const encrypted = await post(request('encrypted-only'));
    expect(encrypted.json()).toMatchObject({
      token: null,
      linkId: null,
      config: {
        publicEnabled: true,
        tokenAccessEnabled: false,
        hasToken: false,
        hasPublicLink: false,
      },
    });
    const linked = await post(request());
    expect(linked.json()).toMatchObject({ token: expect.any(String), linkId: expect.any(String) });
    const before = settings.getOperatorMcpSettings();
    expect((await post(request('encrypted-only'))).statusCode).toBe(409);
    expect(settings.getOperatorMcpSettings()).toEqual(before);
  });

  it('preserves proxy credentials and approvals when resuming a paused link as encrypted only', async () => {
    const { token } = await access.replaceToken();
    await access.updateConfig({
      remoteEnabled: true,
      localEnabled: false,
      publicAllowlist: ['192.0.2.1'],
    });
    const stale = request();
    const helper = fromX25519PrivateKey(new Uint8Array(32).fill(22));
    const at = '2026-01-01T00:00:00.000Z';
    const approved = await settings.updateOperatorMcpSettings((current) => ({
      ...current,
      approvedHelpers: [
        {
          kid: helper.kid,
          publicKey: bytesToBase64Url(helper.publicKey),
          label: 'PC',
          approvedAt: at,
          lastSeenAt: at,
        },
      ],
    }));
    expect((await post(stale)).statusCode).toBe(409);
    expect(settings.getOperatorMcpSettings()).toEqual(approved);
    const linked = await post(request());
    expect(linked.json()).toMatchObject({ token: null, config: { hasApprovedHelpers: true } });
    const { linkId } = linked.json<{ linkId: string }>();
    await access.updateConfig({ publicEnabled: false });
    expect((await post(request())).json()).toMatchObject({ token: null, linkId });
    await access.updateConfig({ publicEnabled: false });
    expect((await post(request('encrypted-only'))).json()).toMatchObject({
      token: null,
      linkId: null,
    });
    expect(settings.getOperatorMcpSettings()).toEqual({
      ...approved,
      publicEnabled: true,
      publicLinkId: linkId,
    });
    expect(access.checkRemote('Bearer ' + token)).toBe('admitted');
  });

  it('respects a queued token removal and reuses the saved URL on fresh activation', async () => {
    const { linkId } = (await post(request())).json<{ linkId: string }>();
    const stale = request();
    await Promise.all([
      access.removeToken(),
      expect(access.enablePublic(stale)).rejects.toMatchObject({
        statusCode: 409,
        code: 'OPERATOR_PUBLIC_SETTINGS_CHANGED',
      }),
    ]);
    expect(access.getConfig()).toMatchObject({ hasToken: false, tokenAccessEnabled: false });
    expect((await post(request())).json()).toMatchObject({ token: expect.any(String), linkId });
  });

  it('rejects stale activation after a second phone stop and resumes only the stored instant', async () => {
    const { linkId } = (await post(request())).json<{ linkId: string }>();
    await access.applyPublicLinkStop('2026-12-09T14:00:00.123Z');
    const stale = request();
    const stoppedAt = '2026-12-09T14:00:01.123Z';
    await Promise.all([
      access.applyPublicLinkStop(stoppedAt),
      expect(access.enablePublic(stale)).rejects.toMatchObject({ statusCode: 409 }),
    ]);
    expect(request().expectedPublicVersion).toBe(stale.expectedPublicVersion);
    expect(settings.getOperatorMcpSettings()).toMatchObject({
      publicStoppedAt: stoppedAt,
      publicEnabled: false,
      publicLinkId: null,
      publicResumeOf: null,
    });
    const resumed = await post({ ...stale, expectedStoppedAt: '2026-12-09T15:00:01.123+01:00' });
    expect(resumed.json()).toMatchObject({ token: null, linkId: expect.any(String) });
    expect(resumed.json().linkId).not.toBe(linkId);
    expect(settings.getOperatorMcpSettings().publicResumeOf).toBe(stoppedAt);
  });

  it('rolls back activation without publishing if SQLite refuses the new credentials', async () => {
    await access.updateConfig({ localEnabled: false });
    const previous = readSettingValue(sqlite, 'operatorMcp');
    const emitter = app.get(EventEmitter2);
    const changed = jest.fn();
    emitter.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    sqlite.exec(`
      CREATE TEMP TRIGGER reject_activation AFTER UPDATE ON settings
      WHEN NEW.key = 'operatorMcp'
      BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END
    `);
    try {
      const result = await post(request());
      expect(result.statusCode).toBe(500);
      expect(result.json()).not.toHaveProperty('token');
      expect(readSettingValue(sqlite, 'operatorMcp')).toBe(previous);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      sqlite.exec('DROP TRIGGER reject_activation');
      emitter.off(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, changed);
    }
  });
});

// Fastify and the real tunnel handler cover the local guard, authenticated enrollment, and durable settings together.
describe('Sealed Operator helpers', () => {
  const instanceId = 'c2dc1829-a28d-4881-a44c-3a8cf8cbfbb4';
  const endpoint = { instanceId, bridgeUrl: 'https://api.devchain.cc' };
  const helper = fromX25519PrivateKey(new Uint8Array(32).fill(22));
  const otherHelper = fromX25519PrivateKey(new Uint8Array(32).fill(33));
  const offerUrl = '/api/operator-mcp/helpers/offer';
  const helpersUrl = '/api/operator-mcp/helpers';
  const pendingUrl = `${helpersUrl}/pending`;
  let app: NestFastifyApplication;
  let database: ReturnType<typeof createTestDatabase>;
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let settings: SettingsService;
  let clock: jest.SpiedFunction<typeof Date.now> | undefined;
  let bridgeAvailable: boolean;
  let pins: jest.SpiedFunction<typeof helperInstallPins.readHelperInstallPins>;

  beforeEach(async () => {
    database = createTestDatabase();
    bridgeAvailable = true;
    pins = jest.spyOn(helperInstallPins, 'readHelperInstallPins').mockReturnValue({
      version: '0.1.0',
      helperSha256: 'a'.repeat(64),
      installSha256: 'b'.repeat(64),
    });
    await startHome();
    await settings.updateOperatorMcpSettings((current) => ({ ...current, publicEnabled: true }));
  });

  async function startHome() {
    ({ app, sqlite } = await createApp(FixtureController, database));
    await app.init();
    settings = app.get(SettingsService);
    jest
      .spyOn(app.get(OperatorMcpTunnelStatus), 'getSealedHomeEndpoint')
      .mockImplementation(() => (bridgeAvailable ? endpoint : null));
  }

  afterEach(async () => {
    pins.mockRestore();
    clock?.mockRestore();
    clock = undefined;
    await app.close();
    sqlite.close();
  });

  async function mintOffer() {
    const response = await app.inject({ method: 'POST', url: offerUrl });
    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const data = response.json<{ offer: string; expiresAt: number; installBlock: string }>();
    expect(data.installBlock).toContain(data.offer);
    expect(data.installBlock).toContain('devchain-operator-helper-0.1.0.tgz');
    const offer = parseOperatorHelperOffer(data.offer);
    if (!offer) throw new Error('Expected a valid setup offer');
    return { offer, expiresAt: data.expiresAt };
  }

  function enrollment(
    offer: OperatorHelperOffer,
    peer = helper,
    secret = base64UrlToBytes(offer.secret),
  ) {
    return {
      ts: Date.now(),
      offerId: offer.offerId,
      label: 'Remote helper',
      mac: bytesToBase64Url(
        computePairingMac(
          secret,
          buildOperatorEnrollTranscript({
            homePublicKey: base64UrlToBytes(offer.homePublicKey),
            helperPublicKey: peer.publicKey,
            instanceId,
            offerId: offer.offerId,
          }),
        ),
      ),
    };
  }

  async function prepareExchange(
    op: OperatorSealedRequest['op'],
    payload: unknown,
    peer = helper,
    options: {
      helperKid?: string;
      target?: typeof operatorHomeKey;
      rid?: string;
      recipient?: string;
      receiverInstanceId?: string;
      fallback?: TunnelOperatorSealedRequestFrame['fallback'];
    } = {},
  ) {
    const {
      target = operatorHomeKey,
      helperKid = peer.kid,
      rid = generateOperatorRequestId(randomBytes),
      recipient = 'home',
      receiverInstanceId = instanceId,
      fallback,
    } = options;
    const key = deriveOperatorSharedKey(peer.privateKey, target.publicKey);
    const crypto = new CryptoEnvelopeService(
      {
        resolveSealKey: () => ({ kid: peer.kid, key }),
        getKeyById: (kid) => (kid === target.kid ? key : undefined),
      },
      randomBytes,
    );
    const route = { op, rid, recipient };
    const envelope = await crypto.seal(payload, operatorRequestContext(receiverInstanceId, route));
    const common = {
      v: 1,
      rid: route.rid,
      recipient: route.recipient,
      helperKid,
      envelope,
    } as const;
    const frame: OperatorSealedRequest =
      op === 'enroll'
        ? { ...common, op, helperPublicKey: bytesToBase64Url(peer.publicKey) }
        : { ...common, op };
    const request: TunnelOperatorSealedRequestFrame = {
      type: 'operator_sealed',
      v: 1,
      id: 'relay-id',
      clientIp: '203.0.113.2',
      frame,
      ...(fallback && { fallback }),
    };
    return {
      request,
      receiverInstanceId,
      open: (body: unknown, answerRid = rid) =>
        crypto.open(body, operatorAnswerContext(receiverInstanceId, { op, rid: answerRid })),
    };
  }

  async function exchange({
    request,
    open,
    receiverInstanceId,
  }: Awaited<ReturnType<typeof prepareExchange>>) {
    const response = await app
      .get(TunnelOperatorService)
      .handleSealed(request, receiverInstanceId, () => false, nothingHeld);
    expect(response).toMatchObject({ type: 'operator_sealed', v: 1, id: 'relay-id' });
    return {
      status: response.status,
      body: response.status === 200 ? await open(response.body) : response.body,
    };
  }

  async function send(...args: Parameters<typeof prepareExchange>) {
    return exchange(await prepareExchange(...args));
  }

  async function pending() {
    const response = await app.inject({ method: 'GET', url: pendingUrl });
    expect(response.statusCode).toBe(200);
    return response.json<
      Array<{ pendingId: string; kid: string; safetyCode: string; expiresAt: number }>
    >();
  }

  async function approvePeer(peer = helper) {
    const { offer } = await mintOffer();
    const result = await send('enroll', enrollment(offer, peer), peer);
    expect(result).toMatchObject({ body: { state: 'pending' } });
    const request = (await pending()).find(({ kid }) => kid === peer.kid);
    if (!request) throw new Error('Expected a pending approval for this helper');
    expect(
      (await app.inject({ method: 'POST', url: `${pendingUrl}/${request.pendingId}/approve` }))
        .statusCode,
    ).toBe(204);
  }

  function revokeFromPc({ kid, approvedAt }: OperatorHelperApproval) {
    const query = new URLSearchParams({ approvedAt });
    return app.inject({ method: 'DELETE', url: `${helpersUrl}/${kid}?${query}` });
  }

  describe('sealed mobile helper management', () => {
    type OperatorMobileMethod = Extract<MobileRpcMethod, `operator.${string}`>;
    const phone = fromX25519PrivateKey(new Uint8Array(32).fill(55));
    const pair = { kid: phone.kid, publicKeyB64: bytesToBase64(phone.publicKey) };
    const permissionUrl = `/api/e2ee/devices/${phone.kid}/helper-approval`;
    const alreadyAnswered = {
      ok: false,
      error: {
        message: 'This helper request is no longer pending.',
        data: { code: 'OPERATOR_HELPER_NOT_PENDING', details: { status: 409 } },
      },
    };

    // Both entry points must reach the same pending store through their real authorization paths.
    function connectPhone(trust: 'verified' | 'unverified' = 'verified') {
      const devices = app.get(E2eeDeviceStoreService);
      devices.add({ ...pair, trust });
      const keypair = app.get(E2eeKeypairService);
      const storage = new LocalStorageService(database.db);
      const workspaceMode = new WorkspaceModeCoordinatorService(storage);
      const access = new MobileRpcWorkspaceAccessService(
        storage,
        workspaceMode,
        app.get(PairedDeviceWorkspaceAccessService),
        keypair,
        {} as never,
        {} as never,
        devices,
      );
      const handler = new TunnelHandlerService(
        storage,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        devices,
        {} as never,
        {} as never,
        app.get(OperatorHelperService),
        access,
      );
      const crypto = new TunnelRpcCryptoService(keypair, devices);
      const sharedKey = deriveSharedKey(phone.privateKey, operatorHomeKey.publicKey);
      const phoneCrypto = new CryptoEnvelopeService(
        {
          resolveSealKey: () => ({ kid: phone.kid, key: sharedKey }),
          getKeyById: (kid) => (kid === operatorHomeKey.kid ? sharedKey : undefined),
        },
        randomBytes,
      );

      async function rpc<M extends OperatorMobileMethod>(
        method: M,
        params: MobileRpcParams<M>,
        sealed = true,
      ) {
        const context = { lane: 'rpc', instanceId, routeKey: method } as const;
        const response = await crypto.handle(
          {
            jsonrpc: '2.0',
            id: 'phone-request',
            method,
            params: sealed
              ? await phoneCrypto.seal(params as Record<string, unknown>, {
                  ...context,
                  direction: 'mobile-to-pc',
                })
              : params,
          },
          instanceId,
          (request, ctx) =>
            handler.handle({ ...request, params: request.params as Record<string, unknown> }, ctx),
        );
        if (response.error) return { ok: false, error: response.error } as const;
        return (await phoneCrypto.open(response.result, {
          ...context,
          direction: 'pc-to-mobile',
        })) as Exclude<SealedRpcResult, { ok: true }> | { ok: true; data: MobileRpcResult<M> };
      }

      return { devices, workspaceMode, rpc };
    }

    it('creates setup lines and manages pending and approved helpers from a verified phone', async () => {
      const { rpc } = connectPhone();
      const startRequest = async () => {
        const result = await rpc('operator.createHelperOffer', {});
        if (!result.ok) throw new Error('Expected a setup offer');
        expect(result.data.installBlock).toContain(result.data.offer);
        expect(result.data.expiresAt).toBeGreaterThan(Date.now());
        const offer = parseOperatorHelperOffer(result.data.offer);
        if (!offer) throw new Error('Expected a valid setup offer');
        expect(await send('enroll', enrollment(offer))).toMatchObject({
          body: { state: 'pending' },
        });
        const requests = await rpc('operator.listHelperRequests', {});
        if (!requests.ok) throw new Error('Expected a pending request');
        expect(requests.data).toEqual([expect.objectContaining({ kid: helper.kid })]);
        return requests.data[0].pendingId;
      };

      const oldId = await startRequest();
      expect(await rpc('operator.denyHelper', { pendingId: oldId })).toEqual({
        ok: true,
        data: { ok: true },
      });
      const pendingId = await startRequest();
      expect(pendingId).not.toBe(oldId);
      expect(await rpc('operator.approveHelper', { pendingId: oldId })).toMatchObject(
        alreadyAnswered,
      );
      expect(await rpc('operator.approveHelper', { pendingId })).toEqual({
        ok: true,
        data: { ok: true },
      });
      const helpers = await rpc('operator.listHelpers', {});
      if (!helpers.ok) throw new Error('Expected the approved helper');
      expect(helpers.data).toEqual([expect.objectContaining({ kid: helper.kid })]);
      expect(await mcpResult(mcpCall('tools/list'))).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'devchain_operations_read' }),
        ]),
      });
      const [{ kid, approvedAt }] = helpers.data;
      expect(await rpc('operator.revokeHelper', { kid, approvedAt })).toEqual({
        ok: true,
        data: { ok: true },
      });
      expect(await rpc('operator.listHelpers', {})).toEqual({ ok: true, data: [] });
    });

    it('refuses stale and repeated revocations from either client even if reapproved in the same millisecond', async () => {
      clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      const { rpc } = connectPhone();
      const readApproval = async () => {
        const result = await rpc('operator.listHelpers', {});
        if (!result.ok || result.data.length !== 1) throw new Error('Expected one approved helper');
        const [{ kid, approvedAt }] = result.data;
        return { kid, approvedAt };
      };
      const expectPcConflict = async (target: OperatorHelperApproval) => {
        const response = await revokeFromPc(target);
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'OPERATOR_HELPER_NOT_APPROVED' });
      };
      const expectPhoneConflict = async (target: OperatorHelperApproval) => {
        expect(await rpc('operator.revokeHelper', target)).toMatchObject({
          ok: false,
          error: { data: { code: 'OPERATOR_HELPER_NOT_APPROVED', details: { status: 409 } } },
        });
      };

      await approvePeer();
      const first = await readApproval();
      expect(
        (await app.inject({ method: 'DELETE', url: `${helpersUrl}/${first.kid}` })).statusCode,
      ).toBe(400);
      expect((await revokeFromPc(first)).statusCode).toBe(204);
      await expectPcConflict(first);

      await approvePeer();
      const latest = await readApproval();
      expect(latest).toEqual({
        kid: first.kid,
        approvedAt: new Date(Date.parse(first.approvedAt) + 1).toISOString(),
      });
      const unchanged = settings.getOperatorMcpSettings();
      await expectPcConflict(first);
      await expectPhoneConflict(first);
      expect(settings.getOperatorMcpSettings()).toEqual(unchanged);
      expect(await readApproval()).toEqual(latest);

      expect(await rpc('operator.revokeHelper', latest)).toEqual({ ok: true, data: { ok: true } });
      await expectPhoneConflict(latest);
      expect(await rpc('operator.listHelpers', {})).toEqual({ ok: true, data: [] });
    });

    it('requires sealed RPCs, phone verification, and the PC grant in multi-workspace mode', async () => {
      const { devices, workspaceMode, rpc } = connectPhone('unverified');
      const setPermission = (canApproveHelpers: boolean) =>
        app.inject({ method: 'PUT', url: permissionUrl, payload: { canApproveHelpers } });

      expect(await rpc('operator.listHelpers', {}, false)).toMatchObject({
        ok: false,
        error: { code: -32603, message: 'E2EE required' },
      });
      expect(await rpc('operator.listHelpers', {})).toMatchObject({
        ok: false,
        error: { data: { code: 'OPERATOR_HELPER_VERIFICATION_REQUIRED' } },
      });
      expect((await setPermission(true)).statusCode).toBe(403);

      devices.markVerified(phone.kid);
      await workspaceMode.create('Second workspace');
      const permissionRequired = {
        ok: false,
        error: { data: { code: 'OPERATOR_HELPER_PERMISSION_REQUIRED' } },
      };
      expect(await rpc('operator.listHelpers', {})).toMatchObject(permissionRequired);
      expect((await setPermission(true)).json()).toEqual({ canApproveHelpers: true });
      devices.reconcile(pair);
      expect(await rpc('operator.listHelpers', {})).toEqual({ ok: true, data: [] });
      expect((await setPermission(false)).json()).toEqual({ canApproveHelpers: false });
      expect(await rpc('operator.listHelpers', {})).toMatchObject(permissionRequired);

      expect((await setPermission(true)).statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'DELETE', url: `/api/e2ee/devices/${phone.kid}` })).json(),
      ).toMatchObject({ removed: true });
      devices.add({ ...pair, trust: 'verified' });
      expect(await rpc('operator.listHelpers', {})).toMatchObject(permissionRequired);
    });

    it('refuses the phone decision while the PC owns the request and its approval is still saving', async () => {
      const { rpc } = connectPhone();
      const { offer } = await mintOffer();
      await send('enroll', enrollment(offer));
      const [{ pendingId }] = await pending();
      let markSaving!: () => void;
      let finishSaving!: () => void;
      const saving = new Promise<void>((resolve) => {
        markSaving = resolve;
      });
      const allowSave = new Promise<void>((resolve) => {
        finishSaving = resolve;
      });
      const updateSettings = settings.updateOperatorMcpSettings.bind(settings);
      jest.spyOn(settings, 'updateOperatorMcpSettings').mockImplementationOnce(async (update) => {
        markSaving();
        await allowSave;
        return updateSettings(update);
      });
      const pc = app.inject({ method: 'POST', url: `${pendingUrl}/${pendingId}/approve` });
      try {
        await Promise.race([
          saving,
          pc.then((response) => {
            throw new Error(
              `PC approval finished before saving with status ${response.statusCode}`,
            );
          }),
        ]);
        expect(await rpc('operator.denyHelper', { pendingId })).toMatchObject(alreadyAnswered);
      } finally {
        finishSaving();
        expect((await pc).statusCode).toBe(204);
      }
      expect(
        (await app.inject({ method: 'POST', url: `${pendingUrl}/${pendingId}/deny` })).statusCode,
      ).toBe(409);
      expect(await pending()).toEqual([]);
    });
  });

  function mcpCall(
    method: string,
    params: Record<string, unknown> = {},
    protocol: 'legacy' | 'modern' = 'legacy',
    ts = Date.now(),
  ): OperatorCallPlaintext {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (protocol === 'modern') {
      headers['mcp-protocol-version'] = '2026-07-28';
      headers['mcp-method'] = method;
      if (typeof params.name === 'string') headers['mcp-name'] = params.name;
      params = {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'sealed-helper-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      };
    }
    return { ts, headers, body: { jsonrpc: '2.0', id: 1, method, params } };
  }

  function readMcpResult<T>(response: Awaited<ReturnType<typeof exchange>>): T {
    expect(response).toMatchObject({
      status: 200,
      body: {
        status: 200,
        headers: { 'content-type': expect.stringMatching(/^application\/json(?:;|$)/) },
        serverTime: expect.any(Number),
      },
    });
    const answer = response.body as OperatorCallAnswer;
    if (answer.body === null) throw new Error('Expected a JSON-RPC response');
    const rpc = JSON.parse(answer.body) as { jsonrpc: string; id: number; result: T };
    expect(rpc).toMatchObject({ jsonrpc: '2.0', id: 1 });
    return rpc.result;
  }

  async function mcpResult<T>(input: OperatorCallPlaintext, peer = helper): Promise<T> {
    return readMcpResult<T>(await send('call', input, peer));
  }

  function helperTool(
    name: string,
    args: Record<string, unknown>,
    protocol: 'legacy' | 'modern' = 'legacy',
    peer = helper,
  ): Promise<ToolResult> {
    return mcpResult(mcpCall('tools/call', { name, arguments: args }, protocol), peer);
  }

  describe('sealed fallback on a VM', () => {
    const vmKey = fromX25519PrivateKey(new Uint8Array(32).fill(44));
    const vmInstanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    const vm = { remoteId: '23b3fea4-e315-4368-8091-b8b5a16b3726', name: 'VM A' };
    const otherVm = { remoteId: 'e9887398-b9ca-481f-8f83-4525969d0ce5', name: 'VM B' };
    const version = 'a'.repeat(64);
    const helperIdentity = (peer: typeof helper) => ({
      kid: peer.kid,
      publicKey: bytesToBase64Url(peer.publicKey),
    });

    async function applyVmSettings(overrides: Partial<OperatorPublicSettings> = {}) {
      const snapshot: OperatorPublicSettings = {
        ...vm,
        publicEnabled: true,
        tokenAccessEnabled: false,
        version,
        linkHash: null,
        confirmDestructive: false,
        allowlist: [],
        approvedHelpers: [helperIdentity(helper)],
        ...overrides,
      };
      await settings.updateHostOperatorPublicSettings(() => ({
        revision: operatorPublicSettingsRevision(snapshot),
        settings: snapshot,
        lastConnection: null,
      }));
    }

    function installVmKey() {
      jest.spyOn(app.get(E2eeKeypairService), 'getCached').mockReturnValue(vmKey);
    }

    beforeEach(async () => {
      installVmKey();
      getRemoteProjectBinding.mockReset().mockResolvedValue(null);
      await settings.updateOperatorMcpSettings((current) => ({ ...current, publicEnabled: false }));
      await applyVmSettings();
    });

    function prepareVmExchange(
      op: OperatorSealedRequest['op'],
      input: unknown,
      peer = helper,
      recipient = vm.remoteId,
    ) {
      return prepareExchange(op, input, peer, {
        recipient,
        receiverInstanceId: vmInstanceId,
        target: vmKey,
        fallback: { version, peers: [vm, otherVm] },
      });
    }

    async function vmTool(name: string, args: Record<string, unknown>, peer = helper) {
      const response = await exchange(
        await prepareVmExchange(
          'call',
          mcpCall('tools/call', { name, arguments: args }, 'modern'),
          peer,
        ),
      );
      expect(response.body).not.toHaveProperty('dirVersion');
      return readMcpResult<ToolResult>(response);
    }

    it('passes the bridge peers to sealed calls while Token access is off', async () => {
      const args = { operation: 'fixtures.project', params: { projectId: 'project-1' } };
      const missingTarget = await vmTool('devchain_operations_read', args);
      expect(JSON.parse(missingTarget.content[0].text)).toMatchObject({
        code: 'TARGET_REQUIRED',
        details: { peers: [vm, otherVm] },
      });
      const result = await vmTool('devchain_operations_read', {
        ...args,
        target: { remoteId: vm.remoteId },
      });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ projectId: 'project-1' });
    });

    it('returns HOME_OFFLINE for a home-routed write', async () => {
      const previousWrites = writes;
      const result = await vmTool('devchain_operations_write', { operation: 'fixtures.save' });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        status: 503,
        code: 'HOME_OFFLINE',
      });
      expect(writes).toBe(previousWrites);
    });

    it('uses the snapshot confirmation setting when listing tools', async () => {
      const description = async () => {
        const response = await exchange(await prepareVmExchange('call', mcpCall('tools/list')));
        const { tools } = readMcpResult<{ tools: Tool[] }>(response);
        return tools.find(({ name }) => name === 'devchain_operations_destroy')?.description;
      };
      const withoutConfirmation = await description();
      expect(withoutConfirmation).toEqual(expect.any(String));
      expect(withoutConfirmation).not.toContain('ask the user to confirm');

      await applyVmSettings({ confirmDestructive: true });
      expect(await description()).toContain('ask the user to confirm');
    });

    it('prefixes a read result with the receiving VM ID and binds continuations to the helper', async () => {
      await applyVmSettings({
        approvedHelpers: [helperIdentity(helper), helperIdentity(otherHelper)],
      });
      const name = 'devchain_operations_read';
      const operation = 'fixtures.project';
      const first = await vmTool(name, {
        operation,
        params: { projectId: 'large-report' },
        target: { remoteId: vm.remoteId },
      });
      expect(first.isError).toBeUndefined();
      const [, trailer] = first.content[0].text.split('\n===== result part =====\n');
      const { resultId, nextOffset } = JSON.parse(trailer) as {
        resultId: string;
        nextOffset: number;
      };
      expect(readOperatorResultOwner(resultId)).toBe(vm.remoteId);

      const continuation = { operation, resultId, resultOffset: nextOffset };
      const other = await vmTool(name, continuation, otherHelper);
      expect(other.isError).toBe(true);
      expect(JSON.parse(other.content[0].text)).toMatchObject({ code: 'RESULT_EXPIRED' });
      const owner = await vmTool(name, continuation);
      expect(owner.isError).toBeUndefined();
      expect(owner.content[0].text).toContain(resultId);
    });

    it.each([
      ['helper approved only in local settings', 'call'],
      ['wrong version', 'call'],
      ['missing fallback', 'call'],
      ['wrong recipient', 'call'],
      ['public access off', 'call'],
      ['enrollment', 'enroll'],
      ['status', 'status'],
    ] as const)('refuses %s before replay admission or dispatch', async (reason, op) => {
      const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
      const localOnly = reason === 'helper approved only in local settings';
      if (localOnly) {
        const now = new Date().toISOString();
        await settings.updateOperatorMcpSettings((current) => ({
          ...current,
          approvedHelpers: [
            {
              ...helperIdentity(otherHelper),
              label: 'Locally approved helper',
              approvedAt: now,
              lastSeenAt: now,
            },
          ],
        }));
      }
      const frame = await prepareVmExchange(
        op,
        op === 'call' ? mcpCall('tools/list') : { ts: Date.now() },
        localOnly ? otherHelper : helper,
        reason === 'wrong recipient' ? otherVm.remoteId : vm.remoteId,
      );
      if (reason === 'wrong version') frame.request.fallback!.version = 'b'.repeat(64);
      if (reason === 'missing fallback') delete frame.request.fallback;
      if (reason === 'public access off') await applyVmSettings({ publicEnabled: false });

      expect(await exchange(frame)).toEqual({
        status: 404,
        body: localOnly ? { code: 'UNKNOWN_HELPER' } : null,
      });
      expect(handler).not.toHaveBeenCalled();
      expect(settings.getOperatorReplayCutoff()).toBe(0);
    });

    it.each([0, -60_000])(
      'refuses a replay after restart with a %i ms clock offset',
      async (offset) => {
        const time = Date.now();
        clock = jest.spyOn(Date, 'now').mockReturnValue(time);
        const ts = time - 60_000;
        const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
        const frame = await prepareVmExchange('call', mcpCall('tools/list', {}, 'legacy', ts));
        expect(await exchange(frame)).toMatchObject({
          status: 200,
          body: { status: 200, serverTime: time },
        });
        expect(await exchange(frame)).toEqual({
          status: 200,
          body: { code: 'REPLAY_REFUSED', serverTime: time },
        });
        expect(handler).toHaveBeenCalledTimes(1);
        expect(settings.getOperatorReplayCutoff()).toBe(ts);

        await app.close();
        clock.mockReturnValue(time + offset);
        await startHome();
        installVmKey();
        const restarted = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
        expect(await exchange(frame)).toEqual({
          status: 200,
          body: { code: 'RESTARTED', notBefore: ts, serverTime: time + offset },
        });
        expect(restarted).not.toHaveBeenCalled();
      },
    );

    it('rechecks the snapshot version after recording replay admission', async () => {
      const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
      const raiseCutoff = settings.raiseOperatorReplayCutoff.bind(settings);
      jest.spyOn(settings, 'raiseOperatorReplayCutoff').mockImplementationOnce(async (ts) => {
        await raiseCutoff(ts);
        await applyVmSettings({ version: 'b'.repeat(64), approvedHelpers: [] });
      });
      const frame = await prepareVmExchange('call', mcpCall('tools/list'));
      expect(await exchange(frame)).toEqual({ status: 404, body: null });
      expect(handler).not.toHaveBeenCalled();
    });
  });

  it('creates setup offers only from a local browser context with public access and a sealed bridge', async () => {
    expect(
      (await app.inject({ method: 'POST', url: offerUrl, remoteAddress: '203.0.113.3' }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: offerUrl,
          headers: { origin: 'https://other.invalid' },
        })
      ).statusCode,
    ).toBe(403);
    bridgeAvailable = false;
    expect((await app.inject({ method: 'POST', url: offerUrl })).statusCode).toBe(409);
    bridgeAvailable = true;
    await settings.updateOperatorMcpSettings((current) => ({ ...current, publicEnabled: false }));
    expect((await app.inject({ method: 'POST', url: offerUrl })).statusCode).toBe(409);
  });

  it('binds one pending approval to the offer and returns the same safety code on repeat enrollment', async () => {
    const listener = jest.fn();
    app.get(EventEmitter2).on('operator.helper.pending', listener);
    const readDirectory = jest.spyOn(app.get(OperatorPublicLinkService), 'readVmDirectory');
    const { offer } = await mintOffer();
    expect(offer).toMatchObject({
      ...endpoint,
      homePublicKey: bytesToBase64Url(operatorHomeKey.publicKey),
    });
    const input = enrollment(offer);
    const rid = generateOperatorRequestId(randomBytes);
    const state = {
      state: 'pending',
      safetyCode: deriveSafetyNumber(operatorHomeKey.publicKey, helper.publicKey),
    };
    expect(await send('enroll', input, helper, { rid })).toMatchObject({
      status: 200,
      body: { ...state, serverTime: expect.any(Number), directory: { dirVersion: 1, vms: [] } },
    });
    expect(readDirectory).toHaveBeenCalledTimes(1);
    expect(await send('enroll', input, helper, { rid })).toMatchObject({
      body: { code: 'REPLAY_REFUSED', serverTime: expect.any(Number) },
    });
    expect(await send('enroll', input)).toMatchObject({ status: 200, body: state });
    expect(await pending()).toEqual([
      expect.objectContaining({ kid: helper.kid, safetyCode: state.safetyCode }),
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(settings.getOperatorReplayCutoff()).toBe(input.ts);
    readDirectory.mockClear();
    expect(await send('status', { ts: Date.now() })).toMatchObject({
      body: { ...state, directory: { dirVersion: 1, vms: [] } },
    });
    expect(readDirectory).toHaveBeenCalledTimes(1);
    expect(await send('status', { ts: Date.now() }, otherHelper)).toEqual({
      status: 404,
      body: { code: 'UNKNOWN_HELPER' },
    });
  });

  it('seals a persisted VM directory and versions each change once', async () => {
    const storage = new LocalStorageService(database.db);
    const link = app.get(OperatorPublicLinkService);
    const remote = await storage.createRemote({
      name: 'VM',
      baseUrl: 'https://vm.example',
      kind: 'address',
      tlsCertificate: fixtureTls.cert,
    });
    const fingerprint = certificateFingerprint(fixtureTls.cert);
    const vmInstanceId = 'c347e143-abaf-4b13-bd33-fbc65649a0e3';
    const binding = { cloudInstanceId: vmInstanceId };
    const vmIdentity = (secretByte: number) => {
      const { publicKey, kid } = fromX25519PrivateKey(new Uint8Array(32).fill(secretByte));
      return { publicKey: bytesToBase64Url(publicKey), kid };
    };
    const initialKey = vmIdentity(44);
    const replacementKey = vmIdentity(55);
    const readStatus = () => send('status', { ts: Date.now() });
    const expectDirectory = async (
      result: ReturnType<typeof send>,
      dirVersion: number,
      vms: OperatorVmDirectory['vms'],
    ) => {
      const { status, body } = await result;
      expect(status).toBe(200);
      expect(body).toEqual(expect.objectContaining({ directory: { dirVersion, vms } }));
    };

    await link.confirmVmBinding(remote.id, fingerprint, binding, () => true);
    expect(await link.readVmDirectory()).toEqual({ dirVersion: 1, vms: [] });
    await link.confirmVmBinding(remote.id, fingerprint, { ...binding, ...initialKey }, () => true);
    const { offer } = await mintOffer();
    const originalVm = {
      remoteId: remote.id,
      name: remote.name,
      instanceId: vmInstanceId,
      ...initialKey,
    };
    await Promise.all([
      expectDirectory(send('enroll', enrollment(offer)), 2, [originalVm]),
      expect(link.readVmDirectory()).resolves.toEqual({ dirVersion: 2, vms: [originalVm] }),
    ]);
    await expectDirectory(readStatus(), 2, [originalVm]);

    await storage.updateRemoteName(remote.id, 'Renamed VM');
    const renamedVm = { ...originalVm, name: 'Renamed VM' };
    expect(await send('call', mcpCall('tools/list'))).toMatchObject({
      status: 200,
      body: { status: 200, dirVersion: 3 },
    });
    await expectDirectory(readStatus(), 3, [renamedVm]);

    await link.confirmVmBinding(
      remote.id,
      fingerprint,
      { ...binding, ...replacementKey },
      () => true,
    );
    const rekeyedVm = { ...renamedVm, ...replacementKey };
    await expectDirectory(readStatus(), 4, [rekeyedVm]);
    await approvePeer();
    await app.close();
    await startHome();
    clock = jest.spyOn(Date, 'now').mockReturnValue(settings.getOperatorReplayCutoff() + 1);
    await expectDirectory(readStatus(), 4, [rekeyedVm]);
    await storage.deleteRemote(remote.id);
    await expectDirectory(readStatus(), 5, []);
  });

  it.each(['wrong MAC', 'changed home key', 'mismatched helper key ID'] as const)(
    'refuses a %s before recording enrollment',
    async (problem) => {
      const { offer } = await mintOffer();
      const input =
        problem === 'wrong MAC' ? enrollment(offer, helper, new Uint8Array(32)) : enrollment(offer);
      const options =
        problem === 'changed home key'
          ? { target: otherHelper }
          : problem === 'mismatched helper key ID'
            ? { helperKid: otherHelper.kid }
            : {};
      const auth = await send('enroll', input, helper, options);
      expect(auth).toEqual({ status: problem === 'wrong MAC' ? 403 : 400, body: null });
      expect(await pending()).toEqual([]);
      expect(settings.getOperatorReplayCutoff()).toBe(0);
    },
  );

  it('refuses an expired offer and separately reports expired pending approval', async () => {
    clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { offer, expiresAt } = await mintOffer();
    expect(await send('enroll', enrollment(offer))).toMatchObject({ body: { state: 'pending' } });
    const [request] = await pending();
    clock.mockReturnValue(expiresAt);
    expect(await send('enroll', enrollment(offer, otherHelper), otherHelper)).toMatchObject({
      body: { code: 'OFFER_EXPIRED' },
    });
    expect(await pending()).toHaveLength(1);

    clock.mockReturnValue(request.expiresAt);
    expect(await pending()).toEqual([]);
    expect(await send('status', { ts: Date.now() })).toMatchObject({ body: { state: 'expired' } });
  });

  it('refuses a second helper using the same offer without creating a second approval', async () => {
    const { offer } = await mintOffer();
    expect(await send('enroll', enrollment(offer))).toMatchObject({ body: { state: 'pending' } });
    expect(await send('enroll', enrollment(offer, otherHelper), otherHelper)).toMatchObject({
      body: { code: 'OFFER_USED' },
    });
    expect(await pending()).toEqual([expect.objectContaining({ kid: helper.kid })]);
  });

  it('refuses enrollment when the replay cutoff cannot be stored', async () => {
    const { offer } = await mintOffer();
    const input = enrollment(offer);
    const rid = generateOperatorRequestId(randomBytes);
    sqlite.exec(`CREATE TRIGGER reject_operator_cutoff BEFORE INSERT ON settings
      WHEN NEW.key = 'operatorMcp.helperAdmittedHigh'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected replay cutoff'); END;`);

    expect(await send('enroll', input, helper, { rid })).toMatchObject({
      body: { code: 'CAPACITY' },
    });
    expect(await pending()).toEqual([]);
    expect(settings.getOperatorReplayCutoff()).toBe(0);

    sqlite.exec('DROP TRIGGER reject_operator_cutoff');
    expect(await send('enroll', input, helper, { rid })).toMatchObject({
      body: { code: 'REPLAY_REFUSED' },
    });
    expect(await send('enroll', input)).toMatchObject({ body: { state: 'pending' } });
  });

  it('commits only one of two decisions and reports approval, last seen, and revocation', async () => {
    const events = app.get(EventEmitter2);
    const resolved = jest.fn();
    const revoked = jest.fn();
    const publicChanged = jest.fn();
    events.on('operator.helper.resolved', resolved);
    events.on('operator.helper.revoked', revoked);
    events.on(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT, publicChanged);
    const initialVersion = operatorPublicSettingsVersion(settings.getOperatorMcpSettings(), []);
    const { offer } = await mintOffer();
    const time = Date.now();
    clock = jest.spyOn(Date, 'now').mockReturnValue(time);
    await send('enroll', enrollment(offer));
    const [{ pendingId }] = await pending();
    const approve = () => app.inject({ method: 'POST', url: `${pendingUrl}/${pendingId}/approve` });
    const answers = await Promise.all([approve(), approve()]);
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([204, 409]);
    expect(resolved).toHaveBeenCalledTimes(1);
    const approvedVersion = operatorPublicSettingsVersion(settings.getOperatorMcpSettings(), []);
    expect(approvedVersion).not.toBe(initialVersion);
    expect(publicChanged).toHaveBeenCalledTimes(1);
    expect(await pending()).toEqual([]);
    expect(await send('status', { ts: time })).toMatchObject({ body: { state: 'approved' } });

    clock.mockReturnValue(time + 59_999);
    await send('status', { ts: Date.now() });
    expect(settings.getOperatorMcpSettings().approvedHelpers[0].lastSeenAt).toBe(
      new Date(time).toISOString(),
    );
    clock.mockReturnValue(time + 60_000);
    await send('status', { ts: Date.now() });
    expect(settings.getOperatorMcpSettings().approvedHelpers[0].lastSeenAt).toBe(
      new Date(time + 60_000).toISOString(),
    );
    expect(operatorPublicSettingsVersion(settings.getOperatorMcpSettings(), [])).toBe(
      approvedVersion,
    );
    expect(publicChanged).toHaveBeenCalledTimes(1);

    await app.get(OperatorMcpAccessService).applyPublicLinkStop(new Date().toISOString());
    expect((await app.inject({ method: 'GET', url: helpersUrl })).json()).toEqual([
      expect.objectContaining({ kid: helper.kid }),
    ]);
    await app.get(OperatorMcpAccessService).updateConfig({ publicEnabled: true });
    expect(await send('status', { ts: Date.now() })).toMatchObject({ body: { state: 'approved' } });

    const beforeRevoke = operatorPublicSettingsVersion(settings.getOperatorMcpSettings(), []);
    publicChanged.mockClear();
    expect(
      (await revokeFromPc(settings.getOperatorMcpSettings().approvedHelpers[0])).statusCode,
    ).toBe(204);
    expect(await send('status', { ts: Date.now() })).toMatchObject({ body: { state: 'revoked' } });
    expect(settings.getOperatorMcpSettings().approvedHelpers).toEqual([]);
    expect(operatorPublicSettingsVersion(settings.getOperatorMcpSettings(), [])).not.toBe(
      beforeRevoke,
    );
    expect(publicChanged).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenCalledWith({ kid: helper.kid });
  });

  it('releases the approval claim when the settings transaction fails', async () => {
    const { offer } = await mintOffer();
    await send('enroll', enrollment(offer));
    const [{ pendingId }] = await pending();
    const approve = () => app.inject({ method: 'POST', url: `${pendingUrl}/${pendingId}/approve` });
    sqlite.exec(`CREATE TRIGGER reject_helper_approval BEFORE UPDATE ON settings
      WHEN NEW.key = 'operatorMcp' AND json_array_length(NEW.value, '$.approvedHelpers') > 0
      BEGIN SELECT RAISE(ABORT, 'fixture rejected helper approval'); END;`);

    expect((await approve()).statusCode).toBe(500);
    expect(await pending()).toEqual([expect.objectContaining({ pendingId })]);
    expect(settings.getOperatorMcpSettings().approvedHelpers).toEqual([]);

    sqlite.exec('DROP TRIGGER reject_helper_approval');
    expect((await approve()).statusCode).toBe(204);
    expect(await send('status', { ts: Date.now() })).toMatchObject({ body: { state: 'approved' } });
  });

  it('records a denial for repeat enrollment and sealed status', async () => {
    const { offer } = await mintOffer();
    await send('enroll', enrollment(offer));
    const [{ pendingId }] = await pending();
    expect(
      (await app.inject({ method: 'POST', url: `${pendingUrl}/${pendingId}/deny` })).statusCode,
    ).toBe(204);
    expect(await send('status', { ts: Date.now() })).toMatchObject({ body: { state: 'denied' } });
    expect(await send('enroll', enrollment(offer))).toMatchObject({ body: { state: 'denied' } });
    expect(await pending()).toEqual([]);
  });

  it.each(['legacy', 'modern'] as const)(
    'serves discovery, list, writes and paged reads over sealed %s MCP',
    async (protocol) => {
      await settings.updateOperatorMcpSettings((current) => ({
        ...current,
        tokenAccessEnabled: false,
        publicAllowlist: ['192.0.2.1'],
      }));
      await approvePeer();
      if (protocol === 'legacy') {
        const init = mcpCall('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'sealed-helper-test', version: '1' },
        });
        expect(await mcpResult(init)).toMatchObject({ protocolVersion: '2025-06-18' });
      } else {
        expect(await mcpResult(mcpCall('server/discover', {}, protocol))).toMatchObject({
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
        });
      }
      expect(await mcpResult(mcpCall('tools/list', {}, protocol))).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'devchain_operations_read' }),
        ]),
      });
      const discovery = await helperTool(
        'devchain_operations_find',
        { domain: 'fixtures' },
        protocol,
      );
      expect(discovery.isError).toBeUndefined();
      expect(discovery.content[0].text).toContain('fixtures.report');

      const previousWrites = writes;
      const write = await helperTool(
        'devchain_operations_write',
        { operation: 'fixtures.save' },
        protocol,
      );
      expect(write.isError).toBeUndefined();
      expect(writes).toBe(previousWrites + 1);

      const read = await helperTool(
        'devchain_operations_read',
        { operation: 'fixtures.report' },
        protocol,
      );
      const [, trailer] = read.content[0].text.split('\n===== result part =====\n');
      const { resultId, nextOffset } = JSON.parse(trailer) as {
        resultId: string;
        nextOffset: number;
      };
      expect(nextOffset).toBeGreaterThan(0);
      const continuation = await helperTool(
        'devchain_operations_read',
        {
          operation: 'fixtures.report',
          resultId,
          resultOffset: nextOffset,
        },
        protocol,
      );
      expect(continuation.isError).toBeUndefined();
      expect(continuation.content[0].text).toContain(resultId);
    },
  );

  it('lets a pending helper initialize, list, discover and notify without dispatching tools', async () => {
    const { offer } = await mintOffer();
    await send('enroll', enrollment(offer));
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    expect(
      await mcpResult(
        mcpCall('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'pending', version: '1' },
        }),
      ),
    ).toMatchObject({ protocolVersion: '2025-06-18' });
    expect(await mcpResult(mcpCall('tools/list'))).toMatchObject({ tools: expect.any(Array) });
    expect(await mcpResult(mcpCall('server/discover', {}, 'modern'))).toMatchObject({
      resultType: 'complete',
      instructions: briefingInstructions,
    });
    const notification = {
      ...mcpCall('notifications/initialized'),
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    };
    expect(await send('call', notification)).toMatchObject({ body: { status: 202, body: null } });
    expect(handler).toHaveBeenCalledTimes(4);
    handler.mockClear();

    const call = mcpCall('tools/call', {
      name: 'devchain_operations_read',
      arguments: { operation: 'fixtures.report' },
    });
    const toolNotification = { ...call, body: { jsonrpc: '2.0', method: 'tools/call' } };
    for (const input of [call, toolNotification, { ...call, body: [call.body] }]) {
      expect(await send('call', input)).toMatchObject({
        body: { code: 'HELPER_PENDING_APPROVAL', serverTime: expect.any(Number) },
      });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers an approved helper like a waiting one while the bridge has not accepted it', async () => {
    await approvePeer();
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    const call = mcpCall('tools/call', {
      name: 'devchain_operations_read',
      arguments: { operation: 'fixtures.report' },
    });
    const marked = async (input: object) => {
      const prepared = await prepareExchange('call', input);
      return exchange({
        ...prepared,
        request: { ...prepared.request, helperPending: true },
      });
    };
    expect(await marked(call)).toMatchObject({
      body: { code: 'HELPER_PENDING_APPROVAL', serverTime: expect.any(Number) },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await marked(mcpCall('tools/list'))).toMatchObject({ body: { status: 200 } });
    expect(await send('call', call)).toMatchObject({ body: { status: 200 } });
  });

  it('allows the local caller through the local-only gate and rejects the helper and token', async () => {
    await approvePeer();
    const toolName = 'devchain_operations_read';
    const input = mcpCall('tools/call', { name: toolName, arguments: operation });
    const helperResult = await helperTool(toolName, operation, 'modern');
    const access = app.get(OperatorMcpAccessService);
    const { token } = await access.replaceToken();
    await access.updateConfig({ remoteEnabled: true });
    const remote = await app.inject({
      url: '/operator-remote/mcp',
      method: 'POST',
      headers: { ...input.headers, authorization: `Bearer ${token}` },
      payload: JSON.stringify(input.body),
    });
    const local = await app.inject({
      url: '/operator/mcp',
      method: 'POST',
      headers: input.headers,
      payload: JSON.stringify(input.body),
    });
    for (const result of [helperResult, remote.json<{ result: ToolResult }>().result]) {
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'LOCAL_CALLER_REQUIRED' });
    }
    expect(local.json<{ result: ToolResult }>().result.isError).toBeUndefined();
  });

  it('updates activity for an approved helper after a sealed call', async () => {
    const time = Date.now();
    clock = jest.spyOn(Date, 'now').mockReturnValue(time);
    await approvePeer();
    clock.mockReturnValue(time + 60_000);

    expect(await mcpResult(mcpCall('tools/list'))).toMatchObject({ tools: expect.any(Array) });
    expect(settings.getOperatorMcpSettings().approvedHelpers).toEqual([
      expect.objectContaining({
        kid: helper.kid,
        lastSeenAt: new Date(time + 60_000).toISOString(),
      }),
    ]);
  });

  it('keeps continuation ownership with its helper across concurrent modern requests', async () => {
    await approvePeer();
    await approvePeer(otherHelper);
    const first = await helperTool(
      'devchain_operations_read',
      { operation: 'fixtures.report' },
      'modern',
    );
    const [, trailer] = first.content[0].text.split('\n===== result part =====\n');
    const { resultId, nextOffset } = JSON.parse(trailer) as {
      resultId: string;
      nextOffset: number;
    };
    const input = { operation: 'fixtures.report', resultId, resultOffset: nextOffset };
    const [other, owner] = await Promise.all([
      helperTool('devchain_operations_read', input, 'modern', otherHelper),
      helperTool('devchain_operations_read', input, 'modern', helper),
    ]);
    expect(other.isError).toBe(true);
    expect(JSON.parse(other.content[0].text)).toMatchObject({ code: 'RESULT_EXPIRED' });
    expect(owner.isError).toBeUndefined();
    expect(owner.content[0].text).toContain(resultId);
  });

  it('refuses old or future timestamps before calling the MCP handler', async () => {
    const time = Date.now();
    clock = jest.spyOn(Date, 'now').mockReturnValue(time);
    await approvePeer();
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    for (const ts of [time - 120_001, time + 5_001]) {
      expect(await send('call', mcpCall('tools/list', {}, 'legacy', ts))).toMatchObject({
        body: { code: 'CLOCK_SKEW', serverTime: time },
      });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([1_000, -60_000])(
    'refuses the same sealed call after a restart with a %i ms clock change',
    async (offset) => {
      const time = Date.now();
      clock = jest.spyOn(Date, 'now').mockReturnValue(time);
      await approvePeer();
      const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
      const ts = time + 5_000;
      const frame = await prepareExchange(
        'call',
        mcpCall(
          'tools/call',
          { name: 'devchain_operations_write', arguments: { operation: 'fixtures.save' } },
          'legacy',
          ts,
        ),
      );
      const previousWrites = writes;
      const response = await app
        .get(TunnelOperatorService)
        .handleSealed(frame.request, instanceId, () => false, nothingHeld);
      expect(response.status).toBe(200);
      expect(await frame.open(response.body)).toMatchObject({ status: 200 });
      await expect(
        frame.open(response.body, generateOperatorRequestId(randomBytes)),
      ).rejects.toBeInstanceOf(E2eeAuthenticationError);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(writes).toBe(previousWrites + 1);
      expect(await exchange(frame)).toMatchObject({
        body: { code: 'REPLAY_REFUSED', dirVersion: 1 },
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(settings.getOperatorReplayCutoff()).toBe(ts);

      await app.close();
      clock.mockReturnValue(time + offset);
      await startHome();
      const restartedHandler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
      if (offset < 0) {
        expect(await exchange(frame)).toMatchObject({
          body: { code: 'CLOCK_SKEW', serverTime: time + offset },
        });
        clock.mockReturnValue(time);
      }
      expect(await exchange(frame)).toMatchObject({ body: { code: 'RESTARTED', notBefore: ts } });
      expect(restartedHandler).not.toHaveBeenCalled();
      expect(writes).toBe(previousWrites + 1);
    },
  );

  it('refuses a call before invoking the handler if the durable cutoff write fails', async () => {
    const time = Date.now();
    clock = jest.spyOn(Date, 'now').mockReturnValue(time);
    await approvePeer();
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    sqlite.exec(`CREATE TRIGGER reject_call_cutoff BEFORE UPDATE ON settings
      WHEN NEW.key = 'operatorMcp.helperAdmittedHigh'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected replay cutoff'); END;`);
    const input = mcpCall('tools/list', {}, 'legacy', time + 1);
    expect(await send('call', input)).toMatchObject({ body: { code: 'CAPACITY' } });
    expect(settings.getOperatorReplayCutoff()).toBe(time);
    expect(handler).not.toHaveBeenCalled();
  });

  it('prepares the directory version before a sealed Home write can run', async () => {
    await approvePeer();
    const readDirectory = jest.spyOn(app.get(OperatorPublicLinkService), 'readVmDirectory');
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    const previousWrites = writes;
    const input = mcpCall('tools/call', {
      name: 'devchain_operations_write',
      arguments: { operation: 'fixtures.save' },
    });
    const directoryKey = 'operatorMcp.vmDirectoryVersion';
    writeSettingValue(sqlite, directoryKey, { dirVersion: 1, hash: '0'.repeat(64) });
    sqlite.exec(`CREATE TRIGGER reject_directory_update BEFORE UPDATE ON settings
      WHEN NEW.key = 'operatorMcp.vmDirectoryVersion'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected directory update'); END;`);
    try {
      expect(await send('call', input)).toEqual({ status: 500, body: null });
      expect(handler).not.toHaveBeenCalled();
      expect(writes).toBe(previousWrites);
    } finally {
      sqlite.exec('DROP TRIGGER reject_directory_update');
    }

    readDirectory.mockClear();
    expect(await send('call', input)).toMatchObject({
      status: 200,
      body: { status: 200, dirVersion: 2, body: expect.any(String) },
    });
    expect(readDirectory).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(readDirectory.mock.invocationCallOrder[0]).toBeLessThan(
      handler.mock.invocationCallOrder[0],
    );
    expect(writes).toBe(previousWrites + 1);
  });

  it('refuses unknown and revoked helpers with the same cleartext status', async () => {
    await approvePeer();
    expect(
      (await revokeFromPc(settings.getOperatorMcpSettings().approvedHelpers[0])).statusCode,
    ).toBe(204);
    const handler = jest.spyOn(app.get(OperatorMcpRequestHandler), 'handle');
    for (const peer of [helper, otherHelper]) {
      expect(await send('call', mcpCall('tools/list'), peer)).toEqual({
        status: 404,
        body: { code: 'UNKNOWN_HELPER' },
      });
    }
    expect(handler).not.toHaveBeenCalled();
  });
});
