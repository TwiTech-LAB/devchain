import { useEffect, useState, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import type { PhonesBeforeReset } from '@/modules/remotes/dtos/phones-before-reset.dto';
import { useRemoteVmApi } from './lib/remote-vm-api-context';
import { SharedVmGuardDialog } from './SharedVmGuardDialog';

/** The read of the VM ends earlier. This is for a PC that does not answer the page. */
const PHONES_TIMEOUT_MS = 10_000;

export function ResetVmDialog({
  onReset,
  ...props
}: Omit<
  ComponentProps<typeof SharedVmGuardDialog>,
  'action' | 'onConfirm' | 'children' | 'childrenLoading'
> & {
  onReset: ComponentProps<typeof SharedVmGuardDialog>['onConfirm'];
}): JSX.Element {
  const remoteId = props.remote.id;
  const api = useRemoteVmApi();
  const { data, isPending } = useQuery(
    {
      queryKey: ['phones-before-reset', remoteId],
      queryFn: ({ signal }) => api.readPhonesBeforeReset(remoteId, signal),
      staleTime: 0,
      // An older answer could show a phone as saved that the user un-paired since then.
      gcTime: 0,
      retry: false,
    },
    useHomeQueryClient(),
  );
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), PHONES_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  const loading = isPending && !timedOut;

  return (
    <SharedVmGuardDialog {...props} action="reset" onConfirm={onReset} childrenLoading={loading}>
      <PhonesOfVm loading={loading} data={data} />
    </SharedVmGuardDialog>
  );
}

function PhonesOfVm({
  loading,
  data,
}: {
  loading: boolean;
  data: PhonesBeforeReset | undefined;
}): JSX.Element | null {
  if (loading) {
    return <p role="status">Checking the phones of this VM…</p>;
  }
  if (!data?.readable) {
    return (
      <p role="note" className="text-sm">
        DevChain could not read the phones of this VM. After the reset, phones can connect again,
        also phones that you un-paired on the page of this VM. Check Paired devices after the reset.
      </p>
    );
  }
  const { phones, notSaved } = data;
  if (phones.length === 0 && notSaved === 0) return null;
  return (
    <div role="note" className="max-h-60 space-y-2 overflow-y-auto text-sm">
      {phones.length > 0 && (
        <p className="[overflow-wrap:anywhere]">
          These phones use only this VM:{' '}
          {phones.map(({ name }) => name ?? 'Mobile device').join(', ')}. DevChain saves them as
          known, not verified. They can connect to the new VM without a scan. They start there like
          new phones: not verified, and only with the default workspace.
        </p>
      )}
      {notSaved > 0 && (
        <p>
          {notSaved} more phones use only this VM. They were never verified or scanned, so DevChain
          does not save their names. They can connect to the new VM in the same way.
        </p>
      )}
    </div>
  );
}
