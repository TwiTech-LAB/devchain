import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import type { McpMethod } from '../settingsNavigation';

export const MethodContext = createContext<{
  method: McpMethod;
  selectedLink: RefObject<HTMLAnchorElement>;
} | null>(null);

export function useConfirmationFocus(onLeave?: () => void) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const navigation = useContext(MethodContext);
  const method = navigation?.method;
  const previous = useRef(method);

  // The dialog portal stays visible when its method panel is hidden.
  useLayoutEffect(() => {
    if (previous.current === method) return;
    previous.current = method;
    onLeave?.();
  }, [method, onLeave]);

  function onCloseAutoFocus(event: Event) {
    event.preventDefault();
    // A fast replacement can already have moved focus into the one-time token dialog.
    if (document.activeElement !== document.body) return;
    const button = trigger.current;
    const target = button?.isConnected && !button.disabled ? button : heading.current;
    if (target && !target.closest('[hidden]')) target.focus();
    else navigation?.selectedLink.current?.focus();
  }

  return { trigger, heading, onCloseAutoFocus };
}
