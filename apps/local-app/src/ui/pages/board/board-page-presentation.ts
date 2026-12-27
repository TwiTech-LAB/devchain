import type { BoardAccess } from '@/ui/components/board/BoardVerification';
import type { EpicFormData, EpicFormDialogProps } from '@/ui/components/board/EpicFormDialog';
import type { EpicExternalSourceMap } from '@/ui/hooks/useEpicExternalSourcesBatch';
import type { EpicTimeTotalsMap } from '@/ui/hooks/useEpicTimeSummariesBatch';
import type { EpicRelationCountsMap } from '@/ui/hooks/useEpicRelationCountsBatch';
import type { HeaderTrackSwitcherProps } from '@/ui/components/shared/HeaderTrackSwitcher';
import type { BoardFilterParams } from '@/ui/lib/url-filters';
import type { Agent, Epic, Status } from '@/ui/types';
import type { BoardBulkEditController } from '@/ui/types/board-bulk-edit';

/**
 * Stored external sources by Epic ID for the loaded Board context. One
 * bounded batch read; native Epics simply have no entry. The shape is owned by
 * the hook that produces it — this is the Board-facing name for it.
 */
export type BoardExternalSourceMap = EpicExternalSourceMap;

/**
 * Estimated-time totals (whole minutes) by Epic ID for root items of the
 * loaded Board context. One guarded batch read; failures leave it empty.
 */
export type BoardEpicTimeTotalsMap = EpicTimeTotalsMap;

/**
 * Relation counts by Epic ID for the loaded Kanban context (roots, or
 * sub-Epics under a parent filter). One guarded batch read; failures leave
 * it empty and Epics without relations have no entry.
 */
export type BoardRelationCountsMap = EpicRelationCountsMap;

export interface BoardToolbarModel {
  readonly projectId: string;
  readonly currentViewMode: 'kanban' | 'list';
  readonly filters: BoardFilterParams;
  readonly hasActiveFilters: boolean;
  readonly filterPopoverOpen: boolean;
  readonly columnPickerOpen: boolean;
  readonly statuses: Status[];
  readonly collapsedStatusIds: string[];
  readonly statusEpicCounts: Readonly<Record<string, number>>;
  changeViewMode(mode: 'kanban' | 'list'): void;
  applySavedFilter(queryString: string): void;
  changeFilterPopoverOpen(open: boolean): void;
  clearStatuses(): void;
  toggleStatus(statusId: string): void;
  changeArchivedVisible(visible: boolean): void;
  changeColumnPickerOpen(open: boolean): void;
  toggleColumn(statusId: string): void;
  collapseAll(): void;
  resetDefaults(): void;
}

export interface BoardParentBannerModel {
  readonly parentName: string;
  readonly isLoading: boolean;
  clear(): void;
}

interface BoardKanbanColumnBase {
  readonly status: Status;
  readonly epics: Epic[];
  readonly trackNames?: ReadonlyMap<string, string>;
  readonly activeParentId: string | null;
  readonly draggedEpic: Epic | null;
  readonly statusOrder: Status[];
  readonly subEpicCounts: Readonly<Record<string, number | null>>;
  readonly subEpicStatusCountsByEpicId: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Root-Epic estimated-time totals; collapsed rows badge them too. */
  readonly timeTotals?: BoardEpicTimeTotalsMap;
  /** Relation counts for the loaded context; collapsed rows badge the total. */
  readonly relationCounts?: BoardRelationCountsMap;
  getAgentName(agentId: string | null): string | null;
  addEpic(statusId: string): void;
  editEpic(epic: Epic): void;
  deleteEpic(epic: Epic): void;
  openBulkEdit(epic: Epic): void;
  openEpicDetails(epic: Epic): void;
  toggleParentFilter(epic: Epic): void;
}

export interface BoardCollapsedColumnModel extends BoardKanbanColumnBase {
  readonly kind: 'collapsed';
  expand(): void;
}

