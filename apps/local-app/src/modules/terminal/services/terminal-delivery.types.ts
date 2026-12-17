import type { ActiveSessionInfo } from '../../session-terminal-runtime/dtos/active-session-info.dto';
import type { DeliveryOptions, SessionTarget } from './terminal-io/types';

export const GUEST_DELIVERY_ERROR = 'Guest delivery failed';

export type TerminalSessionRef = SessionTarget;
export interface GuestRegistration {
  readonly guestId: string;
  readonly projectId: string;
  readonly tmuxSessionId: string;
  readonly sessionIdentity: string;
  readonly isCurrent: () => Promise<boolean>;
}

export interface GuestSessionRef extends TerminalSessionRef {
  readonly registration?: GuestRegistration;
}
export type TerminalDeliveryOptions = Omit<DeliveryOptions, 'agentId' | 'humanPrompt'>;
export type DeliverableActiveSession = Pick<ActiveSessionInfo, 'tmuxSessionId'>;

export interface TerminalDeliveryResult {
  readonly delivered: boolean;
  readonly error?: string;
}
