import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { EpicTimeService } from '../../epic-time/services/epic-time.service';
import { EpicTimeStore } from '../../epic-time/services/epic-time.store';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ProjectFreezeService } from './project-freeze.service';

const firstAt = '2026-09-22T10:00:00.000Z';
const secondAt = '2026-09-22T11:00:00.000Z';
const frozenError = { statusCode: 423, code: 'PROJECT_FROZEN' };

// Migrated SQLite is the smallest layer that exercises both the durable row and FIFO admission.
describe('ProjectFreezeService', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let gate: ProjectWriteGate;
  let freeze: ProjectFreezeService;
  let runner: TransactionRunner;
  let projectId: string;

  beforeEach(async () => {
    database = createTestDatabase();
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(database.db, undefined, undefined, gate);
    freeze = new ProjectFreezeService(storage, gate);
    runner = new TransactionRunner(database.sqlite);
    const project = await storage.createProject({
      name: 'Project',
      description: null,
      rootPath: '/tmp/freeze-test',
      isTemplate: false,
    });
    projectId = project.id;
  });

  afterEach(() => {
    jest.useRealTimers();
    database.sqlite.close();
  });

  async function expectQueuedRefusal(write: () => Promise<unknown>): Promise<void> {
    const { held, release } = holdTransactionAdmission(database.sqlite);
    try {
      const frozen = freeze.freeze(projectId);
      const refused = expect(write()).rejects.toMatchObject(frozenError);
      release();
      const [result] = await Promise.all([frozen, refused]);
      expect(await storage.listFrozenProjects()).toEqual([result]);
    } finally {
      release();
      await held;
    }
  }

  async function seedAgent(): Promise<string> {
    const provider = await storage.createProvider({ name: 'codex' });
    const profile = await storage.createAgentProfile({ projectId, name: 'Coder' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    return (
      await storage.createAgent({
        name: 'Agent',
        projectId,
        profileId: profile.id,
        providerConfigId: config.id,
      })
    ).id;
  }

  it('rejects a queued session restore claim after freeze commits', async () => {
    const agentId = await seedAgent();
    database.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, started_at, created_at, updated_at)
       VALUES ('session', ?, 'stopped', ?, ?, ?)`,
      )
      .run(agentId, firstAt, firstAt, firstAt);
    const row = database.sqlite.prepare("SELECT * FROM sessions WHERE id = 'session'");
    const before = row.get();
    const sessions = new SessionRowStore(database.db);

    await expectQueuedRefusal(() =>
      sessions.claimRestore({
        sessionId: 'session',
        ownerId: agentId,
        targetId: agentId,
        tmuxSessionName: 'tmux-session',
        now: secondAt,
        admit: () => gate.assertWritable(projectId),
      }),
    );

    expect(row.get()).toEqual(before);
  });

  it.each(['community', 'local'] as const)(
    'rejects a queued %s skill source with an explicitly selected frozen project',
    async (kind) => {
      const options = { existingProjects: { mode: 'selected' as const, projectIds: [projectId] } };
      const snapshot = () =>
        ['community_skill_sources', 'local_skill_sources', 'source_project_enabled'].map((table) =>
          database.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        );
      const before = snapshot();

      await expectQueuedRefusal(() =>
        kind === 'community'
          ? storage.createCommunitySkillSource(
              {
                name: 'community',
                repoOwner: 'owner',
                repoName: 'skills',
                branch: 'main',
              },
              options,
            )
          : storage.createLocalSkillSource({ name: 'local', folderPath: '/tmp/local' }, options),
      );

      expect(snapshot()).toEqual(before);
    },
  );

  it.each(['assignAgentTimeBuffer', 'resetAgentTimeBuffer'] as const)(
    'rejects a queued %s when the project freezes before its transaction',
    async (method) => {
      const agentId = await seedAgent();
      const status = (await storage.listStatuses(projectId)).items[0];
      const epic = await storage.createEpic({
        projectId,
        title: 'Target',
        statusId: status.id,
        description: null,
        data: null,
        tags: [],
      });
      database.sqlite
        .prepare(
          `INSERT INTO epic_time_segments
          (id, project_id, session_id_snapshot, agent_id_snapshot, agent_name_snapshot,
           started_at, last_activity_at, closed_at, duration_ms, created_at, updated_at)
         VALUES ('segment', ?, 'session', ?, 'Agent', ?, ?, ?, 60000, ?, ?)`,
        )
        .run(projectId, agentId, firstAt, secondAt, secondAt, secondAt, secondAt);
      const store = new EpicTimeStore(database.db);
      const publish = jest.fn();
      const time = new EpicTimeService(store, { publish } as never, gate);
      const { capturedAt, items } = store.listAgentTimeBuffers(projectId);
      const item = items[0];
      if (!capturedAt || !item) throw new Error('Expected a captured agent time buffer');
      const input = {
        projectId,
        agentId,
        targetEpicId: epic.id,
        capturedAt,
        snapshotToken: item.snapshotToken,
      };
      const row = database.sqlite.prepare("SELECT * FROM epic_time_segments WHERE id = 'segment'");
      const before = row.get();

      await expectQueuedRefusal(() => time[method](input));

      expect(row.get()).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it('publishes the thaw and refreeze in commit order before admitting queued writers', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse(firstAt));
    await freeze.freeze(projectId);
    jest.setSystemTime(Date.parse(secondAt));

    const { held, release } = holdTransactionAdmission(database.sqlite);
    try {
      const thawed = freeze.thaw(projectId);
      const whenThawed = expect(
        runner.runImmediateQueued(() => gate.assertWritable(projectId)),
      ).resolves.toBeUndefined();
      const refrozen = freeze.freeze(projectId);
      const whenRefrozen = expect(
        runner.runImmediateQueued(() => gate.assertWritable(projectId)),
      ).rejects.toMatchObject(frozenError);
      release();

      const [, , result] = await Promise.all([thawed, whenThawed, refrozen, whenRefrozen]);
      expect(result.frozenAt).toBe(secondAt);
      expect(gate.getFrozenAt(projectId)).toBe(secondAt);
      expect(await storage.listFrozenProjects()).toEqual([result]);
    } finally {
      release();
      await held;
    }
  });

  it.each([false, true])(
    'leaves the gate unchanged after a failed freeze commit (import hold=%s)',
    async (withHold) => {
      database.sqlite.exec(`
      CREATE TABLE freeze_check (
        project_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER fail_freeze_commit AFTER UPDATE OF frozen_at ON projects
      WHEN NEW.frozen_at IS NOT NULL
      BEGIN
        INSERT INTO freeze_check (project_id) VALUES ('unknown project');
      END;
    `);
      const { held, release } = holdTransactionAdmission(database.sqlite);
      try {
        const failed = expect(freeze.freeze(projectId)).rejects.toThrow(
          'FOREIGN KEY constraint failed',
        );
        const holdAt = withHold ? freeze.hold(projectId, firstAt) : null;
        release();
        await failed;

        expect(holdAt).toBe(withHold ? firstAt : null);
        expect(gate.getFrozenAt(projectId)).toBe(holdAt);
        expect(await storage.listFrozenProjects()).toEqual([]);
      } finally {
        release();
        await held;
      }
    },
  );

  it('preserves the first committed timestamp across concurrently queued freezes', async () => {
    jest.useFakeTimers();
    const { held, release } = holdTransactionAdmission(database.sqlite);
    try {
      jest.setSystemTime(Date.parse(firstAt));
      const first = freeze.freeze(projectId);
      jest.setSystemTime(Date.parse(secondAt));
      const second = freeze.freeze(projectId);
      release();

      const original = { projectId, frozenAt: firstAt };
      await expect(Promise.all([first, second])).resolves.toEqual([original, original]);
      expect(await storage.listFrozenProjects()).toEqual([original]);
      expect(gate.getFrozenAt(projectId)).toBe(firstAt);
    } finally {
      release();
      await held;
    }
  });

  it('restores persisted freezes on startup', async () => {
    await storage.setProjectFrozen(projectId, firstAt);
    const bootedGate = new ProjectWriteGate();
    bootedGate.bindStorage(storage);

    await bootedGate.onModuleInit();

    expect(bootedGate.getFrozenAt(projectId)).toBe(firstAt);
    expect(() => bootedGate.assertWritable(projectId)).toThrow(
      expect.objectContaining(frozenError),
    );
  });

  it('holds and forgets a freeze in memory without writing the project row', async () => {
    expect(freeze.hold(projectId, firstAt)).toBe(firstAt);
    expect(freeze.hold(projectId, secondAt)).toBe(firstAt);
    expect(() => freeze.assertWritable(projectId)).toThrow(expect.objectContaining(frozenError));
    expect(await storage.listFrozenProjects()).toEqual([]);

    freeze.forget(projectId);

    expect(freeze.isFrozen(projectId)).toBe(false);
    expect(await storage.listFrozenProjects()).toEqual([]);
  });

  it('keeps the import hold timestamp when a freeze is persisted', async () => {
    freeze.hold(projectId, firstAt);

    const result = await freeze.freeze(projectId);

    expect(result.frozenAt).toBe(firstAt);
    expect(await storage.listFrozenProjects()).toEqual([result]);
  });
});
