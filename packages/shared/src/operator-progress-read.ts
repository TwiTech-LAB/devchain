import { z } from 'zod';
import { OPERATOR_PROGRESS_CAPABILITY } from './tunnel-protocol.js';

export const PROGRESS_PAGE_LIMIT = 100;
export const TUNNEL_PROGRESS_READ = 'operator_progress_read';
export const TUNNEL_PROGRESS_ANSWER = 'operator_progress_answer';

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const page = { limit: z.number().int().min(1).max(PROGRESS_PAGE_LIMIT), offset: count };
const projectId = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const correlation = { v: z.literal(OPERATOR_PROGRESS_CAPABILITY.v), id: z.string().uuid() };
const common = {
  ...correlation,
  type: z.literal(TUNNEL_PROGRESS_READ),
  clientIp: z.string().ip(),
  expiresAt: count,
  homeInstanceId: z.string().uuid(),
  baseVersion: digest,
  revision: digest,
};
const vm = { ...common, instanceId: z.string().uuid(), remoteId: z.string().uuid(), digest };
const unique = (ids: string[]) => new Set(ids).size === ids.length;

export const ProgressReadSchema = z.discriminatedUnion('op', [
  z.object({ ...common, op: z.literal('home-page'), ...page }).strict(),
  z.object({ ...vm, op: z.literal('vm-total') }).strict(),
  z.object({ ...vm, op: z.literal('vm-page'), ...page }).strict(),
  z
    .object({
      ...vm,
      op: z.literal('vm-counts'),
      projectIds: z.array(projectId).min(1).max(PROGRESS_PAGE_LIMIT).refine(unique),
    })
    .strict(),
]);
export type ProgressRead = z.infer<typeof ProgressReadSchema>;

const measured = { projectId, waitingQuestions: count };
const named = { ...measured, name: z.string() };
const rosterRow = z.union([
  z.object({ ...named, remoteId: z.null() }).strict(),
  z
    .object({
      projectId,
      name: z.string(),
      remoteId: z.string().min(1),
      waitingQuestions: z.null(),
    })
    .strict(),
]);
const timestamp = { asOf: z.string().datetime() };
const roster = { total: count, roster: digest };
const distinctProjects = (rows: { projectId: string }[]) =>
  unique(rows.map((row) => row.projectId));
const result = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('home-page'),
      ...timestamp,
      ...roster,
      items: z.array(rosterRow).max(PROGRESS_PAGE_LIMIT).refine(distinctProjects),
    })
    .strict(),
  z.object({ op: z.literal('vm-total'), ...roster }).strict(),
  z
    .object({
      op: z.literal('vm-page'),
      ...timestamp,
      ...roster,
      items: z.array(z.object(named).strict()).max(PROGRESS_PAGE_LIMIT).refine(distinctProjects),
    })
    .strict(),
  z
    .object({
      op: z.literal('vm-counts'),
      ...timestamp,
      items: z.array(z.object(measured).strict()).max(PROGRESS_PAGE_LIMIT).refine(distinctProjects),
    })
    .strict(),
  z
    .object({
      op: z.literal('error'),
      code: z.enum(['forbidden', 'stale', 'expired', 'unavailable']),
    })
    .strict(),
]);
export type ProgressReadResult = z.infer<typeof result>;
export const ProgressAnswerSchema = z
  .object({
    ...correlation,
    type: z.literal(TUNNEL_PROGRESS_ANSWER),
    result,
  })
  .strict();
export type ProgressAnswer = z.infer<typeof ProgressAnswerSchema>;

export function matchesProgressRead(read: ProgressRead, answer: ProgressAnswer): boolean {
  if (read.id !== answer.id) return false;
  const { result } = answer;
  if (result.op === 'error') return true;
  if (result.op !== read.op) return false;
  if (result.op === 'vm-total') return true;
  if (result.op === 'vm-counts') {
    return (
      read.op === 'vm-counts' &&
      result.items.every((row) => read.projectIds.includes(row.projectId))
    );
  }
  return (
    'limit' in read &&
    result.items.length === Math.min(read.limit, Math.max(0, result.total - read.offset))
  );
}
