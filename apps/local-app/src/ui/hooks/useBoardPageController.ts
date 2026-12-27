import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { epicCreateFields, type EpicFormData } from '@/ui/components/board/EpicFormDialog';
import { useToast } from '@/ui/hooks/use-toast';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { isBoardDeleted, type BoardMembership } from '@/ui/lib/board-membership';
import { externalLinkedTaskState } from '@/ui/lib/external-board';
import { saveTrackSelection } from '@/ui/lib/tracks';
import { useIntegrationAvailability } from '@/ui/hooks/useIntegrationAvailability';
import { useBoardSync } from '@/ui/hooks/useBoardSync';
import { useBoardMutations } from '@/ui/hooks/useBoardMutations';
import { useBoardDragDrop } from '@/ui/hooks/useBoardDragDrop';
import { useEpicExternalSourcesBatch } from '@/ui/hooks/useEpicExternalSourcesBatch';
import { useEpicTimeSummariesBatch } from '@/ui/hooks/useEpicTimeSummariesBatch';
import { useEpicRelationCountsBatch } from '@/ui/hooks/useEpicRelationCountsBatch';
import { useVerifiedBoard } from '@/ui/hooks/board/useVerifiedBoard';
import { eligibleParent, useBoardDraftParent } from './board/useBoardDraftParent';
import { useBoardBulkEdit } from '@/ui/hooks/board/useBoardBulkEdit';
import { useBoardViewPreferences } from '@/ui/hooks/board/useBoardViewPreferences';
import type { Agent, Epic, Status } from '@/ui/types';
import type {
  BoardContentModel,
  BoardExternalSourceMap,
  BoardKanbanColumnModel,
  BoardPagePresentation,
} from '@/ui/pages/board/board-page-presentation';

const EMPTY_SOURCES: BoardExternalSourceMap = new Map();

type PendingDelete = { scopeKey: string; targets: Epic[]; bulk: boolean };

type DeleteProgress = {
  prompt: PendingDelete;
  remaining: Epic[];
  inFlight?: Epic;
};

function covers(target: Epic, row: Epic) {
  // The server permits one level of children and deletes them with the parent.
  return row.id === target.id || row.parentId === target.id;
}

function eligibleTargets(rows: Epic[], membership: BoardMembership, inFlight?: Epic) {
  return rows.every((row) => (inFlight && covers(inFlight, row)) || !!membership(row));
}

interface CreateDraft {
  error?: string;
  id: number;
  initialParentId?: string;
  // Undefined uses the URL default. Null is an explicit No parent selection.
  choice?: Pick<Epic, 'id' | 'title'> | null;
  submitting: boolean;
  statusId: string;
  projectId: string;
  projectName: string;
  trackId?: string;
  trackName: string;
  pending: boolean;
}

