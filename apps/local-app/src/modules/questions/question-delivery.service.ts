import { Injectable } from '@nestjs/common';
import type { LiveQuestion } from '@devchain/shared';
import {
  ASK_QUESTION_DISMISS_DELAY_MS,
  PendingAskUserQuestionService,
  type PendingAskUserQuestionEntry,
} from '../hooks/services/pending-ask-user-question.service';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import { SessionsService } from '../sessions/services/sessions.service';
import {
  HumanPromptStateService,
  type WaitingNotice,
} from '../terminal/services/human-prompt-state.service';
import { DeliveryRefusedError, PromptHeldError } from '../terminal/services/terminal-io/delivery';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import type { DeliveryOptions } from '../terminal/services/terminal-io/types';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import type { TerminalSession } from '../terminal/services/terminal-session/terminal-session';

interface Delivery {
  projectId: string;
  agentId: string;
  origin: TerminalSession;
  ownerForward: boolean;
  text: string;
  allowed: () => boolean;
  /** Runs when the message starts to wait for a clear prompt. That wait has no limit. */
  onHeld?: () => void;
  nativeReply?: { entry: PendingAskUserQuestionEntry; authorize: () => Promise<void> };
}

type Outcome = Exclude<LiveQuestion['notice'], 'none' | 'sending'>;

function waitUntilQuiet(deadline: number, signal: AbortSignal): Promise<void> {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, remaining);
    signal.addEventListener('abort', finish, { once: true });
  });
}

@Injectable()
export class QuestionDeliveryService {
  constructor(
    private readonly launcher: SessionLauncherFacade,
    private readonly sessions: SessionsService,
    private readonly terminals: TerminalSessionRegistry,
    private readonly prompts: HumanPromptStateService,
    private readonly pending: PendingAskUserQuestionService,
    private readonly adapters: ProviderAdapterFactory,
    private readonly io: TerminalIOService,
  ) {}

  // These messages must stay out of the message log and never follow a replacement session.
  // Use its protected, single-attempt notice convention directly on the original pane.
  async send(delivery: Delivery): Promise<Outcome> {
    let notice: WaitingNotice | undefined;
    try {
      const { projectId, agentId, origin, ownerForward, nativeReply } = delivery;
      const target = ownerForward
        ? this.terminals.get(
            (await this.launcher.ensureActiveSession(agentId, projectId)).sessionId,
          )
        : origin;
      if (!target) return 'failed';
      const name = target.tmuxSessionName;
      const signal = AbortSignal.any([origin.disposedSignal, target.disposedSignal]);
      // The reply to an open picker is an act of a person or the operator, so it never waits.
      const state = nativeReply ? undefined : this.prompts.captureTerminalInput(name);
      while (true) {
        const outcome =
          !notice && state?.hasLine ? 'held' : await this.attempt(delivery, target, signal, notice);
        if (outcome !== 'held' && outcome !== 'prompt') return outcome;
        const mustWait = outcome === 'prompt' || state?.holdReason || state?.hasLine;
        if (!state || !mustWait || !this.isWanted(delivery, target, signal)) return 'failed';
        notice ??= state.addWaitingNotice();
        delivery.onHeld?.();
        await this.prompts.waitForTurn(name, notice, signal);
      }
    } catch {
      return 'failed';
    } finally {
      notice?.end();
    }
  }

  /**
   * Everything except the prompt: the same session, and nobody withdrew the message. The first write
   * of a reply is the Escape, which can end its own question.
   */
  private isWanted(
    { agentId, origin, allowed, nativeReply }: Delivery,
    target: TerminalSession,
    signal: AbortSignal,
    writePossible = false,
  ): boolean {
    if (signal.aborted || !allowed()) return false;
    if (nativeReply) {
      const { entry } = nativeReply;
      const isAnswerable = writePossible
        ? this.pending.canFinishReply(entry)
        : this.pending.isCurrent(entry);
      if (target !== origin || !isAnswerable) return false;
    }
    const session = this.sessions.getActiveSessionForAgent(agentId);
    return (
      session?.status === 'running' &&
      session.agentId === agentId &&
      session.id === target.sessionId &&
      session.tmuxSessionId === target.tmuxSessionName &&
      this.terminals.get(session.id) === target
    );
  }

