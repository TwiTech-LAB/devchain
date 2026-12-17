import { useCallback, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { useHomeSocket } from '@/ui/hooks/useHomeSocket';
import {
  fetchPendingOperatorHelpers,
  refreshOperatorHelpers,
  pendingOperatorHelpersKey,
} from '@/ui/lib/operator-mcp';
import type { WsEnvelope } from '@/ui/lib/socket';
import { HelperRequest } from './HelperRequest';

export function OperatorHelperApprovalModal() {
  const client = useHomeQueryClient();
  const { data: pending = [] } = useQuery(
    {
      queryKey: pendingOperatorHelpersKey,
      queryFn: fetchPendingOperatorHelpers,
      retry: false,
      refetchInterval: ({ state }) => {
        const expiresAt = Math.min(...(state.data ?? []).map((request) => request.expiresAt));
        return Number.isFinite(expiresAt) ? Math.max(1000, expiresAt - Date.now()) : false;
      },
    },
    client,
  );
  const refresh = useCallback(() => {
    void refreshOperatorHelpers(client);
  }, [client]);
  const onFrame = useCallback(
    (frame: WsEnvelope) => {
      if (frame?.topic === 'operator-helpers') refresh();
    },
    [refresh],
  );
  useHomeSocket({ connect: refresh, message: onFrame }, [refresh, onFrame]);

  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const dismiss = (pendingId: string) =>
    setDismissed((previous) => new Set(previous).add(pendingId));
  const request = pending.find(({ pendingId }) => !dismissed.has(pendingId));
  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open && request) {
          dismiss(request.pendingId);
        }
      }}
    >
      {request && (
        <DialogContent
          key={request.pendingId}
          className="overscroll-contain motion-reduce:animate-none"
        >
          <DialogHeader>
            <DialogTitle>Approve Operator MCP helper?</DialogTitle>
            <DialogDescription>
              This helper gets Operator MCP access to every project on home and its VMs.
            </DialogDescription>
          </DialogHeader>
          <HelperRequest request={request} inDialog onAlreadyDecided={dismiss} />
        </DialogContent>
      )}
    </Dialog>
  );
}
