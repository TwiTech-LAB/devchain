import { z } from 'zod';
import {
  OperatorKeyIdentitySchema,
  OperatorHelperKidSchema,
  OperatorHelperLabelSchema,
} from '../../settings/operator-helper-settings';

export const operatorHelperPendingEvent = {
  name: 'operator.helper.pending',
  schema: OperatorKeyIdentitySchema.extend({
    pendingId: z.string().uuid(),
    label: OperatorHelperLabelSchema,
    clientIp: z.string().ip().nullable(),
    createdAt: z.number(),
    expiresAt: z.number(),
    safetyCode: z.string(),
  }),
} as const;

export const operatorHelperResolvedEvent = {
  name: 'operator.helper.resolved',
  schema: operatorHelperPendingEvent.schema.pick({ pendingId: true, kid: true }).extend({
    state: z.enum(['approved', 'denied']),
  }),
} as const;

export const operatorHelperRevokedEvent = {
  name: 'operator.helper.revoked',
  schema: z.object({ kid: OperatorHelperKidSchema }),
} as const;

export type PendingOperatorHelper = z.infer<typeof operatorHelperPendingEvent.schema>;
