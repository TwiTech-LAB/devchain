import type { workEvents } from '../db/schema';
import type { EpicKind } from './domain.models';

export type WorkEvent = typeof workEvents.$inferSelect;
export type RemediationCreation = Pick<WorkEvent, 'epicId' | 'remediatesEpicId' | 'occurredAt'>;
export interface WorkRoot {
  epicId: string;
  kind: EpicKind | null;
  title: string | null;
  trackId: string | null;
  removedTrack: boolean;
  statusLabel: string | null;
}
export interface WorkHistoryRow {
  event: WorkEvent;
  title: string | null;
  statusLabel: string | null;
}
export type WorkflowEvidence = Pick<
  WorkEvent,
  'actorRole' | 'fromAgentRole' | 'toAgentRole' | 'fromStatusLabel' | 'toStatusLabel'
>;
export interface WorkCoverageGroup extends WorkflowEvidence {
  earliest: string;
  count: number;
  missingActorDetails: number;
}
