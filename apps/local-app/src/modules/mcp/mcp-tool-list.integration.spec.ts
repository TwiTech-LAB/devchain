import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { trackMcpPath } from '../../common/track-mcp';
import type { SessionsService } from '../sessions/services/sessions.service';
import { STORAGE_SERVICE, type StorageService } from '../storage/interfaces/storage.interface';
import { filterHiddenTools } from './constants';
import { McpHttpController } from './controllers/mcp-http.controller';
import { McpSdkController } from './controllers/mcp-sdk.controller';
import { McpService } from './services/mcp.service';
import { McpToolBindingRegistry } from './services/mcp-tool-binding.registry';
import { createMcpToolBindingRegistryFixture } from './services/testing/mcp-tool-binding-registry.fixture';
import { allMetadata } from './tool-descriptors';
import { worktreeMetadata } from './tool-descriptors/worktree.metadata';

// Fastify injection exercises the real transports and tool validation without a database or live Git.
describe('MCP transport contracts', () => {
  let app: NestFastifyApplication;
  const trackUrl = trackMcpPath('ea16eed6-0ffd-400b-a09c-b5cda44be857');

  beforeAll(async () => {
    const storage = {} as StorageService;
    const sessionsService: Pick<SessionsService, 'listActiveSessions'> = {
      listActiveSessions: async () => [],
    };
    const module = await Test.createTestingModule({
      controllers: [McpHttpController, McpSdkController],
      providers: [
        McpService,
        { provide: STORAGE_SERVICE, useValue: storage },
        {
          provide: McpToolBindingRegistry,
          useFactory: () =>
            createMcpToolBindingRegistryFixture(storage, {
              sessionsService: sessionsService as SessionsService,
            }),
        },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('advertises all five worktree tools through /mcp/rpc', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp/rpc',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      result: { tools: Array<{ name: string; inputSchema: unknown }> };
    }>();
    const tools = body.result.tools.filter((tool) => tool.name.startsWith('devchain_worktrees_'));
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      worktreeMetadata.map((tool) => tool.name).sort(),
    );
    for (const tool of tools)
      expect(tool.inputSchema).toMatchObject({ additionalProperties: false });
  });

  it('serves the legacy /mcp handshake, discovery and tool calls as JSON', async () => {
    async function post<Result>(
      id: number,
      method: string,
      params?: object,
      url = '/mcp',
    ): Promise<Result> {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id, method, params },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
      const body = response.json<{ jsonrpc: string; id: number; result: Result }>();
      expect(body).toEqual({ jsonrpc: '2.0', id, result: expect.any(Object) });
      return body.result;
    }

    const initialize = (protocolVersion: string, url?: string) =>
      post(
        1,
        'initialize',
        {
          protocolVersion,
          clientInfo: { name: 'devchain-mcp-test', version: '0.1.0' },
          capabilities: {},
        },
        url,
      );
    const initializeResult = (protocolVersion: string) => ({
      protocolVersion,
      serverInfo: { name: 'devchain-mcp', version: '0.1.0' },
      capabilities: { tools: {}, resources: {} },
    });

    expect(await initialize('2024-11-05')).toEqual(initializeResult('2024-11-05'));
    expect(await initialize('2024-11-05', trackUrl)).toEqual(initializeResult('2024-11-05'));
    // OpenCode offers 2025-11-25, which the pinned legacy list does not serve.
    expect(await initialize('2025-11-25')).toEqual(initializeResult('2025-06-18'));

    const tools = await post(2, 'tools/list');
    expect(await post(2, 'tools/list', {}, trackUrl)).toEqual(tools);
    expect(tools).toEqual({
      tools: filterHiddenTools(
        allMetadata.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      ),
    });
    expect(await post(3, 'tools/call', { name: 'devchain_list_sessions' })).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ sessions: [] }, null, 2) }],
    });

    const errorResult = await post<{ isError: boolean; content: Array<{ text: string }> }>(
      4,
      'tools/call',
      { name: 'devchain_create_epic', arguments: { sessionId: 'deadbeef', title: '' } },
    );
    expect(errorResult).toEqual({
      isError: true,
      content: [
        { type: 'text', text: expect.stringMatching(/^VALIDATION_ERROR: title: /) },
        { type: 'text', text: expect.any(String) },
      ],
    });
    expect(JSON.parse(errorResult.content[1].text)).toMatchObject({
      code: 'VALIDATION_ERROR',
      data: { issues: [{ path: ['title'] }] },
    });
    expect(await post(5, 'resources/list')).toEqual({ resources: [] });
  });

  it.each(['/mcp', trackUrl])(
    'serves 2026-07-28 discovery at %s without a launch ID',
    async (url) => {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'server/discover',
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'devchain-mcp-test', version: '0.1.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
      expect(response.json()).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
          _meta: {
            'io.modelcontextprotocol/serverInfo': { name: 'devchain-mcp', version: '0.1.0' },
          },
        },
      });
    },
  );
});

describe('MCP tool result layout through /mcp', () => {
  let app: NestFastifyApplication;
  const sop = `# SOP\n${'Step text. '.repeat(300)}\n## Last section\nQuote me.`;

  beforeAll(async () => {
    const registry = {
      resolve: () => ({
        paramsSchema: null,
        invoke: async () => ({
          success: true,
          data: { agent: { name: 'Coder', profile: { instructionsResolved: { contentMd: sop } } } },
        }),
      }),
    };
    const module = await Test.createTestingModule({
      controllers: [McpSdkController],
      providers: [
        McpService,
        { provide: STORAGE_SERVICE, useValue: {} },
        { provide: McpToolBindingRegistry, useValue: registry },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns a long field as a section with real line breaks', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'devchain_get_agent_by_name', arguments: {} },
      },
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const path = 'agent.profile.instructionsResolved.contentMd';

    expect(body.result.content).toHaveLength(1);
    expect(body.result.content[0].text).toBe(
      [
        JSON.stringify(
          {
            agent: {
              name: 'Coder',
              profile: {
                instructionsResolved: {
                  contentMd: `[moved: full text in section «${path}» below]`,
                },
              },
            },
          },
          null,
          2,
        ),
        `===== ${path} =====`,
        sop,
        `===== end ${path} =====`,
      ].join('\n'),
    );
  });
});
