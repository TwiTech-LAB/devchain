import { useCallback, useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import { resolveTerminalSocket } from '../socket';
import { terminalFocusIntent, type FocusIntent } from '../focus-intent';
import { isTerminalContainerVisible } from '../xterm-utils';

export function useTerminalFocus(
  terminalRef: React.RefObject<HTMLDivElement>,
  sessionId: string,
  isSubscribedRef: React.MutableRefObject<boolean>,
  isAuthorityRef: React.MutableRefObject<boolean>,
  socket?: Socket | null,
) {
  const lastClaim = useRef<{
    gesture: FocusIntent | null;
    socketId: string | undefined;
  } | null>(null);

  const emitClaim = useCallback(
    (forInput: boolean) => {
      const activeSocket = resolveTerminalSocket(socket);
      if (!activeSocket.connected || !isSubscribedRef.current || isAuthorityRef.current) return;

      const gesture = terminalFocusIntent.recent();
      if (
        !forInput &&
        (!gesture ||
          !isTerminalContainerVisible(terminalRef.current) ||
          (gesture.sessionId !== undefined && gesture.sessionId !== sessionId))
      )
        return;
      if (
        gesture &&
        gesture === lastClaim.current?.gesture &&
        (!forInput || lastClaim.current.socketId === activeSocket.id)
      )
        return;

      lastClaim.current = { gesture, socketId: activeSocket.id };
      activeSocket.emit('terminal:focus', { sessionId });
    },
    [terminalRef, sessionId, isSubscribedRef, isAuthorityRef, socket],
  );

  const claimFromGesture = useCallback(() => emitClaim(false), [emitClaim]);
  const claimForInput = useCallback(() => emitClaim(true), [emitClaim]);
  useEffect(() => terminalFocusIntent.subscribe(claimFromGesture), [claimFromGesture]);

  return { claimFromGesture, claimForInput };
}
