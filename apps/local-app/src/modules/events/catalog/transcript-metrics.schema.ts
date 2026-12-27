import { z } from 'zod';
import type { NativeChildrenUsage } from '../../session-reader/dtos/unified-session.types';

const tokens = z.number().int().nonnegative();
const nativeChildrenSchema = z.object({
  count: tokens,
  state: z.enum(['complete', 'partial']),
  limitations: z.array(z.string()),
  models: z.array(
    z.object({
      model: z.string(),
      input: tokens.nullable(),
      output: tokens.nullable(),
      cacheRead: tokens.nullable(),
      cacheWrite: tokens.nullable(),
      costUsd: z.number().nonnegative(),
    }),
  ),
}) satisfies z.ZodType<NativeChildrenUsage>;

export const transcriptMetricsSchema = z.object({
  totalTokens: tokens,
  inputTokens: tokens,
  outputTokens: tokens,
  costUsd: z.number().nonnegative(),
  messageCount: tokens,
  cacheReadTokens: tokens.optional(),
  cacheCreationTokens: tokens.optional(),
  nativeChildren: nativeChildrenSchema.optional(),
});
