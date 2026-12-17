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
import { HumanPromptStateService } from '../terminal/services/human-prompt-state.service';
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
  nativeReply?: { entry: PendingAskUserQuestionEntry; authorize: () => Promise<void> };
}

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
  async send(delivery: Delivery): Promise<Exclude<LiveQuestion['notice'], 'none' | 'sending'>> {
    let writePossible = false;
    try {
      const { projectId, agentId, origin, ownerForward, allowed, nativeReply } = delivery;
      const target = ownerForward
        ? this.terminals.get(
            (await this.launcher.ensureActiveSession(agentId, projectId)).sessionId,
          )
        : origin;
      if (!target) return 'failed';
      const name = target.tmuxSessionName;
      const signal = AbortSignal.any([origin.disposedSignal, target.disposedSignal]);
      const before = this.prompts.getState(name);
      if (before.phase === 'draft_active') return 'failed';
      const quiet = this.prompts.getQuietSnapshot(name);
      const isCurrent = () => {
        if (signal.aborted || !allowed()) return false;
        if (
          nativeReply
            ? target !== origin || !this.pending.isCurrent(nativeReply.entry)
            : this.pending.hasPendingQuestion(target.sessionId)
        )
          return false;
        const session = this.sessions.getActiveSessionForAgent(agentId);
        const prompt = this.prompts.getState(name);
        return (
          session?.status === 'running' &&
          session.agentId === agentId &&
          session.id === target.sessionId &&
          session.tmuxSessionId === name &&
          this.terminals.get(session.id) === target &&
          (prompt.phase === 'inactive' || (!writePossible && prompt.phase === before.phase)) &&
          prompt.generation === before.generation &&
          prompt.executedInputEpoch === before.executedInputEpoch
        );
      };
      if (!isCurrent()) return 'failed';
      if (before.phase === 'awaiting_stable_idle') {
        await waitUntilQuiet(before.quietUntil, signal);
        if (!isCurrent()) return 'failed';
      }
      const behavior = await this.adapters.getRuntimePromptBehaviorForAgent(agentId);
      if (!isCurrent()) return 'failed';
      const options: DeliveryOptions = {
        agentId,
        postPasteDelayMs: behavior.postPasteDelayMs,
        ...(nativeReply
          ? {
              preKeys: ['Escape'],
              preDelayMs: ASK_QUESTION_DISMISS_DELAY_MS,
              authorizeNonReplayableWrite: nativeReply.authorize,
            }
          : { inputPromptMarker: behavior.inputPromptMarker }),
        outsideText: true,
        failureNotice: true,
        protectedDelivery: { signal, isCurrent, allowRecovery: false },
      };
      if (quiet && this.prompts.getState(name).phase === 'awaiting_stable_idle') {
        const result = await this.io.deliverGuarded({ name }, delivery.text, options, quiet, {
          canStartMutation: isCurrent,
          markMutationStarted: () => {
            writePossible = true;
          },
        });
        if (!('deferred' in result)) return result.confirmed ? 'sent' : 'uncertain';
        // A normal pool write ahead of us in the pane FIFO may have consumed this
        // exact hold. Only a proven no-write can continue on that same inactive epoch.
        if (writePossible) return 'uncertain';
        if (!isCurrent() || this.prompts.getState(name).phase !== 'inactive') return 'failed';
      }
      const result = await this.io.deliver({ name }, delivery.text, {
        ...options,
        firstMutationGuard: () => {
          if (!isCurrent()) return false;
          writePossible = true;
          return true;
        },
      });
      return result.confirmed ? 'sent' : 'uncertain';
    } catch {
      return writePossible ? 'uncertain' : 'failed';
    }
  }
}
