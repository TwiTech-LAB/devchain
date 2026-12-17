import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { waitWithSignal } from '../../../common/wait-with-signal';
import { emitHumanPromptStateChangedBarrier } from '../../events/catalog/session.human-prompt-state-changed';
import {
  HumanPromptStateService,
  type AwaitingStableIdleHumanPromptState,
  type DraftActiveHumanPromptState,
  type PromptAwaitingTransitionResult,
  type PromptControlInputResult,
} from './human-prompt-state.service';

export type PromptInput =
  | { kind: 'text'; characterCount?: number; signal?: AbortSignal }
  | { kind: 'paste' }
  | { kind: 'image-paste'; signal?: AbortSignal }
  | { kind: 'form-send'; submitted: () => boolean; signal?: AbortSignal }
  | { kind: 'submit-text' }
  | {
      kind: 'control';
      tmuxKey: string;
      signal?: AbortSignal;
      expectedGeneration: number | null;
      providerName?: string | null;
    };

interface PromptInputSession {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly disposedSignal?: AbortSignal;
  signalInput(): void;
}

@Injectable()
export class HumanPromptInputService {
  constructor(
    private readonly humanPromptState: HumanPromptStateService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // Observe before any liveness await so a delayed key cannot clear a newer draft.
  observe(tmuxSessionName: string): number | null {
    const state = this.humanPromptState.getState(tmuxSessionName);
    return state.phase === 'draft_active' ? state.generation : null;
  }

  async run<T>(
    session: PromptInputSession,
    input: PromptInput,
    write: () => Promise<T>,
  ): Promise<T> {
    const { tmuxSessionName } = session;
    session.disposedSignal?.throwIfAborted();
    const terminal = this.humanPromptState.captureTerminalInput(tmuxSessionName);
    if (input.kind === 'control') {
      input.signal?.throwIfAborted();
      session.signalInput();
      const value = input.signal
        ? await this.writeTty(tmuxSessionName, input.expectedGeneration, input.signal, write)
        : await write();
      terminal.signal.throwIfAborted();
      session.disposedSignal?.throwIfAborted();
      // Restores can reuse both the tmux name and the draft generation.
      input.signal?.throwIfAborted();
      if (input.expectedGeneration !== null) {
        await this.publishIfAccepted(
          session,
          input.tmuxKey === 'Enter'
            ? this.humanPromptState.transitionToAwaiting(tmuxSessionName, input.expectedGeneration)
            : this.humanPromptState.recordControlInput(
                tmuxSessionName,
                input.expectedGeneration,
                input.tmuxKey,
                input.providerName,
              ),
          { lifetime: input.signal },
        );
      }
      return value;
    }

    const imageInput = input.kind === 'image-paste' || input.kind === 'form-send';
    const retired = () => terminal.signal.aborted || session.disposedSignal?.aborted;
    const signal = imageInput || input.kind === 'text' ? input.signal : undefined;
    signal?.throwIfAborted();
    const imageStartsDraft =
      imageInput && this.humanPromptState.getState(tmuxSessionName).phase !== 'draft_active';
    const state = this.humanPromptState.recordPromptText(
      tmuxSessionName,
      input.kind === 'text' ? input.characterCount : undefined,
      true,
    );
    let value: T;
    try {
      const activation = this.publish(session, state, signal);
      await (signal ? waitWithSignal(activation, signal) : activation);
      signal?.throwIfAborted();
      terminal.signal.throwIfAborted();
      session.disposedSignal?.throwIfAborted();
      session.signalInput();
      value =
        input.kind === 'text' && signal
          ? await this.writeTty(tmuxSessionName, state.generation, signal, write)
          : await write();
      if (input.kind === 'text') signal?.throwIfAborted();
      if (!imageInput) {
        terminal.signal.throwIfAborted();
        session.disposedSignal?.throwIfAborted();
      }
    } catch (error) {
      // Image delivery returns an explicit uncertain outcome once a write is possible.
      // A rejection here can therefore release just this unexecuted reservation.
      if (imageInput && !retired()) {
        this.humanPromptState.confirmPromptTextWritten(tmuxSessionName, state.generation);
        if (imageStartsDraft)
          await this.publishIfAccepted(
            session,
            this.humanPromptState.transitionToAwaiting(
              tmuxSessionName,
              state.generation,
              false,
              'unwritten',
            ),
            { receipt: signal },
          );
      }
      throw error;
    }
    // A completed image or form write keeps its receipt. A restored session
    // can reuse both the name and generation, but owns a different draft.
    if (imageInput && retired()) return value;
    this.humanPromptState.confirmPromptTextWritten(tmuxSessionName, state.generation);
    if (input.kind === 'submit-text' || (input.kind === 'form-send' && input.submitted())) {
      await this.publishIfAccepted(
        session,
        this.humanPromptState.transitionToAwaiting(tmuxSessionName, state.generation),
        { receipt: signal },
      );
    }
    return value;
  }

  private async writeTty<T>(
    tmuxSessionName: string,
    generation: number | null,
    lifetime: AbortSignal,
    write: () => Promise<T>,
  ): Promise<T> {
    try {
      return await write();
    } catch (error) {
      // tmux may have applied the key before its reply was lost.
      if (!lifetime.aborted && generation !== null) {
        this.humanPromptState.forgetDraftClearEvidence(tmuxSessionName, generation);
      }
      throw error;
    }
  }

  private async publishIfAccepted(
    session: PromptInputSession,
    result: PromptAwaitingTransitionResult | PromptControlInputResult,
    { lifetime, receipt }: { lifetime?: AbortSignal; receipt?: AbortSignal },
  ): Promise<void> {
    if (!result.accepted) return;
    // Disposal cancels queued listener work. A lost form or image receipt only ends the wait.
    const published = this.publish(session, result.state, lifetime);
    const signal = lifetime ?? receipt;
    if (!signal) return published;
    try {
      await waitWithSignal(published, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  private publish(
    session: PromptInputSession,
    state: DraftActiveHumanPromptState | AwaitingStableIdleHumanPromptState,
    signal?: AbortSignal,
  ): Promise<void> {
    return emitHumanPromptStateChangedBarrier(
      this.eventEmitter,
      {
        sessionId: session.sessionId,
        tmuxSessionName: session.tmuxSessionName,
        generation: state.generation,
        phase: state.phase,
      },
      signal,
    );
  }
}
