import { AsyncLocalStorage } from 'node:async_hooks';
import { ApiExcluded } from '../../../common/http/api-contract';
import { Controller, All, Param, Req, Res } from '@nestjs/common';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest, Server, type Tool } from '@modelcontextprotocol/server';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { McpService } from '../services/mcp.service';
import { privateToolPayload } from '../services/utils/redact';
import { formatToolResultText } from '../services/utils/tool-result-text';
import { createLogger } from '../../../common/logging/logger';
import { TRACK_MCP_SESSION_HEADER } from '../../../common/track-mcp';
import type { TrackMcpBinding } from '../dtos/mcp.dto';
import { filterHiddenTools } from '../constants';
import { allMetadata } from '../tool-descriptors';

const logger = createLogger('McpSdkController');

// The 2025-era versions that a legacy `initialize` negotiates: the list of SDK 1.20.1, so the
// move to SDK v2 does not change a client's handshake. An offer outside the list (OpenCode
// offers 2025-11-25) gets the first entry. The 2026-07-28 handler adds its own revision.
const LEGACY_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

@ApiExcluded({ reason: 'machine', note: 'Serves the session MCP on its modern transport.' })
@Controller('mcp')
export class McpSdkController {
  private readonly modernBinding = new AsyncLocalStorage<TrackMcpBinding | null>();
  private readonly handleModernRequest = toNodeHandler(
    createMcpHandler(
      () => {
        const binding = this.modernBinding.getStore();
        if (binding === undefined) throw new Error('Missing MCP request context.');
        return this.createServer(binding);
      },
      { legacy: 'reject', responseMode: 'json' },
    ),
  );

  constructor(private readonly mcpService: McpService) {}

  private createServer(binding: TrackMcpBinding | null): Server {
    const server = new Server(
      {
        name: 'devchain-mcp',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
          resources: {},
        },
        supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
      },
    );

    server.setRequestHandler('tools/list', () => {
      logger.info('tools/list request');
      return { tools: this.getToolDefinitions() };
    });

    server.setRequestHandler('tools/call', async (request) => {
      const { name, arguments: args } = request.params;
      logger.info({ tool: name }, 'tools/call request');

      const result = await this.mcpService.handleToolCall(name, args ?? {}, binding ?? undefined);

      if (!result.success) {
        const error = result.error ?? {
          code: 'UNKNOWN_ERROR',
          message: 'Tool call failed for an unknown reason.',
        };

        const data = error.data as
          | { issues?: Array<{ path?: unknown[]; message?: string }>; suggestions?: string[] }
          | undefined;
        const issues = Array.isArray(data?.issues) ? (data.issues ?? []) : [];
        const suggestions = Array.isArray(data?.suggestions) ? data.suggestions : [];

        const issueLines = issues
          .map((issue) => {
            if (!issue) return '';
            const path = Array.isArray(issue.path) ? issue.path.join('.') : '';
            const message = issue.message ?? 'Invalid input';
            return path ? `${path}: ${message}` : message;
          })
          .filter((line) => typeof line === 'string' && line.trim().length > 0);

        const summary =
          issueLines.length > 0 ? issueLines.join(', ') : (error.message ?? 'Tool call failed');

        const suggestionText = suggestions.length > 0 ? ` ${suggestions.join(' ')}` : '';

        const textMessage = error.code
          ? `${error.code}: ${summary}${suggestionText}`
          : `${summary}${suggestionText}`;

        logger.error(
          privateToolPayload(name)
            ? { tool: name, code: error.code }
            : { tool: name, error, textMessage },
          'Tool call failed - returning isError result',
        );

        // Return isError result so Claude Code CLI can surface it to the model
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: textMessage,
            },
            {
              type: 'text' as const,
              text: JSON.stringify(error, null, 2),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: formatToolResultText(result.data),
          },
        ],
      };
    });

    server.setRequestHandler('resources/list', () => {
      logger.info('resources/list request');
      return {
        resources: [],
      };
    });

    return server;
  }

  private getToolDefinitions(): Tool[] {
    return filterHiddenTools(
      allMetadata.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema: inputSchema as Tool['inputSchema'],
      })),
    );
  }

  @All()
  async handleRequest(@Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    return this.serve(request, reply, null);
  }

  @All('track/:trackId')
  async handleTrackRequest(
    @Param('trackId') trackId: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.serve(request, reply, {
      trackId,
      sessionId: request.headers[TRACK_MCP_SESSION_HEADER],
    });
  }

  private async serve(
    request: FastifyRequest,
    reply: FastifyReply,
    binding: TrackMcpBinding | null,
  ): Promise<void> {
    const sessionId = request.headers['mcp-session-id'];
    logger.info({ method: request.method, url: request.url, sessionId }, 'MCP SDK request');

    const webRequest = await toWebRequest(request.raw, request.body);
    if (!(await isLegacyRequest(webRequest, request.body))) {
      reply.hijack();
      await this.modernBinding.run(binding, () =>
        this.handleModernRequest(request.raw, reply.raw, request.body),
      );
      return;
    }

    // The SDK handler's JSON response mode only applies to the 2026 revision.
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = this.createServer(binding);
    reply.raw.once('close', () => {
      void server.close().catch((error: unknown) => logger.error({ error }, 'MCP close failed'));
    });
    await server.connect(transport);
    reply.hijack();
    await transport.handleRequest(request.raw, reply.raw, request.body);
  }
}