  /**
   * Nothing was written after `held` and `prompt`. `held`: input that no person typed can be the only
   * reason. `prompt`: the terminal service refused, because the prompt can be open.
   */
  private async attempt(
    delivery: Delivery,
    target: TerminalSession,
    signal: AbortSignal,
    notice?: WaitingNotice,
  ): Promise<Outcome | 'held' | 'prompt'> {
    const { agentId, nativeReply } = delivery;
    const name = target.tmuxSessionName;
    let writePossible = false;
    try {
      const before = this.prompts.getState(name);
      if (before.phase === 'draft_active')
        return notice && this.prompts.findTerminalInput(name)?.promptHold ? 'held' : 'failed';
      const quiet = this.prompts.getQuietSnapshot(name);
      const isCurrent = () => {
        const prompt = this.prompts.getState(name);
        return (
          this.isWanted(delivery, target, signal, writePossible) &&
          (prompt.phase === 'inactive' || (!writePossible && prompt.phase === before.phase)) &&
          prompt.generation === before.generation &&
          prompt.executedInputEpoch === before.executedInputEpoch
        );
      };
      // The terminal service reads the prompt before. A question can open directly after that.
      const canWrite = () =>
        isCurrent() && (!!nativeReply || !this.pending.hasPendingQuestion(target.sessionId));
      if (!isCurrent()) return 'held';
      if (!nativeReply && this.prompts.getHoldDelay(name) > 0) return 'held';
      if (before.phase === 'awaiting_stable_idle') {
        await waitUntilQuiet(before.quietUntil, signal);
        if (!isCurrent()) return 'held';
      }
      const behavior = await this.adapters.getRuntimePromptBehaviorForAgent(agentId);
      if (!isCurrent()) return 'held';
      const options: DeliveryOptions = {
        agentId,
        postPasteDelayMs: behavior.postPasteDelayMs,
        ...(nativeReply
          ? {
              preKeys: ['Escape'],
              preDelayMs: ASK_QUESTION_DISMISS_DELAY_MS,
              authorizeNonReplayableWrite: nativeReply.authorize,
              directReply: true,
            }
          : { inputPromptMarker: behavior.inputPromptMarker }),
        outsideText: true,
        failureNotice: true,
        protectedDelivery: { signal, isCurrent, allowRecovery: false },
      };
      if (quiet && this.prompts.getState(name).phase === 'awaiting_stable_idle') {
        const result = await this.io.deliverGuarded({ name }, delivery.text, options, quiet, {
          canStartMutation: canWrite,
          markMutationStarted: () => {
            writePossible = true;
          },
        });
        if (!('deferred' in result)) return result.confirmed ? 'sent' : 'uncertain';
        // A normal pool write ahead of us in the pane FIFO may have consumed this
        // exact hold. Only a proven no-write can continue on that same inactive epoch.
        if (writePossible) return 'uncertain';
        if (!isCurrent() || this.prompts.getState(name).phase !== 'inactive') return 'held';
      }
      const result = await this.io.deliver({ name }, delivery.text, {
        ...options,
        firstMutationGuard: () => {
          if (!canWrite()) return false;
          writePossible = true;
          return true;
        },
      });
      return result.confirmed ? 'sent' : 'uncertain';
    } catch (error) {
      if (writePossible) return 'uncertain';
      // Input during the checks makes the first write refuse. `send` knows if a hold is the reason.
      if (error instanceof PromptHeldError) return 'prompt';
      return error instanceof DeliveryRefusedError ? 'held' : 'failed';
    }
  }
}
