import { memo } from 'react';
import { EpicTooltipWrapper } from '@/ui/components/shared/EpicTooltipWrapper';
import { EpicRelationTotalBadge } from '@/ui/components/board/EpicRelationBadges';
import { EpicTimeBadge } from '@/ui/components/board/EpicTimeBadge';
import { EpicTrackButton } from '@/ui/components/board/EpicTrackButton';
import { cn } from '@/ui/lib/utils';
import type { BoardCardDragBindings } from '@/ui/hooks/useBoardCardDrag';
import type { EpicRelationCounts } from '@/ui/hooks/useEpicRelationCountsBatch';
import type { Epic, Status } from './types';

export interface CollapsedColumnProps {
  status: Status;
  count: number;
  epics: Epic[];
  subEpicCounts?: Record<string, number | null>;
  /** Estimated-time totals in whole minutes by Epic ID (root epics only). */
  timeTotals?: ReadonlyMap<string, number>;
  trackNames?: ReadonlyMap<string, string>;
  /** Relation counts by Epic ID; rows badge the compact total. */
  relationCounts?: ReadonlyMap<string, EpicRelationCounts>;
  onExpand: () => void;
  onAddEpic: (statusId: string) => void;
  draggedEpic: Epic | null;
  cardDrag?: BoardCardDragBindings;
  getAgentName: (agentId: string | null) => string | null;
  onEpicEdit: (epic: Epic) => void;
  onEpicDelete: (epic: Epic) => void;
  onEpicBulkEdit: (epic: Epic) => void;
  onEpicViewDetails: (epic: Epic) => void;
  onEpicToggleParentFilter: (epic: Epic) => void;
  isLightColor: (hex: string) => boolean;
}

export function CollapsedColumn({
  status,
  count,
  epics,
  subEpicCounts,
  trackNames,
  timeTotals,
  relationCounts,
  onExpand,
  onAddEpic,
  draggedEpic,
  cardDrag,
  getAgentName,
  onEpicEdit,
  onEpicDelete,
  onEpicBulkEdit,
  onEpicViewDetails,
  onEpicToggleParentFilter,
  isLightColor,
}: CollapsedColumnProps) {
  let countTextColor: string | undefined;
  if (count > 0) {
    countTextColor = isLightColor(status.color) ? '#1f2937' : '#ffffff';
  }

  return (
    <div
      onClick={onExpand}
      className={cn(
        'flex flex-col items-start gap-1.5 p-2 rounded-lg border bg-muted/20',
        'hover:bg-muted/40 transition-colors cursor-pointer',
        'snap-start w-[160px] flex-shrink-0',
        'data-[board-drop-active]:border-primary/60 data-[board-drop-active]:bg-primary/5',
      )}
      style={{ height: '100%' }}
      data-board-drop-status-id={status.id}
    >
      <button
        type="button"
        className="flex w-full items-center gap-1.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        aria-label={`${status.label} column (${count} epic${count !== 1 ? 's' : ''}). Press Enter or Space to expand, + to add epic.`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onExpand();
          } else if (e.key === '+') {
            e.preventDefault();
            onAddEpic(status.id);
          }
        }}
      >
        <span
          className={cn(
            'rounded-full flex-shrink-0 flex items-center justify-center font-medium',
            count === 0 ? 'h-2.5 w-2.5' : 'h-5 w-5 text-[10px]',
          )}
          style={{
            backgroundColor: status.color,
            color: countTextColor,
          }}
        >
          {count > 0 && count}
        </span>
        <span className="text-xs font-medium">{status.label}</span>
      </button>
      {epics.length > 0 && (
        <div className="w-full flex-1 space-y-1 text-left overflow-y-auto min-h-0">
          {epics.map((epic) => (
            <CollapsedRow
              key={epic.id}
              epic={epic}
              status={status}
              trackName={epic.trackId ? trackNames?.get(epic.trackId) : undefined}
              agentName={getAgentName(epic.agentId)}
              timeMinutes={epic.parentId === null ? timeTotals?.get(epic.id) : undefined}
              relationTotal={relationCounts?.get(epic.id)?.total ?? 0}
              childCount={subEpicCounts?.[epic.id]}
              isDragging={draggedEpic !== null}
              cardDrag={cardDrag}
              onEpicEdit={onEpicEdit}
              onEpicDelete={onEpicDelete}
              onEpicBulkEdit={onEpicBulkEdit}
              onEpicViewDetails={onEpicViewDetails}
              onEpicToggleParentFilter={onEpicToggleParentFilter}
            />
          ))}
        </div>
      )}
    </div>
  );
}

