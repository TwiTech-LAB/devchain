import { z } from 'zod';
import { NamedKidTimeSchema, VmPhoneSchema, type VmPhone } from './home-phone-list';

/**
 * The most phones without a proof that one VM reset saves. The relay can invent such phones, and
 * they must not fill the settings of Home.
 */
const MAX_UNPROVEN = 200;

/** What Home keeps of a VM that the user resets, for the VM that replaces it. */
export const CarriedSchema = z.object({
  /** The old VM. It must not get back its own un-pairs, because it would confirm them. */
  certificateFingerprint: z.string(),
  /** A record of names. It gives no access, and a phone that is not in it can connect too. */
  phones: z.array(VmPhoneSchema),
  /** The un-pairs of the user on the page of the old VM. Never cut. */
  unpaired: z.array(NamedKidTimeSchema),
});
export type Carried = z.infer<typeof CarriedSchema>;

/**
 * The phones that a reset saves. The saved ones come first, because they are older. A proven phone
 * is never cut: only the user can make one, with a scan or a number comparison.
 */
export function selectCarriedPhones(
  saved: readonly VmPhone[],
  present: readonly VmPhone[],
  leftOut: ReadonlySet<string>,
): { kept: VmPhone[]; cut: VmPhone[] } {
  const phones = new Map(saved.map((phone) => [phone.kid, phone]));
  for (const phone of present) {
    const before = phones.get(phone.kid);
    const name = phone.name ?? before?.name;
    phones.set(phone.kid, {
      kid: phone.kid,
      ...(name !== undefined && { name }),
      ...((phone.proven || before?.proven) && { proven: true as const }),
    });
  }
  const candidates = [...phones.values()].filter(({ kid }) => !leftOut.has(kid));
  const unproven = candidates.filter(({ proven }) => !proven);
  return {
    kept: [...candidates.filter(({ proven }) => proven), ...unproven.slice(0, MAX_UNPROVEN)],
    cut: unproven.slice(MAX_UNPROVEN),
  };
}
