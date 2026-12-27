import { createTestDatabase } from '../../../common/test/test-database.helper';
import { TransactionRunner } from '../db/transaction-runner';
import { ProjectWriteGate } from '../write-gate/project-write-gate';
import { SessionUsageStore, type OpenUsageRun, type UsageCapture } from './session-usage.store';

const startedAt = '2026-01-01T00:00:00.000Z';
const sourceKey = 'a'.repeat(64);
const launch = {
  projectId: 'p',
  sessionId: 's',
  agentId: 'a',
  agentName: 'Coder',
  agentRole: 'coder',
  trackId: 't',
  providerName: 'codex',
  kind: 'launch',
  startedAt,
  sourceKey,
} satisfies OpenUsageRun;
const model = {
  model: 'observed',
  evidence: 'request',
  input: null,
  output: 0,
  cacheRead: null,
  cacheWrite: null,
  requestCount: 1,
  firstSeenAt: startedAt,
  lastSeenAt: null,
  recordedCostUsd: null,
  nativeAmount: 0.25,
  nativeUnit: 'copilot_requests_cost',
} satisfies UsageCapture['models'][number];

function capture(runId: string, expectedRevision = 1): UsageCapture {
  return { runId, sourceKey, expectedRevision, models: [model], lastGood: [model] };
}

