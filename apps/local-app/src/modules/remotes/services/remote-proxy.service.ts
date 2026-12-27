import {
  SCOPED_OPERATOR_HEADER,
  SCOPED_OPERATOR_PATH,
  trustedOperatorRoute,
} from './operator-proxy-context';
import { RemoteApiKeyService, remoteAuthorization } from '../auth/remote-api-key.service';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyHttpProxy = require('@fastify/http-proxy');
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { createLogger } from '../../../common/logging/logger';
import { getAppVersion } from '../../../common/app-version';
import { hasWaitPermit } from '../../../common/http/operator-request';
import { NotFoundError } from '../../../common/errors/error-types';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import { HOST_API_KEY_REJECTED } from '../host-api-key';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import { REMOTE_TLS_CERTIFICATE_MISSING, requireRemoteCertificate } from '../transport/remote-tls';
import {
  originKeyOfUrl,
  pinnedUndiciConnector,
  pinnedWsConnection,
} from '../transport/remote-proxy-tls';

const logger = createLogger('RemoteProxyService');

export const REMOTE_PROXY_PATH_PREFIX = '/r/';
/**
 * The operator MCP sets this header on a call that it sends through the proxy. The receiving
 * instance checks the route against it. The proxy sends such a call once.
 */
export const OPERATOR_ROUTE_HEADER = 'x-devchain-operator-route';
/**
 * Carries a wait permit to the VM. The proxy removes it from every incoming request and sets it
 * only for a request that the dispatcher marked. The VM accepts it only with its host API key.
 */
export const OPERATOR_WAIT_HEADER = 'x-devchain-operator-wait';
const PROXY_PREFIX = '/r/:remoteId';
/** The route templates that the proxy plugin registers for `PROXY_PREFIX`. */
export const REMOTE_PROXY_ROUTE_TEMPLATES: ReadonlySet<string> = new Set([
  PROXY_PREFIX,
  `${PROXY_PREFIX}/`,
  `${PROXY_PREFIX}/*`,
]);
const REQUEST_UPSTREAM_KEY = '__remoteProxyUpstream';
const REQUEST_API_KEY = Symbol('remoteApiKey');
const REQUEST_OPERATOR = Symbol('scopedOperator');
// Only reached if the preHandler did not resolve an upstream; nothing listens there.
const UNRESOLVED_UPSTREAM = 'http://127.0.0.1:65535';

const TRUSTED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  SCOPED_OPERATOR_HEADER,
  OPERATOR_WAIT_HEADER,
]);

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

// @fastify/reply-from 9.8.0 declares `getDefaultDelay` with no parameters, but it needs these four.
type DefaultRetryDelay = (
  request: unknown,
  response: unknown,
  error: unknown,
  attempt: number,
) => number | null;

type RequestWithProxyContext = FastifyRequest & {
  raw: FastifyRequest['raw'] & {
    [REQUEST_UPSTREAM_KEY]?: string;
    [REQUEST_API_KEY]?: string | null;
    [REQUEST_OPERATOR]?: string;
  };
};

