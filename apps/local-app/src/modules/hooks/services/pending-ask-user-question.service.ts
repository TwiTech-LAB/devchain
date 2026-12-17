import type { EventPayload } from '../../events/catalog';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import type { NormalizedAskUserQuestion } from '../../events/catalog/claude.hooks.ask_user_question.pending';

const logger = createLogger('PendingAskUserQuestionService');

/**
 * A pending entry stays visible to the mobile poll for ~30min. Past that it is hidden from
 * {@link PendingAskUserQuestionService.getBySession} but stays in the store, so a turn held
 * open by a long wait still counts it ({@link PendingAskUserQuestionService.hasPendingQuestion}).
 */
export const PENDING_ASK_QUESTION_TTL_MS = 30 * 60 * 1000;

export const ASK_QUESTION_DISMISS_DELAY_MS = 120;

export interface PendingAskUserQuestionEntry {
  projectId: string;
  agentId: string | null;
  sessionId: string;
  claudeSessionId: string;
  toolUseId: string;
  questions: NormalizedAskUserQuestion[];
  createdAt: number;
  expiresAt: number;
  status: 'pending';
}

export type PendingAskUserQuestionItem = Pick<
  PendingAskUserQuestionEntry,
  'toolUseId' | 'questions' | 'createdAt' | 'expiresAt'
>;

export function toPendingAskUserQuestionItem({
  toolUseId,
  questions,
  createdAt,
  expiresAt,
}: PendingAskUserQuestionEntry): PendingAskUserQuestionItem {
  return { toolUseId, questions, createdAt, expiresAt };
}

export interface SetPendingAskUserQuestionInput {
  projectId: string;
  agentId: string | null;
  sessionId: string;
  claudeSessionId: string;
  toolUseId: string;
  questions: NormalizedAskUserQuestion[];
  /** Injectable clock for deterministic tests. Defaults to Date.now(). */
  now?: number;
}

/**
 * In-memory store of pending AskUserQuestion calls, keyed by session. NOT persisted: a restart kills the Claude session,
 * so a persisted row would be zombie state. Runtime cardinality is ≤1 per
 * session (the agent is blocked single-threaded while the picker is open).
 *
 * Entries are cleared on replacement, PostToolUse (terminal answer), when the session's turn ends
 * (`TerminalActivityService`, which also covers a lost PostToolUse), on delivered user
 * answers, and on `session.stopped` / `session.crashed`. Time never deletes an entry.
 */
@Injectable()
export class PendingAskUserQuestionService {
  private readonly entries = new Map<string, PendingAskUserQuestionEntry>();

  // Only one picker can be open in a session. Remember IDs, not the contents of
  // superseded or closed pickers, so a delayed hook cannot displace their successor.
  private readonly seen = new Map<string, Set<string>>();

  isCurrent(entry: PendingAskUserQuestionEntry): boolean {
    return this.entries.get(entry.sessionId) === entry && entry.expiresAt > Date.now();
  }

  find(sessionId: string, toolUseId: string): PendingAskUserQuestionEntry | undefined {
    const current = this.entries.get(sessionId);
    return current?.toolUseId === toolUseId ? current : undefined;
  }

  set(input: SetPendingAskUserQuestionInput): PendingAskUserQuestionEntry | undefined {
    // A redelivered hook must not renew an expired picker.
    const existing = this.find(input.sessionId, input.toolUseId);
    if (existing) return existing;
    const seen = this.seen.get(input.sessionId) ?? new Set<string>();
    if (seen.has(input.toolUseId)) return undefined;
    const now = input.now ?? Date.now();
    const entry: PendingAskUserQuestionEntry = {
      projectId: input.projectId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      claudeSessionId: input.claudeSessionId,
      toolUseId: input.toolUseId,
      questions: input.questions,
      createdAt: now,
      expiresAt: now + PENDING_ASK_QUESTION_TTL_MS,
      status: 'pending',
    };
    seen.add(entry.toolUseId);
    this.seen.set(entry.sessionId, seen);
    this.entries.set(entry.sessionId, entry);
    return entry;
  }

  getBySession(sessionId: string, now: number = Date.now()): PendingAskUserQuestionEntry[] {
    const entry = this.entries.get(sessionId);
    return entry && entry.expiresAt > now ? [entry] : [];
  }

  /** The provider still waits after mobile details expire. */
  hasPendingQuestion(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  oldestPendingAgeMs(sessionIds: ReadonlySet<string>, now: number): number | null {
    if (sessionIds.size === 0) return null;

    let oldest: number | null = null;
    for (const entry of this.entries.values()) {
      if (sessionIds.has(entry.sessionId) && (oldest === null || entry.createdAt < oldest)) {
        oldest = entry.createdAt;
      }
    }
    return oldest === null ? null : Math.max(0, now - oldest);
  }

  clearByToolUseId(sessionId: string, toolUseId: string): boolean {
    return !!this.find(sessionId, toolUseId) && this.entries.delete(sessionId);
  }

  clearBySession(
    sessionId: string,
    reason: 'turn-ended' | 'session-ended' = 'session-ended',
  ): number {
    if (reason === 'session-ended') this.seen.delete(sessionId);
    return this.entries.delete(sessionId) ? 1 : 0;
  }

  /** Test/observability helper — total stored entries, expired ones included. */
  size(): number {
    return this.entries.size;
  }

  @OnCatalogEvent('session.stopped', { async: true })
  onSessionStopped(payload: EventPayload<'session.stopped'>): void {
    const cleared = this.clearBySession(payload.sessionId);
    if (cleared > 0) {
      logger.info(
        { sessionId: payload.sessionId, cleared },
        'Cleared pending AskUserQuestion entries on session stop',
      );
    }
  }

  @OnCatalogEvent('session.crashed', { async: true })
  onSessionCrashed(payload: EventPayload<'session.crashed'>): void {
    const cleared = this.clearBySession(payload.sessionId);
    if (cleared > 0) {
      logger.info(
        { sessionId: payload.sessionId, cleared },
        'Cleared pending AskUserQuestion entries on session crash',
      );
    }
  }
}
