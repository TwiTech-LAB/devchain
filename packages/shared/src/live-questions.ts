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
const control = z.enum(['delegate', 'revoke', 'keep', 'unkeep', 'escalate', 'retryNotice']);
export const MAX_ANSWER_PARTS = 20;
export const MAX_PART_CHOICES = 100;
const answerPart = z.union([
  z.object({ choiceIds: z.array(key).min(1).max(MAX_PART_CHOICES) }).strict(),
  z.object({ text }).strict(),
]);
export const QuestionActionSchema = z.union([
  z.object({ ...target, action: z.literal('answer'), choiceId: key }).strict(),
  z.object({ ...target, action: z.literal('answer'), text }).strict(),
  z
    .object({
      ...target,
      action: z.literal('answer'),
      parts: z.array(answerPart).min(1).max(MAX_ANSWER_PARTS),
    })
    .strict(),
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
  parts: z
    .array(
      z.object({
        header: z.string().optional(),
        text: z.string(),
        multiSelect: z.boolean(),
        options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string() })),
      }),
    )
    .optional(),
  recommendedChoiceId: key.nullable(),
  userOnly: z.boolean(),
  delegated: z.boolean(),
  kept: z.boolean().optional(),
  operatorAnswer: z
    .object({
      reference: z
        .string()
        .regex(/^[A-F0-9]{8}$/)
        .optional(),
      basis: z.enum(['project', 'question']),
      at: z.number(),
    })
    .optional(),
  actions: z.array(z.union([z.literal('answer'), control])),
  escalation: delivery,
  result: z
    .object({
      responder: z.enum(['User', 'Operator', 'Unknown']),
      choiceId: key.nullable(),
      text: z.string(),
      actionKey: key,
      /** Answer labels by question text. Omitted when part texts repeat. */
      answers: z.record(z.string()).optional(),
    })
    .nullable(),
  notice: delivery,
  createdAt: z.number(),
  readAt: z.number().nullable().optional(),
  /** The next fields describe a native prompt. A permission prompt has all of them. */
  kind: z.enum(['question', 'permission']).optional(),
  provider: z.string().optional(),
  /** Null for the main agent. */
  subagent: z.object({ id: z.string(), type: z.string() }).nullable().optional(),
  /** Only the name of the tool that waits for a permission. */
  tool: z.string().optional(),
  /** Number of requests that wait together. */
  requests: z.number().int().positive().optional(),
  /** The provider does not confirm the prompt, so it may still wait. */
  uncertain: z.boolean().optional(),
  /**
   * `operator`: this operator may answer, or the user delegated the question in a shared view. `user`: only the user decides, and DevChain can
   * send the answer. `terminal`: DevChain cannot send an answer.
   */
  answerBy: z.enum(['operator', 'user', 'terminal']).optional(),
});

export type AskQuestionInput = z.infer<typeof AskQuestionInputSchema>;
export type ResolveQuestionInput = z.infer<typeof ResolveQuestionInputSchema>;
export type QuestionAction = z.infer<typeof QuestionActionSchema>;
export type LiveQuestion = z.infer<typeof LiveQuestionSchema>;
