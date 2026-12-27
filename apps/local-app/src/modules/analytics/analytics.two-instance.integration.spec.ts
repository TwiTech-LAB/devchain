import { startTwoInstances, waitForValue } from '../../common/test/two-instance.fixture';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { EpicsService } from '../epics/services/epics.service';
import { ensureProvider } from '../remotes/replica/__fixtures__/replica-seed';
import { RemoteLiveSyncService } from '../remotes/sync/remote-live-sync.service';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import type { RemoteOperation } from '../storage/models/domain.models';
import { AnalyticsUsageService } from './analytics-usage.service';
import type {
  AnalyticsGatesDto,
  AnalyticsOverviewDto,
  AnalyticsSpendDto,
  AnalyticsWorkDetailDto,
  AnalyticsUsageDto,
  AnalyticsWorkUsageDto,
} from './analytics.dto';

/** A listed model, so that both sides return an amount. */
const OBSERVED_MODEL = 'claude-sonnet-4-5';

// Only separate app graphs and databases can distinguish the host response from a stale mirror.
it('preserves analytics through the claimed host proxy, live pull and normal disconnect', async () => {
  const pair = await startTwoInstances({
    claimedHost: { key: `dck_${'j'.repeat(43)}` },
    syncIntervalMs: 600000,
    reconcileIntervalMs: 600000,
  });
  try {
    const { home, host } = pair;
    const seed = seedRemoteProject(home.sqlite);
    const { projectId, memberAgentId: worker } = seed;
    home.sqlite
      .prepare("update agent_profiles set family_slug='coder' where id=?")
      .run(seed.profileId);
    // A phase from before the move, with the settled time of the seed.
    home.sqlite.prepare("update epics set kind='phase' where id=?").run(seed.rootEpicId);
    home.sqlite
      .prepare("update work_events set root_kind='phase' where epic_id=?")
      .run(seed.rootEpicId);
    const providerId = ensureProvider(host.sqlite, 'host-claude', seed.providerName, null);
    const remote = await pair.registerRemote('analytics-host');
    async function request<T>(path: string, body?: object): Promise<T> {
      const response = await fetch(
        home.url + path,
        body
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {},
      );
      if (!response.ok)
        throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
      return response.json();
    }
    await waitForValue(
      async () =>
        (await request<{ items: { online: boolean }[] }>('/api/remotes')).items[0]?.online,
      10000,
    );
    async function transfer(action: 'attach' | 'detach') {
      const started = await request<RemoteOperation>(`/api/remotes/${remote.id}/${action}`, {
        projectId,
      });
      await waitForValue(async () => {
        const op = await home.storage.getRemoteOperation(started.id);
        if (op.state === 'failed') throw new Error(JSON.stringify(op.steps));
        return op.state === 'done';
      }, 20000);
    }
    await transfer('attach');
    const review = await host.storage.createStatus({
      projectId,
      label: 'Review',
      color: '#abcdef',
      position: 3,
    });
    const profile = await host.storage.createAgentProfile({
      projectId,
      name: 'Manager',
      familySlug: 'epic manager',
    });
    const config = await host.storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId,
      name: 'Default',
      env: null,
      options: null,
    });
    const manager = await host.storage.createAgent({
      projectId,
      profileId: profile.id,
      providerConfigId: config.id,
      name: 'Manager',
    });
    const epics = host.app.get(EpicsService);
    const root = await epics.createEpicForProject(projectId, {
      title: 'Release checks',
      kind: 'phase',
    });
    const task = await epics.createEpicForProject(projectId, {
      title: 'Verify package',
      parentId: root.id,
      statusId: seed.statusIds[1],
      agentId: worker,
    });
    await epics.createEpicForProject(projectId, {
      title: 'Verify docs',
      parentId: root.id,
      statusId: seed.statusIds[2],
    });
    const child = await epics.createEpicForProject(projectId, {
      title: 'Publish package',
      parentId: root.id,
    });
    const store = host.app.get(SessionUsageStore);
    const sourceKey = 'a'.repeat(64);
    const run = await host.storage.runInSyncTransaction(() =>
      store.openRunSync({
        projectId,
        sessionId: seed.sessionId,
        agentId: worker,
        agentName: 'Member',
        agentRole: 'coder',
        kind: 'launch',
        configuredModel: 'build-model',
        providerName: seed.providerName,
        startedAt: new Date().toISOString(),
        sourceKey,
      }),
    );
    const submission = await epics.updateEpic(
      task.id,
      { statusId: review.id, agentId: manager.id },
      task.version,
      { actor: { type: 'agent', id: worker }, sessionId: seed.sessionId },
    );
    // History breaks timestamp ties by UUID. Separate the two decisions even on a fast machine.
    const submitted = Date.now();
    await waitForValue(async () => Date.now() > submitted, 1000, 1);
    await epics.updateEpic(task.id, { agentId: worker }, submission.version, {
      actor: { type: 'agent', id: manager.id },
    });
    const promoted = await epics.updateEpic(
      child.id,
      { parentId: null, kind: 'phase' },
      child.version,
    );
    await host.storage.runInSyncTransaction(() => {
      store.writeCaptureSync({
        runId: run.id,
        sourceKey,
        expectedRevision: run.revision,
        lastGood: [],
        models: [
          {
            model: OBSERVED_MODEL,
            evidence: 'request',
            input: 120,
            output: 21,
            cacheRead: null,
            cacheWrite: 0,
            requestCount: 1,
            firstSeenAt: null,
            lastSeenAt: null,
            nativeAmount: null,
            nativeUnit: null,
            recordedCostUsd: null,
          },
        ],
      });
      store.closeRunSync(run.id, { state: 'complete', endReason: 'session_ended' });
    });
    const fix = await epics.createEpicForProject(projectId, {
      title: 'Correct package',
      kind: 'remediation',
      relation: { relation: 'related', relatedEpicId: root.id },
    });
    const segment = host.sqlite.prepare(
      `insert into epic_time_segments(id, project_id, epic_id, session_id_snapshot, agent_id_snapshot,
         agent_name_snapshot, started_at, last_activity_at, closed_at, duration_ms, created_at, updated_at)
       values (@id, @projectId, @epicId, @id, 'agent', 'Member', @at, @at, @at, @ms, @at, @at)`,
    );
    const at = new Date().toISOString();
    segment.run({ id: 'time-task', projectId, epicId: task.id, ms: 30_000, at });
    segment.run({ id: 'time-fix', projectId, epicId: fix.id, ms: 5_000, at });
    await epics.deleteEpic(fix.id);
    const gate = await host.storage.runInSyncTransaction(() => {
      const request = host.storage.appendGateRequestInTransaction({
        projectId,
        agentId: manager.id,
        epics: [root, promoted].map(({ id }) => ({ epicId: id, phaseRootId: id })),
        recipientIds: [worker],
        attemptId: 'first',
      });
      host.storage.appendGateReplyInTransaction({
        projectId,
        requestId: request.id,
        agentId: worker,
        decision: 'approved',
      });
      return request;
    });
    // Rounds sort by time, so the second decision must be later than the first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await host.storage.runInSyncTransaction(() => {
      const actor = { projectId, agentId: worker };
      const { id: requestId } = host.storage.appendGateRequestInTransaction({
        projectId,
        agentId: manager.id,
        epics: [{ epicId: root.id, phaseRootId: root.id }],
        recipientIds: [worker],
        attemptId: 'first',
      });
      host.storage.appendGateReplyInTransaction({
        ...actor,
        requestId,
        decision: 'changes_requested',
      });
      host.storage.appendGateFindingInTransaction({
        ...actor,
        requestId,
        ref: 'D1',
        tier: 'defect',
      });
    });
    expect(home.storage.getGateRequestByRef(projectId, gate.ref!)).toBeUndefined();
    const rows = (side: typeof home) =>
      side.sqlite
        .prepare('select * from work_events where project_id=? order by id')
        .all(projectId);
    expect(
      home.sqlite.prepare('select id from work_events where epic_id=?').get(root.id),
    ).toBeUndefined();
    const attribution = ({ groups, byRole, estimate, agentTime }: AnalyticsUsageDto) => ({
      groups,
      byRole,
      estimate,
      agentTime,
    });
    async function read(prefix: string) {
      const url = prefix + '/api/analytics/';
      const gates = await request<AnalyticsGatesDto>(url + 'gates?projectId=' + projectId);
      const overview = await request<AnalyticsOverviewDto>(url + 'overview?projectId=' + projectId);
      const detail = await request<AnalyticsWorkDetailDto>(
        url + 'work/' + root.id + '?projectId=' + projectId,
      );
      const usage = await request<AnalyticsUsageDto>(url + 'usage?projectId=' + projectId);
      const phase = await request<AnalyticsWorkUsageDto>(
        url + 'work/' + root.id + '/usage?projectId=' + projectId,
      );
      const promotedDetail = await request<AnalyticsWorkDetailDto>(
        url + 'work/' + promoted.id + '?projectId=' + projectId,
      );
      const spend = await request<AnalyticsSpendDto>(url + 'spend?projectId=' + projectId);
      return {
        // The elapsed time of an open epic runs until the read, so it differs between two reads.
        spend: { ...spend, epics: spend.epics.map(({ elapsedMs: _elapsed, ...epic }) => epic) },
        promoted: { header: promotedDetail.header, reviews: promotedDetail.reviews },
        finalReview: gates.finalReview,
        findings: gates.findings,
        reviews: detail.reviews,
        usage: usage.models,
        attribution: attribution(usage),
        phase,
        measures: overview.measures,
        remediations: detail.summary.remediations,
        tasks: detail.tasks,
        returned: detail.header.returnedCount,
        taskCount: detail.header.taskCount,
      };
    }
    const proxied = await read('/r/' + remote.id);
    expect(proxied).toMatchObject({
      finalReview: {
        decisions: { count: 2 },
        firstPass: { approved: 2, of: 2 },
      },
      findings: {
        recorded: { count: 1, phaseIds: [root.id] },
        coverage: { withFindings: 1, of: 1 },
      },
      reviews: {
        rounds: [
          { decision: 'approved', findings: [] },
          { findings: [{ ref: 'D1', state: 'open', rounds: 1 }] },
        ],
      },
      promoted: {
        header: { title: 'Publish package', createdAt: null, elapsedMs: null },
        reviews: { rounds: [{ decision: 'approved' }] },
      },
      usage: [{ model: OBSERVED_MODEL, input: 120 }],
      phase: {
        phaseOnly: [{ runId: run.id, configuredModel: 'build-model' }],
        totals: [{ model: OBSERVED_MODEL, input: 120 }],
        shared: [],
        accepted: 'not_approved',
        agentTime: { original: { ms: 30_000 }, correction: { ms: 5_000 } },
      },
      attribution: {
        groups: { phase: { runCount: 1, estimatedUsd: expect.any(Number) } },
        byRole: [{ role: 'coder', model: OBSERVED_MODEL }],
        // 600 000 ms were recorded on Home before the project moved.
        agentTime: {
          original: { ms: 630_000 },
          correction: { ms: 5_000 },
          phaseCount: 2,
          phasesWithTime: 2,
        },
      },
      measures: {
        workStarted: { numerator: 2 },
        withRemediation: { numerator: 1, ids: [root.id] },
        reopenedTasks: { available: true, returnedTasks: { numerator: 1 } },
      },
      remediations: [{ epicId: fix.id, deleted: true, title: null }],
      returned: 1,
      taskCount: 2,
    });
    // The one run is in the total, and the listed root shows the amounts of its Usage tab.
    expect(proxied.spend.total).toMatchObject({ tokens: 141, usd: expect.any(Number) });
    expect(proxied.spend.total.usd).toBeGreaterThan(0);
    const listed = proxied.spend.epics.find((epic) => epic.rootId === root.id)!;
    expect({
      total: listed.cells.reduce((tokens, cell) => tokens + cell.tokens, 0),
      original: listed.original,
      corrections: listed.corrections,
    }).toEqual({
      total: proxied.phase.placed.total.tokens,
      original: proxied.phase.placed.original,
      corrections: proxied.phase.placed.corrections,
    });
    expect(proxied.tasks.find((t) => t.taskId === task.id)?.attempts).toMatchObject([
      { outcome: 'returned' },
    ]);
    await home.app.get(RemoteLiveSyncService).pullNow(projectId);
    expect(rows(home)).toEqual(rows(host));
    const mirrored = await home.app.get(AnalyticsUsageService).getUsage({ projectId });
    expect(attribution(mirrored)).toEqual(proxied.attribution);
    await transfer('detach');
    expect(await read('')).toEqual(proxied);
  } finally {
    await pair.close();
  }
}, 90000);
