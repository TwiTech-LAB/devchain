import { Injectable } from '@nestjs/common';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AsyncLocalStorage } from 'node:async_hooks';
import { stringify } from 'node:querystring';
import { API_ROUTE_DECLARATION, type ApiRouteDeclaration } from '../../common/http/api-contract';
import {
  type OperatorRequestCaller,
  grantWaitPermit,
  markOperatorRequest,
  operatorExecution,
  isOperatorRequest,
} from '../../common/http/operator-request';
import { HostApiKeyService } from '../remotes/host/host-api-key.service';
import {
  OPERATOR_ROUTE_HEADER,
  OPERATOR_WAIT_HEADER,
  REMOTE_PROXY_PATH_PREFIX,
  REMOTE_PROXY_ROUTE_TEMPLATES,
} from '../remotes/services/remote-proxy.service';
import { PATH_PARAMETER, type OperationRouteIdentity } from './operation-catalog';
import type { OperationCallArgs } from './operator-mcp.tools';
import type { OperatorDestination } from './operator-target-resolver';

const OPERATION_ID = Symbol('operator-operation-id');
type OperatorRouteConfig = { [OPERATION_ID]?: string };

interface DispatchCheck {
  operation: OperationRouteIdentity;
  destination: OperatorDestination;
  identity: string;
  waitPermit: boolean;
  caller: OperatorRequestCaller;
}

@Injectable()
export class OperatorHttpDispatcher {
  private readonly routeCheck = new AsyncLocalStorage<DispatchCheck>();
  private readonly checkedProxyRequests = new WeakSet<FastifyRequest>();
  private fastify?: FastifyInstance;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly reflector: Reflector,
    private readonly hostKeys: HostApiKeyService,
  ) {}

  registerRouteGuard(): void {
    const adapter = this.adapterHost.httpAdapter;
    if (this.fastify || adapter?.getType() !== 'fastify') return;

    const fastify = adapter.getInstance<FastifyInstance>();
    // Nest copies method metadata onto the callback passed to Fastify.
    fastify.addHook('onRoute', (route) => {
      const declaration = this.reflector.get<ApiRouteDeclaration | undefined>(
        API_ROUTE_DECLARATION,
        route.handler,
      );
      if (declaration?.classification === 'contract') {
        route.config = { ...route.config, [OPERATION_ID]: declaration.contract.id };
      }
    });
    fastify.addHook('onRequest', (request, reply, done) => {
      const expected = this.routeCheck.getStore();
      if (!expected) {
        done();
        return;
      }

      if (expected.destination.kind === 'remote') {
        const { url } = request.routeOptions;
        const params = request.params as { remoteId?: string } | undefined;
        if (
          url === undefined ||
          !REMOTE_PROXY_ROUTE_TEMPLATES.has(url) ||
          request.method !== expected.operation.method ||
          params?.remoteId !== expected.destination.remoteId ||
          request.headers[OPERATOR_ROUTE_HEADER] !== expected.identity
        ) {
          this.routeCheck.exit(() => replyRouteMismatch(reply));
          return;
        }
        this.checkedProxyRequests.add(request);
      } else if (matchedRouteIdentity(request) !== expected.identity) {
        this.routeCheck.exit(() => replyRouteMismatch(reply));
        return;
      } else {
        markOperatorRequest(request, expected.caller);
      }
      if (expected.waitPermit) grantWaitPermit(request);
      // Requests started inside the REST handler have their own routing context.
      this.routeCheck.exit(done);
    });
    fastify.addHook('preParsing', (request, reply, payload, done) => {
      const expected = request.headers[OPERATOR_ROUTE_HEADER];
      if (expected !== undefined && !this.checkedProxyRequests.has(request)) {
        // The proxy forwards the constraint after authenticating the VM connection.
        // A receiving instance checks it after its own onRequest admission hooks.
        delete request.headers[OPERATOR_ROUTE_HEADER];
        if (typeof expected !== 'string' || matchedRouteIdentity(request) !== expected) {
          replyRouteMismatch(reply);
          return;
        }
        markOperatorRequest(request, { kind: 'proxy' });
        // Any admitted caller can send these headers. Only home also has the host API key.
        if (
          request.headers[OPERATOR_WAIT_HEADER] !== undefined &&
          this.hostKeys.allows(request.raw, 'http', true) === null
        ) {
          grantWaitPermit(request);
        }
      }
      done(null, payload);
    });
    fastify.addHook('preHandler', async (request, reply) => {
      if (!isOperatorRequest(request)) return;
      const scope = operatorExecution();
      if (!scope) return;
      try {
        await scope.beforeDispatch();
      } catch {
        return reply.code(403).send({ code: 'OPERATOR_ACCESS_DENIED' });
      }
    });
    this.fastify = fastify;
  }

  async dispatch(
    operation: OperationRouteIdentity,
    input: OperationCallArgs,
    destination: OperatorDestination,
    waitPermit = false,
    caller: OperatorRequestCaller = { kind: 'proxy' },
  ): Promise<{ status: number; data: unknown }> {
    const fastify = this.fastify;
    if (!fastify) throw new Error('Operator route guard is unavailable.');
    if (
      Object.keys(input.headers ?? {}).some((name) => name.toLowerCase() === OPERATOR_ROUTE_HEADER)
    ) {
      return {
        status: 400,
        data: {
          code: 'VALIDATION_ERROR',
          message: 'The request includes a reserved transport header.',
        },
      };
    }

    const path = operation.path.replace(PATH_PARAMETER, (_, name: string) =>
      encodeURIComponent(input.params?.[name] ?? ''),
    );
    const identity = routeIdentity(operation);
    const url =
      destination.kind === 'remote'
        ? `${REMOTE_PROXY_PATH_PREFIX}${encodeURIComponent(destination.remoteId)}${path}`
        : path;
    const payload = JSON.stringify(input.body);
    await fastify.ready();
    // Await the injection inside the context because Fastify can return a lazy thenable.
    const response = await this.routeCheck.run(
      { operation, destination, identity, waitPermit, caller },
      async () =>
        await fastify.inject({
          method: operation.method,
          url,
          query: stringify(input.query ?? {}),
          headers: {
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            ...input.headers,
            ...(destination.kind === 'remote' ? { [OPERATOR_ROUTE_HEADER]: identity } : {}),
          },
          payload,
        }),
    );

    const status = response.statusCode;
    if (status >= 200 && status < 300 && response.body === '') {
      return { status, data: { ok: true } };
    }

    try {
      return { status, data: response.json<unknown>() };
    } catch {
      // Some HTTP errors have no JSON body. Preserve their status for the caller.
      return { status, data: undefined };
    }
  }
}

function routeIdentity(route: { id: string; method: string; path: string }): string {
  return Buffer.from(JSON.stringify([route.id, route.method, route.path])).toString('base64url');
}

function matchedRouteIdentity(request: FastifyRequest): string | undefined {
  const { config, url } = request.routeOptions;
  const id = (config as OperatorRouteConfig | undefined)?.[OPERATION_ID];
  return id === undefined || url === undefined
    ? undefined
    : routeIdentity({ id, method: request.method, path: url });
}

function replyRouteMismatch(reply: FastifyReply): void {
  reply.code(409).send({
    code: 'OPERATOR_ROUTE_MISMATCH',
    message: 'The request did not match the selected operator route.',
  });
}
