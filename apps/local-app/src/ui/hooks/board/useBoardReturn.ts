import { useLocation, useNavigate } from 'react-router-dom';
import type { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { readBoardReturnState, hasInAppHistoryBack } from '@/ui/lib/external-board';

export function useBoardReturn(selection: ReturnType<typeof useSelectedProject>) {
  const navigate = useNavigate();
  const boardReturnState = readBoardReturnState(useLocation().state);
  const origin = boardReturnState?.boardReturnEntry;
  const boardVerifying =
    !!origin &&
    (!selection.selectedProjectId || selection.selectedProjectId === origin.projectId) &&
    (selection.projectsLoading || selection.projectsRefreshing || selection.projectsError);
  const boardUnavailable =
    !!origin &&
    (selection.projectsLoading ||
      selection.projectsError ||
      selection.selectedProject?.id !== origin.projectId);

  function close() {
    if (boardReturnState) {
      const { boardReturnUrl, boardReturnEntry } = boardReturnState;
      // TrackRouteOwner checks the original project before Board can apply a filter.
      navigate(boardReturnUrl, {
        replace: true,
        ...(boardReturnEntry && { state: { trackEntry: boardReturnEntry } }),
      });
    } else if (hasInAppHistoryBack()) {
      navigate(-1);
    } else {
      navigate('/board', { replace: true });
    }
  }

  return { boardReturnState, boardUnavailable, boardVerifying, close };
}
