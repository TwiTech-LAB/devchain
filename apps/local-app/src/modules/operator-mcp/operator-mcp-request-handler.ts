import {
  currentOperatorAuthority,
  operatorBriefing,
  type OperatorProjectAccess,
  type ScopedOperatorCaller,
} from './operator-scoped-caller';
import {
  OPERATOR_READ_SCOPE,
  isOperatorForwardedRequestHeader,
  isRepeatSafeOperatorMessage,
  redactOperatorCall,
} from '@devchain/shared';
import {
  createMcpHandler,
  isLegacyRequest,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { Injectable } from '@nestjs/common';
import { addAbortListener } from 'node:events';
import { createLogger } from '../../common/logging/logger';
import { OperatorMcpAccessService } from './operator-mcp-access.service';
import { OperatorMcpService, type OperatorCaller } from './operator-mcp.service';
import { getOperatorTools } from './operator-mcp.tools';

const logger = createLogger('OperatorMcpRequestHandler');

/** Build the local MCP request from forwarded headers, without the caller's authorization. */
export function buildForwardedOperatorRequest(
  forwardedHeaders: Record<string, string>,
  body: string | undefined,
): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(forwardedHeaders)) {
    if (isOperatorForwardedRequestHeader(name) && name.toLowerCase() !== 'authorization') {
      headers.append(name, value);
    }
  }
  return new Request('http://127.0.0.1/operator-remote/mcp', { method: 'POST', headers, body });
}

/** Nothing in this message, or in this batch of an old client, changes data. */
export function isOperatorRead(body: unknown): boolean {
  return Array.isArray(body)
    ? body.every(isRepeatSafeOperatorMessage)
    : isRepeatSafeOperatorMessage(body);
}

@Injectable()
export class OperatorMcpRequestHandler {
  private readonly requestCallers = new WeakMap<Request, OperatorCaller>();
  private readonly modernHandlers = {
    local: this.createModernHandler({ kind: 'local' }),
    token: this.createModernHandler({ kind: 'token' }),
  };
  private readonly scopedModernHandler = createMcpHandler(
    ({ requestInfo }) => {
      const caller = requestInfo && this.requestCallers.get(requestInfo);
      if (!caller) throw new Error('Operator request is missing its caller context.');
      return this.createServer(caller);
    },
    { legacy: 'reject', responseMode: 'json' },
  );

  constructor(
    private readonly service: OperatorMcpService,
    private readonly access: OperatorMcpAccessService,
  ) {}

  async handleScoped(request: Request, parsedBody: unknown, caller: ScopedOperatorCaller) {
    currentOperatorAuthority(caller);
    let uncertain = false;
    let projectAccess: OperatorProjectAccess = { targetProjectIds: [], returnedProjectIds: [] };
    const response = await this.handle(request, parsedBody, {
      ...caller,
      reportUnknownOutcome: () => {
        uncertain = true;
      },
      reportAccess: (access) => {
        projectAccess = access;
      },
    });
    currentOperatorAuthority(caller);
    if (uncertain) throw new Error('Operator write outcome unknown');
    return { response, projectAccess };
  }

  async handle(request: Request, parsedBody: unknown, caller: OperatorCaller): Promise<Response> {
    if (caller.fallback?.peerListOnly) {
      // The bridge removes modern MCP metadata along with the tool arguments.
      const call = redactOperatorCall(parsedBody);
      if (!call) return new Response(null, { status: 404 });
      const result = await this.service.callTool(call.params.name, undefined, caller);
      return Response.json({ jsonrpc: call.jsonrpc, id: call.id, result });
    }

    if (!(await isLegacyRequest(request, parsedBody))) {
      if (caller.kind === 'helper' || caller.kind === 'oauth' || caller.held || caller.fallback) {
        this.requestCallers.set(request, caller);
        try {
          return await this.scopedModernHandler.fetch(request, { parsedBody });
        } finally {
          this.requestCallers.delete(request);
        }
      }
      return this.modernHandlers[caller.kind].fetch(request, { parsedBody });
    }

    return this.handleLegacy(request, parsedBody, this.createServer(caller));
  }

  private async handleLegacy(
    request: Request,
    parsedBody: unknown,
    server: Server,
  ): Promise<Response> {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    let abortListener: ReturnType<typeof addAbortListener> | undefined;
    try {
      await server.connect(transport);
      request.signal.throwIfAborted();
      // The legacy JSON transport can keep waiting for a tool after the HTTP peer disconnects.
      const aborted = new Promise<never>((_, reject) => {
        abortListener = addAbortListener(request.signal, () => reject(request.signal.reason));
      });
      return await Promise.race([transport.handleRequest(request, { parsedBody }), aborted]);
    } finally {
      abortListener?.[Symbol.dispose]();
      await server.close().catch(() => logger.warn('Operator MCP server close failed'));
    }
  }

  private createServer(caller: OperatorCaller): Server {
    const instructions = Object.values(operatorBriefing(caller)).join('\n\n');
    const server = new Server(
      { name: 'devchain-operator-mcp', version: '0.1.0' },
      { capabilities: { tools: {} }, instructions },
    );
    server.setRequestHandler('tools/list', () => ({
      tools: getOperatorTools(
        caller.fallback?.confirmDestructive ?? this.access.shouldConfirmDestructive(),
        caller.kind === 'oauth' && caller.authority.context.permission === OPERATOR_READ_SCOPE,
      ),
    }));
    server.setRequestHandler('tools/call', (request) => {
      const { name, arguments: args } = request.params;
      return this.service.callTool(name, args ?? {}, caller);
    });
    return server;
  }

  private createModernHandler(caller: OperatorCaller) {
    return createMcpHandler(() => this.createServer(caller), {
      legacy: 'reject',
      responseMode: 'json',
    });
  }
}
