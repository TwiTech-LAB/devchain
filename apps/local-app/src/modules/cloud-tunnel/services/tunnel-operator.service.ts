import { Injectable } from '@nestjs/common';
import {
  isOperatorForwardedAnswerHeader,
  type OperatorScopedRequest,
  type OperatorScopedAnswer,
  type OperatorPermissionPolicy,
  type OperatorVmPermission,
  TUNNEL_OPERATOR_SCOPED_ANSWER,
  operatorScopedOwner,
  matchesOperatorScopedRequest,
  OPERATOR_SCOPED_ANSWER_HEADERS,
  isRepeatSafeOperatorMessage,
  OPERATOR_READ_SCOPE,
  OperatorScopedAnswerSchema,
  OPERATOR_TOKEN_REFUSAL,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_FRAME_VERSION,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
  type TunnelOperatorAnswerFrame,
  type TunnelOperatorRequestFrame,
  type TunnelOperatorSealedAnswerFrame,
  type TunnelOperatorSealedRequestFrame,
} from '@devchain/shared';
import { createLogger } from '../../../common/logging/logger';
import { OperatorHelperService } from '../../operator-mcp/operator-helper.service';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import {
  buildForwardedOperatorRequest,
  OperatorMcpRequestHandler,
} from '../../operator-mcp/operator-mcp-request-handler';
import type { OperatorCaller, ScopedOperatorCaller } from '../../operator-mcp/operator-mcp.service';

const logger = createLogger('TunnelOperator');

export function operatorLinkNotFound(id: string): TunnelOperatorAnswerFrame {
  return {
    type: TUNNEL_OPERATOR_FRAME_TYPE,
    v: TUNNEL_OPERATOR_FRAME_VERSION,
    id,
    status: 404,
    headers: {},
    body: null,
  };
}

function ipNotAllowed(): Response {
  return Response.json(
    { statusCode: 403, code: 'OPERATOR_IP_NOT_ALLOWED', message: 'Client IP is not allowed.' },
    { status: 403 },
  );
}

@Injectable()
export class TunnelOperatorService {
  constructor(
    private readonly access: OperatorMcpAccessService,
    private readonly handler: OperatorMcpRequestHandler,
    private readonly helpers: OperatorHelperService,
  ) {}

  async handleScoped(
    frame: OperatorScopedRequest,
    current: () =>
      | { policy: OperatorPermissionPolicy | OperatorVmPermission; confirmDestructive: boolean }
      | undefined,
  ): Promise<OperatorScopedAnswer> {
    const answer = (result: OperatorScopedAnswer['result']): OperatorScopedAnswer => ({
      type: TUNNEL_OPERATOR_SCOPED_ANSWER,
      v: frame.v,
      id: frame.id,
      ...operatorScopedOwner(frame),
      result,
    });
    const mutation = frame.body.method === 'tools/call' && !isRepeatSafeOperatorMessage(frame.body);
    let dispatched = false;
    try {
      const currentAuthority: ScopedOperatorCaller['currentAuthority'] = () => {
        const snapshot = current();
        if (!snapshot || !matchesOperatorScopedRequest(frame, snapshot.policy, Date.now()))
          return null;
        const { policy } = snapshot;
        return {
          context: frame.context,
          owner:
            'instanceId' in policy
              ? {
                  kind: 'vm',
                  remoteId: policy.remoteId,
                  peerId: policy.instanceId,
                  projects: policy.projects,
                }
              : { kind: 'home' },
        };
      };
      if (frame.expiresAt <= Date.now()) return answer({ op: 'error', code: 'expired' });
      const authority = currentAuthority();
      if (!authority) return answer({ op: 'error', code: 'stale' });
      if (
        frame.context.permission === OPERATOR_READ_SCOPE &&
        !isRepeatSafeOperatorMessage(frame.body)
      )
        return answer({ op: 'error', code: 'forbidden' });
      const fallback = frame.fallback;
      if (fallback?.peerListOnly) return answer({ op: 'peers', peers: fallback.peers });
      const request = buildForwardedOperatorRequest(frame.headers, JSON.stringify(frame.body));
      const caller: ScopedOperatorCaller = {
        kind: 'oauth',
        authority,
        currentAuthority,
        ...(fallback && {
          fallback: {
            remoteId: fallback.proof.remoteId,
            peers: fallback.peers,
            confirmDestructive: current()?.confirmDestructive ?? true,
          },
        }),
      };
      dispatched = true;
      const { response, projectAccess } = await this.handler.handleScoped(
        request,
        frame.body,
        caller,
      );
      const body = response.body ? await response.text() : null;
      if (!currentAuthority())
        return answer({ op: 'error', code: mutation ? 'outcome_unknown' : 'stale' });
      const headers = Object.fromEntries(
        OPERATOR_SCOPED_ANSWER_HEADERS.flatMap((key) => {
          const value = response.headers.get(key);
          return value === null ? [] : [[key, value]];
        }),
      );
      return OperatorScopedAnswerSchema.parse(
        answer({ op: 'response', status: response.status, headers, body, projectAccess }),
      );
    } catch {
      return answer({
        op: 'error',
        code: dispatched && mutation ? 'outcome_unknown' : 'unavailable',
      });
    }
  }

