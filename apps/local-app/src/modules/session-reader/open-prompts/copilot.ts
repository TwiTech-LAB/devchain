import { open, stat, type FileHandle } from 'node:fs/promises';
import type { LogPrompt, NativeQuestion } from '../../hooks/services/log-prompt';
import type { KnownPrompt, OpenPromptReader, PromptSource } from './types';

const MAX_INITIAL_BYTES = 4 * 1024 * 1024;
const MAX_EDGE_BYTES = 4096;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid event');
  return value as Record<string, unknown>;
}

function required(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Missing prompt field');
  return value;
}

function form(input: unknown): NativeQuestion {
  const { message, requestedSchema } = record(input);
  const text = required(message);
  const fields = requestedSchema ? Object.entries(record(record(requestedSchema).properties)) : [];
  if (!fields.length) return { parts: [{ text, multiSelect: false, options: [] }] };
  return {
    ...(fields.length > 1 && { text }),
    parts: fields.map(([key, value]) => {
      const field = record(value);
      const header = typeof field.title === 'string' && field.title ? field.title : key;
      const items = field.items ? record(field.items) : undefined;
      const choices = (items ? items.enum : field.enum) ?? [];
      if (!Array.isArray(choices)) throw new Error('Invalid options');
      return {
        header,
        text: fields.length === 1 ? text : header,
        multiSelect: !!items || field.type === 'array',
        options: choices.map((label) => ({ label: required(label), description: '' })),
      };
    }),
  };
}

/** A complete line with its line break, at its position in the file. */
interface Line {
  at: number;
  bytes: Buffer;
}

interface Opening {
  prompt: LogPrompt;
  line: Line;
}

function applyLine(
  line: Line,
  sessionId: string,
  prompts: Map<string, Opening>,
  known: readonly KnownPrompt[],
  ended: Map<string, null>,
) {
  const event = record(JSON.parse(line.bytes.toString()));
  const type = required(event.type);
  if (type === 'session.start' || type === 'session.resume' || type === 'session.shutdown') {
    if (type === 'session.start' && record(event.data).sessionId !== sessionId)
      throw new Error('Wrong session');
    const boundary = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
    for (const prompt of known) {
      if (boundary > prompt.createdAt) ended.set(prompt.requestId, null);
    }
    prompts.clear();
    return;
  }
  if (type === 'tool.execution_complete' || type === 'permission.completed') {
    const data = record(event.data);
    const kind = type === 'permission.completed' ? 'permission' : 'question';
    const id = required(kind === 'permission' ? data.requestId : data.toolCallId);
    prompts.delete(kind + ':' + id);
    for (const prompt of known) {
      if (prompt.kind === kind && prompt.id === id) ended.set(prompt.requestId, null);
    }
    return;
  }
  if (type !== 'tool.execution_start' && type !== 'permission.requested') return;
  const data = record(event.data);
  if (type === 'tool.execution_start' && required(data.toolName) !== 'ask_user') return;
  const createdAt = Date.parse(required(event.timestamp));
  if (!Number.isFinite(createdAt)) throw new Error('Invalid prompt timestamp');
  const subagent = event.agentId ? { id: required(event.agentId), type: 'Copilot' } : null;
  const prompt: LogPrompt =
    type === 'permission.requested'
      ? {
          kind: 'permission',
          id: required(data.requestId),
          tool: required(record(data.permissionRequest).kind),
          createdAt,
          subagent,
        }
      : {
          kind: 'question',
          id: required(data.toolCallId),
          question: form(data.arguments),
          createdAt,
          subagent,
        };
  prompts.set(prompt.kind + ':' + prompt.id, { prompt, line: copyOf(line) });
}

/** Without the copy, one line would keep the whole tail of the log in memory. */
function copyOf({ at, bytes }: Line, maxBytes = bytes.length): Line {
  const skipped = Math.max(0, bytes.length - maxBytes);
  return { at: at + skipped, bytes: Buffer.from(bytes.subarray(skipped)) };
}

/** Undefined when the line is not the start of a log. */
function startedSession({ bytes }: Line): unknown {
  const event = record(JSON.parse(bytes.toString()));
  return event.type === 'session.start' ? (record(event.data).sessionId ?? null) : undefined;
}

interface Cursor {
  dev: number;
  ino: number;
  size: number;
  offset: number;
  prompts: Map<string, Opening>;
  /** The first line and the end of the last line before the offset. An emptied file has none. */
  edges: readonly Line[];
}

