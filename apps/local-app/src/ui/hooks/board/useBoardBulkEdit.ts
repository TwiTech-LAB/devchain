import { recordBoardTransfer } from '@/ui/lib/board-membership';
import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/ui/hooks/use-toast';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  bulkUpdateEpicsApi,
  fetchSubEpics,
  type BulkUpdateEpicsPayload,
} from '@/ui/pages/board/lib/board-api';
import { agentsInTrack } from '@/ui/lib/agents';
import { SessionApiError } from '@/ui/lib/http-json';
import { trackRosterQueryKeys, type TrackDetails } from '@/ui/lib/tracks';
import type { Agent, Epic } from '@/ui/types/domain';
import type {
  BoardBulkEditController,
  BoardBulkEditRow,
  BulkEditTrack,
} from '@/ui/types/board-bulk-edit';
import { refreshBoardCache } from '@/ui/lib/board-cache';

interface UseBoardBulkEditOptions {
  paused?: boolean;
  canAct?: () => boolean;
  selectedProjectId: string | null | undefined;
  scopeKey: string;
  tracks?: readonly Pick<TrackDetails, 'id' | 'name' | 'status' | 'projectId'>[];
  agents?: readonly Pick<Agent, 'id' | 'name' | 'projectId' | 'trackId'>[];
}

interface Transfer {
  track: BulkEditTrack;
  assignments: ReadonlyMap<string, Pick<Agent, 'id' | 'name'>>;
}

interface BoardBulkEditSession {
  generation: number;
  scopeKey: string;
  projectId: string;
  parentId?: string;
  rows: readonly BoardBulkEditRow[];
  mixedTracks: boolean;
  transfer?: Transfer;
  loadError: string | null;
  conflict?: boolean;
  error: string | null;
  isLoading: boolean;
}

interface BulkUpdateMutationVars {
  backend: string;
  generation: number;
  scopeKey: string;
  projectId: string;
  payload: BulkUpdateEpicsPayload;
  destination?: string;
}

function normalizeId(value: string | null | undefined): string | null {
  return value ?? null;
}

function snapshotEpic(epic: Epic): Epic {
  return { ...epic, tags: [...epic.tags] };
}

function createRow(epic: Epic): BoardBulkEditRow {
  const snapshot = snapshotEpic(epic);
  return {
    epic: snapshot,
    statusId: snapshot.statusId,
    agentId: normalizeId(snapshot.agentId),
  };
}

function hasMixedTracks(rows: readonly BoardBulkEditRow[]): boolean {
  const trackId = normalizeId(rows[0]?.epic.trackId);
  return rows.some(({ epic }) => normalizeId(epic.trackId) !== trackId);
}

function buildPayload(
  { parentId, transfer }: BoardBulkEditSession,
  rows: readonly BoardBulkEditRow[],
): BulkUpdateEpicsPayload | null {
  const rowUpdate = ({ epic, statusId }: BoardBulkEditRow) => ({
    id: epic.id,
    version: epic.version,
    ...(statusId !== epic.statusId && { statusId }),
  });
  if (transfer) {
    if (!parentId) return null;
    return {
      parentId,
      targetTrackId: transfer.track.id,
      updates: rows.map((row) => ({ ...rowUpdate(row), agentId: row.agentId })),
    };
  }
  const updates = rows.flatMap((row) => {
    const agentChanged = row.agentId !== normalizeId(row.epic.agentId);
    if (!agentChanged && row.statusId === row.epic.statusId) return [];
    return [{ ...rowUpdate(row), ...(agentChanged && { agentId: row.agentId }) }];
  });
  return updates.length ? { parentId, updates } : null;
}

