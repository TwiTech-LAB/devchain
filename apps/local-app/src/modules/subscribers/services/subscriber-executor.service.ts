import { Injectable, OnModuleInit, OnModuleDestroy, Inject } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { createLogger } from '../../../common/logging/logger';
import { NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  STORAGE_SERVICE,
  type SubscriberStorage,
} from '../../storage/interfaces/storage.interface';
import type {
  Subscriber,
  EventFilter,
  EventFilterCondition,
  EventFilterGroup,
  ActionInput,
} from '../../storage/models/domain.models';
import type { TerminalWatcherTriggeredEventPayload } from '../../events/catalog/terminal.watcher.triggered';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { SessionsService } from '../../sessions/services/sessions.service';
import { SessionRuntime } from '../../sessions/services/session-runtime';
import { SessionCoordinatorService } from '../../sessions/services/session-coordinator.service';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { getAction } from '../actions/actions.registry';
import {
  ACTION_SKIP_REASONS,
  type ActionContext,
  type ActionResult,
  type EventEnvelope,
} from '../actions/action.interface';
import { isSubscribableEvent, getSubscribableEvents } from '../events/event-fields-catalog';
import { EventLogService } from '../../events/services/event-log.service';
import type { EventHandlerStatus } from '../../events/dtos/event-log.dto';
import { getEventMetadata } from '../../events/services/events.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import type { ScheduledTask, SubscriberExecutionResult } from './subscriber-scheduler.types';
export type { SubscriberExecutionResult } from './subscriber-scheduler.types';
import { renderTemplate } from '../../../common/template/handlebars-renderer';
import { buildPromptRenderContext } from '../../../common/template/prompt-render-context';
import { TeamsService } from '../../teams/services/teams.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { HooksService } from '../../hooks/services/hooks.service';

/**
 * Summary result of scheduling subscribers for an event (not execution).
 */
export interface EventScheduleResult {
  eventName: string;
  subscribersMatched: number;
  subscribersScheduled: number;
  subscribersSkipped: number;
  scheduledTasks: Array<{
    subscriberId: string;
    subscriberName: string;
    runAtIso: string;
    delayMs: number;
    groupKey: string;
    priority: number;
    position: number;
  }>;
  skippedSubscribers: Array<{
    subscriberId: string;
    subscriberName: string;
    reason: string;
  }>;
}

/**
 * What a subscriber cooldown is charged to: the triggering session, or for a sessionless event
 * the verified origin's track (null for Main). Each kind has its own key namespace.
 */
export type CooldownScope = { sessionId: string } | { trackId: string | null };

function cooldownKey(subscriberId: string, scope: CooldownScope): string {
  if ('sessionId' in scope) return `${subscriberId}:session:${scope.sessionId}`;
  return scope.trackId === null ? `${subscriberId}:main` : `${subscriberId}:track:${scope.trackId}`;
}

type ExecutionSkipReason = NonNullable<SubscriberExecutionResult['skipReason']>;

/**
 * Whether a skip reason means the subscriber intentionally did nothing. Every reason must be
 * classified here. The others are failures: the event could not be handled as configured.
 */
const INTENTIONAL_SKIP = {
  cooldown: true,
  epic_status: true,
  busy: true,
  deleted: true,
  disabled: true,
  filter_not_matched: true,
  superseded_runtime: true,
  action_not_found: false,
  session_error: false,
  event_origin_unavailable: false,
} as const satisfies Record<ExecutionSkipReason, boolean>;

/** The diagnostic status of one execution. An error always stays a failure. */
export function executionHandlerStatus(result: SubscriberExecutionResult): EventHandlerStatus {
  if (result.error !== undefined) return 'failure';
  const reason = result.skipReason;
  // Own keys only, so a runtime value such as `toString` never counts as allowed.
  if (
    result.skipped === true &&
    reason !== undefined &&
    Object.hasOwn(INTENTIONAL_SKIP, reason) &&
    INTENTIONAL_SKIP[reason] === true
  ) {
    return 'skipped';
  }
  return result.success ? 'success' : 'failure';
}

/** Only the typed skip fields of an action result reach the execution result. */
function actionSkipFields(
  result: ActionResult,
): Pick<SubscriberExecutionResult, 'skipped' | 'skipReason' | 'skipCount'> {
  const reason = result.skipReason;
  if (!result.success || reason === undefined || !ACTION_SKIP_REASONS.includes(reason)) {
    return {};
  }
  const count = result.skipCount;
  const safeCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  return {
    skipped: true,
    skipReason: reason,
    ...(safeCount && { skipCount: count }),
  };
}

/**
 * Generic event payload type for subscribable events.
 * Must have at least projectId for subscriber lookup.
 */
export interface SubscribableEventPayload {
  projectId: string;
  sessionId?: string;
  agentId?: string | null;
  [key: string]: unknown;
}

