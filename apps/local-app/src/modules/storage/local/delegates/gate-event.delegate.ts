import { Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { ProjectChangeInput } from '../../../project-changes/project-change-entry';
import { coveredPhaseIds, decidingEpics, linkedEpicIds } from '../../../review-gates/gate-state';
import { agents, agentProfiles, epics as epicRows, gateEvents as events } from '../../db/schema';
import type { GateEventStorage } from '../../interfaces/storage.interface';
import type {
  GateEvent,
  GateRequest,
  GateAttempt,
  GateDelivery,
  GateReply,
  GateFinding,
} from '../../models/gate-event';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

type ReviewChange = Extract<ProjectChangeInput, { kind: 'review_request' }>;
type ReviewFact = ReviewChange extends infer F
  ? F extends ReviewChange
    ? Pick<F, Extract<keyof F, 'kind' | 'code' | 'reason'>>
    : never
  : never;

export class GateEventStorageDelegate extends BaseStorageDelegate implements GateEventStorage {
  private readonly logger = new Logger(GateEventStorageDelegate.name);

  constructor(context: StorageDelegateContext) {
    super(context);
  }

  appendGateRequestInTransaction(input: GateRequest): GateEvent {
    this.txRunner.assertActiveOwnership();
    const { projectId, agentId, sessionId, epics, attemptId, recipientIds } = input;
    const requestId = randomUUID();
    // The immediate transaction holds the writer lock through the insert.
    let ref: string;
    do {
      ref = 'rv-' + randomBytes(4).toString('hex');
    } while (this.getGateRequestByRef(projectId, ref));
    const request = this.insert({
      id: requestId,
      projectId,
      agentId,
      sessionId,
      kind: 'code_review',
      requestId,
      ref,
      fact: 'request',
    });
    for (const { epicId, phaseRootId } of epics) {
      this.insert({ projectId, requestId, epicId, phaseRootId, fact: 'request_epic' });
    }
    this.appendGateAttemptInTransaction({ projectId, requestId, attemptId, recipientIds });
    this.recordReview(request, { kind: 'review_request', code: 'requested' });
    return request;
  }

  /**
   * Records the new request or reply `row`. The request decides the track, never the agent that
   * replies. The readers of each other track that holds a covered phase now also get the entry.
   */
  private recordReview(row: GateEvent, fact: ReviewFact): void {
    const { projectId, requestId, agentId } = row;
    const facts = requestId ? this.listGateEventsByRequest(projectId, requestId) : [];
    const request = facts.find((r) => r.fact === 'request');
    if (!request) return;
    const { trackId, ref } = request;
    const phaseIds = [...coveredPhaseIds(facts)];
    this.recordChange(projectId, {
      ...fact,
      ref: request.id,
      trackId,
      otherTrackIds: this.reviewedTracks(projectId, facts).filter((id) => id !== trackId),
      related: { requestRef: ref ?? undefined, agentId: agentId ?? undefined },
      counters: {
        recipients: new Set(facts.flatMap((r) => (r.fact === 'delivery' ? [r.agentId] : []))).size,
        phases: phaseIds.length,
      },
      phaseIds,
    });
  }

  /** The current tracks of the covered phases. Null is Main. */
  private reviewedTracks(projectId: string, facts: readonly GateEvent[]): (string | null)[] {
    const tracks = new Map(
      this.db
        .select({ id: epicRows.id, trackId: epicRows.trackId })
        .from(epicRows)
        .where(and(eq(epicRows.projectId, projectId), inArray(epicRows.id, linkedEpicIds(facts))))
        .all()
        .map(({ id, trackId }) => [id, trackId]),
    );
    const deciding = [...decidingEpics(facts, (id) => tracks.has(id)).values()].flat();
    return [...new Set(deciding.map((id) => tracks.get(id)!))];
  }

  appendGateAttemptInTransaction({
    projectId,
    requestId,
    attemptId,
    recipientIds,
  }: GateAttempt): void {
    this.txRunner.assertActiveOwnership();
    for (const agentId of new Set(recipientIds)) {
      this.delivery({ projectId, requestId, attemptId, agentId }, 'pending');
    }
  }

  appendGateDeliveryInTransaction({
    projectId,
    requestId,
    attemptId,
    agentId,
    outcome,
  }: GateDelivery): void {
    this.txRunner.assertActiveOwnership();
    this.delivery({ projectId, requestId, attemptId, agentId }, outcome);
  }

  private delivery(
    { projectId, requestId, attemptId, agentId }: Omit<GateDelivery, 'outcome'>,
    outcome: GateDelivery['outcome'] | 'pending',
  ) {
    const existing = this.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.projectId, projectId),
          eq(events.requestId, requestId),
          eq(events.fact, 'delivery'),
          eq(events.agentId, agentId),
          eq(events.attemptId, attemptId),
          eq(events.outcome, outcome),
        ),
      )
      .get();
    if (!existing)
      this.insert({ projectId, requestId, attemptId, agentId, outcome, fact: 'delivery' });
  }

  appendGateReplyInTransaction({
    projectId,
    requestId,
    agentId,
    sessionId,
    decision,
  }: GateReply): GateEvent {
    this.txRunner.assertActiveOwnership();
    const reply = this.insert({
      projectId,
      requestId,
      agentId,
      sessionId,
      decision,
      fact: 'reply',
    });
    this.recordReview(reply, { kind: 'review_request', code: 'decided', reason: decision });
    return reply;
  }

  appendGateFindingInTransaction(finding: GateFinding): void {
    this.txRunner.assertActiveOwnership();
    this.insert({ ...finding, fact: 'finding' });
  }

  private insert(
    row: Omit<typeof events.$inferInsert, 'id' | 'recordedAt'> & { id?: string },
  ): GateEvent {
    const { id = randomUUID(), projectId, agentId, sessionId, fact } = row;
    const enrich = <T>(lookup: () => T): T | null => {
      try {
        return lookup();
      } catch {
        this.logger.warn({ eventId: id, fact });
        return null;
      }
    };
    const snapshot = agentId
      ? enrich(() =>
          this.db
            .select({
              agentName: agents.name,
              agentRole: agentProfiles.familySlug,
              trackId: agents.trackId,
            })
            .from(agents)
            .leftJoin(agentProfiles, eq(agents.profileId, agentProfiles.id))
            .where(and(eq(agents.projectId, projectId), eq(agents.id, agentId)))
            .get(),
        )
      : null;
    const runId = sessionId
      ? enrich(() => this.sessionUsage.openRunIdSync(sessionId, projectId))
      : null;
    return this.db
      .insert(events)
      .values({ ...row, id, recordedAt: new Date().toISOString(), ...snapshot, runId })
      .returning()
      .get();
  }

  getGateRequestByRef(projectId: string, ref: string) {
    return this.db
      .select()
      .from(events)
      .where(and(eq(events.projectId, projectId), eq(events.fact, 'request'), eq(events.ref, ref)))
      .get();
  }

  listGateEventsByRequest(projectId: string, requestId: string) {
    return this.history(projectId, eq(events.requestId, requestId));
  }

  listGateEventsByEpic(projectId: string, epicId: string) {
    return this.coverage(projectId, eq(events.epicId, epicId));
  }

  listGateEventsByPhase(projectId: string, phaseRootId: string) {
    return this.coverage(projectId, eq(events.phaseRootId, phaseRootId));
  }

  firstGateEventAt(projectId: string) {
    return (
      this.db
        .select({ at: events.recordedAt })
        .from(events)
        .where(eq(events.projectId, projectId))
        .orderBy(events.recordedAt)
        .limit(1)
        .get()?.at ?? null
    );
  }

  listGateEvents(projectId: string) {
    return this.history(projectId);
  }

  /** All facts of each request that names a matching epic or phase. */
  private coverage(projectId: string, match: SQL) {
    const requests = this.db
      .select({ requestId: events.requestId })
      .from(events)
      .where(and(eq(events.projectId, projectId), eq(events.fact, 'request_epic'), match));
    return this.history(projectId, inArray(events.requestId, requests));
  }

  private history(projectId: string, filter?: SQL) {
    return this.db
      .select()
      .from(events)
      .where(and(eq(events.projectId, projectId), filter))
      .orderBy(events.recordedAt, events.id)
      .all();
  }
}
