import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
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
import { withSenderFooter } from '../agent-message-delivery/sender-footer';
import type { EventPayload } from '../events/catalog';
import { OnCatalogEvent } from '../events/catalog/on-catalog-event';
import {
  PendingAskUserQuestionService,
  type PendingAskUserQuestionEntry,
} from '../hooks/services/pending-ask-user-question.service';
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
import { QuestionDeliveryService } from './question-delivery.service';

export type QuestionActor = NonNullable<LiveQuestion['result']>['responder'];
export interface QuestionCaller {
  projectId: string;
  trackId: string | null;
  agentId: string;
  sessionId: string;
  startedAt: string;
}

interface Origin {
  agent: Agent;
  track?: Track;
}

interface Run extends QuestionCaller {
  runId: string;
  terminal: TerminalSession;
  questions: Map<string, Question>;
}

interface NativeReply {
  projectId: string;
  sessionId: string;
  runId: string;
  requestId: string;
  toolUseId: string;
  reply: { action: 'skip' } | { action: 'submit'; selection: number[][] };
}

function nativeAnswer(entry: PendingAskUserQuestionEntry, reply: NativeReply['reply']): string {
  if (reply.action === 'skip') return 'Skip (no preference)';
  if (reply.selection.length !== entry.questions.length)
    throw new ValidationError('Incomplete selection');
  const text = entry.questions
    .map(({ header, options, multiSelect }, i) => {
      const chosen = reply.selection[i];
      if (
        !chosen.length ||
        (!multiSelect && chosen.length !== 1) ||
        new Set(chosen).size !== chosen.length ||
        chosen.some((index) => !Number.isInteger(index) || !options[index])
      )
        throw new ValidationError('Invalid selection');
      return `${header} → ${chosen.map((index) => options[index].label).join(', ')}`;
    })
    .join('; ');
  if (/\p{Cc}/u.test(text)) throw new ValidationError('Answer this question in the terminal');
  return text;
}

type Receipt = { actor: QuestionActor | 'Requester'; input: QuestionAction | ResolveQuestionInput };
interface Question {
  requestId: string;
  createdAt: number;
  readAt: number | null;
  source:
    | { type: 'agent'; input: AskQuestionInput }
    | {
        type: 'native';
        toolUseId: string;
        replyState?: 'sending' | 'uncertain';
        entry: WeakRef<PendingAskUserQuestionEntry>;
      };
  revision: number;
  state: LiveQuestion['state'];
  delegated: boolean;
  escalation: LiveQuestion['escalation'];
  result: LiveQuestion['result'];
  notice: LiveQuestion['notice'];
  receipts: Map<string, Receipt>;
}

function createQuestion(source: Question['source'], createdAt = Date.now()): Question {
  return {
    requestId: randomUUID(),
    createdAt,
    readAt: null,
    source,
    revision: 1,
    state: 'open',
    delegated: false,
    escalation: 'none',
    result: null,
    notice: 'none',
    receipts: new Map(),
  };
}

function stale(): never {
  throw new ConflictError('Question or session changed. Refresh its status.');
}

