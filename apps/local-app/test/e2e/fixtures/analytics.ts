import type { Page } from '@playwright/test';
import type {
  AnalyticsGatesDto,
  AnalyticsReviewRequestDto,
  AnalyticsSpendDto,
  AnalyticsUsageDto,
  AnalyticsWorkDetailDto,
  AnalyticsWorkItemDto,
  AnalyticsWorkUsageDto,
} from '@/modules/analytics/analytics.dto';
import { installProjectPages } from './project-pages';

export const remoteId = 'aaaa0000-0000-4000-8000-000000000001';
const offlineId = 'aaaa0000-0000-4000-8000-000000000002';
export const trackId = 'bbbb0000-0000-4000-8000-000000000001';
/** The first Release phase. It is the one with reviews. */
export const rootId = 'cccc0000-0000-4000-8000-000000000001';
/** The first Main phase. */
export const mainRootId = 'cccc0001-0000-4000-8000-000000000001';
export const now = Date.parse('2026-04-30T12:00:00Z');
const ago = (days: number) => new Date(now - days * 86400000).toISOString();
export const projects = ['Control', 'Orchard', 'Harbor', 'Blank', 'Offline', 'Ledger'].map(
  (name, i) => ({
    name,
    id: 'p' + (i + 1),
    workspaceId: 'w1',
    rootPath: '/tmp/' + name,
  }),
);
const fixes = [1, 2, 3].map((number) => {
  const deleted = number === 2;
  const prefix = 'dddd000' + number + '-0000-4000-8000-00000000000';
  const epicId = prefix + 1;
  return {
    type: 'remediation' as const,
    occurredAt: ago(13 - number),
    number,
    epicId,
    deleted,
    title: deleted ? null : 'Correction ' + number,
    taskCount: 1,
    taskIds: [prefix + 2],
    linkState: deleted ? null : ('linked' as const),
    rowIds: ['proof-' + number],
    ...(deleted && { settledTimeMs: null, settledTimeMissing: true }),
  };
});

// The history of a phase holds the tasks of its live and removed remediations too.
const repairTask = ({ taskIds: [taskId], number, deleted }: (typeof fixes)[number]) => ({
  taskId,
  title: deleted ? null : 'Repair task ' + number,
});

function item(
  id: string,
  title: string,
  createdAt: string,
  remediationCount: number,
): AnalyticsWorkItemDto {
  return {
    rootId: id,
    title,
    trackId: null,
    removedTrack: false,
    createdAt,
    elapsedMs: 7200000,
    deleted: false,
    kind: 'phase',
    unclassified: false,
    state: 'open',
    statusLabel: 'In Progress',
    statusMeaning: 'active',
    taskCount: 1 + remediationCount,
    remediationCount,
    followUpCount: Math.max(0, remediationCount - 1),
    reopenedCount: 0,
    returnedCount: 0,
  };
}
// More roots than one page, newest first, on each of the last 30 days. A test can change its own
// copy between reads.
export function ledgerRoots() {
  return Array.from({ length: 60 }, (_, i) =>
    item(
      'eeee0000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      'Ledger Main ' + (i + 1),
      ago(0.2 + i * 0.49),
      i % 3,
    ),
  );
}
export type LedgerRoot = AnalyticsWorkItemDto;

