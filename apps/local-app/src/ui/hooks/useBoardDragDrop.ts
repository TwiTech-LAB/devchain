import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Epic } from '@/ui/types';
import { stageBoardEdit } from './board/usePendingBoardEdits';
import type { BoardListKey } from '@/ui/lib/board-cache';

export interface UseBoardDragDropArgs {
  epicsKey: BoardListKey;
  parentFilter: string | undefined;
  onDropStatusChange: (
    epic: Pick<Epic, 'id' | 'parentId' | 'version'>,
    statusId: string,
    options?: { skipSuccessToast?: boolean },
  ) => Promise<unknown> | void;
  debounceMs?: number;
}

export interface UseBoardDragDropResult {
  draggedEpic: Epic | null;
  handleDragStart: (epic: Epic) => void;
  handleDragEnd: () => void;
  handleDrop: (epic: Epic, statusId: string) => void;
}

export function useBoardDragDrop({
  epicsKey,
  parentFilter,
  onDropStatusChange,
  debounceMs = 300,
}: UseBoardDragDropArgs): UseBoardDragDropResult {
  const queryClient = useQueryClient();
  const [draggedEpic, setDraggedEpic] = useState<Epic | null>(null);
  // One pending save per epic: a drop debounces only that epic's earlier drop.
  const pendingSavesRef = useRef(new Map<string, () => void>());

  useEffect(() => {
    const pendingSaves = pendingSavesRef.current;
    return () => {
      pendingSaves.forEach((cancel) => cancel());
      pendingSaves.clear();
    };
  }, [epicsKey, parentFilter]);

  const handleDragStart = useCallback((epic: Epic) => {
    setDraggedEpic(epic);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggedEpic(null);
  }, []);

  const handleDrop = useCallback(
    (epicToUpdate: Epic, statusId: string) => {
      setDraggedEpic(null);
      if (epicToUpdate.statusId === statusId) return;

      const pendingSaves = pendingSavesRef.current;
      pendingSaves.get(epicToUpdate.id)?.();
      const release = stageBoardEdit(queryClient, epicsKey, {
        kind: 'update',
        id: epicToUpdate.id,
        data: { statusId, version: epicToUpdate.version },
      });
      const timeout = setTimeout(() => {
        pendingSaves.delete(epicToUpdate.id);
        const save = onDropStatusChange(epicToUpdate, statusId, { skipSuccessToast: true });
        void Promise.resolve(save).then(release, release);
      }, debounceMs);
      pendingSaves.set(epicToUpdate.id, () => {
        clearTimeout(timeout);
        release();
      });
    },
    [queryClient, epicsKey, onDropStatusChange, debounceMs],
  );

  return {
    draggedEpic,
    handleDragStart,
    handleDragEnd,
    handleDrop,
  };
}
