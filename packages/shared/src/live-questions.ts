import { z } from 'zod';

const key = z.string().min(1).max(128).regex(/^\S+$/);
const text = z.string().max(8000).regex(/\S/);
const choice = z.object({ id: key, label: z.string().max(500).regex(/\S/) }).strict();

export const AskQuestionInputSchema = z
  .object({
    requestKey: key,
    text,
    choices: z.array(choice).max(20).optional(),
    recommendedChoiceId: key.optional(),
    userOnly: z.boolean().optional(),
  })
  .strict();

const version = {
  runId: z.string().uuid(),
  revision: z.number().int().positive(),
  actionKey: key,
};

export const ResolveQuestionInputSchema = z
  .object({ ...version, action: z.enum(['resolve', 'withdraw']) })
  .strict();

const target = { ...version, sessionId: z.string().uuid() };
export const QuestionReadSchema = z
  .object({ sessionId: target.sessionId, runId: version.runId })
  .strict();
const control = z.enum(['delegate', 'revoke', 'escalate', 'retryNotice']);
export const QuestionActionSchema = z.union([
  z.object({ ...target, action: z.literal('answer'), choiceId: key }).strict(),
  z.object({ ...target, action: z.literal('answer'), text }).strict(),
  z.object({ ...target, action: control }).strict(),
]);

const delivery = z.enum(['none', 'sending', 'sent', 'failed', 'uncertain']);
export const LiveQuestionSchema = z.object({
  requestId: z.string().uuid(),
  projectId: z.string().uuid(),
  projectName: z.string(),
  trackId: z.string().uuid().nullable(),
  trackName: z.string(),
  agentId: z.string().uuid(),
  agentName: z.string(),
  sessionId: target.sessionId,
  runId: version.runId,
  revision: version.revision,
  source: z.enum(['agent', 'native']),
  toolUseId: z.string().nullable(),
  state: z.enum(['open', 'answered', 'resolved', 'withdrawn']),
  text: z.string(),
  choices: z.array(choice),
  recommendedChoiceId: key.nullable(),
  userOnly: z.boolean(),
  delegated: z.boolean(),
  actions: z.array(z.union([z.literal('answer'), control])),
  escalation: delivery,
  result: z
    .object({
      responder: z.enum(['User', 'Operator']),
      choiceId: key.nullable(),
      text: z.string(),
      actionKey: key,
    })
    .nullable(),
  notice: delivery,
  createdAt: z.number(),
  readAt: z.number().nullable().optional(),
});

export type AskQuestionInput = z.infer<typeof AskQuestionInputSchema>;
export type ResolveQuestionInput = z.infer<typeof ResolveQuestionInputSchema>;
export type QuestionAction = z.infer<typeof QuestionActionSchema>;
export type LiveQuestion = z.infer<typeof LiveQuestionSchema>;
