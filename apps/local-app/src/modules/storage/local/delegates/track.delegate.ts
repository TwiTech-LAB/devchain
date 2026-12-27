import { randomUUID } from 'node:crypto';
import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import { agents, epics, reviews, sessions, teams, tracks, worktrees } from '../../db/schema';
import type { TrackStorage } from '../../interfaces/storage.interface';
import type {
  ActivateTrack,
  CreateTrack,
  Track,
  TrackForkCheckout,
  TrackForkRequest,
  TrackForkState,
  UpdateTrack,
} from '../../models/domain.models';
import { closeAndDetachTrackReviews } from '../helpers/track-reviews';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const publicTrack = {
  id: tracks.id,
  projectId: tracks.projectId,
  name: tracks.name,
  slug: tracks.slug,
  branch: tracks.branch,
  baseBranch: tracks.baseBranch,
  baseSha: tracks.baseSha,
  status: tracks.status,
  ownerAgentId: tracks.ownerAgentId,
  createdAt: tracks.createdAt,
  updatedAt: tracks.updatedAt,
} satisfies Pick<typeof tracks, keyof Track>;

export class TrackStorageDelegate extends BaseStorageDelegate implements TrackStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async createTrack(data: CreateTrack): Promise<Track> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.insertTrack(data));
  }

  async reserveTrackFork(
    request: TrackForkRequest,
    checkout: TrackForkCheckout,
  ): Promise<TrackForkState> {
    return this.txRunner.runImmediateQueuedOrJoin(() => {
      const existing = this.lookupFork(request);
      if (existing) return existing;
      const track = this.insertTrack(
        {
          ...checkout,
          projectId: request.projectId,
          name: request.name.trim(),
          status: 'creating',
        },
        request,
      );
      return { track, copiedAgentId: null, childSessionId: null };
    });
  }

  private insertTrack(data: CreateTrack, request?: TrackForkRequest): Track {
    const now = new Date().toISOString();
    return this.db
      .insert(tracks)
      .values({
        ...data,
        id: data.id ?? randomUUID(),
        ownerAgentId: null,
        forkRequestId: request?.requestId,
        forkSourceSessionId: request?.sourceSessionId,
        forkSourceAgentId: request?.expectedAgentId,
        forkRequestedName: request?.name,
        forkRequestedBaseBranch: request?.baseBranch,
        createdAt: now,
        updatedAt: now,
      })
      .returning(publicTrack)
      .get();
  }

  async findTrackFork(request: TrackForkRequest): Promise<TrackForkState | null> {
    return this.lookupFork(request);
  }

  private lookupFork(request: TrackForkRequest): TrackForkState | null {
    const row = this.db
      .select({
        track: publicTrack,
        sourceSessionId: tracks.forkSourceSessionId,
        sourceAgentId: tracks.forkSourceAgentId,
        name: tracks.forkRequestedName,
        baseBranch: tracks.forkRequestedBaseBranch,
        copiedAgentId: tracks.forkCopiedAgentId,
        childSessionId: tracks.forkChildSessionId,
      })
      .from(tracks)
      .where(
        and(eq(tracks.projectId, request.projectId), eq(tracks.forkRequestId, request.requestId)),
      )
      .get();
    if (!row) return null;
    if (
      row.sourceSessionId !== request.sourceSessionId ||
      row.sourceAgentId !== request.expectedAgentId ||
      row.name !== request.name ||
      row.baseBranch !== (request.baseBranch ?? null)
    ) {
      throw new ConflictError('The track fork request ID was already used with different inputs.');
    }
    const { track, copiedAgentId, childSessionId } = row;
    return { track, copiedAgentId, childSessionId };
  }

  async isForkTrack(id: string): Promise<boolean> {
    const row = this.db
      .select({ requestId: tracks.forkRequestId })
      .from(tracks)
      .where(eq(tracks.id, id))
      .get();
    if (!row) throw new NotFoundError('Track', id);
    return row.requestId !== null;
  }

  async getTrack(id: string): Promise<Track> {
    const row = this.db.select(publicTrack).from(tracks).where(eq(tracks.id, id)).get();
    if (!row) throw new NotFoundError('Track', id);
    return row;
  }

  async getTrackBySlug(projectId: string, slug: string): Promise<Track | null> {
    return (
      this.db
        .select(publicTrack)
        .from(tracks)
        .where(and(eq(tracks.projectId, projectId), sql`${tracks.slug} = ${slug} COLLATE NOCASE`))
        .get() ?? null
    );
  }

  async listTracks(projectId: string): Promise<Track[]> {
    return this.listTracksSync(projectId);
  }

  listTracksSync(projectId: string): Track[] {
    return this.db
      .select(publicTrack)
      .from(tracks)
      .where(eq(tracks.projectId, projectId))
      .orderBy(asc(tracks.slug))
      .all();
  }

  async updateTrack(id: string, data: UpdateTrack): Promise<Track> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.updateTrackInTransaction(id, data));
  }

  updateTrackInTransaction(id: string, data: UpdateTrack): Track {
    return this.writeTrack(id, data);
  }

  private writeTrack(
    id: string,
    data: UpdateTrack,
    agentCopies?: ActivateTrack['agentCopies'],
  ): Track {
    this.txRunner.assertActiveOwnership();
    const current = this.db.select().from(tracks).where(eq(tracks.id, id)).get();
    if (!current) throw new NotFoundError('Track', id);
    const belongsToTrack = (agentId: string) =>
      this.db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.trackId, id),
            eq(agents.projectId, current.projectId),
          ),
        )
        .get();
    if (data.ownerAgentId != null && !belongsToTrack(data.ownerAgentId)) {
      throw new ValidationError('Track owner must belong to the track.');
    }
    let forkCopiedAgentId: string | undefined;
    if (agentCopies && current.forkRequestId !== null) {
      const copy = current.forkSourceAgentId && agentCopies.get(current.forkSourceAgentId);
      if (
        current.forkCopiedAgentId !== null ||
        !copy ||
        (copy.id !== data.ownerAgentId && !belongsToTrack(copy.id))
      ) {
        throw new ConflictError('The track fork cannot be activated with this agent copy.');
      }
      forkCopiedAgentId = copy.id;
    }
    const written = this.db
      .update(tracks)
      .set({ ...data, forkCopiedAgentId, updatedAt: new Date().toISOString() })
      .where(eq(tracks.id, id))
      .returning(publicTrack)
      .get();
    if (written.ownerAgentId !== current.ownerAgentId) {
      this.recordChange(current.projectId, {
        kind: 'owner',
        code: 'changed',
        ref: id,
        trackId: id,
        changes: { owner: { before: current.ownerAgentId, after: written.ownerAgentId } },
      });
    }
    return written;
  }

  activateTrackInTransaction(id: string, data: ActivateTrack): Track {
    this.txRunner.assertActiveOwnership();
    const { disabledAgentIds, agentCopies, ...checkout } = data;
    const activated = this.writeTrack(id, { ...checkout, status: 'active' }, agentCopies);
    if (disabledAgentIds.length > 0) {
      const { changes } = this.db
        .update(agents)
        .set({ disabled: true, updatedAt: activated.updatedAt })
        .where(
          and(
            eq(agents.projectId, activated.projectId),
            eq(agents.trackId, id),
            inArray(agents.id, disabledAgentIds),
          ),
        )
        .run();
      if (changes !== disabledAgentIds.length) {
        throw new ValidationError('The disabled agent copies must belong to the track.');
      }
    }
    return activated;
  }

  bindTrackForkChildInTransaction(id: string, childSessionId: string): void {
    this.txRunner.assertActiveOwnership();
    const child = this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(agents, eq(agents.id, sessions.agentId))
      .where(
        and(
          eq(sessions.id, childSessionId),
          eq(sessions.kind, 'session'),
          eq(sessions.parentSessionId, tracks.forkSourceSessionId),
          eq(agents.id, tracks.forkCopiedAgentId),
          eq(agents.trackId, tracks.id),
          eq(agents.projectId, tracks.projectId),
        ),
      );
    const { changes } = this.db
      .update(tracks)
      .set({ forkChildSessionId: childSessionId, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(tracks.id, id),
          eq(tracks.status, 'active'),
          isNotNull(tracks.forkRequestId),
          isNull(tracks.forkChildSessionId),
          exists(child),
        ),
      )
      .run();
    if (changes !== 1)
      throw new ConflictError('The child session cannot be bound to this track fork.');
  }

  async listTrackSessions(trackId: string | null, agentId: string): Promise<Array<{ id: string }>> {
    return this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(agents, eq(agents.id, sessions.agentId))
      .where(
        and(
          trackId === null ? isNull(agents.trackId) : eq(agents.trackId, trackId),
          eq(agents.id, agentId),
          or(eq(sessions.status, 'running'), isNotNull(sessions.tmuxSessionId)),
        ),
      )
      .all();
  }

  deleteTrackStackInTransaction(id: string): void {
    this.txRunner.assertActiveOwnership();
    const track = this.db.select().from(tracks).where(eq(tracks.id, id)).get();
    if (!track) throw new NotFoundError('Track', id);
    if (track.status !== 'removing')
      throw new ConflictError('Only a removing track can be deleted.');
    const { projectId } = track;
    const agentScope = and(eq(agents.projectId, projectId), eq(agents.trackId, id));
    const trackAgents = this.db.select({ id: agents.id }).from(agents).where(agentScope);
    const sessionScope = inArray(sessions.agentId, trackAgents);
    if (
      this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(sessionScope, eq(sessions.status, 'running')))
        .get()
    ) {
      throw new ConflictError('The track still has a running session.');
    }

    const sessionIds = this.db.select({ id: sessions.id }).from(sessions).where(sessionScope).all();
    this.sessionUsage.sealSessionsSync(sessionIds.map((row) => row.id));
    this.db.delete(sessions).where(sessionScope).run();
    const movedEpics = this.db
      .update(epics)
      .set({
        trackId: sql`case when ${epics.trackId} = ${id} then null else ${epics.trackId} end`,
        agentId: sql`case when ${inArray(epics.agentId, trackAgents)} then null else ${epics.agentId} end`,
        version: sql`${epics.version} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(epics.projectId, projectId),
          or(eq(epics.trackId, id), inArray(epics.agentId, trackAgents)),
        ),
      )
      .run();
    this.db
      .delete(teams)
      .where(and(eq(teams.trackId, id), eq(teams.projectId, projectId)))
      .run();
    const removedAgents = this.db.delete(agents).where(agentScope).run();
    this.db
      .delete(worktrees)
      .where(and(eq(worktrees.trackId, id), eq(worktrees.projectId, projectId)))
      .run();
    const openReviews = this.db
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.trackId, id), ne(reviews.status, 'closed')))
      .all();
    this.deleteTrackInTransaction(id);
    this.recordChange(projectId, {
      kind: 'track',
      code: 'board_and_roster_invalidated',
      ref: id,
      // The epics of the track are in Main now.
      trackId: null,
      counters: {
        epics: movedEpics.changes,
        agents: removedAgents.changes,
        reviews: openReviews.length,
      },
    });
  }

  async deleteTrack(id: string): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() => this.deleteTrackInTransaction(id));
  }

  private deleteTrackInTransaction(id: string): void {
    closeAndDetachTrackReviews(this.rawClient, [id]);
    const result = this.db.delete(tracks).where(eq(tracks.id, id)).run();
    if (result.changes === 0) throw new NotFoundError('Track', id);
  }
}
