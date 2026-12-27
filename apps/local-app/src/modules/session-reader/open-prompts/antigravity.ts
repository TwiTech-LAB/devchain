import { z } from 'zod';
import type { LogPrompt } from '../../hooks/services/log-prompt';
import { decodeMessage, getMessage, getString, getVarint } from '../readers/protobuf-wire';
import { sqliteReader } from './sqlite';
import type { PromptSource } from './types';

const form = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().min(1),
        is_multi_select: z.boolean().default(false),
        options: z.array(z.string()).default([]),
      }),
    )
    .min(1),
});

interface Step {
  idx: number;
  status: number;
  metadata: Buffer | null;
}

function metadata(bytes: Buffer | null) {
  if (!bytes) return {};
  try {
    const message = decodeMessage(bytes);
    const time = getMessage(message, 1);
    const seconds = time && getVarint(time, 1);
    const call = getMessage(message, 4);
    return {
      createdAt:
        time && seconds !== undefined
          ? seconds * 1000 + Math.floor((getVarint(time, 2) ?? 0) / 1e6)
          : undefined,
      callId: call && getString(call, 1),
      tool: call && getString(call, 2),
      input: call && getString(call, 3),
    };
  } catch {
    return {};
  }
}

function waiting(session: string, step: Step): LogPrompt {
  const { createdAt, callId, tool, input } = metadata(step.metadata);
  // A waiting step can lack metadata. It still blocks. Only its step number names it then.
  const base = {
    id: JSON.stringify([session, step.idx, callId]),
    createdAt: createdAt ?? Date.now(),
    subagent: null,
  };
  if (tool === 'ask_question') {
    try {
      const { questions } = form.parse(JSON.parse(input ?? ''));
      return {
        ...base,
        kind: 'question',
        question: {
          parts: questions.map((q) => ({
            text: q.question,
            multiSelect: q.is_multi_select,
            options: q.options.map((label) => ({ label, description: '' })),
          })),
        },
      };
    } catch {
      return { ...base, kind: 'permission', tool: '' };
    }
  }
  return { ...base, kind: 'permission', tool: tool ?? '' };
}

export function antigravityReader({ path, providerSessionId }: PromptSource) {
  return sqliteReader(path, (db, known) => {
    if (
      db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').pluck().get() !==
      providerSessionId
    )
      return null;
    const steps = db
      .prepare<[], Step>('SELECT idx,status,metadata FROM steps WHERE status=9')
      .all();
    const lookup = db.prepare<[number], Step>('SELECT idx,status,metadata FROM steps WHERE idx=?');
    const ended = new Map<string, null>();
    for (const entry of known) {
      const [session, idx, call] = JSON.parse(entry.id) as [string, number, string | null];
      if (session !== providerSessionId) continue;
      const row = lookup.get(idx);
      if (!row || typeof row.status !== 'number') continue;
      const { callId } = metadata(row.metadata);
      // A step that was first read without its call has an entry of its own as soon as it is readable.
      if (call ? row.status !== 9 && callId === call : row.status !== 9 || callId)
        ended.set(entry.requestId, null);
    }
    return { open: steps.map((step) => waiting(providerSessionId, step)), ended };
  });
}
