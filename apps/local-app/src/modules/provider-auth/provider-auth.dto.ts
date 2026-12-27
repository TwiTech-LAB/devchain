import { z } from 'zod';
import type { ProviderAuthEntry } from '../storage/models/domain.models';
import {
  PROVIDER_AUTH_ENV_KEY_PATTERN,
  RESERVED_PROVIDER_AUTH_ENV_KEYS,
} from './provider-auth-adapters';

/** Vault metadata as the routes return it: no ciphertext, no payload. */
export type ProviderAuthEntryDto = Omit<ProviderAuthEntry, 'payloadCiphertext'>;

export interface ProviderAuthListItem extends ProviderAuthEntryDto {
  /** The VM that this login was saved from, while that VM can still use it. */
  savedFrom: { remoteId: string; name: string } | null;
}

const ENV_KEY_MESSAGE = 'envKey must be an upper-case style environment variable name';

export const ProviderAuthEnvKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(PROVIDER_AUTH_ENV_KEY_PATTERN, ENV_KEY_MESSAGE)
  .refine((key) => !RESERVED_PROVIDER_AUTH_ENV_KEYS.has(key), {
    message: 'This environment key is reserved and cannot be stored.',
  });

/** Env values stay single-line and inside the claim endpoint's size bound. */
export const ProviderAuthEnvValueSchema = z
  .string()
  .min(1)
  .max(16 * 1024)
  .refine((value) => !/[\0\r\n]/.test(value), {
    message: 'The value must be a single line without control characters.',
  });

/** The VM has a login that no stored entry has, so it is lost when the operation goes on. */
export const PROVIDER_AUTH_LOGIN_NOT_STORED = 'PROVIDER_AUTH_LOGIN_NOT_STORED';

/** A login that only the VM has. `id` is its fingerprint, which is valid for one operation. */
export interface UnsavedLogin {
  name: string;
  id: string;
  /** The VM's content is a readable login, so the user can store it as a new entry. */
  savable?: true;
}

/** An entry that one operation made from a login of the VM. `id` is the `UnsavedLogin` id. */
export interface LoginCopy {
  name: string;
  id: string;
  entryId: string;
  /** `updatedAt` of the entry after this operation wrote it; another time shows a later change. */
  updatedAt: string;
}

/** A copy that stays after a Cancel. */
export interface KeptLoginCopy extends LoginCopy {
  /** Absent when the user changed the entry or uses it. */
  reason?: 'unproven' | 'delete-failed';
}

/**
 * The logins that the user has not accepted to lose. `changed`: the user accepted a login of this
 * name, and it is another one now. An entry of another shape counts for nothing.
 */
export function unconfirmedLogins(
  unsaved: readonly UnsavedLogin[] = [],
  confirmed: readonly UnsavedLogin[] = [],
): Array<UnsavedLogin & { changed: boolean }> {
  return unsaved
    .filter(
      (login) =>
        login.id && !confirmed.some(({ name, id }) => name === login.name && id === login.id),
    )
    .map((login) => ({ ...login, changed: confirmed.some(({ name }) => name === login.name) }));
}

/** What the user loses. It also fits Change logins, where the VM itself stays. */
export function unsavedLoginsText(logins: Array<{ name: string; changed: boolean }>): string {
  const names = logins.map(({ name }) => name);
  const changed = logins.filter((login) => login.changed).map(({ name }) => name);
  const loss =
    names.length === 1
      ? `The VM has ${/^[aeiou]/i.test(names[0]) ? 'an' : 'a'} ${names[0]} login that DevChain did not save. ` +
        'It is another login, or a newer version of the stored one that DevChain could not match. ' +
        'It will be lost, and the stored login may no longer work.'
      : `The VM has logins that DevChain did not save: ${names.join(', ')}. ` +
        'They are other logins, or newer versions of the stored ones that DevChain could not match. ' +
        'They will be lost, and the stored logins may no longer work.';
  if (changed.length === 0) return loss;
  if (names.length === 1) return `${loss} This login changed after you confirmed.`;
  return changed.length === 1
    ? `${loss} This login changed after you confirmed: ${changed[0]}.`
    : `${loss} These logins changed after you confirmed: ${changed.join(', ')}.`;
}

export const PROVIDER_AUTH_LABEL_MAX_LENGTH = 128;

const LabelSchema = z.string().trim().min(1).max(PROVIDER_AUTH_LABEL_MAX_LENGTH);

const ProviderSchema = z.string().trim().min(1).max(32);

/** Paste a token: either `{ provider, label, token }` (fixed env key) or the generic `{ envKey, value }` form. */
export const CreateProviderAuthStaticSchema = z.union([
  z
    .object({ provider: ProviderSchema, label: LabelSchema, token: ProviderAuthEnvValueSchema })
    .strict(),
  z
    .object({
      provider: ProviderSchema,
      label: LabelSchema,
      envKey: ProviderAuthEnvKeySchema,
      value: ProviderAuthEnvValueSchema,
    })
    .strict(),
]);

export type CreateProviderAuthStaticData = z.infer<typeof CreateProviderAuthStaticSchema>;

const OPENCODE_PROVIDER_ID = /^[a-z0-9][a-z0-9-]*$/i;

/** File keys must match exactly; only the import request schema trims user input. */
export function isOpencodeProviderId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && OPENCODE_PROVIDER_ID.test(value);
}

const OpencodeProviderIdSchema = z.string().trim().refine(isOpencodeProviderId, {
  message: 'providerId must be 1-128 letters, digits or dashes.',
});

export const ImportOpencodeSchema = z
  .object({
    providerIds: z.array(OpencodeProviderIdSchema).min(1),
  })
  .strict();

export const ImportDevinSchema = z.object({ label: LabelSchema }).strict();

export type ImportOpencodeData = z.infer<typeof ImportOpencodeSchema>;

/** One row of the opencode-logins list: an id and a fixed type, never a credential value. */
export interface OpencodeLoginDto {
  providerId: string;
  type: 'api' | 'wellknown' | 'oauth' | 'other';
  importable: boolean;
  imported: boolean;
}

export const ProviderAuthEntryIdSchema = z.string().uuid();

export const CheckoutSchema = z
  .object({
    remoteId: z.string().uuid(),
  })
  .strict();

export const RenameProviderAuthSchema = z.object({ label: LabelSchema }).strict();

export type PerProviderIdImportResult =
  | { providerId: string; outcome: 'imported'; entryId: string }
  | { providerId: string; outcome: 'refused'; reason: string }
  | { providerId: string; outcome: 'missing' };

export const GenerateProviderAuthSchema = z
  .object({ provider: ProviderSchema, label: LabelSchema.optional() })
  .strict();

export const ProviderAuthGenerationIdSchema = z.string().uuid();
