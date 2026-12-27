import { Injectable, Optional } from '@nestjs/common';
import { createLogger } from '../../../../common/logging/logger';
import { waitWithSignal } from '../../../../common/wait-with-signal';
import {
  PENDING_ASK_QUESTION_TTL_MS,
  PendingAskUserQuestionService,
  type PermissionMark,
} from '../../../hooks/services/pending-ask-user-question.service';
import { ProviderUsageAccountsService } from '../../../provider-usage/services/provider-usage-accounts.service';
import { providerTraits } from '../../../providers/adapters/provider-traits';
import type { ProviderTraits } from '../../../providers/provider-traits.types';
import {
  SessionRowStore,
  type RunningTerminalSession,
} from '../../../storage/sessions/session-row.store';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import type { SessionTarget } from '../terminal-io/types';
import { SessionLogPromptsService } from './session-log-prompts.service';
import { readClaudePromptState } from './claude-agents';
import { HumanPromptStateService, type TerminalInputState } from '../human-prompt-state.service';
import { DevinObservation } from './devin-observation';
import { readDevinPromptState } from './devin-screen';
import { readCodexPromptState } from './codex-screen';
import {
  LaunchedProviderCliStore,
  type LaunchedProviderCli,
} from '../../../runtime-context-capture/launched-provider-cli.store';
import {
  ProviderPromptPort,
  UNKNOWN_PROMPT_STATE,
  UNKNOWN_SCREEN_STATE,
  type OpenQuestion,
  type ProviderPromptState,
} from './provider-prompt.port';

const logger = createLogger('ProviderPromptService');

export const PROVIDER_PROMPT_TIMEOUT_MS = 2000;

interface PromptRequest {
  readonly executor: ProcessExecutor;
  readonly target: SessionTarget;
  readonly foregroundGroup: number | undefined;
  readonly signal: AbortSignal;
  readLog(): Promise<ProviderPromptState>;
  findCli(): Promise<LaunchedProviderCli | null>;
}

interface PromptReader {
  /** The answer when the reading fails. */
  readonly unknown: ProviderPromptState;
  read(request: PromptRequest): Promise<ProviderPromptState>;
}

const READERS: Readonly<Record<NonNullable<ProviderTraits['promptSource']>, PromptReader>> = {
  'claude-agents': {
    unknown: UNKNOWN_PROMPT_STATE,
    read: async ({ executor, foregroundGroup, signal, findCli }) => {
      if (foregroundGroup === undefined) return UNKNOWN_PROMPT_STATE;
      const cli = await findCli();
      if (!cli) return UNKNOWN_PROMPT_STATE;
      return readClaudePromptState(executor, cli, foregroundGroup, signal);
    },
  },
  'session-log': {
    unknown: UNKNOWN_SCREEN_STATE,
    read: ({ readLog }) => readLog(),
  },
  devin: {
    unknown: UNKNOWN_SCREEN_STATE,
    read: ({ executor, target, signal }) => readDevinPromptState(executor, target, signal),
  },
  codex: {
    unknown: UNKNOWN_SCREEN_STATE,
    read: ({ executor, target, signal }) => readCodexPromptState(executor, target, signal),
  },
};

@Injectable()
export class ProviderPromptService extends ProviderPromptPort {
  private readonly devin = new WeakMap<TerminalInputState, DevinObservation>();

  constructor(
    private readonly executor: ProcessExecutor,
    private readonly sessionRows: SessionRowStore,
    private readonly launched: LaunchedProviderCliStore,
    private readonly accounts: ProviderUsageAccountsService,
    @Optional() private readonly questions?: PendingAskUserQuestionService,
    @Optional() private readonly logs?: SessionLogPromptsService,
    private readonly input: HumanPromptStateService = new HumanPromptStateService(),
  ) {
    super();
    this.logs?.watchDevin((name, signal) => this.read({ name }, undefined, signal));
  }

  releaseUncertain(target: SessionTarget, ids: readonly string[]): void {
    const session = this.sessionRows.getRunningTerminalSession(target.name);
    if (session) this.questions?.releaseUncertain(session.sessionId, ids);
  }

  logPrompts(sessionId: string): readonly { requestId: string; uncertain: boolean }[] {
    return this.questions?.getLogEntries(sessionId) ?? [];
  }

  inputBox(target: SessionTarget) {
    try {
      const session = this.sessionRows.getRunningTerminalSession(target.name);
      if (!session) return null;
      const source = providerTraits(session.providerNameAtLaunch).promptSource;
      if (source === 'devin') return { sessionId: session.sessionId, marker: '❭' };
      if (source === 'claude-agents' || source === 'codex')
        return { sessionId: session.sessionId, marker: source === 'codex' ? '›' : '❯' };
      return undefined;
    } catch {
      return null;
    }
  }

