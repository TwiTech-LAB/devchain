import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { STORAGE_SERVICE, type AgentStorage } from '../../storage/interfaces/storage.interface';
import { EventsService } from '../../events/services/events.service';
import type {
  HookEventData,
  HookEventResponse,
  PermissionRequestHookEvent,
  PostToolUseHookEvent,
  PreToolUseHookEvent,
  SessionStartHookEvent,
  StatusLineHookEvent,
  StopHookEvent,
  SubagentStopHookEvent,
  UserPromptSubmitHookEvent,
} from '../dtos/hook-event.dto';
import { QuestionAnswerService } from './question-answer.service';
import {
  ASK_USER_QUESTION_TOOL,
  normalizeAskUserQuestions,
  type QuestionAnswerHook,
} from '../dtos/ask-user-question.dto';
import { PendingAskUserQuestionService } from './pending-ask-user-question.service';
import { createLogger } from '../../../common/logging/logger';
import { RuntimeContextCaptureService } from '../../runtime-context-capture/runtime-context-capture.service';
import {
  SESSION_HOOK_SIGNAL,
  SESSION_LOG_SIGNAL,
  SESSION_TURN_HOOK_SIGNAL,
  type SessionHookSignal,
  type SessionTurnHookSignal,
} from '../../events/signals/session-turn-signals';

const logger = createLogger('HooksService');

/** Max length for string fields before truncation warning. */
const FIELD_WARN_LENGTH = 2000;

