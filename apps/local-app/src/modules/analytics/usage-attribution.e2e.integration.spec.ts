// One project with six agents through the real MCP handlers, session rows, run lifecycle, capture
// store, agent deletion, replica and usage reads, on a Home-owned and on a VM-owned project. Only
// real app graphs and separate databases show that the links which the owner's writes leave behind
// give the same figures in both usage reads and on Home. Terminals, snapshots and prices are synthetic.
import { randomUUID } from 'node:crypto';
import {
  mcpAgents,
  startOwnerPair,
  type AnalyticsGet,
} from '../../common/test/project-owner.fixture';
import type { SeededRemoteProject } from '../../common/test/remote-project.fixture';
import type { TestInstance } from '../../common/test/two-instance.fixture';
import { ensureProvider } from '../remotes/replica/__fixtures__/replica-seed';
import { RemoteLiveSyncService } from '../remotes/sync/remote-live-sync.service';
import { PricingService, type ModelPricing } from '../session-reader/services/pricing.service';
import type { ModelUsage } from '../session-reader/usage/usage-extract.types';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { AgentLifecycleService } from '../teams/services/agent-lifecycle.service';
import { AnalyticsUsageService } from './analytics-usage.service';
import type { AnalyticsUsageDto, AnalyticsWorkUsageDto } from './analytics.dto';

const SNAPSHOT_DATE = '2026-12-17';
const rates = (input: number, output: number, cacheRead: number, cacheWrite?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: output,
  cache_read_input_token_cost: cacheRead,
  cache_creation_input_token_cost: cacheWrite,
});
// Fixed rates keep the amounts below independent of the next price refresh.
const RATES: Record<string, ModelPricing> = {
  'model-large': rates(2, 10, 0.5, 4),
  'model-small': rates(1, 3, 0.25),
  'github_copilot/model-large': rates(1, 5, 0.25),
};

const AGENTS = {
  Planner: { role: 'planner', provider: 'agy' },
  'Coder (1)': { role: 'coder', provider: 'claude' },
  'Coder (2)': { role: 'coder', provider: 'codex' },
  Manager: { role: 'epic manager', provider: 'claude' },
  Reviewer: { role: 'code reviewer', provider: 'opencode' },
  Architect: { role: 'architect', provider: 'copilot' },
} as const;
type AgentName = keyof typeof AGENTS;
const NAMES = Object.keys(AGENTS) as AgentName[];

type Tokens = [input: number, output: number, cacheRead: number | null, cacheWrite: number | null];
const row = (
  model: string,
  [input, output, cacheRead, cacheWrite]: Tokens,
  extra: Partial<ModelUsage> = {},
): ModelUsage => ({
  model,
  evidence: 'request',
  input,
  output,
  cacheRead,
  cacheWrite,
  requestCount: 1,
  firstSeenAt: null,
  lastSeenAt: null,
  recordedCostUsd: null,
  nativeAmount: null,
  nativeUnit: null,
  ...extra,
});

/** What the provider of each run reported. */
const SNAPSHOTS: Record<AgentName, ModelUsage[]> = {
  Planner: [row('model-unlisted', [60, 6, null, null])],
  'Coder (1)': [row('model-large', [100, 10, 200, 5])],
  'Coder (2)': [row('model-small', [40, 10, 8, null])],
  // The large model has a cache-write rate, so its unreported count makes the estimate incomplete.
  Manager: [row('model-large', [10, 1, 0, null]), row('model-small', [20, 2, 4, null])],
  Reviewer: [row('model-large', [50, 5, 0, 0], { recordedCostUsd: 0.75 })],
  Architect: [
    row('model-large', [30, 4, 8, null], { nativeAmount: 3, nativeUnit: 'copilot_requests_cost' }),
  ],
};

