import { ForbiddenException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { getEnvConfig } from '../config/env.config';
import { isLoopbackHost, normalizeHost } from '../config/integration-admission';
import { guardBrowserRequest } from './browser-request-guard';

/**
 * When DevChain binds only to a NIC, a process on this machine connects from the
 * socket's own local address. Trust the socket addresses, never forwarded headers.
 */
export function isLocalPeer(socket: { remoteAddress?: string; localAddress?: string }): boolean {
  const remote = socket.remoteAddress;
  if (!remote) return false;
  if (isLoopbackHost(remote)) return true;
  return socket.localAddress !== undefined && unmapped(remote) === unmapped(socket.localAddress);
}

function unmapped(address: string): string {
  return normalizeHost(address).replace(/^::ffff:(?=\d{1,3}(?:\.\d{1,3}){3}$)/, '');
}

export function browserRefusal(request: FastifyRequest) {
  const { ALLOWED_HOSTS, HOST } = getEnvConfig();
  return guardBrowserRequest(request.headers, request.url, request.method, [
    ...ALLOWED_HOSTS,
    HOST,
  ]);
}

export function localPeerRefusal(request: FastifyRequest) {
  return isLocalPeer(request.raw.socket) ? browserRefusal(request) : 'nonlocal';
}

export function assertLocalPeer(
  request: FastifyRequest,
  message = 'This operation requires a caller on this machine.',
): void {
  if (!isLocalPeer(request.raw.socket)) throw new ForbiddenException(message);
  const refusal = browserRefusal(request);
  if (refusal) throw new ForbiddenException(refusal);
}