export interface BoardExpandedColumnModel extends BoardKanbanColumnBase {
  readonly kind: 'expanded';
  /** Sources for this column's imported Epics; collapsed columns show none. */
  readonly externalSources: BoardExternalSourceMap;
  collapse(): void;
  keyboardMove(epic: Epic, direction: 'left' | 'right'): void;
}

export type BoardKanbanColumnModel = BoardCollapsedColumnModel | BoardExpandedColumnModel;

export interface BoardCardDragModel {
  start(epic: Epic): void;
  drop(epic: Epic, statusId: string): void;
  cancel(): void;
}

export interface BoardKanbanContentModel {
  readonly kind: 'kanban';
  readonly cardDrag: BoardCardDragModel;
  readonly columns: readonly BoardKanbanColumnModel[];
}

export interface BoardListContentModel {
  readonly kind: 'list';
  /** The project and the track filter. A new value starts the list with no row selected. */
  readonly scopeKey: string;
  readonly epics: Epic[];
  readonly statuses: Status[];
  readonly agents: Agent[];
  readonly trackNames?: ReadonlyMap<string, string>;
  readonly pageSize: number;
  readonly currentPage: number;
  readonly subEpicCounts: Readonly<Record<string, number | null>>;
  changePage(page: number): void;
  changePageSize(pageSize: number): void;
  editEpic(epic: Epic): void;
  deleteEpic(epic: Epic): void;
  deleteEpics(epics: Epic[]): void;
  readonly confirmingDelete?: readonly Epic[];
  openEpicDetails(epic: Epic): void;
  openBulkEdit(target: Epic | Epic[]): void;
  toggleParentFilter(epic: Epic): void;
  changeStatus(epic: Epic, statusId: string): Promise<void>;
  changeAgent(epic: Epic, agentId: string | null): Promise<void>;
  /** Sources for main rows; lazily expanded sub-epic rows show none. */
  readonly externalSources: BoardExternalSourceMap;
  /** Root-Epic estimated-time totals for main rows. */
  readonly timeTotals?: BoardEpicTimeTotalsMap;
}

export type BoardContentModel =
  | { readonly kind: 'no-project' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'no-statuses'; openStatusManagement(): void }
  | BoardKanbanContentModel
  | BoardListContentModel;

export interface BoardCreateDialogModel {
  readonly projectId?: string;
  readonly trackId?: string;
  readonly trackName?: string;
  readonly error?: string;
  readonly draftId: number | null;
  readonly activeProjectName: string | undefined;
  readonly parentId: string;
  readonly isTrackLoading?: boolean;
  readonly parentNotice?: EpicFormDialogProps['parentNotice'];
  readonly destinationNotice?: EpicFormDialogProps['destinationNotice'];
  readonly parentCandidates: Epic[];
  readonly hasParentFilter: boolean;
  readonly activeParent: Epic | null;
  readonly isSubmitting: boolean;
  changeOpen(open: boolean): void;
  changeParent(parentId: string): void;
  cancel(): void;
  submit(data: EpicFormData): void;
}

export interface BoardDeleteDialogModel {
  readonly epic: Epic | null;
  readonly isSubmitting: boolean;
  changeOpen(open: boolean): void;
  close(): void;
  confirm(): void;
}

export interface BoardBulkDeleteDialogModel {
  readonly epicCount: number;
  readonly isOpen: boolean;
  readonly isSubmitting: boolean;
  changeOpen(open: boolean): void;
  close(): void;
  confirm(): void;
}

export interface BoardDialogsModel {
  readonly create: BoardCreateDialogModel;
  readonly deleteEpic: BoardDeleteDialogModel;
  readonly bulkDelete: BoardBulkDeleteDialogModel;
  readonly bulkEdit: {
    readonly controller: BoardBulkEditController;
    readonly statuses: Status[];
    readonly agents: Agent[];
  };
}

export interface BoardPagePresentation {
  readonly access?: BoardAccess;
  readonly trackSwitcher: HeaderTrackSwitcherProps | null;
  readonly toolbar: BoardToolbarModel | null;
  readonly parentBanner: BoardParentBannerModel | null;
  readonly content: BoardContentModel;
  readonly dialogs: BoardDialogsModel;
}
