import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, Globe, Info, Network } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { Label } from '@/ui/components/ui/label';
import { Textarea } from '@/ui/components/ui/textarea';
import { useRuntime } from '@/ui/hooks/useRuntime';
import { HOME_BACKEND } from '@/ui/lib/api-transport';
import type { ActiveRemote } from '@/ui/lib/backend-context';
import { persistCloudTarget } from '@/ui/lib/cloud-target';
import { fetchOperatorMcpRemotes, operatorMcpRemotesKey } from '@/ui/lib/operator-mcp';
import { AccessCard, type AccessCardStatus } from './AccessCard';
import { ClientSetup } from './ClientSetup';
import { CopyField, Disclosure } from './ConnectionFields';
import { HelpersCard, type usePendingHelpers } from './HelpersCard';
import { RelayNotice } from './RelayNotice';
import { TokenCard } from './TokenCard';
import type { OperatorActions } from './useOperatorActions';
import { useConfirmationFocus } from './useConfirmationFocus';

const registeredVmsRefreshMs = 30_000;

const confirmations = {
  pause: {
    title: 'Turn off Public access?',
    description:
      'This pauses the public link and encrypted connections. You keep the URL, token and device approvals. Local access and your custom HTTPS proxy stay unchanged.',
    confirmText: 'Turn off Public access',
  },
  disable: {
    title: 'Disable public link?',
    description:
      'Clients using the public link will lose access. Encrypted connections and your custom HTTPS proxy keep working.',
    confirmText: 'Disable public link',
  },
  rotate: {
    title: 'Replace public link?',
    description:
      'The current link stops working. Update your clients with the new URL. The access token stays the same.',
    confirmText: 'New link',
  },
};

function SignIn() {
  const { cloudUiEnabled } = useRuntime();
  const navigate = useNavigate();
  if (!cloudUiEnabled)
    return (
      <p className="text-sm">
        Sign in to DevChain Cloud on this PC. The Cloud page is unavailable in this installation.
      </p>
    );
  return (
    <Button
      size="sm"
      onClick={() => {
        persistCloudTarget({ backend: HOME_BACKEND, remoteName: null });
        navigate('/cloud?section=account');
      }}
    >
      Sign in on this PC
    </Button>
  );
}

function linkAction(settings: OperatorMcpConfig) {
  if (settings.publicStoppedAt && !settings.hasPublicLink) {
    return settings.hasToken
      ? 'restart with a new link and reuse your access token.'
      : 'restart with a new link and a new access token.';
  }
  if (settings.hasPublicLink) {
    return settings.hasToken
      ? 'resume your saved link with the same access token and keep all approved devices.'
      : 'reuse the saved link and create an access token.';
  }
  return settings.hasToken
    ? 'create a public link using your existing access token.'
    : 'create a public link and an access token.';
}

function publicDescription(
  settings: OperatorMcpConfig,
  apps: boolean | null,
  withoutLink: boolean,
) {
  const { publicEnabled: on, publicEnableBlocker } = settings;
  const defaultDescription = 'Connect through DevChain Cloud.';
  if (publicEnableBlocker) return defaultDescription;
  if (apps === null) return 'Checking which connections DevChain Cloud supports…';
  if (!withoutLink) {
    if (on) return defaultDescription;
    const description = `Turn on to ${linkAction(settings)}`;
    return apps ? `${description} This also allows approved apps to reconnect.` : description;
  }
  if (apps) {
    return on
      ? 'Apps and encrypted connections are enabled. The public link is off.'
      : 'Turn on to allow apps and encrypted connections. The public link will stay off.';
  }
  return on
    ? 'Only end-to-end encrypted connections are enabled.'
    : 'Turn on to resume encrypted access only. The public link will stay off.';
}

function allowlistHelp(apps: boolean | null) {
  if (apps === null)
    return 'Applies to the public token link and to OAuth app calls when available.';
  if (!apps) return 'Applies only to calls through the public token link.';
  return 'Applies to OAuth app calls and the public token link, even when only one is enabled. Encrypted helpers and your custom proxy are unaffected.';
}

