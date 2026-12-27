import type { PricingServiceInterface } from '../services/pricing.interface';

/** How the model names of one provider relate to the keys of `pricing.json`. */
export interface ModelAliases {
  /** Prefix of the provider's own catalog entries, which can have their own rates. */
  prefix?: string;
  /** Turns a display name into the ID form. */
  normalize?(name: string): string;
  /** Trailing reasoning effort of an ID. It must not change the rate. */
  effort: RegExp;
  /** The catalog key that `id` is another spelling of, never a similar model. */
  spelling(id: string): string | null;
  /** Whether the provider runs the model at no cost. A 0 rate alone does not say so. */
  isFree?(id: string): boolean;
}

export interface CatalogMatch {
  /** Exact `pricing.json` key, or null for a free model with no entry. */
  key: string | null;
  free: boolean;
}

/**
 * The one lookup from an observed model to its catalog entry, for session views
 * and estimates alike: the provider's own entry, the exact model, the model
 * without its effort suffix, then another spelling. Null means "not priced".
 */
export function resolveCatalogKey(
  model: string | null | undefined,
  pricing: Pick<PricingServiceInterface, 'hasPricing'>,
  aliases?: ModelAliases,
): CatalogMatch | null {
  const name = model?.trim().toLowerCase();
  if (!name) return null;
  const id = aliases?.normalize?.(name) ?? name;
  const key = findKey(id, pricing, aliases);
  const free = aliases?.isFree?.(id) ?? false;
  return key !== null || free ? { key, free } : null;
}

function findKey(
  id: string,
  pricing: Pick<PricingServiceInterface, 'hasPricing'>,
  aliases?: ModelAliases,
): string | null {
  const listed = (key: string) => pricing.hasPricing?.(key) === true;
  const base = aliases ? id.replace(aliases.effort, '') : id;
  for (const candidate of new Set([id, base])) {
    if (aliases?.prefix && listed(aliases.prefix + candidate)) return aliases.prefix + candidate;
    if (listed(candidate)) return candidate;
  }
  const spelling = aliases?.spelling(base) ?? null;
  // A pricing service without `hasPricing` counts as priced (see its interface).
  return spelling !== null && pricing.hasPricing?.(spelling) !== false ? spelling : null;
}