@Injectable()
export class HooksService {
  /** Each session's last rollback time (epoch ms). It needs no cleanup: one number per session. */
  private readonly runtimeFences = new Map<string, number>();

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: AgentStorage,
    private readonly events: EventsService,
    private readonly pendingAskQuestions: PendingAskUserQuestionService,
    private readonly runtimeContextCapture: RuntimeContextCaptureService,
    private readonly eventEmitter: EventEmitter2,
    private readonly answers: QuestionAnswerService,
  ) {}

  /**
   * Process an incoming hook event from the relay script.
   * Transforms the payload, resolves context, publishes an internal event,
   * and returns an extensible response.
   *
   * Errors during event publishing are logged but do NOT fail the response
   * — the relay script must always get a response to avoid blocking Claude.
   */
  async handleHookEvent(data: HookEventData): Promise<HookEventResponse> {
    const { hookEventName } = data;
    // Most requests for a permission end without a person. They leave no trace in a normal log.
    const level =
      hookEventName === 'PermissionRequest' || hookEventName === 'DevinPrompt' ? 'debug' : 'info';
    logger[level]({ hookEventName, sessionId: data.sessionId }, 'Processing hook event');

    const firedAtMs = 'firedAtMs' in data ? data.firedAtMs : undefined;
    if (this.firedBeforeFence(data.sessionId, firedAtMs)) {
      logger.debug(
        { hookEventName, sessionId: data.sessionId, firedAtMs },
        'Hook event from a replaced runtime ignored',
      );
      return { ok: true, handled: false, data: {} };
    }

    if (hookEventName === 'DevinPrompt') {
      const handled = this.pendingAskQuestions.recordDevinPrompt(data);
      if (handled) {
        const signal = { sessionId: data.sessionId };
        this.eventEmitter.emit(SESSION_HOOK_SIGNAL, signal);
        this.eventEmitter.emit(SESSION_LOG_SIGNAL, signal);
      }
      return { ok: true, handled, data: {} };
    }

    this.warnOversizedFields(data);
    // The status line is a report of values and no sign of a change in the session.
    if (data.sessionId && hookEventName !== 'StatusLine') {
      const signal: SessionHookSignal = { sessionId: data.sessionId };
      this.eventEmitter.emit(SESSION_HOOK_SIGNAL, signal);
    }

    switch (hookEventName) {
      case 'SessionStart':
        return this.handleSessionStart(data);
      case 'UserPromptSubmit':
        return this.handleUserPromptSubmit(data);
      case 'Stop':
        return this.handleStop(data);
      case 'PreToolUse':
        return this.handlePreToolUse(data);
      case 'PostToolUse':
        return this.handlePostToolUse(data);
      case 'PermissionRequest':
        return this.handlePermissionRequest(data);
      case 'SubagentStop':
        return this.handleSubagentStop(data);
      case 'StatusLine':
        return this.handleStatusLine(data);
      default:
        logger.info({ hookEventName }, 'Unhandled hook event type — returning ok');
        return { ok: true, handled: false, data: {} };
    }
  }

  /** Marks the session's runtime as replaced: hooks that it fired before now are dropped. */
  fenceRuntime(sessionId: string): void {
    this.runtimeFences.set(sessionId, Date.now());
    this.pendingAskQuestions.clearBySession(sessionId);
  }

  /**
   * True for a hook that a runtime fired before the session's last rollback. The new runtime
   * has the same session ID, so the relay's fire time is the only way to tell the two apart.
   * A hook with no fire time passes. Each effect that runs after an await checks it again in
   * the same synchronous step as its write; the turn signal needs no second check, because
   * it is applied synchronously from the entry.
   */
  firedBeforeFence(sessionId: string | null | undefined, firedAtMs: number | undefined): boolean {
    if (!sessionId || firedAtMs === undefined) return false;
    const fence = this.runtimeFences.get(sessionId);
    return fence !== undefined && firedAtMs < fence;
  }

  private handleStatusLine(data: StatusLineHookEvent): HookEventResponse {
    const result = this.runtimeContextCapture.capture(data);
    if (!result.accepted) {
      logger.debug(
        { sessionId: data.sessionId, reason: result.reason },
        'Runtime context capture report ignored',
      );
    }
    return { ok: true, handled: true, data: {} };
  }

  /** UserPromptSubmit (Claude): a turn starts, so the session is busy. */
  private handleUserPromptSubmit(data: UserPromptSubmitHookEvent): HookEventResponse {
    return this.signalTurn(data, 'prompt-submitted');
  }

  /** Stop (Claude `Stop`, Copilot `agentStop`, Devin `Stop`): the agent finished a turn, so it is idle. */
  private handleStop(data: StopHookEvent): HookEventResponse {
    logger.debug(
      {
        providerName: data.providerName ?? 'claude',
        sessionId: data.sessionId,
        stopReason: data.stopReason,
      },
      'Stop hook received',
    );
    return this.signalTurn(data, 'stopped');
  }

  private signalTurn(
    data: UserPromptSubmitHookEvent | StopHookEvent,
    kind: SessionTurnHookSignal['kind'],
  ): HookEventResponse {
    if (!data.sessionId) return { ok: true, handled: false, data: {} };
    const signal: SessionTurnHookSignal = {
      sessionId: data.sessionId,
      providerName: data.providerName ?? 'claude',
      kind,
      ...(data.hookEventName === 'Stop' &&
        (data.providerName ?? 'claude') === 'claude' &&
        data.backgroundTasks && { backgroundTasks: data.backgroundTasks }),
      firedAtMs: data.firedAtMs ?? Date.now(),
    };
    // Nest isolates listener errors; the activity listener logs its own.
    this.eventEmitter.emit(SESSION_TURN_HOOK_SIGNAL, signal);
    if (signal.providerName === 'devin')
      this.eventEmitter.emit(SESSION_LOG_SIGNAL, { sessionId: signal.sessionId });
    return { ok: true, handled: true, data: {} };
  }

  /**
   * PreToolUse(AskUserQuestion): capture the pending question server-side so
   * mobile can fetch it. Notification-only — always responds ok, never blocks
   * the picker.
   */
  private async handlePreToolUse(data: PreToolUseHookEvent): Promise<HookEventResponse> {
    if (data.toolName !== ASK_USER_QUESTION_TOOL) {
      return { ok: true, handled: false, data: {} };
    }
    if (!data.sessionId) {
      logger.warn(
        { toolUseId: data.toolUseId },
        'PreToolUse AskUserQuestion without a DevChain sessionId — cannot store pending',
      );
      return { ok: true, handled: false, data: {} };
    }

    const questions = normalizeAskUserQuestions(data.toolInput);
    if (!questions) {
      logger.warn(
        { toolUseId: data.toolUseId },
        'PreToolUse AskUserQuestion has malformed questions — skipping store',
      );
      return { ok: true, handled: false, data: {} };
    }

    const entry = this.pendingAskQuestions.set({
      projectId: data.projectId,
      agentId: data.agentId,
      sessionId: data.sessionId,
      claudeSessionId: data.claudeSessionId,
      toolUseId: data.toolUseId,
      questions,
      hadAnnotations: Object.hasOwn(data.toolInput, 'annotations'),
      firedAtMs: data.firedAtMs,
    });
    if (!entry) return { ok: true, handled: false, data: {} };

    try {
      await this.events.publish('claude.hooks.ask_user_question.pending', {
        projectId: entry.projectId,
        agentId: entry.agentId,
        sessionId: entry.sessionId,
        claudeSessionId: entry.claudeSessionId,
        toolUseId: entry.toolUseId,
        questions: entry.questions,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      });
    } catch (error) {
      logger.error(
        { error, hookEventName: 'PreToolUse' },
        'Failed to publish ask_user_question.pending — responding ok anyway',
      );
    }

    return { ok: true, handled: true, data: {} };
  }

  waitForAnswer(input: QuestionAnswerHook, signal: AbortSignal) {
    if ('firedAtMs' in input && this.firedBeforeFence(input.sessionId, input.firedAtMs)) return {};
    return this.answers.wait(input, signal);
  }

  private async handlePostToolUse(data: PostToolUseHookEvent): Promise<HookEventResponse> {
    if (data.toolName !== ASK_USER_QUESTION_TOOL) {
      return { ok: true, handled: false, data: {} };
    }
    if (!data.sessionId) {
      return { ok: true, handled: false, data: {} };
    }

    this.answers.receive(data);
    const cleared = this.pendingAskQuestions.clearByToolUseId(
      data.sessionId,
      data.toolUseId,
      'answered',
    );

    return { ok: true, handled: true, data: { cleared } };
  }

  /**
   * It only reports. The response has no data, and the relay prints nothing, so DevChain can
   * neither approve nor deny.
   */
  private handlePermissionRequest(data: PermissionRequestHookEvent): HookEventResponse {
    const { sessionId, toolName, subagentId, subagentType, firedAtMs } = data;
    const isHelper = subagentId !== undefined && subagentType === undefined;
    // The question has its own hook.
    if (!sessionId || isHelper || toolName === ASK_USER_QUESTION_TOOL)
      return { ok: true, handled: false, data: {} };
    // A main agent that runs as a named agent has a type and no ID.
    const subagent = subagentId && subagentType ? { id: subagentId, type: subagentType } : null;
    const request = { sessionId, subagent, tool: toolName, firedAtMs };
    const candidate = this.pendingAskQuestions.requestPermission(request);
    return { ok: true, handled: candidate !== undefined, data: {} };
  }

  private handleSubagentStop(data: SubagentStopHookEvent): HookEventResponse {
    const { sessionId, subagentId, firedAtMs } = data;
    if (!sessionId) return { ok: true, handled: false, data: {} };
    this.pendingAskQuestions.endSubagentPermission(sessionId, subagentId, firedAtMs);
    return { ok: true, handled: true, data: {} };
  }

  private async handleSessionStart(data: SessionStartHookEvent): Promise<HookEventResponse> {
    // Resolve agentName from agentId if available
    let agentName: string | null = null;
    if (data.agentId) {
      try {
        const agent = await this.storage.getAgent(data.agentId);
        agentName = agent.name;
      } catch (error) {
        logger.warn(
          { agentId: data.agentId, error },
          'Failed to resolve agent name — continuing without it',
        );
      }
    }

    // Provider-neutral session identity: Claude relays send `claudeSessionId`,
    // provider-neutral relays (Copilot, Devin) send `providerSessionId`. The downstream
    // event still keys on `claudeSessionId`, so resolve it from whichever the
    // relay provided (Claude is unchanged — it always sets `claudeSessionId`).
    const providerSessionId = data.claudeSessionId ?? data.providerSessionId;
    if (!providerSessionId) {
      logger.warn(
        { projectId: data.projectId, providerName: data.providerName ?? 'claude' },
        'SessionStart hook missing both claudeSessionId and providerSessionId — skipping publish',
      );
      return { ok: true, handled: true, data: {} };
    }

    // Publish the internal event — errors must not fail the response
    try {
      await this.events.publish('claude.hooks.session.started', {
        claudeSessionId: providerSessionId,
        // Provider-aware fields (additive; absent ⇒ Claude). These let the
        // transcript-persistence listener branch by provider without the
        // "claude id" semantic confusion of the resolved `claudeSessionId`.
        providerName: data.providerName,
        providerSessionId: data.providerSessionId,
        source: data.source,
        model: data.model,
        permissionMode: data.permissionMode,
        transcriptPath: data.transcriptPath,
        tmuxSessionName: data.tmuxSessionName,
        projectId: data.projectId,
        agentId: data.agentId,
        agentName,
        sessionId: data.sessionId,
        firedAtMs: data.firedAtMs,
      });
    } catch (error) {
      logger.error(
        { error, hookEventName: 'SessionStart' },
        'Failed to publish hook event — responding ok anyway',
      );
    }

    if (
      data.providerName === 'devin' &&
      data.sessionId &&
      !this.firedBeforeFence(data.sessionId, data.firedAtMs)
    )
      this.eventEmitter.emit(SESSION_LOG_SIGNAL, { sessionId: data.sessionId });
    return { ok: true, handled: true, data: {} };
  }

  /**
   * Log warnings for unexpectedly large field values.
   * Does not truncate — just alerts for monitoring.
   */
  private warnOversizedFields(data: HookEventData): void {
    for (const [key, value] of Object.entries(data)) {
      if (typeof value === 'string' && value.length > FIELD_WARN_LENGTH) {
        logger.warn(
          { field: key, length: value.length },
          'Hook event field exceeds size threshold',
        );
      }
    }
  }
}