  async handle(frame: TunnelOperatorRequestFrame): Promise<TunnelOperatorAnswerFrame> {
    const envelope = {
      type: TUNNEL_OPERATOR_FRAME_TYPE,
      v: TUNNEL_OPERATOR_FRAME_VERSION,
      id: frame.id,
    } as const;
    try {
      const response = await this.respond(frame);
      return {
        ...envelope,
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].filter(([name]) => isOperatorForwardedAnswerHeader(name)),
        ),
        body: response.body ? await response.text() : null,
      };
    } catch {
      logger.warn('Failed to handle public Operator MCP call');
      return {
        ...envelope,
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Internal server error' }),
      };
    }
  }

  async handleSealed(
    { id, frame, clientIp, fallback }: TunnelOperatorSealedRequestFrame,
    instanceId: string,
  ): Promise<TunnelOperatorSealedAnswerFrame> {
    const envelope = {
      type: TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
      v: TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
      id,
    } as const;
    try {
      return {
        ...envelope,
        ...(await this.helpers.handleSealed(frame, instanceId, clientIp, fallback)),
      };
    } catch {
      logger.warn('Failed to handle sealed operator helper request');
      return { ...envelope, status: 500, body: null };
    }
  }

  private async respond(frame: TunnelOperatorRequestFrame): Promise<Response> {
    let caller: OperatorCaller = { kind: 'token' };
    const { fallback, linkHash, clientIp } = frame;
    if (fallback !== undefined && (!fallback?.peerListOnly || this.access.isClaimed())) {
      if (fallback?.tokenChecked !== true) return new Response(null, { status: 404 });
      const admission = await this.access.checkPublicFallback({
        linkHash,
        clientIp,
        version: fallback.version,
      });
      if (admission.kind !== 'admitted') {
        return admission.kind === 'forbidden'
          ? ipNotAllowed()
          : new Response(null, { status: 404 });
      }
      const { remoteId, confirmDestructive } = admission.settings;
      caller = {
        kind: 'token',
        fallback: {
          remoteId,
          confirmDestructive,
          peers: fallback.peers,
          ...(fallback.peerListOnly && { peerListOnly: true }),
        },
      };
    } else {
      const authorization = Object.entries(frame.headers)
        .filter(([name]) => name.toLowerCase() === 'authorization')
        .map(([, value]) => value)
        .join(', ');
      const admission = await this.access.checkPublic({ linkHash, clientIp, authorization });
      if (admission === 'disabled') return new Response(null, { status: 404 });
      if (admission === 'forbidden') return ipNotAllowed();
      if (admission === 'unauthorized') {
        const { body, status, headers } = OPERATOR_TOKEN_REFUSAL;
        return Response.json(body, { status, headers });
      }
    }

    const request = buildForwardedOperatorRequest(
      frame.headers,
      caller.fallback?.peerListOnly ? undefined : JSON.stringify(frame.body),
    );
    return this.handler.handle(request, frame.body, caller);
  }
}
