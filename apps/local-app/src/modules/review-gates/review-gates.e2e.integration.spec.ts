// The review flow through the real MCP handlers, message pool, storage, replica and analytics
// reads. It runs on a Home-owned project and on a VM-owned project: only real app graphs and
// separate databases show that the owner's facts and Home's reads agree. The terminal and the
// session launch are synthetic; every row is synthetic data.
import { randomUUID } from 'node:crypto';
import {
  mcpAgents,
  startOwnerPair,
  type AnalyticsGet,
  type Review,
} from '../../common/test/project-owner.fixture';
import type { SeededRemoteProject } from '../../common/test/remote-project.fixture';
import type { TestInstance } from '../../common/test/two-instance.fixture';
import type { AnalyticsGatesDto, AnalyticsWorkDetailDto } from '../analytics/analytics.dto';
import type { GetEpicByIdResponse } from '../mcp/dtos/mcp.dto';
import { ensureProvider } from '../remotes/replica/__fixtures__/replica-seed';
import { RemoteLiveSyncService } from '../remotes/sync/remote-live-sync.service';

const AGENTS = ['Planner', 'Manager', 'Reviewer'] as const;
type AgentName = (typeof AGENTS)[number];
type Harness = ReturnType<typeof mcpAgents<AgentName>>;

/** The agents of the seeded project, with no session rows: the review facts need none. */
async function harness(side: TestInstance, seed: SeededRemoteProject): Promise<Harness> {
  const agents = new Map<AgentName, { id: string; sessionId: string }>();
  for (const name of AGENTS) {
    const { id } = await side.storage.createAgent({
      projectId: seed.projectId,
      profileId: seed.profileId,
      providerConfigId: seed.configId,
      name,
    });
    agents.set(name, { id, sessionId: randomUUID() });
  }
  return mcpAgents(side, seed.projectId, agents);
}

const PHASES = ['P', 'Q', 'P1', 'P2', 'M', 'X'] as const;
type PhaseName = (typeof PHASES)[number];

/** Drives the whole flow and returns the IDs and refs that the reads must show. */
async function drive(h: Harness) {
  const epics = {} as Record<PhaseName | 'R' | 'R1', string>;
  for (const name of PHASES) {
    epics[name] = await h.createEpic('Planner', { title: `Phase ${name}`, kind: 'phase' });
    await h.setStatus('Manager', epics[name], 'Review');
  }
  const { P, Q, P1, P2, M, X } = epics;

  async function ask(from: AgentName, epicIds: string[], failing: AgentName[] = []) {
    const ref = await h.ref(from, ['Reviewer'], { request: { epicIds } });
    await h.flush(['Reviewer'], failing);
    return ref;
  }
  type Answer = Omit<NonNullable<NonNullable<Review>['reply']>, 'to'>;
  async function answer(to: string, reply: Answer) {
    const result = await h.send('Reviewer', ['Manager'], { reply: { to, ...reply } });
    await h.flush(['Manager']);
    return result;
  }
  const changes = (...findings: string[]): Answer => ({ decision: 'changes_requested', findings });
  const approved: Answer = { decision: 'approved', statusName: 'Done' };

  async function remediate(phase: string) {
    const id = await h.createEpic('Planner', {
      title: 'Code Review Remediation 1',
      kind: 'remediation',
      relation: { relatedEpicId: phase, relation: 'related' },
    });
    await h.setStatus('Manager', id, 'Review');
    return id;
  }

  // 1. Phase P: changes, a remediation, one approval that closes both epics.
  await answer(await ask('Manager', [P]), changes('C1', 'D1'));
  epics.R = await remediate(P);
  const fixed = await ask('Manager', [epics.R]);
  const requestText = h.texts('Reviewer').at(-1);
  const closed = await answer(fixed, approved);

  // 2. Phase Q: a direct fix, and one finding that needs a second one.
  await answer(await ask('Manager', [Q]), changes('D1', 'D2'));
  await answer(await ask('Planner', [Q]), changes('D2'));
  const q = await ask('Planner', [Q]);

  // 3. A batch, returned with no list. One remediation, of P1, closes both phases.
  await answer(await ask('Manager', [P1, P2]), { decision: 'changes_requested' });
  epics.R1 = await remediate(P1);
  await answer(await ask('Manager', [epics.R1]), approved);

  // 4. The first delivery fails. The same request keeps its ref, and so does the same answer.
  const m = await ask('Manager', [M], ['Reviewer']);
  expect(await ask('Manager', [M])).toBe(m);
  await answer(m, approved);
  const rows = h.gateRowCount();
  expect(await answer(m, approved)).toMatchObject({ success: true, data: { review: { ref: m } } });
  expect(await answer(m, changes('D1'))).toMatchObject({
    success: false,
    error: { code: 'REVIEW_ALREADY_ANSWERED' },
  });
  expect(h.gateRowCount()).toBe(rows);

  // An undelivered request: its only recipient fails in the pool.
  const x = await ask('Manager', [X], ['Reviewer']);
  return { epics, refs: { fixed, q, x }, requestText, closed };
}
type Flow = Awaited<ReturnType<typeof drive>>;
type ReadEpic = (epicId: string) => Promise<GetEpicByIdResponse>;

