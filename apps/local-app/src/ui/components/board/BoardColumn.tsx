import { memo } from 'react';
import { AlertCircle, Edit, ListChecks, Plus, Search, Trash2 } from 'lucide-react';
import type { ExternalTaskSourceSummary } from '@/modules/external-integrations/models/external-provider.models';
import { Button } from '@/ui/components/ui/button';
import EpicPreview from '@/ui/components/shared/EpicPreview';
import { EpicCard, type EpicCardProps } from '@/ui/components/board/EpicCard';
import { cn } from '@/ui/lib/utils';
import type { EpicRelationCounts } from '@/ui/hooks/useEpicRelationCountsBatch';
import type { BoardCardDragBindings } from '@/ui/hooks/useBoardCardDrag';
import type { BoardRelationQuickLinkBindings } from '@/ui/hooks/useBoardRelationQuickLink';
import type { Epic, Status } from './types';

export interface BoardColumnProps {
  status: Status;
  epics: Epic[];
  onAddEpic: (statusId: string) => void;
  onEditEpic: (epic: Epic) => void;
  onDeleteEpic: (epic: Epic) => void;
  cardDrag?: BoardCardDragBindings;
  draggedEpic: Epic | null;
  onKeyboardMove: (epic: Epic, direction: 'left' | 'right') => void;
  onToggleParentFilter: (epic: Epic) => void;
  activeParentId: string | null;
  statusOrder: Status[];
  getAgentName: (agentId: string | null) => string | null;
  onCollapseColumn: () => void;
  onBulkEdit: (epic: Epic) => void;
  onOpenEpicDetails: (epic: Epic) => void;
  isLightColor: (hex: string) => boolean;
  getSubEpicCountsByStatus?: (epicId: string) => Record<string, number> | undefined;
  /** Stored external sources by Epic ID for imported cards in this column. */
  externalSources?: ReadonlyMap<string, ExternalTaskSourceSummary>;
  /** Estimated-time totals in whole minutes by Epic ID (root epics only). */
  timeTotals?: ReadonlyMap<string, number>;
  trackNames?: ReadonlyMap<string, string>;
  /** Relation counts by Epic ID for typed card badges. */
  relationCounts?: ReadonlyMap<string, EpicRelationCounts>;
  relationQuickLink?: BoardRelationQuickLinkBindings;
}

