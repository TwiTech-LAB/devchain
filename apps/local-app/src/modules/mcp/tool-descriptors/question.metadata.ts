import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  AskUserParamsSchema,
  QuestionStatusParamsSchema,
  QuestionResolveParamsSchema,
} from '../dtos/mcp.dto';
import type { ToolMetadataEntry } from './types';

// Avoid instantiating the converter's recursive draft-07 types for every tool.
const inputSchema = zodToJsonSchema as unknown as (
  schema: ZodTypeAny,
  options: { $refStrategy: 'none' },
) => Record<string, unknown>;

export const questionMetadata: ToolMetadataEntry[] = [
  {
    name: 'devchain_ask_user',
    description: [
      'Request a decision or essential input when progress depends on the user. First investigate available information, follow project instructions, and consult the appropriate team lead or Project Owner when applicable. Resolve routine technical decisions independently. Never use this tool for progress updates, optional improvements, reassurance, or questions you can reasonably answer yourself.',
      'Ask one clear question. Explain what is blocked, recommend an option, and state the consequences. Provide selectable choices when useful. Continue independent work while waiting.',
      'Use a stable requestKey for identical retries. Never duplicate an existing request or native provider prompt. Set userOnly for personal decisions. Keep Vault and provider permissions in their dedicated interfaces. Never send secrets.',
      'The call returns immediately. Give each choice a unique ID and a label. recommendedChoiceId marks a suggestion only.',
    ].join('\n\n'),
    paramsSchema: AskUserParamsSchema,
  },
  {
    name: 'devchain_question_status',
    description:
      'Look up your question by requestId in this run. Check state and the attributed result even if the answer notice was missed. Server restart loses questions.',
    paramsSchema: QuestionStatusParamsSchema,
  },
  {
    name: 'devchain_question_resolve',
    description:
      'Explicitly resolve your open question after discussion or withdraw it. Supply the current runId and revision from status and a stable actionKey. This records no answer or approval.',
    paramsSchema: QuestionResolveParamsSchema,
  },
].map((entry) => ({
  ...entry,
  inputSchema: inputSchema(entry.paramsSchema, { $refStrategy: 'none' }),
}));
