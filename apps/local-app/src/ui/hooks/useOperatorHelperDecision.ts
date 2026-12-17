import { useMutation } from '@tanstack/react-query';
import type { PendingOperatorHelper } from '@/modules/events/catalog/operator.helper';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { useToast } from '@/ui/hooks/use-toast';
import { SessionApiError } from '@/ui/lib/http-json';
import {
  decideOperatorHelper,
  dropFromHelperList,
  pendingOperatorHelpersKey,
} from '@/ui/lib/operator-mcp';

export function useOperatorHelperDecision(onAlreadyDecided?: (pendingId: string) => void) {
  const client = useHomeQueryClient();
  const { toast } = useToast();

  const syncDecision = (pendingId: string) =>
    dropFromHelperList<PendingOperatorHelper>(
      client,
      pendingOperatorHelpersKey,
      (request) => request.pendingId !== pendingId,
    );

  return useMutation(
    {
      mutationFn: decideOperatorHelper,
      onSuccess: (_, { pendingId }) => syncDecision(pendingId),
      onError: (error, { pendingId }) => {
        if (error instanceof SessionApiError && error.status === 409) {
          onAlreadyDecided?.(pendingId);
          toast({ title: 'Already decided' });
          return syncDecision(pendingId);
        }
      },
    },
    client,
  );
}
