import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError, ValidationError } from '../../common/errors/error-types';
import {
  STORAGE_SERVICE,
  type GateEventStorage,
  type EpicStorage,
  type ProjectStorage,
  type TrackStorage,
  type WorkEventStorage,
} from '../storage/interfaces/storage.interface';
import { trackScopeFromQuery } from '../storage/models/track-query';
import { isInTrackScope, type TrackScope } from '../storage/models/track-scope';
import { coveredPhaseIds, linkedEpicIds } from '../review-gates/gate-state';
import type { GateEvent } from '../storage/models/gate-event';
import type { WorkEvent, WorkRoot, WorkHistoryRow } from '../storage/models/work-event';
import { AnalyticsTracking } from './analytics-tracking';
import { settledValue } from './agent-time';
import { bucketCohort, summarizeCohort } from './cohort';
import { gateHistory, phaseAcceptance, phaseReviews, summarizeGates } from './gates';
import { openReviewPage, openReviews } from './open-reviews';
import { pageRows, type PageQuery } from './paging';
import { buildTimeline, standingCompletion, summarizeRoot, type PhaseSummary } from './root';
import { inPeriod, type SpendPeriod } from './spend';
import { roleMeaning, statusMeaning, taskMeasuresAvailable } from './workflow';

export const workFilters = [
  'work_started',
  'with_remediation',
  'follow_ups',
  'remediation_none',
  'remediation_one',
  'reopened_tasks',
  'returned_tasks',
  'unclassified',
] as const;
type WorkFilter = (typeof workFilters)[number];
interface ScopeQuery {
  projectId: string;
  track?: string;
}
export interface OverviewQuery extends ScopeQuery {
  from?: string;
  to?: string;
}
export interface WorkQuery extends OverviewQuery, PageQuery {
  filter?: WorkFilter;
  state?: string;
  q?: string;
}
export interface DetailQuery extends ScopeQuery {
  epicId: string;
}

function inScope(root: WorkRoot, scope: TrackScope) {
  return scope === 'all' || (!root.removedTrack && isInTrackScope(root.trackId, scope));
}

function removalTotals(rows: readonly WorkEvent[]) {
  const totals = new Map<string, number | null>();
  for (const row of rows) {
    if (row.fact !== 'epic_deleted') continue;
    const previous = totals.get(row.rootEpicId);
    const value = settledValue(row.detailJson);
    totals.set(
      row.rootEpicId,
      previous === null || value === null ? null : (previous ?? 0) + value,
    );
  }
  return (rootId: string) => {
    const settledTimeMs = totals.get(rootId) ?? null;
    return { settledTimeMs, settledTimeMissing: settledTimeMs === null };
  };
}

/** The ISO bounds of an analytics range: no `from` means all time, no `to` means `now`. */
export function isoRange(range: { from?: string; to?: string }, now: number) {
  return {
    from: range.from ? new Date(range.from).toISOString() : undefined,
    to: new Date(range.to ?? now).toISOString(),
  };
}

function workItem<T extends PhaseSummary>(root: WorkRoot, summary: T) {
  // Work that a remediation fixes was delivered, so it is a phase also when nobody set its kind.
  const kind = root.kind ?? (summary.remediationCount ? 'phase' : null);
  return {
    rootId: summary.rootId,
    createdAt: summary.createdAt as T['createdAt'],
    deleted: summary.deleted,
    state: summary.state,
    elapsedMs: summary.elapsedMs as T['elapsedMs'],
    taskCount: summary.taskCount,
    remediationCount: summary.remediationCount,
    followUpCount: summary.followUpCount,
    reopenedCount: summary.reopenedCount,
    returnedCount: summary.returnedCount,
    statusLabel: root.statusLabel ?? summary.statusLabel,
    statusMeaning:
      root.statusLabel !== null ? statusMeaning(root.statusLabel) : summary.statusMeaning,
    kind,
    unclassified: kind === null,
    title: root.title,
    trackId: root.trackId,
    removedTrack: root.removedTrack,
  };
}
type WorkItem = ReturnType<typeof workItem>;
/** A root with no kind is in the cohort but in no measure. */
const started = <T extends { item: WorkItem }>(entries: readonly T[]) =>
  entries.filter((entry) => !entry.item.unclassified);
function matches(row: WorkItem, filter?: WorkFilter) {
  if (!filter) return true;
  if (filter === 'unclassified') return row.unclassified;
  if (row.unclassified) return false;
  switch (filter) {
    case 'work_started':
      return true;
    case 'with_remediation':
      return row.remediationCount > 0;
    case 'follow_ups':
      return row.followUpCount > 0;
    case 'remediation_none':
      return row.remediationCount === 0;
    case 'remediation_one':
      return row.remediationCount === 1;
    case 'reopened_tasks':
      return row.reopenedCount > 0;
    case 'returned_tasks':
      return row.returnedCount > 0;
  }
}

