import type { OperatorRequestCaller } from '../../common/http/operator-request';
import { EventLogService } from '../events/services/event-log.service';
import { SettingsService } from '../settings/services/settings.service';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AskQuestionInputSchema,
  QuestionActionSchema,
  ResolveQuestionInputSchema,
  type AskQuestionInput,
  type LiveQuestion,
  type QuestionAction,
  type ResolveQuestionInput,
} from '@devchain/shared';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import { withSenderFooter } from '../agent-message-delivery/sender-footer';
import {
  nativeAnswerBy,
  PendingAskUserQuestionService,
  type NativePromptEntry,
  type ProviderQuestionEntry,
  type PendingAskUserQuestionEntry,
} from '../hooks/services/pending-ask-user-question.service';
import type { ProjectChangeInput } from '../project-changes/project-change-entry';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { ALL_PROJECT_ROWS } from '../projects/helpers/project-list-options';
import { sessionProjectMismatch } from '../sessions/services/active-session-lookup.service';
import { SessionsService } from '../sessions/services/sessions.service';
import {
  STORAGE_SERVICE,
  type ProjectStorage,
  type TransactionalStorage,
} from '../storage/interfaces/storage.interface';
import type { Agent, Track } from '../storage/models/domain.models';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import type { TerminalSession } from '../terminal/services/terminal-session/terminal-session';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import {
  QuestionAnswerService,
  type QuestionAnswerResult,
} from '../hooks/services/question-answer.service';
import {
  providerAnswers,
  providerResult,
  legacyReplyText,
  optionId,
  phoneParts,
  TERMINAL_KEY,
  type PickerReply,
} from './provider-question';
import { QuestionDeliveryService } from './question-delivery.service';

const logger = createLogger('QuestionsService');

type QuestionChange = Extract<ProjectChangeInput, { kind: 'question' }>;
type QuestionStep =
  | { code: Exclude<QuestionChange['code'], 'delivery'> }
  | {
      code: 'delivery';
      reason: Extract<QuestionChange, { code: 'delivery' }>['reason'];
    };

export type QuestionActor = Exclude<NonNullable<LiveQuestion['result']>['responder'], 'Unknown'>;
type Responder = QuestionActor | 'Web' | OperatorRequestCaller;
type Viewer = Responder | 'Requester';
type Basis = NonNullable<LiveQuestion['operatorAnswer']>['basis'];

function isUser(viewer: Viewer) {
  return viewer === 'User' || viewer === 'Web';
}

// The phone has a strict wire contract. Only the page receives the extra controls and attribution.
function webFields(viewer: Viewer, item?: Question | ProviderQuestionEntry) {
  if (viewer !== 'Web' || !item) return;
  return {
    ...(item.kept && { kept: true }),
    ...(item.operatorAnswer && { operatorAnswer: { ...item.operatorAnswer } }),
  };
}

function delegationControls(viewer: Viewer, item: Question | ProviderQuestionEntry) {
  const actions: LiveQuestion['actions'] = [item.delegated ? 'revoke' : 'delegate'];
  if (viewer === 'Web') actions.push(item.kept ? 'unkeep' : 'keep');
  return actions;
}

function delegation(action: QuestionAction['action']) {
  return { delegated: action === 'delegate', kept: action === 'keep' || action === 'revoke' };
}

function isOperator(viewer: Viewer) {
  return (
    viewer === 'Operator' ||
    (viewer !== null &&
      typeof viewer === 'object' &&
      ['oauth', 'token', 'helper', 'link', 'local', 'proxy'].includes(viewer.kind))
  );
}

export interface QuestionCaller {
  projectId: string;
  trackId: string | null;
  agentId: string;
  sessionId: string;
  startedAt: string;
}

/** One prompt that waits for a person, without its content. */
export interface WaitingPrompt {
  requestId: string;
  revision: number;
  projectId: string;
  agentId: string;
  sessionId: string;
  kind: 'question' | 'permission';
  /** `agent` for a question through DevChain. */
  source: LiveQuestion['source'];
  /** Null for a question through DevChain. */
  provider: string | null;
  subagent: boolean;
  uncertain: boolean;
  createdAt: number;
  answerBy: NonNullable<LiveQuestion['answerBy']>;
}

interface Origin {
  agent: Agent;
  track?: Track;
}

interface Run extends QuestionCaller {
  runId: string;
  terminal: TerminalSession;
  /** By request key. */
  questions: Map<string, Question>;
  /** The store and this run share the same provider question, including its action receipts. */
  native: Map<string, NativeState>;
}

type NativeState = ProviderQuestionEntry | { readAt: number | null; hasAlert?: boolean };

interface NativeReply {
  projectId: string;
  sessionId: string;
  runId: string;
  requestId: string;
  toolUseId: string;
  reply: PickerReply;
}

function receiptOwner(viewer: Responder) {
  if (typeof viewer !== 'object') return;
  return {
    kind: viewer.kind,
    ...('connectionId' in viewer && { connectionId: viewer.connectionId }),
  };
}

type Receipt = {
  caller?: ReturnType<typeof receiptOwner>;
  actor: QuestionActor | 'Requester';
  input: QuestionAction | ResolveQuestionInput;
};
interface Question {
  requestId: string;
  createdAt: number;
  readAt: number | null;
  input: AskQuestionInput;
  revision: number;
  state: LiveQuestion['state'];
  delegated: boolean;
  kept?: boolean;
  operatorAnswer?: LiveQuestion['operatorAnswer'];
  escalation: LiveQuestion['escalation'];
  result: LiveQuestion['result'];
  notice: LiveQuestion['notice'];
  receipts: Map<string, Receipt>;
}

