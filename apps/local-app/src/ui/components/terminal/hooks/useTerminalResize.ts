import { useCallback, useEffect } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { Socket } from 'socket.io-client';
import { termLog } from '@/ui/lib/debug';
import { resolveTerminalSocket } from '../socket';
import { isTerminalContainerVisible } from '../xterm-utils';
import type { ReportedTerminalSize } from './useTerminalSubscription';

interface TerminalResizeOptions {
  terminalRef: React.RefObject<HTMLDivElement>;
  xtermRef: React.RefObject<Terminal>;
  fitAddonRef: React.RefObject<FitAddon>;
  sessionId: string;
  isSubscribedRef: React.RefObject<boolean>;
  reportedDimensionsRef: React.MutableRefObject<ReportedTerminalSize | null>;
  expectingSeedRef?: React.RefObject<boolean>;
  seedStateRef?: React.RefObject<unknown>;
  onShow?: () => void;
  socket?: Socket | null;
}

export function useTerminalResize({
  terminalRef,
  xtermRef,
  fitAddonRef,
  sessionId,
  isSubscribedRef,
  reportedDimensionsRef,
  expectingSeedRef,
  seedStateRef,
  onShow,
  socket,
}: TerminalResizeOptions) {
  const reportTerminalSize = useCallback(() => {
    if (expectingSeedRef?.current || seedStateRef?.current) {
      termLog('resize_skipped', { sessionId, reason: 'expecting_seed' });
      return;
    }
    const terminal = xtermRef.current;
    if (!terminal || !isTerminalContainerVisible(terminalRef.current)) return;

    fitAddonRef.current?.fit();
    const activeSocket = resolveTerminalSocket(socket);
    if (!activeSocket.connected || !isSubscribedRef.current) return;

    const { cols, rows } = terminal;
    if (cols <= 0 || rows <= 0) return;
    const last = reportedDimensionsRef.current;
    if (last?.cols === cols && last.rows === rows) return;
    const isInitialResize = last === null;
    reportedDimensionsRef.current = { cols, rows };
    termLog('resize', { sessionId, cols, rows, isInitialResize });
    activeSocket.emit('terminal:resize', { sessionId, cols, rows });
    return { cols, rows, isInitialResize };
  }, [
    terminalRef,
    xtermRef,
    fitAddonRef,
    sessionId,
    isSubscribedRef,
    reportedDimensionsRef,
    expectingSeedRef,
    seedStateRef,
    socket,
  ]);

  useEffect(() => {
    const host = terminalRef.current;
    if (!host) return;

    let wasVisible = isTerminalContainerVisible(host);
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;

    const resizeObserver = new ResizeObserver(() => {
      const visible = isTerminalContainerVisible(host);
      const shown = visible && !wasVisible;
      wasVisible = visible;
      clearTimeout(resizeTimer);
      if (!visible) {
        clearTimeout(scrollTimer);
        return;
      }
      if (shown) {
        reportTerminalSize();
        onShow?.();
        return;
      }

      resizeTimer = setTimeout(() => {
        const report = reportTerminalSize();
        if (!report || report.isInitialResize) return;
        const terminal = xtermRef.current;
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          if (terminal && terminal === xtermRef.current && isTerminalContainerVisible(host)) {
            terminal.scrollToBottom();
            termLog('resize_scroll_bottom', { sessionId, cols: report.cols, rows: report.rows });
          }
        }, 300);
      }, 250);
    });
    resizeObserver.observe(host);

    return () => {
      resizeObserver.disconnect();
      clearTimeout(resizeTimer);
      clearTimeout(scrollTimer);
    };
  }, [terminalRef, xtermRef, sessionId, reportTerminalSize, onShow]);

  return reportTerminalSize;
}
