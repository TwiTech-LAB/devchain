import { and, eq, sql } from 'drizzle-orm';
import {
  readSettingValue,
  writeRawSettingValue,
} from '../../../settings/local/project-settings-slices';
import { decodeStoredString } from '../../../settings/local/settings-codecs';
import { epics, statuses, workEvents as events } from '../../db/schema';
import type { WorkEventStorage } from '../../interfaces/storage.interface';
import type {
  WorkRoot,
  WorkHistoryRow,
  WorkCoverageGroup,
  RemediationCreation,
} from '../../models/work-event';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const liveEpic = and(eq(epics.projectId, events.projectId), eq(epics.id, events.epicId));
const liveStatus = and(eq(statuses.projectId, events.projectId), eq(statuses.id, epics.statusId));

// `e` is the live epic of `c`; `last` is its latest row, joined only after deletion.
const rootJoins = sql`LEFT JOIN epics e ON e.project_id=c.project_id AND e.id=c.epic_id
  LEFT JOIN work_events last ON e.id IS NULL AND last.project_id=c.project_id AND last.id=(
    SELECT h.id FROM work_events h
    WHERE h.project_id=c.project_id AND h.epic_id=c.epic_id
    ORDER BY h.occurred_at DESC, h.recorded_at DESC, h.id DESC LIMIT 1
  )`;
// The live kind, or the kind of the latest row as a root once the epic is deleted.
const currentKind = sql`CASE WHEN e.id IS NOT NULL THEN e.kind
  WHEN last.epic_id=last.root_epic_id THEN last.root_kind END AS kind`;
const rootState = sql`e.title, s.label AS statusLabel,
  CASE WHEN e.id IS NULL THEN last.track_id ELSE e.track_id END AS trackId,
  (last.track_id IS NOT NULL AND t.id IS NULL) AS removedTrack`;
const rootStateJoins = sql`${rootJoins}
  LEFT JOIN statuses s ON s.project_id=c.project_id AND s.id=e.status_id
  LEFT JOIN tracks t ON t.project_id=c.project_id AND t.id=last.track_id`;
type RootRow = Omit<WorkRoot, 'removedTrack'> & { removedTrack: number };
const workRoot = (row: RootRow): WorkRoot => ({ ...row, removedTrack: Boolean(row.removedTrack) });
// A live epic is a root while it has no parent; a deleted epic, when its latest row had none.
const historyRoot = sql`c.fact='epic_created'
  AND c.epic_id=c.root_epic_id AND c.parent_epic_id IS NULL
  AND CASE WHEN e.id IS NULL
    THEN last.parent_epic_id IS NULL AND last.epic_id=last.root_epic_id
    ELSE e.parent_id IS NULL END
  AND (c.root_kind IS NULL OR c.root_kind IN ('phase','general'))`;

