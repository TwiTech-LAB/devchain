import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ForbiddenError } from '../../common/errors/error-types';
import { isLocalPeer } from '../../common/http/local-peer';

/** Admits only processes on this machine; a valid host API key does not widen it. */
@Injectable()
export class VaultLocalPeerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (isLocalPeer(request.raw.socket)) return true;
    throw new ForbiddenError('Vault values are available only to processes on this machine.', {
      code: 'VAULT_PEER_REFUSED',
    });
  }
}
