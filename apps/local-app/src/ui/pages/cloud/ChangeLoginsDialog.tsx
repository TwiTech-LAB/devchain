import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { HostEnvOverrideEntry } from '@/modules/remotes/host/host-env-override-report';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { useProviderAuth } from '@/ui/hooks/useProviderAuth';
import { remoteRunningAgentsQueryKey } from './lib/remote-vm-query-keys';
import { useRemoteVmApi } from './lib/remote-vm-api-context';
import {
  LOGIN_PROVIDERS,
  SESSION_REWRITTEN_PROVIDERS,
  changedProviderAuth,
  type LoginChoice,
} from './login-choices';
import {
  ChangeLoginStep,
  useAddLoginLink,
  useLoginChoices,
  type RecordedLogin,
} from './LoginChoiceStep';
import { StartError } from './StartError';

/**
 * How many agent sessions run on the VM now. The VM answers through this
 * PC's proxy; a failed check is null ("unknown") and the server checks again.
 */
function useRunningAgents(remoteId: string) {
  const api = useRemoteVmApi();
  const query = useQuery(
    {
      queryKey: remoteRunningAgentsQueryKey(remoteId),
      queryFn: ({ signal }) => api.countRunningAgents(remoteId, signal),
      staleTime: 15_000,
      retry: false,
    },
    useHomeQueryClient(),
  );
  // undefined while checking; null when the VM could not say.
  return query.isPending ? undefined : (query.data ?? null);
}

/** Changes the logins of a set-up VM; only the providers moved off Keep current are sent. */
export function ChangeLoginsDialog({
  remote,
  remoteNames,
  pending,
  error,
  initialChoices,
  onClose,
  onChangeLogins,
}: {
  remote: {
    id: string;
    name: string;
    logins: Readonly<Record<string, RecordedLogin>> | null;
    providerEnvOverrides?: HostEnvOverrideEntry[] | null;
  };
  remoteNames: ReadonlyMap<string, string>;
  pending: boolean;
  /** The refusal of the last request, shown above the buttons. */
  error?: string | null;
  /** Rows that start on a choice other than Keep current, such as a login assigned from the Logins tab. */
  initialChoices?: Readonly<Record<string, LoginChoice>>;
  onClose: () => void;
  onChangeLogins: (providerAuth: Record<string, string>, force: boolean) => void;
}) {
  const { entries } = useProviderAuth();
  const keep = useCallback(
    (provider: string): LoginChoice => initialChoices?.[provider] ?? 'keep',
    [initialChoices],
  );
  const { choices, setChoice } = useLoginChoices(LOGIN_PROVIDERS, keep);
  const { onAddLogin, addLoginDialog } = useAddLoginLink(LOGIN_PROVIDERS, setChoice);
  const context = useMemo(
    () => ({ targetRemoteId: remote.id, remoteNames }),
    [remote.id, remoteNames],
  );
  const runningAgents = useRunningAgents(remote.id);

  const providerAuth = changedProviderAuth(choices);
  const changed = Object.keys(providerAuth);
  const sessionsRun = runningAgents !== undefined && (runningAgents === null || runningAgents > 0);
  // A running session rewrites these logins on its next refresh; the others
  // only need the session restarted.
  const blocked =
    sessionsRun &&
    changed.some((provider) =>
      (SESSION_REWRITTEN_PROVIDERS as readonly string[]).includes(provider),
    );
  const overrideWarnings = changed.flatMap((provider) =>
    (remote.providerEnvOverrides ?? [])
      .filter((entry) => entry.provider === provider)
      .map(
        (entry) =>
          `The VM's provider settings hold ${entry.key} (${entry.source}), which overrides this login. ${
            entry.source === 'provider-config'
              ? "Remove it in that VM's Edit Provider."
              : 'Scope it at home to the projects that stay on this PC, or remove it at home.'
          }`,
      ),
  );
  const count = runningAgents === null ? 'An unknown number of' : String(runningAgents);
  const sessionsAre = runningAgents === 1 ? 'session is' : 'sessions are';

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] overflow-y-auto sm:w-full sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Change logins for {remote.name}</DialogTitle>
          <DialogDescription>
            Logins left on Keep current stay as they are, including several OpenCode logins. None
            removes a login from the VM.
          </DialogDescription>
        </DialogHeader>
        <ChangeLoginStep
          onAddLogin={onAddLogin}
          entries={entries}
          context={context}
          recorded={remote.logins ?? {}}
          choices={choices}
          onChange={setChoice}
          disabled={pending}
        />
        {blocked && (
          <p role="alert" className="text-sm text-destructive" data-testid="family-block">
            {count} agent {sessionsAre} running on this VM. Stop them first. On its next token
            refresh, a running session writes its old login over the new one, so new sessions get
            the old account and DevChain no longer saves the new login.
          </p>
        )}
        {!blocked && changed.length > 0 && sessionsRun && (
          <p role="status" className="text-sm text-status-warn" data-testid="env-warning">
            {count} agent {sessionsAre} running on this VM. New logins apply to new sessions only.
            Running sessions keep their current login until you restart them.
          </p>
        )}
        {overrideWarnings.map((warning) => (
          <p
            key={warning}
            role="alert"
            className="text-sm text-status-warn"
            data-testid="override-warning"
          >
            {warning}
          </p>
        ))}
        <StartError error={error} />
        {addLoginDialog}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            onClick={() => onChangeLogins(providerAuth, blocked)}
            disabled={changed.length === 0}
            pending={pending}
            variant={blocked ? 'destructive' : 'default'}
            data-testid="change-logins-submit"
          >
            {blocked ? 'Change anyway' : 'Change logins'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