function trackItems(name: string, branch: boolean, ledger: LedgerRoot[] = []) {
  if (name === 'Ledger') return branch ? [] : ledger;
  const counts =
    name === 'Blank' ? [] : name === 'Control' ? [0] : branch ? [3, 2, 2, 2, 0] : [1, 0, 0];
  if (name === 'Control' && branch) return [];
  return counts.map((remediationCount, i) => ({
    ...item(
      (branch ? rootId : mainRootId).slice(0, -1) + (i + 1),
      name + ' ' + (branch ? 'Build' : 'Main') + ' ' + (i + 1),
      ago(branch ? 14 : i === 2 ? 45 : 12),
      remediationCount,
    ),
    trackId: branch ? trackId : null,
    returnedCount: branch && i === 0 ? 1 : 0,
  }));
}
/** Every phase of a track scope, newest first. All tracks holds both tracks. */
function items(name: string, track: string | null, ledger: LedgerRoot[]) {
  return [
    ...(track === trackId ? [] : trackItems(name, false, ledger)),
    ...(track === trackId || track === 'all' ? trackItems(name, true) : []),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
// Pages after the time of the last item, as the server pages by its sort key. Lists that page have
// distinct times, newest first. setKey names the whole set, as on the server.
function pageOf<T>(
  rows: T[],
  time: (row: T) => string,
  id: (row: T) => string,
  params: URLSearchParams,
) {
  const cursor = params.get('cursor');
  const after = cursor ? rows.findIndex((row) => time(row) < cursor) : 0;
  const start = cursor ? (after < 0 ? rows.length : after) : Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? 50);
  const items = rows.slice(start, start + limit);
  const nextCursor = start + limit < rows.length ? time(items[items.length - 1]) : null;
  return { items, limit, offset: start, nextCursor, setKey: rows.map(id).join(',') };
}
type Item = LedgerRoot;
type Amount = AnalyticsSpendDto['total'];
type Cell = AnalyticsSpendDto['epics'][number]['cells'][number];
const amount = (usd: number): Amount => ({ usd, tokens: usd * 1000, incomplete: false });
const nothing = (): Amount => ({ usd: null, tokens: 0, incomplete: false });
const sum = (amounts: Amount[]): Amount =>
  amounts.some((a) => a.tokens)
    ? amount(amounts.reduce((usd, a) => usd + (a.usd ?? 0), 0))
    : nothing();

// Every epic used $35: planning $20 and review $5 through Claude, building $10 through Codex. A
// remediated epic spent $5 of it on corrections. The planning part is the exact one.
const cellsOf = (name: string): Cell[] => [
  { ...amount(20), role: 'planning', provider: 'claude', model: name + '-planner' },
  { ...amount(10), role: 'building', provider: 'codex', model: name + '-coder' },
  { ...amount(5), role: 'review', provider: 'claude', model: name + '-planner' },
];
const correctionsOf = (phase: Item) => (phase.remediationCount ? amount(5) : nothing());
const partsOf = (phase: Item) => ({
  original: amount(phase.remediationCount ? 30 : 35),
  corrections: correctionsOf(phase),
  exact: amount(20),
  estimated: amount(15),
});

// The last phase of each track list is open. The others finished at least 8 days ago, so the last
// 7 days hold nothing. Build 1 and Build 2 finished on the same day. A Ledger phase finished when
// it was created.
function finishedAt(name: string, phase: Item): string | null {
  if (name === 'Ledger') return phase.createdAt;
  const branch = phase.trackId !== null;
  const scope = trackItems(name, branch);
  const at = scope.findIndex((row) => row.rootId === phase.rootId);
  if (at === scope.length - 1) return null;
  return ago(branch ? [12, 12, 11, 10][at] : [9, 8][at]);
}

function spend(name: string, phases: Item[], from: string, to: string): AnalyticsSpendDto {
  const inPeriod = (at: string) => at >= from && at < to;
  const epics = phases.flatMap((phase) => {
    const done = finishedAt(name, phase);
    const finished = done && done < to ? done : null;
    if (!inPeriod(phase.createdAt) && !(finished && inPeriod(finished))) return [];
    return [
      {
        ...phase,
        ...(finished &&
          name !== 'Ledger' && {
            state: 'done' as const,
            statusLabel: 'Done',
            statusMeaning: 'done' as const,
          }),
        finishedAt: finished,
        reviewRounds: phase.rootId === rootId ? 2 : 0,
        codingModels: [name + '-coder'],
        cells: cellsOf(name),
        ...partsOf(phase),
      },
    ];
  });
  const weekly = Date.parse(to) - Date.parse(from || ago(50)) > 31 * 86400000;
  const buckets = new Map<string, (typeof epics)[number][]>();
  for (const epic of epics) {
    const day = new Date(epic.finishedAt ?? epic.createdAt);
    day.setUTCHours(0, 0, 0, 0);
    if (weekly) day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const start = day.toISOString();
    buckets.set(start, [...(buckets.get(start) ?? []), epic]);
  }
  return {
    coverage: {
      rowCount: name === 'Blank' ? 0 : 30,
      collectedSince: ago(50),
      missingActorDetails: 0,
      unknownRoles: 0,
      unclassified: 0,
    },
    taskMeasuresAvailable: true,
    prices: {
      snapshotDate: '2026-04-01',
      runsWithUsage: epics.length ? 51 : 0,
      runsFullyPriced: epics.length ? 50 : 0,
      unpricedModels: [],
    },
    total: sum(epics.flatMap((epic) => epic.cells)),
    original: sum(epics.map((epic) => epic.original)),
    corrections: sum(epics.map((epic) => epic.corrections)),
    notTied: nothing(),
    otherEpics: nothing(),
    days: {
      unit: weekly ? 'week' : 'day',
      buckets: [...buckets]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([start, list]) => ({
          start,
          cells: list.flatMap((epic) => epic.cells),
          original: sum(list.map((epic) => epic.original)),
          corrections: sum(list.map((epic) => epic.corrections)),
        })),
    },
    codingModels: epics.length
      ? [
          {
            ...amount(10 * epics.length),
            provider: 'codex',
            model: name + '-coder',
            tasks: epics.length,
            decided: epics.length,
            acceptedFirst: epics.length,
            reopened: 0,
          },
        ]
      : [],
    epics,
  };
}

