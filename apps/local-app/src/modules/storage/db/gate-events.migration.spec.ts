import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { join } from 'node:path';

// A populated pre-upgrade database catches migration errors that a fresh snapshot misses.
describe('gate event migrations', () => {
  const migrations = readMigrationFiles({
    migrationsFolder: join(__dirname, '../../../../drizzle'),
  });
  let db: Database.Database;

  /** One transaction, as in the Drizzle migrator. */
  const migrate = (statements: readonly string[]) =>
    db.transaction(() => {
      for (const statement of statements) db.exec(statement);
    })();
  const insert = (id: string, fact: string, extra: Record<string, unknown> = {}) => {
    const row = { id, project_id: 'p', recorded_at: 't', fact, ...extra };
    const columns = Object.keys(row);
    return db
      .prepare(
        `INSERT INTO gate_events(${columns}) VALUES(${columns.map((column) => '@' + column)})`,
      )
      .run(row).changes;
  };
  const rows = () =>
    db.prepare('SELECT * FROM gate_events ORDER BY id').all() as Record<string, unknown>[];
  const indexes = () =>
    db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='gate_events' AND sql NOT NULL ORDER BY name",
      )
      .all() as { name: string; sql: string }[];
  const tables = () =>
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all();
  const cascade = [
    expect.objectContaining({ from: 'project_id', table: 'projects', on_delete: 'CASCADE' }),
  ];
  /** Last in a test: deletes the project. */
  const expectCheckAndCascade = () => {
    expect(() => insert('unknown-fact', 'other')).toThrow(/CHECK/);
    expect(db.pragma('foreign_key_list(gate_events)')).toEqual(cascade);
    db.pragma('foreign_keys=ON');
    db.exec("DELETE FROM projects WHERE id='p'");
    expect(rows()).toEqual([]);
  };

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys=OFF');
    for (const migration of migrations.slice(0, 113))
      for (const statement of migration.sql) db.exec(statement);
    db.exec(
      "INSERT INTO projects(id,name,root_path,created_at,updated_at) VALUES('p','project','/tmp/p','t','t')",
    );
    migrate(migrations[113].sql);
  });
  afterEach(() => db.close());

  it('upgrades 0112 with the project intact and rejects unknown gate facts', () => {
    expect(insert('1', 'triage')).toBe(1);
    expect(() => insert('2', 'finding')).toThrow(/CHECK/);
    expect(db.pragma('foreign_key_list(gate_events)')).toEqual(cascade);
  });

  describe('with rows', () => {
    const request = { request_id: 'request', agent_id: 'agent' };

    beforeEach(() => {
      insert('request', 'request', {
        ...request,
        ref: 'rv-00000001',
        kind: 'code_review',
        mode: 'recheck',
        request_key: 'key',
        plan_label: 'plan',
        track_id: 'track',
        agent_name: 'Agent',
        agent_role: 'coder',
        session_id: 'session',
        run_id: 'run',
        direct_fix: 1,
        tier: 'tier',
        detail_json: '{}',
      });
      insert('member', 'request_epic', { ...request, epic_id: 'epic', phase_root_id: 'phase' });
      insert('delivery', 'delivery', { ...request, attempt_id: 'try', outcome: 'delivered' });
      insert('reply', 'reply', { ...request, decision: 'approved' });
      insert('triage', 'triage', { phase_root_id: 'phase', direct_fix: 1 });
    });

    it('0114 keeps the rows, the indexes and the cascade, and accepts the finding facts', () => {
      const before = rows();
      const oldIndexes = indexes();
      const oldTables = tables();
      migrate(migrations[114].sql);
      expect(rows()).toEqual(before.map((row) => ({ ...row, finding_id: null, event: null })));
      expect(indexes()).toEqual(expect.arrayContaining(oldIndexes));
      expect(tables()).toEqual(oldTables);

      expect(insert('finding', 'finding')).toBe(1);
      expect(insert('event', 'finding_event', { event: 'verified' })).toBe(1);
      expect(() => insert('unknown-event', 'finding_event', { event: 'other' })).toThrow(/CHECK/);
      expectCheckAndCascade();
    });

    it('0114 leaves the old table and its rows when the copy loses a row', () => {
      const before = rows();
      const oldIndexes = indexes();
      const oldTables = tables();
      const lossy = migrations[114].sql.flatMap((statement) =>
        statement.includes('INSERT INTO `__new_gate_events`')
          ? [statement, "DELETE FROM __new_gate_events WHERE id='reply'"]
          : [statement],
      );
      expect(() => migrate(lossy)).toThrow(/CHECK/);
      expect(rows()).toEqual(before);
      expect(indexes()).toEqual(oldIndexes);
      expect(tables()).toEqual(oldTables);
    });

    it('0115 drops the unused columns and keeps the rows, the other indexes and the cascade', () => {
      migrate(migrations[114].sql);
      insert('finding', 'finding', {
        ...request,
        ref: 'C1',
        tier: 'critical',
        finding_id: 'earlier',
      });
      insert('event', 'finding_event', {
        epic_id: 'epic',
        finding_id: 'finding',
        event: 'verified',
      });
      const before = rows();
      const oldIndexes = indexes();
      const oldTables = tables();
      migrate(migrations[115].sql);

      for (const row of before)
        for (const column of [
          'mode',
          'request_key',
          'plan_label',
          'direct_fix',
          'detail_json',
          'finding_id',
          'event',
        ])
          delete row[column];
      expect(rows()).toEqual(before);
      // The other three indexes used a dropped column.
      expect(indexes()).toEqual(
        oldIndexes.filter(({ sql }) => !/`request_key`|`finding_id`/.test(sql)),
      );
      expect(tables()).toEqual(oldTables);
      expectCheckAndCascade();
    });
  });
});
