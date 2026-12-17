import type { Agent, Epic } from '@/ui/types/domain';

export interface BoardBulkEditRow {
  readonly epic: Epic;
  readonly statusId: string;
  readonly agentId: string | null;
  readonly unavailableAgent?: string;
}

export interface BulkEditTrack {
  readonly id: string | null;
  readonly name: string;
}

export interface BoardBulkEditController {
  readonly isOpen: boolean;
  readonly rows: readonly BoardBulkEditRow[];
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly isSubmitting: boolean;
  readonly canSubmit: boolean;
  readonly selectionOnly: boolean;
  readonly mixedTracks: boolean;
  readonly track: {
    options: readonly BulkEditTrack[];
    selected: BulkEditTrack;
    moving: boolean;
    unavailable: boolean;
    agents: readonly Pick<Agent, 'id' | 'name'>[];
  } | null;
  changeTrack(id: string | null): void;
  refresh?: () => void;
  open(target: Epic | Epic[]): void;
  close(): void;
  changeRow(epicId: string, field: 'statusId' | 'agentId', value: string | null): void;
  submit(): void;
}
