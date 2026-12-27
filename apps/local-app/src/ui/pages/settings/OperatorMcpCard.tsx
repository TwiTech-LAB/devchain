import { useId, useRef, useState } from 'react';
import { Globe, Laptop, MessagesSquare, SlidersHorizontal } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Label } from '@/ui/components/ui/label';
import { Switch } from '@/ui/components/ui/switch';
import { Button } from '@/ui/components/ui/button';
import { cn } from '@/ui/lib/utils';
import { getMcpMethod, mcpHref, mcpMethods, type McpMethod } from './settingsNavigation';
import { AppSetup, appState } from './operator-mcp/AppSetup';
import { AccessCard, MethodStatus, type AccessCardStatus } from './operator-mcp/AccessCard';
import { ClientSetup } from './operator-mcp/ClientSetup';
import { CopyField } from './operator-mcp/ConnectionFields';
import { pendingRequestLabel, usePendingHelpers } from './operator-mcp/HelpersCard';
import { PublicAccessCard, publicAccessState } from './operator-mcp/PublicAccessCard';
import { TokenCard } from './operator-mcp/TokenCard';
import type { OperatorActions } from './operator-mcp/useOperatorActions';
import { MethodContext, useConfirmationFocus } from './operator-mcp/useConfirmationFocus';
import { useOperatorConnection } from './operator-mcp/useOperatorConnection';

declare const __DEVCHAIN_DEV_API_ORIGIN__: string;

const remoteUrl = 'https://your-proxy.example/operator-remote/mcp';

const methodDetails = {
  local: { name: 'Local access', short: 'Local', icon: Laptop },
  public: { name: 'Public access', short: 'Public', icon: Globe },
  oauth: { name: 'OAuth Connections', short: 'OAuth', icon: MessagesSquare },
  advanced: { name: 'Advanced', short: 'Advanced', icon: SlidersHorizontal },
};

function advancedStatus(settings: OperatorMcpConfig): AccessCardStatus {
  if (settings.claimedHost) return { label: 'Safety', tone: 'neutral' };
  return settings.remoteEnabled
    ? { label: 'Proxy active', tone: 'ok' }
    : { label: 'Proxy & safety', tone: 'neutral' };
}

