import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { GeneralSection } from './settings/GeneralSection';
import { TerminalSection } from './settings/TerminalSection';
import { MessagingSection } from './settings/MessagingSection';
import { SkillsSection } from './settings/SkillsSection';
import { EventsSection } from './settings/EventsSection';
import { ChecksSection, TokenDialog } from './settings/SystemSection';
import { IntegrationsSection } from './settings/IntegrationsSection';
import { VaultSection } from './settings/VaultSection';
import { MemoryMetricsCard } from './settings/MemoryMetricsCard';
import { OperatorMcpCard } from './settings/OperatorMcpCard';
import { useOperatorActions, type NewToken } from './settings/operator-mcp/useOperatorActions';
import { SettingsIndex } from './settings/SettingsLinks';
import { mcpHref, resolveSettings } from './settings/settingsNavigation';

const sections = {
  checks: ChecksSection,
  memory: MemoryMetricsCard,
  general: GeneralSection,
  terminal: TerminalSection,
  messaging: MessagingSection,
  skills: SkillsSection,
  events: EventsSection,
  integrations: IntegrationsSection,
  vault: VaultSection,
};

export function SettingsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const { item, method, correction } = resolveSettings(location);
  const key = item?.key;
  const publicSelected = method === 'public';
  const [newToken, setNewToken] = useState<NewToken | null>(null);
  const [setupRequested, setSetupRequested] = useState(false);
  const actions = useOperatorActions((created) => {
    setSetupRequested(false);
    setNewToken(created);
  });

  const corrected = useRef<string | null>(null);
  useEffect(() => {
    if (!correction || corrected.current === location.key) return;
    corrected.current = location.key;
    void navigate(correction, { replace: true });
  }, [correction, location.key, navigate]);

  // Cancel on departure, including Back. The router can commit the trip to Public
  // after the dialog closes, so a request may start while another section is visible.
  useEffect(() => {
    if (!publicSelected) setSetupRequested(false);
  }, [publicSelected]);

  function requestSetup() {
    setNewToken(null);
    setSetupRequested(true);
    if (!publicSelected) void navigate(mcpHref(location, 'public'));
  }

  const content = useRef<HTMLDivElement>(null);
  const destination = method ?? key ?? 'index';
  const previous = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (previous.current === destination) return;
    const initial = previous.current === null;
    previous.current = destination;
    if (newToken || (publicSelected && setupRequested)) return;
    const main = content.current?.closest('main');
    if (main) main.scrollTop = 0;
    // History can remove a dialog or hide a focused field without a link click.
    if (initial || navigationType !== 'POP') return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest('[hidden]')) return;
    if (key === 'operator-mcp') {
      content.current?.querySelector<HTMLAnchorElement>('nav a[aria-current="page"]')?.focus();
    } else if (key) {
      document.querySelector<HTMLButtonElement>('[data-settings-switcher]')?.focus();
    } else {
      content.current?.querySelector<HTMLAnchorElement>('nav a')?.focus();
    }
  }, [destination, key, navigationType, newToken, publicSelected, setupRequested]);

  const Section = key && key !== 'operator-mcp' ? sections[key] : SettingsIndex;
  return (
    <div ref={content} className="min-w-0 shrink-0 pb-3">
      {key === 'operator-mcp' ? (
        <OperatorMcpCard
          actions={actions}
          consumeSetupRequest={
            publicSelected && setupRequested ? () => setSetupRequested(false) : undefined
          }
        />
      ) : (
        <Section />
      )}
      {newToken && (
        <TokenDialog
          created={newToken}
          publicSelected={publicSelected}
          onClose={() => setNewToken(null)}
          onSetup={requestSetup}
        />
      )}
    </div>
  );
}