function publicStatus(
  settings: OperatorMcpConfig,
  ready: boolean,
  apps: boolean | null,
): AccessCardStatus {
  if (settings.claimedHost) return { label: 'Managed on Home', tone: 'neutral' };
  if (!settings.publicEnabled) return { label: 'Off', tone: 'neutral' };
  switch (settings.publicStatus) {
    case 'not-signed-in':
      return { label: 'Not signed in', tone: 'warn' };
    case 'unsupported':
      return { label: 'Unsupported', tone: 'warn' };
    case 'connecting':
      return { label: 'Connecting', tone: 'running' };
    case 'active':
      if (settings.publicPublishState !== 'accepted') return { label: 'Pending', tone: 'running' };
      if (apps === null && !settings.tokenAccessEnabled)
        return { label: 'Pending', tone: 'running' };
      if (!settings.tokenAccessEnabled)
        return { label: apps ? 'Active' : 'Encrypted only', tone: 'ok' };
      if (ready) return { label: 'Active', tone: 'ok' };
  }
  return { label: 'Pending', tone: 'running' };
}

export function publicAccessState(
  settings: OperatorMcpConfig,
  url: string | null,
  credentialsBlocked: boolean,
) {
  const {
    publicEnabled: on,
    hasApprovedHelpers,
    tokenAccessEnabled,
    publicEnableBlocker: blocker,
  } = settings;
  const stoppedAt = on ? null : settings.publicStoppedAt;
  const apps = credentialsBlocked || blocker ? null : (settings.publicProgressSupported ?? null);
  const scoped = !credentialsBlocked && settings.publicPermissionsSupported === true;
  const publishedApps =
    apps === null ? null : apps || (scoped && settings.publicPermissionsEnabled === true);
  const withoutLink =
    (!tokenAccessEnabled && (on || hasApprovedHelpers || apps || scoped)) ||
    (!!stoppedAt && hasApprovedHelpers);
  const showLinkAction = withoutLink && !blocker && (on || apps !== null);
  const status: AccessCardStatus = credentialsBlocked
    ? { label: 'Unavailable', tone: 'warn' }
    : publicStatus(settings, !!url, publishedApps);
  return { apps, scoped, publishedApps, withoutLink, showLinkAction, status, stoppedAt };
}

