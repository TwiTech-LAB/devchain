import { useCallback, useRef } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { Socket } from 'socket.io-client';
import { termLog } from '@/ui/lib/debug';
import { resolveTerminalSocket } from '../socket';
import type { TerminalHistorySync } from '../terminal-history-sync';
import { isTerminalContainerVisible } from '../xterm-utils';

/** The grid that a view last sent with a subscribe or a resize report. */
export type ReportedTerminalSize = Pick<Terminal, 'cols' | 'rows'>;

interface OpenTerminalSubscription {
  socket: Socket;
  socketId: string | undefined;
  sessionId: string;
}

/**
 * Custom hook for managing terminal session subscription.
 * Provides idempotent subscription logic with proper precondition checks.
 *
 * @param sessionId - Terminal session ID
 * @param xtermRef - React ref to the xterm Terminal instance
 * @param dispatchConn - Connection state dispatcher
 * @returns Object containing refs and subscription function
 */
export function useTerminalSubscription(
  sessionId: string,
  terminalRef: React.RefObject<HTMLDivElement>,
  xtermRef: React.RefObject<Terminal | null>,
  dispatchConn: React.Dispatch<{
    type:
      | 'SOCKET_CONNECT'
      | 'SOCKET_DISCONNECT'
      | 'SUBSCRIBE_ATTEMPT'
      | 'SEED_START'
      | 'SEED_COMPLETE'
      | 'SEED_TIMEOUT'
      | 'ERROR';
    message?: string;
  }>,
  historySync: TerminalHistorySync,
  socket?: Socket | null,
) {
  const lastSequenceRef = useRef<number | null>(null);
  const isSubscribedRef = useRef<boolean>(false);
  const openSubscriptionRef = useRef<OpenTerminalSubscription | null>(null);
  const expectingSeedRef = useRef<boolean>(false);
  const reportedDimensionsRef = useRef<ReportedTerminalSize | null>(null);
  // Tracks whether this ChatTerminal instance has ever successfully sent a subscribe.
  // Used to decide when to request a full seed vs. replay, independent of lastSequenceRef.
  const hasEverSubscribedRef = useRef<boolean>(false);

  const endSubscription = useCallback(
    (reason: 'leave' | 'disconnect') => {
      const open = openSubscriptionRef.current;
      if (open && (open.sessionId !== sessionId || (socket && open.socket !== socket))) return;
      openSubscriptionRef.current = null;
      isSubscribedRef.current = false;
      if (reason === 'leave' && open?.socket.connected && open.socket.id === open.socketId) {
        open.socket.emit('terminal:unsubscribe', { sessionId: open.sessionId });
      }
    },
    [sessionId, socket],
  );

  /**
   * Attempts to subscribe to terminal session if all preconditions are met.
   * Idempotent - safe to call multiple times.
   *
   * This consolidates subscription logic that was previously duplicated in:
   * 1. Terminal init effect (when socket already connected)
   * 2. Socket connect handler (when socket connects after mount)
   */
  const attemptSubscription = useCallback(() => {
    const activeSocket = resolveTerminalSocket(socket);
    const terminal = xtermRef.current;
    const dimensions =
      terminal && isTerminalContainerVisible(terminalRef.current)
        ? { cols: terminal.cols, rows: terminal.rows }
        : null;

    // Guard: Check preconditions
    if (!activeSocket.connected) {
      termLog('subscribe_blocked', {
        reason: 'socket_not_connected',
        sessionId,
        socketId: activeSocket.id,
      });
      return false;
    }

    if (!terminal || (dimensions && (!dimensions.cols || !dimensions.rows))) {
      termLog('subscribe_blocked', {
        reason: 'terminal_not_ready',
        sessionId,
        hasTerminal: !!terminal,
        cols: terminal?.cols,
        rows: terminal?.rows,
      });
      return false;
    }

    if (openSubscriptionRef.current) {
      termLog('subscribe_blocked', {
        reason: 'subscribe_already_sent',
        sessionId,
      });
      return false;
    }

    // Perform subscription
    dispatchConn({ type: 'SUBSCRIBE_ATTEMPT' });

    // First attach is scoped to this ChatTerminal instance, not just sequence number.
    // We always want a full tmux seed for the first subscription of a fresh xterm,
    // even if lastSequenceRef was non-zero from a prior view.
    const isFirstAttach = !hasEverSubscribedRef.current;

    // Send the pair only when the screen has a known cursor. An ordinary nonempty seed has
    // no capture watermark, so replay from zero could append output already in that snapshot.
    const sequenceEpoch = historySync.getSequenceEpoch();
    const lastSequence = lastSequenceRef.current;
    const sendCursor = !isFirstAttach && sequenceEpoch !== null && lastSequence !== null;
    const lastSequenceToSend = sendCursor ? lastSequence : undefined;
    const sequenceEpochToSend = sendCursor ? sequenceEpoch : undefined;

    termLog('subscribe_attempt', {
      sessionId,
      cols: terminal.cols,
      rows: terminal.rows,
      socketId: activeSocket.id,
      lastSequence: lastSequenceToSend ?? null,
      sequenceEpoch: sequenceEpochToSend ?? null,
      isFirstAttach,
    });

    if (!sendCursor) expectingSeedRef.current = true;
    reportedDimensionsRef.current = dimensions;

    // The gateway can attach as soon as it receives this request, before the acknowledgement.
    openSubscriptionRef.current = { socket: activeSocket, socketId: activeSocket.id, sessionId };
    activeSocket.emit('terminal:subscribe', {
      sessionId,
      lastSequence: lastSequenceToSend,
      sequenceEpoch: sequenceEpochToSend,
      ...dimensions,
    });

    termLog('subscribe_success', { sessionId, expectingSeed: expectingSeedRef.current });
    hasEverSubscribedRef.current = true;
    return true;
  }, [sessionId, terminalRef, xtermRef, dispatchConn, historySync, socket]);

  return {
    lastSequenceRef,
    isSubscribedRef,
    expectingSeedRef,
    reportedDimensionsRef,
    attemptSubscription,
    endSubscription,
  };
}
