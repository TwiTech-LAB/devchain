import { Injectable } from '@nestjs/common';
import type { EpicCreatedEventPayload } from '../../events/catalog/epic.created';
import type { EpicDeletedEventPayload } from '../../events/catalog/epic.deleted';
import type { EpicUpdatedEventPayload } from '../../events/catalog/epic.updated';
import type { EpicCommentCreatedEventPayload } from '../../events/catalog/epic.comment.created';
import type { SessionCrashedEventPayload } from '../../events/catalog/session.crashed';
import type { SessionStoppedEventPayload } from '../../events/catalog/session.stopped';
import type { ClaudeHooksAskUserQuestionPendingEventPayload } from '../../events/catalog/claude.hooks.ask_user_question.pending';
import type { VaultRequestPendingEventPayload } from '../../events/catalog/vault.request.pending';

export interface IngestPayload {
  source: 'workflow';
  sourceEventId: string;
  sourceEventType: string;
  forwardingUserId: string;
  recipientMode: 'self';
  /** Reserved; intentionally unused. */
  recipientHints: never[];
  /**
   * Event-time recipient routing kids (deduplicated) for targeted notifications.
   * Absent means account-wide delivery. Later grant changes never rewrite enqueued targets.
   */
  recipientDeviceKids?: string[];
  occurredAt: string;
  payload: Record<string, unknown>;
  projectId: string | null;
  orgId: null;
}

type AllowlistedEvent =
  | { name: 'epic.created'; payload: EpicCreatedEventPayload }
  | { name: 'epic.updated'; payload: EpicUpdatedEventPayload }
  | { name: 'epic.deleted'; payload: EpicDeletedEventPayload }
  | { name: 'epic.comment.created'; payload: EpicCommentCreatedEventPayload }
  | { name: 'session.crashed'; payload: SessionCrashedEventPayload }
  | { name: 'session.stopped'; payload: SessionStoppedEventPayload }
  | {
      name: 'claude.hooks.ask_user_question.pending';
      payload: Pick<
        ClaudeHooksAskUserQuestionPendingEventPayload,
        'projectId' | 'agentId' | 'sessionId' | 'toolUseId' | 'createdAt'
      > & { claudeSessionId?: string };
    }
  | { name: 'vault.request.pending'; payload: VaultRequestPendingEventPayload };

/** Caller-supplied context that isn't on the event payload itself. */
export interface MapToIngestOptions {
  /** Bridge instance id from the tunnel `ready` frame. */
  instanceId?: string | null;
  /** Session events only: scope resolved from the session row. */
  projectId?: string;
  trackId?: string | null;
}

@Injectable()
export class EventMapperService {
  mapToGenericAskUserQuestionNotice(
    sourceEventId: string,
    forwardingUserId: string,
    createdAt = Date.now(),
  ): IngestPayload {
    return this.accountLevelNotice(
      sourceEventId,
      forwardingUserId,
      'claude.hooks.ask_user_question.pending',
      { accountLevel: true },
      createdAt,
    );
  }

  /** Account-level Vault request notice for multi-workspace mode: no project, no ids. */
  mapToGenericVaultRequestNotice(sourceEventId: string, forwardingUserId: string): IngestPayload {
    return this.accountLevelNotice(sourceEventId, forwardingUserId, 'vault.request.pending', {
      accountLevel: true,
    });
  }

  mapToOperatorHelperNotice(
    sourceEventId: string,
    forwardingUserId: string,
    instanceId: string | null,
    recipientDeviceKids: string[],
  ): IngestPayload {
    return {
      ...this.accountLevelNotice(
        sourceEventId,
        forwardingUserId,
        'operator.helper.pending',
        instanceId === null ? {} : { instanceId },
      ),
      recipientDeviceKids,
    };
  }

  /** The envelope of a notice for the whole account: no project, self-targeted. */
  private accountLevelNotice(
    sourceEventId: string,
    forwardingUserId: string,
    sourceEventType: string,
    payload: Record<string, unknown>,
    createdAt = Date.now(),
  ): IngestPayload {
    return {
      source: 'workflow',
      sourceEventId,
      sourceEventType,
      forwardingUserId,
      recipientMode: 'self',
      recipientHints: [],
      occurredAt: new Date(createdAt).toISOString(),
      payload,
      projectId: null,
      orgId: null,
    };
  }

  mapToIngestPayload(
    event: AllowlistedEvent,
    sourceEventId: string,
    forwardingUserId: string,
    options?: MapToIngestOptions,
  ): IngestPayload {
    const projectId = this.extractProjectId(event, options);

    return {
      source: 'workflow',
      sourceEventId,
      sourceEventType: event.name,
      forwardingUserId,
      recipientMode: 'self',
      recipientHints: [],
      occurredAt: new Date(
        event.name === 'claude.hooks.ask_user_question.pending'
          ? event.payload.createdAt
          : Date.now(),
      ).toISOString(),
      payload: this.projectPayload(event, options),
      projectId,
      orgId: null,
    };
  }

  /**
   * Project the wire payload. Most events forward their payload verbatim. AskUserQuestion
   * is REDUCED to identifiers only — the normalized `questions` (prompt text/options) are
   * stripped so no question content leaves the device in the native-push pipeline. The
   * mobile client treats the push as a HINT and fetches the authoritative question set via
   * `listPendingAskQuestions` keyed by `toolUseId`.
   */
  private projectPayload(
    event: AllowlistedEvent,
    options?: MapToIngestOptions,
  ): Record<string, unknown> {
    let projected: Record<string, unknown>;
    if (event.name === 'claude.hooks.ask_user_question.pending') {
      const p = event.payload;
      projected = {
        sessionId: p.sessionId,
        agentId: p.agentId,
        toolUseId: p.toolUseId,
        projectId: p.projectId,
        ...(p.claudeSessionId && { claudeSessionId: p.claudeSessionId }),
      };
    } else if (event.name === 'vault.request.pending') {
      // Identifiers only: the entry name and the agent's reason stay off the push pipeline.
      const p = event.payload;
      projected = {
        requestId: p.requestId,
        projectId: p.projectId,
        sessionId: p.sessionId,
        agentId: p.agentId,
      };
    } else if (event.name === 'session.crashed' || event.name === 'session.stopped') {
      projected = { ...event.payload, trackId: options?.trackId ?? null };
    } else {
      projected = event.payload as unknown as Record<string, unknown>;
    }
    // Every forwarded event names its instance, so a notification link opens that instance.
    return options?.instanceId ? { ...projected, instanceId: options.instanceId } : projected;
  }

  private extractProjectId(event: AllowlistedEvent, options?: MapToIngestOptions): string | null {
    switch (event.name) {
      case 'epic.created':
      case 'epic.updated':
      case 'epic.deleted':
      case 'epic.comment.created':
        return event.payload.projectId;
      case 'claude.hooks.ask_user_question.pending':
      case 'vault.request.pending':
        return event.payload.projectId;
      case 'session.crashed':
      case 'session.stopped':
        return options?.projectId ?? null;
    }
  }
}