/** A program can write another log into the same file. Then nothing that was read before counts. */
async function isSameLog(file: FileHandle, { edges, prompts }: Cursor): Promise<boolean> {
  for (const { at, bytes } of [...edges, ...Array.from(prompts.values(), ({ line }) => line)]) {
    const found = Buffer.alloc(bytes.length);
    const { bytesRead } = await file.read(found, 0, found.length, at);
    if (bytesRead !== found.length || !found.equals(bytes)) return false;
  }
  return true;
}

function openIn(prompts: ReadonlyMap<string, Opening>): LogPrompt[] {
  return Array.from(prompts.values(), ({ prompt }) => prompt);
}

export function copilotReader({ path, providerSessionId }: PromptSource): OpenPromptReader {
  let cursor: Cursor | undefined;
  // A partial tail or a failed terminal lookup can postpone applying a completion.
  let pendingEnds = new Map<string, null>();
  return async (known) => {
    try {
      const file = await open(path, 'r');
      try {
        const { dev, ino, size } = await file.stat();
        if (cursor && (cursor.dev !== dev || cursor.ino !== ino)) cursor = undefined;
        // An in-place truncate can leave the next append with no header. Only this same,
        // already verified file can carry the old session identity through an empty read.
        if (cursor && size < cursor.size)
          cursor =
            size === 0 ? { dev, ino, size, offset: 0, prompts: new Map(), edges: [] } : undefined;
        else if (cursor && !(await isSameLog(file, cursor))) cursor = undefined;
        const start = cursor?.offset ?? Math.max(0, size - MAX_INITIAL_BYTES);
        const ended = new Map(
          known
            .filter((p) => pendingEnds.has(p.requestId))
            .map((p) => [p.requestId, null] as const),
        );
        if (cursor && start === size) return { open: openIn(cursor.prompts), ended };
        if (!size) return { open: [], ended };
        let firstLine = cursor?.edges[0];
        // A bounded tail may contain no session ID. Check the header independently.
        if (!cursor && start > 0) {
          const header = Buffer.alloc(65536);
          const { bytesRead } = await file.read(header, 0, header.length, 0);
          const end = header.subarray(0, bytesRead).indexOf(10) + 1;
          firstLine = copyOf({ at: 0, bytes: header.subarray(0, end) });
          if (!end || startedSession(firstLine) !== providerSessionId) return null;
        }
        const bytes = Buffer.allocUnsafe(size - start);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
        if (bytesRead !== bytes.length) return null;
        const prompts = new Map(cursor?.prompts);
        let offset = 0;
        if (!cursor && start > 0) {
          offset = bytes.indexOf(10) + 1;
          if (!offset) return null;
        }
        // A broken record in a previous run must not mask a later resume.
        const complete = bytes.lastIndexOf(10) + 1;
        if (!complete) return null;
        const lines: Line[] = [];
        while (offset < complete) {
          const end = bytes.indexOf(10, offset) + 1;
          lines.push({ at: start + offset, bytes: bytes.subarray(offset, end) });
          offset = end;
        }
        if (!start) {
          firstLine = copyOf(lines[0]);
          const session = startedSession(firstLine);
          // After it was emptied, the file that was verified before can go on without a header.
          if (session !== providerSessionId && (session !== undefined || !cursor))
            throw new Error('Wrong session');
        }
        const boundary = /^\s*\{\s*"type"\s*:\s*"session\.(start|resume|shutdown)"/;
        let first = lines.length - 1;
        while (first > 0) {
          const text = lines[first].bytes.toString();
          if (boundary.test(text)) {
            const at = Date.parse(record(JSON.parse(text)).timestamp as string);
            if (known.every((prompt) => prompt.createdAt < at)) break;
          }
          first--;
        }
        for (let i = first; i < lines.length; i++) {
          applyLine(lines[i], providerSessionId, prompts, known, ended);
        }
        // A rotation can replace the path while the descriptor still reads the old log.
        const current = await stat(path);
        if (current.dev !== dev || current.ino !== ino || current.size < size) return null;
        const edges = [firstLine!, copyOf(lines[lines.length - 1], MAX_EDGE_BYTES)];
        cursor = { dev, ino, size, offset: start + complete, prompts, edges };
        pendingEnds = ended;
        return complete === size - start ? { open: openIn(prompts), ended } : null;
      } finally {
        await file.close();
      }
    } catch {
      // The file can have been rewritten under the old position. The next reading starts again.
      cursor = undefined;
      return null;
    }
  };
}
