import { z } from 'zod';
import type { LogPrompt, NativeQuestion, LogPromptEnd } from '../../hooks/services/log-prompt';
import { MAX_CHILD_DEPTH } from '../../session-usage/native-child-opencode';
import {
  hasOpencodeV2Parts,
  inspectOpencodeConnection,
  opencodeV2ContentSql,
  V2_MESSAGE_PARTS,
} from '../readers/opencode-sqlite.db';
import { sqliteReader } from './sqlite';
import type { PromptSource } from './types';

const form = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().min(1),
        header: z.string().optional(),
        multiple: z.boolean().default(false),
        options: z
          .array(z.object({ label: z.string(), description: z.string().default('') }))
          .default([]),
      }),
    )
    .min(1),
});

// A person can leave a part blank, or add own words alongside multiple choices.
const receipt = z.object({ answers: z.array(z.array(z.string())).min(1) });

interface Message {
  id: string;
  content: string;
}
interface Tool {
  type: string;
  name: string;
  id: string;
  state: { status: string; input?: unknown; metadata?: unknown };
  time?: { created?: number; ran?: number };
}

function readForm(input: unknown): NativeQuestion {
  const { success, data } = form.safeParse(input);
  // The status alone proves that the question is open. So it holds, also with an unknown layout.
  if (!success) return { text: 'Answer in terminal', parts: [] };
  return {
    parts: data.questions.map((q) => ({
      text: q.question,
      header: q.header,
      multiSelect: q.multiple,
      options: q.options,
    })),
  };
}

function required(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Unreadable tool');
  return value;
}

/** Throws when a record is not readable: it can be a question, so nothing here is proven. */
function questions(row: Message): Tool[] {
  const blocks = JSON.parse(row.content) as Tool[];
  return blocks.filter((block) => {
    if (required(block?.type) !== 'tool' || required(block.name) !== 'question') return false;
    // Without its ID, no reading could ever tell its end.
    required(block.id);
    required(block.state?.status);
    return true;
  });
}

export function opencodeReader({ path, providerSessionId }: PromptSource) {
  return sqliteReader(path, (db, known) => {
    if (inspectOpencodeConnection(db, providerSessionId).holder !== 'v2') return null;
    const sessions = db
      .prepare<[string], { id: string; agent: string | null }>(
        `
      WITH RECURSIVE tree(id,agent,depth) AS (
        SELECT id,agent,0 FROM session_v2 WHERE id=?
        UNION ALL
        SELECT s.id,s.agent,t.depth+1 FROM tree t JOIN session_v2 s ON s.parent_id=t.id
        WHERE t.depth < ${MAX_CHILD_DEPTH} AND s.fork_session_id IS NULL
      ) SELECT DISTINCT id,agent FROM tree`,
      )
      .all(providerSessionId);
    const content = opencodeV2ContentSql(
      hasOpencodeV2Parts(db),
      `SELECT json_group_array(json(p.data) ORDER BY p.ordinal) ${V2_MESSAGE_PARTS}
        AND p.type='tool' AND coalesce(json_extract(p.data,'$.name'),'') IN ('question','')`,
      `coalesce(json_extract(m.data,'$.content'),'[]')`,
    );
    const select = `SELECT m.id,${content} AS content FROM session_message m
      WHERE m.session_id=? AND m.type='assistant'`;
    const latest = db.prepare<[string], Message>(select + ' ORDER BY m.seq DESC LIMIT 1');
    const exact = db.prepare<[string, string], Message>(select + ' AND m.id=?');
    const open: LogPrompt[] = [];
    const ended = new Map<string, LogPromptEnd>();
    for (const session of sessions) {
      const row = latest.get(session.id);
      if (!row) continue;
      for (const tool of questions(row)) {
        if (tool.state.status !== 'running') continue;
        const createdAt = tool.time?.ran ?? tool.time?.created;
        open.push({
          id: JSON.stringify([session.id, row.id, tool.id]),
          createdAt: Number.isFinite(createdAt) ? createdAt! : Date.now(),
          kind: 'question',
          subagent:
            session.id === providerSessionId
              ? null
              : { id: session.id, type: session.agent || 'OpenCode' },
          question: readForm(tool.state.input),
        });
      }
    }
    // A newer assistant message can hide a still-running call. Only its own row can end it.
    for (const entry of known) {
      const [session, message, call] = JSON.parse(entry.id) as [string, string, string];
      if (!sessions.some((s) => s.id === session)) continue;
      const row = exact.get(session, message);
      const state = row && questions(row).find((t) => t.id === call)?.state;
      if (state?.status === 'error') ended.set(entry.requestId, 'error');
      if (state?.status === 'completed')
        ended.set(entry.requestId, receipt.safeParse(state.metadata).data?.answers ?? null);
    }
    return { open, ended };
  });
}