// Two review rounds of the first Release phase: returned with two findings, corrected by an epic,
// approved two days later.
const manager = { agentId: 'manager', name: 'Sasha', role: 'epic manager' };
const reviewer = { agentId: 'reviewer', name: 'Robin', role: 'code reviewer' };
interface ReviewRound {
  decision: 'approved' | 'changes_requested';
  decidedAt: string;
  request: AnalyticsReviewRequestDto;
}
function round(
  ref: string,
  recordedAt: string,
  decidedAt: string,
  decision: ReviewRound['decision'],
): ReviewRound {
  return {
    decision,
    decidedAt,
    request: {
      requestId: 'request-' + ref,
      ref,
      recordedAt,
      sender: manager,
      phaseIds: [rootId],
      phases: [{ phaseId: rootId, state: 'decided' }],
      delivery: 'open',
      decided: true,
      recipients: [{ ...reviewer, state: 'delivered' }],
    },
  };
}
export const returnedRef = 'rv-1a2b3c4d';
export const approvedRef = 'rv-5e6f7a8b';
const returned = round(returnedRef, ago(11.6), ago(11.5), 'changes_requested');
const approved = round(approvedRef, ago(9.6), ago(9.5), 'approved');
const returnToApprovalMs = 2 * 86400000;

const noReviews: AnalyticsWorkDetailDto['reviews'] = {
  label: 'Not recorded',
  requests: [],
  rounds: [],
  firstPass: null,
  elapsedMs: null,
};
const buildReviews: AnalyticsWorkDetailDto['reviews'] = {
  label: null,
  requests: [returned.request, approved.request],
  rounds: [returned, approved].map(({ decision, decidedAt, request: { requestId, ref } }, i) => ({
    requestId,
    ref,
    decision,
    at: decidedAt,
    id: 'reply-' + ref,
    agentId: reviewer.agentId,
    name: reviewer.name,
    number: i + 1,
    phaseId: rootId,
    nextRequestId: i ? null : approved.request.requestId,
    path: i ? null : 'epic',
    findings: i
      ? []
      : [
          { ref: 'C1', tier: 'critical', requestId, rounds: 1, state: 'fixed' },
          { ref: 'D1', tier: 'defect', requestId, rounds: 1, state: 'fixed' },
        ],
  })),
  firstPass: false,
  elapsedMs: returnToApprovalMs,
};
const reviewTimeline = [returned, approved].flatMap(({ decision, decidedAt, request }) => {
  const { requestId, ref, recordedAt, sender, delivery } = request;
  const common = { requestId, ref, epicId: rootId };
  return [
    {
      ...common,
      type: 'review_requested' as const,
      occurredAt: recordedAt,
      rowIds: [requestId],
      agentId: sender.agentId,
      name: sender.name,
    },
    {
      ...common,
      type: 'review_delivery' as const,
      occurredAt: recordedAt,
      rowIds: ['delivery-' + ref],
      delivery,
    },
    {
      ...common,
      type: 'review_decided' as const,
      occurredAt: decidedAt,
      rowIds: ['reply-' + ref],
      decision,
      agentId: reviewer.agentId,
      name: reviewer.name,
    },
  ];
});