function createQuestion(input: AskQuestionInput): Question {
  return {
    requestId: randomUUID(),
    createdAt: Date.now(),
    readAt: null,
    input,
    revision: 1,
    state: 'open',
    delegated: false,
    escalation: 'none',
    result: null,
    notice: 'none',
    receipts: new Map(),
  };
}

/** Someone still waits: there is no decision, or the requester may not know the decision. */
function isUnsettled({ state, notice }: Question): boolean {
  return state === 'open' || (state === 'answered' && notice !== 'sent');
}

function isNative(item: Question | NativePromptEntry): item is NativePromptEntry {
  return 'kind' in item;
}

function hasDetails(entry: ProviderQuestionEntry): boolean {
  return (
    entry.expiresAt > Date.now() ||
    !!entry.result ||
    (entry.receipts.size > 0 && !!(entry.replyState || entry.endReason))
  );
}

function nativeText(entry: NativePromptEntry): string {
  if (entry.kind === 'permission') {
    const by = entry.subagent ? ` (sub-agent ${entry.subagent.type})` : '';
    return `${entry.tool} waits for your approval in the terminal${by}`;
  }
  if ('question' in entry)
    return entry.question.text ?? entry.question.parts.map((part) => part.text).join('\n');
  return hasDetails(entry)
    ? entry.questions.map((q) => q.question).join('\n')
    : 'Answer in terminal';
}

// The phone matches a push to a list item even when a restart assigned it a new request ID.
// Antigravity reuses a step number after /rewind, so the key needs the full ID with its call.
export function nativeToolUseId(entry: NativePromptEntry): string {
  if ('toolUseId' in entry) return entry.toolUseId;
  if (!('id' in entry)) return entry.requestId;
  const { sessionId, provider, providerSessionId, subagent, id } = entry;
  return createHash('sha256')
    .update(JSON.stringify([sessionId, provider, providerSessionId, subagent?.id, id]))
    .digest('hex');
}

function nativeParts(entry: NativePromptEntry): LiveQuestion['parts'] {
  if (entry.kind !== 'question') return;
  if ('expiresAt' in entry && !hasDetails(entry)) return;
  const parts =
    'question' in entry
      ? entry.question.parts
      : entry.questions.map(({ question, header, multiSelect, options }) => ({
          text: question,
          header,
          multiSelect,
          options,
        }));
  return parts.map(({ text, header, multiSelect, options }) => ({
    text,
    header,
    multiSelect,
    options: options.map(({ label, description }, index) => ({
      id: optionId(index),
      label,
      description,
    })),
  }));
}

function stale(): never {
  throw new ConflictError('Question or session changed. Refresh its status.');
}

function recordRead(target: { readAt: number | null }): { readAt: number } {
  target.readAt ??= Date.now();
  return { readAt: target.readAt };
}

