import {
  BoardAccessContext,
  BoardVerificationNotice,
  useBoardAccess,
} from '@/ui/components/board/BoardVerification';
import { type ReactElement, useMemo, useRef } from 'react';
import { AlertCircle, FolderOpen } from 'lucide-react';
import { BoardColumn } from '@/ui/components/board/BoardColumn';
import { BoardListView } from '@/ui/components/board/BoardListView';
import { HeaderTrackSwitcher } from '@/ui/components/shared/HeaderTrackSwitcher';
import { BoardToolbar } from '@/ui/components/board/BoardToolbar';
import { BulkEditDialog } from '@/ui/components/board/BulkEditDialog';
import { CollapsedColumn } from '@/ui/components/board/CollapsedColumn';
import { EpicFormDialog } from '@/ui/components/board/EpicFormDialog';
import {
  EpicRelationDragOverlay,
  type EpicRelationDragOverlayHandle,
} from '@/ui/components/board/EpicRelationDragOverlay';
import { EpicRelationQuickLinkDialog } from '@/ui/components/board/EpicRelationQuickLinkDialog';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import type {
  BoardContentModel,
  BoardKanbanContentModel,
  BoardPagePresentation,
} from '@/ui/pages/board/board-page-presentation';
import {
  BoardCardDragPreview,
  type BoardCardDragPreviewHandle,
} from '@/ui/components/board/BoardCardDragPreview';
import { useBoardCardDrag } from '@/ui/hooks/useBoardCardDrag';
import { useBoardRelationQuickLink } from '@/ui/hooks/useBoardRelationQuickLink';