/** Launches the six agents with one open run each, through the session store of the owner. */
async function launchAgents(side: TestInstance, seed: SeededRemoteProject) {
  const { storage, app } = side;
  const { projectId } = seed;
  const sessions = app.get(SessionRowStore);
  const usage = app.get(SessionUsageStore);
  const agents = new Map<AgentName, { id: string; sessionId: string; runId: string }>();
  const profiles = new Map<string, string>();
  for (const name of NAMES) {
    const { role, provider } = AGENTS[name];
    // Both Coders have one profile, with a config for each provider.
    const profileId =
      profiles.get(role) ??
      (await storage.createAgentProfile({ projectId, name, familySlug: role })).id;
    profiles.set(role, profileId);
    const config = await storage.createProfileProviderConfig({
      profileId,
      providerId: ensureProvider(side.sqlite, randomUUID(), provider, null),
      name: provider,
      env: null,
      options: null,
    });
    const { id } = await storage.createAgent({
      projectId,
      profileId,
      providerConfigId: config.id,
      name,
    });
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    await sessions.insertSession({
      sessionId,
      epicId: null,
      agentId: id,
      tmuxSessionName: `tmux-${sessionId}`,
      providerName: provider,
      now,
      admit: () => undefined,
    });
    await sessions.bindDiscoveredTranscript({
      sessionId,
      providerSessionId: randomUUID(),
      transcriptPath: `/synthetic/${sessionId}`,
      updatedAt: now,
    });
    agents.set(name, { id, sessionId, runId: usage.currentRunSync(sessionId)!.id });
  }

  const runId = (name: AgentName) => agents.get(name)!.runId;
  return {
    agents,
    runId,
    /** Stores the snapshot of the run, which stays open. */
    capture: (name: AgentName, limitations: string[] = []) =>
      storage.runInSyncTransaction(() => {
        const run = usage.getRunSync(runId(name))!;
        const models = SNAPSHOTS[name];
        const stored = usage.writeCaptureSync({
          runId: run.id,
          sourceKey: run.sourceKey!,
          expectedRevision: run.revision,
          models,
          lastGood: models,
          limitations,
        });
        expect(stored).toBe(true);
      }),
    stop: (name: AgentName, state: 'complete' | 'partial') =>
      sessions.stopSession(agents.get(name)!.sessionId, new Date().toISOString(), null, {
        runId: runId(name),
        state,
      }),
  };
}

/** Adds settled time of a synthetic session to an epic. */
function addTime({ sqlite }: TestInstance, projectId: string, epicId: string, ms: number) {
  const at = new Date().toISOString();
  sqlite
    .prepare(
      `insert into epic_time_segments(id, project_id, epic_id, session_id_snapshot, agent_id_snapshot,
         agent_name_snapshot, started_at, last_activity_at, closed_at, duration_ms, created_at, updated_at)
       values (@id, @projectId, @epicId, @id, 'agent', 'Worker', @at, @at, @at, @ms, @at, @at)`,
    )
    .run({ id: randomUUID(), projectId, epicId, ms, at });
}

/** Drives the work of the six agents and returns the epics and runs that the reads must show. */
async function drive(side: TestInstance, seed: SeededRemoteProject) {
  const { projectId } = seed;
  const team = await launchAgents(side, seed);
  const h = mcpAgents(side, projectId, team.agents);
  try {
    // An architect answers questions about the plan in messages, and does nothing else.
    expect(await h.send('Architect', ['Planner'], undefined)).toMatchObject({ success: true });

    const create = (title: string, extra: object) => h.createEpic('Planner', { title, ...extra });
    const A = await create('Phase A', { kind: 'phase' });
    const B = await create('Phase B', { kind: 'phase' });
    const backlog = await create('Backlog', { kind: 'backlog' });
    const task = await create('Task of A', { parentId: A });
    const dropped = await create('Dropped task of A', { parentId: A });

    await h.setStatus('Coder (1)', task, 'Done');
    for (const epicId of [A, B, backlog]) await h.setStatus('Manager', epicId, 'In Progress');
    const review = await h.ref('Manager', ['Reviewer'], {
      request: { epicIds: [A, B] },
    });
    await h.flush(['Reviewer']);
    await h.ref('Reviewer', ['Manager'], { reply: { to: review, decision: 'approved' } });

    const fix = await create('Remediation of A', {
      kind: 'remediation',
      relation: { relatedEpicId: A, relation: 'related' },
    });
    const fixTask = await create('Task of the remediation', { parentId: fix });
    await h.setStatus('Coder (2)', fixTask, 'Done');

    addTime(side, projectId, A, 1_000);
    addTime(side, projectId, task, 30_000);
    addTime(side, projectId, dropped, 5_000);
    addTime(side, projectId, fixTask, 7_000);
    addTime(side, projectId, backlog, 99_000);
    await h.deleteEpic('Planner', dropped);

    for (const name of NAMES)
      await team.capture(name, name === 'Coder (2)' ? ['codex_interval_unallocated'] : []);
    for (const name of NAMES) {
      // The run of the Manager stays in progress.
      if (name !== 'Manager') team.stop(name, name === 'Coder (2)' ? 'partial' : 'complete');
    }
    for (const name of ['Coder (1)', 'Coder (2)'] as const) {
      const { id } = team.agents.get(name)!;
      await side.app.get(AgentLifecycleService).delete(id, { actor: null });
      await expect(side.storage.getAgent(id)).rejects.toThrow();
    }
    return { A, B, runId: team.runId };
  } finally {
    await h.close();
  }
}
type Flow = Awaited<ReturnType<typeof drive>>;

