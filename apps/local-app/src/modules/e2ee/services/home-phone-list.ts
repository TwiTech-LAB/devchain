import type Database from 'better-sqlite3';
import { z } from 'zod';
import { createLogger } from '../../../common/logging/logger';
import { readSettingValue, writeSettingValue } from '../../settings/local/project-settings-slices';
import { DEVICE_KID_RE } from '../../storage/local/helpers/unpaired-devices';

const logger = createLogger('HomePhoneList');

const HOME_PHONES_KEY = 'cloud.e2ee.homePhones';

/**
 * The most phones that Home names in one list, so that invented phones cannot make the request too
 * large for a VM. A phone that is left out works on the VM as before. Un-pairs are never cut.
 */
export const MAX_LISTED_PHONES = 1_000;

const KidSchema = z.string().regex(DEVICE_KID_RE);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const KidTimeSchema = z.object({ kid: KidSchema, at: z.string().datetime() });
export type KidTime = z.infer<typeof KidTimeSchema>;
export const NamedKidTimeSchema = KidTimeSchema.extend({ name: z.string().optional() });

export const VmPhoneSchema = z.object({
  kid: KidSchema,
  name: z.string().optional(),
  /** Verified, or from a scan. The relay cannot make such a phone. An older VM never says it. */
  proven: z.literal(true).optional(),
});
export type VmPhone = z.infer<typeof VmPhoneSchema>;

export const VmPublicKeySchema = z.object({ kid: KidSchema, publicKeyB64: z.string().min(1) });
export type VmPublicKey = z.infer<typeof VmPublicKeySchema>;

/**
 * What Home tells a VM about its phones. It gives no access and refuses nobody: only an item in
 * `unpaired` or `pageUnpaired` removes a phone. The two machines can have different versions, so
 * unknown fields are allowed here and in the answer.
 */
export const HomePhoneListSchema = z.object({
  v: z.literal(1),
  homeId: z.string().uuid(),
  revision: z.number().int().positive().safe(),
  digest: DigestSchema,
  phones: z.array(KidSchema),
  /** Un-pairs of the user at Home that include this VM. */
  unpaired: z.array(KidTimeSchema),
  /** Each un-pair of this Home up to this time is over. */
  ended: z.array(KidTimeSchema),
  /** Un-pairs that the user made on the page of this VM. */
  pageUnpaired: z.array(NamedKidTimeSchema),
});
export type HomePhoneList = z.infer<typeof HomePhoneListSchema>;

/** The phones of a VM, and which list of the asking Home it holds. */
export const VmPhonesSchema = z.object({
  v: z.literal(1),
  revision: z.number().int().nonnegative().safe(),
  digest: DigestSchema.nullable(),
  /** Verified phones first, then the oldest. */
  phones: z.array(VmPhoneSchema),
  unpaired: z.array(NamedKidTimeSchema),
  instanceId: z.string().nullable(),
  key: VmPublicKeySchema.optional(),
});
export type VmPhones = z.infer<typeof VmPhonesSchema>;

/** The last accepted list of each Home, by homeId. A damaged one counts as never received. */
export function readHomePhoneLists(sqlite: Database.Database): Map<string, HomePhoneList> {
  const row = readSettingValue(sqlite, HOME_PHONES_KEY);
  if (row === undefined) return new Map();
  let homes: Record<string, unknown> = {};
  try {
    homes = z
      .object({ v: z.literal(1), homes: z.record(z.unknown()) })
      .parse(JSON.parse(row)).homes;
  } catch {
    logger.warn('The saved phone lists of Home are damaged and are not used');
  }
  const lists = new Map<string, HomePhoneList>();
  for (const [homeId, value] of Object.entries(homes)) {
    const list = HomePhoneListSchema.safeParse(value);
    if (list.success) lists.set(homeId, list.data);
    else logger.warn('A saved phone list of Home is damaged and is not used');
  }
  return lists;
}

/** The caller owns the transaction, so the list and its effect are saved together. */
export function writeHomePhoneLists(
  sqlite: Database.Database,
  lists: ReadonlyMap<string, HomePhoneList>,
): void {
  writeSettingValue(sqlite, HOME_PHONES_KEY, { v: 1, homes: Object.fromEntries(lists) });
}