// The first Release phase has the reviews, so every scope that holds it has them. A count is null
// when its own group has no request in the window, never 0.
function gates(
  recorded: boolean,
  collected: boolean,
  inRange: (at: string) => boolean,
): AnalyticsGatesDto {
  const kept = (...rounds: ReviewRound[]) =>
    rounds.flatMap(({ request }) => (recorded && inRange(request.recordedAt) ? [request] : []));
  const requests = kept(returned, approved);
  const returns = kept(returned);
  const counter =
    (basis: AnalyticsReviewRequestDto[]) =>
    (of: AnalyticsReviewRequestDto[], n = of.length) => ({
      count: basis.length ? n : null,
      phaseIds: [...new Set(of.flatMap((r) => r.phaseIds))],
    });
  const count = counter(requests);
  const found = counter(returns);
  const { phaseIds } = count(returns);
  // The first decision has its own date.
  const first = recorded && inRange(returned.decidedAt) ? [rootId] : [];
  return {
    collectedSince: ago(50),
    firstRecordedAt: collected ? returned.request.recordedAt : null,
    finalReview: {
      requests: count(requests),
      decisions: count(requests),
      firstPass: {
        approved: first.length ? 0 : null,
        of: first.length || null,
        approvedPhaseIds: [],
        phaseIds: first,
      },
      reReviews: count(kept(approved)),
      open: count([]),
      undelivered: count([]),
      deliveryNotConfirmed: count([]),
    },
    corrections: {
      ...count(returns),
      byPath: { epic: count(returns), direct: count([]), pending: count([]) },
      elapsed: phaseIds.map((phaseId) => ({ phaseId, elapsedMs: returnToApprovalMs })),
    },
    findings: {
      recorded: found(returns, 2),
      byTier: { critical: found(returns, 1), defect: found(returns, 1) },
      open: found([]),
      fixed: found(returns, 2),
      stillOpenAfterReReview: found([]),
      coverage: {
        withFindings: returns.length || null,
        of: returns.length || null,
        phaseIds,
      },
    },
  };
}

function detail(header: Item): AnalyticsWorkDetailDto {
  const reviewed = header.rootId === rootId;
  const remediations = fixes.slice(0, header.remediationCount);
  return {
    reviews: reviewed ? buildReviews : noReviews,
    header,
    summary: {
      remediations,
      followUpCount: header.followUpCount,
      elapsedMs: header.elapsedMs,
    },
    timeline: [
      {
        type: 'created' as const,
        epicId: header.rootId,
        occurredAt: header.createdAt,
        rowIds: [],
      },
      ...remediations,
      ...(reviewed ? reviewTimeline : []),
    ].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
    tasks: [
      {
        taskId: 'task',
        title: 'Package check',
        firstPassAccepted: false,
        reachedDone: false,
        returnedBeforeAcceptance: header.returnedCount > 0,
        reopenings: [],
        attempts: [
          {
            number: 1,
            outcome: 'returned' as const,
            submitRowId: 'submit',
            submittedAt: ago(12),
            decidedAt: ago(11),
            decisionRowId: 'return',
            decider: 'manager' as const,
            managerId: manager.agentId,
            submitterId: 'coder',
            submitterRole: 'coder',
            submitterName: 'Morgan',
            configuredModel: 'build-model',
            waitMs: 86400000,
          },
        ].slice(0, header.returnedCount),
      },
      ...remediations.map((fix) => ({
        ...repairTask(fix),
        firstPassAccepted: false,
        reachedDone: false,
        returnedBeforeAcceptance: false,
        reopenings: [],
        attempts: [],
      })),
    ],
    evidence: remediations.map((f) => ({
      id: f.rowIds[0],
      epicId: f.epicId,
      occurredAt: f.occurredAt,
      fact: 'epic_created',
      trackId: header.trackId,
      parentEpicId: null,
      rootKind: 'remediation',
      fromStatusLabel: null,
      toStatusLabel: 'New',
      fromAgentId: null,
      toAgentId: null,
      fromAgentName: null,
      toAgentName: null,
      fromAgentRole: null,
      toAgentRole: null,
      actorType: 'agent',
      actorAgentId: manager.agentId,
      actorName: manager.name,
      actorRole: manager.role,
      actorProvider: null,
      actorModel: null,
    })),
  };
}

