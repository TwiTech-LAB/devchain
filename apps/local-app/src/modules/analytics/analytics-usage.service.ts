import { Injectable } from '@nestjs/common';
import { EpicTimeStore } from '../epic-time/services/epic-time.store';
import { PricingService } from '../session-reader/services/pricing.service';
import { estimateUsageCost } from '../session-reader/services/usage-estimate';
import { isInTrackScope } from '../storage/models/track-scope';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import type { RunLink } from '../storage/sessions/session-usage.store';
import { liveEpicIds, phaseEpics, sumAgentTime, type PhaseEpics } from './agent-time';
import { AnalyticsService, isoRange } from './analytics.service';
import type { DetailQuery, OverviewQuery } from './analytics.service';
import { pageRows, type PageQuery } from './paging';
import { placeUsage } from './placement';
import { phaseSpend, spendPeriod, summarizeSpend } from './spend';
import { usageGroup } from './usage-groups';
import {
  estimateCoverage,
  groupTotals,
  modelTotals,
  roleTotals,
  runEstimate,
  runTotals,
  type PricedModel,
} from './usage-summary';

type Run = ReturnType<SessionUsageStore['analyticsRuns']>[number];
type UsageQuery = OverviewQuery & PageQuery;

@Injectable()
export class AnalyticsUsageService {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly store: SessionUsageStore,
    private readonly epicTime: EpicTimeStore,
    private readonly pricing: PricingService,
  ) {}

  private pricedModels(runs: readonly Pick<Run, 'runId' | 'providerName'>[]) {
    const providers = new Map(runs.map((r) => [r.runId, r.providerName]));
    const modelsByRun = new Map<string, PricedModel[]>();
    for (const { runId, ...model } of this.store.modelRowsSync(runs.map((r) => r.runId))) {
      const models = modelsByRun.get(runId) ?? [];
      const estimate = estimateUsageCost(providers.get(runId) ?? null, model, this.pricing);
      models.push({ ...model, estimate });
      modelsByRun.set(runId, models);
    }
    return modelsByRun;
  }

  private items(runs: Run[], links: RunLink[]) {
    const phases = new Map(links.map((l) => [l.runId, l.phaseIds]));
    const modelsByRun = this.pricedModels(runs);
    return runs.map((run) => {
      const models = modelsByRun.get(run.runId) ?? [];
      return {
        ...run,
        models,
        estimate: runEstimate({ captureState: run.captureState, models }),
        linkedRootIds: phases.get(run.runId) ?? [],
      };
    });
  }

  /** Every run of the project, and its usage placed on phases and days. */
  private placeProject(projectId: string) {
    const rows = this.store.listPlacementRuns(projectId);
    const models = this.pricedModels(rows);
    const runs = rows.map((run) => ({ ...run, models: models.get(run.runId) ?? [] }));
    const links = this.store.listRunLinks(projectId, { runIds: runs.map((run) => run.runId) });
    return { runs, placed: placeUsage(runs, links, this.store.listRunTimes(projectId)) };
  }

  async getSpend(query: OverviewQuery) {
    const { projectId } = query;
    const track = await this.analytics.resolveScope(query);
    const period = spendPeriod(query, Date.now());
    const { epics, coverage, taskMeasuresAvailable } = await this.analytics.spendEpics(
      query,
      period,
    );
    const { runs, placed } = this.placeProject(projectId);
    const phaseIds = new Set(placed.flatMap(({ phaseId }) => phaseId ?? []));
    const visible =
      track === 'all'
        ? phaseIds
        : await this.analytics.phaseIdsInScope(projectId, [...phaseIds], track);
    const scoped = placed.filter(({ phaseId, run }) =>
      phaseId === null
        ? track === 'all' || isInTrackScope(run.trackId, track)
        : visible.has(phaseId),
    );
    const { pricedRuns, ...spend } = summarizeSpend(
      scoped,
      epics,
      runs,
      period,
      coverage.collectedSince,
    );
    return {
      coverage,
      taskMeasuresAvailable,
      prices: { snapshotDate: this.pricing.getSnapshotDate(), ...estimateCoverage(pricedRuns) },
      ...spend,
    };
  }

  private agentTime(projectId: string, phases: PhaseEpics[]) {
    return sumAgentTime(phases, this.epicTime.sumSettledDurations(projectId, liveEpicIds(phases)));
  }

  async getUsage(query: UsageQuery) {
    const { projectId } = query;
    const track = await this.analytics.resolveScope(query);
    const selected = this.store.analyticsRuns(projectId, {
      track,
      ...isoRange(query, Date.now()),
    });
    const items = this.items(
      selected,
      this.store.listRunLinks(projectId, { runIds: selected.map((r) => r.runId) }),
    );
    const groups = groupTotals(items);
    const runs = {
      total: items.length,
      complete: 0,
      partial: 0,
      unavailable: 0,
      inProgress: 0,
      notLinked: groups.none.runCount,
    };
    const codes = new Map<string, number>();
    for (const item of items) {
      const state = item.captureState;
      if (state === 'open' || state === 'final_pending') runs.inProgress++;
      else runs[state]++;
      for (const code of new Set(item.limitations)) codes.set(code, (codes.get(code) ?? 0) + 1);
    }
    const limitations = [...codes]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, runCount]) => ({ code, runCount }));
    const started = await this.analytics.startedPhases(query);
    const page = pageRows(items, (run) => [run.startedAt, run.runId], query);
    return {
      collectedSince: this.store.earliestRunAt(projectId),
      runs,
      groups,
      byRole: roleTotals(items),
      estimate: { snapshotDate: this.pricing.getSnapshotDate(), ...estimateCoverage(items) },
      agentTime: this.agentTime(
        projectId,
        started.map(({ summary, rows, live }) => phaseEpics(summary, rows, (id) => live.has(id))),
      ),
      models: modelTotals(items),
      limitations,
      items: page.items,
      nextCursor: page.nextCursor,
      setKey: page.setKey,
      total: items.length,
    };
  }

  async getWorkUsage(query: DetailQuery) {
    const { projectId, epicId } = query;
    const { root, summary, rows, live } = await this.analytics.phaseHistory(query);
    const links = this.store.listRunLinks(projectId, { phaseId: epicId });
    const selected = this.store.analyticsRuns(projectId, { runIds: links.map((l) => l.runId) });
    const items = this.items(selected, links);
    const phaseOnly = items.filter((item) => usageGroup(item.linkedRootIds) === 'phase');
    const shared = items
      .filter((item) => usageGroup(item.linkedRootIds) === 'shared')
      .map((item) => ({
        ...item,
        otherRootIds: item.linkedRootIds.filter((id) => id !== epicId),
      }));
    // A run stays shared even if none of its other phases has history to open.
    const openable = await this.analytics.openablePhaseIds(projectId, [
      ...new Set(shared.flatMap((run) => run.otherRootIds)),
    ]);
    // A reviewed phase can be live and have no history row of its own.
    const isLive = (id: string) => live.has(id) || (id === epicId && root.title !== null);
    return {
      accepted: this.analytics.phaseAcceptance(query),
      estimate: {
        snapshotDate: this.pricing.getSnapshotDate(),
        phaseOnly: runTotals(phaseOnly),
        shared: runTotals(shared),
      },
      agentTime: this.agentTime(projectId, [phaseEpics(summary, rows, isLive)]),
      placed: phaseSpend(
        this.placeProject(projectId).placed.filter((row) => row.phaseId === epicId),
      ),
      phaseOnly,
      totals: modelTotals(phaseOnly),
      shared: shared.map((run) => ({
        ...run,
        otherPhaseIds: run.otherRootIds.filter((id) => openable.has(id)),
      })),
    };
  }
}
