import { Injectable } from '@nestjs/common';
import { TerminalIOService } from './terminal-io/terminal-io.service';
import {
  GUEST_DELIVERY_ERROR,
  type GuestSessionRef,
  type TerminalDeliveryOptions,
  type TerminalDeliveryResult,
} from './terminal-delivery.types';

@Injectable()
export class GuestDeliveryService {
  constructor(private readonly terminalIO: TerminalIOService) {}

  async deliverToGuest(
    sessionRef: GuestSessionRef,
    message: string,
    options?: Pick<TerminalDeliveryOptions, 'submitKeys'>,
  ): Promise<TerminalDeliveryResult> {
    try {
      // No follow note: a guest's provider is unknown, and the note is only for Claude.
      await this.terminalIO.deliverImmediate(sessionRef, message, {
        submitKeys: options?.submitKeys ?? ['Enter'],
        confirm: false,
        // External guest panes need not start with DevChain's shell.
        requireForegroundProgram: false,
      });
      return { delivered: true };
    } catch (error) {
      if (sessionRef.registration) return { delivered: false, error: GUEST_DELIVERY_ERROR };
      return { delivered: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