export function OperatorMcpCard({
  actions,
  consumeSetupRequest,
}: {
  actions: OperatorActions;
  consumeSetupRequest?: () => void;
}) {
  const { config, url, rotating, linkError } = useOperatorConnection();
  const settings = config.data;
  const busy = actions.busy || rotating;
  const credentialsBlocked = actions.needsRead || config.isError;
  const location = useLocation();
  const method = getMcpMethod(new URLSearchParams(location.search));
  const selectedLink = useRef<HTMLAnchorElement>(null);
  const showHelpers = !!settings && !settings.claimedHost;
  const pendingHelpers = usePendingHelpers(showHelpers);
  const pendingCount = showHelpers ? (pendingHelpers.data?.length ?? 0) : 0;
  const publicState = settings && publicAccessState(settings, url, credentialsBlocked);
  const oauthState = appState(settings, credentialsBlocked);
  const fallback: AccessCardStatus = credentialsBlocked
    ? { label: 'Unavailable', tone: 'warn' }
    : { label: 'Checking', tone: 'running' };
  const statuses: Record<McpMethod, AccessCardStatus> = {
    local: fallback,
    public: publicState?.status ?? fallback,
    oauth: oauthState,
    advanced: fallback,
  };
  if (settings && !credentialsBlocked) {
    statuses.local = settings.localEnabled
      ? { label: 'Enabled', tone: 'ok' }
      : { label: 'Disabled', tone: 'neutral' };
    statuses.advanced = advancedStatus(settings);
  }
  const developmentOrigin =
    typeof __DEVCHAIN_DEV_API_ORIGIN__ === 'string' ? __DEVCHAIN_DEV_API_ORIGIN__ : '';
  const localUrl = new URL('/operator/mcp', developmentOrigin || window.location.origin).href;

  return (
    <div className="min-w-0 space-y-4 pt-2 [container-type:inline-size]">
      {config.isPending && <p role="status">Loading Operator MCP settings…</p>}
      {actions.error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{actions.error}</AlertDescription>
        </Alert>
      )}
      {(config.error || (actions.needsRead && !config.isFetching)) && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {config.error?.message ?? 'Reload home settings before changing credentials.'}
            <Button
              className="ml-2"
              size="sm"
              variant="outline"
              disabled={config.isFetching}
              onClick={() => void config.refetch()}
            >
              Retry loading settings
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <nav
        aria-label="Connection methods"
        className="grid grid-cols-2 gap-2 [@container(min-width:720px)]:grid-cols-4"
      >
        {mcpMethods.map((key) => {
          const { name, short, icon: Icon } = methodDetails[key];
          const selected = method === key;
          const statusId = 'mcp-status-' + key;
          return (
            <Link
              key={key}
              ref={selected ? selectedLink : undefined}
              to={selected ? location : mcpHref(location, key)}
              aria-label={name}
              aria-current={selected ? 'page' : undefined}
              aria-describedby={statusId}
              className={cn(
                'flex min-w-0 items-center gap-2 rounded-lg border px-2 py-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [@container(min-width:880px)]:px-3',
                selected
                  ? 'border-primary bg-selected text-selected-foreground'
                  : 'hover:bg-accent',
              )}
            >
              <Icon
                aria-hidden
                className={cn(
                  'h-5 w-5 shrink-0',
                  selected ? 'text-primary' : 'text-muted-foreground',
                )}
              />
              <span className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                <span className="block font-semibold [@container(min-width:880px)]:hidden">
                  {short}
                </span>
                <span className="hidden font-semibold [@container(min-width:880px)]:block">
                  {name}
                </span>
                <span id={statusId} className="flex flex-wrap gap-x-2 gap-y-1">
                  <MethodStatus status={statuses[key]} />
                  {key === 'public' && pendingCount > 0 && (
                    <span className="text-xs font-medium text-status-warn" aria-live="polite">
                      {pendingRequestLabel(pendingCount)}
                    </span>
                  )}
                </span>
              </span>
            </Link>
          );
        })}
      </nav>
      <MethodContext.Provider value={{ method, selectedLink }}>
        {settings && publicState && (
          <>
            <div hidden={method !== 'local'}>
              <AccessCard
                title="Local access"
                icon={Laptop}
                status={statuses.local}
                description="Connect from this computer. No token required."
                toggle={{
                  checked: settings.localEnabled,
                  disabled: busy,
                  onCheckedChange: (localEnabled) => actions.patch({ localEnabled }),
                }}
              >
                {settings.localEnabled && (
                  <>
                    <div className="space-y-2 rounded-lg border bg-card p-4">
                      <h3 className="text-sm font-semibold">Local endpoint</h3>
                      <CopyField value={localUrl} kind="URL" />
                    </div>
                    <div className="rounded-lg border bg-card px-4">
                      <ClientSetup url={localUrl} mode="local" />
                    </div>
                  </>
                )}
              </AccessCard>
            </div>
            <div hidden={method !== 'public'}>
              <PublicAccessCard
                active={method === 'public'}
                state={publicState}
                pendingHelpers={pendingHelpers}
                settings={settings}
                actions={actions}
                url={url}
                rotating={rotating}
                linkError={linkError}
                credentialsBlocked={credentialsBlocked}
                consumeSetupRequest={consumeSetupRequest}
              />
            </div>
          </>
        )}
        <div hidden={method !== 'oauth'}>
          <AppSetup
            active={method === 'oauth'}
            settings={settings}
            actions={actions}
            state={oauthState}
            busy={busy || config.isFetching}
            refresh={() => void config.refetch()}
          />
        </div>
        {settings && (
          <div hidden={method !== 'advanced'}>
            <AdvancedSettings
              settings={settings}
              actions={actions}
              busy={busy}
              credentialsBlocked={credentialsBlocked}
            />
          </div>
        )}
      </MethodContext.Provider>
    </div>
  );
}