  private claudeSession(target: SessionTarget) {
    const session = this.sessionRows.getRunningTerminalSession(target.name);
    return providerTraits(session?.providerNameAtLaunch).promptSource === 'claude-agents'
      ? session?.sessionId
      : undefined;
  }

  permissionMarks(target: SessionTarget): readonly PermissionMark[] {
    const id = this.claudeSession(target);
    return id ? (this.questions?.permissionMarks(id) ?? []) : [];
  }

  observePermissions(target: SessionTarget, state: ProviderPromptState, askedAt: number): void {
    if (state.fromScreen || !this.questions) return;
    const id = this.claudeSession(target);
    if (!id) return;
    if (state.kind === 'waiting' && state.prompt === 'permission prompt')
      this.questions.confirmPermissions(id, askedAt);
    else if (state.kind === 'clear') this.questions.endPermissionsByState(id, askedAt);
    else if (state.kind === 'unknown') this.questions.markPermissions(id, true, askedAt);
    else this.questions.doubtPermissions(id, askedAt);
  }

  releasePermissions(target: SessionTarget, shown: readonly PermissionMark[]): boolean {
    const id = this.claudeSession(target);
    return !!id && !!this.questions?.releasePermissions(id, shown);
  }

  findOpenQuestion(target: SessionTarget): OpenQuestion | undefined {
    const session = this.sessionRows.getRunningTerminalSession(target.name);
    const entry = session && this.questions?.getOpenQuestion(session.sessionId);
    if (!entry) return undefined;
    // Without its waiting hook, only the first 30 minutes keep a person from Release.
    const expiresAt =
      entry.hook === 'lost' ? entry.createdAt + PENDING_ASK_QUESTION_TTL_MS : entry.expiresAt;
    return { id: entry.toolUseId, expiresAt };
  }

  closeQuestion(target: SessionTarget, { id }: OpenQuestion): void {
    const session = this.sessionRows.getRunningTerminalSession(target.name);
    if (session) this.questions?.clearByToolUseId(session.sessionId, id, 'not_open');
  }

  watchQuestionEnds(
    watcher: (tmuxSessionName: string, logPromptIds?: readonly string[]) => void,
  ): void {
    const wake = (sessionId: string) => {
      const name = this.sessionRows.getSession(sessionId)?.tmuxSessionId;
      if (name)
        watcher(
          name,
          this.logPrompts(sessionId).map((entry) => entry.requestId),
        );
    };
    this.questions?.watchEnds(wake);
    this.questions?.watchPermissionEnds(wake);
  }

  devinObservation(terminal: TerminalInputState, sessionId: string): DevinObservation {
    let observation = this.devin.get(terminal);
    if (observation?.sessionId !== sessionId || observation.lifetimeId !== terminal.lifetimeId) {
      observation = new DevinObservation(sessionId, terminal.lifetimeId);
      this.devin.set(terminal, observation);
      const unwatch = this.questions?.watchSessionEnds((ended) => {
        if (ended !== sessionId) return;
        if (this.devin.get(terminal) === observation) this.devin.delete(terminal);
        unwatch?.();
      });
      // A hook can precede the first list entry, so QuestionsService may have no run to dispose.
      terminal.signal.addEventListener(
        'abort',
        () => {
          if (this.devin.get(terminal) === observation) this.questions?.clearBySession(sessionId);
          unwatch?.();
        },
        { once: true },
      );
    }
    return observation;
  }