@Injectable()
export class RemoteProxyService implements OnModuleInit {
  private registered = false;
  /**
   * The certificate of each VM origin, refreshed from the remote row on every
   * proxied request before it connects. The connectors read it at connect time.
   */
  private readonly certificates = new Map<string, string>();
  private readonly certificateOf = (origin: string): string | null =>
    this.certificates.get(origin) ?? null;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    @Inject(REMOTE_HEALTH_PORT) private readonly remoteHealth: RemoteHealthPort,
    private readonly apiKeys: RemoteApiKeyService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.registered) {
      return;
    }

    const adapter = this.adapterHost.httpAdapter;
    if (!adapter || adapter.getType() !== 'fastify') {
      return;
    }

    const fastify = adapter.getInstance<FastifyInstance>();
    const server = fastify.server;
    const upgradeListenersBefore = new Set(server.listeners('upgrade'));

    await fastify.register(async (scope) => {
      // Bodies are forwarded as raw streams so every content type passes through
      // unchanged; the app-wide JSON parser must not run for proxied routes.
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));

      // @ts-expect-error — wsClientOptions.rewriteRequestHeaders is a valid runtime
      // option in @fastify/http-proxy but is missing from the declared ws ClientOptions.
      await scope.register(fastifyHttpProxy, {
        upstream: '',
        prefix: PROXY_PREFIX,
        rewritePrefix: '/',
        websocket: true,
        // A connect function replaces reply-from's TLS defaults, which trust any certificate.
        undici: { connect: pinnedUndiciConnector(this.certificateOf) },
        // A preValidation hook stops the plugin from adding its own content-type
        // parsers, which would collide with the ones registered above.
        preValidation: async () => undefined,
        preHandler: async (request: FastifyRequest, reply: FastifyReply) =>
          this.resolveUpstream(request as RequestWithProxyContext, reply),
        replyOptions: {
          rewriteRequestHeaders: (request, headers) =>
            this.authorizedHeaders(request as RequestWithProxyContext, headers),
          getUpstream: (request: FastifyRequest) =>
            (request as RequestWithProxyContext).raw[REQUEST_UPSTREAM_KEY] ?? UNRESOLVED_UPSTREAM,
          // reply-from repeats a GET that the VM answers with 503. An operator call runs once,
          // so its caller gets the VM's own answer.
          retryDelay: ({ req, res, err, attempt, getDefaultDelay }) =>
            req.headers[OPERATOR_ROUTE_HEADER] === undefined &&
            req.headers[SCOPED_OPERATOR_HEADER] === undefined
              ? (getDefaultDelay as DefaultRetryDelay)(req, res, err, attempt)
              : null,
        },
        wsClientOptions: {
          createConnection: pinnedWsConnection(this.certificateOf),
          rewriteRequestHeaders: (headers: Record<string, unknown>, request: FastifyRequest) =>
            this.authorizedHeaders(
              request as RequestWithProxyContext,
              request.headers.cookie ? { ...headers, cookie: request.headers.cookie } : headers,
            ),
        },
      });
    });

    // The plugin adds a blanket 'upgrade' listener that routes every WebSocket
    // upgrade through Fastify; for /socket.io that ends in a 404 that destroys the
    // socket before Socket.IO sees it. Restrict the new listener(s) to /r/ paths.
    const proxyUpgradeListeners = (server.listeners('upgrade') as UpgradeListener[]).filter(
      (listener) => !upgradeListenersBefore.has(listener),
    );
    for (const listener of proxyUpgradeListeners) {
      server.removeListener('upgrade', listener);
      server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (req.url?.startsWith(REMOTE_PROXY_PATH_PREFIX)) {
          listener(req, socket, head);
        }
      });
    }

    this.registered = true;
    logger.info({ prefix: PROXY_PREFIX }, 'Remote proxy registered');
  }

  private authorizedHeaders<T>(
    request: RequestWithProxyContext,
    headers: Record<string, T>,
  ): Record<string, T | string> {
    const clean = Object.fromEntries(
      Object.entries(headers).filter(([name]) => !TRUSTED_HEADERS.has(name.toLowerCase())),
    );
    const peer = request.raw[REQUEST_OPERATOR];
    return {
      ...clean,
      ...remoteAuthorization(request.raw[REQUEST_API_KEY]),
      ...(peer && { [SCOPED_OPERATOR_HEADER]: peer }),
      ...(hasWaitPermit(request) && { [OPERATOR_WAIT_HEADER]: '1' }),
    };
  }

  private async resolveUpstream(
    request: RequestWithProxyContext,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> {
    const params = request.params as { remoteId?: unknown } | undefined;
    const remoteId = typeof params?.remoteId === 'string' ? params.remoteId : '';

    let remote;
    try {
      remote = await this.storage.getRemote(remoteId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return reply.code(404).send({ statusCode: 404, message: 'Remote not found', remoteId });
      }
      throw error;
    }

    const health = this.remoteHealth.getState(remote.id);
    if (!remote.baseUrl) {
      return reply.code(503).send({
        statusCode: 503,
        message: `Remote "${remote.name}" is provisioning`,
        remoteId,
        remoteName: remote.name,
      });
    }
    if (health.apiKeyRejected) {
      return reply.code(401).send({
        statusCode: 401,
        code: HOST_API_KEY_REJECTED,
        message: `API key rejected by "${remote.name}". Use Enter API key in Remote VMs.`,
        remoteId,
        remoteName: remote.name,
      });
    }
    if (!health.online) {
      return reply.code(503).send({
        statusCode: 503,
        message: health.apiKeyUnreadable
          ? `DevChain cannot open the stored API key of "${remote.name}". Use Enter API key in Remote VMs.`
          : `Remote "${remote.name}" is offline`,
        remoteId,
        remoteName: remote.name,
      });
    }
    if (!health.versionMatches) {
      const homeVersion = getAppVersion();
      return reply.code(409).send({
        statusCode: 409,
        message: `Remote "${remote.name}" needs update: home ${homeVersion}, remote ${health.version ?? 'unknown'}`,
        remoteId,
        remoteName: remote.name,
        homeVersion,
        remoteVersion: health.version,
      });
    }

    // The health poll fails without a certificate too; this covers one cleared since the last poll.
    let certificate: string;
    try {
      certificate = requireRemoteCertificate(remote);
    } catch (error) {
      return reply.code(409).send({
        statusCode: 409,
        code: REMOTE_TLS_CERTIFICATE_MISSING,
        message: (error as Error).message,
        remoteId,
        remoteName: remote.name,
      });
    }
    this.certificates.set(originKeyOfUrl(remote.baseUrl), certificate);
    request.raw[REQUEST_UPSTREAM_KEY] = remote.baseUrl;
    request.raw[REQUEST_API_KEY] = await this.apiKeys.get(remote.id);
    const route = trustedOperatorRoute.getStore();
    if (route) {
      if (
        !request.raw[REQUEST_API_KEY] ||
        request.method !== 'POST' ||
        route.remoteId !== remoteId ||
        route.peerId !== remote.tlsFingerprint ||
        request.url !==
          REMOTE_PROXY_PATH_PREFIX + encodeURIComponent(remoteId) + SCOPED_OPERATOR_PATH
      ) {
        return reply.code(403).send({ code: 'OPERATOR_ACCESS_DENIED' });
      }
      // Only a trusted internal injection can replace the JSON body.
      const current = this.remoteHealth.getState(remote.id);
      request.body = route.verify(
        current.online &&
          current.versionMatches &&
          !current.apiKeyRejected &&
          current.operatorRoutineAnswers === true,
      );
      request.raw[REQUEST_OPERATOR] = route.peerId;
    }
  }
}