const attribution = ({ groups, byRole, estimate, agentTime }: AnalyticsUsageDto) => ({
  groups,
  byRole,
  estimate,
  agentTime,
});

/** Every figure that attributes usage. The state of a run is left out: a disconnect ends it. */
async function readAll(get: AnalyticsGet, projectId: string, { A, B }: Flow) {
  const usage = await get<AnalyticsUsageDto>(`usage?projectId=${projectId}`);
  type Run = Pick<AnalyticsUsageDto['items'][number], 'runId' | 'linkedRootIds' | 'estimate'>;
  const runs = (items: Run[]) =>
    items
      .map(({ runId, linkedRootIds, estimate }) => ({ runId, linkedRootIds, estimate }))
      .sort((a, b) => a.runId.localeCompare(b.runId));
  const work = async (epicId: string) => {
    const { phaseOnly, shared, estimate, agentTime, accepted } = await get<AnalyticsWorkUsageDto>(
      `work/${epicId}/usage?projectId=${projectId}`,
    );
    return {
      phaseOnly: runs(phaseOnly),
      shared: runs(shared),
      otherPhaseIds: shared.map((run) => run.otherPhaseIds),
      estimate,
      agentTime,
      accepted,
    };
  };
  return {
    ...attribution(usage),
    total: usage.total,
    notLinked: usage.runs.notLinked,
    runs: runs(usage.items),
    A: await work(A),
    B: await work(B),
  };
}
type Read = Awaited<ReturnType<typeof readAll>>;