/** The review measures, the phase histories and the open requests that the flow must produce. */
async function readAll(get: AnalyticsGet, projectId: string, { epics }: Flow, readEpic: ReadEpic) {
  const query = `?projectId=${projectId}`;
  const { finalReview, corrections, findings } = await get<AnalyticsGatesDto>(`gates${query}`);
  const rounds: Record<string, unknown> = {};
  for (const name of PHASES) {
    const { reviews } = await get<AnalyticsWorkDetailDto>(`work/${epics[name]}${query}`);
    rounds[name] = reviews.rounds.map((r) => [
      r.decision,
      r.path,
      r.findings?.map((f) => [f.ref, f.state, f.rounds]) ?? null,
    ]);
  }
  const open: Record<string, unknown> = {};
  const status: Record<string, string | undefined> = {};
  for (const [name, epicId] of Object.entries(epics)) {
    const { epic, reviewRequests } = await readEpic(epicId);
    status[name] = epic.status;
    open[name] = (reviewRequests?.items ?? []).map((r) => [r.ref, r.state, r.openFindings]);
  }
  return { finalReview, corrections, findings, rounds, open, status };
}

function check(read: Awaited<ReturnType<typeof readAll>>, { epics, refs, ...flow }: Flow) {
  const { P, Q, P1, P2, M, X, R } = epics;
  const measure = (count: number, ...phaseIds: string[]) =>
    expect.objectContaining({ count, phaseIds: sameIds(phaseIds) });

  const covered = [P, R].sort();
  expect(flow.requestText).toContain(
    `Review request ${refs.fixed} covers ${covered.join(', ')}. Open findings: C1, D1. Answer with`,
  );
  expect(flow.closed).toMatchObject({
    success: true,
    data: { review: { ref: refs.fixed, epicIds: covered, statusName: 'Done' } },
  });
  expect(read.status).toEqual({
    P: 'Done',
    R: 'Done',
    R1: 'Done',
    Q: 'Review',
    P1: 'Done',
    P2: 'Done',
    M: 'Done',
    X: 'Review',
  });
  expect(read.open).toEqual({
    P: [],
    R: [],
    R1: [],
    Q: [[refs.q, 'open', ['D2']]],
    P1: [],
    P2: [],
    M: [],
    X: [[refs.x, 'undelivered', []]],
  });
  expect(read.rounds).toEqual({
    P: [
      [
        'changes_requested',
        'epic',
        [
          ['C1', 'fixed', 1],
          ['D1', 'fixed', 1],
        ],
      ],
      ['approved', null, []],
    ],
    Q: [
      [
        'changes_requested',
        'direct',
        [
          ['D1', 'fixed', 1],
          ['D2', 'open', 2],
        ],
      ],
      ['changes_requested', 'direct', [['D2', 'open', 2]]],
    ],
    P1: [
      ['changes_requested', 'epic', null],
      ['approved', null, []],
    ],
    P2: [
      ['changes_requested', 'epic', null],
      ['approved', null, []],
    ],
    M: [['approved', null, []]],
    X: [],
  });
  expect(read.finalReview).toMatchObject({
    requests: { count: 9 },
    decisions: { count: 7 },
    firstPass: { approved: 1, of: 5, approvedPhaseIds: [M], phaseIds: sameIds([P, Q, P1, P2, M]) },
    reReviews: measure(4, P, Q, P1, P2),
    open: measure(1, Q),
    undelivered: measure(1, X),
    deliveryNotConfirmed: measure(0),
  });
  expect(read.corrections).toMatchObject({
    count: 4,
    byPath: { epic: measure(2, P, P1, P2), direct: measure(2, Q), pending: measure(0) },
  });
  expect(read.findings).toMatchObject({
    recorded: measure(4, P, Q),
    byTier: { critical: measure(1, P), defect: measure(3, P, Q) },
    open: measure(1, Q),
    fixed: measure(3, P, Q),
    stillOpenAfterReReview: measure(1, Q),
    coverage: { withFindings: 3, of: 4, phaseIds: sameIds([P, Q, P1, P2]) },
  });
}