type CollapsedRowProps = Pick<
  CollapsedColumnProps,
  | 'status'
  | 'cardDrag'
  | 'onEpicEdit'
  | 'onEpicDelete'
  | 'onEpicBulkEdit'
  | 'onEpicViewDetails'
  | 'onEpicToggleParentFilter'
> & {
  epic: Epic;
  trackName?: string;
  agentName: string | null;
  timeMinutes?: number;
  relationTotal: number;
  /** Null: the count could not be read. */
  childCount?: number | null;
  isDragging: boolean;
};

const CollapsedRow = memo(function CollapsedRow({
  epic,
  status,
  trackName,
  agentName,
  timeMinutes,
  relationTotal,
  childCount = 0,
  isDragging,
  cardDrag,
  onEpicEdit,
  onEpicDelete,
  onEpicBulkEdit,
  onEpicViewDetails,
  onEpicToggleParentFilter,
}: CollapsedRowProps) {
  const visibleTags = epic.tags ?? [];
  const hasTimeBadge = timeMinutes !== undefined && timeMinutes > 0;

  return (
    <div
      className={cn(
        'select-none truncate rounded border bg-background px-2 py-1 text-xs text-foreground',
        isDragging && 'pointer-events-none',
      )}
      data-board-card-drag-source
      onPointerDown={(event) => cardDrag?.pointerDown(epic, event)}
      onDragStartCapture={(event) => event.preventDefault()}
    >
      {/* Keep time and relation badges on the title line so untagged rows stay compact. */}
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <EpicTooltipWrapper
            title={epic.title || 'Untitled'}
            statusLabel={status.label}
            statusColor={status.color}
            agentName={agentName}
            description={epic.description ?? undefined}
            showFilterToggle={epic.parentId === null}
            showBulkEdit={epic.parentId === null}
            showOpenDetails
            onBulkEdit={(e) => {
              e.stopPropagation();
              onEpicBulkEdit(epic);
            }}
            onEdit={(e) => {
              e.stopPropagation();
              onEpicEdit(epic);
            }}
            onDelete={(e) => {
              e.stopPropagation();
              onEpicDelete(epic);
            }}
            onViewDetails={(e) => {
              e.stopPropagation();
              onEpicViewDetails(epic);
            }}
            onToggleParentFilter={(e) => {
              e.stopPropagation();
              onEpicToggleParentFilter(epic);
            }}
            dynamicSide
            dynamicSideThreshold={360}
            delayDuration={100}
            sideOffset={10}
            contentClassName="w-[340px] max-h-[70vh] overflow-auto space-y-2"
          >
            <div className="truncate font-semibold cursor-pointer">{epic.title || 'Untitled'}</div>
          </EpicTooltipWrapper>
        </div>
        {relationTotal > 0 ? <EpicRelationTotalBadge total={relationTotal} /> : null}
        {hasTimeBadge && timeMinutes !== undefined && <EpicTimeBadge minutes={timeMinutes} />}
      </div>
      {(trackName || childCount !== 0 || epic.tags?.length > 0) && (
        <div className="mt-1 flex flex-wrap gap-1">
          {trackName && <EpicTrackButton epic={epic} name={trackName} />}
          {visibleTags.slice(0, 2).map((tag) => (
            <span
              key={`${epic.id}-${tag}`}
              className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground"
              title={tag}
            >
              {tag}
            </span>
          ))}
          {visibleTags.length > 2 && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
              +{visibleTags.length - 2}
            </span>
          )}
          {childCount !== 0 && (
            <span
              className="inline-flex items-center gap-0.5 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground"
              title={
                childCount === null ? 'The number of sub-epics could not be loaded' : undefined
              }
            >
              <span className="opacity-60">↳</span>
              {childCount ?? '?'}
            </span>
          )}
        </div>
      )}
    </div>
  );
});
