import type { ActionSkipReason } from '../actions/action.interface';

export interface SubscriberExecutionResult {
  subscriberId: string;
  subscriberName: string;
  actionType: string;
  success: boolean;
  message?: string;
  error?: string;
  durationMs: number;
  skipped?: boolean;
  skipReason?:
    | 'deleted'
    | 'disabled'
    | 'filter_not_matched'
    | 'cooldown'
    | 'action_not_found'
    | 'session_error'
    | 'event_origin_unavailable'
    | 'superseded_runtime'
    | ActionSkipReason;
  /** With an action skip reason: the non-negative integer count the action reported. */
  skipCount?: number;
  /** The verified origin's track (null for Main); absent when no origin was resolved. */
  trackId?: string | null;
}

export interface ScheduledTask {
  taskId: string;
  subscriberId: string;
  eventId?: string;
  runAt: number;
  priority: number;
  position: number;
  createdAt: string;
  agentId?: string;
  groupKey: string;
  execute: () => Promise<SubscriberExecutionResult>;
}
