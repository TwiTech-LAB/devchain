import {
  isTerminalControl,
  terminalBlockedByDialog,
} from '@/ui/components/terminal/terminal-controls';
import { QuestionButton } from '@/ui/components/terminal/questions/QuestionOverlay';
import { createPortal } from 'react-dom';
import { Fragment, useEffect, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { MoreVertical } from 'lucide-react';
import { Rnd } from 'react-rnd';
import { cn } from '@/ui/lib/utils';
import { useTerminalWindows, type TerminalWindowState } from './TerminalWindowsContext';
import { SessionSwitcher, type SessionSwitcherProps } from './SessionSwitcher';
import { useTerminalWindowManager } from './TerminalSessionWindow';
import { type ActiveSession } from '@/ui/lib/sessions';
import { useTerminalAttachRevision } from '@/ui/lib/terminal-attach-revision';

const SAFE_MARGIN = 16;

function useViewportSize() {
  const [size, setSize] = useState(() => ({
    width: typeof window === 'undefined' ? 1280 : window.innerWidth,
    height: typeof window === 'undefined' ? 720 : window.innerHeight,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handle = () => {
      setSize({
        width: window.innerWidth,
        height: window.innerHeight,
      });
    };
    window.addEventListener('resize', handle);
    return () => window.removeEventListener('resize', handle);
  }, []);

  return size;
}

interface FloatingWindowProps {
  window: TerminalWindowState;
  isFocused: boolean;
  bounds: { width: number; height: number; x: number; y: number };
  onFocus: () => void;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
  onUpdateBounds: (bounds: { width: number; height: number; x: number; y: number }) => void;
  onSessionSwitch?: SessionSwitcherProps['onSessionSwitch'];
}

function FloatingWindow({
  window,
  isFocused,
  bounds,
  onFocus,
  onMinimize,
  onToggleMaximize,
  onClose,
  onUpdateBounds,
  onSessionSwitch,
}: FloatingWindowProps) {
  const { markWindowUsed } = useTerminalWindows();
  const used = () => {
    if (window.attention) markWindowUsed(window.id);
  };
  const detail = window.details?.find((d) => d.label === 'Session');
  const attachRevision = useTerminalAttachRevision(window.sessionId);

  // Trigger terminal fit when bounds change (maximize/restore/resize)
  useEffect(() => {
    if (window.handle?.fit) {
      // Small delay to ensure the DOM has updated
      const timer = setTimeout(() => {
        window.handle?.fit?.();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [bounds.width, bounds.height, window.handle]);

  // When this floating window gains focus, also focus its terminal to claim resize authority
  useEffect(() => {
    if (isFocused && window.handle?.focus) {
      const timer = setTimeout(() => {
        if (!isTerminalControl(document.activeElement) && !terminalBlockedByDialog())
          window.handle?.focus?.();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [isFocused, window.handle]);

  return (
    <Rnd
      key={window.id}
      size={{ width: bounds.width, height: bounds.height }}
      position={{ x: bounds.x, y: bounds.y }}
      minWidth={Math.min(bounds.width, 480)}
      minHeight={Math.min(bounds.height, 280)}
      bounds="parent"
      onDragStop={(_, data) => {
        onUpdateBounds({
          width: bounds.width,
          height: bounds.height,
          x: data.x,
          y: data.y,
        });
      }}
      onResizeStop={(_, __, ref, ___, position) => {
        onUpdateBounds({
          width: ref.offsetWidth,
          height: ref.offsetHeight,
          x: position.x,
          y: position.y,
        });
      }}
      enableResizing={!window.maximized}
      disableDragging={window.maximized}
      dragHandleClassName="terminal-window__header"
      style={{ zIndex: window.zIndex, pointerEvents: 'auto' }}
      className="pointer-events-auto"
      cancel="button, input, [role=menu], [data-question-card]"
      onMouseDown={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-question-card], [data-question-button]')
        )
          return;
        if (!isFocused) onFocus();
      }}
    >
      <div
        data-floating-terminal={window.sessionId}
        data-window-focused={isFocused}
        onPointerDownCapture={(e) => {
          if (
            !(
              e.target instanceof Element &&
              e.target.closest('[data-question-card], [data-question-button]')
            )
          )
            used();
        }}
        onKeyDownCapture={(e) => {
          if (!isTerminalControl(e.target) && e.key !== 'Tab') used();
        }}
        onInput={used}
        onPasteCapture={used}
        onWheelCapture={(e) => {
          if (!isTerminalControl(e.target)) used();
        }}
        className={cn(
          'flex h-full flex-col overflow-hidden rounded-md border border-border bg-background shadow-lg transition-shadow',
          isFocused && 'shadow-[0_20px_45px_rgba(0,0,0,0.35)]',
        )}
      >
        <header
          data-terminal-control
          className="terminal-window__header flex h-11 shrink-0 select-none items-center gap-2 whitespace-nowrap border-b border-border bg-muted px-3"
          onDoubleClick={(event) => {
            if (
              event.target instanceof Element &&
              !event.target.closest('button,input,[role=menu]')
            )
              onToggleMaximize();
          }}
        >
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Minimize window"
              title="Minimize"
              className="flex h-3 w-3 items-center justify-center rounded-full bg-status-warn"
              onClick={(event) => {
                event.stopPropagation();
                onMinimize();
              }}
            />
            <button
              type="button"
              aria-label={window.maximized ? 'Restore window' : 'Maximize window'}
              title={window.maximized ? 'Restore' : 'Maximize'}
              className="flex h-3 w-3 items-center justify-center rounded-full bg-status-ok"
              onClick={(event) => {
                event.stopPropagation();
                onToggleMaximize();
              }}
            />
            <button
              type="button"
              aria-label="Close window"
              title="Close"
              className="flex h-3 w-3 items-center justify-center rounded-full bg-destructive"
              onClick={(event) => {
                event.stopPropagation();
                onClose();
              }}
            />
          </div>
          {window.sessionId && onSessionSwitch ? (
            <SessionSwitcher
              current={window}
              isFocused={isFocused}
              onSessionSwitch={onSessionSwitch}
            />
          ) : (
            <span className="truncate">{window.title}</span>
          )}
          <div className="min-w-6 flex-1" />
          {window.sessionId && <QuestionButton sessionId={window.sessionId} />}
          <div className="flex items-center">
            {window.menuItems && window.menuItems.length > 0 ? (
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    aria-label="Open terminal actions"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <MoreVertical className="h-4 w-4" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    sideOffset={6}
                    align="end"
                    className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[90vw] overflow-y-auto min-w-[200px] rounded-md border border-border bg-popover p-1 text-sm shadow-lg focus:outline-none"
                  >
                    {window.details
                      ?.filter((d) => !d.hidden)
                      .map((d) => (
                        <DropdownMenu.Label
                          className="truncate px-2 py-1 text-xs text-muted-foreground"
                          key={d.label}
                          title={d.title}
                        >
                          {d.label} · {d.value}
                        </DropdownMenu.Label>
                      ))}
                    {detail?.interactive && (
                      <>
                        {detail.isRenaming ? (
                          <input
                            ref={detail.renameInputRef as React.LegacyRef<HTMLInputElement>}
                            autoFocus
                            aria-label="Session name"
                            maxLength={120}
                            value={detail.draftName ?? ''}
                            className="mx-2 rounded border bg-background px-2 py-1 text-xs"
                            onChange={(event) => detail.onDraftChange?.(event.target.value)}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              detail.onRenameKeyDown?.(event);
                            }}
                            onBlur={detail.onRenameBlur}
                          />
                        ) : (
                          <DropdownMenu.Item
                            className="cursor-pointer rounded px-2 py-1.5 focus:bg-muted"
                            onSelect={(event) => {
                              event.preventDefault();
                              detail.onRenameStart?.();
                            }}
                          >
                            Rename session
                          </DropdownMenu.Item>
                        )}
                        <DropdownMenu.Item
                          className="cursor-pointer rounded px-2 py-1.5 focus:bg-muted"
                          onSelect={detail.onCopyId}
                        >
                          Copy session ID
                        </DropdownMenu.Item>
                        <DropdownMenu.Separator className="my-1 border-t" />
                      </>
                    )}
                    {window.menuItems.map((item) => (
                      <DropdownMenu.Item
                        key={item.id}
                        className={cn(
                          'flex cursor-pointer select-none items-center justify-between gap-4 rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-muted',
                          item.tone === 'destructive' && 'text-destructive focus:bg-destructive/10',
                          item.disabled && 'cursor-not-allowed opacity-50',
                        )}
                        disabled={item.disabled}
                        onSelect={(event) => {
                          event.stopPropagation();
                          if (item.disabled) {
                            return;
                          }
                          item.onSelect();
                        }}
                      >
                        <span>{item.label}</span>
                        {item.shortcut && (
                          <span className="text-[11px] uppercase tracking-wide text-muted-foreground">
                            {item.shortcut}
                          </span>
                        )}
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            ) : null}
          </div>
        </header>
        <div className="flex-1 overflow-hidden bg-card">
          <Fragment key={attachRevision}>{window.content}</Fragment>
        </div>
      </div>
    </Rnd>
  );
}

export function TerminalWindowsLayer() {
  const {
    windows,
    lowerWindowLayer,
    focusedWindowId,
    activateInline,
    focusWindow,
    minimizeWindow,
    toggleMaximizeWindow,
    closeWindow,
    updateWindowBounds,
    markWindowUsed,
  } = useTerminalWindows();
  const { width: viewportWidth, height: viewportHeight } = useViewportSize();
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);

  const openSession = useTerminalWindowManager();
  const handleSessionSwitch = (
    windowId: string,
    session: ActiveSession,
    projectId: string | null,
  ) => {
    markWindowUsed(windowId);
    if (!activateInline(session.id, 'input')) openSession(session, projectId);
  };

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const node = document.createElement('div');
    node.className = 'fixed inset-0 z-40 pointer-events-none';
    document.body.appendChild(node);
    setPortalNode(node);

    return () => {
      document.body.removeChild(node);
    };
  }, []);

  useEffect(() => {
    if (!portalNode) return;
    portalNode.classList.toggle('z-30', lowerWindowLayer);
    portalNode.classList.toggle('z-40', !lowerWindowLayer);
  }, [portalNode, lowerWindowLayer]);

  const sortedWindows = useMemo(
    () => [...windows].filter((window) => !window.minimized).sort((a, b) => a.zIndex - b.zIndex),
    [windows],
  );

  if (!portalNode) {
    return null;
  }

  const maximizedBounds = {
    width: Math.max(1, viewportWidth - SAFE_MARGIN * 2),
    height: Math.max(1, viewportHeight - SAFE_MARGIN * 2),
    x: SAFE_MARGIN,
    y: SAFE_MARGIN,
  };

  return createPortal(
    <div className="pointer-events-none fixed inset-0">
      {sortedWindows.map((window) => {
        const isFocused = focusedWindowId === window.id;
        const width = Math.min(window.bounds.width, viewportWidth);
        const height = Math.min(window.bounds.height, viewportHeight);
        const bounds = window.maximized
          ? maximizedBounds
          : {
              width,
              height,
              x: Math.max(0, Math.min(window.bounds.x, viewportWidth - width)),
              y: Math.max(0, Math.min(window.bounds.y, viewportHeight - height)),
            };

        return (
          <FloatingWindow
            key={window.id}
            window={window}
            isFocused={isFocused}
            bounds={bounds}
            onFocus={() => focusWindow(window.id)}
            onMinimize={() => minimizeWindow(window.id)}
            onToggleMaximize={() => toggleMaximizeWindow(window.id)}
            onClose={() => closeWindow(window.id)}
            onUpdateBounds={(bounds) => {
              if (window.attention) markWindowUsed(window.id);
              updateWindowBounds(window.id, bounds);
            }}
            onSessionSwitch={(...args) => handleSessionSwitch(window.id, ...args)}
          />
        );
      })}
    </div>,
    portalNode,
  );
}