@Injectable()
export class QuestionsService {
  private readonly runs = new Map<string, Run>();

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<ProjectStorage, 'getProject'> &
      Pick<TransactionalStorage, 'getAgentSync' | 'listAgentsSync' | 'listTracksSync'>,
    private readonly gate: ProjectWriteGate,
    private readonly sessions: SessionsService,
    private readonly terminals: TerminalSessionRegistry,
    private readonly pending: PendingAskUserQuestionService,
    private readonly delivery: QuestionDeliveryService,
    private readonly journal: ProjectChangeJournal,
    private readonly answers: QuestionAnswerService,
    @Optional() private readonly settings?: SettingsService,
    @Optional() private readonly events?: EventLogService,
  ) {
    // Capture the lifetime in the step of the hook, even if nobody is polling.
    this.pending.watchStarts((entry) => this.bindNative(entry));
    this.pending.watchSessionEnds((sessionId) => this.runs.get(sessionId)?.native.clear());
    this.pending.watchQuestionEnds((entry, _, end) => {
      if (entry.provider !== 'claude' && Array.isArray(end) && !entry.replyState)
        entry.result = providerResult(entry, end);
    });
    // A terminal receipt can arrive after any end, even after the next picker opens.
    this.answers.watchTerminalAnswers((data, answers) => {
      const run = data.sessionId && this.runs.get(data.sessionId);
      if (!run || run.projectId !== data.projectId) return;
      for (const entry of run.native.values()) {
        if (
          !('claudeSessionId' in entry) ||
          entry.claudeSessionId !== data.claudeSessionId ||
          entry.toolUseId !== data.toolUseId ||
          entry.result
        )
          continue;
        if (entry.questions.every(({ question }) => Object.hasOwn(answers, question)))
          entry.result = providerResult(entry, answers);
        return;
      }
    });
  }

  async ask(caller: QuestionCaller, input: AskQuestionInput): Promise<LiveQuestion> {
    const parsed = AskQuestionInputSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError('Invalid question');
    const data = parsed.data;
    const ids = new Set(data.choices?.map((choice) => choice.id));
    if (
      ids.size !== (data.choices?.length ?? 0) ||
      (data.recommendedChoiceId && !ids.has(data.recommendedChoiceId))
    )
      throw new ValidationError('Choice IDs must be unique and include the recommendation');
    const run = this.bind(caller);
    const project = await this.storage.getProject(run.projectId);
    const origin = this.requireCurrent(run);
    this.admit(run);
    let question = run.questions.get(data.requestKey);
    if (question) {
      if (!isDeepStrictEqual(question.input, data))
        throw new ConflictError('Request key already used for a different question');
    } else {
      question = createQuestion(data);
      run.questions.set(data.requestKey, question);
      this.recordChange(run, question, { code: 'opened' });
    }
    return this.view(run, question, project.name, 'Requester', origin);
  }

  /** A prompt without a current run of its session stays out of every list. */
  private bindNative(entry: NativePromptEntry): void {
    const { requestId, projectId, agentId, sessionId } = entry;
    if (!agentId) return;
    try {
      const session = this.sessions.getActiveSessionForAgent(agentId);
      if (session?.id !== sessionId) return;
      const { trackId } = this.storage.getAgentSync(agentId);
      const { startedAt } = session;
      const run = this.bind({ agentId, sessionId, projectId, trackId, startedAt });
      for (const [known, state] of run.native)
        if (!('receipts' in state) && !this.pending.hasEntry(sessionId, known))
          run.native.delete(known);
      run.native.set(requestId, 'receipts' in entry ? entry : { readAt: null });
    } catch (error) {
      logger.warn({ error, sessionId }, 'Failed to bind a native prompt to its session run');
    }
  }

  canPushNative(sessionId: string, requestId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || run.native.get(requestId)?.readAt !== null || !this.current(run)) return false;
    const entry = this.findNative(run, requestId);
    if (!entry || ('receipts' in entry && (entry.replyState || entry.result || entry.endReason)))
      return false;
    if (entry.kind !== 'permission' || entry.provider !== 'claude') return !entry.uncertain;
    // One alert serves all the permission prompts that wait in this terminal. Only an alert that
    // went out silences another prompt, so no reason to send none has to be remembered.
    const confirmed = this.pending.confirmedPermissions(sessionId);
    const isSilenced = confirmed.some((id) => {
      const other = run.native.get(id);
      return id !== requestId && other?.readAt === null && 'hasAlert' in other && other.hasAlert;
    });
    return confirmed.includes(requestId) && !isSilenced;
  }

  /** The push gate calls it in the same step as its last check, and when the alert was dropped. */
  noteAlert(sessionId: string, requestId: string, isOut: boolean): void {
    const state = this.runs.get(sessionId)?.native.get(requestId);
    if (state && !('receipts' in state)) state.hasAlert = isOut;
  }

  nativeBinding(entry: PendingAskUserQuestionEntry) {
    const run = this.runs.get(entry.sessionId);
    const native = run?.native.get(entry.requestId);
    if (
      !run ||
      native !== entry ||
      run.projectId !== entry.projectId ||
      run.agentId !== entry.agentId ||
      (entry.hook === 'lost' && !entry.replyState) ||
      entry.replyState === 'answered' ||
      entry.replyState === 'failed' ||
      !this.pending.isCurrent(entry) ||
      !this.current(run)
    )
      return undefined;
    return {
      runId: run.runId,
      requestId: entry.requestId,
      readAt: native.readAt,
      state: entry.replyState ?? ('ready' as const),
    };
  }

  async replyToAskQuestion(
    input: NativeReply,
    agentId: string,
    authorize: () => Promise<void>,
    senderName?: string,
    checkAccess?: () => void,
  ) {
    const run = this.runs.get(input.sessionId);
    const entry = this.pending.find(input.sessionId, input.toolUseId);
    const native = run?.native.get(input.requestId);
    if (
      !run ||
      run.runId !== input.runId ||
      run.agentId !== agentId ||
      run.projectId !== input.projectId ||
      entry?.requestId !== input.requestId ||
      native !== entry ||
      entry.replyState ||
      !this.nativeBinding(entry)
    )
      stale();
    if (entry.hook === 'waiting') {
      const { revision } = entry;
      await authorize();
      // A disconnect during the device check proves that no answer could leave this caller.
      const current = this.pending.getOpenQuestion(input.sessionId);
      if (current?.hook === 'lost' && current === entry && !current.replyState)
        return { status: 'failed' as const };
      const outcome = await this.actOnPicker(
        run,
        entry,
        'User',
        {
          sessionId: input.sessionId,
          runId: input.runId,
          revision,
          actionKey: randomUUID(),
          action: 'answer',
          parts: phoneParts(entry, input.reply),
        },
        checkAccess,
      );
      if (!outcome || outcome.status === 'terminal') stale();
      return {
        status:
          outcome.status === 'answered' || outcome.status === 'unknown'
            ? ('sent' as const)
            : outcome.status,
      };
    }
    checkAccess?.();
    this.admit(run);
    const text = withSenderFooter(legacyReplyText(entry, input.reply), senderName);
    // Claim synchronously. A possible write leaves this exact picker read-only.
    entry.replyState = 'sending';
    const status = await this.delivery.send({
      origin: run.terminal,
      projectId: run.projectId,
      agentId,
      ownerForward: false,
      text,
      nativeReply: { entry, authorize },
      allowed: () => {
        checkAccess?.();
        return this.canDeliver(run);
      },
    });
    if (status === 'sent' && this.pending.find(entry.sessionId, entry.toolUseId) === entry) {
      this.pending.clearByToolUseId(entry.sessionId, entry.toolUseId, 'replied_by_message');
    }
    entry.replyState = status === 'failed' ? undefined : 'uncertain';
    return { status };
  }

  async list(
    projectId: string,
    actor: Responder,
    sessionId?: string,
  ): Promise<{ items: LiveQuestion[]; operatorAnswers?: LiveQuestion[] }> {
    this.checkActor(actor);
    const project = await this.storage.getProject(projectId);
    const items: LiveQuestion[] = [];
    // The page can reload after an answer without ever having seen its request ID.
    // Keep only the ten most recent receipts and build their full views after selection.
    const recent: {
      run: Run;
      origin: Origin;
      item: Question | ProviderQuestionEntry;
      at: number;
    }[] = [];
    // Share roster reads only within this synchronous project snapshot. Writes always
    // resolve the current owner again, including at the point of delivery.
    const owners = new Map<string | null, string | null>();
    for (const run of this.runs.values()) {
      if (run.projectId !== projectId || (sessionId !== undefined && run.sessionId !== sessionId))
        continue;
      let origin: Origin | null = null;
      for (const item of this.openItems(run)) {
        origin ??= this.current(run);
        if (!origin) break;
        items.push(this.view(run, item, project.name, actor, origin, owners));
      }
      if (actor !== 'Web') continue;
      for (const item of [...run.questions.values(), ...run.native.values()]) {
        // The visible card checks the outcome once on disappearance. Keep it read-only
        // until the plugin reports or the original deadline passes, without holding the terminal.
        if (
          'provider' in item &&
          item.provider === 'opencode' &&
          item.endReason === 'answered' &&
          item.replyState === 'sending'
        ) {
          origin ??= this.current(run);
          if (!origin) break;
          items.push({ ...this.nativeView(run, item, project.name, actor, origin), state: 'open' });
          continue;
        }
        if (
          !('operatorAnswer' in item) ||
          !item.operatorAnswer ||
          item.result?.responder !== 'Operator'
        )
          continue;
        origin ??= this.current(run);
        if (!origin) break;
        recent.push({ run, origin, item, at: item.operatorAnswer.at });
        recent.sort((a, b) => b.at - a.at);
        if (recent.length > 10) recent.pop();
      }
    }
    items.sort((a, b) => a.createdAt - b.createdAt);
    if (!recent.length) return { items };
    return {
      items,
      operatorAnswers: recent.map(({ run, origin, item }) =>
        this.view(run, item, project.name, actor, origin, owners),
      ),
    };
  }

  /**
   * What `list` shows as open in these projects, oldest first and without its content. Each call
   * works out `answerBy` again, so never keep it.
   */
  waiting(projectIds: ReadonlySet<string>): WaitingPrompt[] {
    const waiting: WaitingPrompt[] = [];
    for (const run of this.runs.values()) {
      if (!projectIds.has(run.projectId)) continue;
      const open = this.openItems(run);
      if (open.length === 0 || !this.current(run)) continue;
      const { projectId, agentId, sessionId } = run;
      for (const item of open) {
        const { requestId, revision, createdAt } = item;
        waiting.push({
          requestId,
          revision,
          projectId,
          agentId,
          sessionId,
          createdAt,
          ...(isNative(item)
            ? {
                kind: item.kind,
                source: 'native' as const,
                provider: item.provider,
                subagent: 'subagent' in item && item.subagent !== null,
                uncertain: item.uncertain ?? false,
                answerBy: nativeAnswerBy(item),
              }
            : {
                kind: 'question' as const,
                source: 'agent' as const,
                provider: null,
                subagent: false,
                uncertain: false,
                answerBy: this.agentAnswerBy(item),
              }),
        });
      }
    }
    return waiting.sort((a, b) => a.createdAt - b.createdAt);
  }

  async get(projectId: string, requestId: string, actor: Responder): Promise<LiveQuestion> {
    this.checkActor(actor);
    const { run, item, projectName } = await this.lookup(projectId, requestId);
    return this.view(run, item, projectName, actor);
  }

  async status(caller: QuestionCaller, requestId: string): Promise<LiveQuestion> {
    const { run, item, projectName } = await this.lookup(caller.projectId, requestId);
    this.checkCaller(run, caller);
    return this.view(run, item, projectName, 'Requester');
  }

  async resolve(
    caller: QuestionCaller,
    requestId: string,
    input: ResolveQuestionInput,
  ): Promise<LiveQuestion> {
    const parsed = ResolveQuestionInputSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError('Invalid resolution');
    const { run, item, projectName } = await this.lookup(caller.projectId, requestId);
    this.checkCaller(run, caller);
    const question = this.requireDecidable(run, item);
    const data = parsed.data;
    const receipt: Receipt = { actor: 'Requester', input: data };
    const { origin, replayed } = this.checkReceipt(run, question, receipt);
    if (!replayed) {
      if (question.state !== 'open') stale();
      this.record(question, receipt);
      question.state = data.action === 'resolve' ? 'resolved' : 'withdrawn';
      question.delegated = false;
      this.recordChange(run, question, { code: question.state });
    }
    return this.view(run, question, projectName, 'Requester', origin);
  }

  markRead(
    input: Pick<LiveQuestion, 'projectId' | 'sessionId' | 'runId' | 'requestId'>,
    viewer: 'web' | { agentId: string },
  ): { readAt: number } {
    const run = this.runs.get(input.sessionId);
    if (!run) stale();
    if (run.projectId !== input.projectId)
      throw sessionProjectMismatch(input.sessionId, input.projectId);
    if (run.runId !== input.runId || (viewer !== 'web' && run.agentId !== viewer.agentId)) stale();
    this.admit(run);
    const entry = this.findNative(run, input.requestId);
    if (entry) {
      this.requireCurrent(run);
      return recordRead(run.native.get(entry.requestId)!);
    }
    const question = Array.from(run.questions.values()).find(
      (q) => q.requestId === input.requestId,
    );
    if (question?.state !== 'open') stale();
    this.requireCurrent(run);
    return recordRead(question);
  }

  async act(
    projectId: string,
    requestId: string,
    viewer: Responder,
    input: QuestionAction,
    phone?: { agentId: string; check(): void },
  ): Promise<LiveQuestion> {
    this.checkActor(viewer);
    const actor: QuestionActor = isOperator(viewer) ? 'Operator' : 'User';
    const parsed = QuestionActionSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError('Invalid question action');
    const data = parsed.data;
    const { run, item, projectName } = await this.lookup(projectId, requestId);
    if (data.sessionId !== run.sessionId || (phone && run.agentId !== phone.agentId)) stale();
    if (isNative(item) && 'receipts' in item) {
      await this.actOnPicker(run, item, viewer, data, phone?.check);
      return this.view(run, item, projectName, viewer);
    }
    phone?.check();
    const question = this.requireDecidable(run, item);
    if ('parts' in data) throw new ValidationError('Parts require a provider question');
    const receipt = { actor, caller: receiptOwner(viewer), input: data };
    const { origin, replayed } = this.checkReceipt(run, question, receipt);
    if (replayed) return this.view(run, question, projectName, viewer, origin);
    const original = question.input;
    const owner = data.action === 'escalate' ? this.owner(run, origin.track) : null;
    const basis = this.operatorBasis(projectId, question, viewer);
    if (!this.actions(question, viewer, owner, basis).includes(data.action))
      throw new ForbiddenError('Action is not permitted for this question');
    const choice =
      'choiceId' in data ? original.choices?.find((c) => c.id === data.choiceId) : null;
    if ('choiceId' in data && !choice) throw new ValidationError('Unknown choice');

    // No yield between revision/permission checks and the decision. A duplicate during
    // notification can see the recorded answer but cannot schedule a second write.
    this.record(question, receipt);
    switch (data.action) {
      case 'delegate':
      case 'keep':
      case 'unkeep':
      case 'revoke':
        Object.assign(question, delegation(data.action));
        this.recordChange(run, question, {
          code: data.action === 'unkeep' ? 'unkept' : question.delegated ? 'delegated' : 'revoked',
        });
        break;
      case 'escalate': {
        if (!owner) stale();
        question.escalation = 'sending';
        this.recordChange(run, question, { code: 'escalated' });
        await this.deliver(
          run,
          question,
          {
            projectId,
            agentId: owner,
            origin: run.terminal,
            ownerForward: true,
            text:
              `[Question ${requestId} from agent ${run.agentId}] Please advise the requester. The question remains open.\n` +
              JSON.stringify({
                text: original.text,
                choices: original.choices,
                recommendedChoiceId: original.recommendedChoiceId,
              }),
            allowed: () =>
              this.canDeliver(run) && question.state === 'open' && this.owner(run) === owner,
          },
          (outcome) => {
            question.escalation = outcome;
            if (
              outcome === 'sent' &&
              question.state === 'open' &&
              this.current(run) &&
              this.gate.isWritable(projectId) &&
              !this.gate.isDeleting(projectId)
            )
              recordRead(question);
          },
        );
        // Delivery is final even if the original run or its write authority ended in flight.
        const current = this.current(run);
        if (!current) {
          return { ...this.view(run, question, projectName, viewer, origin), actions: [] };
        }
        return this.view(run, question, projectName, viewer, current);
      }
      case 'answer':
        question.state = 'answered';
        question.delegated = false;
        question.result = {
          responder: actor,
          actionKey: data.actionKey,
          choiceId: choice?.id ?? null,
          text: 'text' in data ? data.text : choice!.label,
        };
        this.attribute(run, question, receipt.caller, basis);
        this.recordChange(run, question, { code: 'answered' });
        await this.notify(run, question);
        break;
      case 'retryNotice':
        await this.notify(run, question);
        break;
    }
    return this.view(run, question, projectName, viewer);
  }

  // Called after the last wait, in the same step as the revision and write gate checks.
  private operatorBasis(
    projectId: string,
    item: Question | NativePromptEntry,
    viewer: Viewer,
  ): Basis | undefined {
    if (!isOperator(viewer)) return;
    if (isNative(item)) {
      if (
        item.kind !== 'question' ||
        !('receipts' in item) ||
        item.hook !== 'waiting' ||
        nativeAnswerBy(item) === 'terminal' ||
        !this.pending.isCurrent(item)
      )
        return;
    } else if (item.state !== 'open' || item.input.userOnly) return;
    if (item.kept) return;
    if (typeof viewer === 'object' && viewer.kind === 'oauth') {
      const access = viewer.access();
      if (access === 'read') return;
      if (item.delegated) return 'question';
      if (
        access === 'forwarded' ||
        (access === 'routine' && this.settings?.isOperatorRoutineAnswersEnabled(projectId))
      )
        return 'project';
      return;
    }
    if (typeof viewer === 'object' && viewer.isAdmitted?.() === false) return;
    return item.delegated ? 'question' : undefined;
  }

  private attribute(
    run: Run,
    item: Question | ProviderQuestionEntry,
    caller: Receipt['caller'],
    basis: Basis | undefined,
  ) {
    if (!basis) return;
    const { projectId, sessionId, agentId, runId } = run;
    const answer = {
      basis,
      at: Date.now(),
      ...(caller?.kind === 'oauth' &&
        caller.connectionId && {
          reference: createHash('sha256')
            .update(caller.connectionId)
            .digest('hex')
            .slice(0, 8)
            .toUpperCase(),
        }),
    };
    item.operatorAnswer = answer;
    void this.events
      ?.recordPublished({
        name: 'operator.question.answered',
        payload: { projectId, sessionId, agentId, runId, requestId: item.requestId, ...answer },
      })
      .catch(() => logger.warn('Could not log operator answer'));
  }

  private pickerActions(
    entry: ProviderQuestionEntry,
    actor: Viewer,
    basis: 'project' | 'question' | undefined,
  ): LiveQuestion['actions'] {
    if (
      actor === 'Requester' ||
      entry.hook !== 'waiting' ||
      entry.replyState ||
      !this.pending.isCurrent(entry)
    )
      return [];
    if (isOperator(actor)) return basis ? ['answer'] : [];
    return ['answer', ...delegationControls(actor, entry)];
  }

  /** The legacy picker and multipart answers share this synchronous check and claim. */
  private async actOnPicker(
    run: Run,
    entry: ProviderQuestionEntry,
    viewer: Responder,
    input: QuestionAction,
    checkAccess?: () => void,
  ): Promise<QuestionAnswerResult | undefined> {
    checkAccess?.();
    const actor: QuestionActor = isOperator(viewer) ? 'Operator' : 'User';
    if (input.actionKey === TERMINAL_KEY) throw new ValidationError('Reserved action key');
    const receipt = { actor, caller: receiptOwner(viewer), input };
    const { replayed } = this.checkReceipt(run, entry, receipt);
    if (replayed) return;
    if (entry.replyState || entry.endReason) stale();
    const basis = this.operatorBasis(run.projectId, entry, viewer);
    if (!this.pickerActions(entry, viewer, basis).includes(input.action))
      throw new ForbiddenError('Action is not permitted for this question');
    if (input.action !== 'answer') {
      entry.receipts.set(input.actionKey, receipt);
      const { delegated, kept } = delegation(input.action);
      this.pending.setDelegated(entry, delegated, kept);
      return;
    }
    const answers = providerAnswers(entry, input);
    entry.receipts.set(input.actionKey, receipt);
    const outcome = await this.answers.answer(
      entry,
      answers,
      (actual) => {
        if (actual.status === 'answered') this.attribute(run, entry, receipt.caller, basis);
        entry.result =
          actual.status === 'terminal'
            ? providerResult(entry, actual.answers)
            : providerResult(
                entry,
                actual.answers,
                actual.status === 'unknown' && actor === 'Operator' ? 'Unknown' : actor,
                input.actionKey,
                'choiceId' in input ? input.choiceId : null,
              );
      },
      actor,
    );
    if (outcome.status === 'failed') {
      entry.replyState = 'failed';
      this.pending.setHook(entry, 'lost');
    }
    return outcome;
  }

  private notify(run: Run, question: Question): Promise<void> {
    question.notice = 'sending';
    const message = {
      projectId: run.projectId,
      agentId: run.agentId,
      origin: run.terminal,
      ownerForward: false,
      text: `[Question ${question.requestId}] ${question.result!.responder} answered. Read the decision with devchain_question_status.`,
      allowed: () => this.canDeliver(run),
    };
    return this.deliver(run, question, message, (outcome) => {
      question.notice = outcome;
    });
  }

  /**
   * Resolves when the message has an outcome, or when it waits for a clear prompt. Then it
   * stays `sending`, and `settle` runs later. The outcome belongs to the decision that sent the
   * message, also when the question changed since.
   */
  private async deliver(
    run: Run,
    question: Question,
    message: Parameters<QuestionDeliveryService['send']>[0],
    settle: (outcome: Awaited<ReturnType<QuestionDeliveryService['send']>>) => void,
  ): Promise<void> {
    const { revision } = question;
    await new Promise<void>((resolve, reject) => {
      this.delivery
        .send({ ...message, onHeld: resolve })
        .then((reason) => {
          this.recordChange(run, question, { code: 'delivery', reason }, revision);
          settle(reason);
        })
        .then(resolve, reject);
    });
  }

  private recordChange(
    run: Run,
    question: Question,
    step: QuestionStep,
    revision = question.revision,
  ): void {
    const { projectId, trackId, agentId, sessionId, runId } = run;
    this.journal.append(projectId, {
      kind: 'question',
      ...step,
      ref: question.requestId,
      trackId,
      counters: { revision },
      related: { agentId, sessionId, runId },
    });
  }

  private canDeliver(run: Run): boolean {
    this.admit(run);
    return !!this.current(run);
  }

  private admit(run: Run): void {
    this.gate.assertWritable(run.projectId);
    this.gate.assertNotDeleting(run.projectId);
  }

  private checkActor(actor: Responder): void {
    if (!isUser(actor) && !isOperator(actor)) throw new ForbiddenError('Invalid responder');
  }

  private requireDecidable(run: Run, item: Question | NativePromptEntry): Question {
    if (!isNative(item)) return item;
    this.requireCurrent(run);
    this.admit(run);
    throw new ForbiddenError('Answer in the provider terminal');
  }

  private checkReceipt(run: Run, question: Question | ProviderQuestionEntry, receipt: Receipt) {
    const origin = this.requireCurrent(run);
    this.admit(run);
    const { runId, revision, actionKey } = receipt.input;
    if (runId !== run.runId) stale();
    const previous = question.receipts.get(actionKey);
    if (previous) {
      if (receipt.caller?.kind === 'oauth' || !isDeepStrictEqual(previous, receipt))
        throw new ConflictError('Action key already used');
      return { origin, replayed: true };
    }
    if (revision !== question.revision) stale();
    return { origin, replayed: false };
  }

  private record(question: Question, receipt: Receipt): void {
    question.receipts.set(receipt.input.actionKey, receipt);
    question.revision++;
  }

  private canEscalate(question: Question, actor: Viewer): boolean {
    return (
      isUser(actor) &&
      question.state === 'open' &&
      !question.input.userOnly &&
      (question.escalation === 'none' || question.escalation === 'failed')
    );
  }

  private actions(
    question: Question,
    actor: Viewer,
    owner: string | null,
    basis: 'project' | 'question' | undefined,
  ): LiveQuestion['actions'] {
    if (actor === 'Requester') return [];
    if (question.state !== 'open')
      return isUser(actor) && question.notice === 'failed' ? ['retryNotice'] : [];
    const userOnly = question.input.userOnly;
    if (isOperator(actor)) return basis ? ['answer'] : [];
    const actions: LiveQuestion['actions'] = ['answer'];
    if (!userOnly) {
      actions.push(...delegationControls(actor, question));
      if (owner && this.canEscalate(question, actor)) actions.push('escalate');
    }
    return actions;
  }

  private track(run: Run): Track | undefined {
    if (run.trackId === null) return;
    return this.storage
      .listTracksSync(run.projectId)
      .find((t) => t.id === run.trackId && t.projectId === run.projectId && t.status === 'active');
  }

  private owner(
    run: Run,
    track = this.track(run),
    owners?: Map<string | null, string | null>,
  ): string | null {
    let ownerId = owners?.get(run.trackId);
    if (ownerId === undefined) {
      ownerId = this.scopeOwner(run, track);
      owners?.set(run.trackId, ownerId);
    }
    return ownerId === run.agentId ? null : ownerId;
  }

  private scopeOwner(run: Run, track: Track | undefined): string | null {
    if (run.trackId !== null && !track?.ownerAgentId) return null;
    const scope = track ? { trackId: track.id } : 'main';
    const candidates = this.storage
      .listAgentsSync(run.projectId, scope, ALL_PROJECT_ROWS)
      .items.filter(
        (a) =>
          a.projectId === run.projectId &&
          a.trackId === run.trackId &&
          (track ? a.id === track.ownerAgentId : a.isProjectOwner),
      );
    const [owner] = candidates;
    return candidates.length === 1 && !owner.disabled ? owner.id : null;
  }

  private checkCaller(run: Run, caller: QuestionCaller): void {
    if (
      caller.agentId !== run.agentId ||
      caller.projectId !== run.projectId ||
      caller.trackId !== run.trackId ||
      caller.sessionId !== run.sessionId ||
      caller.startedAt !== run.startedAt
    )
      throw new ForbiddenError('Question belongs to a different requester');
  }

  private bind(caller: QuestionCaller): Run {
    const existing = this.runs.get(caller.sessionId);
    if (existing) {
      this.checkCaller(existing, caller);
      this.requireCurrent(existing);
      return existing;
    }
    const terminal = this.terminals.get(caller.sessionId);
    if (!terminal) stale();
    const run: Run = {
      ...caller,
      runId: randomUUID(),
      terminal,
      questions: new Map(),
      native: new Map(),
    };
    this.requireCurrent(run);
    this.runs.set(run.sessionId, run);
    terminal.disposedSignal.addEventListener(
      'abort',
      () => {
        this.runs.delete(run.sessionId);
        for (const question of run.questions.values()) {
          if (isUnsettled(question)) this.recordChange(run, question, { code: 'gone' });
        }
        this.pending.clearBySession(run.sessionId);
      },
      { once: true },
    );
    return run;
  }

  private current(run: Run): Origin | null {
    if (run.terminal.disposedSignal.aborted || this.terminals.get(run.sessionId) !== run.terminal)
      return null;
    const session = this.sessions.getActiveSessionForAgent(run.agentId);
    if (
      session?.status !== 'running' ||
      session.id !== run.sessionId ||
      session.agentId !== run.agentId ||
      session.startedAt !== run.startedAt ||
      session.tmuxSessionId !== run.terminal.tmuxSessionName
    )
      return null;
    try {
      const agent = this.storage.getAgentSync(run.agentId);
      const track = this.track(run);
      if (
        agent.id !== run.agentId ||
        agent.projectId !== run.projectId ||
        agent.trackId !== run.trackId ||
        agent.disabled ||
        (run.trackId !== null && !track)
      )
        return null;
      return { agent, track };
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  private requireCurrent(run: Run) {
    return this.current(run) ?? stale();
  }

  /** The open native prompts that started in this run. */
  private nativeEntries(run: Run): NativePromptEntry[] {
    return (
      this.pending
        .getOpenEntries(run.sessionId)
        // The plugin can confirm a reply before the database drops the running tool.
        .filter(
          (entry) =>
            run.native.has(entry.requestId) &&
            !('receipts' in entry && entry.provider === 'opencode' && entry.result),
        )
    );
  }

  private openItems(run: Run): Array<Question | NativePromptEntry> {
    const asked = [...run.questions.values()].filter(({ state }) => state === 'open');
    return [...asked, ...this.nativeEntries(run)];
  }

  private agentAnswerBy({ delegated }: Question): 'operator' | 'user' {
    return delegated ? 'operator' : 'user';
  }

  private findNative(run: Run, requestId: string): NativePromptEntry | undefined {
    return this.nativeEntries(run).find((entry) => entry.requestId === requestId);
  }

  private async lookup(projectId: string, requestId: string) {
    for (const run of this.runs.values()) {
      if (run.projectId !== projectId) continue;
      const saved = run.native.get(requestId);
      if (saved && 'receipts' in saved) {
        const { name: projectName } = await this.storage.getProject(projectId);
        if (run.native.get(requestId) !== saved) throw new NotFoundError('Question');
        return { run, item: saved, projectName };
      }
      for (const item of [...run.questions.values(), ...this.nativeEntries(run)]) {
        if (item.requestId !== requestId) continue;
        const { name: projectName } = await this.storage.getProject(projectId);
        if (!isNative(item)) return { run, item, projectName };
        // The prompt can change or end during the read.
        const native = this.findNative(run, requestId);
        if (!native) throw new NotFoundError('Question');
        return { run, item: native, projectName };
      }
    }
    throw new NotFoundError('Question');
  }

  private view(
    run: Run,
    item: Question | NativePromptEntry,
    projectName: string,
    actor: Viewer,
    origin: Origin = this.requireCurrent(run),
    owners?: Map<string | null, string | null>,
  ): LiveQuestion {
    if (isNative(item)) return this.nativeView(run, item, projectName, actor, origin);
    const { agent, track } = origin;
    const owner = this.canEscalate(item, actor) ? this.owner(run, track, owners) : null;
    const actions = this.actions(
      item,
      actor,
      owner,
      this.operatorBasis(run.projectId, item, actor),
    );
    const { input, requestId, createdAt, state, revision, delegated, escalation, notice, result } =
      item;
    return {
      requestId,
      createdAt,
      ...(isUser(actor) && { readAt: item.readAt }),
      ...webFields(actor, item),
      state,
      revision,
      delegated,
      escalation,
      notice,
      result: result && { ...result },
      projectId: run.projectId,
      projectName,
      agentId: run.agentId,
      agentName: agent.name,
      trackId: run.trackId,
      trackName: track?.name ?? 'Main',
      sessionId: run.sessionId,
      runId: run.runId,
      source: 'agent',
      toolUseId: null,
      text: input.text,
      choices: input.choices?.map((c) => ({ ...c })) ?? [],
      recommendedChoiceId: input.recommendedChoiceId ?? null,
      userOnly: !!input.userOnly,
      actions,
      // Installed phones read the view of the user, so that one keeps its fields.
      ...(isOperator(actor) &&
        state === 'open' && {
          answerBy: actions.includes('answer') ? ('operator' as const) : ('user' as const),
        }),
    };
  }

  private nativeView(
    run: Run,
    entry: NativePromptEntry,
    projectName: string,
    actor: Viewer,
    { agent, track }: Origin,
  ): LiveQuestion {
    const { requestId, createdAt, revision, kind, provider } = entry;
    const native = run.native.get(requestId);
    const picker = 'receipts' in entry ? entry : undefined;
    const actions = picker
      ? this.pickerActions(picker, actor, this.operatorBasis(run.projectId, picker, actor))
      : [];
    const answerBy = nativeAnswerBy(entry);
    const answered = picker?.result || picker?.endReason === 'answered';
    const notice = picker?.hook && picker.replyState !== 'answered' ? picker.replyState : undefined;
    return {
      requestId,
      createdAt,
      ...(isUser(actor) && { readAt: native?.readAt ?? null }),
      ...webFields(actor, picker),
      state: answered ? 'answered' : picker?.endReason ? 'resolved' : 'open',
      revision,
      delegated: picker?.delegated ?? false,
      escalation: 'none',
      notice: picker?.result ? 'sent' : (notice ?? 'none'),
      result: picker?.result ? structuredClone(picker.result) : null,
      projectId: run.projectId,
      projectName,
      agentId: run.agentId,
      agentName: agent.name,
      trackId: run.trackId,
      trackName: track?.name ?? 'Main',
      sessionId: run.sessionId,
      runId: run.runId,
      source: 'native',
      toolUseId:
        actor === 'User' ? nativeToolUseId(entry) : 'toolUseId' in entry ? entry.toolUseId : null,
      parts: nativeParts(entry),
      text: nativeText(entry),
      choices: [],
      recommendedChoiceId: null,
      userOnly: picker?.hook !== 'waiting',
      actions,
      kind,
      provider,
      subagent: 'subagent' in entry && entry.subagent ? { ...entry.subagent } : null,
      ...(entry.kind === 'permission' && {
        tool: entry.tool,
        requests: entry.requests,
      }),
      ...(!picker?.endReason && entry.uncertain !== undefined && { uncertain: entry.uncertain }),
      answerBy:
        isOperator(actor) && answerBy !== 'terminal'
          ? actions.includes('answer')
            ? 'operator'
            : 'user'
          : answerBy,
    };
  }
}