// SQLite enforces the real cascade, conditional update, and caller rollback boundaries.
describe('SessionUsageStore', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let store: SessionUsageStore;
  let gate: ProjectWriteGate;
  let tx: TransactionRunner;
  beforeEach(() => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    tx = new TransactionRunner(sqlite);
    gate = new ProjectWriteGate();
    store = new SessionUsageStore(database.db, gate);
    sqlite.exec(
      "INSERT INTO projects(id,name,root_path,created_at,updated_at) VALUES ('p','example','/test','0','0')",
    );
  });
  afterEach(() => sqlite.close());

  it('keeps snapshots and totals through cleanup and cascades only with the project', () => {
    sqlite.exec(`
      INSERT INTO tracks(id,project_id,name,slug,branch,base_branch,base_sha,status,created_at,updated_at)
        VALUES ('t','p','track','track','branch','main','sha','active','0','0');
      INSERT INTO providers(id,name,created_at,updated_at) VALUES ('provider','codex','0','0');
      INSERT INTO agent_profiles(id,name,created_at,updated_at) VALUES ('profile','Coder','0','0');
      INSERT INTO profile_provider_configs(id,profile_id,provider_id,name,created_at,updated_at)
        VALUES ('config','profile','provider','default','0','0');
      INSERT INTO agents(id,project_id,track_id,profile_id,provider_config_id,name,created_at,updated_at)
        VALUES ('a','p','t','profile','config','Coder','0','0');
      INSERT INTO statuses(id,project_id,label,color,position,created_at,updated_at)
        VALUES ('status','p','New','red',0,'0','0');
      INSERT INTO epics(id,project_id,title,status_id,agent_id,track_id,created_at,updated_at)
        VALUES ('e','p','Work','status','a','t','0','0');
      INSERT INTO sessions(id,agent_id,epic_id,status,started_at,created_at,updated_at)
        VALUES ('s','a','e','running','0','0','0');
    `);
    const { id } = tx.runImmediate(() => store.openRunSync(launch));
    tx.runImmediate(() => store.writeCaptureSync(capture(id)));
    sqlite.exec('DELETE FROM sessions; DELETE FROM agents; DELETE FROM tracks; DELETE FROM epics;');
    expect(store.getRunSync(id)).toMatchObject(launch);
    expect(store.modelRowsSync([id])).toEqual([{ runId: id, ...model }]);
    sqlite.exec("DELETE FROM projects WHERE id='p'");
    expect(store.getRunSync(id)).toBeUndefined();
    expect(store.modelRowsSync([id])).toEqual([]);
  });

  it('opens consecutive ordinals, ends previous runs and drains only pending runs', () => {
    const later = '2026-01-02T00:00:00.000Z';
    const [a, b, c] = tx.runImmediate(() => [
      store.openRunSync(launch),
      store.openRunSync({ ...launch, kind: 'restore', startedAt: later }),
      store.openRunSync({ ...launch, kind: 'rebind', startedAt: later, previousState: 'complete' }),
    ]);
    expect([a.ordinal, b.ordinal, c.ordinal]).toEqual([0, 1, 2]);
    expect(store.currentRunSync('s')).toEqual(c);
    expect(store.pendingRunsSync({ projectId: 'p' })).toEqual([
      {
        ...a,
        updatedAt: expect.any(String),
        revision: 2,
        endedAt: later,
        endReason: 'restore',
        captureState: 'final_pending',
      },
    ]);
    expect(store.getRunSync(b.id)).toMatchObject({ revision: 2, captureState: 'complete' });
    expect(store.projectRunsSync('p', { from: startedAt, to: later }).map((r) => r.id)).toEqual([
      a.id,
    ]);
  });

  it('loses the run when the caller rolls back', () => {
    expect(() =>
      tx.runImmediate(() => {
        store.openRunSync(launch);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(store.currentRunSync('s')).toBeUndefined();
  });

  it('rolls back caller writes when inserting a run fails', () => {
    expect(() =>
      tx.runImmediate(() => {
        sqlite.exec("UPDATE projects SET name='changed'");
        store.openRunSync({ ...launch, projectId: 'missing' });
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(sqlite.prepare("SELECT name FROM projects WHERE id='p'").pluck().get()).toBe('example');
  });

  it('revises on open, binding, capture, close and sealing while keeping last good totals', () => {
    tx.runImmediate(() => {
      const { id, revision } = store.openRunSync({ ...launch, kind: 'fork', sourceKey: null });
      expect(revision).toBe(1);
      store.completeBindingSync(id, { sourceKey, baseline: [1], configuredModel: 'configured' });
      expect(store.getRunSync(id)).toMatchObject({
        revision: 2,
        baseline: [1],
        configuredModel: 'configured',
      });
      store.writeCaptureSync({
        ...capture(id, 2),
        checkpoint: { position: 1 },
        carried: [],
        limitations: ['baseline_unknown'],
      });
      expect(store.getRunSync(id)).toMatchObject({
        revision: 3,
        checkpoint: { position: 1 },
        carried: [],
        baseline: [1],
      });
      store.closeRunSync(id, { endReason: 'stop' });
      expect(store.getRunSync(id)).toMatchObject({ revision: 4, captureState: 'final_pending' });
      store.sealPendingSync({ projectId: 'p', agentIds: ['a'] }, 'source_gone_at_cleanup');
      expect(store.getRunSync(id)).toMatchObject({
        revision: 5,
        captureState: 'partial',
        lastGood: [model],
        limitations: ['baseline_unknown', 'source_gone_at_cleanup'],
      });
      expect(store.modelRowsSync([id])).toEqual([{ runId: id, ...model }]);
    });
  });

  it('gives an ended run its first source only while it is the latest unsealed run', () => {
    const unbound = { ...launch, sourceKey: null };
    tx.runImmediate(() => {
      const pending = store.openRunSync(unbound);
      store.closeRunSync(pending.id, { endReason: 'stop' });
      expect(store.completeBindingSync(pending.id, { sourceKey })).toBe(true);
      expect(store.getRunSync(pending.id)).toMatchObject({
        captureState: 'final_pending',
        sourceKey,
        revision: 3,
      });

      const replaced = store.openRunSync({ ...unbound, sessionId: 'replaced' });
      store.closeRunSync(replaced.id, { endReason: 'stop' });
      store.openRunSync({ ...unbound, sessionId: 'replaced', kind: 'restore' });
      const sealed = store.openRunSync({ ...unbound, sessionId: 'sealed' });
      store.closeRunSync(sealed.id, { endReason: 'stop', state: 'partial' });
      for (const id of [replaced.id, sealed.id]) {
        const before = store.getRunSync(id);
        expect(store.completeBindingSync(id, { sourceKey })).toBe(false);
        expect(store.getRunSync(id)).toEqual(before);
      }
    });
  });

  it.each([{ sessionIds: ['s'] }, { agentIds: ['a'] }, { trackId: 't' }])(
    'seals only open runs matching %j',
    (filter) => {
      tx.runImmediate(() => {
        const target = store.openRunSync(launch);
        const other = store.openRunSync({
          ...launch,
          sessionId: 'other',
          agentId: 'other',
          trackId: null,
        });
        expect(store.sealPendingSync({ projectId: 'p', ...filter }, 'source_gone_at_cleanup')).toBe(
          1,
        );
        expect(store.getRunSync(target.id)).toMatchObject({
          captureState: 'partial',
          revision: 2,
          endedAt: expect.any(String),
        });
        expect(store.getRunSync(other.id)).toEqual(other);
        expect(store.sealPendingSync({ projectId: 'p' }, 'owner_lost')).toBe(1);
        expect(store.getRunSync(target.id)?.limitations).toEqual(['source_gone_at_cleanup']);
      });
    },
  );

  it('replaces pending totals once and discards a late result at the same revision', () => {
    const { id } = tx.runImmediate(() => store.openRunSync(launch));
    tx.runImmediate(() => store.writeCaptureSync(capture(id)));
    const next = tx.runImmediate(() => store.openRunSync({ ...launch, kind: 'rebind' }));
    const replacement = { ...model, model: 'other', output: 9 };
    const stale = capture(id, 3);
    expect(
      tx.runImmediate(() =>
        store.writeCaptureSync({ ...stale, models: [replacement], lastGood: [replacement] }),
      ),
    ).toBe(true);
    expect(tx.runImmediate(() => store.writeCaptureSync(stale))).toBe(false);
    expect(store.getRunSync(id)).toMatchObject({ revision: 4, lastGood: [replacement] });
    expect(store.modelRowsSync([id, next.id])).toEqual([{ runId: id, ...replacement }]);
    expect(store.currentRunSync('s')).toEqual(next);
  });

  it.each(['wrong source', 'stale revision', 'complete', 'partial', 'unavailable', 'frozen'])(
    'discards a capture for %s without changing either table',
    (reason) => {
      const { id } = tx.runImmediate(() => store.openRunSync(launch));
      const state =
        reason === 'complete' || reason === 'partial' || reason === 'unavailable'
          ? reason
          : undefined;
      tx.runImmediate(() => store.writeCaptureSync({ ...capture(id), state }));
      const before = store.getRunSync(id);
      if (reason === 'frozen') gate.markFrozen('p', startedAt);
      const attempt = {
        ...capture(id, reason === 'stale revision' ? 1 : 2),
        sourceKey: reason === 'wrong source' ? 'b'.repeat(64) : sourceKey,
        models: [],
        lastGood: [],
      };
      expect(tx.runImmediate(() => store.writeCaptureSync(attempt))).toBe(false);
      expect(store.getRunSync(id)).toEqual(before);
      expect(store.modelRowsSync([id])).toEqual([{ runId: id, ...model }]);
    },
  );

  it('rolls back the revision and replacement on a duplicate model key', () => {
    const { id } = tx.runImmediate(() => store.openRunSync(launch));
    tx.runImmediate(() => store.writeCaptureSync(capture(id)));
    expect(() =>
      tx.runImmediate(() => store.writeCaptureSync({ ...capture(id, 2), models: [model, model] })),
    ).toThrow(/UNIQUE/);
    expect(store.getRunSync(id)?.revision).toBe(2);
    expect(store.modelRowsSync([id])).toEqual([{ runId: id, ...model }]);
  });

  describe('run times and links', () => {
    const at = (hour: number, date = '2026-01-01') =>
      `${date}T${String(hour).padStart(2, '0')}:00:00.000Z`;
    const run = (startedAt: string, sessionId = 's') =>
      tx.runImmediate(() => store.openRunSync({ ...launch, sessionId, startedAt })).id;
    let segments: number;
    function segment(
      epicId: string | null,
      startedAt: string,
      ms: number,
      {
        sessionId = 's',
        closedAt = startedAt as string | null,
        batch = null as string | null,
      } = {},
    ) {
      sqlite
        .prepare(
          `INSERT INTO epic_time_segments(id,project_id,epic_id,team_batch_id,session_id_snapshot,
            agent_id_snapshot,agent_name_snapshot,started_at,last_activity_at,closed_at,duration_ms,
            created_at,updated_at) VALUES (?,'p',?,?,?,'a','Coder',?,?,?,?,'0','0')`,
        )
        .run(`seg-${segments++}`, epicId, batch, sessionId, startedAt, startedAt, closedAt, ms);
    }
    function epic(id: string, kind: string | null, parentId: string | null = null) {
      sqlite
        .prepare(
          `INSERT INTO epics(id,project_id,title,status_id,kind,parent_id,created_at,updated_at)
           VALUES (?,'p',?,'status',?,?,'0','0')`,
        )
        .run(id, id, kind, parentId);
    }
    function history(
      fact: string,
      epicId: string,
      { kind = 'phase', source = null, runId = null, detail = null }: Record<string, string | null>,
    ) {
      const id = `${fact}-${epicId}-${runId}`;
      sqlite
        .prepare(
          `INSERT INTO work_events(id,project_id,source_event_id,recorded_at,occurred_at,fact,epic_id,
            root_epic_id,root_kind,remediates_epic_id,actor_run_id,detail_json)
           VALUES (?,'p',?,'0','0',?,?,?,?,?,?,?)`,
        )
        .run(id, id, fact, epicId, epicId, kind, source, runId, detail);
    }
    beforeEach(() => {
      segments = 0;
      sqlite.exec(`INSERT INTO statuses(id,project_id,label,color,position,created_at,updated_at)
        VALUES ('status','p','New','red',0,'0','0')`);
      epic('phase', 'phase');
      epic('fix', 'remediation');
      history('epic_created', 'fix', { kind: 'remediation', source: 'phase' });
    });

    it('gives a segment to the latest run that started at or before it', () => {
      const first = run(at(10));
      run(at(12));
      // The same start as the run before it: the higher ordinal wins.
      const restored = run(at(12));
      const other = run(at(20), 'other');
      segment('phase', at(9), 1);
      segment('phase', at(10), 2);
      segment('phase', at(11), 4);
      segment('phase', at(12), 8);
      segment('phase', at(13), 16);
      segment('phase', at(0, '2026-01-02'), 32);
      segment('phase', at(20), 64, { sessionId: 'other' });
      segment('phase', at(20), 128, { sessionId: 'no-run' });

      const time = (runId: string, ms: number, day = '2026-01-01') => ({
        runId,
        phaseId: 'phase',
        correction: false,
        day,
        ms,
      });
      const rows = store.listRunTimes('p');
      expect(rows).toHaveLength(4);
      expect(rows).toEqual(
        expect.arrayContaining([
          time(first, 6),
          time(restored, 24),
          time(restored, 32, '2026-01-02'),
          time(other, 64),
        ]),
      );
    });

    it.each([
      ['a phase', 'phase', 'phase', false],
      ['a task', 'task', 'phase', false],
      ['a remediation epic', 'fix', 'phase', true],
      ['a task of a remediation epic', 'fix-task', 'phase', true],
      ['a remediation epic with no recorded source', 'unknown-fix', null, true],
      ['a backlog epic', 'backlog', null, false],
      ['no epic', null, null, false],
    ])('resolves the phase and the correction flag of time on %s', (_, epicId, phaseId, flag) => {
      epic('task', null, 'phase');
      epic('fix-task', null, 'fix');
      epic('unknown-fix', 'remediation');
      epic('backlog', 'backlog');
      const runId = run(at(10));
      segment(epicId, at(11), 5);

      expect(store.listRunTimes('p')).toEqual([
        { runId, phaseId, correction: flag, day: '2026-01-01', ms: 5 },
      ]);
    });

    it('leaves out open segments, segments of an open team batch and segments with no time', () => {
      sqlite.exec(`INSERT INTO epic_time_team_batches(id,project_id,team_id_snapshot,
        team_name_snapshot,lead_agent_id_snapshot,lead_agent_name_snapshot,started_at,created_at,
        updated_at) VALUES ('batch','p','team','Team','lead','Lead','0','0','0')`);
      run(at(10));
      segment('phase', at(11), 5, { closedAt: null });
      segment('phase', at(11), 5, { batch: 'batch' });
      segment('phase', at(11), 0);

      expect(store.listRunTimes('p')).toEqual([]);
    });

    it.each(['{"settledTimeMs":5}', 'not json', null])(
      'gives no split for a deleted epic with the detail %s',
      (detail) => {
        history('epic_deleted', 'gone', { detail });
        expect(store.listRunTimes('p')).toEqual([]);
      },
    );

    it('marks a phase that a run is linked to only through remediation epics', () => {
      history('epic_updated', 'fix', { kind: 'remediation', runId: 'only-fix' });
      history('epic_updated', 'fix', { kind: 'remediation', runId: 'both' });
      history('epic_updated', 'phase', { runId: 'both' });

      expect(store.listRunLinks('p', { runIds: ['both', 'only-fix'] })).toEqual([
        { runId: 'both', phaseIds: ['phase'], correctionPhaseIds: [] },
        { runId: 'only-fix', phaseIds: ['phase'], correctionPhaseIds: ['phase'] },
      ]);
    });

    it.each([
      ['a remediation', ['fix'], true],
      ['a task of a remediation', ['fix-task'], true],
      ['a removed remediation', ['removed-fix'], true],
      ['the phase and a remediation', ['phase', 'fix'], false],
      ['a task of the phase', ['phase-task'], false],
    ])('marks a review that covers only %s', (_, covered, correction) => {
      epic('fix-task', null, 'fix');
      epic('phase-task', null, 'phase');
      const root = { 'fix-task': 'fix', 'phase-task': 'phase' } as Record<string, string>;
      for (const id of Object.keys(root)) {
        history('epic_created', id, {});
        sqlite.prepare('UPDATE work_events SET root_epic_id=? WHERE epic_id=?').run(root[id], id);
      }
      history('epic_created', 'removed-fix', { kind: 'remediation', source: 'phase' });
      const fact = sqlite.prepare(
        `INSERT INTO gate_events(id,project_id,recorded_at,fact,request_id,epic_id,phase_root_id,run_id)
         VALUES (?,'p','0',?,'request',?,?,?)`,
      );
      for (const id of covered) fact.run(id, 'request_epic', id, 'phase', null);
      fact.run('sent', 'request', null, null, 'sender');
      fact.run('answered', 'reply', null, null, 'reviewer');

      const link = { phaseIds: ['phase'], correctionPhaseIds: correction ? ['phase'] : [] };
      const expected = ['reviewer', 'sender'].map((runId) => ({ runId, ...link }));
      expect(store.listRunLinks('p', { runIds: ['sender', 'reviewer'] })).toEqual(expected);
      expect(store.listRunLinks('p', { phaseId: 'phase' })).toEqual(expected);
    });
  });
});
