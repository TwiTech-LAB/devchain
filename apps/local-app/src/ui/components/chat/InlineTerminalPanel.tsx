import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type Ref,
  type RefObject,
} from 'react';
import { Terminal as InlineTerminal, type TerminalHandle } from '@/ui/components/Terminal';
import { Button } from '@/ui/components/ui/button';
import { useTerminalAttachRevision } from '@/ui/lib/terminal-attach-revision';
import { useTerminalWindows } from '@/ui/terminal-windows';
import type { InlineTerminalTab } from './InlineTerminalHeader';

interface InlineTerminalPanelProps {
  sessionId: string | null;
  projectId?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  isWindowOpen: boolean;
  emptyState?: React.ReactNode;
  windowId?: string | null;
  /** Currently active tab — controls CSS visibility of terminal */
  activeTab?: InlineTerminalTab;
  /** Content to render when Session tab is active */
  sessionContent?: React.ReactNode;
  /** The control that explicitly requested terminal focus, until it loses focus. */
  focusSource?: RefObject<Element>;
  /** Mounted inline terminal handle */
  terminalRef?: Ref<TerminalHandle>;
}

export function InlineTerminalPanel({
  sessionId,
  projectId,
  agentId,
  agentName,
  isWindowOpen,
  emptyState,
  windowId,
  activeTab = 'terminal',
  sessionContent,
  terminalRef,
  focusSource,
}: InlineTerminalPanelProps) {
  const handleRef = useRef<TerminalHandle | null>(null);
  const setTerminalHandle = useCallback(
    (handle: TerminalHandle | null) => {
      handleRef.current = handle;
      if (typeof terminalRef === 'function') {
        terminalRef(handle);
      } else if (terminalRef) {
        (terminalRef as MutableRefObject<TerminalHandle | null>).current = handle;
      }
    },
    [terminalRef],
  );
  const { closeWindow, registerInline } = useTerminalWindows();
  useLayoutEffect(() => {
    if (sessionId && !isWindowOpen && activeTab === 'terminal') {
      return registerInline(sessionId, handleRef);
    }
  }, [activeTab, isWindowOpen, registerInline, sessionId]);
  const attachRevision = useTerminalAttachRevision(sessionId);
  const targetWindowId = windowId ?? sessionId;

  // The roster, input mode and seed can resolve separately. Recheck ownership at each write.
  const canAutoFocus = useCallback(() => {
    const active = document.activeElement;
    return (
      activeTab === 'terminal' &&
      (!active || active === document.body || active === focusSource?.current)
    );
  }, [activeTab, focusSource]);

  useEffect(() => {
    if (sessionId && !isWindowOpen && activeTab === 'terminal') {
      const t = setTimeout(() => {
        handleRef.current?.fit();
        if (canAutoFocus()) handleRef.current?.focus();
      }, 0);
      return () => clearTimeout(t);
    }
    return;
  }, [sessionId, isWindowOpen, activeTab, attachRevision, canAutoFocus]);

  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
        {emptyState ?? <p>Agent must be online before the terminal is available.</p>}
      </div>
    );
  }

  if (isWindowOpen) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-sm">
        <p className="text-muted-foreground">
          Terminal is open in a floating window. Reopen it here to continue in chat.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            if (!targetWindowId) {
              return;
            }
            try {
              closeWindow(targetWindowId);
            } catch {}
          }}
          aria-label="Reopen terminal in chat"
        >
          Reopen Here
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      {/* Terminal — always mounted, CSS-hidden when Session tab active */}
      <div
        className="flex-1 min-h-0"
        style={{ display: activeTab === 'terminal' ? 'flex' : 'none' }}
        data-inline-terminal-input={activeTab === 'terminal' ? sessionId : undefined}
      >
        <InlineTerminal
          ref={setTerminalHandle}
          key={`${sessionId}:${attachRevision}`}
          sessionId={sessionId}
          projectId={projectId}
          agentId={agentId}
          canAutoFocus={canAutoFocus}
          visible={activeTab === 'terminal'}
          chrome="none"
          className="flex-1"
          ariaLabel={agentName ? `Inline terminal for ${agentName}` : 'Inline terminal'}
        />
      </div>

      {/* Session viewer — shown when Session tab active */}
      {activeTab === 'session' && (
        <div className="flex flex-1 min-h-0 flex-col" data-testid="session-tab-content">
          {sessionContent ?? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              <p>Session viewer loading…</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