/** The history of the first Release phase. The removal of its track moves it to Main. */
export function buildDetail(name: string, track: string | null = trackId) {
  return detail({ ...trackItems(name, true)[0], trackId: track });
}

type Run = AnalyticsUsageDto['items'][number];
type Total = AnalyticsUsageDto['models'][number];
// Each priced session costs $0.25. The model of the partial session has no list price.
function usageRuns(name: string) {
  const usd = 0.25;
  const snapshotDate = '2026-04-01';
  const runs = Array.from({ length: 51 }, (_, i): Run => {
    const partial = i === 2;
    const estimate = { usd: partial ? null : usd, incomplete: false };
    return {
      runId: 'run-' + i,
      kind: 'launch',
      agentName: ['Former Coder', 'Shared Coder', 'Partial Coder'][i] ?? 'Agent ' + i,
      agentRole: 'coder',
      providerName: 'codex',
      configuredModel: name + '-configured',
      configuredEffort: null,
      startedAt: ago(10 + i / 100),
      endedAt: ago(9),
      captureState: partial ? 'partial' : 'complete',
      limitations: partial ? ['baseline_unknown'] : [],
      models: [
        {
          model: partial ? 'unlisted-model' : name + '-observed',
          evidence: 'request',
          input: 120,
          output: 21,
          cacheRead: null,
          cacheWrite: 0,
          requestCount: 1,
          recordedCostUsd: null,
          nativeAmount: null,
          nativeUnit: null,
          firstSeenAt: ago(10 + i / 100),
          lastSeenAt: ago(9),
          estimate: { ...estimate, notes: [] },
        },
      ],
      estimate: { ...estimate, incomplete: partial },
      linkedRootIds: i === 1 ? [rootId, 'other'] : i === 0 ? [rootId] : partial ? [] : ['other'],
    };
  });
  const cost = (n: number, priced = true) => ({
    runCount: n,
    estimatedUsd: priced ? usd * n : null,
    runsNotFullyPriced: priced ? 0 : n,
    recordedCostUsd: null,
    runsWithoutRecordedCost: 0,
    native: [],
  });
  const total = (n: number, priced = true): Total => ({
    ...cost(n, priced),
    model: priced ? name + '-observed' : 'unlisted-model',
    evidence: 'request',
    input: 120 * n,
    output: 21 * n,
    cacheRead: null,
    cacheWrite: 0,
    requestCount: n,
    incomplete: false,
    rowsWithoutValue: 0,
    estimateNotes: [],
  });
  return { runs, snapshotDate, cost, total };
}
// Each phase took 45 minutes and each live remediation 10. An epic and its task count as two epics.
// The time of a removed remediation is not known.
function agentTime(phases: Item[]): AnalyticsUsageDto['agentTime'] {
  const corrections = phases.flatMap((phase) => fixes.slice(0, phase.remediationCount));
  const removed = corrections.filter((fix) => fix.deleted).length;
  return {
    original: {
      ms: phases.length * 2700000 || null,
      epicCount: phases.length * 2,
      unknownEpicCount: 0,
    },
    correction: {
      ms: (corrections.length - removed) * 600000 || null,
      epicCount: corrections.length * 2,
      unknownEpicCount: removed,
    },
    phaseCount: phases.length,
    phasesWithTime: phases.length,
  };
}
function usage(name: string, started: Item[], params: URLSearchParams): AnalyticsUsageDto {
  const { runs, snapshotDate, cost, total } = usageRuns(name);
  const models = [total(50), total(1, false)];
  return {
    collectedSince: name === 'Blank' ? null : ago(50),
    runs: { total: 51, complete: 50, partial: 1, unavailable: 0, inProgress: 0, notLinked: 1 },
    groups: {
      phase: { ...cost(49), partialOrInProgress: 0 },
      shared: { ...cost(1), partialOrInProgress: 0 },
      none: { ...cost(1, false), partialOrInProgress: 1 },
    },
    byRole: models.map(({ evidence: _evidence, ...row }) => ({ ...row, role: 'coder' })),
    estimate: {
      snapshotDate,
      runsWithUsage: 51,
      runsFullyPriced: 50,
      unpricedModels: [{ model: 'unlisted-model', runCount: 1 }],
    },
    agentTime: agentTime(started),
    models,
    limitations: [{ code: 'baseline_unknown', runCount: 1 }],
    ...pageOf(
      runs,
      (run) => run.startedAt,
      (run) => run.runId,
      params,
    ),
    total: 51,
  };
}
function workUsage(name: string, phase: Item): AnalyticsWorkUsageDto {
  const { runs, snapshotDate, cost, total } = usageRuns(name);
  const sum = { ...cost(1), partialOrInProgress: 0 };
  const cells = cellsOf(name);
  return {
    accepted: phase.rootId === rootId ? 'approved' : 'not_recorded',
    estimate: { snapshotDate, phaseOnly: sum, shared: sum },
    agentTime: agentTime([phase]),
    phaseOnly: [runs[0]],
    totals: [total(1)],
    shared: [{ ...runs[1], otherRootIds: ['other'], otherPhaseIds: ['other'] }],
    // The phase panel shows the same amounts as the row of the list.
    placed: {
      total: amount(35),
      ...partsOf(phase),
      cells,
    },
  };
}