/** `phaseId` keeps its own rows, even when its latest row has another root. */
function groupHistory(history: WorkHistoryRow[], phaseId?: string) {
  const creations = new Map<string, WorkEvent>();
  const sources = new Map<string, string>();
  const live = new Map<string, { title: string; statusLabel: string | null }>();
  const owners = new Map<string, string>();
  for (const { event, title, statusLabel } of history) {
    if (event.epicId === event.rootEpicId && event.fact === 'epic_created') {
      creations.set(event.epicId, event);
      if (event.remediatesEpicId) sources.set(event.epicId, event.remediatesEpicId);
    }
    if (title !== null) live.set(event.epicId, { title, statusLabel });
    owners.set(event.epicId, event.epicId === phaseId ? phaseId : event.rootEpicId);
  }
  const groups = new Map<string, WorkEvent[]>();
  for (const { event } of history) {
    // Each epic counts under the root of its latest row, with all of its rows. The rows given to
    // the derivation carry that root; stored rows keep the root of each action for run links.
    const owner = owners.get(event.epicId)!;
    const id = sources.get(owner) ?? owner;
    const rows = groups.get(id) ?? [];
    rows.push(owner === event.rootEpicId ? event : { ...event, rootEpicId: owner });
    groups.set(id, rows);
  }
  function forRoot(id: string, now: number) {
    const created = creations.get(id);
    if (!created) throw new NotFoundError('Epic', id);
    const rows = groups.get(id) ?? [];
    return { rows, summary: summarizeRoot(created, rows, now, live) };
  }
  function forPhase(id: string, now: number) {
    const rows = groups.get(id) ?? [];
    return { rows, summary: summarizeRoot(creations.get(id) ?? { epicId: id }, rows, now, live) };
  }
  return { forRoot, forPhase, live };
}

