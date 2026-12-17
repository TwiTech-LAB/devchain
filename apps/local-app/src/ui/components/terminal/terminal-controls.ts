export function retiresTerminalRun(status: string | undefined): boolean {
  return (
    status === 'ended' || status === 'crashed' || status === 'timeout' || status === 'restarted'
  );
}

export function isTerminalControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        '[data-terminal-control], [role="menu"], [role="dialog"], [role="alertdialog"]',
      ),
    )
  );
}

export function terminalBlockedByDialog(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]',
    ),
  );
}

export function sessionDiscriminator(sessionId: string, ids: string[]) {
  const prefix = sessionId.slice(0, 8);
  return ids.some((id) => id !== sessionId && id.startsWith(prefix)) ? sessionId.slice(-8) : prefix;
}

export function visibleInlineTerminal(sessionId: string) {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-inline-terminal-input]')).find(
    (el) => el.dataset.inlineTerminalInput === sessionId,
  );
}