export async function installAnalytics(page: Page, ledger = ledgerRoots()) {
  await installProjectPages(page);
  await page.clock.setFixedTime(now);
  await page.route('**/api/projects?*', (route) =>
    route.fulfill({ json: { items: projects, total: projects.length } }),
  );
  await page.route('**/api/remotes/bindings', (route) =>
    route.fulfill({
      json: {
        items: [
          { projectId: 'p3', remoteId, state: 'remote' },
          { projectId: 'p5', remoteId: offlineId, state: 'remote' },
        ],
      },
    }),
  );
  await page.route('**/api/remotes', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: remoteId, name: 'Builder', online: true, versionMatches: true },
          { id: offlineId, name: 'Unavailable', online: false, versionMatches: true },
        ],
      },
    }),
  );
  await page.route('**/api/tracks?*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: trackId,
            name: 'Release',
            branch: 'tracks/release',
            status: 'active',
            projectId: new URL(route.request().url()).searchParams.get('projectId'),
          },
        ],
        total: 1,
      },
    }),
  );
  await page.route(/\/api\/epics\/[cd]{4}[\da-f-]+$/, (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/').pop();
    return route.fulfill({
      json: {
        id,
        projectId: url.pathname.startsWith('/r/') ? 'p3' : 'p2',
        title: fixes.find((f) => f.epicId === id)?.title ?? 'Delivery',
        statusId: 's1',
        trackId,
        version: 1,
        tags: [],
        parentId: null,
        agentId: null,
        createdAt: ago(10),
        updatedAt: ago(9),
        description: 'Live correction record',
      },
    });
  });
  const reads: URL[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.includes('/api/analytics/')) reads.push(url);
  });
  await page.route('**/api/analytics/**', (route) => {
    const url = new URL(route.request().url());
    const params = url.searchParams;
    const project = projects.find((p) => p.id === params.get('projectId'));
    if (!project || url.pathname.startsWith('/r/') !== (project.id === 'p3'))
      return route.fulfill({ status: 404 });
    const key = url.pathname.split('/analytics/')[1];
    const from = params.get('from') ?? '';
    const to = params.get('to') ?? new Date(now).toISOString();
    const inRange = (at: string) => at >= from && at < to;
    const phases = items(project.name, params.get('track'), ledger);
    const rows = phases.filter((phase) => inRange(phase.createdAt));
    const answer = () => {
      switch (key) {
        case 'spend':
          return spend(project.name, phases, from, to);
        case 'gates': {
          const reviewed = (of: Item[]) => of.some((phase) => phase.rootId === rootId);
          const collected = reviewed(items(project.name, 'all', ledger));
          return gates(reviewed(phases), collected, inRange);
        }
        case 'usage':
          return usage(project.name, rows, params);
      }
      const phase = phases.find((r) => [r.rootId, r.rootId + '/usage'].includes(key.slice(5)));
      if (!phase || !key.startsWith('work/')) return;
      return key.endsWith('/usage') ? workUsage(project.name, phase) : detail(phase);
    };
    const json = answer();
    // An unknown read or phase fails as itself, never with the data of another one.
    if (!json) return route.fulfill({ status: 404 });
    return route.fulfill({ json });
  });
  return reads;
}
