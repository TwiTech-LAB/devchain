import { z } from 'zod';

/** Refresh the phone list after a question ends or its waiting hook changes availability. */
export const claudeHooksAskUserQuestionResolvedEvent = {
  name: 'claude.hooks.ask_user_question.resolved',
  schema: z.object({
    projectId: z.string().uuid(),
    sessionId: z.string().uuid().nullable(),
    toolUseId: z.string().min(1),
  }),
} as const;

export type ClaudeHooksAskUserQuestionResolvedEventPayload = z.infer<
  typeof claudeHooksAskUserQuestionResolvedEvent.schema
>;
