import Database from 'better-sqlite3';
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agyPermission,
  agyQuestion,
  layouts,
  promptDatabase,
  finish,
  question,
} from '../__fixtures__/prompt-database';
import { PROMPT_READERS } from './readers';

// A real database exercises locking, indexed lookups, and the raw protobuf and JSON layouts.
describe.each(layouts)('%s prompt database', (layout) => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'prompt-db-'));
  const path = join(directory.path, 'session.db');
  const reader = () =>
    PROMPT_READERS[layout === 'agy' ? 'agy' : 'opencode']({ path, providerSessionId: 'root' });
  afterAll(() => directory.remove());
  it('observes live WAL changes and leaves the main file, schema and rows intact', async () => {
    const file = join(directory.path, 'wal.db');
    const db = promptDatabase(file, layout);
    const read = PROMPT_READERS[layout === 'agy' ? 'agy' : 'opencode']({
      path: file,
      providerSessionId: 'root',
    });
    try {
      db.pragma('journal_mode=WAL');
      const state = () => ({
        bytes: readFileSync(file),
        schema: db.prepare('SELECT * FROM sqlite_schema').all(),
        rows: db
          .prepare(
            'SELECT * FROM ' +
              (layout === 'agy'
                ? 'steps'
                : layout === 'inline'
                  ? 'session_message'
                  : 'session_part'),
          )
          .all(),
      });
      const before = state();
      const open = await read([]);
      expect(state()).toEqual(before);
      db.exec(finish(layout));
      const after = state();
      expect(after.bytes.equals(before.bytes)).toBe(true);
      const known = [{ ...open!.open[0], requestId: 'entry' }];
      expect(await read(known)).toEqual({
        open: [],
        ended: new Map([['entry', layout === 'parts' ? 'error' : null]]),
      });
      expect(state()).toEqual(after);
      db.close();
      const dormant = readFileSync(file);
      expect((await read(known))?.ended.has('entry')).toBe(true);
      expect(readFileSync(file).equals(dormant)).toBe(true);
    } finally {
      if (db.open) db.close();
    }
  });
  it('checks identity and locks, and only accepts a matching end without changing the source', async () => {
    const read = reader();
    expect(await read([])).toBeNull();
    const db = promptDatabase(path, layout);
    try {
      const before = readFileSync(path);
      const snapshot = await read([]);
      expect(snapshot?.open).toMatchObject([
        {
          kind: 'question',
          id: JSON.stringify(
            layout === 'agy'
              ? ['root', 2, '17fbc655-baf3-4c01-ad50-0b80140017fc']
              : ['child', 'm', question.id],
          ),
          subagent: layout === 'agy' ? null : { id: 'child', type: 'asker' },
          question: {
            parts: [
              {
                text: layout === 'agy' ? 'Which color 1?' : 'Which color 8?',
                multiSelect: false,
                options: [
                  { label: layout === 'agy' ? 'Red1' : 'Red8' },
                  { label: layout === 'agy' ? 'Blue1' : 'Blue8' },
                ],
              },
            ],
          },
        },
      ]);
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(readdirSync(directory.path).filter((name) => name.startsWith('session.db'))).toEqual([
        'session.db',
      ]);
      const known = [{ ...snapshot!.open[0], requestId: 'request' }];
      db.exec('BEGIN EXCLUSIVE');
      expect(await read(known)).toBeNull();
      db.exec('ROLLBACK');
      db.exec(
        layout === 'agy'
          ? "UPDATE trajectory_meta SET cascade_id='other'"
          : "UPDATE session_v2 SET id='other' WHERE id='root'",
      );
      expect(await read(known)).toBeNull();
      db.exec(
        layout === 'agy'
          ? "UPDATE trajectory_meta SET cascade_id='root'"
          : "UPDATE session_v2 SET id='root' WHERE id='other'",
      );
      db.exec('BEGIN');
      db.exec(finish(layout));
      if (layout === 'agy') db.prepare('UPDATE steps SET metadata=?').run(agyPermission);
      else
        db.exec(
          layout === 'parts'
            ? "UPDATE session_part SET data=json_set(data,'$.id','other')"
            : "UPDATE session_message SET data=json_set(data,'$.content[0].id','other')",
        );
      db.exec('COMMIT');
      expect((await read(known))?.ended.size).toBe(0);
      db.exec(layout === 'agy' ? 'DROP TABLE steps' : 'DROP TABLE session_message');
      expect(await read(known)).toBeNull();
    } finally {
      db.close();
    }
  });
});

