import { useId, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  ExternalLink,
  Info,
  MessagesSquare,
  ShieldCheck,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { OPERATOR_PROGRESS_MCP_PATH } from '@devchain/shared';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { AccessCard, type AccessCardStatus } from './AccessCard';
import { CopyField, Disclosure } from './ConnectionFields';
import { RoutineQuestions } from './RoutineQuestions';
import { RelayNotice } from './RelayNotice';
import { useConfirmationFocus } from './useConfirmationFocus';
import type { OperatorActions } from './useOperatorActions';

export function appOrigin(base: string | null): string | null {
  if (!base || !/^https:\/\/[^/]/i.test(base) || /[\s\\]/.test(base)) return null;
  try {
    const url = new URL(base);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

type AppState = AccessCardStatus & {
  message: string;
  origin?: string;
  canStart?: boolean;
  canEdit?: boolean;
  ready?: boolean;
  progress?: boolean;
  check?: boolean;
};

export function appState(settings: OperatorMcpConfig | undefined, stale: boolean): AppState {
  if (stale)
    return {
      label: 'Unavailable',
      tone: 'warn',
      message: 'Retry loading settings above to check app access on Home.',
    };
  if (!settings)
    return { label: 'Checking', tone: 'running', message: 'Reading app settings from Home…' };
  if (settings.claimedHost)
    return {
      label: 'Managed on Home',
      tone: 'neutral',
      message: 'Open Operator MCP on Home to connect an OAuth app. This computer is a claimed VM.',
    };
  const {
    publicStatus,
    publicEnableBlocker: blocker,
    publicProgressSupported: progress,
    publicPermissionsSupported: supported,
  } = settings;
  if (blocker === 'not-signed-in' || publicStatus === 'not-signed-in')
    return {
      label: 'Signed out',
      tone: 'warn',
      message: 'Sign in to DevChain Cloud on this PC under Public access, then check again.',
      check: true,
    };
  if (blocker === 'unsupported' || publicStatus === 'unsupported')
    return {
      label: 'Unsupported',
      tone: 'warn',
      message: 'Update DevChain Cloud to support app connections.',
      check: true,
    };
  if (publicStatus === 'connecting' || progress === null || supported === null)
    return {
      label: 'Connecting',
      tone: 'running',
      message: 'Waiting for Home to connect and check Cloud support.',
      check: true,
    };
  const hasProgress = progress === true && !!settings.publicProgressPublishState;
  const hasWorkspace =
    supported === true &&
    !!settings.publicPermissionsRevision &&
    typeof settings.publicPermissionsEnabled === 'boolean' &&
    typeof settings.publicControlEnabled === 'boolean' &&
    !!settings.publicPermissionsPublishState;
  if (!hasProgress && !hasWorkspace)
    return {
      label: 'Unavailable',
      tone: 'warn',
      message:
        'Update Home and DevChain Cloud to a version that reports app support and sync status.',
      check: true,
    };
  const origin = appOrigin(settings.publicUrlBase);
  if (!origin)
    return {
      label: 'HTTPS required',
      tone: 'warn',
      message: 'Check the HTTPS Bridge address on Home. It must not include credentials.',
      check: true,
    };
  if (!settings.publicVersion || !settings.publicProgressReference)
    return {
      label: 'Waiting for Home',
      tone: 'running',
      message: 'Waiting for the current Home reference and settings.',
      check: true,
    };
  const base = { origin };
  if (!settings.publicEnabled)
    return {
      ...base,
      canStart: true,
      label: settings.publicStoppedAt ? 'Stopped from phone' : 'Public access off',
      tone: 'neutral',
      message: hasWorkspace
        ? 'Turn on Public access, then enable Read only after Home syncs. Full starts off.'
        : 'Turn on Public access for Progress only. Workspace access requires an update.',
    };
  if (
    settings.publicStoppedAt ||
    publicStatus !== 'active' ||
    settings.publicPublishState !== 'accepted'
  )
    return {
      ...base,
      // Connected apps go on meanwhile, so the owner must be able to stop them.
      canEdit: hasWorkspace && settings.publicPermissionsEnabled,
      label: 'Pending sync',
      tone: 'running',
      message: 'Waiting for DevChain Cloud to accept Public access on Home.',
      check: true,
    };
  const progressReady = hasProgress && settings.publicProgressPublishState === 'accepted';
  if (hasWorkspace && settings.publicPermissionsEnabled) {
    if (settings.publicPermissionsPublishState !== 'accepted')
      return {
        ...base,
        canEdit: true,
        check: true,
        label: 'Pending sync',
        tone: 'running',
        message:
          'Waiting for Cloud to accept workspace permissions. Check again before connecting.',
        progress: progressReady,
      };
    return {
      ...base,
      canEdit: true,
      ready: true,
      progress: progressReady,
      label: settings.publicControlEnabled ? 'Full ready' : 'Read only ready',
      tone: 'ok',
      message: 'Cloud has accepted these modes. Each OAuth connection still needs owner approval.',
    };
  }
  if (progressReady)
    return {
      ...base,
      ready: true,
      progress: true,
      canEdit: hasWorkspace,
      label: 'Progress only',
      tone: 'info',
      message: hasWorkspace
        ? 'Workspace access is off. Existing progress connections can still read counts.'
        : 'Only progress is available. Update Home and Cloud for workspace access.',
    };
  if (hasWorkspace)
    return {
      ...base,
      canEdit: true,
      label: 'Workspace access off',
      tone: 'neutral',
      message: 'Enable Read only on Home to offer workspace access to OAuth apps.',
      check: hasProgress,
    };
  return {
    ...base,
    label: 'Pending sync',
    tone: 'running',
    message: 'Waiting for Cloud to accept Progress only.',
    check: true,
  };
}

const confirmations = {
  full: {
    title: 'Enable Full on Home?',
    description:
      'Owners can approve Full for selected workspaces or Entire Home and VMs. Either permits agent delegation and destructive operations in scope. Existing Full approvals can resume. Read only approvals stay read only.',
    confirmText: 'Enable Full',
  },
  pause: {
    title: 'Pause workspace access?',
    description:
      'This turns off Read only and Full for all OAuth connections on this Home. Progress only, the public link and encrypted helpers keep their settings.',
    confirmText: 'Pause workspace access',
  },
};

function PermissionRow({
  title,
  icon: Icon,
  children,
  action,
}: {
  title: string;
  icon: LucideIcon;
  children: ReactNode;
  action: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t py-2">
      <div className="flex min-w-0 flex-[1_1_18rem] items-start gap-3">
        <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div>
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground">{children}</p>
        </div>
      </div>
      <div className="text-muted-foreground">{action}</div>
    </li>
  );
}

export function AppSetup({
  active,
  settings,
  actions,
  state,
  busy,
  refresh,
}: {
  active: boolean;
  settings?: OperatorMcpConfig;
  actions: OperatorActions;
  state: AppState;
  busy: boolean;
  refresh: () => void;
}) {
  const help = useId();
  const managementHelp = useId();
  const [dialog, setDialog] = useState<{
    action: keyof typeof confirmations;
    snapshot: OperatorMcpConfig;
  } | null>(null);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus(() => setDialog(null));
  const enabled = settings?.publicPermissionsEnabled === true;
  const full = settings?.publicControlEnabled === true;
  const readStatus = state.ready ? 'Available' : 'Waiting for Cloud';
  const changed =
    !!dialog &&
    (!state.canEdit ||
      dialog.snapshot.publicVersion !== settings?.publicVersion ||
      dialog.snapshot.publicPermissionsRevision !== settings?.publicPermissionsRevision ||
      dialog.snapshot.publicProgressReference !== settings?.publicProgressReference ||
      dialog.snapshot.publicUrlBase !== settings?.publicUrlBase ||
      dialog.snapshot.publicPermissionsEnabled !== enabled ||
      dialog.snapshot.publicControlEnabled !== full ||
      (dialog.action === 'full' && !state.ready));
  function confirm(action: keyof typeof confirmations, button: HTMLButtonElement) {
    if (!settings) return;
    trigger.current = button;
    setDialog({ action, snapshot: settings });
  }
  function startApps() {
    if (!settings) return;
    heading.current?.focus();
    actions.enable(settings, 'encrypted-only', true);
  }
  function readOnly() {
    if (!settings) return;
    heading.current?.focus();
    actions.permissions(settings, true, false);
  }
  function enableFull(event: MouseEvent<HTMLButtonElement>) {
    confirm('full', event.currentTarget);
  }
  function pause(event: MouseEvent<HTMLButtonElement>) {
    confirm('pause', event.currentTarget);
  }
  const prompt = confirmations[dialog?.action ?? 'pause'];
  return (
    <AccessCard
      title="OAuth Connections"
      icon={MessagesSquare}
      headingRef={heading}
      status={state}
      description={state.message}
    >
      {settings && <RelayNotice settings={settings} />}
      {state.check && (
        <Button variant="outline" size="sm" disabled={busy} onClick={refresh}>
          Check again
        </Button>
      )}
      {state.origin && settings && (
        <div className="space-y-3 text-sm">
          <div className="space-y-2 rounded-lg border bg-card p-4">
            <h3 className="text-base font-semibold">OAuth setup</h3>
            {state.ready && (
              <>
                <p className="text-muted-foreground">
                  Add this MCP server in your app and choose OAuth.
                </p>
                <CopyField
                  key={state.origin}
                  kind="app URL"
                  value={state.origin + OPERATOR_PROGRESS_MCP_PATH}
                />
              </>
            )}
            {state.canStart && (
              <div className="flex flex-wrap items-center gap-3">
                <p id={help} className="flex-[1_1_20rem]">
                  Enable apps and encrypted devices without creating a token.{' '}
                  {settings.tokenAccessEnabled
                    ? 'Your saved link stays disabled. You keep its URL and the shared proxy token.'
                    : 'The public link stays off.'}
                </p>
                <Button size="sm" disabled={busy} aria-describedby={help} onClick={startApps}>
                  Turn on for apps
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="flex items-center gap-2">
                  <ShieldCheck aria-hidden className="h-4 w-4 text-muted-foreground" />
                  Home reference
                </span>
                <code className="break-all font-semibold" translate="no">
                  {settings.publicProgressReference}
                </code>
                <span className="text-muted-foreground">Match this on the approval page.</span>
              </div>
              <Button asChild size="sm" variant="outline" className="gap-2">
                <a
                  href={state.origin + '/oauth/connected'}
                  aria-describedby={managementHelp}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Connected apps
                  <ExternalLink aria-hidden className="h-4 w-4" />
                </a>
              </Button>
            </div>
            {state.ready && (
              <p className="text-muted-foreground">
                Sign in as the owner. Verify the client origin, full client ID, callback origin,
                mode and scope before approval.
              </p>
            )}
            <span id={managementHelp} className="sr-only">
              Opens in a new tab.
            </span>
          </div>
          <div className="rounded-lg border bg-card p-4">
            {(state.progress || state.canEdit) && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                  <h3 className="text-base font-semibold">Available permissions</h3>
                  {state.canEdit && enabled && (
                    <Button size="sm" variant="outline" disabled={busy} onClick={pause}>
                      Pause workspace access
                    </Button>
                  )}
                </div>
                <ul>
                  {state.progress && (
                    <PermissionRow title="Progress only" icon={Activity} action="Available">
                      See project names and pending question counts across all workspaces on this
                      Home and its current and future connected VMs.
                    </PermissionRow>
                  )}
                  {state.canEdit && (
                    <>
                      <PermissionRow
                        title="Read only"
                        icon={BookOpen}
                        action={
                          enabled ? (
                            readStatus
                          ) : (
                            <Button size="sm" disabled={busy} onClick={readOnly}>
                              Enable Read only
                            </Button>
                          )
                        }
                      >
                        Read authorized project content and transcripts. Cannot change data or
                        delegate work.
                      </PermissionRow>
                      <PermissionRow
                        title="Full"
                        icon={Terminal}
                        action={
                          enabled ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy || (!full && !state.ready)}
                              onClick={full ? readOnly : enableFull}
                            >
                              {full ? 'Turn off Full' : 'Enable Full'}
                            </Button>
                          ) : (
                            'Off'
                          )
                        }
                      >
                        Also launch sessions, message agents, assign and delegate work, and make
                        destructive changes in either workspace scope.
                      </PermissionRow>
                    </>
                  )}
                </ul>
              </>
            )}
            <Alert variant="warn" role="note" className="bg-status-warn/10 p-3">
              <Info aria-hidden className="h-4 w-4" />
              <AlertDescription>
                OAuth traffic is encrypted in transit. DevChain Cloud processes requests and results
                for approved calls.
                <p>
                  For additional privacy, use{' '}
                  <strong>Public access → End-to-end encrypted access</strong>.
                </p>
                {settings.publicAllowlist.length > 0 && (
                  <p>
                    Allowed IP addresses under Public access also restrict OAuth apps, even when the
                    public link is off.
                  </p>
                )}
              </AlertDescription>
            </Alert>
          </div>
          <div className="rounded-lg border bg-card px-4">
            <Disclosure title="How approval and coverage work" icon={Info}>
              <p>
                <strong>Connecting an app.</strong> In ChatGPT / Dot, add a custom MCP server and
                choose OAuth. Approve one mode and scope for each connection.
              </p>
              <p>
                <strong>Connected apps.</strong> Check VM coverage, last successful activity and
                expiry. You can reduce access, pause or revoke an individual connection even when
                Home is offline.
              </p>
              <p>
                <strong>Selected workspaces</strong> includes only the workspaces you choose today.
                Even selecting all excludes future workspaces.
              </p>
              <p>
                <strong>Entire Home and VMs</strong> includes future workspaces and permitted
                installation operations.
              </p>
              <p>
                <strong>VM coverage.</strong> Home routes calls online. Current and future VMs can
                serve eligible projects within the approved scope. Offline, only verified VMs answer
                directly using the last confirmed assignments. Changes take effect after sync.
              </p>
              <p>
                <strong>Expiry.</strong> Access expires after 30 consecutive days without successful
                activity. Discovery and token renewal do not extend it. To add access or change
                modes, reconnect from your app and approve the new access on DevChain.
              </p>
              <p>
                <strong>Stopping access.</strong> Turning off Public access or using Stop on your
                phone resets Read only and Full. Revoking a connection leaves the Operator token and
                encrypted helpers unchanged.
              </p>
            </Disclosure>
          </div>
        </div>
      )}
      {active && settings && !settings.claimedHost && <RoutineQuestions />}
      <ConfirmDialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        title={prompt.title}
        description={
          changed
            ? 'Home settings changed. Cancel and review the current settings.'
            : prompt.description
        }
        confirmText={prompt.confirmText}
        confirmDisabled={busy || changed}
        variant="destructive"
        onConfirm={() => {
          if (dialog && !changed && !busy)
            actions.permissions(
              dialog.snapshot,
              dialog.action === 'full',
              dialog.action === 'full',
            );
        }}
      />
    </AccessCard>
  );
}
