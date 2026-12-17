import type { OperatorWorkspaceDecision } from './operator-workspace-policy';
import type { OperatorProjectAccess } from './operator-scoped-caller';
import { denyWorkspace } from './operator-workspace-resources';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { formatOperatorResultId } from '@devchain/shared';
import { randomUUID } from 'node:crypto';
import {
  encodeOperatorResult,
  formatOperationPart,
  type OperationResultBytes,
} from './operator-mcp-results';
import { OperationError } from './operator-mcp.error';

export const OPERATOR_RESULT_STORE_BYTES = 64 * 1024 * 1024;
export const OPERATOR_RESULT_TTL_MS = 10 * 60 * 1000;

export type OperatorCallerKind = 'local' | 'token' | 'helper';

export type OperatorResultCaller =
  | { callerKind: Exclude<OperatorCallerKind, 'helper'>; helperKid?: never }
  | { callerKind: 'helper'; helperKid: string }
  | {
      callerKind: 'oauth';
      helperKid?: never;
      decision: OperatorWorkspaceDecision;
      projectAccess: OperatorProjectAccess;
      proxied: boolean;
    };

type ResultOwner = OperatorResultCaller & {
  operationId: string;
  fallbackRemoteId?: string;
};

type StoredResult = OperationResultBytes &
  ResultOwner & {
    resultId: string;
    /** Removes the entry at its deadline. A read moves the deadline with `refresh()`. */
    timer: NodeJS.Timeout;
  };

@Injectable()
export class OperatorResultStore implements OnModuleDestroy {
  private readonly entries = new Map<string, StoredResult>();
  private totalBytes = 0;

  save(owner: ResultOwner, text: string): CallToolResult {
    const totalBytes = Buffer.byteLength(text);
    if (totalBytes > OPERATOR_RESULT_STORE_BYTES) {
      throw new OperationError(413, 'RESULT_TOO_LARGE', 'Narrow the read and try again.', {
        totalBytes,
      });
    }

    // A Map iterates in insertion order, so the oldest entry goes first.
    for (const resultId of this.entries.keys()) {
      if (this.totalBytes + totalBytes <= OPERATOR_RESULT_STORE_BYTES) break;
      this.remove(resultId);
    }

    const result = encodeOperatorResult(text);
    const id = randomUUID();
    const resultId = owner.fallbackRemoteId
      ? formatOperatorResultId(owner.fallbackRemoteId, id)
      : id;
    const timer = setTimeout(() => this.remove(resultId), OPERATOR_RESULT_TTL_MS).unref();
    const entry = { ...owner, ...result, resultId, timer };
    this.entries.set(resultId, entry);
    this.totalBytes += entry.bytes.length;
    return formatOperationPart(entry, 0);
  }

  read(
    {
      resultId,
      operationId,
      callerKind,
      helperKid,
      fallbackRemoteId,
      offset,
    }: Exclude<ResultOwner, { callerKind: 'oauth' }> & { resultId: string; offset: number },
    authorize: () => void,
  ): CallToolResult {
    const entry = this.entries.get(resultId);
    if (
      !entry ||
      entry.operationId !== operationId ||
      entry.callerKind !== callerKind ||
      entry.helperKid !== helperKid ||
      entry.fallbackRemoteId !== fallbackRemoteId
    ) {
      throw new OperationError(410, 'RESULT_EXPIRED', 'Run the read again without a resultId.');
    }

    authorize();
    const part = formatOperationPart(entry, offset);
    entry.timer.refresh();
    return part;
  }

  async readScoped(
    resultId: string,
    operationId: string,
    offset: number,
    proxied: boolean,
    authorize: (
      decision: OperatorWorkspaceDecision,
      access: OperatorProjectAccess,
    ) => Promise<void>,
  ): Promise<CallToolResult> {
    const entry = this.entries.get(resultId);
    if (
      !entry ||
      entry.callerKind !== 'oauth' ||
      entry.operationId !== operationId ||
      entry.proxied !== proxied
    )
      denyWorkspace();
    await authorize(entry.decision, entry.projectAccess);
    if (this.entries.get(resultId) !== entry) denyWorkspace();
    const part = formatOperationPart(entry, offset);
    entry.timer.refresh();
    return part;
  }

  onModuleDestroy(): void {
    for (const resultId of this.entries.keys()) this.remove(resultId);
  }

  private remove(resultId: string): void {
    const entry = this.entries.get(resultId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(resultId);
    this.totalBytes -= entry.bytes.length;
  }
}