it('keeps waiting Antigravity steps private when they request permission or have no readable call', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'agy-'));
  const path = join(directory.path, 'session.db');
  const db = promptDatabase(path, 'agy');
  try {
    db.prepare('UPDATE steps SET metadata=?').run(agyPermission);
    db.exec('INSERT INTO steps VALUES (3,9,NULL)');
    const snapshot = await PROMPT_READERS.agy({ path, providerSessionId: 'root' })([]);
    expect(snapshot?.open).toMatchObject([
      { kind: 'permission', tool: 'run_command' },
      { kind: 'permission', tool: '' },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('touch');
  } finally {
    db.close();
    directory.remove();
  }
});

it('ends a waiting Antigravity step without a call only by the state of the same step', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'agy-step-'));
  const path = join(directory.path, 'session.db');
  const db = promptDatabase(path, 'agy');
  try {
    db.exec('UPDATE steps SET metadata=NULL');
    const read = PROMPT_READERS.agy({ path, providerSessionId: 'root' });
    const known = [{ ...(await read([]))!.open[0], requestId: 'step' }];
    expect(known).toMatchObject([{ kind: 'permission', tool: '' }]);
    db.exec('INSERT INTO steps VALUES (3,3,NULL)');
    expect(await read(known)).toMatchObject({ open: [{ id: known[0].id }], ended: new Map() });
    db.exec('DELETE FROM steps WHERE idx=2');
    expect(await read(known)).toEqual({ open: [], ended: new Map() });
    // The same step becomes readable. Its new entry takes over in the same reading.
    db.prepare('INSERT INTO steps VALUES (2,9,?)').run(agyQuestion);
    expect(await read(known)).toMatchObject({
      open: [{ kind: 'question' }],
      ended: new Map([['step', null]]),
    });
    db.exec('UPDATE steps SET status=3, metadata=NULL WHERE idx=2');
    expect(await read(known)).toEqual({ open: [], ended: new Map([['step', null]]) });
  } finally {
    db.close();
    directory.remove();
  }
});