export function PublicAccessCard({
  active,
  state,
  pendingHelpers,
  settings,
  actions,
  url,
  rotating,
  linkError,
  credentialsBlocked,
  consumeSetupRequest,
}: {
  active: boolean;
  state: ReturnType<typeof publicAccessState>;
  pendingHelpers: ReturnType<typeof usePendingHelpers>;
  settings: OperatorMcpConfig;
  actions: OperatorActions;
  url: string | null;
  rotating: boolean;
  linkError: Error | null;
  credentialsBlocked: boolean;
  consumeSetupRequest?: () => void;
}) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState<keyof typeof confirmations | null>(null);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus(() => setConfirm(null));
  const [allowlistDraft, setAllowlistDraft] = useState<string | null>(null);
  const busy = actions.busy || rotating;
  const credentialsBusy = busy || credentialsBlocked;
  const { publicEnabled: on, hasApprovedHelpers, tokenAccessEnabled } = settings;
  const blocker = settings.publicEnableBlocker;
  const { apps, scoped, publishedApps, withoutLink, showLinkAction, status, stoppedAt } = state;
  const lastConnection = settings.publicLastConnection;

  function pendingMessage() {
    if (!on || blocker || linkError) return null;
    if (rotating) return 'Replacing the public link…';
    if (settings.publicStatus === 'connecting') return 'Connecting to DevChain Cloud…';
    if (settings.publicStatus !== 'active' || (tokenAccessEnabled && !url)) {
      return 'Waiting for DevChain Cloud to accept the settings.';
    }
    return null;
  }

  function ask(action: keyof typeof confirmations, button: HTMLButtonElement | null) {
    trigger.current = button;
    setConfirm(action);
  }

  function changeAccess() {
    if (confirm === 'pause') actions.patch({ publicEnabled: false });
    if (confirm === 'disable') actions.patch({ tokenAccessEnabled: false });
    if (confirm === 'rotate') actions.rotate();
  }

  if (settings.claimedHost) {
    return (
      <AccessCard
        title="Public access"
        icon={Globe}
        status={status}
        toggle={{
          checked: false,
          disabled: true,
          disabledReason: 'Manage Public access on home DevChain.',
        }}
      />
    );
  }

  const pending = pendingMessage();
  const disclosure = (
    <Alert variant="warn" role="note" className="bg-status-warn/10 p-3">
      <Info aria-hidden className="h-4 w-4" />
      <AlertDescription>
        DevChain Cloud can read calls and the access token sent through the public link.
        {settings.remoteEnabled && ' This link shares the token used by your custom HTTPS proxy.'}
      </AlertDescription>
    </Alert>
  );
  return (
    <AccessCard
      title="Public access"
      icon={Globe}
      headingRef={heading}
      status={status}
      description={publicDescription(settings, publishedApps, withoutLink)}
      toggle={{
        ref: toggle,
        checked: on,
        disabled: busy || (!on && apps === null),
        onCheckedChange: (enabled) => {
          if (enabled) actions.enable(settings, withoutLink ? 'encrypted-only' : 'link');
          else ask('pause', toggle.current);
        },
      }}
    >
      <RelayNotice settings={settings} />
      <div className="space-y-3 rounded-lg border bg-card p-4">
        <h3 className="text-sm font-semibold">Public endpoint</h3>
        {stoppedAt && (
          <Alert role="status" variant="warn">
            <AlertDescription>
              Stopped from a phone on{' '}
              <time dateTime={stoppedAt}>{new Date(stoppedAt).toLocaleString()}</time>. The old URL
              is gone.
            </AlertDescription>
          </Alert>
        )}
        {blocker === 'not-signed-in' && <SignIn />}
        {blocker === 'unsupported' && (
          <p role="status" className="text-sm">
            Update DevChain Cloud to a version that supports Public access. Local access and your
            custom HTTPS proxy work independently.
          </p>
        )}
        {pending && (
          <p role="status" className="text-sm text-muted-foreground">
            {pending}
          </p>
        )}
        {linkError && (
          <p role="alert" className="text-sm text-destructive">
            Could not load the public link. Retrying…
          </p>
        )}
        {url && <CopyField key={active ? 'visible' : 'hidden'} publicUrl kind="URL" value={url} />}
        {on && tokenAccessEnabled && settings.hasToken && (
          <TokenCard
            settings={settings}
            actions={actions.token}
            source="public"
            busy={credentialsBusy}
          />
        )}
        {showLinkAction && <p className="text-sm">You can also {linkAction(settings)}</p>}
        {showLinkAction && (
          <Button
            size="sm"
            variant="outline"
            disabled={credentialsBusy || apps === null}
            onClick={() => actions.enable(settings, 'link')}
          >
            {stoppedAt ? 'Restart with a new link' : 'Add public link'}
          </Button>
        )}
        {(!blocker || (on && tokenAccessEnabled)) && disclosure}
      </div>
      <div className="rounded-lg border bg-card px-4">
        {url && (
          <ClientSetup
            active={active}
            mode="public"
            url={url}
            consumeOpenRequest={active ? consumeSetupRequest : undefined}
          />
        )}
        <HelpersCard
          pending={pendingHelpers}
          appsAvailable={apps}
          settings={settings}
          busy={credentialsBusy}
          onEnable={() => actions.enable(settings, 'encrypted-only')}
        />
        {(tokenAccessEnabled || apps || scoped) && (
          <Disclosure title="Allowed IP addresses" icon={Network}>
            <Label htmlFor="operator-mcp-public-allowlist" className="sr-only">
              Allowed IP addresses
            </Label>
            <Textarea
              id="operator-mcp-public-allowlist"
              name="publicAllowlist"
              autoComplete="off"
              spellCheck={false}
              aria-describedby="operator-mcp-public-allowlist-help"
              value={allowlistDraft ?? settings.publicAllowlist.join('\n')}
              onChange={(event) => setAllowlistDraft(event.target.value)}
              disabled={busy}
              rows={3}
            />
            <p id="operator-mcp-public-allowlist-help" className="text-sm text-muted-foreground">
              {allowlistHelp(scoped || apps)} Enter one address or range per line. Leave empty to
              allow every address.
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={allowlistDraft === null || busy}
              onClick={() => {
                const publicAllowlist = (allowlistDraft ?? '')
                  .split('\n')
                  .map((line) => line.trim())
                  .filter(Boolean);
                actions.patch({ publicAllowlist }, () => setAllowlistDraft(null));
              }}
            >
              Save allowed addresses
            </Button>
          </Disclosure>
        )}
        {(on || tokenAccessEnabled || lastConnection || hasApprovedHelpers) && (
          <Disclosure title="Connection details" icon={Activity}>
            <dl className="text-sm">
              <dt className="font-medium">Last token connection</dt>
              <dd className="text-muted-foreground">
                {lastConnection ? (
                  <ConnectionDetails connection={lastConnection} />
                ) : (
                  'No connection yet'
                )}
              </dd>
            </dl>
            <PublicFallbackStatus settings={settings} />
            {tokenAccessEnabled && (
              <div className="flex flex-wrap gap-2">
                {settings.hasPublicLink && !blocker && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={credentialsBusy}
                    onClick={(event) => ask('rotate', event.currentTarget)}
                  >
                    New link
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={(event) => ask('disable', event.currentTarget)}
                >
                  Disable public link
                </Button>
              </div>
            )}
          </Disclosure>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        onConfirm={changeAccess}
        variant="destructive"
        confirmDisabled={
          busy ||
          (confirm === 'rotate' && credentialsBlocked) ||
          (confirm === 'pause' ? !on : !tokenAccessEnabled)
        }
        {...confirmations[confirm ?? 'pause']}
        description={
          <>
            {confirmations[confirm ?? 'pause'].description}
            {(apps !== false || scoped) &&
              confirm === 'pause' &&
              ' This also pauses connected apps and resets Read only and Full on Home.'}
            {publishedApps && confirm === 'disable' && ' Connected apps keep their access.'}
          </>
        }
      />
    </AccessCard>
  );
}

type VmPublicStatus = OperatorMcpConfig['publicVmStatuses'][number];

function vmStatusText(
  remote: ActiveRemote,
  status: VmPublicStatus | undefined,
  publicVersion: string | null,
  publicationPending: boolean,
): string {
  if (!status || !remote.online || !remote.versionMatches || remote.apiKeyRejected) {
    return 'Offline or another DevChain version';
  }
  if (publicationPending || !publicVersion || status.version !== publicVersion) {
    return 'Settings pending';
  }
  if (!status.bound) return 'Not signed in to DevChain Cloud';
  if (status.eligible === true) return 'Ready';
  if (status.eligible === false) return 'Not signed in to DevChain Cloud with this account';
  return 'Checking DevChain Cloud';
}

function PublicFallbackStatus({ settings }: { settings: OperatorMcpConfig }) {
  const { data: remotes = [] } = useQuery(
    {
      queryKey: operatorMcpRemotesKey,
      queryFn: fetchOperatorMcpRemotes,
      refetchInterval: registeredVmsRefreshMs,
    },
    useHomeQueryClient(),
  );
  if (!settings.publicEnabled) {
    return remotes.length > 0 ? (
      <p className="text-sm text-muted-foreground">
        Public access is off. The VMs do not answer the link.
      </p>
    ) : null;
  }

  const vmStatuses = new Map(
    (settings.publicVmStatuses ?? []).map((status) => [status.remoteId, status]),
  );
  const unsupported = settings.publicFallbackSupported === false;
  const publicationPending = settings.publicPublishState === 'pending';

  return (
    <>
      {unsupported && (
        <p className="text-sm text-muted-foreground">
          This DevChain Cloud version does not support VM fallback.
        </p>
      )}
      {!unsupported && settings.publicVersion && publicationPending && (
        <p className="text-sm text-muted-foreground">
          Waiting for DevChain Cloud to accept the new settings.
        </p>
      )}
      {remotes.length > 0 && (
        <div className="space-y-2 text-sm">
          <h4 id="operator-mcp-vms-label" className="font-medium">
            VMs
          </h4>
          <ul aria-labelledby="operator-mcp-vms-label" className="divide-y rounded-md border">
            {remotes.map((remote) => {
              const status = vmStatuses.get(remote.id);
              return (
                <li key={remote.id} className="space-y-1 px-3 py-2">
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
                    <span className="min-w-0 break-words font-medium">{remote.name}</span>
                    <span className="text-muted-foreground">
                      {vmStatusText(remote, status, settings.publicVersion, publicationPending)}
                    </span>
                  </div>
                  {status?.lastConnection && (
                    <p className="text-muted-foreground">
                      Last connection{' · '}
                      <ConnectionDetails connection={status.lastConnection} />
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          {(settings.publicProgressSupported || settings.publicPermissionsSupported) && (
            <p className="text-muted-foreground">
              For app coverage, open OAuth Connections → Connected apps. The list above shows
              readiness for encrypted devices and public links.
            </p>
          )}
          <p className="text-muted-foreground">
            When this PC is off, ready VMs can handle encrypted connections.
            {settings.tokenAccessEnabled && ' They can also handle calls through the public link.'}
          </p>
        </div>
      )}
    </>
  );
}

function ConnectionDetails({
  connection,
}: {
  connection: NonNullable<OperatorMcpConfig['publicLastConnection']>;
}) {
  return (
    <>
      <time dateTime={connection.at}>{new Date(connection.at).toLocaleString()}</time>
      {' · '}
      <span className="break-all">{connection.ip}</span>
    </>
  );
}