export function useBoardPageController(): BoardPagePresentation {
  const navigate = useNavigate();
  const location = useLocation();
  const { toast } = useToast();
  const [draft, setDraft] = useState<CreateDraft | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const nextDraftId = useRef(0);
  const [columnPickerOpen, setColumnPickerOpen] = useState(false);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const integrationAvailability = useIntegrationAvailability();

  const { verifiedProjectId, display, routeState, canAct, verification } = useVerifiedBoard();
  const { projectId: selectedProjectId, filters, tracks, projectName } = display;
  const { setTrack, setParent } = routeState;

  // The picker can still offer cached tracks while a refresh is pending or failed.
  // Only a deliberate choice can use that list before the route has fresh confirmation.
  const selectBoardTrack = useCallback(
    (value: string) => {
      if (!canAct() || !selectedProjectId || verifiedProjectId !== selectedProjectId) return;
      if (
        value !== 'main' &&
        value !== 'all' &&
        !tracks?.some((track) => track.projectId === selectedProjectId && track.id === value)
      ) {
        return;
      }
      if (value !== 'all') saveTrackSelection(selectedProjectId, value);
      setTrack(value);
    },
    [canAct, verifiedProjectId, selectedProjectId, setTrack, tracks],
  );

  const {
    readMembership,
    epicsKey,
    rootEpicIds,
    statusesLoading,
    epicsData,
    visibleEpics,
    trackFilter,
    trackFilterPending,
    createScopePending,
    removedTrackParentMissing,
    trackNames,
    agentsData,
    subEpicsData,
    subEpicsLoading,
    sortedStatuses,
    visibleStatuses,
    getAgentName,
    activeParent,
    getEpicsByStatus,
    subEpicStatusCountsByEpicId,
    subEpicCountsMap,
  } = display.data;

  useEffect(() => {
    if (removedTrackParentMissing && canAct()) setTrack('all', true);
  }, [canAct, removedTrackParentMissing, setTrack]);

  const scopeKey = `${selectedProjectId}:${trackFilter}`;
  const bulkEdit = useBoardBulkEdit({
    selectedProjectId,
    paused: !!verification,
    canAct,
    scopeKey,
    tracks,
    agents: agentsData?.items,
  });
  // The displayed Board keeps its project cache observed through verification.
  // Only successful deletes can retire its held selections until reads recover.
  const { data: deleted } = useQuery<ReadonlySet<string>>({
    queryKey: boardCacheKeys.deletions(selectedProjectId, epicsKey[2]),
    queryFn: skipToken,
  });
  const missingParent = display.data.parentMissing ? filters.parent : undefined;
  const { rows: editRows, close: closeBulkEdit } = bulkEdit;
  useLayoutEffect(() => {
    const obsolete = editRows.some(
      ({ epic }) =>
        isBoardDeleted(deleted, epic) ||
        (missingParent && (epic.id === missingParent || epic.parentId === missingParent)),
    );
    if (obsolete) closeBulkEdit();
  }, [deleted, missingParent, editRows, closeBulkEdit]);

  const membership: BoardMembership = verification
    ? (row) => (isBoardDeleted(deleted, row) ? undefined : row)
    : readMembership();
  const deleting = useRef<DeleteProgress>();
  const progress = deleting.current?.prompt === pendingDelete ? deleting.current : undefined;
  const currentDelete =
    verifiedProjectId &&
    pendingDelete?.scopeKey === scopeKey &&
    eligibleTargets(progress?.remaining ?? pendingDelete.targets, membership, progress?.inFlight)
      ? pendingDelete
      : null;
  if (pendingDelete && !currentDelete) setPendingDelete(null);
  const deleteConfirm = currentDelete && !currentDelete.bulk ? currentDelete.targets[0] : null;
  const bulkDeleteCount = currentDelete?.bulk ? currentDelete.targets.length : 0;

  const createTrackId = trackFilter === 'all' || trackFilter === 'main' ? undefined : trackFilter;
  const createTrackName = createTrackId
    ? (tracks?.find(({ id }) => id === createTrackId)?.name ?? createTrackId)
    : 'Main';
  const projectChanged = draft && draft.projectId !== selectedProjectId;
  // Only the original URL can resolve a pending draft to Main after a missing-track fallback.
  if (verifiedProjectId && draft?.pending && !projectChanged && tracks) {
    const sameRequest = draft.trackId === filters.track;
    setDraft({
      ...draft,
      pending: false,
      trackId: sameRequest ? createTrackId : draft.trackId,
      trackName: sameRequest
        ? createTrackName
        : (tracks?.find(({ id }) => id === draft.trackId)?.name ?? draft.trackName),
    });
  }
  const destinationChanged =
    draft && (projectChanged || (!trackFilterPending && draft.trackId !== createTrackId));
  const scopePending = trackFilterPending || (draft?.choice === undefined && createScopePending);
  const draftLocked = Boolean(destinationChanged || scopePending);
  const { notice: parentNotice, resolved } = useBoardDraftParent({
    projectId: selectedProjectId,
    trackId: createTrackId,
    draftId: draftLocked || !verifiedProjectId ? null : (draft?.id ?? null),
    choice: draft?.choice,
    items: epicsData?.items,
  });
  const createParent =
    activeParent && eligibleParent(activeParent, selectedProjectId, createTrackId)
      ? activeParent
      : null;
  const parentCandidates = useMemo(() => {
    const candidates = (epicsData?.items ?? []).filter((epic) =>
      eligibleParent(epic, selectedProjectId, createTrackId),
    );
    for (const parent of [createParent, resolved]) {
      if (parent && !candidates.some((epic) => epic.id === parent.id)) candidates.push(parent);
    }
    return candidates;
  }, [epicsData, selectedProjectId, createTrackId, createParent, resolved]);
  const defaultParentId = createParent?.id ?? 'none';
  let parentId = draft?.choice?.id ?? 'none';
  if (draft?.choice === undefined) {
    const initialId = draft?.initialParentId ?? defaultParentId;
    if (parentCandidates.some((epic) => epic.id === initialId)) parentId = initialId;
  }
  const editableDraft = !verifiedProjectId || draftLocked || draft?.submitting ? null : draft;
  const writableDraft = parentNotice ? null : editableDraft;
  // A handler retained across navigation must still refer to the committed dialog.
  const dialogs = useRef({ currentDelete, writableDraft, editableDraft });
  useLayoutEffect(() => {
    dialogs.current = { currentDelete, writableDraft, editableDraft };
    return () => {
      dialogs.current = { currentDelete: null, writableDraft: null, editableDraft: null };
    };
  }, [currentDelete, writableDraft, editableDraft]);

  const viewPreferences = useBoardViewPreferences({
    canAct,
    selectedProjectId,
    parentFilter: filters.parent,
    routeView: filters.view,
    routePageSize: filters.pageSize,
    onRouteViewChange: routeState.setView,
    onRoutePageSizeChange: routeState.setPageSize,
  });
  const { preferences: boardPrefs, currentViewMode, currentPageSize } = viewPreferences;

  const resetCreateDialog = useCallback(() => {
    setDraft(null);
  }, []);

  const {
    createMutation,
    deleteMutation,
    mutateUpdateEpicStatus,
    mutateUpdateEpicStatusAsync,
    mutateUpdateEpicAgentAsync,
  } = useBoardMutations({
    canAct,
    epicsKey,
    toast,
  });

  // Client-side epic filtering by status (for List view and general use)
  const filterEpicsByStatus = useCallback(
    (epics: Epic[]): Epic[] => {
      if (!filters.status || filters.status.length === 0) {
        return epics;
      }
      const selectedStatusIds = new Set(filters.status);
      return epics.filter((e: Epic) => selectedStatusIds.has(e.statusId));
    },
    [filters.status],
  );

  const handleToggleStatusFilter = useCallback(
    (statusId: string): void => {
      routeState.toggleStatus(
        statusId,
        sortedStatuses.map((status: Status) => status.id),
      );
    },
    [routeState, sortedStatuses],
  );

  const handleCollapseAll = useCallback((): void => {
    viewPreferences.collapseAll(sortedStatuses.map((status: Status) => status.id));
  }, [sortedStatuses, viewPreferences]);

  const handleSubmit = (formData: EpicFormData) => {
    if (!canAct() || !writableDraft || dialogs.current.writableDraft !== writableDraft) return;

    setDraft({ ...writableDraft, submitting: true, error: undefined });
    createMutation.mutate(
      {
        projectId: writableDraft.projectId,
        statusId: writableDraft.statusId,
        ...epicCreateFields(formData),
        parentId: parentId === 'none' ? null : parentId,
        trackId: writableDraft.trackId,
      },
      {
        onSuccess: () => setDraft((current) => (current?.id === writableDraft.id ? null : current)),
        onError: (error) =>
          setDraft((current) =>
            current?.id === writableDraft.id
              ? {
                  ...current,
                  submitting: false,
                  error: error instanceof Error ? error.message : 'Failed to create epic',
                }
              : current,
          ),
      },
    );
  };

  const boardReturnState = useMemo(
    () =>
      externalLinkedTaskState(`${location.pathname}${location.search}`, location.state?.trackEntry),
    [location.pathname, location.search, location.state],
  );

  const handleEdit = useCallback(
    (epic: Epic) => {
      if (!canAct()) return;
      navigate(`/epics/${epic.id}?edit=1`, { state: boardReturnState });
    },
    [canAct, navigate, boardReturnState],
  );

  const openEpicDetails = useCallback(
    (epic: Epic) => {
      if (canAct()) navigate(`/epics/${epic.id}`, { state: boardReturnState });
    },
    [canAct, navigate, boardReturnState],
  );

  const openStatusManagement = useCallback(() => {
    if (canAct()) navigate('/statuses');
  }, [canAct, navigate]);

  const { open: startBulkEdit } = bulkEdit;
  const openBulkEdit = useCallback(
    (target: Epic | Epic[]) => {
      if (!canAct()) return;
      const resolve = readMembership();
      if (Array.isArray(target)) {
        const rows = target.map(resolve).filter((row): row is Epic => !!row);
        if (rows.length === target.length) startBulkEdit(rows);
      } else {
        const row = resolve(target);
        if (row) startBulkEdit(row);
      }
    },
    [startBulkEdit, canAct, readMembership],
  );

  const handleDelete = useCallback(
    (epic: Epic) => {
      if (canAct() && readMembership()(epic))
        setPendingDelete({ scopeKey, targets: [epic], bulk: false });
    },
    [canAct, readMembership, scopeKey],
  );

  const handleToggleParentFilter = useCallback(
    (epic: Epic) => {
      if (!canAct() || epic.parentId) return; // only top-level epics can be parent filters
      setParent(filters.parent === epic.id ? null : epic.id);
    },
    [canAct, filters.parent, setParent],
  );

  const clearParentFilter = useCallback((): void => {
    if (canAct()) setParent(null);
  }, [canAct, setParent]);

  const closeDelete = useCallback(() => {
    if (dialogs.current.currentDelete === currentDelete) dialogs.current.currentDelete = null;
    setPendingDelete((current) => (current === currentDelete ? null : current));
  }, [currentDelete]);
  const changeDeleteOpen = useCallback(
    (open: boolean) => {
      if (!open) closeDelete();
    },
    [closeDelete],
  );

  const handleBulkDelete = useCallback(
    (targets: Epic[]) => {
      if (canAct() && targets.length && targets.every(readMembership()))
        setPendingDelete({ scopeKey, targets, bulk: true });
    },
    [canAct, readMembership, scopeKey],
  );

  const confirmDelete = useCallback(async () => {
    if (
      !currentDelete ||
      dialogs.current.currentDelete !== currentDelete ||
      deleting.current?.prompt === currentDelete
    )
      return;

    const { targets, bulk } = currentDelete;
    const operation: DeleteProgress = { prompt: currentDelete, remaining: targets };
    deleting.current = operation;
    const canDelete = () =>
      dialogs.current.currentDelete === currentDelete &&
      canAct() &&
      eligibleTargets(operation.remaining, readMembership());

    try {
      // Check even the children whose DELETE will be implicit in a parent request.
      if (!canDelete()) return;
      const selected = new Set(targets.map((row) => row.id));
      for (const target of targets) {
        if (target.parentId && selected.has(target.parentId)) continue;
        if (!canDelete()) return;
        await deleteMutation.mutateAsync({
          target,
          canDelete,
          onDispatch: () => {
            operation.inFlight = target;
          },
        });
        operation.remaining = operation.remaining.filter((row) => !covers(target, row));
        operation.inFlight = undefined;
      }
      if (!canDelete()) return;
      toast({
        title: 'Success',
        description: bulk
          ? `Deleted ${targets.length} epic${targets.length > 1 ? 's' : ''} successfully`
          : 'Epic deleted successfully',
      });
    } catch {
      // The mutation reports the error. A failed batch needs a fresh confirmation.
    } finally {
      if (deleting.current === operation) deleting.current = undefined;
      closeDelete();
    }
  }, [canAct, readMembership, deleteMutation, closeDelete, toast, currentDelete]);

  useBoardSync({
    canAct,
    selectedProjectId: verifiedProjectId,
    parentFilter: routeState.filters.parent,
  });

  // Source IDs come from the loaded Board context BEFORE status and search
  // filters so filter changes never create a new batch key. A parent filter
  // batches the loaded sub-epics; otherwise the loaded root epics.
  const sourceEpicIds = useMemo(() => {
    if (!filters.parent) return rootEpicIds;
    return (subEpicsData?.items ?? [])
      .filter((epic) => epic.projectId === selectedProjectId)
      .map((epic) => epic.id);
  }, [filters.parent, rootEpicIds, subEpicsData, selectedProjectId]);

  const { sources: externalSources } = useEpicExternalSourcesBatch(sourceEpicIds, {
    enabled: !!verifiedProjectId && integrationAvailability.canUseIntegrations,
    board: epicsKey,
  });
  const externalSourceMap = externalSources ?? EMPTY_SOURCES;
  const { counts: relationCounts } = useEpicRelationCountsBatch(sourceEpicIds, {
    board: epicsKey,
    enabled: !!verifiedProjectId,
  });
  const { totals: epicTimeTotalsMap } = useEpicTimeSummariesBatch(rootEpicIds, {
    board: epicsKey,
    enabled: !!verifiedProjectId,
  });

  const { draggedEpic, handleDragStart, handleDragEnd, handleDrop } = useBoardDragDrop({
    epicsKey,
    parentFilter: filters.parent,
    onDropStatusChange: mutateUpdateEpicStatusAsync,
  });

  // Keyboard navigation between columns
  const handleKeyboardMove = useCallback(
    (epic: Epic, direction: 'left' | 'right') => {
      if (!canAct()) return;
      const currentIndex = sortedStatuses.findIndex((s: Status) => s.id === epic.statusId);
      if (currentIndex === -1) return;

      const targetIndex = direction === 'left' ? currentIndex - 1 : currentIndex + 1;
      if (targetIndex < 0 || targetIndex >= sortedStatuses.length) {
        toast({
          title: 'Info',
          description: `Cannot move ${direction}. Already at the ${direction === 'left' ? 'first' : 'last'} column.`,
        });
        return;
      }

      const targetStatusId = sortedStatuses[targetIndex].id;
      mutateUpdateEpicStatus(epic, targetStatusId);

      toast({
        title: 'Moved',
        description: `Epic moved to ${sortedStatuses[targetIndex].label}`,
      });
    },
    [canAct, sortedStatuses, mutateUpdateEpicStatus, toast],
  );

  const initialParentId = createScopePending ? undefined : defaultParentId;
  const handleAddEpic = useCallback(
    (statusId: string) => {
      if (!canAct() || !selectedProjectId) return;
      setDraft({
        id: ++nextDraftId.current,
        initialParentId,
        submitting: false,
        statusId,
        projectId: selectedProjectId,
        projectName: projectName ?? selectedProjectId,
        trackId: createTrackId,
        trackName: createTrackName,
        pending: trackFilterPending,
      });
    },
    [
      canAct,
      projectName,
      selectedProjectId,
      createTrackId,
      createTrackName,
      trackFilterPending,
      initialParentId,
    ],
  );

  let destinationNotice: BoardPagePresentation['dialogs']['create']['destinationNotice'];
  if (draft && projectChanged) {
    destinationNotice = {
      message: `This draft belongs to ${draft.projectName} (${draft.trackName}). The Board now shows ${projectName ?? 'no project'} (${createTrackName}). Cancel this draft to continue.`,
    };
  } else if (draft && destinationChanged) {
    destinationNotice = {
      message: `The Board changed from ${draft.trackName} to ${createTrackName}. This draft still belongs to ${draft.trackName}. Accepting the new track resets the parent to that track’s default.`,
      accept: {
        label: `Create in ${createTrackName}`,
        onClick: () => {
          if (!canAct()) return;
          setDraft((current) =>
            current === draft
              ? {
                  ...draft,
                  initialParentId,
                  choice: undefined,
                  error: undefined,
                  pending: false,
                  trackId: createTrackId,
                  trackName: createTrackName,
                }
              : current,
          );
        },
      },
    };
  }
  const changeCreateDialogOpen = useCallback(
    (open: boolean) => {
      if (!open) resetCreateDialog();
    },
    [resetCreateDialog],
  );
  const changeCreateParent = (parentId: string) => {
    if (!canAct() || !editableDraft || dialogs.current.editableDraft !== editableDraft) return;
    const candidate = parentCandidates.find((epic) => epic.id === parentId);
    if (parentId === 'none') setDraft({ ...editableDraft, choice: null });
    else if (candidate)
      setDraft({ ...editableDraft, choice: { id: candidate.id, title: candidate.title } });
  };
  const changeFilterPopoverOpen = useCallback((open: boolean) => setFilterPopoverOpen(open), []);
  const changeColumnPickerOpen = useCallback((open: boolean) => setColumnPickerOpen(open), []);

  const statusEpicCounts = Object.fromEntries(
    sortedStatuses.map((status) => [status.id, getEpicsByStatus(status.id).length]),
  );

  const columns: BoardKanbanColumnModel[] = visibleStatuses.map((status) => {
    const epics = getEpicsByStatus(status.id);
    const common = {
      status,
      epics,
      activeParentId: filters.parent ?? null,
      draggedEpic,
      statusOrder: sortedStatuses,
      subEpicCounts: subEpicCountsMap,
      subEpicStatusCountsByEpicId,
      timeTotals: epicTimeTotalsMap,
      relationCounts,
      trackNames,
      getAgentName,
      addEpic: handleAddEpic,
      editEpic: handleEdit,
      deleteEpic: handleDelete,
      openBulkEdit,
      openEpicDetails,
      toggleParentFilter: handleToggleParentFilter,
    };

    if (viewPreferences.isColumnCollapsed(status.id, epics.length === 0)) {
      return {
        ...common,
        kind: 'collapsed',
        expand: () => viewPreferences.expandColumn(status.id),
      };
    }

    return {
      ...common,
      kind: 'expanded',
      externalSources: externalSourceMap,
      collapse: () => viewPreferences.toggleColumnCollapse(status.id),
      keyboardMove: handleKeyboardMove,
    };
  });

  let content: BoardContentModel;
  if (!selectedProjectId) {
    content = { kind: 'no-project' };
  } else if (statusesLoading) {
    content = { kind: 'loading' };
  } else if (sortedStatuses.length === 0) {
    content = { kind: 'no-statuses', openStatusManagement };
  } else if (currentViewMode === 'kanban') {
    content = {
      kind: 'kanban',
      columns,
      cardDrag: {
        start: handleDragStart,
        drop: (epic, statusId) => {
          if (canAct()) handleDrop(epic, statusId);
        },
        cancel: handleDragEnd,
      },
    };
  } else {
    content = {
      kind: 'list',
      scopeKey,
      epics: filterEpicsByStatus(visibleEpics),
      trackNames,
      statuses: sortedStatuses,
      agents: (agentsData?.items ?? []) as Agent[],
      pageSize: currentPageSize,
      currentPage: filters.page ?? 1,
      subEpicCounts: subEpicCountsMap,
      changePage: routeState.setPage,
      changePageSize: viewPreferences.changePageSize,
      editEpic: handleEdit,
      deleteEpic: handleDelete,
      deleteEpics: handleBulkDelete,
      confirmingDelete: currentDelete?.targets,
      openEpicDetails,
      openBulkEdit,
      toggleParentFilter: handleToggleParentFilter,
      changeStatus: async (epic, statusId) => {
        await mutateUpdateEpicStatusAsync(epic, statusId);
      },
      changeAgent: async (epic, agentId) => {
        await mutateUpdateEpicAgentAsync(epic, agentId);
      },
      externalSources: externalSourceMap,
      timeTotals: epicTimeTotalsMap,
    };
  }

  return {
    access: { canAct, verification, scopeKey, membership },
    trackSwitcher:
      verifiedProjectId && tracks?.length
        ? {
            value: trackFilter,
            onValueChange: selectBoardTrack,
            options: [
              { value: 'all', label: 'All tracks' },
              { value: 'main', label: 'Main' },
              ...tracks.map(({ id, name }) => ({ value: id, label: name })),
            ],
          }
        : null,
    toolbar:
      selectedProjectId && !statusesLoading && sortedStatuses.length > 0
        ? {
            projectId: selectedProjectId,
            currentViewMode,
            filters: { ...filters, track: trackFilter === 'all' ? undefined : trackFilter },
            hasActiveFilters: display.hasActiveFilters,
            filterPopoverOpen: !verification && filterPopoverOpen,
            columnPickerOpen: !verification && columnPickerOpen,
            statuses: sortedStatuses,
            collapsedStatusIds: boardPrefs.collapsedStatusIds,
            statusEpicCounts,
            changeViewMode: viewPreferences.changeViewMode,
            applySavedFilter: routeState.applySavedFilter,
            changeFilterPopoverOpen,
            clearStatuses: routeState.clearStatuses,
            toggleStatus: handleToggleStatusFilter,
            changeArchivedVisible: routeState.setArchivedVisible,
            changeColumnPickerOpen,
            toggleColumn: viewPreferences.toggleColumnCollapse,
            collapseAll: handleCollapseAll,
            resetDefaults: viewPreferences.resetDefaults,
          }
        : null,
    parentBanner: filters.parent
      ? {
          parentName: activeParent?.title || filters.parent,
          isLoading: subEpicsLoading,
          clear: clearParentFilter,
        }
      : null,
    content,
    dialogs: {
      create: {
        draftId: draft?.id ?? null,
        projectId: draft?.projectId,
        trackId: draft?.trackId,
        trackName: draft?.trackName,
        error: draft?.error,
        destinationNotice,
        activeProjectName: projectName,
        parentId,
        parentCandidates: draftLocked ? [] : parentCandidates,
        parentNotice,
        hasParentFilter: !draftLocked && (Boolean(filters.parent) || draft?.choice !== undefined),
        activeParent:
          draft?.choice === undefined && parentId === createParent?.id ? createParent : null,
        isSubmitting: draft?.submitting ?? false,
        isTrackLoading: scopePending,
        changeOpen: changeCreateDialogOpen,
        changeParent: changeCreateParent,
        cancel: resetCreateDialog,
        submit: handleSubmit,
      },
      deleteEpic: {
        epic: deleteConfirm,
        isSubmitting: deleteMutation.isPending,
        changeOpen: changeDeleteOpen,
        close: closeDelete,
        confirm: confirmDelete,
      },
      bulkDelete: {
        epicCount: bulkDeleteCount,
        isOpen: bulkDeleteCount > 0,
        isSubmitting: deleteMutation.isPending,
        changeOpen: changeDeleteOpen,
        close: closeDelete,
        confirm: confirmDelete,
      },
      bulkEdit: {
        controller: bulkEdit,
        statuses: sortedStatuses,
        agents: (agentsData?.items ?? []) as Agent[],
      },
    },
  };
}