/**
 * SubscriberExecutorService
 * Handles event-driven execution of subscriber actions.
 *
 * Listens for all subscribable system events and:
 * 1. Finds subscribers matching the event name
 *    - For 'terminal.watcher.triggered': matches by customEventName (user-defined)
 *    - For other events: matches by actual event name
 * 2. Filters by event filter if present
 * 3. Checks cooldown (per subscriber + session, or + Main/track for a sessionless event)
 * 4. Executes subscriber actions with error isolation
 *
 * Supported events are defined in event-fields-catalog.ts
 */
@Injectable()
export class SubscriberExecutorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('SubscriberExecutorService');

  /** Cooldown tracking: key from `cooldownKey`, value = timestamp of the last charged attempt */
  private subscriberLastExec = new Map<string, number>();

  /** Event handler reference for cleanup */
  private eventHandler: ((eventName: string | string[], ...args: unknown[]) => void) | null = null;

  private sessionRuntimeRef?: SessionRuntime;

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: ActionContext['storage'] & SubscriberStorage,
    private readonly terminalIO: TerminalIOService,
    private readonly sessionsService: SessionsService,
    private readonly sessionCoordinator: SessionCoordinatorService,
    private readonly amd: AgentMessageDeliveryService,
    private readonly eventLogService: EventLogService,
    private readonly eventEmitter: EventEmitter2,
    private readonly scheduler: AutomationSchedulerService,
    private readonly teamsService: TeamsService,
    private readonly moduleRef: ModuleRef,
    private readonly gate: ProjectWriteGate,
    private readonly hooks: HooksService,
  ) {}

  /** True for an event that a hook of a runtime replaced by a rollback produced. */
  private firedByReplacedRuntime(payload: SubscribableEventPayload): boolean {
    const firedAtMs = typeof payload.firedAtMs === 'number' ? payload.firedAtMs : undefined;
    return this.hooks.firedBeforeFence(payload.sessionId, firedAtMs);
  }

  private async resolveEventTrackId(
    eventName: string,
    payload: SubscribableEventPayload,
    projectId: string,
    session: ReturnType<SessionsService['getSession']>,
  ): Promise<string | null | undefined> {
    const snapshot =
      payload.trackId === null || typeof payload.trackId === 'string' ? payload.trackId : undefined;
    if (eventName === 'agent.deleted' && snapshot !== undefined) return snapshot;

    const epicEvent = eventName.startsWith('epic.');
    const senderId =
      eventName === 'agent.message.sent' && typeof payload.senderAgentId === 'string'
        ? payload.senderAgentId
        : undefined;
    const agentId = session?.agentId ?? senderId ?? payload.agentId;
    const epicId = typeof payload.epicId === 'string' ? payload.epicId : session?.epicId;
    const epicOrigin = epicEvent || (!agentId && !!epicId);
    const originId = epicOrigin ? epicId : agentId;
    if (!originId) {
      return epicEvent || session || eventName.startsWith('agent.') ? undefined : null;
    }

    try {
      const origin = epicOrigin
        ? await this.storage.getEpic(originId)
        : await this.storage.getAgent(originId);
      if (!origin) return undefined;
      if (origin.projectId !== projectId) {
        throw new ValidationError('The event origin belongs to a different project.');
      }
      const trackId = origin.trackId ?? null;
      // Removing a track can clear an epic's link while a subscriber is waiting.
      if (epicEvent && snapshot !== undefined && snapshot !== trackId) return undefined;
      return trackId;
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  private getSessionRuntime(): SessionRuntime {
    if (!this.sessionRuntimeRef) {
      this.sessionRuntimeRef = this.moduleRef.get(SessionRuntime, { strict: false });
      if (!this.sessionRuntimeRef) {
        throw new Error('SessionRuntime is not available in the current module context');
      }
    }
    return this.sessionRuntimeRef;
  }

  async onModuleInit(): Promise<void> {
    // Register onAny listener to capture all events with their names
    // This avoids the NestJS @OnEvent('**') wildcard issue where eventName is not passed
    this.eventHandler = (eventName: string | string[], ...args: unknown[]) => {
      // EventEmitter2 can pass string[] for wildcards, but we only care about single events
      const name = Array.isArray(eventName) ? eventName[0] : eventName;
      if (!name) {
        return;
      }

      // Only process subscribable events
      if (!isSubscribableEvent(name)) {
        return;
      }

      const payload = args[0] as SubscribableEventPayload | undefined;
      if (!payload || typeof payload !== 'object') {
        this.logger.warn({ eventName: name }, 'Event payload is not an object, skipping');
        return;
      }

      // Schedule event processing through the scheduler
      void this.scheduleEventProcessing(name, payload).catch((error) => {
        this.logger.error(
          { eventName: name, error: error instanceof Error ? error.message : String(error) },
          'Failed to schedule subscribers for event',
        );
      });
    };

    this.eventEmitter.onAny(this.eventHandler);
    this.logger.info('SubscriberExecutorService initialized with onAny listener');
  }

  onModuleDestroy(): void {
    // Clean up the onAny listener
    if (this.eventHandler) {
      this.eventEmitter.offAny(this.eventHandler);
      this.eventHandler = null;
    }
    this.logger.info('SubscriberExecutorService destroyed');
  }

  /**
   * Resolve projectId from payload or via session lookup.
   *
   * Resolution order:
   * 1. payload.projectId (direct from event)
   * 2. session lookup: sessionId -> session.agentId -> agent.projectId
   * 3. null if unresolved
   *
   * @param payload - The event payload
   * @returns The resolved projectId or null
   */
  private async resolveProjectId(payload: SubscribableEventPayload): Promise<string | null> {
    // 1. Direct from payload
    if (payload.projectId) {
      return payload.projectId;
    }

    // 2. Resolve via session -> agent -> project
    if (payload.sessionId) {
      try {
        const session = this.sessionsService.getSession(payload.sessionId);
        if (session?.agentId) {
          const agent = await this.storage.getAgent(session.agentId);
          if (agent?.projectId) {
            this.logger.debug(
              {
                sessionId: payload.sessionId,
                agentId: session.agentId,
                projectId: agent.projectId,
              },
              'Resolved projectId via session lookup',
            );
            return agent.projectId;
          }
        }
      } catch (error) {
        this.logger.warn(
          { sessionId: payload.sessionId, error: String(error) },
          'Failed to resolve projectId via session lookup',
        );
      }
    }

    // 3. Unresolved
    return null;
  }

  /**
   * Schedule event processing through the AutomationSchedulerService.
   * Creates scheduled tasks for each matching subscriber.
   * Records a 'schedule' handler entry for Events page visibility.
   */
  private async scheduleEventProcessing(
    eventName: string,
    payload: SubscribableEventPayload,
  ): Promise<EventScheduleResult | null> {
    const scheduleStartedAt = new Date().toISOString();
    const metadata = getEventMetadata(payload);

    // Only process subscribable events
    if (!isSubscribableEvent(eventName)) {
      return null;
    }

    // Resolve projectId (required for subscriber lookup)
    const projectId = await this.resolveProjectId(payload);
    if (!projectId) {
      this.logger.warn({ eventName }, 'Could not resolve projectId for event, skipping');
      return null;
    }
    // Automations act on the project's agents and sessions, which only its writer may run.
    if (!this.gate.isWritable(projectId)) {
      this.logger.debug(
        { eventName, projectId },
        'Project not writable here; skipping automations',
      );
      return null;
    }

    try {
      // Determine which event name to use for subscriber lookup
      const subscriberEventName =
        eventName === 'terminal.watcher.triggered' &&
        (payload as TerminalWatcherTriggeredEventPayload).customEventName
          ? (payload as TerminalWatcherTriggeredEventPayload).customEventName
          : eventName;

      // Find subscribers for this event (using resolved projectId)
      const subscribers = await this.storage.findSubscribersByEventName(
        projectId,
        subscriberEventName,
      );

      // Log deprecation warning for epic.assigned subscribers
      if (subscriberEventName === 'epic.assigned' && subscribers.length > 0) {
        this.logger.warn(
          {
            eventName: subscriberEventName,
            subscriberCount: subscribers.length,
            subscriberNames: subscribers.map((s) => s.name),
          },
          'DEPRECATED: Subscribers configured for epic.assigned. Migrate to epic.updated with changes.agentId. See docs/operations.md.',
        );
      }

      const eventId = metadata?.id ?? `evt-${Date.now()}`;
      const now = Date.now();
      const scheduledAt = new Date(now).toISOString();

      // Track scheduled tasks and skipped subscribers for visibility
      const scheduledTasks: EventScheduleResult['scheduledTasks'] = [];
      const skippedSubscribers: EventScheduleResult['skippedSubscribers'] = [];

      // Schedule each subscriber as a task
      for (const subscriber of subscribers) {
        // Skip disabled subscribers early
        if (!subscriber.enabled) {
          skippedSubscribers.push({
            subscriberId: subscriber.id,
            subscriberName: subscriber.name,
            reason: 'disabled',
          });
          continue;
        }

        // Check event filter if present
        if (subscriber.eventFilter && !this.matchesFilter(subscriber.eventFilter, payload)) {
          this.logger.debug(
            { subscriberId: subscriber.id, filter: subscriber.eventFilter },
            'Subscriber filtered out by event filter',
          );
          skippedSubscribers.push({
            subscriberId: subscriber.id,
            subscriberName: subscriber.name,
            reason: 'filter_not_matched',
          });
          continue;
        }

        const groupKey = subscriber.groupName ?? `event:${subscriberEventName}`;
        const delayMs = subscriber.delayMs ?? 0;
        const runAt = now + delayMs;
        const runAtIso = new Date(runAt).toISOString();
        const priority = subscriber.priority ?? 0;
        const position = subscriber.position ?? 0;

        // Store minimal info needed for result construction (in case subscriber is deleted)
        const subscriberId = subscriber.id;
        const subscriberName = subscriber.name;
        const actionType = subscriber.actionType;

        const task: ScheduledTask = {
          taskId: `${subscriberId}-${eventId}`,
          subscriberId,
          eventId,
          runAt,
          priority,
          position,
          createdAt: scheduledAt,
          agentId: payload.agentId ?? undefined,
          groupKey,
          execute: async () =>
            this.executeSubscriberForTask(
              subscriberId,
              subscriberName,
              actionType,
              eventName,
              payload,
              scheduledAt,
            ),
        };

        this.scheduler.schedule(task);

        // Track for visibility
        scheduledTasks.push({
          subscriberId,
          subscriberName,
          runAtIso,
          delayMs,
          groupKey,
          priority,
          position,
        });
      }

      // Record schedule handler entry for Events page visibility
      if (metadata?.id && (scheduledTasks.length > 0 || skippedSubscribers.length > 0)) {
        await this.eventLogService.recordHandledOk({
          eventId: metadata.id,
          handler: 'SubscriberExecutorService:schedule',
          detail: {
            matched: subscribers.length,
            scheduled: scheduledTasks.length,
            skipped: skippedSubscribers.length,
            tasks: scheduledTasks,
            skips: skippedSubscribers,
          },
          startedAt: scheduleStartedAt,
          endedAt: new Date().toISOString(),
        });
      }

      return {
        eventName,
        subscribersMatched: subscribers.length,
        subscribersScheduled: scheduledTasks.length,
        subscribersSkipped: skippedSubscribers.length,
        scheduledTasks,
        skippedSubscribers,
      };
    } catch (error) {
      if (metadata?.id) {
        await this.eventLogService.recordHandledFail({
          eventId: metadata.id,
          handler: 'SubscriberExecutorService:schedule',
          detail: {
            error: error instanceof Error ? error.message : String(error),
          },
          startedAt: scheduleStartedAt,
          endedAt: new Date().toISOString(),
        });
      }
      throw error;
    }
  }

  /**
   * Execute a subscriber for a scheduled task.
   * This is the execute function passed to the scheduler.
   *
   * Implements freshness rules:
   * - Re-loads subscriber by ID at execution time
   * - Handles deleted subscribers (skipReason='deleted')
   * - Handles disabled subscribers (skipReason='disabled')
   * - Re-checks event filter at execution time
   * - Uses latest subscriber config for inputs, cooldown, retry
   *
   * Records an 'execute' handler entry for Events page visibility.
   */
  private async executeSubscriberForTask(
    subscriberId: string,
    subscriberNameAtSchedule: string,
    actionTypeAtSchedule: string,
    eventName: string,
    payload: SubscribableEventPayload,
    scheduledAt: string,
  ): Promise<SubscriberExecutionResult> {
    const startTime = Date.now();
    const executedAt = new Date(startTime).toISOString();
    const metadata = getEventMetadata(payload);

    // The names of the latest loaded config, for a result built after an unexpected error.
    let subscriberName = subscriberNameAtSchedule;
    let actionType = actionTypeAtSchedule;
    const run = async (): Promise<SubscriberExecutionResult> => {
      const skip = (skipReason: ExecutionSkipReason): SubscriberExecutionResult => ({
        subscriberId,
        subscriberName,
        actionType,
        success: false,
        durationMs: Date.now() - startTime,
        skipped: true,
        skipReason,
      });

      // 1. Re-load subscriber by ID at execution time (freshness rule)
      const subscriber = await this.storage.getSubscriber(subscriberId);

      // 2. Handle deleted subscriber
      if (!subscriber) {
        this.logger.debug({ subscriberId }, 'Subscriber was deleted, skipping execution');
        return skip('deleted');
      }
      subscriberName = subscriber.name;
      actionType = subscriber.actionType;

      // 3. Handle disabled subscriber
      if (!subscriber.enabled) {
        this.logger.debug({ subscriberId }, 'Subscriber is now disabled, skipping execution');
        return skip('disabled');
      }

      // 4. Re-check event filter at execution time (subscriber config may have changed)
      if (subscriber.eventFilter && !this.matchesFilter(subscriber.eventFilter, payload)) {
        this.logger.debug(
          { subscriberId, filter: subscriber.eventFilter },
          'Subscriber no longer matches event filter, skipping execution',
        );
        return skip('filter_not_matched');
      }

      // 5. Execute with latest subscriber config (cooldown, inputs, retry handled inside)
      return this.executeSubscriber(subscriber, eventName, payload);
    };

    let result: SubscriberExecutionResult;
    try {
      result = await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({ subscriberId, error: message }, 'Subscriber task failed');
      result = {
        subscriberId,
        subscriberName,
        actionType,
        success: false,
        error: `Subscriber task failed: ${message}`,
        durationMs: Date.now() - startTime,
      };
    }

    // 6. Record the one execute entry. It stays outside the catch above, so a failed write is not
    // recorded a second time.
    if (metadata?.id) {
      await this.eventLogService.recordHandled({
        eventId: metadata.id,
        handler: 'SubscriberExecutorService:execute',
        status: executionHandlerStatus(result),
        detail: {
          subscriberId,
          subscriberName,
          actionType,
          success: result.success,
          message: result.message,
          error: result.error,
          skipped: result.skipped,
          skipReason: result.skipReason,
          skipCount: result.skipCount,
          trackId: result.trackId,
          scheduledAt,
          executedAt,
          durationMs: result.durationMs,
        },
        startedAt: executedAt,
        endedAt: new Date().toISOString(),
      });
    }
    return result;
  }

  /**
   * Public entry point for handling events that matches production semantics:
   * schedule subscriber tasks via the scheduler (no immediate execution).
   *
   * In production runtime, events are handled by the onAny listener registered in onModuleInit.
   *
   * @param eventName - The name of the event that was emitted
   * @param payload - The event payload
   * @returns Structured scheduling summary for matched subscribers
   */
  async handleEvent(
    eventName: string,
    payload: SubscribableEventPayload,
  ): Promise<EventScheduleResult | null> {
    return this.scheduleEventProcessing(eventName, payload);
  }

  /**
   * Get list of subscribable event names.
   * Useful for API endpoints and UI.
   */
  getSubscribableEventNames(): string[] {
    return getSubscribableEvents();
  }

  /**
   * Check if the event payload matches the subscriber's event filter.
   *
   * @param filter - The event filter to check
   * @param payload - The event payload to match against
   * @returns true if the payload matches the filter
   */
  matchesFilter(filter: EventFilter, payload: SubscribableEventPayload): boolean {
    const runtimeFilter: unknown = filter;

    if (this.isEventFilterGroup(runtimeFilter)) {
      const matches = (condition: EventFilterCondition) =>
        this.matchesFilterCondition(condition, payload);
      return runtimeFilter.combinator === 'and'
        ? runtimeFilter.filters.every(matches)
        : runtimeFilter.filters.some(matches);
    }

    if (this.isEventFilterCondition(runtimeFilter)) {
      return this.matchesFilterCondition(runtimeFilter, payload);
    }

    this.logger.warn({ filter: runtimeFilter }, 'Malformed event filter; failing closed');
    return false;
  }

  private isEventFilterCondition(filter: unknown): filter is EventFilterCondition {
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      return false;
    }

    const candidate = filter as Record<string, unknown>;
    return (
      typeof candidate.field === 'string' &&
      candidate.field.length > 0 &&
      (candidate.operator === 'equals' ||
        candidate.operator === 'contains' ||
        candidate.operator === 'regex' ||
        candidate.operator === 'is_null' ||
        candidate.operator === 'is_not_null') &&
      typeof candidate.value === 'string'
    );
  }

  private isEventFilterGroup(filter: unknown): filter is EventFilterGroup {
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
      return false;
    }

    const candidate = filter as Record<string, unknown>;
    return (
      (candidate.combinator === 'and' || candidate.combinator === 'or') &&
      Array.isArray(candidate.filters) &&
      candidate.filters.length > 0 &&
      candidate.filters.every((condition) => this.isEventFilterCondition(condition))
    );
  }

  private matchesFilterCondition(
    filter: EventFilterCondition,
    payload: SubscribableEventPayload,
  ): boolean {
    // Get the field value from the payload
    const fieldValue = this.getPayloadField(payload, filter.field);

    if (filter.operator === 'is_null') {
      return fieldValue === null;
    }

    if (filter.operator === 'is_not_null') {
      return fieldValue !== undefined && fieldValue !== null;
    }

    if (fieldValue === undefined || fieldValue === null) {
      return false;
    }

    const stringValue = String(fieldValue);

    switch (filter.operator) {
      case 'equals':
        return stringValue === filter.value;

      case 'contains':
        return stringValue.includes(filter.value);

      case 'regex':
        try {
          const regex = new RegExp(filter.value);
          return regex.test(stringValue);
        } catch {
          this.logger.warn({ pattern: filter.value }, 'Invalid regex pattern in event filter');
          return false;
        }

      default:
        return false;
    }
  }

  /**
   * Get a field value from the event payload by field path.
   * Supports dot notation for nested field access (e.g., 'nested.field').
   *
   * @param payload - The event payload
   * @param field - The field path (supports dot notation)
   * @returns The field value or undefined
   */
  getPayloadField(payload: SubscribableEventPayload, field: string): unknown {
    return this.getNestedValue(payload, field);
  }

  /**
   * Get a nested value from an object using dot notation path.
   *
   * @param obj - The object to traverse
   * @param path - The dot-separated path (e.g., 'nested.field')
   * @returns The value at the path or undefined if not found
   */
  private getNestedValue(obj: unknown, path: string): unknown {
    if (obj === null || obj === undefined) {
      return undefined;
    }

    return path.split('.').reduce((current: unknown, key: string) => {
      if (current === null || current === undefined) {
        return undefined;
      }
      if (typeof current !== 'object') {
        return undefined;
      }
      return (current as Record<string, unknown>)[key];
    }, obj);
  }

  /**
   * Interpolate template variables in a string.
   * Replaces `{{field}}` patterns with values from the provided template context.
   *
   * Behavior:
   * - `{{field}}` is replaced with the string value of templateContext[field]
   * - Unknown fields (not in templateContext) are kept as-is: `{{unknownField}}` remains unchanged
   * - Non-string values are stringified (numbers, booleans, etc.)
   * - Null/undefined values are converted to empty string
   *
   * @param template - The template string containing `{{field}}` variables
   * @param templateContext - The context object to extract values from
   * @returns The interpolated string
   */
  interpolateTemplate(template: string, templateContext: Record<string, unknown>): string {
    return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (match, field) => {
      const value = this.getNestedValue(templateContext, field);
      if (value === undefined) {
        // Keep unknown variables as-is
        return match;
      }
      if (value === null) {
        return '';
      }
      return String(value);
    });
  }

  /**
   * Resolve action inputs from subscriber input mappings.
   * Maps subscriber input configurations to actual values from the event payload.
   *
   * For `send_agent_message.text` with `source='custom'`, uses Handlebars rendering
   * with team context (block helpers like {{#if is_team_lead}}).
   * For all other custom string inputs, uses regex-based interpolation.
   *
   * @param inputMappings - The subscriber's action input mappings
   * @param payload - The event payload to extract values from
   * @param templateVars - Merged view for event_field + template interpolation
   * @param actionType - The subscriber's action type (routes Handlebars vs regex)
   * @param subscriberId - The subscriber ID (for error logging)
   * @returns Resolved input values ready for action execution
   */
  async resolveInputs(
    inputMappings: Record<string, ActionInput>,
    payload: SubscribableEventPayload,
    templateVars: Record<string, unknown> | undefined,
    actionType: string,
    subscriberId: string,
  ): Promise<Record<string, unknown>> {
    const resolved: Record<string, unknown> = {};
    const context = templateVars ?? (payload as Record<string, unknown>);

    for (const [inputName, mapping] of Object.entries(inputMappings)) {
      if (mapping.source === 'event_field') {
        resolved[inputName] = mapping.eventField
          ? this.getNestedValue(context, mapping.eventField)
          : undefined;
      } else {
        const customValue = mapping.customValue;
        if (typeof customValue === 'string') {
          if (actionType === 'send_agent_message' && inputName === 'text') {
            try {
              const { vars, recipientLegacyVariables } = await buildPromptRenderContext({
                recipientAgentId: payload.agentId ?? undefined,
                teams: this.teamsService,
                extras: context,
              });
              resolved[inputName] = renderTemplate(customValue, vars, [
                ...recipientLegacyVariables,
              ]);
            } catch (error) {
              this.logger.error(
                { subscriberId, actionType, inputName, error: String(error) },
                'Handlebars template rendering failed; aborting subscriber action',
              );
              throw error;
            }
          } else {
            resolved[inputName] = this.interpolateTemplate(customValue, context);
          }
        } else {
          resolved[inputName] = customValue;
        }
      }
    }

    return resolved;
  }

  /**
   * Execute a subscriber's action.
   * Handles the full execution lifecycle: cooldown, input resolution,
   * context building, action execution, and retry logic.
   *
   * @param subscriber - The subscriber to execute
   * @param eventName - The name of the event that triggered this execution
   * @param payload - The event payload
   * @returns Execution result with timing and status details
   */
  async executeSubscriber(
    subscriber: Subscriber,
    eventName: string,
    payload: SubscribableEventPayload,
  ): Promise<SubscriberExecutionResult> {
    const startTime = Date.now();
    const sessionId = payload.sessionId || '';

    // Resolve projectId for envelope and context
    const projectId = await this.resolveProjectId(payload);
    if (!projectId) {
      this.logger.error(
        { subscriberId: subscriber.id, sessionId: sessionId || '(no session)' },
        'Could not resolve projectId for subscriber execution',
      );
      return {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        success: false,
        error: 'Could not resolve projectId',
        durationMs: Date.now() - startTime,
        skipped: true,
        skipReason: 'session_error',
      };
    }

    this.logger.debug(
      {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        sessionId: sessionId || '(no session)',
      },
      'Executing subscriber',
    );

    // 1. A session event is charged to its session, so its cooldown is checked before any work.
    // A sessionless event is checked once its origin's track is verified (step 7).
    if (sessionId && this.isOnCooldown(subscriber.id, { sessionId }, subscriber.cooldownMs)) {
      return this.cooldownSkip(subscriber, sessionId, startTime);
    }

    // 2. Get action definition from registry
    const action = getAction(subscriber.actionType);
    if (!action) {
      this.logger.error({ actionType: subscriber.actionType }, 'Unknown action type');
      return {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        success: false,
        error: `Unknown action type: ${subscriber.actionType}`,
        durationMs: Date.now() - startTime,
        skipped: true,
        skipReason: 'action_not_found',
      };
    }

    // 3. Build event envelope + template variables (merged view: payload + common envelope fields)
    const metadata = getEventMetadata(payload);
    const occurredAt = new Date().toISOString();
    const event: EventEnvelope = {
      eventName,
      projectId,
      agentId: payload.agentId ?? null,
      sessionId: payload.sessionId,
      occurredAt,
      eventId: metadata?.id,
      payload: payload as Record<string, unknown>,
    };

    const templateVars: Record<string, unknown> = {
      ...(payload as Record<string, unknown>),
      eventName,
      projectId,
      agentId: payload.agentId ?? null,
      sessionId: payload.sessionId,
      sessionIdShort: payload.sessionId?.slice(0, 8) ?? '',
      occurredAt,
      eventId: metadata?.id,
    };

    // 4. Resolve action inputs from subscriber mappings (use merged templateVars)
    let resolvedInputs: Record<string, unknown>;
    try {
      resolvedInputs = await this.resolveInputs(
        subscriber.actionInputs,
        payload,
        templateVars,
        subscriber.actionType,
        subscriber.id,
      );
    } catch (error) {
      return {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        success: false,
        error: String(error),
        durationMs: Date.now() - startTime,
      };
    }
    if (subscriber.actionType === 'restart_agent' && 'agentId' in resolvedInputs) {
      delete resolvedInputs.agentId;
      this.logger.debug(
        { subscriberId: subscriber.id },
        'Ignoring legacy restart_agent input mapping: agentId',
      );
    }

    // 5. Get session for context if sessionId is present
    // Some events may not have session context (e.g., epic.assigned)
    let session: ReturnType<SessionsService['getSession']> = null;
    if (sessionId) {
      session = this.sessionsService.getSession(sessionId);
      if (!session) {
        this.logger.error({ sessionId }, 'Session not found');
        return {
          subscriberId: subscriber.id,
          subscriberName: subscriber.name,
          actionType: subscriber.actionType,
          success: false,
          error: `Session ${sessionId} not found`,
          durationMs: Date.now() - startTime,
          skipped: true,
          skipReason: 'session_error',
        };
      }
      if (!session.tmuxSessionId) {
        this.logger.error({ sessionId }, 'Session has no tmux session');
        return {
          subscriberId: subscriber.id,
          subscriberName: subscriber.name,
          actionType: subscriber.actionType,
          success: false,
          error: `Session ${sessionId} has no tmux session`,
          durationMs: Date.now() - startTime,
          skipped: true,
          skipReason: 'session_error',
        };
      }
    }

    // 6. Build action context with standardized event envelope
    // Note: For events without session context, tmuxSessionName will be empty
    // and actions requiring terminal access will fail gracefully
    // projectId is resolved earlier (may come from payload or via session lookup)
    const context: ActionContext = {
      terminalIO: this.terminalIO,
      sessionsService: this.sessionsService,
      sessionRuntime: this.getSessionRuntime(),
      sessionCoordinator: this.sessionCoordinator,
      amd: this.amd,
      storage: this.storage,
      teamsService: this.teamsService,
      sessionId,
      agentId: session?.agentId ?? payload.agentId ?? null,
      projectId,
      tmuxSessionName: session?.tmuxSessionId ?? '',
      event,
      eventFieldInputs: new Set(
        Object.entries(subscriber.actionInputs)
          .filter(([, mapping]) => mapping.source === 'event_field')
          .map(([name]) => name),
      ),
      logger: this.logger,
    };

    // 7. Verify the event origin. A failure here is not an attempt, so it charges no cooldown.
    const trackId = await this.verifyEventOrigin(
      subscriber,
      eventName,
      payload,
      projectId,
      session,
    );
    if (trackId === undefined) {
      return {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        success: false,
        error: 'The event origin is unavailable or its track changed.',
        durationMs: Date.now() - startTime,
        skipped: true,
        skipReason: 'event_origin_unavailable',
      };
    }
    context.trackId = trackId;
    const cooldownScope: CooldownScope = sessionId ? { sessionId } : { trackId };

    // From here to dispatch nothing is awaited, so the cooldown and hook fence decisions hold
    // when the action starts.
    if (!sessionId && this.isOnCooldown(subscriber.id, cooldownScope, subscriber.cooldownMs)) {
      return { ...this.cooldownSkip(subscriber, sessionId, startTime), trackId };
    }

    let actionResult: ActionResult;
    try {
      // 8. Execute the action. A task can wait for its delay across a rollback, so the hook fence
      // is checked here.
      if (this.firedByReplacedRuntime(payload)) {
        this.logger.debug(
          { subscriberId: subscriber.id, sessionId },
          'Event came from a hook of a replaced runtime, skipping execution',
        );
        return {
          subscriberId: subscriber.id,
          subscriberName: subscriber.name,
          actionType: subscriber.actionType,
          success: false,
          durationMs: Date.now() - startTime,
          skipped: true,
          skipReason: 'superseded_runtime',
          trackId,
        };
      }
      actionResult = await action.execute(context, resolvedInputs);
    } catch (error) {
      this.logger.error(
        { subscriberId: subscriber.id, error: String(error) },
        'Action execution threw an error',
      );
      // Update cooldown even on error to prevent spam
      this.setCooldown(subscriber.id, cooldownScope);
      return {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        actionType: subscriber.actionType,
        success: false,
        error: String(error),
        durationMs: Date.now() - startTime,
        trackId,
      };
    }

    // Every real attempt starts the cooldown, including a failure or a busy skip. An epic status
    // skip does not: it waits for epics to leave a status, and the next event must recheck them.
    if (!(actionResult.success && actionResult.skipReason === 'epic_status')) {
      this.setCooldown(subscriber.id, cooldownScope);
    }

    // 9. Handle retry on failure if configured
    if (!actionResult.success && subscriber.retryOnError && actionResult.retryable !== false) {
      this.logger.debug(
        { subscriberId: subscriber.id, error: actionResult.error },
        'Action failed, retrying after 1s delay',
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));

      // The origin can vanish or move during the delay. The retry runs only in the scope the first
      // attempt verified and charged, and only for the session identity it read. The session
      // check and the fence run after the last await, right before dispatch.
      const retryTrackId = await this.verifyEventOrigin(
        subscriber,
        eventName,
        payload,
        projectId,
        session,
      );
      if (retryTrackId !== trackId || (session && !this.sessionIdentityHolds(session))) {
        this.logger.debug(
          { subscriberId: subscriber.id, sessionId, trackId, retryTrackId },
          'Event origin is unavailable or changed, skipping retry',
        );
      } else if (this.firedByReplacedRuntime(payload)) {
        this.logger.debug(
          { subscriberId: subscriber.id, sessionId },
          'Event came from a hook of a replaced runtime, skipping retry',
        );
      } else {
        try {
          const retryResult = await action.execute(context, resolvedInputs);

          if (!retryResult.success) {
            this.logger.warn(
              { subscriberId: subscriber.id, error: retryResult.error },
              'Retry also failed',
            );
          } else {
            this.logger.debug({ subscriberId: subscriber.id }, 'Retry succeeded');
            actionResult = retryResult; // Use retry result if successful
          }
        } catch (retryError) {
          this.logger.error(
            { subscriberId: subscriber.id, error: String(retryError) },
            'Retry threw an error',
          );
        }
      }
    }

    this.logger.info(
      {
        subscriberId: subscriber.id,
        subscriberName: subscriber.name,
        success: actionResult.success,
      },
      'Subscriber execution completed',
    );

    return {
      subscriberId: subscriber.id,
      subscriberName: subscriber.name,
      actionType: subscriber.actionType,
      success: actionResult.success,
      message: actionResult.message,
      error: actionResult.error,
      durationMs: Date.now() - startTime,
      ...actionSkipFields(actionResult),
      trackId,
    };
  }

  /** The origin's track (null for Main), or undefined when it cannot be verified. */
  private async verifyEventOrigin(
    subscriber: Subscriber,
    eventName: string,
    payload: SubscribableEventPayload,
    projectId: string,
    session: ReturnType<SessionsService['getSession']>,
  ): Promise<string | null | undefined> {
    try {
      return await this.resolveEventTrackId(eventName, payload, projectId, session);
    } catch (error) {
      this.logger.warn(
        { subscriberId: subscriber.id, error: String(error) },
        'Event origin could not be verified',
      );
      return undefined;
    }
  }

  /**
   * True while the session still exists with the owner and tmux session that an earlier read
   * returned. A delete, or a restore under another agent, ends that identity. Synchronous, so the
   * answer holds for a dispatch that follows it with no await.
   */
  private sessionIdentityHolds(
    earlier: NonNullable<ReturnType<SessionsService['getSession']>>,
  ): boolean {
    try {
      const current = this.sessionsService.getSession(earlier.id);
      return (
        !!current?.tmuxSessionId &&
        current.agentId === earlier.agentId &&
        current.tmuxSessionId === earlier.tmuxSessionId
      );
    } catch (error) {
      this.logger.warn(
        { sessionId: earlier.id, error: String(error) },
        'Session could not be read again',
      );
      return false;
    }
  }

  private cooldownSkip(
    subscriber: Subscriber,
    sessionId: string,
    startTime: number,
  ): SubscriberExecutionResult {
    this.logger.debug(
      {
        subscriberId: subscriber.id,
        sessionId: sessionId || '(no session)',
        cooldownMs: subscriber.cooldownMs,
      },
      'Subscriber is on cooldown, skipping execution',
    );
    return {
      subscriberId: subscriber.id,
      subscriberName: subscriber.name,
      actionType: subscriber.actionType,
      success: false,
      durationMs: Date.now() - startTime,
      skipped: true,
      skipReason: 'cooldown',
    };
  }

  /** True while the last charged attempt of this subscriber in `scope` is within `cooldownMs`. */
  isOnCooldown(subscriberId: string, scope: CooldownScope, cooldownMs: number): boolean {
    if (cooldownMs <= 0) return false;

    const lastExec = this.subscriberLastExec.get(cooldownKey(subscriberId, scope));

    if (!lastExec) return false;

    return Date.now() - lastExec < cooldownMs;
  }

  setCooldown(subscriberId: string, scope: CooldownScope): void {
    this.subscriberLastExec.set(cooldownKey(subscriberId, scope), Date.now());
  }

  clearCooldown(subscriberId: string, scope: CooldownScope): void {
    this.subscriberLastExec.delete(cooldownKey(subscriberId, scope));
  }
}