function AdvancedSettings({
  settings,
  actions,
  busy,
  credentialsBlocked,
}: {
  settings: OperatorMcpConfig;
  actions: OperatorActions;
  busy: boolean;
  credentialsBlocked: boolean;
}) {
  const safetySwitchId = useId();
  const safetyHelpId = useId();
  const codeSwitchId = useId();
  const codeHelpId = useId();
  const [confirmOff, setConfirmOff] = useState(false);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus(() => setConfirmOff(false));
  return (
    <section aria-labelledby="operator-advanced" className="space-y-3">
      <h2 id="operator-advanced" className="flex items-center gap-2 text-xl font-semibold">
        <SlidersHorizontal aria-hidden className="h-5 w-5" />
        Advanced
      </h2>
      {!settings.claimedHost && (
        <div className="rounded-lg border bg-card p-4">
          <AccessCard
            title="Custom HTTPS proxy"
            headingRef={heading}
            description="Use your own HTTPS proxy with the same access token as the public link."
            toggle={{
              ref: trigger,
              checked: settings.remoteEnabled,
              disabled: busy || (credentialsBlocked && !settings.remoteEnabled),
              disabledReason:
                !settings.hasToken && !settings.remoteEnabled
                  ? 'Create an access token to enable the proxy.'
                  : null,
              onCheckedChange: (remoteEnabled) =>
                remoteEnabled ? actions.patch({ remoteEnabled }) : setConfirmOff(true),
            }}
          >
            <code className="block break-all rounded-md bg-muted p-3 text-sm" translate="no">
              {remoteUrl}
            </code>
            <TokenCard
              settings={settings}
              busy={busy || credentialsBlocked}
              actions={actions.token}
              source="proxy"
            />
            <Alert variant="warn" role="note">
              <AlertDescription>
                Use an HTTPS reverse proxy or tunnel that forwards only{' '}
                <code className="break-all">/operator-remote/mcp</code>. Never expose this endpoint
                with <code>--host</code>. Anyone with the token has the rights of the web UI except
                secrets, approvals, and local-only operations.
              </AlertDescription>
            </Alert>
            <ClientSetup url={remoteUrl} mode="remote" />
            <ConfirmDialog
              open={confirmOff}
              onOpenChange={setConfirmOff}
              onCloseAutoFocus={onCloseAutoFocus}
              title="Turn off the custom HTTPS proxy?"
              description="Proxy clients will lose access. The shared token and Public access settings stay in place."
              confirmText="Turn off proxy"
              variant="destructive"
              confirmDisabled={busy || !settings.remoteEnabled}
              onConfirm={() => actions.patch({ remoteEnabled: false })}
            />
          </AccessCard>
        </div>
      )}
      <div className="flex items-start justify-between gap-4 rounded-lg border bg-card p-4">
        <div className="space-y-1">
          <Label htmlFor={safetySwitchId}>Ask before destructive calls</Label>
          <p id={safetyHelpId} className="text-sm text-muted-foreground">
            This instructs the agent to ask before each destructive call. The server does not
            enforce it. Reconnect your client after a change.
          </p>
        </div>
        <Switch
          id={safetySwitchId}
          checked={settings.confirmDestructive}
          disabled={busy}
          aria-describedby={safetyHelpId}
          onCheckedChange={(confirmDestructive) => actions.patch({ confirmDestructive })}
        />
      </div>
      {!settings.claimedHost && (
        <div className="flex items-start justify-between gap-4 rounded-lg border bg-card p-4">
          <div className="space-y-1">
            <Label htmlFor={codeSwitchId}>Allow code reading</Label>
            <p id={codeHelpId} className="text-sm text-muted-foreground">
              Operators can list, read and search the files of your projects that Git tracks, and
              new files that Git does not ignore. Secret files are left out, but masking of secrets
              inside files is best-effort. A change reaches an offline VM only after DevChain Cloud
              accepts it; until then, Stop from phone ends access at once.
            </p>
          </div>
          <Switch
            id={codeSwitchId}
            checked={settings.codeReadingEnabled}
            disabled={busy}
            aria-describedby={codeHelpId}
            onCheckedChange={(codeReadingEnabled) => actions.patch({ codeReadingEnabled })}
          />
        </div>
      )}
    </section>
  );
}