export class WorkEventStorageDelegate extends BaseStorageDelegate implements WorkEventStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  ensureAnalyticsTrackingStartedAt(collection: 'work' | 'gates' = 'work'): Promise<string> {
    const key = collection === 'gates' ? 'analytics.gatesStartedAt' : 'analytics.trackingStartedAt';
    return this.txRunner.runImmediateQueued(() => {
      const stored = decodeStoredString(readSettingValue(this.rawClient, key));
      if (stored !== undefined) return stored;
      const timestamp = new Date().toISOString();
      writeRawSettingValue(this.rawClient, key, timestamp);
      return timestamp;
    });
  }

  async listWorkRoots(
    projectId: string,
    range: { from?: string; to?: string; epicIds?: readonly string[] },
  ): Promise<WorkRoot[]> {
    // Filter on occurrence, never recording time. A late recording still belongs to its original period.
    // The order is the key of the work list cursor (createdAt, rootId): keep the two in step.
    const index = range.epicIds
      ? sql`work_events_project_epic_idx`
      : sql`work_events_project_recorded_idx`;
    const rows = this.db.all<RootRow>(sql`
      SELECT c.epic_id AS epicId, ${currentKind}, ${rootState}
      FROM work_events c INDEXED BY ${index}
      ${rootStateJoins}
      WHERE c.project_id=${projectId} AND ${historyRoot}
        ${range.epicIds ? sql`AND c.epic_id IN (SELECT value FROM json_each(${JSON.stringify(range.epicIds)}))` : sql.empty()}
        ${range.from ? sql`AND c.occurred_at>=${range.from}` : sql.empty()}
        ${range.to ? sql`AND c.occurred_at<${range.to}` : sql.empty()}
      ORDER BY c.occurred_at DESC, c.epic_id DESC
    `);
    return rows.map(workRoot);
  }

  async listGatePhases(projectId: string, epicIds: readonly string[]): Promise<WorkRoot[]> {
    if (!epicIds.length) return [];
    const rows = this.db.all<RootRow>(sql`
      SELECT c.epic_id AS epicId, ${currentKind}, ${rootState}
      FROM (SELECT ${projectId} AS project_id, value AS epic_id
        FROM json_each(${JSON.stringify(epicIds)})) c
      ${rootStateJoins}
      WHERE e.id IS NOT NULL OR last.id IS NOT NULL
    `);
    return rows.map(workRoot);
  }

  async listRemediationCreations(projectId: string, phaseIds: readonly string[]) {
    if (!phaseIds.length) return [];
    return this.db.all<RemediationCreation>(sql`
     SELECT epic_id AS epicId, remediates_epic_id AS remediatesEpicId, occurred_at AS occurredAt
     FROM work_events INDEXED BY work_events_project_remediates_idx
     WHERE project_id=${projectId} AND fact='epic_created' AND epic_id=root_epic_id
      AND remediates_epic_id IN (SELECT value FROM json_each(${JSON.stringify(phaseIds)}))
    `);
  }

  async listWorkHistory(projectId: string, rootIds: readonly string[]): Promise<WorkHistoryRow[]> {
    if (!rootIds.length) return [];
    const ids = JSON.stringify(rootIds);
    // Select remediation IDs first so their children are included even without a source column.
    const roots = sql`(select value from json_each(${ids})
      union all
      select epic_id from work_events indexed by work_events_project_remediates_idx
      where project_id = ${projectId} and fact = 'epic_created' and epic_id = root_epic_id
        and remediates_epic_id in (select value from json_each(${ids})))`;
    // Every row of each epic that was ever under these roots, also from before or after a move.
    const members = sql`(select epic_id from work_events indexed by work_events_project_root_idx
      where project_id = ${projectId} and root_epic_id in ${roots})`;
    return this.db
      .select({ event: events, title: epics.title, statusLabel: statuses.label })
      .from(events)
      .leftJoin(epics, liveEpic)
      .leftJoin(statuses, liveStatus)
      .where(and(eq(events.projectId, projectId), sql`${events.epicId} in ${members}`))
      .orderBy(events.occurredAt, events.recordedAt, events.id)
      .all();
  }

  async getWorkCoverage(projectId: string): Promise<WorkCoverageGroup[]> {
    const { actorRole, fromAgentRole, toAgentRole, fromStatusLabel, toStatusLabel } = events;
    return this.db
      .select({
        actorRole,
        fromAgentRole,
        toAgentRole,
        fromStatusLabel,
        toStatusLabel,
        earliest: sql<string>`min(${events.occurredAt})`,
        count: sql<number>`count(*)`,
        missingActorDetails: sql<number>`count(*) filter (where ${events.actorName} is null or ${actorRole} is null or ${events.actorProvider} is null or ${events.actorModel} is null)`,
      })
      .from(events)
      .where(eq(events.projectId, projectId))
      .groupBy(actorRole, fromAgentRole, toAgentRole, fromStatusLabel, toStatusLabel)
      .all();
  }
}
