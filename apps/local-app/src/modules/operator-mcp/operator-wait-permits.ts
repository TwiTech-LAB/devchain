import { Injectable } from '@nestjs/common';
import { MAX_WAIT_MS } from '../projects/services/project-changes-wait.service';
import type { OperationCallArgs } from './operator-mcp.tools';

const WAITING_OPERATION = 'projects.get-changes';
/** The bridge admits 8 operator calls of an instance at a time. Waits may hold this many. */
export const MAX_RELAYED_WAITS = 3;
/** An OAuth answer must be released before the authority of its call ends. */
const AUTHORITY_MARGIN_MS = 5_000;
const MIN_AUTHORITY_MS = 2_000;

interface WaitingCaller {
  kind: string;
  /** Only for OAuth. */
  expiresAt?: number;
  waitPermit?: boolean;
}

export interface OperatorWait {
  /** The call may hold its request open at the owner of the project. */
  granted: boolean;
  /** A refused call keeps its `waitMs`, so that the owner reports the refusal. */
  input: OperationCallArgs;
  /** Call it exactly once, when the operator call ends. */
  release(): void;
}

/** Decides at the instance that receives an operator call whether that call may wait. */
@Injectable()
export class OperatorWaitPermits {
  private held = 0;

  /** The calls that hold a relay slot of this instance for a wait. */
  get inUse(): number {
    return this.held;
  }

  /** `proxied`: home received the call, and it decided and counts there. */
  admit(
    operationId: string,
    input: OperationCallArgs,
    caller: WaitingCaller,
    proxied: boolean,
  ): OperatorWait {
    const decide = (granted: boolean, admitted = input, release = () => {}) => ({
      granted,
      input: admitted,
      release,
    });
    const asked = operationId === WAITING_OPERATION ? Number(input.query?.waitMs ?? 0) : 0;
    if (asked <= 0) return decide(false);
    if (proxied) return decide(caller.waitPermit === true);

    const waitMs = Math.min(asked, longestWait(caller));
    if (waitMs <= 0) return decide(false);
    const admitted = { ...input, query: { ...input.query, waitMs } };
    // A caller on this machine holds no relay slot. The limit of the owner bounds it.
    if (caller.kind === 'local') return decide(true, admitted);
    if (this.held >= MAX_RELAYED_WAITS) return decide(false);
    this.held++;
    return decide(true, admitted, () => {
      this.held--;
    });
  }
}

function longestWait({ kind, expiresAt }: WaitingCaller): number {
  if (kind !== 'oauth') return MAX_WAIT_MS;
  const left = (expiresAt ?? 0) - Date.now() - AUTHORITY_MARGIN_MS;
  return left < MIN_AUTHORITY_MS ? 0 : Math.min(left, MAX_WAIT_MS);
}