@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: GateEventStorage &
      WorkEventStorage &
      ProjectStorage &
      TrackStorage &
      EpicStorage,
    private readonly tracking: AnalyticsTracking,
  ) {}

  async resolveScope(query: ScopeQuery) {
    const { projectId } = query;
    await this.storage.getProject(projectId);
    const scope = trackScopeFromQuery(query.track);
    if (
      typeof scope === 'object' &&
      !(await this.storage.listTracks(projectId)).some((t) => t.id === scope.trackId)
    )
      throw new ValidationError('Track does not belong to this project.');
    return scope;
  }

  private async scopedRoots(
    query: ScopeQuery,
    range: { from?: string; to?: string; epicIds?: readonly string[] },
  ) {
    const { projectId } = query;
    const scope = await this.resolveScope(query);
    const roots = await this.storage.listWorkRoots(projectId, range);
    return roots.filter((r) => inScope(r, scope));
  }

  private async cohort(query: ScopeQuery, range: { from?: string; to: string }, now = Date.now()) {
    // A root that is Backlog now is in no measure and not Unclassified. Its history still opens.
    const roots = (await this.scopedRoots(query, range)).filter((root) => root.kind !== 'backlog');
    const { forRoot, live } = groupHistory(
      await this.storage.listWorkHistory(
        query.projectId,
        roots.map((r) => r.epicId),
      ),
    );
    const entries = roots.map((root) => {
      const { summary, rows } = forRoot(root.epicId, now);
      return { summary, rows, live, item: workItem(root, summary) };
    });
    return entries;
  }

  /** The phases of the "Work started" measure, each with its history. */
  async startedPhases(query: OverviewQuery) {
    return started(await this.cohort(query, isoRange(query, Date.now())));
  }

  private async workCoverage(projectId: string, unclassified: number) {
    const coverageGroups = await this.storage.getWorkCoverage(projectId);
    const coverage = {
      collectedSince: this.tracking.startedAt,
      rowCount: 0,
      unclassified,
      unknownRoles: 0,
      missingActorDetails: 0,
    };
    for (const group of coverageGroups) {
      if (group.earliest < coverage.collectedSince) coverage.collectedSince = group.earliest;
      coverage.rowCount += group.count;
      coverage.missingActorDetails += group.missingActorDetails;
      if (group.actorRole !== null && roleMeaning(group.actorRole) === 'other')
        coverage.unknownRoles += group.count;
    }
    return { coverage, taskMeasuresAvailable: taskMeasuresAvailable(coverageGroups) };
  }

  async getOverview(query: OverviewQuery) {
    const now = Date.now();
    const entries = await this.cohort(query, isoRange(query, now), now);
    const roots = started(entries).map((e) => e.summary);
    const { coverage, taskMeasuresAvailable } = await this.workCoverage(
      query.projectId,
      entries.length - roots.length,
    );
    return {
      coverage,
      measures: summarizeCohort(roots, taskMeasuresAvailable, now),
      chart: bucketCohort(
        roots,
        Date.parse(query.from ?? coverage.collectedSince),
        query.to ? Date.parse(query.to) : undefined,
        now,
      ),
    };
  }

  /** The epics created or finished in the period, each with its whole history. */
  async spendEpics(query: ScopeQuery, period: SpendPeriod) {
    const { projectId } = query;
    // An epic created before the period can finish in it.
    const cohort = await this.cohort(query, { to: period.to });
    const epics = cohort.flatMap(({ item, summary, rows }) => {
      const completedAt = standingCompletion(rows, item.rootId)?.occurredAt;
      const finishedAt = completedAt && completedAt < period.to ? completedAt : null;
      if (!inPeriod(item.createdAt, period) && !(finishedAt && inPeriod(finishedAt, period)))
        return [];
      return [{ item, finishedAt, tasks: summary.tasks, rows }];
    });
    const history = gateHistory(
      this.storage.listGateEvents(projectId),
      [],
      new Set(epics.map((epic) => epic.item.rootId)),
    );
    const rounds = new Map(history.phases.map((phase) => [phase.phaseId, phase.rounds.length]));
    return {
      ...(await this.workCoverage(
        projectId,
        epics.filter((epic) => epic.item.unclassified).length,
      )),
      epics: epics.map((epic) => ({ ...epic, reviewRounds: rounds.get(epic.item.rootId) ?? 0 })),
    };
  }

  /** Which of these phases are in the scope now. A phase with no live epic and no row is in none. */
  async phaseIdsInScope(projectId: string, phaseIds: readonly string[], scope: TrackScope) {
    const phases = await this.storage.listGatePhases(projectId, phaseIds);
    return new Set(phases.filter((phase) => inScope(phase, scope)).map((phase) => phase.epicId));
  }

  async listWork(query: WorkQuery) {
    const entries = await this.cohort(query, isoRange(query, Date.now()));
    const search = query.q?.trim().toLowerCase();
    const rows = entries
      .map((e) => e.item)
      .filter(
        (row) =>
          matches(row, query.filter) &&
          (!query.state ||
            row.statusMeaning === query.state ||
            row.state === query.state ||
            row.statusLabel?.toLowerCase() === query.state.toLowerCase()) &&
          (!search ||
            row.title?.toLowerCase().includes(search) ||
            row.rootId.toLowerCase().startsWith(search)),
      );
    const page = pageRows(rows, (row) => [row.createdAt, row.rootId], query);
    return { ...page, total: rows.length };
  }

  /** The phase of the query. It fails when the phase has no history to open in this scope. */
  private async openPhase(query: DetailQuery): Promise<WorkRoot> {
    const [eligible] = await this.scopedRoots(query, { epicIds: [query.epicId] });
    const root = eligible ?? (await this.reviewedPhase(query));
    if (!root) throw new NotFoundError('Epic', query.epicId);
    return root;
  }

  /** Which of these phases `openPhase` finds in all tracks. */
  async openablePhaseIds(projectId: string, epicIds: readonly string[]): Promise<Set<string>> {
    if (!epicIds.length) return new Set();
    const roots = await this.storage.listWorkRoots(projectId, { epicIds });
    const found = new Set(roots.map((root) => root.epicId));
    for (const epicId of epicIds) {
      if (!found.has(epicId) && (await this.reviewedPhase({ projectId, epicId, track: 'all' })))
        found.add(epicId);
    }
    return found;
  }

  async phaseHistory(query: DetailQuery) {
    const { projectId, epicId } = query;
    const root = await this.openPhase(query);
    const { forPhase, live } = groupHistory(
      await this.storage.listWorkHistory(projectId, [epicId]),
      epicId,
    );
    const now = Date.now();
    const { rows, summary } = forPhase(epicId, now);
    return { root, live, rows, summary, now };
  }

  private async gatePhases(projectId: string, facts: readonly GateEvent[], scope: TrackScope) {
    const phases = await this.storage.listGatePhases(projectId, [...coveredPhaseIds(facts)]);
    return phases.filter((phase) => inScope(phase, scope));
  }

  private async reviewedPhase(query: DetailQuery) {
    const { projectId, epicId } = query;
    const facts = this.storage.listGateEventsByPhase(projectId, epicId);
    const phases = await this.gatePhases(projectId, facts, trackScopeFromQuery(query.track));
    // A request that covers this phase can also cover others.
    return phases.find((phase) => phase.epicId === epicId);
  }

  /** The history of `phaseIds`, with the remediations of each phase that shares a request. */
  private async reviewHistory(
    projectId: string,
    facts: readonly GateEvent[],
    phaseIds: readonly string[],
  ) {
    const work = await this.storage.listRemediationCreations(projectId, [
      ...coveredPhaseIds(facts),
    ]);
    return gateHistory(facts, work, new Set(phaseIds));
  }

  phaseAcceptance({ projectId, epicId }: DetailQuery) {
    return phaseAcceptance(this.storage.listGateEventsByPhase(projectId, epicId), epicId);
  }

  private gateCollectionStart(firstRecordedAt: string | null) {
    return firstRecordedAt && firstRecordedAt < this.tracking.gatesStartedAt
      ? firstRecordedAt
      : this.tracking.gatesStartedAt;
  }

  async getGates(query: OverviewQuery) {
    const { projectId } = query;
    const scope = await this.resolveScope(query);
    const facts = this.storage.listGateEvents(projectId);
    const firstRecordedAt = facts.at(0)?.recordedAt ?? null;
    const collectedSince = this.gateCollectionStart(firstRecordedAt);
    const phaseIds = (await this.gatePhases(projectId, facts, scope)).map((r) => r.epicId);
    const history = await this.reviewHistory(projectId, facts, phaseIds);
    return {
      collectedSince,
      firstRecordedAt,
      ...summarizeGates(history, isoRange(query, Date.now())),
    };
  }

  async listOpenReviews(query: ScopeQuery & Pick<PageQuery, 'limit' | 'cursor'>) {
    const { projectId } = query;
    const scope = await this.resolveScope(query);
    const facts = this.storage.listGateEvents(projectId);
    const epicTracks = new Map<string, string | null>();
    for (const [id, epic] of await this.storage.getEpicScopes(linkedEpicIds(facts))) {
      if (epic.projectId === projectId) epicTracks.set(id, epic.trackId);
    }
    return openReviewPage(openReviews(facts, { scope, epicTracks }), query);
  }

  async getWork(query: DetailQuery) {
    const { projectId, epicId } = query;
    const { root, live, rows, summary, now } = await this.phaseHistory(query);
    const settledTime = removalTotals(rows);
    const links = await this.storage.getRemediationStates(
      summary.remediations.filter((r) => !r.deleted).map((r) => r.epicId),
    );
    const remediations = summary.remediations.map((r) => ({
      ...r,
      title: live.get(r.epicId)?.title ?? null,
      linkState: links.get(r.epicId) ?? null,
      ...(r.deleted ? settledTime(r.epicId) : {}),
    }));
    const timeline = buildTimeline(rows, summary, now).map((item) =>
      item.type === 'remediation' ? { ...item, ...remediations[item.number - 1] } : item,
    );
    const facts = this.storage.listGateEventsByPhase(projectId, epicId);
    const review = phaseReviews(
      await this.reviewHistory(projectId, facts, [epicId]),
      epicId,
      rows,
      this.gateCollectionStart(this.storage.firstGateEventAt(projectId)),
    );
    return {
      reviews: review.reviews,
      header: workItem(root, summary),
      summary: {
        remediations,
        followUpCount: summary.followUpCount,
        elapsedMs: summary.elapsedMs,
        ...(summary.deleted ? settledTime(epicId) : {}),
      },
      timeline: [...timeline, ...review.timeline].sort((a, b) =>
        a.occurredAt.localeCompare(b.occurredAt),
      ),
      tasks: summary.tasks.map((t) => ({ ...t, title: live.get(t.taskId)?.title ?? null })),
      evidence: rows.map((row) => ({
        id: row.id,
        epicId: row.epicId,
        occurredAt: row.occurredAt,
        fact: row.fact,
        trackId: row.trackId,
        parentEpicId: row.parentEpicId,
        rootKind: row.rootKind,
        fromStatusLabel: row.fromStatusLabel,
        toStatusLabel: row.toStatusLabel,
        fromAgentId: row.fromAgentId,
        toAgentId: row.toAgentId,
        fromAgentName: row.fromAgentName,
        toAgentName: row.toAgentName,
        fromAgentRole: row.fromAgentRole,
        toAgentRole: row.toAgentRole,
        actorType: row.actorType,
        actorAgentId: row.actorAgentId,
        actorName: row.actorName,
        actorRole: row.actorRole,
        actorProvider: row.actorProvider,
        actorModel: row.actorModel,
      })),
    };
  }
}
