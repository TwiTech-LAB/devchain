import { open, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  DEVIN_CLOCK_SKEW_MS,
  type DevinHooks,
  type LogPrompt,
  type LogPromptEnd,
  type NativeQuestion,
} from '../../hooks/services/log-prompt';
import type { KnownPrompt, OpenPromptReader, PromptSource } from './types';

const MAX_BYTES = 4 * 1024 * 1024;
const EDGE_BYTES = 4096;
const form = z.object({
  questions: z.array(
    z.object({
      question: z.string().min(1),
      header: z.string().optional(),
      multi_select: z.boolean().default(false),
      options: z
        .array(z.object({ label: z.string(), description: z.string().default('') }))
        .default([]),
    }),
  ),
});
const receipt = z.object({
  answers: z.array(
    z.object({
      question_index: z.number().int().nonnegative(),
      selected: z.array(z.string()),
      custom_text: z.string().nullish(),
    }),
  ),
});

function question(input: unknown): NativeQuestion {
  const parts =
    form.safeParse(input).data?.questions.map(({ question, header, multi_select, options }) => ({
      text: question,
      header,
      multiSelect: multi_select,
      options,
    })) ?? [];
  return parts.length ? { parts } : { text: 'Answer in terminal', parts };
}

function answer(count: number, extensions: Record<string, unknown>): LogPromptEnd {
  if (!count || extensions?.['chisel/tool_failure']) return null;
  const data = receipt.safeParse(extensions?.['chisel/user_question_answers']).data;
  if (!data?.answers.length) return null;
  const parts: string[][] = [];
  for (const { question_index: i, selected, custom_text } of data.answers) {
    if (i >= count || parts[i]) return null;
    parts[i] = selected.map((value) => (value === 'Other' && custom_text ? custom_text : value));
  }
  return Array.from({ length: count }, (_, i) => parts[i] ?? []);
}

interface Call {
  question: NativeQuestion;
  createdAt: number;
  readonly results: number;
}

interface Cursor {
  dev: number;
  ino: number;
  size: number;
  edge: Buffer;
  children: Set<number>;
  calls: Map<string, Call>;
  newest: string[];
  lastResult: Map<string, number>;
  receipts: Map<string, { at: number; answer: LogPromptEnd }>;
}

function apply(line: string, state: Cursor) {
  const { kind, node } = JSON.parse(line);
  if (kind !== 'node') return;
  const { role, metadata, tool_calls, tool_call_id: id } = node.message;
  // Permission hooks can arrive after the log was read and also name sub-agent calls.
  const resultAt = role === 'tool' ? Date.parse(metadata?.created_at) : NaN;
  if (typeof id === 'string' && id && Number.isFinite(resultAt)) state.lastResult.set(id, resultAt);
  if (metadata?.telemetry?.source === 'subagent_task' || state.children.has(node.parent_id)) {
    state.children.add(node.id);
    return;
  }
  if (role === 'system') return;
  if (role === 'assistant') {
    const newest: string[] = [];
    let repeated = false;
    for (const call of tool_calls ?? []) {
      if (call.name !== 'ask_user_question') continue;
      if (typeof call.id !== 'string' || !call.id) throw new Error('Missing question ID');
      if (state.calls.has(call.id)) {
        repeated = true;
        continue;
      }
      const createdAt = Date.parse(metadata?.created_at);
      if (!Number.isFinite(createdAt)) throw new Error('Invalid prompt timestamp');
      state.calls.set(call.id, {
        question: question(call.arguments),
        createdAt,
        results: 0,
      });
      newest.push(call.id);
    }
    // Devin appends the original assistant node again just before every result.
    if (!repeated || newest.length) state.newest = newest;
    return;
  }
  state.newest = [];
  if (role !== 'tool') return;
  const call = state.calls.get(id);
  if (!call) return;
  if (!Number.isFinite(resultAt) || resultAt < call.createdAt)
    throw new Error('Invalid result time');
  state.receipts.set(JSON.stringify([id, call.results]), {
    at: resultAt,
    answer: answer(call.question.parts.length, metadata.extensions),
  });
  // The committed cursor still shares the old call until the file check succeeds.
  state.calls.set(id, { ...call, results: call.results + 1 });
}

