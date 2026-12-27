import type Database from 'better-sqlite3';
import {
  type FinalAnswer,
  isReportText,
  MAX_REPORT_ID_BYTES,
} from '../../sessions/services/agent-report-text';
import {
  inspectOpencodeDb,
  hasOpencodeV2Parts,
  opencodeV2ContentSql,
  V2_MESSAGE_PARTS,
  parseOpencodeJson,
  withOpencodeDb,
  type OpencodeLayout,
} from './opencode-sqlite.db';

const PAGE_ROWS = 32;
const MAX_PARTS = 128;
const MAX_BYTES = 4 * 1024 * 1024;
const OPTIONS = { busyTimeoutMs: 20, openRetries: 0 };

interface Position {
  id: string;
  created: number;
}
export interface OpenCodeCursor extends Position {
  layout: OpencodeLayout;
  streaming: boolean;
}
interface MessageRow extends Position {
  type: string | null;
  parts: string | null;
  data: string | null;
}
interface Page {
  cursor?: OpenCodeCursor;
  finals: FinalAnswer[];
  hasMore: boolean;
}

function visibleText(parts: unknown[]): string | null {
  if (parts.length > MAX_PARTS) return null;
  const text: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object' || !('type' in part)) return null;
    if (part.type === 'compaction') return null;
    if (part.type === 'tool') {
      const state = 'state' in part ? part.state : null;
      if (
        !state ||
        typeof state !== 'object' ||
        !('status' in state) ||
        state.status !== 'completed'
      ) {
        return null;
      }
      // Text before the last tool describes work in progress, even in a stop row.
      text.length = 0;
      continue;
    }
    if (
      part.type !== 'text' ||
      ('synthetic' in part && part.synthetic) ||
      ('ignored' in part && part.ignored)
    ) {
      continue;
    }
    if ('text' in part && typeof part.text === 'string') text.push(part.text);
  }
  const value = text.join('\n');
  return isReportText(value) ? value : null;
}

function preparePartQuery(db: Database.Database) {
  return db.prepare<[string, string], { data: string | null }>(`
    SELECT CASE WHEN length(CAST(data AS BLOB)) <= ${MAX_BYTES} THEN data END AS data
    FROM part WHERE message_id = ? AND session_id = ? ORDER BY id LIMIT ${MAX_PARTS + 1}`);
}

function readParts(rows: Iterable<{ data: string | null }>, budget: { bytes: number }): unknown[] {
  const parts: unknown[] = [];
  let bytes = 0;
  for (const { data } of rows) {
    if (!data || parts.length === MAX_PARTS) return [];
    const size = Buffer.byteLength(data);
    budget.bytes += size;
    bytes += size;
    if (bytes > MAX_BYTES) {
      return [];
    }
    parts.push(parseOpencodeJson(data));
  }
  return parts;
}

/** Both layouts index (session_id, time_created, id). The newest streaming message
 * can complete in place, so revisit that row without reopening a fenced history row. */
export function readOpenCodeFinals(
  path: string,
  sessionId: string,
  startedAt: number,
  previous: OpenCodeCursor | undefined,
  fence: boolean,
): Page {
  const { holder: layout } = inspectOpencodeDb(path, sessionId, OPTIONS);
  if (!layout) throw new Error('OpenCode session unavailable');
  const table = layout === 'v1' ? 'message' : 'session_message';
  return withOpencodeDb(path, OPTIONS, (db) =>
    db.transaction((): Page => {
      const page: Page = { finals: [], hasMore: false };
      if (
        fence ||
        (previous &&
          (previous.layout !== layout ||
            !db
              .prepare(`SELECT 1 FROM ${table} WHERE session_id=? AND time_created=? AND id=?`)
              .get(sessionId, previous.created, previous.id)))
      ) {
        const last = db
          .prepare<[string], Position>(
            `SELECT id, time_created AS created FROM ${table}
        WHERE session_id=? ORDER BY time_created DESC,id DESC LIMIT 1`,
          )
          .get(sessionId);
        if (last) page.cursor = { ...last, layout, streaming: false };
        return page;
      }
      page.cursor = previous;
      // Bound the bytes before aggregating, including when a single tool output is huge.
      const partsSql = opencodeV2ContentSql(
        layout === 'v2' && hasOpencodeV2Parts(db),
        `SELECT CASE WHEN count(*) <= ${MAX_PARTS} AND sum(size) <= ${MAX_BYTES}
          THEN (SELECT json_group_array(p.data ORDER BY p.ordinal) ${V2_MESSAGE_PARTS})
          ELSE '[]' END
         FROM (SELECT length(CAST(p.data AS BLOB)) AS size ${V2_MESSAGE_PARTS} LIMIT ${MAX_PARTS + 1})`,
        'NULL',
      );
      const rows = db.prepare<[string, number, string], MessageRow>(`
      SELECT id,time_created AS created,${partsSql} AS parts,${layout === 'v2' ? 'type' : 'NULL'} AS type,
        CASE WHEN length(CAST(data AS BLOB)) <= ${MAX_BYTES} THEN data END AS data
      FROM ${table} m WHERE session_id=? AND (time_created,id) ${previous?.streaming ? '>=' : '>'} (?,?)
      ORDER BY time_created,id LIMIT ${PAGE_ROWS + 1}`);
      const budget = { bytes: 0 };
      let partQuery: ReturnType<typeof preparePartQuery> | undefined;
      let count = 0;
      for (const row of rows.iterate(
        sessionId,
        previous?.created ?? startedAt,
        previous?.id ?? '',
      )) {
        if (count++ >= PAGE_ROWS || budget.bytes >= MAX_BYTES) {
          // A successor proves this is no longer the streaming tail. Do not spend
          // the next page rereading a single record that filled the byte budget.
          if (page.cursor) page.cursor.streaming = false;
          page.hasMore = true;
          break;
        }
        page.cursor = { id: row.id, created: row.created, layout, streaming: false };
        if (
          !row.data ||
          row.created < startedAt ||
          !row.id ||
          Buffer.byteLength(row.id) > MAX_REPORT_ID_BYTES
        ) {
          continue;
        }
        budget.bytes += Buffer.byteLength(row.data);
        const data = parseOpencodeJson<Record<string, unknown>>(row.data);
        if (
          !data ||
          (layout === 'v1' ? data.role : row.type) !== 'assistant' ||
          data.error ||
          data.summary ||
          data.synthetic ||
          data.ignored ||
          data.isMeta ||
          data.isSidechain
        ) {
          continue;
        }
        if (data.status !== undefined && data.status !== 'completed') {
          page.cursor.streaming = data.status === 'running' || data.status === 'streaming';
          continue;
        }
        const completed =
          data.time && typeof data.time === 'object' && 'completed' in data.time
            ? data.time.completed
            : undefined;
        if (
          data.finish !== 'stop' ||
          typeof completed !== 'number' ||
          completed < row.created ||
          !Number.isFinite(new Date(completed).getTime())
        ) {
          page.cursor.streaming = data.finish == null || data.finish === 'stop';
          continue;
        }
        let parts = data.content;
        if (layout === 'v1') {
          partQuery ??= preparePartQuery(db);
          parts = readParts(partQuery.iterate(row.id, sessionId), budget);
        } else if (row.parts !== null) {
          const values = JSON.parse(row.parts) as string[];
          parts = readParts(
            values.map((data) => ({ data })),
            budget,
          );
        }
        const text = Array.isArray(parts) ? visibleText(parts) : null;
        if (text) {
          page.finals.push({
            turnId: row.id,
            completedAt: new Date(completed).toISOString(),
            text,
          });
        }
      }
      return page;
    })(),
  );
}
