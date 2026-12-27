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
  isOperatorRead,
  OperatorMcpRequestHandler,
} from '../../operator-mcp/operator-mcp-request-handler';
import type { OperatorCaller, ScopedOperatorCaller } from '../../operator-mcp/operator-mcp.service';
import { ACCESS_CHANGE_WAITS } from '../../operator-mcp/operator-mcp.error';
import type {
  OperatorHeldAccess,
  OperatorHeldReach,
} from '../../operator-mcp/operator-workspace-resources';
import { codeReadingFromWire } from '../../settings/operator-public-settings';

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

function changeWaits(): Response {
  const { status, code, message } = ACCESS_CHANGE_WAITS;
  return Response.json({ statusCode: status, code, message }, { status });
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
      | {
          policy: OperatorPermissionPolicy | OperatorVmPermission;
          held?: OperatorHeldReach;
          confirmDestructive: boolean;
          codeReadingEnabled: boolean;
        }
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
              : { kind: 'home', held: snapshot.held },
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
        expiresAt: frame.expiresAt,
        ...(fallback && {
          fallback: {
            remoteId: fallback.proof.remoteId,
            peers: fallback.peers,
            confirmDestructive: current()?.confirmDestructive ?? true,
            // Without pushed settings, code reading stays off.
            codeReadingEnabled: current()?.codeReadingEnabled ?? false,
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

  /**
   * `confirmed`: false while the link, token or address of this call is new and waits.
   * `held`: the same for a new VM and for code reading.
   * They have no default, so no new caller can forget what waits.
   */
  async handle(
    frame: TunnelOperatorRequestFrame,
    confirmed: () => boolean,
    held: () => OperatorHeldAccess,
  ): Promise<TunnelOperatorAnswerFrame> {
    const envelope = {
      type: TUNNEL_OPERATOR_FRAME_TYPE,
      v: TUNNEL_OPERATOR_FRAME_VERSION,
      id: frame.id,
    } as const;
    try {
      const response = await this.respond(frame, confirmed, held);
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

  /** `waits`: this PC knows no acceptance of the helper. The bridge can say the same in the frame. */
  async handleSealed(
    { id, frame, clientIp, fallback, helperPending }: TunnelOperatorSealedRequestFrame,
    instanceId: string,
    waits: () => boolean,
    held: () => OperatorHeldAccess,
  ): Promise<TunnelOperatorSealedAnswerFrame> {
    const envelope = {
      type: TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
      v: TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
      id,
    } as const;
    try {
      return {
        ...envelope,
        ...(await this.helpers.handleSealed(
          frame,
          instanceId,
          clientIp,
          () => helperPending === true || waits(),
          held,
          fallback,
        )),
      };
    } catch {
      logger.warn('Failed to handle sealed operator helper request');
      return { ...envelope, status: 500, body: null };
    }
  }

  private async respond(
    frame: TunnelOperatorRequestFrame,
    confirmed: () => boolean,
    held: () => OperatorHeldAccess,
  ): Promise<Response> {
    const { fallback, linkHash, clientIp } = frame;
    let caller: OperatorCaller;
    let isAdmitted: (() => boolean) | undefined;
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
          codeReadingEnabled: codeReadingFromWire(admission.settings),
          peers: fallback.peers,
          ...(fallback.peerListOnly && { peerListOnly: true }),
        },
      };
    } else {
      const authorization = Object.entries(frame.headers)
        .filter(([name]) => name.toLowerCase() === 'authorization')
        .map(([, value]) => value)
        .join(', ');
      const credentials = { linkHash, clientIp, authorization };
      const admission = await this.access.checkPublic(credentials);
      if (admission === 'disabled') return new Response(null, { status: 404 });
      if (admission === 'forbidden') return ipNotAllowed();
      if (admission === 'unauthorized') {
        const { body, status, headers } = OPERATOR_TOKEN_REFUSAL;
        return Response.json(body, { status, headers });
      }
      if (!confirmed()) return changeWaits();
      isAdmitted = () => this.access.admitsPublic(credentials) && confirmed();
      caller = { kind: 'token', held, isAdmitted };
    }

    const request = buildForwardedOperatorRequest(
      frame.headers,
      caller.fallback?.peerListOnly ? undefined : JSON.stringify(frame.body),
    );
    const response = await this.handler.handle(request, frame.body, caller);
    // A write already ran, so its caller must get the answer.
    if (isAdmitted && isOperatorRead(frame.body) && !isAdmitted())
      return new Response(null, { status: 404 });
    return response;
  }
}
