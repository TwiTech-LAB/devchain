import { isOperatorLinkInstanceId } from '@devchain/shared';
import { useEffect, useId, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import type { ApprovedOperatorHelper } from '@/modules/settings/operator-helper-settings';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { useToast } from '@/ui/hooks/use-toast';
import { SessionApiError } from '@/ui/lib/http-json';
import {
  approvedOperatorHelpersKey,
  createOperatorHelperOffer,
  dropFromHelperList,
  fetchApprovedOperatorHelpers,
  fetchPendingOperatorHelpers,
  pendingOperatorHelpersKey,
  refreshOperatorHelpers,
  revokeOperatorHelper,
} from '@/ui/lib/operator-mcp';
import { Disclosure } from './ConnectionFields';
import { HelperRequest } from './HelperRequest';
import { RelayNotice } from './RelayNotice';
import { useConfirmationFocus } from './useConfirmationFocus';

function setupDisabledReason(settings: OperatorMcpConfig): string | null {
  if (!settings.publicEnabled) return 'Turn on Public access to add a helper.';
  if (settings.publicStatus === 'unsupported') {
    return 'This DevChain Cloud bridge does not support encrypted helpers.';
  }
  if (
    settings.publicEnableBlocker ||
    !isOperatorLinkInstanceId(settings.publicUrlBase?.split('/').pop()) ||
    (settings.publicStatus !== 'active' && settings.publicStatus !== 'pending')
  ) {
    return 'Connect to DevChain Cloud to add a helper.';
  }
  return null;
}

export function pendingRequestLabel(count: number) {
  return `${count} pending ${count === 1 ? 'request' : 'requests'}`;
}

function helperSummary(settings: OperatorMcpConfig, pendingCount: number) {
  if (pendingCount > 0) {
    return (
      <span className="text-status-warn" aria-live="polite">
        {pendingRequestLabel(pendingCount)}
      </span>
    );
  }
  if (settings.hasApprovedHelpers) return 'Devices approved';
  if (settings.publicEnabled && !settings.tokenAccessEnabled) return 'Set up a device';
  return 'Optional';
}

export function usePendingHelpers(enabled: boolean) {
  return useQuery(
    {
      queryKey: pendingOperatorHelpersKey,
      queryFn: fetchPendingOperatorHelpers,
      retry: false,
      enabled,
    },
    useHomeQueryClient(),
  );
}

export function HelpersCard({
  pending,
  appsAvailable,
  settings,
  busy,
  onEnable,
}: {
  pending: ReturnType<typeof usePendingHelpers>;
  appsAvailable: boolean | null;
  settings: OperatorMcpConfig;
  busy: boolean;
  onEnable: () => void;
}) {
  const client = useHomeQueryClient();
  const approved = useQuery(
    {
      queryKey: approvedOperatorHelpersKey,
      queryFn: fetchApprovedOperatorHelpers,
      refetchInterval: 60_000,
    },
    client,
  );
  const [target, setTarget] = useState<ApprovedOperatorHelper | null>(null);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus(() => setTarget(null));
  const revoke = useMutation(
    {
      mutationFn: revokeOperatorHelper,
      onSuccess: (_, { kid, approvedAt }) =>
        dropFromHelperList<ApprovedOperatorHelper>(
          client,
          approvedOperatorHelpersKey,
          (helper) => helper.kid !== kid || helper.approvedAt !== approvedAt,
        ),
      onError: (error) => {
        if (error instanceof SessionApiError && error.status === 409) {
          return refreshOperatorHelpers(client);
        }
      },
    },
    client,
  );
  const disabledReason = setupDisabledReason(settings);
  const reasonId = useId();
  const error = approved.error ?? pending.error ?? revoke.error;

  const summary = helperSummary(settings, pending.data?.length ?? 0);
  // An approved helper gets the answer of a waiting one until the bridge has accepted it.
  const canWait = !!pending.data?.length || !!approved.data?.length;

  return (
    <Disclosure title="End-to-end encrypted access" icon={ShieldCheck} summary={summary}>
      <p className="text-sm text-muted-foreground">
        Run a helper on the other computer to keep calls and responses private from DevChain Cloud.
        Compare the safety codes on both computers before approving the request. An approved helper
        can read and change every project on Home and its VMs.
      </p>
      {!settings.publicEnabled && !settings.publicEnableBlocker && appsAvailable !== null && (
        <>
          {settings.tokenAccessEnabled && (
            <p className="text-sm">
              Your saved link will stay disabled. You keep the URL and proxy token.
            </p>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={onEnable}>
            {appsAvailable ? 'Enable devices and apps' : 'Use encrypted access only'}
          </Button>
        </>
      )}
      {disabledReason ? (
        <div className="space-y-2">
          <Button size="sm" disabled aria-describedby={reasonId}>
            Add helper
          </Button>
          <p id={reasonId} className="text-sm text-muted-foreground">
            {disabledReason}
          </p>
        </div>
      ) : (
        <HelperSetup busy={busy} />
      )}
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}
      {canWait && <RelayNotice settings={settings} role="note" />}
      <section className="space-y-2">
        <h4 ref={heading} tabIndex={-1} className="text-sm font-medium">
          Approved helpers
        </h4>
        {approved.isPending && <p className="text-sm text-muted-foreground">Loading helpers…</p>}
        {approved.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">No approved helpers.</p>
        )}
        {!!approved.data?.length && (
          <ul className="divide-y rounded-md border">
            {approved.data.map((helper) => (
              <li
                key={helper.kid}
                className="flex flex-wrap items-start justify-between gap-3 p-3 text-sm"
              >
                <div className="min-w-0 space-y-1">
                  <p className="break-words font-medium">{helper.label}</p>
                  <p className="text-muted-foreground">
                    Key ID <code translate="no">{helper.kid.slice(0, 8)}</code>
                  </p>
                  <p className="text-muted-foreground">
                    Approved{' '}
                    <time dateTime={helper.approvedAt}>
                      {new Date(helper.approvedAt).toLocaleString()}
                    </time>
                  </p>
                  <p className="text-muted-foreground">
                    Last seen{' '}
                    <time dateTime={helper.lastSeenAt}>
                      {new Date(helper.lastSeenAt).toLocaleString()}
                    </time>
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Revoke ${helper.label}`}
                  disabled={revoke.isPending}
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setTarget(helper);
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-2">
        <h4 className="text-sm font-medium">Pending requests</h4>
        {pending.isPending && <p className="text-sm text-muted-foreground">Loading requests…</p>}
        {pending.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">No pending requests.</p>
        )}
        {!!pending.data?.length && (
          <ul className="divide-y rounded-md border">
            {pending.data.map((request) => (
              <li key={request.pendingId} className="space-y-3 p-3">
                <HelperRequest request={request} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        title="Revoke helper access?"
        description={
          <span className="break-all">{target?.label} will lose Operator MCP access.</span>
        }
        confirmText="Revoke"
        variant="destructive"
        onConfirm={() => {
          if (target) revoke.mutate({ kid: target.kid, approvedAt: target.approvedAt });
        }}
      />
    </Disclosure>
  );
}

function HelperSetup({ busy }: { busy: boolean }) {
  const client = useHomeQueryClient();
  const { toast } = useToast();
  const offer = useMutation({ mutationFn: createOperatorHelperOffer, gcTime: 0 }, client);
  const { data: setup, reset } = offer;
  useEffect(() => {
    if (!setup) return;
    const timeout = window.setTimeout(reset, Math.max(0, setup.expiresAt - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [reset, setup]);

  const copy = async () => {
    if (!setup || setup.expiresAt <= Date.now()) return;
    try {
      await navigator.clipboard.writeText(setup.installBlock);
      toast({ title: 'Setup command copied' });
    } catch {
      toast({
        title: 'Could not copy the setup command',
        description: 'Select and copy the command manually.',
        variant: 'destructive',
      });
    }
  };

  const expiresAt = setup && new Date(setup.expiresAt);
  return (
    <div className="space-y-2">
      <Button size="sm" disabled={busy || offer.isPending} onClick={() => offer.mutate()}>
        {offer.isPending ? 'Creating setup command…' : 'Add helper'}
      </Button>
      {offer.error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{offer.error.message}</AlertDescription>
        </Alert>
      )}
      {setup && expiresAt && (
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-sm">
            Run this command as the OS user that runs your MCP client. It prints the setup for stdio
            and for HTTP on 127.0.0.1.
          </p>
          <pre
            tabIndex={0}
            className="select-all whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs"
            translate="no"
          >
            {setup.installBlock}
          </pre>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              Expires <time dateTime={expiresAt.toISOString()}>{expiresAt.toLocaleString()}</time>
            </p>
            <Button size="sm" variant="outline" onClick={copy}>
              Copy setup command
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