/** The same IDs in any order, and no other one. */
const sameIds = (ids: string[]) => ({
  asymmetricMatch: (actual: unknown) =>
    Array.isArray(actual) && JSON.stringify([...actual].sort()) === JSON.stringify([...ids].sort()),
  toString: () => `sameIds(${ids.join(', ')})`,
});

describe('review gates end to end', () => {
  let pair: Awaited<ReturnType<typeof startOwnerPair>>;

  beforeAll(async () => {
    pair = await startOwnerPair('gates-host');
  }, 60000);
  afterAll(async () => {
    await pair?.close();
  });

  const addReviewStatus = (instance: TestInstance, projectId: string) =>
    instance.storage.createStatus({ projectId, label: 'Review', color: '#abcdef', position: 3 });

  it('records and reads the review flow on a Home-owned project', async () => {
    const seed = pair.seedProject();
    await addReviewStatus(pair.home, seed.projectId);
    const h = await harness(pair.home, seed);
    try {
      const flow = await drive(h);
      check(await readAll(pair.get, seed.projectId, flow, h.read), flow);
    } finally {
      await h.close();
    }
  }, 60000);

  it('writes the review flow on the VM owner and serves the same reads on Home', async () => {
    const { home, host } = pair;
    const seed = pair.seedProject();
    const { projectId } = seed;
    ensureProvider(host.sqlite, 'host-claude', seed.providerName, null);
    const vm = await pair.attach(projectId);
    await addReviewStatus(host, projectId);
    const h = await harness(host, seed);
    try {
      const flow = await drive(h);
      const requests = (instance: TestInstance) =>
        instance.storage.listGateEvents(projectId).filter((r) => r.fact === 'request').length;
      // The owner wrote the flow; Home holds none of it until it pulls.
      expect([requests(home), requests(host)]).toEqual([0, 9]);

      const proxied = await readAll(vm.get, projectId, flow, h.read);
      check(proxied, flow);

      await home.app.get(RemoteLiveSyncService).pullNow(projectId);
      const gateRows = (instance: TestInstance) =>
        instance.sqlite
          .prepare('select * from gate_events where project_id = ? order by id')
          .all(projectId);
      expect(gateRows(home)).toEqual(gateRows(host));
      const fromMirror = h.reader(home);
      for (const epicId of Object.values(flow.epics))
        expect((await fromMirror(epicId)).reviewRequests).toEqual(
          (await h.read(epicId)).reviewRequests,
        );

      await vm.detach();
      expect(await readAll(pair.get, projectId, flow, h.reader(home))).toEqual(proxied);
    } finally {
      await h.close();
    }
  }, 90000);
});
