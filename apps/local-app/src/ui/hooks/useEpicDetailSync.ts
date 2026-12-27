import { useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createOpenEpicInvalidationRegistry, refreshOpenEpic } from '@/ui/lib/epics';
import type { WsEnvelope } from '@/ui/lib/socket';
import {
  dispatchRealtimeEnvelope,
  type RealtimeInvalidationRegistry,
} from '@/ui/lib/realtime-invalidation-registry';
import { useAppSocket } from './useAppSocket';

/** Applies the refresh rules of `ui/lib/epics.ts` to the open epic and its children. */
export function useEpicDetailSync(
  projectId: string | null | undefined,
  epicId: string | null | undefined,
): void {
  const queryClient = useQueryClient();
  const registry: RealtimeInvalidationRegistry = useMemo(
    () => (projectId && epicId ? createOpenEpicInvalidationRegistry(projectId, epicId) : []),
    [projectId, epicId],
  );

  const handleEnvelope = useCallback(
    (envelope: WsEnvelope) => {
      if (!envelope) return;
      dispatchRealtimeEnvelope(envelope, registry, queryClient);
    },
    [queryClient, registry],
  );

  const handleConnect = useCallback(() => {
    if (epicId) refreshOpenEpic(queryClient, epicId);
  }, [queryClient, epicId]);

  useAppSocket({ message: handleEnvelope, connect: handleConnect }, [
    handleEnvelope,
    handleConnect,
  ]);
}
