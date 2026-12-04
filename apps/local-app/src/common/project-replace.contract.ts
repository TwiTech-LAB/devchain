export const SCHEDULE_DELETIONS_CHANGED = 'schedule_deletions_changed';

export interface ReviewedScheduleDeletions {
  /** Omission leaves deletion unrestricted. An empty list permits no schedule deletions. */
  expectedDeletedScheduleIds?: string[];
}