function recordRead(question: Question): { readAt: number } {
  question.readAt ??= Date.now();
  return { readAt: question.readAt };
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
  ) {}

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
    const key = 'agent:' + data.requestKey;
    let question = run.questions.get(key);
    if (question) {
      if (question.source.type !== 'agent' || !isDeepStrictEqual(question.source.input, data))
        throw new ConflictError('Request key already used for a different question');
    } else {
      question = createQuestion({ type: 'agent', input: data });
      run.questions.set(key, question);
    }
    return this.view(run, question, project.name, 'Requester', origin);
  }

  // Capture the lifetime synchronously while the hook is published, even if nobody is polling.
  @OnCatalogEvent('claude.hooks.ask_user_question.pending')
  onNative(payload: EventPayload<'claude.hooks.ask_user_question.pending'>): void {
    const { agentId, sessionId, toolUseId, projectId } = payload;
    if (!agentId || !sessionId) return;
    const entry = this.pending.find(sessionId, toolUseId);
    const session = this.sessions.getActiveSessionForAgent(agentId);
    if (
      !entry ||
      entry.projectId !== projectId ||
      entry.agentId !== agentId ||
      entry.claudeSessionId !== payload.claudeSessionId ||
      session?.id !== sessionId
    )
      return;
    const agent = this.storage.getAgentSync(agentId);
    const run = this.bind({
      agentId,
      sessionId,
      projectId,
      trackId: agent.trackId,
      startedAt: session.startedAt,
    });
    const key = 'native:' + toolUseId;
    const previous = run.questions.get(key)?.source;
    if (previous?.type === 'native') {
      // Replaying a closed hook must not put the terminal back on hold.
      if (previous.entry.deref() !== entry) this.pending.clearByToolUseId(sessionId, toolUseId);
      return;
    }
    run.questions.set(
      key,
      createQuestion({ type: 'native', toolUseId, entry: new WeakRef(entry) }, entry.createdAt),
    );
  }

  nativeBinding(entry: PendingAskUserQuestionEntry) {
    const run = this.runs.get(entry.sessionId);
    const question = run?.questions.get('native:' + entry.toolUseId);
    if (
      !run ||
      run.projectId !== entry.projectId ||
      run.agentId !== entry.agentId ||
      question?.source.type !== 'native' ||
      question.source.entry.deref() !== entry ||
      !this.pending.isCurrent(entry) ||
      !this.current(run)
    )
      return undefined;
    return {
      runId: run.runId,
      requestId: question.requestId,
      readAt: question.readAt,
      state: question.source.replyState ?? ('ready' as const),
    };
  }

  async replyToAskQuestion(
    input: NativeReply,
    agentId: string,
    authorize: () => Promise<void>,
    senderName?: string,
  ) {
    const run = this.runs.get(input.sessionId);
    const question = run?.questions.get('native:' + input.toolUseId);
    const source = question?.source;
    if (
      !run ||
      run.runId !== input.runId ||
      run.agentId !== agentId ||
      run.projectId !== input.projectId ||
      question?.requestId !== input.requestId ||
      source?.type !== 'native' ||
      source.replyState
    )
      stale();
    const entry = source.entry.deref();
    if (!entry || !this.nativeBinding(entry)) stale();
    this.admit(run);
    const text = withSenderFooter(nativeAnswer(entry, input.reply), senderName);
    // Claim synchronously. A possible write leaves this exact picker read-only.
    source.replyState = 'sending';
    const status = await this.delivery.send({
      origin: run.terminal,
      projectId: run.projectId,
      agentId,
      ownerForward: false,
      text,
      nativeReply: { entry, authorize },
      allowed: () => this.canDeliver(run),
    });
    if (status === 'sent' && this.pending.find(entry.sessionId, entry.toolUseId) === entry) {
      this.pending.clearByToolUseId(entry.sessionId, entry.toolUseId);
    }
    source.replyState = status === 'failed' ? undefined : 'uncertain';
    return { status };
  }

  async list(
    projectId: string,
    actor: QuestionActor,
    sessionId?: string,
  ): Promise<{ items: LiveQuestion[] }> {
    this.checkActor(actor);
    const project = await this.storage.getProject(projectId);
    const items: LiveQuestion[] = [];
    // Share roster reads only within this synchronous project snapshot. Writes always
    // resolve the current owner again, including at the point of delivery.
    const owners = new Map<string | null, string | null>();
    for (const run of this.runs.values()) {
      if (run.projectId !== projectId || (sessionId !== undefined && run.sessionId !== sessionId))
        continue;
      let origin: Origin | null = null;
      for (const question of run.questions.values()) {
        if (question.state !== 'open' || !this.present(run, question)) continue;
        origin ??= this.current(run);
        if (!origin) break;
        items.push(this.view(run, question, project.name, actor, origin, owners));
      }
    }
    return { items: items.sort((a, b) => a.createdAt - b.createdAt) };
  }

  async get(projectId: string, requestId: string, actor: QuestionActor): Promise<LiveQuestion> {
    this.checkActor(actor);
    const { run, question, projectName } = await this.lookup(projectId, requestId);
    return this.view(run, question, projectName, actor);
  }

  async status(caller: QuestionCaller, requestId: string): Promise<LiveQuestion> {
    const { run, question, projectName } = await this.lookup(caller.projectId, requestId);
    this.checkCaller(run, caller);
    return this.view(run, question, projectName, 'Requester');
  }

  async resolve(
    caller: QuestionCaller,
    requestId: string,
    input: ResolveQuestionInput,
  ): Promise<LiveQuestion> {
    const parsed = ResolveQuestionInputSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError('Invalid resolution');
    const { run, question, projectName } = await this.lookup(caller.projectId, requestId);
    this.checkCaller(run, caller);
    const data = parsed.data;
    const receipt: Receipt = { actor: 'Requester', input: data };
    const { origin, replayed } = this.checkReceipt(run, question, receipt);
    if (!replayed) {
      if (question.state !== 'open') stale();
      this.record(question, receipt);
      question.state = data.action === 'resolve' ? 'resolved' : 'withdrawn';
      question.delegated = false;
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
    const question = Array.from(run.questions.values()).find(
      (q) => q.requestId === input.requestId,
    );
    if (!question || question.state !== 'open') stale();
    if (viewer !== 'web' && question.source.type === 'native') {
      const entry = question.source.entry.deref();
      if (!entry || this.nativeBinding(entry)?.requestId !== question.requestId) stale();
    } else {
      this.requireCurrent(run);
      if (!this.present(run, question)) stale();
    }
    return recordRead(question);
  }

  async act(
    projectId: string,
    requestId: string,
    actor: QuestionActor,
    input: QuestionAction,
  ): Promise<LiveQuestion> {
    this.checkActor(actor);
    const parsed = QuestionActionSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError('Invalid question action');
    const data = parsed.data;
    const { run, question, projectName } = await this.lookup(projectId, requestId);
    if (data.sessionId !== run.sessionId) stale();
    const receipt = { actor, input: data };
    const { origin, replayed } = this.checkReceipt(run, question, receipt);
    if (replayed) return this.view(run, question, projectName, actor, origin);
    if (question.source.type !== 'agent')
      throw new ForbiddenError('Answer in the provider terminal');
    const original = question.source.input;
    const owner = data.action === 'escalate' ? this.owner(run, origin.track) : null;
    if (!this.actions(question, actor, owner).includes(data.action))
      throw new ForbiddenError('Action is not permitted for this question');
    const choice =
      'choiceId' in data ? original.choices?.find((c) => c.id === data.choiceId) : null;
    if ('choiceId' in data && !choice) throw new ValidationError('Unknown choice');

    // No yield between revision/permission checks and the decision. A duplicate during
    // notification can see the recorded answer but cannot schedule a second write.
    this.record(question, receipt);
    switch (data.action) {
      case 'delegate':
      case 'revoke':
        question.delegated = data.action === 'delegate';
        break;
      case 'escalate': {
        if (!owner) stale();
        question.escalation = 'sending';
        question.escalation = await this.delivery.send({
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
        });
        // Delivery is final even if the original run or its write authority ended in flight.
        const current = this.current(run);
        if (!current) {
          return { ...this.view(run, question, projectName, actor, origin), actions: [] };
        }
        if (
          question.escalation === 'sent' &&
          question.state === 'open' &&
          this.gate.isWritable(projectId) &&
          !this.gate.isDeleting(projectId)
        )
          recordRead(question);
        return this.view(run, question, projectName, actor, current);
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
        question.notice = await this.notify(run, question);
        break;
      case 'retryNotice':
        question.notice = await this.notify(run, question);
        break;
    }
    return this.view(run, question, projectName, actor);
  }

  private notify(run: Run, question: Question) {
    question.notice = 'sending';
    return this.delivery.send({
      projectId: run.projectId,
      agentId: run.agentId,
      origin: run.terminal,
      ownerForward: false,
      text: `[Question ${question.requestId}] ${question.result!.responder} answered. Read the decision with devchain_question_status.`,
      allowed: () => this.canDeliver(run),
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

  private checkActor(actor: QuestionActor): void {
    if (actor !== 'User' && actor !== 'Operator') throw new ForbiddenError('Invalid responder');
  }

  private checkReceipt(run: Run, question: Question, receipt: Receipt) {
    const origin = this.requireCurrent(run);
    this.admit(run);
    if (question.source.type !== 'agent')
      throw new ForbiddenError('Answer in the provider terminal');
    const { runId, revision, actionKey } = receipt.input;
    if (runId !== run.runId) stale();
    const previous = question.receipts.get(actionKey);
    if (previous) {
      if (!isDeepStrictEqual(previous, receipt)) throw new ConflictError('Action key already used');
      return { origin, replayed: true };
    }
    if (revision !== question.revision) stale();
    return { origin, replayed: false };
  }

  private record(question: Question, receipt: Receipt): void {
    question.receipts.set(receipt.input.actionKey, receipt);
    question.revision++;
  }

  private canEscalate(question: Question, actor: Receipt['actor']): boolean {
    return (
      actor === 'User' &&
      question.state === 'open' &&
      question.source.type === 'agent' &&
      !question.source.input.userOnly &&
      (question.escalation === 'none' || question.escalation === 'failed')
    );
  }

  private actions(
    question: Question,
    actor: Receipt['actor'],
    owner: string | null,
  ): LiveQuestion['actions'] {
    if (question.source.type === 'native' || actor === 'Requester') return [];
    if (question.state !== 'open')
      return actor === 'User' && question.notice === 'failed' ? ['retryNotice'] : [];
    const userOnly = question.source.input.userOnly;
    if (actor === 'Operator') return question.delegated && !userOnly ? ['answer'] : [];
    const actions: LiveQuestion['actions'] = ['answer'];
    if (!userOnly) {
      actions.push(question.delegated ? 'revoke' : 'delegate');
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
    const run: Run = { ...caller, runId: randomUUID(), terminal, questions: new Map() };
    this.requireCurrent(run);
    this.runs.set(run.sessionId, run);
    terminal.disposedSignal.addEventListener(
      'abort',
      () => {
        this.runs.delete(run.sessionId);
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

  private present(run: Run, question: Question): boolean {
    if (question.source.type === 'agent') return true;
    const entry = question.source.entry.deref();
    return !!entry && this.pending.find(run.sessionId, question.source.toolUseId) === entry;
  }

  private async lookup(projectId: string, requestId: string) {
    for (const run of this.runs.values()) {
      if (run.projectId !== projectId) continue;
      for (const question of run.questions.values()) {
        if (question.requestId !== requestId || !this.present(run, question)) continue;
        const project = await this.storage.getProject(projectId);
        return { run, question, projectName: project.name };
      }
    }
    throw new NotFoundError('Question');
  }

  private view(
    run: Run,
    question: Question,
    projectName: string,
    actor: Receipt['actor'],
    { agent, track }: Origin = this.requireCurrent(run),
    owners?: Map<string | null, string | null>,
  ): LiveQuestion {
    const owner = this.canEscalate(question, actor) ? this.owner(run, track, owners) : null;
    if (!this.present(run, question)) throw new NotFoundError('Question');
    const { source, requestId, createdAt, state, revision, delegated, escalation, notice, result } =
      question;
    const input = source.type === 'agent' ? source.input : undefined;
    const native = source.type === 'native' ? source.entry.deref() : undefined;
    return {
      requestId,
      createdAt,
      ...(actor === 'User' ? { readAt: question.readAt } : {}),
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
      source: source.type,
      toolUseId: native?.toolUseId ?? null,
      text:
        input?.text ??
        (native && native.expiresAt > Date.now()
          ? native.questions.map((q) => q.question).join('\n')
          : 'Answer in terminal'),
      choices: input?.choices?.map((c) => ({ ...c })) ?? [],
      recommendedChoiceId: input?.recommendedChoiceId ?? null,
      userOnly: !input || !!input.userOnly,
      actions: this.actions(question, actor, owner),
    };
  }
}