function expectAttribution(read: Read, { A, B, runId }: Flow) {
  const both = [A, B].sort();
  const links = Object.fromEntries(read.runs.map((run) => [run.runId, run.linkedRootIds]));
  expect(links).toEqual({
    [runId('Coder (1)')]: [A],
    [runId('Coder (2)')]: [A],
    [runId('Planner')]: both,
    [runId('Manager')]: both,
    [runId('Reviewer')]: both,
    [runId('Architect')]: [],
  });

  const phase = {
    runCount: 2,
    partialOrInProgress: 1,
    // Coder (1): 100*2 + 10*10 + 200*0.5 + 5*4. Coder (2): 40*1 + 10*3 + 8*0.25.
    estimatedUsd: 420 + 72,
    runsNotFullyPriced: 0,
    recordedCostUsd: null,
    runsWithoutRecordedCost: 0,
    native: [],
  };
  const shared = {
    runCount: 3,
    partialOrInProgress: 1,
    // Manager: 10*2 + 1*10, then 20*1 + 2*3 + 4*0.25. Reviewer: 50*2 + 5*10. Planner: no price.
    estimatedUsd: 30 + 27 + 150,
    runsNotFullyPriced: 2,
    recordedCostUsd: 0.75,
    runsWithoutRecordedCost: 2,
    native: [],
  };
  const none = {
    runCount: 1,
    partialOrInProgress: 0,
    // The own Copilot rate of the model: 30*1 + 4*5 + 8*0.25.
    estimatedUsd: 52,
    runsNotFullyPriced: 0,
    recordedCostUsd: null,
    runsWithoutRecordedCost: 0,
    native: [{ unit: 'copilot_requests_cost', amount: 3 }],
  };
  expect(read.groups).toEqual({ phase, shared, none });
  expect(read).toMatchObject({ total: 6, notLinked: 1 });
  expect(phase.runCount + shared.runCount + none.runCount).toBe(read.total);

  // The role is the snapshot of the run, also after the agent was deleted.
  expect(
    read.byRole.map((r) => [
      r.role,
      r.model,
      r.runCount,
      r.input,
      r.output,
      r.cacheRead,
      r.cacheWrite,
      r.estimatedUsd,
      r.recordedCostUsd,
    ]),
  ).toEqual([
    ['architect', 'model-large', 1, 30, 4, 8, null, 52, null],
    ['code reviewer', 'model-large', 1, 50, 5, 0, 0, 150, 0.75],
    ['coder', 'model-large', 1, 100, 10, 200, 5, 420, null],
    ['coder', 'model-small', 1, 40, 10, 8, null, 72, null],
    ['epic manager', 'model-large', 1, 10, 1, 0, null, 30, null],
    ['epic manager', 'model-small', 1, 20, 2, 4, null, 27, null],
    ['planner', 'model-unlisted', 1, 60, 6, null, null, null, null],
  ]);
  expect(read.estimate).toEqual({
    snapshotDate: SNAPSHOT_DATE,
    runsWithUsage: 6,
    runsFullyPriced: 4,
    unpricedModels: [{ model: 'model-unlisted', runCount: 1 }],
  });

  const part = (ms: number | null, epicCount: number) => ({ ms, epicCount, unknownEpicCount: 0 });
  const original = 1_000 + 30_000 + 5_000;
  expect(read.agentTime).toEqual({
    original: part(original, 4),
    correction: part(7_000, 2),
    phaseCount: 2,
    phasesWithTime: 1,
  });

  // Both reads put the same runs, with the same amounts, in the same groups.
  const inUsage = (epicId: string, isShared: boolean) =>
    read.runs.filter(
      (run) => run.linkedRootIds.includes(epicId) && run.linkedRootIds.length > 1 === isShared,
    );
  const empty = { ...none, runCount: 0, estimatedUsd: null, native: [] };
  expect(read.A).toEqual({
    phaseOnly: inUsage(A, false),
    shared: inUsage(A, true),
    otherPhaseIds: [[B], [B], [B]],
    estimate: { snapshotDate: SNAPSHOT_DATE, phaseOnly: phase, shared },
    agentTime: {
      original: part(original, 3),
      correction: part(7_000, 2),
      phaseCount: 1,
      phasesWithTime: 1,
    },
    accepted: 'approved',
  });
  expect(read.B).toEqual({
    phaseOnly: [],
    shared: inUsage(B, true),
    otherPhaseIds: [[A], [A], [A]],
    estimate: { snapshotDate: SNAPSHOT_DATE, phaseOnly: empty, shared },
    agentTime: {
      original: part(null, 1),
      correction: part(null, 0),
      phaseCount: 1,
      phasesWithTime: 0,
    },
    accepted: 'approved',
  });
}

describe('usage attribution end to end', () => {
  let pair: Awaited<ReturnType<typeof startOwnerPair>>;

  beforeAll(async () => {
    pair = await startOwnerPair('usage-host', {
      configureModule: (builder) =>
        builder.overrideProvider(PricingService).useFactory({
          factory: () =>
            Object.assign(new PricingService(), {
              getPricing: (model: string) => RATES[model.toLowerCase()] ?? null,
              getSnapshotDate: () => SNAPSHOT_DATE,
            }),
        }),
    });
  }, 60000);
  afterAll(async () => {
    await pair?.close();
  });

  it('gives every run one group in both usage reads on a Home-owned project', async () => {
    const seed = pair.seedProject();
    const flow = await drive(pair.home, seed);
    expectAttribution(await readAll(pair.get, seed.projectId, flow), flow);
  }, 60000);

  it('gives the same figures through the VM owner, from the mirror and after a disconnect', async () => {
    const { home, host } = pair;
    const seed = pair.seedProject();
    const { projectId } = seed;
    ensureProvider(host.sqlite, 'host-claude', seed.providerName, null);
    const vm = await pair.attach(projectId);
    const flow = await drive(host, seed);
    const homeUsage = () => home.app.get(AnalyticsUsageService).getUsage({ projectId });
    expect((await homeUsage()).total).toBe(0);

    const proxied = await readAll(vm.get, projectId, flow);
    expectAttribution(proxied, flow);

    await home.app.get(RemoteLiveSyncService).pullNow(projectId);
    expect(attribution(await homeUsage())).toEqual({
      groups: proxied.groups,
      byRole: proxied.byRole,
      estimate: proxied.estimate,
      agentTime: proxied.agentTime,
    });

    await vm.detach();
    expect(await readAll(pair.get, projectId, flow)).toEqual(proxied);
  }, 90000);
});
