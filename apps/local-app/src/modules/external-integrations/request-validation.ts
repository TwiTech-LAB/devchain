import { z } from 'zod';
import { ValidationError } from '../../common/errors/error-types';
import {
  MAX_TIME_OPERATION_ID_LENGTH,
  TIME_OPERATION_ID_PATTERN,
} from './models/external-time-mutation.models';

export const projectIdSchema = z.string().uuid('projectId must be a valid UUID.');
export const projectQuerySchema = z.object({ projectId: projectIdSchema });

/** Connection epoch precondition: the generation the caller acts against. */
export const connectionEpochHeaderSchema = z
  .string()
  .trim()
  .regex(/^\d{1,10}$/, 'Invalid connection epoch')
  .transform(Number);
export const idempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .regex(TIME_OPERATION_ID_PATTERN, 'Invalid idempotency key')
  .max(MAX_TIME_OPERATION_ID_LENGTH);
/** The header declarations of a route contract that takes the epoch, or the epoch and a key. */
export const epochHeaders = { 'x-devchain-connection-epoch': connectionEpochHeaderSchema };
export const timeMutationHeaders = {
  ...epochHeaders,
  'idempotency-key': idempotencyKeyHeaderSchema,
};

export function parseOrThrow<T, I>(
  schema: z.ZodType<T, z.ZodTypeDef, I>,
  value: unknown,
  fallbackMessage: string,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  const issue = parsed.error.issues[0];
  const field = typeof issue?.path[0] === 'string' ? issue.path[0] : 'provider';
  throw new ValidationError(issue?.message ?? fallbackMessage, { field });
}