function isLightColor(hex: string): boolean {
  const color = hex.replace('#', '');
  const r = parseInt(color.substring(0, 2), 16);
  const g = parseInt(color.substring(2, 4), 16);
  const b = parseInt(color.substring(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.5;
}

export interface BoardPageViewProps {
  sourceNav: ReactElement;
  presentation: BoardPagePresentation;
}

function KanbanBoardContent({ content }: { content: BoardKanbanContentModel }) {
  const { verification } = useBoardAccess();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<BoardCardDragPreviewHandle | null>(null);
  const visibleEpics = useMemo(
    () => content.columns.flatMap((column) => column.epics),
    [content.columns],
  );
  const cardDrag = useBoardCardDrag(visibleEpics, content.cardDrag, previewRef, scrollContainerRef);
  const overlayRef = useRef<EpicRelationDragOverlayHandle | null>(null);
  const visibleExpandedEpics = useMemo(
    () => content.columns.flatMap((column) => (column.kind === 'expanded' ? column.epics : [])),
    [content.columns],
  );
  const quickLink = useBoardRelationQuickLink(verification ? [] : visibleExpandedEpics, overlayRef);

  return (
    <>
      <div
        ref={scrollContainerRef}
        className="overflow-x-auto flex-1 min-h-0 snap-x snap-mandatory"
        onScrollCapture={quickLink.bindings.cancel}
      >
        <div className="flex gap-4 sidebar-collapsed:gap-3 w-full h-full">
          {content.columns.map((column) =>
            column.kind === 'collapsed' ? (
              <CollapsedColumn
                key={column.status.id}
                status={column.status}
                count={column.epics.length}
                epics={column.epics}
                subEpicCounts={column.subEpicCounts}
                trackNames={column.trackNames}
                timeTotals={column.timeTotals}
                relationCounts={column.relationCounts}
                isLightColor={isLightColor}
                getAgentName={column.getAgentName}
                onEpicEdit={column.editEpic}
                onEpicDelete={column.deleteEpic}
                onEpicBulkEdit={column.openBulkEdit}
                onEpicViewDetails={column.openEpicDetails}
                onEpicToggleParentFilter={column.toggleParentFilter}
                onExpand={column.expand}
                onAddEpic={column.addEpic}
                cardDrag={cardDrag}
                draggedEpic={column.draggedEpic}
              />
            ) : (
              <BoardColumn
                key={column.status.id}
                status={column.status}
                epics={column.epics}
                onAddEpic={column.addEpic}
                onEditEpic={column.editEpic}
                onDeleteEpic={column.deleteEpic}
                cardDrag={cardDrag}
                draggedEpic={column.draggedEpic}
                onKeyboardMove={column.keyboardMove}
                onToggleParentFilter={column.toggleParentFilter}
                activeParentId={column.activeParentId}
                statusOrder={column.statusOrder}
                getAgentName={column.getAgentName}
                onCollapseColumn={column.collapse}
                onBulkEdit={column.openBulkEdit}
                onOpenEpicDetails={column.openEpicDetails}
                isLightColor={isLightColor}
                getSubEpicCountsByStatus={(epicId) => column.subEpicStatusCountsByEpicId[epicId]}
                trackNames={column.trackNames}
                externalSources={column.externalSources}
                timeTotals={column.timeTotals}
                relationCounts={column.relationCounts}
                relationQuickLink={quickLink.bindings}
              />
            ),
          )}
        </div>
      </div>
      <BoardCardDragPreview ref={previewRef} />
      <EpicRelationDragOverlay ref={overlayRef} />
      <EpicRelationQuickLinkDialog
        confirmation={verification ? null : quickLink.confirmation}
        onCancel={quickLink.cancel}
        onSuccess={quickLink.complete}
      />
    </>
  );
}

function BoardContent({ content }: { content: BoardContentModel }) {
  switch (content.kind) {
    case 'no-project':
      return (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <FolderOpen className="h-16 w-16 text-muted-foreground mb-4" />
          <h2 className="text-xl font-semibold mb-2">No Project Selected</h2>
          <p className="text-muted-foreground mb-4">
            Use the project selector in the header to open a project board.
          </p>
        </div>
      );
    case 'loading':
      return (
        <div className="flex justify-center py-8">
          <p className="text-muted-foreground">Loading board...</p>
        </div>
      );
    case 'no-statuses':
      return (
        <div className="flex flex-col items-center justify-center py-16 text-center border rounded-lg">
          <AlertCircle className="h-16 w-16 text-muted-foreground mb-4" />
          <h2 className="text-xl font-semibold mb-2">No Statuses Configured</h2>
          <p className="text-muted-foreground mb-4">
            This project doesn't have any statuses yet. Create statuses to organize your epics.
          </p>
          <Button onClick={content.openStatusManagement}>Go to Statuses</Button>
        </div>
      );
    case 'kanban':
      return <KanbanBoardContent content={content} />;
    case 'list':
      return (
        <BoardListView
          // The selection holds ids. A row that the new scope hides must not stay selected.
          key={content.scopeKey}
          epics={content.epics}
          statuses={content.statuses}
          agents={content.agents}
          trackNames={content.trackNames}
          isLoading={false}
          pageSize={content.pageSize}
          currentPage={content.currentPage}
          onPageChange={content.changePage}
          onPageSizeChange={content.changePageSize}
          onEditEpic={content.editEpic}
          onDeleteEpic={content.deleteEpic}
          onBulkDelete={content.deleteEpics}
          confirmingDelete={content.confirmingDelete}
          onViewDetails={content.openEpicDetails}
          onBulkEditEpic={content.openBulkEdit}
          onBulkEdit={content.openBulkEdit}
          onToggleParentFilter={content.toggleParentFilter}
          onStatusChange={content.changeStatus}
          onAgentChange={content.changeAgent}
          subEpicCounts={content.subEpicCounts}
          externalSources={content.externalSources}
          timeTotals={content.timeTotals}
          className="flex-1 min-h-0"
        />
      );
  }
}

export function BoardPageView({ sourceNav, presentation }: BoardPageViewProps) {
  return (
    <BoardAccessContext.Provider value={presentation.access ?? { canAct: () => true }}>
      {presentation.access?.verification?.kind === 'epics' && <BoardVerificationNotice />}
      <BoardView sourceNav={sourceNav} presentation={presentation} />
    </BoardAccessContext.Provider>
  );
}

function BoardView({ sourceNav, presentation }: BoardPageViewProps) {
  const { trackSwitcher, toolbar, parentBanner, content, dialogs } = presentation;
  return (
    <div
      className="flex h-full flex-col"
      aria-busy={!!presentation.access?.verification}
      ref={(node) => {
        if (node) node.inert = !!presentation.access?.verification;
      }}
    >
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        {sourceNav}
        {trackSwitcher && <HeaderTrackSwitcher {...trackSwitcher} />}
        {toolbar && (
          <BoardToolbar
            key={presentation.access?.scopeKey ?? toolbar.projectId}
            projectId={toolbar.projectId}
            currentViewMode={toolbar.currentViewMode}
            onViewModeChange={toolbar.changeViewMode}
            filters={toolbar.filters}
            onApplySavedFilter={toolbar.applySavedFilter}
            hasActiveFilters={toolbar.hasActiveFilters}
            filterPopoverOpen={toolbar.filterPopoverOpen}
            onFilterPopoverOpenChange={toolbar.changeFilterPopoverOpen}
            statuses={toolbar.statuses}
            onSelectAllStatuses={toolbar.clearStatuses}
            onToggleStatusFilter={toolbar.toggleStatus}
            onToggleArchived={toolbar.changeArchivedVisible}
            columnPickerOpen={toolbar.columnPickerOpen}
            onColumnPickerOpenChange={toolbar.changeColumnPickerOpen}
            collapsedStatusIds={toolbar.collapsedStatusIds}
            getStatusEpicCount={(statusId) => toolbar.statusEpicCounts[statusId] ?? 0}
            onToggleColumnCollapse={toolbar.toggleColumn}
            onCollapseAll={toolbar.collapseAll}
            onResetDefaults={toolbar.resetDefaults}
          />
        )}
      </div>

      {parentBanner && (
        <div
          className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2"
          data-testid="parent-banner"
        >
          <div className="text-sm text-muted-foreground">
            Showing sub-epics for{' '}
            <span className="font-semibold text-foreground">{parentBanner.parentName}</span>
          </div>
          <div className="flex items-center gap-2">
            {parentBanner.isLoading && (
              <span className="text-xs text-muted-foreground">Loading sub-epics…</span>
            )}
            <Button variant="outline" size="sm" onClick={parentBanner.clear}>
              Clear filter
            </Button>
          </div>
        </div>
      )}

      <BoardContent content={content} />

      <BulkEditDialog
        controller={dialogs.bulkEdit.controller}
        statuses={dialogs.bulkEdit.statuses}
        agents={dialogs.bulkEdit.agents}
        isLightColor={isLightColor}
      />

      <EpicFormDialog
        key={dialogs.create.draftId}
        open={dialogs.create.draftId !== null}
        onOpenChange={dialogs.create.changeOpen}
        activeProjectName={dialogs.create.activeProjectName}
        projectId={dialogs.create.projectId}
        trackId={dialogs.create.trackId}
        trackName={dialogs.create.trackName}
        error={dialogs.create.error}
        parentId={dialogs.create.parentId}
        onParentChange={dialogs.create.changeParent}
        parentCandidates={dialogs.create.parentCandidates}
        parentNotice={dialogs.create.parentNotice}
        isTrackLoading={dialogs.create.isTrackLoading}
        destinationNotice={dialogs.create.destinationNotice}
        hasParentFilter={dialogs.create.hasParentFilter}
        activeParent={dialogs.create.activeParent}
        onSubmit={dialogs.create.submit}
        onCancel={dialogs.create.cancel}
        isSubmitting={dialogs.create.isSubmitting}
      />

      <Dialog open={dialogs.deleteEpic.epic !== null} onOpenChange={dialogs.deleteEpic.changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Epic</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete <strong>{dialogs.deleteEpic.epic?.title}</strong>?
              This action cannot be undone and will also delete all associated records.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={dialogs.deleteEpic.close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={dialogs.deleteEpic.confirm}
              disabled={dialogs.deleteEpic.isSubmitting}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialogs.bulkDelete.isOpen} onOpenChange={dialogs.bulkDelete.changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Delete {dialogs.bulkDelete.epicCount} Epic
              {dialogs.bulkDelete.epicCount > 1 ? 's' : ''}
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete{' '}
              <strong>
                {dialogs.bulkDelete.epicCount} epic
                {dialogs.bulkDelete.epicCount > 1 ? 's' : ''}
              </strong>
              ? This action cannot be undone and will also delete all associated records.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={dialogs.bulkDelete.close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={dialogs.bulkDelete.confirm}
              disabled={dialogs.bulkDelete.isSubmitting}
            >
              Delete All
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
