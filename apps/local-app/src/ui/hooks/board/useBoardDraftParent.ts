import { useQuery } from '@tanstack/react-query';
import type { EpicFormDialogProps } from '@/ui/components/board/EpicFormDialog';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { fetchBoardParent } from '@/ui/pages/board/lib/board-api';
import type { Epic } from '@/ui/types';

interface DraftParentScope {
  draftId: number | null;
  projectId: string | null | undefined;
  trackId?: string;
  choice: Pick<Epic, 'id' | 'title'> | null | undefined;
  items?: Epic[];
}

export function eligibleParent(
  epic: Epic,
  projectId: DraftParentScope['projectId'],
  trackId?: string,
) {
  return (
    epic.projectId === projectId &&
    epic.parentId === null &&
    (epic.trackId ?? undefined) === trackId
  );
}

export function useBoardDraftParent({
  draftId,
  projectId,
  trackId,
  choice,
  items,
}: DraftParentScope) {
  const apiFetch = useFetchFactory();
  const backend = useAmbientBackend();
  const listed = choice && items?.find((item) => item.id === choice.id);
  const lookupId = draftId !== null && projectId && !listed ? choice?.id : undefined;
  const lookup = useQuery({
    queryKey: boardCacheKeys.draftParent(projectId, backend, trackId, draftId, lookupId),
    queryFn: ({ signal }) => fetchBoardParent(lookupId!, apiFetch, signal),
    enabled: !!lookupId,
    retry: false,
    gcTime: 0,
    refetchOnReconnect: false,
  });

  let notice: EpicFormDialogProps['parentNotice'];
  const parent = listed ?? lookup.data;
  if (choice && draftId !== null) {
    if (lookupId && (lookup.isPending || lookup.isFetching || lookup.isPaused)) {
      notice = { title: choice.title, pending: true, message: 'Checking the selected parent…' };
    } else if (lookupId && lookup.isError) {
      notice = {
        title: choice.title,
        message: 'Could not check the selected parent. Retry or choose a different parent.',
        retry: () => {
          void lookup.refetch();
        },
      };
    } else if (!parent || parent.id !== choice.id || !eligibleParent(parent, projectId, trackId)) {
      notice = {
        title: choice.title,
        message: 'This parent is unavailable. Choose a different parent or select No parent.',
      };
    }
  }
  return { notice, resolved: choice && !notice && lookupId ? lookup.data : undefined };
}