  private async readDevin(sessionId: string, request: PromptRequest): Promise<ProviderPromptState> {
    const { target, signal } = request;
    const terminal = this.input.captureTerminalInput(target.name);
    const observation = this.devinObservation(terminal, sessionId);
    const started = performance.now();
    const current = () => !terminal.signal.aborted && this.devin.get(terminal) === observation;
    const syncHooks = () => observation.observeHooks(this.questions?.getDevinHooks(sessionId));
    const refresh = async () => {
      if (!this.logs || signal.aborted) return;
      await waitWithSignal(this.logs.read(sessionId, signal, observation), signal).catch(
        () => undefined,
      );
    };
    const capture = async () => {
      if (signal.aborted) return UNKNOWN_SCREEN_STATE;
      const screen = await waitWithSignal(READERS.devin.read(request), signal).catch(
        () => UNKNOWN_SCREEN_STATE,
      );
      return signal.aborted || performance.now() - started >= PROVIDER_PROMPT_TIMEOUT_MS
        ? UNKNOWN_SCREEN_STATE
        : screen;
    };
    syncHooks();
    this.logs?.watchOutput(terminal, observation);
    const finish = observation.begin();
    // A stalled log must not hide a menu. Both sources share the write's deadline.
    const [screen] = await Promise.all([capture(), refresh()]);
    if (!current()) return UNKNOWN_SCREEN_STATE;
    syncHooks();
    // A terminal answer can reach the log just as the box returns.
    if (screen.kind === 'clear' && observation.sawQuestion) await refresh();
    if (!current()) return UNKNOWN_SCREEN_STATE;
    syncHooks();
    const late = signal.aborted || performance.now() - started >= PROVIDER_PROMPT_TIMEOUT_MS;
    let state = finish(late && screen.kind !== 'waiting' ? UNKNOWN_SCREEN_STATE : screen);
    if (
      screen.kind === 'waiting' &&
      screen.prompt === 'input needed' &&
      observation.unmatchedQuestion &&
      this.logs
    ) {
      // If the log first revealed the call during the capture, only a later menu can match it.
      const confirm = observation.begin();
      const next = await capture();
      if (!current()) return UNKNOWN_SCREEN_STATE;
      syncHooks();
      if (next.kind === 'waiting') state = confirm(next);
    }
    if (this.questions) observation.publish(this.questions);
    this.logs?.watchOutput(terminal, observation);

    // A menu can hide a draft. A new call can also replace the unsent_text hold in the queue.
    if (!terminal.draftEndUnproven) observation.needsEmptyBox = false;
    if (screen.kind === 'waiting' || terminal.promptHold?.reason === 'unsent_text')
      observation.needsEmptyBox = true;
    if (state.kind === 'waiting') {
      terminal.draftEndUnproven = true;
      return state;
    }

    // An exact result can end the last call even if the screen is unreadable.
    terminal.recordPromptOver();
    if (state.kind === 'unknown' && terminal.draftEndUnproven && !observation.needsEmptyBox)
      return { ...state, allowUnknownDraft: true };
    return state;
  }

  async read(
    target: SessionTarget,
    foregroundGroup: number | undefined,
    signal?: AbortSignal,
  ): Promise<ProviderPromptState> {
    let reader: PromptReader | undefined;
    let logSessionId: string | undefined;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), PROVIDER_PROMPT_TIMEOUT_MS);
    const either = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
    try {
      const session = this.sessionRows.getRunningTerminalSession(target.name);
      const source = providerTraits(session?.providerNameAtLaunch).promptSource;
      if (!session || !source) return UNKNOWN_PROMPT_STATE;
      reader = READERS[source];
      const readLog = async () =>
        this.logs?.read(session.sessionId, either) ?? UNKNOWN_SCREEN_STATE;
      const request: PromptRequest = {
        executor: this.executor,
        target,
        foregroundGroup,
        signal: either,
        readLog,
        findCli: async () =>
          this.launched.get(session.sessionId) ?? (await this.resolveConfiguredCli(session)),
      };
      if (source === 'devin') return await this.readDevin(session.sessionId, request);
      if (source !== 'claude-agents') logSessionId = session.sessionId;
      either.throwIfAborted();
      const reading = reader.read(request);
      if (source !== 'codex' || !this.logs) return await waitWithSignal(reading, either);
      // One shared deadline. A timeout of one source must not discard the other one's answer.
      const [screen, log] = await Promise.all([
        waitWithSignal(reading, either).catch(() => UNKNOWN_SCREEN_STATE),
        waitWithSignal(readLog(), either).catch(() => UNKNOWN_SCREEN_STATE),
      ]);
      // A watcher can open a successor while the screen is still being captured.
      const current = this.logs.known(session.sessionId, log.logComplete);
      if (current.kind === 'waiting') return { ...current, screen: screen.kind };
      return log.logComplete ? { ...screen, logComplete: true } : screen;
    } catch (error) {
      // The message of an error can quote the answer or a path.
      logger.debug(
        {
          cancelled: signal?.aborted === true,
          timedOut: limit.signal.aborted,
          error: error instanceof Error ? error.name : typeof error,
        },
        'Provider prompt state could not be read',
      );
      const terminal = this.input.findTerminalInput(target.name);
      const observed = terminal && this.devin.get(terminal);
      if (observed && observed.lifetimeId === terminal?.lifetimeId) {
        // A hook can have arrived after the last complete reading.
        observed.observeHooks(this.questions?.getDevinHooks(observed.sessionId));
        return observed.waiting ?? UNKNOWN_SCREEN_STATE;
      }
      if (logSessionId && this.logs) return this.logs.known(logSessionId);
      return reader?.unknown ?? UNKNOWN_PROMPT_STATE;
    } finally {
      clearTimeout(timer);
    }
  }

  /** After a restart of DevChain only the present configuration of the agent is known. */
  private async resolveConfiguredCli({
    agentId,
    providerNameAtLaunch,
  }: RunningTerminalSession): Promise<LaunchedProviderCli | null> {
    if (!agentId) return null;
    const cli = await this.accounts.resolveCliForAgent(agentId);
    // The agent can have changed to another provider while its session runs.
    if (cli?.providerName.toLowerCase() !== providerNameAtLaunch?.toLowerCase()) return null;
    return cli?.binPath ? { binPath: cli.binPath, env: cli.env } : null;
  }
}
