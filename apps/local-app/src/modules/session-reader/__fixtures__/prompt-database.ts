import Database from 'better-sqlite3';

// Timestamp and call fields from Antigravity 1.6.4 and a child question from OpenCode 2.6.7.
export const agyQuestion = Buffer.from(
  'CgsI1pK82QYQnqOTNyKbAQokMTdmYmM2NTUtYmFmMy00YzAxLWFkNTAtMGI4MDE0MDAxN2ZjEgxhc2tfcXVlc3Rpb24aYHsicXVlc3Rpb25zIjpbeyJpc19tdWx0aV9zZWxlY3QiOmZhbHNlLCJvcHRpb25zIjpbIlJlZDEiLCJCbHVlMSJdLCJxdWVzdGlvbiI6IldoaWNoIGNvbG9yIDE/In1dfToDc2ln',
  'base64',
);
export const agyPermission = Buffer.from(
  'CgwInJO82QYQ6sXlkgEijAEKJDc1NDU0MjAwLWZmZGUtNGY4Yi04ZTlhLWU0YmE0Yjk1ZmUzOBILcnVuX2NvbW1hbmQaUnsiQ29tbWFuZExpbmUiOiJ0b3VjaCAvdG1wL29wLXBlcm0teCIsIldhaXRNc0JlZm9yZUFzeW5jIjo1MDAsInRvb2xTdW1tYXJ5IjoibGFiIn06A3NpZw==',
  'base64',
);
export const question = {
  type: 'tool',
  id: 'call_4f32ee6f806f',
  name: 'question',
  executed: false,
  state: {
    status: 'running',
    input: {
      questions: [
        {
          question: 'Which color 8?',
          header: 'Color',
          options: [
            { label: 'Red8', description: 'r' },
            { label: 'Blue8', description: 'b' },
          ],
        },
      ],
    },
    metadata: {},
  },
  time: { created: 1798244764457, ran: 1798244764459 },
};

export const layouts = ['agy', 'inline', 'parts'] as const;
export type Layout = (typeof layouts)[number];

export function promptDatabase(path: string, layout: Layout): Database.Database {
  const db = new Database(path);
  if (layout === 'agy') {
    db.exec(`CREATE TABLE trajectory_meta(cascade_id TEXT);
      INSERT INTO trajectory_meta VALUES ('root');
      CREATE TABLE steps(idx INTEGER PRIMARY KEY,status INTEGER,metadata BLOB);
      CREATE INDEX idx_steps_status ON steps(status);`);
    db.prepare('INSERT INTO steps VALUES (2,9,?)').run(agyQuestion);
  } else {
    db.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY,parent_id TEXT,fork_session_id TEXT,agent TEXT,time_idle INTEGER,time_updated INTEGER);
      CREATE INDEX child ON session_v2(parent_id);
      INSERT INTO session_v2 VALUES ('root',NULL,NULL,'build',1,1),('child','root',NULL,'asker',1,1);
      CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT);
      CREATE INDEX latest ON session_message(session_id,type,seq);
      INSERT INTO session_message VALUES ('m','child','assistant',1,'{"content":[]}');`);
    if (layout === 'parts') {
      db.exec(`CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,call_id TEXT,
        time_created INTEGER,time_updated INTEGER,data TEXT,PRIMARY KEY(message_id,ordinal));`);
      db.prepare("INSERT INTO session_part VALUES ('m','child',0,'tool',?,1,1,?)").run(
        question.id,
        JSON.stringify(question),
      );
    } else {
      db.prepare("UPDATE session_message SET data=? WHERE id='m'").run(
        JSON.stringify({ content: [question] }),
      );
    }
  }
  return db;
}

export function finish(layout: Layout): string {
  if (layout === 'agy') return 'UPDATE steps SET status=3 WHERE idx=2';
  if (layout === 'parts')
    return "UPDATE session_part SET data=json_set(data,'$.state.status','error') WHERE message_id='m'";
  return "UPDATE session_message SET data=json_set(data,'$.content[0].state.status','completed') WHERE id='m'";
}
