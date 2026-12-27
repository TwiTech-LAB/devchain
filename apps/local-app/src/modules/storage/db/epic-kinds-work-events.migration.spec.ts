import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { join } from 'node:path';

// SQLite layer: only a real database shows whether existing rows, foreign keys
// and the new constraints survive the upgrade.
describe('0110 epic kinds and work_events migration', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    const migrations = readMigrationFiles({
      migrationsFolder: join(__dirname, '../../../../drizzle'),
    });
    sqlite.pragma('foreign_keys = OFF');
    for (const migration of migrations.slice(0, 110)) {
      for (const statement of migration.sql) sqlite.exec(statement);
    }
    sqlite.pragma('foreign_keys = ON');
    sqlite.exec(`
      INSERT INTO projects (id, name, root_path, created_at, updated_at)
      VALUES ('project', 'Project', '/tmp/project', 'created', 'updated');
      INSERT INTO statuses (id, project_id, label, color, position, mcp_hidden, created_at, updated_at)
      VALUES ('status', 'project', 'New', '#000000', 0, 0, 'created', 'updated');
      INSERT INTO epics (id, project_id, title, status_id, parent_id, version, created_at, updated_at)
      VALUES
        ('root', 'project', 'Root', 'status', NULL, 1, 'created', 'updated'),
        ('child', 'project', 'Child', 'status', 'root', 1, 'created', 'updated'),
        ('peer', 'project', 'Peer', 'status', NULL, 1, 'created', 'updated');
      INSERT INTO epic_relations (id, left_epic_id, right_epic_id, type, direction, created_at, updated_at)
      VALUES ('relation', 'peer', 'root', 'related', 'none', 'created', 'updated');
    `);
    // `db:migrate` keeps foreign keys on, so dropping a referenced table here would cascade.
    sqlite.transaction(() => {
      for (const statement of migrations[110].sql) sqlite.exec(statement);
    })();
  });

  afterEach(() => sqlite.close());

  const insertWorkEvent = (id: string, epicId: string) =>
    sqlite
      .prepare(
        `INSERT INTO work_events
          (id, project_id, source_event_id, recorded_at, occurred_at, fact, epic_id, root_epic_id)
         VALUES (?, 'project', ?, 'recorded', 'occurred', 'epic_created', ?, ?)`,
      )
      .run(id, `event-${id}`, epicId, epicId);

  it('keeps existing epics unclassified with their relations and foreign keys', () => {
    expect(
      sqlite
        .prepare(
          'SELECT id, parent_id, kind, remediates_epic_id, remediates_task_id FROM epics ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 'child',
        parent_id: 'root',
        kind: null,
        remediates_epic_id: null,
        remediates_task_id: null,
      },
      {
        id: 'peer',
        parent_id: null,
        kind: null,
        remediates_epic_id: null,
        remediates_task_id: null,
      },
      {
        id: 'root',
        parent_id: null,
        kind: null,
        remediates_epic_id: null,
        remediates_task_id: null,
      },
    ]);
    expect(sqlite.prepare('SELECT id FROM epic_relations').all()).toEqual([{ id: 'relation' }]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);

    sqlite.prepare("DELETE FROM epics WHERE id = 'root'").run();
    expect(sqlite.prepare("SELECT parent_id FROM epics WHERE id = 'child'").get()).toEqual({
      parent_id: null,
    });
    expect(sqlite.prepare('SELECT id FROM epic_relations').all()).toEqual([]);
  });

  it('accepts the four kinds and refuses any other value', () => {
    const setKind = sqlite.prepare("UPDATE epics SET kind = ? WHERE id = 'root'");
    for (const kind of ['phase', 'remediation', 'backlog', 'general', null]) {
      expect(setKind.run(kind).changes).toBe(1);
    }
    expect(() => setKind.run('other')).toThrow(/CHECK constraint failed: epics_kind_check/);
  });

  it('keeps work_events rows when their epic is deleted and drops them with the project', () => {
    insertWorkEvent('w1', 'root');
    insertWorkEvent('w2', 'peer');
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO work_events
            (id, project_id, source_event_id, recorded_at, occurred_at, fact, epic_id, root_epic_id)
           VALUES ('w3', 'project', 'event-w1', 'recorded', 'occurred', 'epic_updated', 'root', 'root')`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed: work_events.source_event_id/);

    sqlite.prepare("DELETE FROM epics WHERE id = 'root'").run();
    expect(sqlite.prepare('SELECT id FROM work_events ORDER BY id').all()).toEqual([
      { id: 'w1' },
      { id: 'w2' },
    ]);

    sqlite.prepare("DELETE FROM projects WHERE id = 'project'").run();
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM work_events').get()).toEqual({
      count: 0,
    });
  });

  it('indexes work_events for project-scoped history reads', () => {
    const indexes = (
      sqlite.prepare("PRAGMA index_list('work_events')").all() as Array<{ name: string }>
    ).map((index) => index.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'work_events_source_event_id_unique',
        'work_events_project_recorded_idx',
        'work_events_project_root_idx',
        'work_events_project_epic_idx',
        'work_events_project_remediates_idx',
      ]),
    );
  });
});
