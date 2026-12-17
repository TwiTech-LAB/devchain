import { useCallback, useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { trackRosterQueryKeys } from '@/ui/lib/tracks';
import type { WsEnvelope } from '@/ui/lib/socket';
import { useAmbientBackend } from './useFetchFactory';
import { useAppSocket } from './useAppSocket';
import { createBoardInvalidationRegistry, refreshBoardCache } from '@/ui/lib/board-cache';
import {
  type RealtimeInvalidationRegistry,
  dispatchRealtimeEnvelope,
} from '@/ui/lib/realtime-invalidation-registry';

export interface UseBoardSyncArgs {
  canAct?: () => boolean;
  selectedProjectId: string | null | undefined;
  parentFilter: string | undefined;
}

export function useBoardSync({ canAct, selectedProjectId, parentFilter }: UseBoardSyncArgs): void {
  const queryClient = useQueryClient();

  const backend = useAmbientBackend();
  const registry: RealtimeInvalidationRegistry = useMemo(
    () => createBoardInvalidationRegistry({ projectId: selectedProjectId, backend, parentFilter }),
    [selectedProjectId, backend, parentFilter],
  );

  const handleBoardEnvelope = useCallback(
    (envelope: WsEnvelope) => {
      if (!selectedProjectId || !envelope || (canAct && !canAct())) return;
      dispatchRealtimeEnvelope(envelope, registry, queryClient);
    },
    [canAct, queryClient, selectedProjectId, registry],
  );

  const handleSocketConnect = useCallback(() => {
    if (canAct && !canAct()) return;
    refreshBoardCache(queryClient, { projectId: selectedProjectId, backend, parentFilter });
    if (selectedProjectId) {
      for (const queryKey of trackRosterQueryKeys(selectedProjectId)) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  }, [canAct, queryClient, selectedProjectId, backend, parentFilter]);

  useAppSocket({ message: handleBoardEnvelope, connect: handleSocketConnect }, [
    handleBoardEnvelope,
    handleSocketConnect,
  ]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const interval = setInterval(() => {
      if (canAct && !canAct()) return;
      refreshBoardCache(queryClient, { projectId: selectedProjectId, backend, parentFilter });
    }, 60000);
    return () => clearInterval(interval);
  }, [canAct, queryClient, selectedProjectId, backend, parentFilter]);
}
