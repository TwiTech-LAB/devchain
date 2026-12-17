/**
 * Terminal component types and interfaces
 */
import type { SessionStatePayload } from '@/modules/terminal/dtos/ws-envelope.dto';
import type { TerminalClipboardImagePaste } from './terminal-clipboard-paste';

export type { SessionStatePayload };

export interface ChatTerminalProps {
  sessionId: string;
  projectId?: string | null;
  agentId?: string | null;
  visible?: boolean;
  canAutoFocus?: () => boolean;
  className?: string;
  chrome?: 'default' | 'none';
  ariaLabel?: string;
  onSessionEnded?: (payload: SessionStatePayload) => void;
  /** Called during the paste gesture so the consumer can capture the current draft and caret. */
  onClipboardImagePaste?: (paste: TerminalClipboardImagePaste) => void;
  /**
   * `home` for instance-level sessions (the provider-auth login terminal);
   * defaults to the active project's socket. Fixed per call site.
   */
  socket?: 'project' | 'home';
}

export type ConnStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'subscribing'
  | 'seeding'
  | 'error';

export type ConnAction =
  | { type: 'SOCKET_CONNECT' }
  | { type: 'SOCKET_DISCONNECT' }
  | { type: 'SUBSCRIBE_ATTEMPT' }
  | { type: 'SEED_START' }
  | { type: 'SEED_COMPLETE' }
  | { type: 'SEED_TIMEOUT' }
  | { type: 'ERROR'; message?: string };

export interface ConnState {
  status: ConnStatus;
  srAnnouncement: string;
}