describe.each(['inline', 'parts'] as const)('a running OpenCode question (%s)', (layout) => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'oc-form-'));
  const path = join(directory.path, 'session.db');
  const db = promptDatabase(path, layout);
  const read = PROMPT_READERS.opencode({ path, providerSessionId: 'root' });
  const store = (tool: object) =>
    layout === 'parts'
      ? db.prepare('UPDATE session_part SET data=?').run(JSON.stringify(tool))
      : db.prepare('UPDATE session_message SET data=?').run(JSON.stringify({ content: [tool] }));
  afterAll(() => {
    db.close();
    directory.remove();
  });

  // The two SQLite layouts keep the ordered terminal receipt, including skipped fields
  // and a free response after the chosen options in a multiselect field.
  it.each([
    { answers: [['Blue'], [], []] },
    { answers: [['Blue'], ['Apple', 'Pear, green', 'own, words'], ['my own "words", two']] },
    { answers: [['Blue'], [42], []] },
  ])('reads the question end with $answers', async ({ answers }) => {
    store(question);
    const known = [{ ...(await read([]))!.open[0], requestId: 'entry' }];
    store({ ...question, state: { status: 'completed', metadata: { answers } } });
    const result = await read(known);
    expect(result?.ended.get('entry')).toEqual(answers[1][0] === 42 ? null : answers);
  });

  it.each([
    ['no input', undefined],
    ['a text', 'SECRET'],
    ['another layout', { prompt: 'SECRET' }],
    ['no question', { questions: [] }],
    ['an empty text', { questions: [{ question: '', options: [{ label: 'SECRET' }] }] }],
  ])('holds without its details when it has %s', async (_name, input) => {
    store({ ...question, state: { status: 'running', input } });
    const snapshot = await read([]);
    expect(snapshot?.open).toMatchObject([
      {
        id: JSON.stringify(['child', 'm', question.id]),
        createdAt: question.time.ran,
        question: { text: 'Answer in terminal', parts: [] },
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
    const known = [{ ...snapshot!.open[0], requestId: 'entry' }];
    store({ ...question, state: { status: 'completed', input } });
    expect(await read(known)).toEqual({ open: [], ended: new Map([['entry', null]]) });
  });

  it.each([
    ['its ID', { ...question, id: undefined }],
    ['the name of the tool', { ...question, name: undefined }],
    ['its status', { ...question, state: { input: question.state.input } }],
    ['a readable state', { ...question, state: null }],
  ])('is no complete reading without %s', async (_name, tool) => {
    store(question);
    const known = [{ ...(await read([]))!.open[0], requestId: 'entry' }];
    store(tool);
    expect(await read([])).toBeNull();
    expect(await read(known)).toBeNull();
    // A later message hides the record. The known question still asks for it.
    db.exec("INSERT INTO session_message VALUES ('later','child','assistant',9,'{}')");
    expect(await read([])).toEqual({ open: [], ended: new Map() });
    expect(await read(known)).toBeNull();
    db.exec("DELETE FROM session_message WHERE id='later'");
  });
});

it('checks only the latest assistant per session through depth three, with parts taking precedence', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'oc-tree-'));
  const path = join(directory.path, 'session.db');
  const db = promptDatabase(path, 'parts');
  try {
    const read = PROMPT_READERS.opencode({ path, providerSessionId: 'root' });
    db.exec(`INSERT INTO session_v2 VALUES ('two','child',NULL,'asker',1,1),('three','two',NULL,'asker',1,1),('four','three',NULL,'asker',1,1);
   INSERT INTO session_message VALUES ('idle','child','idle',2,'{}');`);
    db.prepare(
      `INSERT INTO session_message SELECT id,id,'assistant',1,? FROM session_v2 WHERE id!='child'`,
    ).run(JSON.stringify({ content: [{ ...question, name: 'shell' }, question] }));
    db.prepare("UPDATE session_message SET data=? WHERE id='m'").run(
      JSON.stringify({ content: [{ ...question, id: 'shadow' }] }),
    );
    const snapshot = await read([]);
    expect(snapshot?.open.map((p) => p.subagent?.id ?? 'root').sort()).toEqual([
      'child',
      'root',
      'three',
      'two',
    ]);
    expect(snapshot?.open.find((p) => p.subagent?.id === 'child')?.id).toBe(
      JSON.stringify(['child', 'm', question.id]),
    );
    db.exec("INSERT INTO session_message VALUES ('later','child','assistant',3,'{}')");
    expect((await read([]))?.open.map((p) => p.subagent?.id ?? 'root').sort()).toEqual([
      'root',
      'three',
      'two',
    ]);
  } finally {
    db.close();
    directory.remove();
  }
});

it('does not interpret an OpenCode 1 database as an empty v2 session', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'oc-v1-'));
  const path = join(directory.path, 'session.db');
  const db = new Database(path);
  try {
    db.exec(
      "CREATE TABLE session(id TEXT PRIMARY KEY,time_updated INTEGER); INSERT INTO session VALUES ('root',1)",
    );
    expect(await PROMPT_READERS.opencode({ path, providerSessionId: 'root' })([])).toBeNull();
  } finally {
    db.close();
    directory.remove();
  }
});
