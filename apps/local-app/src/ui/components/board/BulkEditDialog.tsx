import { useBoardAccess, BoardVerificationNotice } from './BoardVerification';
import { Loader2 } from 'lucide-react';
import { Badge } from '@/ui/components/ui/badge';
import { Button } from '@/ui/components/ui/button';
import { Label } from '@/ui/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { agentsInTrack } from '@/ui/lib/agents';
import type { BoardBulkEditController, BoardBulkEditRow } from '@/ui/types/board-bulk-edit';
import type { Agent, Status } from './types';

export interface BulkEditDialogProps {
  controller: BoardBulkEditController;
  statuses: Status[];
  agents: Agent[];
  isLightColor: (hex: string) => boolean;
}

function assigneeLabel(row: BoardBulkEditRow, agents: Agent[]) {
  if (row.unavailableAgent) return `${row.unavailableAgent} (unavailable)`;
  if (!row.agentId) return 'Unassigned';
  return agents.find((agent) => agent.id === row.agentId)?.name;
}

export function BulkEditDialog({
  controller,
  statuses,
  agents,
  isLightColor,
}: BulkEditDialogProps) {
  const { isOpen, error, isLoading, rows, isSubmitting, canSubmit, track, mixedTracks } =
    controller;
  const trackId = rows[0]?.epic.trackId ?? null;
  const trackAgents = track?.moving ? track.agents : agentsInTrack(agents, trackId);
  const selectTrack = (value: string) => controller.changeTrack(value === 'main' ? null : value);
  const { verification } = useBoardAccess();
  const readOnly = !!verification || isSubmitting || !!controller.refresh;
  const submitLabel = track?.moving ? `Move to ${track.selected.name}` : 'Save changes';
  const agentDisabledReasonId = 'bulk-assignee-track-reason';

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && controller.close()}>
      <DialogContent className="max-w-3xl flex flex-col overflow-hidden">
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {controller.selectionOnly ? 'Bulk edit selected epics' : 'Bulk edit parent & sub-epics'}
          </DialogTitle>
          <DialogDescription>
            {controller.selectionOnly
              ? 'Only the selected epics are included.'
              : 'Update status and assignees for the parent epic and its sub-epics in one place.'}
          </DialogDescription>
        </DialogHeader>
        <BoardVerificationNotice />

        {!isLoading && track && (
          <div className="shrink-0 space-y-2">
            <Label htmlFor="bulk-track">Track</Label>
            <Select
              value={track.selected.id ?? 'main'}
              onValueChange={selectTrack}
              disabled={readOnly}
            >
              <SelectTrigger id="bulk-track">
                <SelectValue>
                  {track.selected.name}
                  {track.unavailable && ' (unavailable)'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {track.options.map(({ id, name }) => (
                  <SelectItem key={id ?? 'main'} value={id ?? 'main'}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {track.moving && (
              <p role="status" className="text-sm text-muted-foreground">
                Moving {rows.length} {rows.length === 1 ? 'epic' : 'epics'} to{' '}
                <strong>{track.selected.name}</strong> clears previous assignments. Choose new
                assignees below or leave them unassigned.
              </p>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 text-destructive text-sm p-3"
          >
            {error}
            {controller.refresh && ' Refresh the Board and reopen the editor to try again.'}
          </div>
        )}

        {isLoading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading parent and sub-epics…
          </div>
        )}

        {!isLoading && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Select a parent epic to bulk edit its sub-epics.
          </p>
        )}

        {!isLoading && mixedTracks && (
          <p id={agentDisabledReasonId} className="text-sm text-muted-foreground">
            Assignees can only be changed when all selected epics belong to the same track.
          </p>
        )}

        {!isLoading && rows.length > 0 && (
          <div className="rounded-md border divide-y overflow-y-auto flex-1 min-h-0">
            {rows.map((row) => {
              const statusSelectId = `bulk-status-${row.epic.id}`;
              const agentSelectId = `bulk-agent-${row.epic.id}`;
              const isParent = !row.epic.parentId;
              const rowStatus = statuses.find((s) => s.id === row.statusId);
              const subBadgeStyle =
                !isParent && rowStatus?.color
                  ? {
                      backgroundColor: rowStatus.color,
                      color: isLightColor(rowStatus.color) ? '#1f2937' : '#ffffff',
                      borderColor: 'transparent',
                    }
                  : undefined;

              return (
                <div
                  key={row.epic.id}
                  className="grid gap-3 p-3 sm:grid-cols-[2fr,1.2fr,1.2fr]"
                  data-testid={`bulk-row-${row.epic.id}`}
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge
                        variant={isParent ? 'secondary' : 'outline'}
                        className="text-[11px] shrink-0"
                        style={subBadgeStyle}
                      >
                        {isParent ? 'Parent' : 'Sub'}
                      </Badge>
                      <span className="font-semibold text-sm break-all">{row.epic.title}</span>
                    </div>
                    {row.epic.description && (
                      <p className="text-xs text-muted-foreground line-clamp-2">
                        {row.epic.description}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={statusSelectId}>Status</Label>
                    <Select
                      value={row.statusId}
                      disabled={readOnly}
                      onValueChange={(value) =>
                        controller.changeRow(row.epic.id, 'statusId', value)
                      }
                    >
                      <SelectTrigger id={statusSelectId}>
                        <SelectValue placeholder="Select status" />
                      </SelectTrigger>
                      <SelectContent>
                        {statuses.map((status) => (
                          <SelectItem key={status.id} value={status.id}>
                            {status.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={agentSelectId}>Assignee</Label>
                    <Select
                      value={row.agentId ?? 'none'}
                      disabled={mixedTracks || readOnly || (track?.moving && track.unavailable)}
                      onValueChange={(value) =>
                        controller.changeRow(
                          row.epic.id,
                          'agentId',
                          value === 'none' ? null : value,
                        )
                      }
                    >
                      <SelectTrigger
                        id={agentSelectId}
                        aria-describedby={mixedTracks ? agentDisabledReasonId : undefined}
                      >
                        <SelectValue placeholder="Select agent">
                          {assigneeLabel(row, agents)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Unassigned</SelectItem>
                        {trackAgents.map((agent) => (
                          <SelectItem key={agent.id} value={agent.id}>
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={controller.close}>
            Cancel
          </Button>
          {controller.refresh ? (
            <Button disabled={!!verification} onClick={controller.refresh}>
              Refresh Board
            </Button>
          ) : (
            <Button onClick={controller.submit} disabled={!!verification || !canSubmit}>
              {isSubmitting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                submitLabel
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
