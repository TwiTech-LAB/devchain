import { isBase64UrlBytes, isOperatorHelperKid, X25519_PUBLIC_KEY_BYTES } from '@devchain/shared';
import { z } from 'zod';

export const OperatorHelperKidSchema = z.string().refine(isOperatorHelperKid);
export const OperatorHelperLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}]+$/u);

export const OperatorKeyIdentitySchema = z.object({
  kid: OperatorHelperKidSchema,
  publicKey: z.string().refine((value) => isBase64UrlBytes(value, X25519_PUBLIC_KEY_BYTES)),
});

export type OperatorKeyIdentity = z.infer<typeof OperatorKeyIdentitySchema>;

const approvedAtSchema = z.string().datetime();

export const ApprovedOperatorHelperSchema = OperatorKeyIdentitySchema.extend({
  label: OperatorHelperLabelSchema,
  approvedAt: approvedAtSchema,
  lastSeenAt: z.string().datetime(),
});

export type ApprovedOperatorHelper = z.infer<typeof ApprovedOperatorHelperSchema>;

export const OperatorHelperApprovalSchema = ApprovedOperatorHelperSchema.pick({
  kid: true,
  approvedAt: true,
});
export type OperatorHelperApproval = z.infer<typeof OperatorHelperApprovalSchema>;

export const RevokedOperatorHelperSchema = OperatorKeyIdentitySchema.extend({
  approvedAt: approvedAtSchema.optional(),
});

export function approvedHelperIdentities(
  helpers: readonly ApprovedOperatorHelper[],
): OperatorKeyIdentity[] {
  return helpers
    .map(({ kid, publicKey }) => ({ kid, publicKey }))
    .sort((a, b) => a.kid.localeCompare(b.kid));
}