function snapshot(state: Cursor, known: readonly KnownPrompt[], hooks?: DevinHooks) {
  const posts = new Map(hooks?.posts.map(({ id, firedAtMs }) => [id, firedAtMs]));
  const calls = hooks?.calls ?? [];
  const starts = new Map<string, number>();
  for (const call of calls) if (call.kind === 'question') starts.set(call.id, call.firedAtMs);
  const open: LogPrompt[] = [];
  const add = (id: string, call: Call, createdAt: number) => {
    // PostToolUse can precede the receipt. Stop reporting the opening, but keep the ID for its answer.
    const posted = posts.get(id);
    if (posted !== undefined && posted >= (starts.get(id) ?? createdAt)) return;
    open.push({
      kind: 'question',
      id: JSON.stringify([id, call.results]),
      createdAt,
      question: call.question,
      subagent: null,
    });
  };
  for (const id of state.newest) {
    const call = state.calls.get(id)!;
    if (!call.results) add(id, call, call.createdAt);
  }
  // The log can advance before a concurrent screen read publishes its request ID.
  const ended = new Map<string, LogPromptEnd>();
  for (const entry of known) {
    if (entry.kind !== 'question') continue;
    const result = state.receipts.get(entry.id);
    if (result && entry.createdAt <= result.at + DEVIN_CLOCK_SKEW_MS)
      ended.set(entry.requestId, result.answer);
  }
  const devinResults = new Map<string, number>();
  for (const [id, call] of state.calls) {
    if (call.results) devinResults.set(id, state.lastResult.get(id)!);
  }
  for (const { kind, id, firedAtMs } of calls) {
    if (id === null) continue;
    const at = state.lastResult.get(id);
    if (at === undefined) continue;
    devinResults.set(id, at);
    // /revert is silent in the log until the next result.
    if (kind === 'question' && at + DEVIN_CLOCK_SKEW_MS < firedAtMs) {
      const call = state.calls.get(id);
      if (call?.results) add(id, call, firedAtMs);
    }
  }
  return { open, ended, devinResults };
}

async function bytes(file: FileHandle, offset: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  if ((await file.read(data, 0, length, offset)).bytesRead !== length)
    throw new Error('Short read');
  return data;
}

async function matchesSession({ path, providerSessionId }: PromptSource) {
  const file = await open(join(dirname(path), 'meta.json'), 'r');
  try {
    const { size } = await file.stat();
    return (
      size <= MAX_BYTES &&
      JSON.parse((await bytes(file, 0, size)).toString()).id === providerSessionId
    );
  } finally {
    await file.close();
  }
}

export function devinReader(source: PromptSource): OpenPromptReader {
  let cursor: Cursor | undefined;
  return async (known) => {
    try {
      if (!(await matchesSession(source))) return null;
      const file = await open(source.path, 'r');
      let state: Cursor;
      try {
        const { dev, ino, size, mtimeMs } = await file.stat();
        const previous = cursor;
        if (previous && (previous.dev !== dev || previous.ino !== ino || size < previous.size)) {
          cursor = undefined;
          return null;
        }
        if (!size) return null;
        if (previous) {
          const edge = await bytes(
            file,
            previous.size - previous.edge.length,
            previous.edge.length,
          );
          if (!previous.edge.equals(edge)) {
            cursor = undefined;
            return null;
          }
        }
        const start = previous?.size ?? Math.max(0, size - MAX_BYTES - 1);
        state =
          previous && start === size
            ? previous
            : {
                dev,
                ino,
                size,
                edge: previous?.edge ?? Buffer.alloc(0),
                children: new Set(previous?.children),
                calls: new Map(previous?.calls),
                newest: previous?.newest ?? [],
                lastResult: new Map(previous?.lastResult),
                receipts: new Map(previous?.receipts),
              };
        let position = start;
        let skipPrefix = !previous && start > 0;
        while (position < size) {
          const data = await bytes(file, position, Math.min(MAX_BYTES + 1, size - position));
          const complete = data.lastIndexOf(10) + 1;
          if (position + data.length === size && complete !== data.length) return null;
          // A fresh tail or a record spanning a whole buffer starts mid-line. Skip to its
          // newline without interpreting any fragment as a result.
          let offset = skipPrefix ? data.indexOf(10) + 1 : 0;
          skipPrefix = complete === 0;
          while (offset < complete) {
            const end = data.indexOf(10, offset);
            apply(data.toString('utf8', offset, end), state);
            offset = end + 1;
          }
          const chunk = complete ? data.subarray(0, complete) : data;
          const tail = chunk.length >= EDGE_BYTES ? chunk : Buffer.concat([state.edge, chunk]);
          state.edge = Buffer.from(tail.subarray(-EDGE_BYTES));
          position += chunk.length;
        }
        const current = await stat(source.path);
        if (
          current.dev !== dev ||
          current.ino !== ino ||
          current.size < size ||
          (current.size === size && current.mtimeMs !== mtimeMs)
        ) {
          cursor = undefined;
          return null;
        }
        // A concurrent append invalidates this snapshot, not the last verified position.
        if (current.size > size) return null;
      } finally {
        await file.close();
      }
      const result = snapshot(state, known, source.devinHooks?.());
      cursor = state;
      return result;
    } catch {
      return null;
    }
  };
}