export function BoardColumn({
  status,
  epics,
  onAddEpic,
  onEditEpic,
  onDeleteEpic,
  cardDrag,
  draggedEpic,
  onKeyboardMove,
  onToggleParentFilter,
  activeParentId,
  statusOrder,
  getAgentName,
  onCollapseColumn,
  onBulkEdit,
  onOpenEpicDetails,
  isLightColor,
  getSubEpicCountsByStatus,
  externalSources,
  trackNames,
  timeTotals,
  relationCounts,
  relationQuickLink,
}: BoardColumnProps) {
  return (
    <div
      data-board-drop-status-id={status.id}
      className={cn(
        'flex flex-col bg-group rounded-lg border transition-colors snap-start',
        draggedEpic && 'border-primary/50',
        'data-[board-drop-active]:border-primary/50 data-[board-drop-active]:bg-primary/5',
      )}
      style={{ minWidth: '280px', maxWidth: '480px', flex: '1 1 300px', height: '100%' }}
    >
      <div
        className="flex items-center justify-between p-3 border-b bg-muted rounded-t-lg cursor-pointer select-none"
        onDoubleClick={onCollapseColumn}
        title="Double-click to collapse this column"
      >
        <div className="flex items-center gap-2">
          <div
            className={cn(
              'rounded-full flex items-center justify-center font-medium',
              epics.length === 0 ? 'h-2.5 w-2.5' : 'h-5 w-5 text-[10px]',
            )}
            style={{
              backgroundColor: status.color,
              color:
                epics.length > 0 ? (isLightColor(status.color) ? '#1f2937' : '#ffffff') : undefined,
            }}
          >
            {epics.length > 0 && epics.length}
          </div>
          <h3 className="font-semibold text-sm">{status.label}</h3>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onAddEpic(status.id)}
          className="h-7 w-7 p-0"
          aria-label={`Add epic to ${status.label}`}
        >
          <Plus className="h-4 w-4" />
        </Button>
      </div>
      <div
        className="flex-1 overflow-y-auto p-2 space-y-2 min-h-0"
        onScroll={relationQuickLink?.cancel}
      >
        {epics.length === 0 && (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <AlertCircle className="h-8 w-8 text-muted-foreground mb-2" />
            <p className="text-sm text-muted-foreground">No epics</p>
            <Button
              variant="link"
              size="sm"
              onClick={() => onAddEpic(status.id)}
              className="text-xs mt-1"
            >
              Add first epic
            </Button>
          </div>
        )}
        {epics.map((epic) => (
          <ExpandedRow
            key={epic.id}
            epic={epic}
            onEdit={onEditEpic}
            onDelete={onDeleteEpic}
            cardDrag={cardDrag}
            isBoardDragging={draggedEpic !== null}
            isDragging={draggedEpic?.id === epic.id}
            onKeyboardMove={onKeyboardMove}
            onToggleParentFilter={onToggleParentFilter}
            isActiveParent={activeParentId === epic.id}
            onOpenEpicDetails={onOpenEpicDetails}
            statuses={statusOrder}
            subEpicCountsByStatus={getSubEpicCountsByStatus?.(epic.id)}
            source={externalSources?.get(epic.id)}
            trackName={epic.trackId ? trackNames?.get(epic.trackId) : undefined}
            timeTotalMinutes={timeTotals?.get(epic.id)}
            relationCounts={relationCounts?.get(epic.id)}
            relationQuickLink={relationQuickLink}
            data-relation-epic-id={epic.id}
            statusLabel={status.label}
            statusColor={status.color}
            agentName={getAgentName(epic.agentId)}
            onBulkEdit={onBulkEdit}
          />
        ))}
      </div>
    </div>
  );
}

type ExpandedRowProps = Omit<EpicCardProps, 'renderPreview' | 'onBulkEdit'> & {
  onBulkEdit: BoardColumnProps['onBulkEdit'];
};

const ExpandedRow = memo(function ExpandedRow({ onBulkEdit, ...cardProps }: ExpandedRowProps) {
  const { epic, agentName, onOpenEpicDetails, onEdit, onDelete } = cardProps;
  const handleBulkEdit: NonNullable<EpicCardProps['onBulkEdit']> = (event) => {
    event.stopPropagation();
    onBulkEdit(epic);
  };
  return (
    <EpicCard
      {...cardProps}
      onBulkEdit={handleBulkEdit}
      renderPreview={() => {
        const showFilterToggle = epic.parentId === null;
        const actions = (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              aria-label="Open epic details"
              onClick={(e) => {
                e.stopPropagation();
                onOpenEpicDetails(epic);
              }}
            >
              <Search className="h-4 w-4" />
            </Button>
            {showFilterToggle && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 w-6 p-0"
                title="Bulk edit parent and sub-epic status/assignee"
                aria-label="Bulk edit parent and sub-epics"
                onClick={handleBulkEdit}
              >
                <ListChecks className="h-3 w-3" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              aria-label="Edit epic"
              onClick={(e) => {
                e.stopPropagation();
                onEdit(epic);
              }}
            >
              <Edit className="h-3 w-3" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0 text-destructive hover:text-destructive"
              aria-label="Delete epic"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(epic);
              }}
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          </>
        );
        return (
          <EpicPreview
            agentName={agentName}
            description={epic.description}
            tags={epic.tags}
            maxLines={5}
            metaRight={actions}
          />
        );
      }}
    />
  );
});