async function loadChildren(
  parent: Epic,
  apiFetch: ReturnType<typeof useFetchFactory>,
  isCurrent: () => boolean,
): Promise<BoardBulkEditRow[]> {
  const children: BoardBulkEditRow[] = [];
  const seen = new Set([parent.id]);
  let total: number | undefined;
  do {
    const page = await fetchSubEpics(parent.id, apiFetch, children.length);
    if (!isCurrent()) return [];
    total ??= page?.total;
    if (
      !Number.isSafeInteger(total) ||
      page.total !== total ||
      !Array.isArray(page.items) ||
      (page.offset !== undefined && page.offset !== children.length) ||
      children.length + page.items.length > total ||
      (!page.items.length && children.length < total)
    ) {
      throw new Error('The sub-epic list changed or is incomplete.');
    }
    for (const child of page.items) {
      if (
        !child?.id ||
        seen.has(child.id) ||
        child.parentId !== parent.id ||
        child.projectId !== parent.projectId
      ) {
        throw new Error('The sub-epic list contains unexpected rows.');
      }
      seen.add(child.id);
      children.push(createRow(child));
    }
  } while (children.length < total);
  return children;
}

const main: BulkEditTrack = { id: null, name: 'Main' };

export function useBoardBulkEdit({
  paused = false,
  canAct,
  selectedProjectId,
  scopeKey,
  tracks,
  agents,
}: UseBoardBulkEditOptions): BoardBulkEditController {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const apiFetch = useFetchFactory();
  const backend = useAmbientBackend();
  const [session, setSession] = useState<BoardBulkEditSession | null>(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const selectedProjectIdRef = useRef(selectedProjectId);
  const scopeRef = useRef(scopeKey);
  selectedProjectIdRef.current = selectedProjectId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    generationRef.current += 1;
    setSession(null);
  }, [scopeKey]);

  const isCurrentSession = useCallback(
    (generation: number, scope: string) =>
      mountedRef.current && generationRef.current === generation && scopeRef.current === scope,
    [],
  );

  const visibleSession = session && session.scopeKey === scopeKey ? session : null;

  const mutation = useMutation({
    // Sent when the user saves, or it fails then. A paused save would be sent on reconnect,
    // after the dialog closed or the Board changed scope.
    networkMode: 'always',
    mutationFn: ({ payload }: BulkUpdateMutationVars) => {
      if (paused || (canAct && !canAct()))
        throw new Error('The Board is no longer available for this change.');
      return bulkUpdateEpicsApi(payload, apiFetch);
    },
    onSuccess: async (result, variables) => {
      recordBoardTransfer(
        queryClient,
        variables.projectId,
        variables.payload,
        result,
        variables.backend,
      );
      await refreshBoardCache(queryClient, { ...variables, refetch: !canAct || canAct() });

      if (!isCurrentSession(variables.generation, variables.scopeKey)) {
        return;
      }

      toast(
        variables.destination
          ? { title: `Moved to ${variables.destination}` }
          : { title: 'Updates applied', description: 'Bulk changes saved successfully.' },
      );
      generationRef.current += 1;
      setSession(null);
    },
    onError: (error: unknown, variables) => {
      void refreshBoardCache(queryClient, { ...variables, refetch: !canAct || canAct() });
      if (!mountedRef.current || selectedProjectIdRef.current !== variables.projectId) return;
      const message = error instanceof Error ? error.message : 'Failed to apply bulk updates';
      if (isCurrentSession(variables.generation, variables.scopeKey)) {
        const conflict =
          error instanceof SessionApiError && error.status === 409 && !!variables.payload.parentId;
        setSession((current) =>
          current?.generation === variables.generation
            ? { ...current, error: message, conflict }
            : current,
        );
      }
      toast({ title: 'Error', description: message, variant: 'destructive' });
    },
  });

  const open = useCallback(
    (target: Epic | Epic[]) => {
      const projectId = selectedProjectIdRef.current;
      const selection = Array.isArray(target);
      if (!selection && target.parentId) return;
      const epics = selection ? target : [target];
      if (
        paused ||
        (canAct && !canAct()) ||
        scopeRef.current !== scopeKey ||
        !projectId ||
        !epics.length ||
        epics.some((epic) => epic.projectId !== projectId)
      )
        return;

      const generation = ++generationRef.current;
      const initialRows = epics.map(createRow);
      const parentId = selection ? undefined : target.id;
      setSession({
        generation,
        scopeKey,
        projectId,
        parentId,
        rows: initialRows,
        mixedTracks: hasMixedTracks(initialRows),
        loadError: null,
        error: null,
        isLoading: !selection,
      });
    },
    [canAct, paused, scopeKey],
  );

  // Restart only an unfinished child load. A completed set of rows belongs to the draft.
  useEffect(() => {
    if (paused || !visibleSession?.isLoading || !visibleSession.parentId) return;
    const { generation, rows: initialRows } = visibleSession;
    let cancelled = false;
    const live = () =>
      !cancelled && (!canAct || canAct()) && isCurrentSession(generation, scopeKey);
    if (!live()) return;
    void (async () => {
      try {
        const parent = initialRows[0].epic;
        const children = await loadChildren(parent, apiFetch, live);
        if (!live()) {
          return;
        }

        const rows = [...initialRows, ...children];
        setSession((current) =>
          current?.generation === generation
            ? {
                ...current,
                rows,
                mixedTracks: hasMixedTracks(rows),
                isLoading: false,
              }
            : current,
        );
      } catch (error) {
        if (!live()) {
          return;
        }

        const message = error instanceof Error ? error.message : 'Failed to load sub-epics';
        setSession((current) =>
          current?.generation === generation
            ? { ...current, loadError: message, isLoading: false }
            : current,
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, canAct, paused, isCurrentSession, scopeKey, visibleSession]);

  const close = useCallback(() => {
    generationRef.current += 1;
    setSession(null);
  }, []);

  const refresh = useCallback(() => {
    if (
      paused ||
      (canAct && !canAct()) ||
      !visibleSession ||
      !isCurrentSession(visibleSession.generation, scopeKey)
    )
      return;
    close();
    void refreshBoardCache(queryClient, { backend, projectId: visibleSession.projectId });
    for (const queryKey of trackRosterQueryKeys(visibleSession.projectId)) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [backend, canAct, paused, close, isCurrentSession, queryClient, scopeKey, visibleSession]);

  const sourceId = normalizeId(visibleSession?.rows[0]?.epic.trackId);
  const options = useMemo(
    () => [
      main,
      ...(tracks ?? []).filter(
        (track) => track.projectId === selectedProjectId && track.status === 'active',
      ),
    ],
    [tracks, selectedProjectId],
  );
  const transfer = visibleSession?.transfer;
  const selectedId = transfer ? transfer.track.id : sourceId;
  const selected = options.find(({ id }) => id === selectedId);
  const destinationAgents = useMemo(
    () =>
      new Map(
        agentsInTrack(agents ?? [], selectedId)
          .filter((agent) => agent.projectId === selectedProjectId)
          .map((agent) => [agent.id, agent]),
      ),
    [agents, selectedId, selectedProjectId],
  );

  const changeTrack = useCallback(
    (id: string | null) => {
      if (paused || (canAct && !canAct())) return;
      const track = options.find((option) => option.id === id);
      setSession((current) => {
        if (
          !current?.parentId ||
          current.generation !== visibleSession?.generation ||
          current.isLoading ||
          current.loadError ||
          current.mixedTracks ||
          current.conflict ||
          id === (current.transfer ? current.transfer.track.id : sourceId) ||
          (!track && id !== sourceId)
        )
          return current;
        return {
          ...current,
          error: null,
          transfer: track && id !== sourceId ? { track, assignments: new Map() } : undefined,
        };
      });
    },
    [canAct, paused, options, sourceId, visibleSession?.generation],
  );

  const changeRow = useCallback(
    (epicId: string, field: 'statusId' | 'agentId', value: string | null) => {
      if (paused || (canAct && !canAct())) return;
      setSession((current) => {
        if (!current || current.scopeKey !== scopeRef.current || current.conflict) return current;
        if (field === 'statusId' && value === null) return current;
        if (field === 'agentId' && current.mixedTracks) return current;
        if (current.transfer && field === 'agentId') {
          const assignments = new Map(current.transfer.assignments);
          if (value === null) assignments.delete(epicId);
          else {
            const agent = destinationAgents.get(value);
            if (!agent) return current;
            assignments.set(epicId, agent);
          }
          return { ...current, error: null, transfer: { ...current.transfer, assignments } };
        }
        return {
          ...current,
          error: null,
          rows: current.rows.map((row) =>
            row.epic.id === epicId ? { ...row, [field]: value } : row,
          ),
        };
      });
    },
    [canAct, paused, destinationAgents],
  );

  // Source assignments stay on the rows while status edits apply to every destination.
  const rows = useMemo(() => {
    if (!visibleSession) return [];
    if (!transfer) return visibleSession.rows;
    return visibleSession.rows.map((row) => {
      const agent = transfer.assignments.get(row.epic.id);
      return {
        ...row,
        agentId: agent?.id ?? null,
        unavailableAgent: agent && !destinationAgents.has(agent.id) ? agent.name : undefined,
      };
    });
  }, [visibleSession, transfer, destinationAgents]);
  let transferError: string | null = null;
  if (transfer && !selected) {
    transferError = 'This track is unavailable. Choose another track.';
  } else if (rows.some((row) => row.unavailableAgent !== undefined)) {
    transferError = 'Replace unavailable assignees or choose Unassigned before moving.';
  }
  const needsRefresh = visibleSession?.loadError || visibleSession?.conflict;
  const payload = useMemo(
    () => (visibleSession ? buildPayload(visibleSession, rows) : null),
    [visibleSession, rows],
  );
  const isSubmitting =
    mutation.isPending && mutation.variables?.generation === visibleSession?.generation;
  const readySession =
    paused || needsRefresh || transferError || isSubmitting || visibleSession?.isLoading
      ? null
      : visibleSession;

  // A retained click handler must not submit an old draft after roster or track invalidation.
  const submittable = useRef<BoardBulkEditSession | null>(null);
  useLayoutEffect(() => {
    submittable.current = readySession;
  }, [readySession]);

  const submit = useCallback(() => {
    if (
      paused ||
      (canAct && !canAct()) ||
      !visibleSession ||
      submittable.current !== visibleSession ||
      !isCurrentSession(visibleSession.generation, visibleSession.scopeKey)
    )
      return;
    if (!payload) {
      toast({
        title: 'No changes',
        description: 'Update at least one epic before saving.',
      });
      return;
    }

    submittable.current = null;
    mutation.mutate({
      backend,
      generation: visibleSession.generation,
      scopeKey: visibleSession.scopeKey,
      projectId: visibleSession.projectId,
      payload,
      destination: transfer ? selected?.name : undefined,
    });
  }, [
    backend,
    canAct,
    paused,
    isCurrentSession,
    mutation,
    selected,
    toast,
    transfer,
    payload,
    visibleSession,
  ]);

  return {
    isOpen: visibleSession !== null,
    selectionOnly: visibleSession !== null && !visibleSession.parentId,
    mixedTracks: visibleSession?.mixedTracks ?? false,
    rows,
    track:
      visibleSession?.parentId &&
      !visibleSession.loadError &&
      !visibleSession.mixedTracks &&
      (options.length > 1 || selectedId !== null || transfer)
        ? {
            options,
            selected: selected ?? transfer?.track ?? { id: sourceId, name: sourceId ?? main.name },
            moving: !!transfer,
            unavailable: !selected,
            agents: [...destinationAgents.values()],
          }
        : null,
    changeTrack,
    refresh: needsRefresh ? refresh : undefined,
    error: visibleSession?.loadError ?? visibleSession?.error ?? transferError,
    isLoading: visibleSession?.isLoading ?? false,
    isSubmitting,
    canSubmit: readySession !== null && payload !== null,
    open,
    close,
    changeRow,
    submit,
  };
}
