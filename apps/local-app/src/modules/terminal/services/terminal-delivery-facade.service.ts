import { Injectable } from '@nestjs/common';
import { TerminalIOService } from './terminal-io/terminal-io.service';
import type {
  DeliverableActiveSession,
  TerminalDeliveryOptions,
  TerminalDeliveryResult,
  TerminalSessionRef,
} from './terminal-delivery.types';

@Injectable()
export class TerminalDeliveryFacade {
  constructor(private readonly terminalIO: TerminalIOService) {}

  async deliverToAgent(
    session: DeliverableActiveSession,
    message: string,
    options?: TerminalDeliveryOptions,
  ): Promise<TerminalDeliveryResult> {
    if (!session.tmuxSessionId) {
      return { delivered: false, error: 'NO_TMUX_SESSION' };
    }

    return this.deliverToSession({ name: session.tmuxSessionId }, message, options);
  }

  async deliverToSession(
    sessionRef: TerminalSessionRef,
    message: string,
    options?: TerminalDeliveryOptions,
  ): Promise<TerminalDeliveryResult> {
    try {
      const { confirmed } = await this.terminalIO.deliverImmediate(sessionRef, message, {
        ...options,
        humanPrompt: false,
        submitKeys: options?.submitKeys ?? ['Enter'],
        confirm: options?.confirm ?? false,
      });
      return confirmed
        ? { delivered: true }
        : { delivered: false, error: 'Part of the message may have reached the terminal.' };
    } catch (error) {
      return { delivered: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
