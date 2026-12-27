import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { agents, chatThreadSessionInvites, projects, sessions, tracks } from '../../db/schema';
import type {
  RunningForkTrackSession,
  SessionFamilyGroup,
  SessionPlanCounts,
  SessionStorage,
} from '../../interfaces/storage.interface';
import { createLogger } from '../../../../common/logging/logger';
import { findFamilyHeir } from '../../sessions/session-row.store';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('SessionStorageDelegate');

export class SessionStorageDelegate extends BaseStorageDelegate implements SessionStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async getRunningForkTrackSession(
    trackId: string,
    sessionId: string,
  ): Promise<RunningForkTrackSession | null> {
    // Read the live owner and the track in one snapshot, independent of inherited IDs.
    return (
      this.db
        .select({
          session: {
            id: sessions.id,
            agentId: agents.id,
            status: sessions.status,
            startedAt: sessions.startedAt,
          },
          agent: {
            id: agents.id,
            name: agents.name,
            projectId: agents.projectId,
            trackId: tracks.id,
          },
          project: { id: projects.id, name: projects.name, rootPath: projects.rootPath },
        })
        .from(sessions)
        .innerJoin(agents, eq(agents.id, sessions.agentId))
        .innerJoin(
          tracks,
          and(eq(tracks.id, agents.trackId), eq(tracks.projectId, agents.projectId)),
        )
        .innerJoin(projects, eq(projects.id, tracks.projectId))
        .where(
          and(
            eq(sessions.id, sessionId),
            eq(sessions.kind, 'session'),
            eq(sessions.status, 'running'),
            eq(tracks.id, trackId),
            eq(tracks.status, 'active'),
            isNotNull(tracks.forkRequestId),
          ),
        )
        .get() ?? null
    );
  }

  async parkSessionsFromAgents(agentIds: string[]): Promise<Map<string, string[]>> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.parkSessionsFromAgentsInTransaction(agentIds),
    );
  }

  parkSessionsFromAgentsInTransaction(agentIds: string[]): Map<string, string[]> {
    this.txRunner.assertActiveOwnership();
    if (agentIds.length === 0) {
      return new Map();
    }

    const rows = this.db
      .select({ id: sessions.id, agentId: sessions.agentId })
      .from(sessions)
      .where(
        and(inArray(sessions.agentId, agentIds), sql`${sessions.status} IN ('stopped', 'failed')`),
      )
      .all();

    const result = new Map<string, string[]>();
    const allSessionIds: string[] = [];

    for (const row of rows) {
      const aid = row.agentId!;
      let list = result.get(aid);
      if (!list) {
        list = [];
        result.set(aid, list);
      }
      list.push(row.id);
      allSessionIds.push(row.id);
    }

    if (allSessionIds.length > 0) {
      this.sessionUsage.sealSessionsSync(allSessionIds);
      const now = new Date().toISOString();
      this.db
        .update(sessions)
        .set({ agentId: null, updatedAt: now })
        .where(inArray(sessions.id, allSessionIds))
        .run();

      logger.info({ agentIds, parkedCount: allSessionIds.length }, 'Parked sessions from agents');
    }

    return result;
  }

  async applySessionPlan(
    toReassign: Array<{ sessionId: string; newAgentId: string }>,
    toDelete: string[],
    familyGroups: SessionFamilyGroup[] = [],
  ): Promise<SessionPlanCounts> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.applySessionPlanInTransaction(toReassign, toDelete, familyGroups),
    );
  }

  applySessionPlanInTransaction(
    toReassign: Array<{ sessionId: string; newAgentId: string }>,
    toDelete: string[],
    familyGroups: SessionFamilyGroup[] = [],
  ): SessionPlanCounts {
    this.txRunner.assertActiveOwnership();
    const counts: SessionPlanCounts = { byName: 0, byFamily: 0, deleted: 0 };
    if (toReassign.length === 0 && toDelete.length === 0 && familyGroups.length === 0) {
      return counts;
    }

    // Build the whole plan before the first write. A family without an heir joins the deletes.
    const deleteIds = [...toDelete];
    const nameMoves = new Map<string, string[]>();
    for (const { sessionId, newAgentId } of toReassign) {
      const sessionIds = nameMoves.get(newAgentId);
      if (sessionIds) sessionIds.push(sessionId);
      else nameMoves.set(newAgentId, [sessionId]);
    }
    const familyMoves: Array<[agentId: string, sessionIds: string[]]> = [];
    for (const { projectId, familySlug, sessionIds } of familyGroups) {
      const heir = findFamilyHeir(this.rawClient, projectId, null, familySlug);
      if (heir) familyMoves.push([heir, sessionIds]);
      else deleteIds.push(...sessionIds);
    }

    this.sessionUsage.sealSessionsSync([
      ...deleteIds,
      ...toReassign.map((row) => row.sessionId),
      ...familyMoves.flatMap(([, ids]) => ids),
    ]);
    if (deleteIds.length > 0) {
      this.db
        .delete(chatThreadSessionInvites)
        .where(inArray(chatThreadSessionInvites.sessionId, deleteIds))
        .run();
      counts.deleted = this.db
        .delete(sessions)
        .where(inArray(sessions.id, deleteIds))
        .run().changes;
    }

    const now = new Date().toISOString();
    const moveTo = ([agentId, sessionIds]: [string, string[]]): number =>
      this.db
        .update(sessions)
        .set({ agentId, updatedAt: now })
        .where(inArray(sessions.id, sessionIds))
        .run().changes;
    for (const move of nameMoves) counts.byName += moveTo(move);
    for (const move of familyMoves) counts.byFamily += moveTo(move);
    return counts;
  }
}
