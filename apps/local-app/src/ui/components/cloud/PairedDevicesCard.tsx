import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Pencil, Smartphone } from 'lucide-react';
import { Badge } from '@/ui/components/ui/badge';
import { Button } from '@/ui/components/ui/button';
import { Checkbox } from '@/ui/components/ui/checkbox';
import { Switch } from '@/ui/components/ui/switch';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { cn } from '@/ui/lib/utils';
import {
  usePairedDevices,
  type PairedDevice,
  type PairedDeviceWorkspace,
} from '@/ui/hooks/usePairedDevices';
import type { RemoteListItemDto } from '@/modules/remotes/dtos/remote.dto';
import { HOME_BACKEND, type BackendId } from '@/ui/lib/api-transport';

export type PairedDevicesVm = Pick<
  RemoteListItemDto,
  'id' | 'name' | 'online' | 'apiKeyRejected' | 'version' | 'versionMatches'
>;

/** The phone in the un-pair dialog, and the VMs that the dialog showed when it opened. */
interface PendingRemoval {
  device: PairedDevice;
  /** Null if the list of VMs was not loaded. */
  vmIds: string[] | null;
  alsoOnVms: boolean;
}

/**
 * Desktop "Paired devices" card — lists the phones/devices paired with this account and lets
 * the user reveal each one's E2EE safety number, compare it with the number in the phone's
 * Preferences, and confirm a match on the PC.
 */
