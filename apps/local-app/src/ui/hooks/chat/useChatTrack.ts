import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { readTrackSelection, saveTrackSelection, trackQueries } from '@/ui/lib/tracks';

export function useChatTrack(projectId: string | null) {
  const fetchFn = useFetchFactory();
  const tracksQuery = useQuery(trackQueries.list(fetchFn, projectId));
  const [selections, setSelections] = useState<Record<string, string>>({});
  const savedTrack = useMemo(() => projectId && readTrackSelection(projectId), [projectId]);
  const requestedTrack = projectId ? (selections[projectId] ?? savedTrack ?? 'main') : 'main';
  const selectedTrack = tracksQuery.data?.find((track) => track.id === requestedTrack);

  const selectTrack = useCallback(
    (track: string) => {
      if (!projectId) return;
      setSelections((previous) => ({ ...previous, [projectId]: track }));
    },
    [projectId],
  );

  useEffect(() => {
    if (projectId) saveTrackSelection(projectId, requestedTrack);
  }, [projectId, requestedTrack]);

  useEffect(() => {
    if (tracksQuery.isSuccess && requestedTrack !== 'main' && !selectedTrack) {
      selectTrack('main');
    }
  }, [requestedTrack, selectedTrack, selectTrack, tracksQuery.isSuccess]);

  return {
    tracks: tracksQuery.data,
    tracksError: tracksQuery.isError,
    trackResolved: requestedTrack === 'main' || selectedTrack !== undefined,
    restoringTrack: requestedTrack !== 'main' && tracksQuery.isPending,
    selectedTrack,
    selectTrack,
  };
}
