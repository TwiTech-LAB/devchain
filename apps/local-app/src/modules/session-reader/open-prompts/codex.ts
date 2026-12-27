import { open, stat, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import type { LogPrompt, LogPromptEnd } from '../../hooks/services/log-prompt';
import type { KnownPrompt, OpenPromptReader, PromptSource } from './types';

const MAX_INITIAL_BYTES = 4 * 1024 * 1024;
const form = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        header: z.string().optional(),
        question: z.string().min(1),
        options: z
          .array(z.object({ label: z.string(), description: z.string().default('') }))
          .default([]),
      }),
    )
    .min(1),
});

interface Opening {
  prompt: LogPrompt;
  fields: string[];
  turn?: string;
}

function opening(id: string, createdAt: number, turn: string | undefined, args: string): Opening {
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch {
    // The call alone proves a wait, even if its form is unreadable.
  }
  const questions = form.safeParse(input).data?.questions ?? [];
  const parts = questions.map(({ header, question, options }) => ({
    header,
    text: question,
    options,
    multiSelect: false,
  }));
  return {
    prompt: {
      id,
      createdAt,
      kind: 'question',
      subagent: null,
      question: parts.length ? { parts } : { text: 'Answer in terminal', parts },
    },
    fields: questions.map((q) => q.id),
    turn,
  };
}

function answer(fields: string[], output: string): LogPromptEnd {
  if (!fields.length || new Set(fields).size !== fields.length) return null;
  try {
    const { answers } = JSON.parse(output);
    return fields.map((id) => {
      const values = z.array(z.string()).parse(answers[id].answers);
      // A note accompanies the single selection. It is not a second choice.
      return values.length
        ? [values.map((value) => value.replace(/^user_note: /, '')).join(', ')]
        : [];
    });
  } catch {
    return null;
  }
}

interface Cursor {
  dev: number;
  ino: number;
  size: number;
  edge: Buffer;
  turn?: string;
  calls: Map<string, Opening>;
  ended: Map<string, LogPromptEnd>;
}

type Tracked = Pick<KnownPrompt, 'requestId' | 'id' | 'createdAt'> &
  Partial<Pick<Opening, 'fields' | 'turn'>>;

function isLaterTurn(state: Cursor, entry: Tracked, turn: string, timestamp: string): boolean {
  const call = state.calls.get(entry.id);
  // When a rewrite omitted the call we no longer have its position, only its time.
  return call ? call.turn !== turn : entry.turn !== turn && Date.parse(timestamp) > entry.createdAt;
}

function apply(line: string, state: Cursor, known: readonly Tracked[]) {
  const { type, payload, timestamp } = JSON.parse(line);
  if (type === 'event_msg' && payload.type === 'task_started') {
    const turn = payload.turn_id;
    if (typeof turn !== 'string' || !turn) return;
    for (const entry of known) {
      if (!state.ended.has(entry.requestId) && isLaterTurn(state, entry, turn, timestamp))
        state.ended.set(entry.requestId, null);
    }
    for (const [id, call] of state.calls) if (call.turn !== turn) state.calls.delete(id);
    state.turn = turn;
    return;
  }
  if (type !== 'response_item') return;
  const id = payload.call_id;
  if (typeof id !== 'string' || !id) return;
  if (payload.type === 'function_call' && payload.name === 'request_user_input') {
    const createdAt = Date.parse(timestamp);
    if (!Number.isFinite(createdAt)) throw new Error('Invalid prompt timestamp');
    const turn = payload.internal_chat_message_metadata_passthrough?.turn_id ?? state.turn;
    state.calls.set(id, opening(id, createdAt, turn, payload.arguments));
  } else if (payload.type === 'function_call_output') {
    const call = state.calls.get(id);
    state.calls.delete(id);
    for (const entry of known) {
      if (entry.id === id && !state.ended.has(entry.requestId))
        state.ended.set(
          entry.requestId,
          answer(call?.fields ?? entry.fields ?? [], payload.output),
        );
    }
  }
}