export function PairedDevicesCard({
  backend,
  vms = NO_VMS,
  className,
}: {
  /** Lists the selected instance's devices; defaults to this PC. */
  backend?: BackendId;
  /** The VMs of this PC, or null while they are not loaded. */
  vms?: PairedDevicesVm[] | null;
  className?: string;
}) {
  const {
    devices,
    unpairedDevices,
    workspaces,
    loading,
    error,
    reload,
    fetchSafetyNumber,
    verifyDevice,
    unpairDevice,
    updateLocalAlias,
    updateWorkspaceAccess,
    setHelperApproval,
  } = usePairedDevices(backend);
  const [pending, setPending] = useState<PendingRemoval | null>(null);
  const [unpairFailed, setUnpairFailed] = useState(false);
  const isHome = backend === undefined || backend === HOME_BACKEND;
  const machine = isHome ? 'this computer' : 'this VM';
  const pendingRemoval = pending?.device ?? null;
  // A VM that the user adds while the dialog is open keeps the phone.
  const shownVms = (vms ?? []).filter(({ id }) => pending?.vmIds?.includes(id));
  const olderEntries = devices.filter((device) => device.olderEntry);

  const unpair = async (kid: string, remoteIds: string[]) => {
    setUnpairFailed(false);
    try {
      await unpairDevice(kid, remoteIds);
    } catch {
      setUnpairFailed(true);
    }
  };

  const renderRow = (device: PairedDevice) => (
    <DeviceRow
      key={JSON.stringify([backend, device.kid])}
      device={device}
      workspaces={workspaces}
      fetchSafetyNumber={fetchSafetyNumber}
      verifyDevice={verifyDevice}
      updateLocalAlias={updateLocalAlias}
      updateWorkspaceAccess={updateWorkspaceAccess}
      setHelperApproval={setHelperApproval}
      onUnpair={() =>
        setPending({
          device,
          vmIds: isHome ? (vms?.map(({ id }) => id) ?? null) : [],
          alsoOnVms: true,
        })
      }
    />
  );

  return (
    <div
      className={cn(
        'rounded-xl border border-border bg-card shadow-sm p-6 lg:p-8 space-y-4',
        className,
      )}
      data-testid="paired-devices-card"
    >
      <div className="flex items-center gap-2">
        <Smartphone className="h-5 w-5 text-muted-foreground" />
        <span className="text-base font-semibold">Paired devices</span>
      </div>
      {unpairFailed && (
        <p className="text-sm text-destructive" role="alert">
          Couldn’t un-pair this device.
        </p>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">Checking paired devices…</p>
      ) : error ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">Couldn’t load paired devices.</p>
          <Button variant="outline" size="sm" onClick={() => void reload()}>
            Retry
          </Button>
        </div>
      ) : devices.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No devices paired yet. Sign in a phone to compare its safety number here.
        </p>
      ) : (
        <>
          <div className="divide-y divide-border border-y border-border">
            {devices.filter((device) => !device.olderEntry).map(renderRow)}
          </div>
          {olderEntries.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">
                Older entries of the same app ({olderEntries.length})
              </summary>
              <div className="mt-2 divide-y divide-border border-y border-border">
                {olderEntries.map(renderRow)}
              </div>
            </details>
          )}
        </>
      )}

      {!loading && !error && unpairedDevices.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-muted-foreground">
            Un-paired phones ({unpairedDevices.length})
          </summary>
          <ul className="mt-2 divide-y divide-border border-y border-border">
            {unpairedDevices.map((device) => (
              <li key={device.kid} className="space-y-1 py-3">
                <p className="truncate text-sm font-medium">{device.name ?? 'Mobile device'}</p>
                <p className="text-xs text-muted-foreground">
                  Un-paired {formatPairedDate(device.at)}
                </p>
                <p className="text-xs text-muted-foreground">
                  Scan the QR code of {machine} with the phone to pair it again.
                </p>
                {device.vms
                  ?.filter(({ confirmed }) => !confirmed)
                  .map(({ remoteId }) => {
                    const vm = vms?.find(({ id }) => id === remoteId);
                    const name = vm?.name ?? 'a VM';
                    return (
                      <p key={remoteId} className="text-xs text-muted-foreground">
                        Waiting for {name}. DevChain repeats this until the VM confirms.
                        {vm && vm.version !== null && !vm.versionMatches && (
                          <> Update DevChain on {name}.</>
                        )}
                      </p>
                    );
                  })}
              </li>
            ))}
          </ul>
        </details>
      )}

      <ConfirmDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        onConfirm={() => {
          if (!pending) return;
          const remoteIds = pending.alsoOnVms ? shownVms.map(({ id }) => id) : [];
          void unpair(pending.device.kid, remoteIds);
        }}
        title="Un-pair this device?"
        description={
          pendingRemoval && (
            <>
              <span className="block">
                "{displayName(pendingRemoval)}" loses its access to {machine}. It cannot connect
                again by itself. To use it again, scan the QR code of {machine} with the phone.
              </span>
              <span className="mt-2 block">
                Paired {formatPairedDate(pendingRemoval.addedAt)} ·{' '}
                {trustBadge(pendingRemoval).text}
              </span>
              {pendingRemoval.olderEntry && (
                <span className="mt-2 block">
                  This can still be a phone that you use. If you are not sure, compare its safety
                  number first.
                </span>
              )}
              {pendingRemoval.localAlias !== undefined && pendingRemoval.label !== undefined && (
                <span className="mt-2 block text-xs text-muted-foreground">
                  Reported name: {pendingRemoval.label}
                </span>
              )}
              <span className="mt-2 block text-xs text-muted-foreground">
                A new installation of the app that signs in to your account counts as a new phone.
              </span>
            </>
          )
        }
        confirmText={unpairButtonText(shownVms.length, pending?.alsoOnVms ?? true)}
        wrapText
        cancelText="Cancel"
        variant="destructive"
      >
        {pending && shownVms.length > 0 && (
          <VmScope
            vms={shownVms}
            checked={pending.alsoOnVms}
            onCheckedChange={(alsoOnVms) => setPending({ ...pending, alsoOnVms })}
          />
        )}
        {pending?.vmIds === null && (
          <p className="text-sm">
            DevChain could not read the list of your VMs. If you have VMs, this phone stays paired
            with them.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

const NO_VMS: PairedDevicesVm[] = [];

/** The VMs that the un-pair reaches, or does not reach. Each one is named. */
function VmScope({
  vms,
  checked,
  onCheckedChange,
}: {
  vms: PairedDevicesVm[];
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2">
        <Checkbox
          id="unpair-on-vms"
          checked={checked}
          onCheckedChange={(value) => onCheckedChange(value === true)}
        />
        <label htmlFor="unpair-on-vms" className="font-medium">
          Also un-pair it on my VMs
        </label>
      </div>
      <p id="unpair-vm-scope">
        {checked
          ? 'This phone loses its access to these VMs:'
          : 'This phone stays paired with these VMs:'}
      </p>
      <ul
        aria-labelledby="unpair-vm-scope"
        className="max-h-60 list-disc space-y-1 overflow-y-auto pl-5"
      >
        {vms.map((vm) => (
          <li key={vm.id}>
            {vm.name}
            <span className="text-muted-foreground">
              {checked ? `: ${unpairTime(vm)}` : ` (${vm.online ? 'online' : 'offline'})`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function unpairTime(vm: PairedDevicesVm): string {
  if (!vm.online) return 'as soon as it is online';
  if (vm.apiKeyRejected) return 'as soon as it accepts the API key of this computer';
  return vm.versionMatches ? 'now' : 'now, or after an update if DevChain on this VM is too old';
}

function unpairButtonText(vmCount: number, alsoOnVms: boolean): string {
  if (vmCount === 0) return 'Un-pair';
  if (!alsoOnVms) return 'Un-pair only here';
  return `Un-pair here and on ${vmCount} ${vmCount === 1 ? 'VM' : 'VMs'}`;
}

function displayName(device: Pick<PairedDevice, 'localAlias' | 'label'>): string {
  return device.localAlias ?? device.label ?? 'Mobile device';
}

function trustBadge(device: PairedDevice): {
  text: string;
  variant: 'default' | 'secondary';
} {
  return device.trust === 'verified'
    ? { text: 'Verified', variant: 'default' }
    : { text: 'Trusted on first use', variant: 'secondary' };
}

function enrollmentBadge(device: PairedDevice): string | null {
  if (
    device.adoptedVia !== 'email-tofu' ||
    device.enrollment === 'signed' ||
    (device.trust === 'verified' && device.verifiedVia === 'qr')
  ) {
    return null;
  }
  return device.enrollment === 'unsigned' ? 'Unsigned' : 'Paired before signed enrollment';
}

function formatPairedDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}

function DeviceRow({
  device,
  workspaces,
  fetchSafetyNumber,
  verifyDevice,
  updateLocalAlias,
  updateWorkspaceAccess,
  setHelperApproval,
  onUnpair,
}: {
  device: PairedDevice;
  workspaces: PairedDeviceWorkspace[];
  fetchSafetyNumber: (kid: string) => Promise<string>;
  verifyDevice: (kid: string) => Promise<void>;
  updateLocalAlias: (kid: string, localAlias: string | null) => Promise<void>;
  updateWorkspaceAccess: (kid: string, workspaceIds: string[]) => Promise<void>;
  setHelperApproval: (kid: string, canApproveHelpers: boolean) => Promise<void>;
  onUnpair: () => void;
}) {
  const [shown, setShown] = useState(false);
  const [safetyNumber, setSafetyNumber] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmVerification, setConfirmVerification] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [helperApprovalBusy, setHelperApprovalBusy] = useState(false);
  const [helperApprovalError, setHelperApprovalError] = useState<string | null>(null);
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState('');
  const [aliasPending, setAliasPending] = useState(false);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const aliasInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingAlias) {
      aliasInputRef.current?.focus();
      aliasInputRef.current?.select();
    }
  }, [editingAlias]);

  const startAliasEdit = useCallback(() => {
    setAliasDraft(device.localAlias ?? '');
    setAliasError(null);
    setEditingAlias(true);
  }, [device.localAlias]);

  const cancelAliasEdit = useCallback(() => {
    if (aliasPending) return;
    setAliasError(null);
    setEditingAlias(false);
  }, [aliasPending]);

  const commitAliasEdit = useCallback(async () => {
    if (aliasPending) return;
    const localAlias = aliasDraft.trim() || null;
    if (localAlias === (device.localAlias ?? null)) {
      setEditingAlias(false);
      return;
    }
    setAliasPending(true);
    setAliasError(null);
    try {
      await updateLocalAlias(device.kid, localAlias);
      setEditingAlias(false);
    } catch {
      setAliasError('Couldn’t update the local alias for this device.');
    } finally {
      setAliasPending(false);
    }
  }, [aliasDraft, aliasPending, device.kid, device.localAlias, updateLocalAlias]);

  const toggle = useCallback(async () => {
    if (shown) {
      setShown(false);
      return;
    }
    setShown(true);
    if (safetyNumber) return; // already fetched once — reveal without re-fetching
    setBusy(true);
    setError(null);
    try {
      setSafetyNumber(await fetchSafetyNumber(device.kid));
    } catch {
      setError('Couldn’t load the safety number for this device.');
    } finally {
      setBusy(false);
    }
  }, [shown, safetyNumber, device.kid, fetchSafetyNumber]);

  const badge = trustBadge(device);
  const enrollmentLabel = enrollmentBadge(device);
  const name = displayName(device);

  const toggleWorkspace = useCallback(
    async (workspaceId: string, checked: boolean) => {
      const selected = checked
        ? [...device.workspaceIds, workspaceId]
        : device.workspaceIds.filter((id) => id !== workspaceId);
      if (selected.length === 0) return;
      setWorkspaceBusy(true);
      setWorkspaceError(null);
      try {
        await updateWorkspaceAccess(device.kid, selected);
      } catch {
        setWorkspaceError('Couldn’t update workspace access for this device.');
      } finally {
        setWorkspaceBusy(false);
      }
    },
    [device.kid, device.workspaceIds, updateWorkspaceAccess],
  );

  const changeHelperApproval = async (checked: boolean) => {
    setHelperApprovalBusy(true);
    setHelperApprovalError(null);
    try {
      await setHelperApproval(device.kid, checked);
    } catch {
      setHelperApprovalError('Couldn’t update helper approval for this device.');
    } finally {
      setHelperApprovalBusy(false);
    }
  };
  const helperApprovalId = `device-${device.kid}-helper-approval`;
  const verified = device.trust === 'verified';
  const canVerify = !verified && shown && safetyNumber !== null && !verifying;

  const confirmSafetyNumber = useCallback(() => {
    if (!canVerify) return;
    setVerifying(true);
    setVerificationError(null);
    void verifyDevice(device.kid)
      .catch((cause: unknown) => {
        setVerificationError(
          cause instanceof Error ? cause.message : 'Couldn’t verify this phone.',
        );
      })
      .finally(() => setVerifying(false));
  }, [canVerify, device.kid, verifyDevice]);

  return (
    <div className="py-4 space-y-2" data-testid={`paired-device-${device.kid}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {editingAlias ? (
              <div className="flex min-w-0 items-center gap-2">
                <input
                  ref={aliasInputRef}
                  type="text"
                  maxLength={120}
                  className="h-7 min-w-0 rounded border border-border bg-background px-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                  value={aliasDraft}
                  aria-label={`Local alias for ${name}`}
                  disabled={aliasPending}
                  onChange={(event) => setAliasDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void commitAliasEdit();
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      cancelAliasEdit();
                    }
                  }}
                  onBlur={() => void commitAliasEdit()}
                />
                {aliasPending && (
                  <span
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                    role="status"
                    aria-live="polite"
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Saving…
                  </span>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="flex min-w-0 items-center gap-1 text-left text-sm font-medium hover:text-primary"
                aria-label={`Rename ${name}`}
                onClick={startAliasEdit}
              >
                <span className="truncate">{name}</span>
                <Pencil className="h-3 w-3 shrink-0 text-muted-foreground" />
              </button>
            )}
            <Badge variant={badge.variant}>{badge.text}</Badge>
            {enrollmentLabel && <Badge variant="secondary">{enrollmentLabel}</Badge>}
          </div>
          {device.localAlias !== undefined && device.label !== undefined && (
            <p className="truncate text-xs text-muted-foreground">Reported name: {device.label}</p>
          )}
          <p className="text-xs text-muted-foreground">Paired {formatPairedDate(device.addedAt)}</p>
          {aliasError && (
            <p className="text-xs text-destructive" role="alert">
              {aliasError}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="outline" size="sm" onClick={() => void toggle()} disabled={busy}>
            {shown ? 'Hide' : busy ? 'Loading…' : 'Show safety number'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive hover:bg-destructive/10"
            onClick={onUnpair}
            aria-label={`Un-pair ${name}`}
          >
            Un-pair
          </Button>
        </div>
      </div>

      {shown && safetyNumber && (
        <div className="space-y-1" data-testid="device-safety-number">
          <code className="block text-sm font-mono tracking-wide font-semibold leading-6 break-all">
            {safetyNumber}
          </code>
          <p className="text-xs text-muted-foreground">
            On your phone, open Preferences and select “Show safety number” or “Validate this
            device” to compare the numbers.
          </p>
          {!verified && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmVerification(true)}
              disabled={verifying}
            >
              Numbers match
            </Button>
          )}
        </div>
      )}
      {shown && error && <p className="text-xs text-destructive">{error}</p>}
      {verificationError && (
        <p className="text-xs text-destructive" role="alert">
          {verificationError}
        </p>
      )}
      <ConfirmDialog
        open={confirmVerification && canVerify}
        onOpenChange={setConfirmVerification}
        onConfirm={confirmSafetyNumber}
        title="Mark this phone as verified?"
        description="Confirm only if the safety number on the phone is the same."
      />

      {workspaces.length > 1 && (
        <>
          <fieldset className="space-y-2 pt-2" disabled={workspaceBusy}>
            <legend className="text-xs font-medium">Workspace access</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {workspaces.map((workspace) => {
                const checked = device.workspaceIds.includes(workspace.id);
                const isOnlySelection = checked && device.workspaceIds.length === 1;
                const inputId = `device-${device.kid}-workspace-${workspace.id}`;
                return (
                  <div key={workspace.id} className="flex items-center gap-2">
                    <Checkbox
                      id={inputId}
                      checked={checked}
                      disabled={workspaceBusy || isOnlySelection}
                      onCheckedChange={(value) =>
                        void toggleWorkspace(workspace.id, value === true)
                      }
                    />
                    <label htmlFor={inputId} className="text-xs">
                      {workspace.name}
                      {workspace.isDefault ? ' (Default)' : ''}
                    </label>
                  </div>
                );
              })}
            </div>
            {workspaceError && <p className="text-xs text-destructive">{workspaceError}</p>}
          </fieldset>
          <div className="space-y-1 pt-2">
            <div className="flex items-center gap-2">
              <Switch
                id={helperApprovalId}
                checked={verified && device.canApproveHelpers === true}
                disabled={!verified || helperApprovalBusy}
                aria-describedby={`${helperApprovalId}-description`}
                onCheckedChange={(checked) => void changeHelperApproval(checked)}
              />
              <label htmlFor={helperApprovalId} className="text-xs font-medium">
                Can approve helpers
              </label>
            </div>
            <p id={`${helperApprovalId}-description`} className="text-xs text-muted-foreground">
              {verified
                ? 'Allows this phone to manage helpers for the entire instance.'
                : 'Verify this phone first: show its safety number and confirm that it matches the phone.'}
            </p>
            {helperApprovalError && (
              <p className="text-xs text-destructive" role="alert">
                {helperApprovalError}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
