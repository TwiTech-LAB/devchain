import { z } from 'zod';
import { OperatorKeyIdentitySchema } from './operator-helper-settings';

export const OperatorPublicSettingsDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const OperatorPublicSettingsSchema = z
  .object({
    publicEnabled: z.boolean(),
    tokenAccessEnabled: z.boolean().default(false),
    linkHash: OperatorPublicSettingsDigestSchema.nullable(),
    allowlist: z.array(z.string()),
    confirmDestructive: z.boolean(),
    remoteId: z.string().uuid(),
    name: z.string(),
    version: OperatorPublicSettingsDigestSchema,
    approvedHelpers: z.array(OperatorKeyIdentitySchema.strict()).optional(),
  })
  .strict();
export type OperatorPublicSettings = z.infer<typeof OperatorPublicSettingsSchema>;

export function findApprovedOperatorHelper(
  settings: OperatorPublicSettings | undefined,
  kid: string,
) {
  return settings?.approvedHelpers?.find((helper) => helper.kid === kid) ?? null;
}

export const OperatorPublicLastConnectionSchema = z
  .object({ at: z.string().datetime(), ip: z.string() })
  .strict()
  .nullable();