// A broken line may hide any event in that turn. Only a verified later turn is safe to resume from.
function canResume(line: string, state: Cursor, known: readonly Tracked[]): boolean {
  const { type, payload, timestamp } = JSON.parse(line);
  const turn = payload?.turn_id;
  return (
    type === 'event_msg' &&
    payload?.type === 'task_started' &&
    typeof turn === 'string' &&
    !!turn &&
    turn !== state.turn &&
    known.every((entry) => isLaterTurn(state, entry, turn, timestamp)) &&
    [...state.calls.values()].every((call) => call.turn !== turn)
  );
}

async function bytes(file: FileHandle, start: number, size: number) {
  const buffer = Buffer.allocUnsafe(size);
  const { bytesRead } = await file.read(buffer, 0, size, start);
  if (bytesRead !== size) throw new Error('Incomplete rollout');
  return buffer;
}

export function codexReader({ path, providerSessionId }: PromptSource): OpenPromptReader {
  let checkpoint: Cursor | undefined;
  // A rewrite can leave an output without the call that gave its fields their order.
  let tracked: Tracked[] = [];
  return async (known) => {
    const file = await open(path, 'r').catch(() => undefined);
    if (!file) return null;
    const cursor = checkpoint;
    tracked = known.map(({ id, requestId, createdAt }) => {
      const call = cursor?.calls.get(id) ?? tracked.find((p) => p.requestId === requestId);
      return { id, requestId, createdAt, turn: call?.turn, fields: call?.fields };
    });
    // Any failed validation forces a fresh header and tail on the next read.
    checkpoint = undefined;
    try {
      try {
        const { dev, ino, size } = await file.stat();
        if (!size) return null;
        if (cursor) {
          if (cursor.dev !== dev || cursor.ino !== ino || size < cursor.size) return null;
          const previous = await bytes(file, cursor.size - cursor.edge.length, cursor.edge.length);
          if (!previous.equals(cursor.edge)) return null;
        }
        // Include the byte before the tail so a call exactly on the boundary is retained.
        const start = cursor?.size ?? Math.max(0, size - MAX_INITIAL_BYTES - 1);
        const data = await bytes(file, start, size - start);
        if (data.length && data.at(-1) !== 10) {
          checkpoint = cursor;
          return null;
        }
        if (!cursor) {
          const header = start ? await bytes(file, 0, MAX_INITIAL_BYTES) : data;
          const end = header.indexOf(10);
          if (end < 0) return null;
          const meta = JSON.parse(header.toString('utf8', 0, end));
          if (
            meta.type !== 'session_meta' ||
            meta.payload.id !== providerSessionId ||
            meta.payload.source?.subagent
          )
            return null;
        }
        // A failed pane lookup can postpone applying a verified end until the next read.
        const ended = new Map<string, LogPromptEnd>();
        for (const { requestId } of known) {
          if (cursor?.ended.has(requestId)) ended.set(requestId, cursor.ended.get(requestId)!);
        }
        const state: Cursor = {
          dev,
          ino,
          size,
          turn: cursor?.turn,
          edge: data.length ? Buffer.from(data.subarray(-4096)) : cursor!.edge,
          calls: new Map(cursor?.calls),
          ended,
        };
        let offset = !cursor && start ? data.indexOf(10) + 1 : 0;
        let damaged = false;
        while (offset < data.length) {
          const end = data.indexOf(10, offset);
          const line = data.toString('utf8', offset, end);
          offset = end + 1;
          try {
            if (damaged && !canResume(line, state, tracked)) continue;
            apply(line, state, tracked);
            damaged = false;
          } catch {
            damaged = true;
          }
        }
        if (damaged) return null;
        const current = await stat(path);
        if (current.dev !== dev || current.ino !== ino || current.size !== size) return null;
        checkpoint = state;
        return {
          open: Array.from(state.calls.values(), (call) => call.prompt),
          ended: state.ended,
        };
      } finally {
        await file.close();
      }
    } catch {
      checkpoint = undefined;
      return null;
    }
  };
}
