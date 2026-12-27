import { AGY_MODEL_ALIASES } from '../readers/antigravity-model-pricing';
import { resolveCatalogKey, type CatalogMatch, type ModelAliases } from '../readers/catalog-key';
import { COPILOT_MODEL_ALIASES } from '../readers/copilot-model-pricing';
import { DEVIN_MODEL_ALIASES } from '../readers/devin-model-pricing';
import type { ModelUsage } from '../usage/usage-extract.types';
import type { ModelPricing, PricingService } from './pricing.service';

const PROVIDER_ALIASES: Partial<Record<string, ModelAliases>> = {
  agy: AGY_MODEL_ALIASES,
  copilot: COPILOT_MODEL_ALIASES,
  devin: DEVIN_MODEL_ALIASES,
};

const TIER_THRESHOLD = 200_000;

/**
 * - `cache_not_split`: the input count holds cached tokens too, so the amount is
 *   probably too high.
 * - `base_rate`: the model costs more for a request above 200k tokens. A stored
 *   total does not show the size of one request, so the base rate is used.
 */
export type EstimateNote = 'cache_not_split' | 'base_rate';

export interface UsageEstimate {
  /** Null when the row cannot be priced, never 0 for that. */
  usd: number | null;
  /** The provider did not report a token kind that has a rate. */
  incomplete: boolean;
  notes: EstimateNote[];
}

export type EstimateRow = Pick<
  ModelUsage,
  'model' | 'evidence' | 'input' | 'output' | 'cacheRead' | 'cacheWrite'
>;

type Catalog = Pick<PricingService, 'getPricing' | 'hasPricing'>;

/** The catalog entry of a stored model, by the same rules as the session views. */
export function resolveProviderCatalogKey(
  provider: string | null,
  model: string,
  catalog: Pick<Catalog, 'hasPricing'>,
): CatalogMatch | null {
  return resolveCatalogKey(model, catalog, PROVIDER_ALIASES[provider?.toLowerCase() ?? '']);
}

/** Prices one stored model row of one run at the current list prices. */
export function estimateUsageCost(
  provider: string | null,
  row: EstimateRow,
  catalog: Catalog,
): UsageEstimate {
  const unpriced: UsageEstimate = { usd: null, incomplete: false, notes: [] };
  if (row.evidence === 'none') return unpriced;
  const match = resolveProviderCatalogKey(provider, row.model, catalog);
  if (match?.free) return { usd: 0, incomplete: false, notes: [] };
  const rates = match?.key ? catalog.getPricing(match.key) : null;
  if (!rates || (rates.input_cost_per_token === 0 && rates.output_cost_per_token === 0)) {
    return unpriced;
  }

  const kinds: [tokens: number | null, rate: number | undefined][] = [
    [row.input, rates.input_cost_per_token],
    [row.output, rates.output_cost_per_token],
    [row.cacheRead, rates.cache_read_input_token_cost],
    [row.cacheWrite, rates.cache_creation_input_token_cost],
  ];
  const incomplete = kinds.some(([tokens, rate]) => tokens === null && rate !== undefined);
  if (kinds.every(([tokens]) => tokens === null)) return { ...unpriced, incomplete };

  let usd = 0;
  for (const [tokens, rate] of kinds) {
    if (!tokens) continue;
    if (rate === undefined) return unpriced;
    usd += tokens * rate;
  }

  const notes: EstimateNote[] = [];
  if (
    provider?.toLowerCase() === 'agy' &&
    row.cacheRead === null &&
    rates.cache_read_input_token_cost !== undefined
  ) {
    notes.push('cache_not_split');
  }
  const inputSide = (row.input ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0);
  if (inputSide > TIER_THRESHOLD && hasTierRate(rates)) notes.push('base_rate');
  return { usd, incomplete, notes };
}

function hasTierRate(rates: ModelPricing): boolean {
  return [
    rates.input_cost_per_token_above_200k_tokens,
    rates.output_cost_per_token_above_200k_tokens,
    rates.cache_read_input_token_cost_above_200k_tokens,
    rates.cache_creation_input_token_cost_above_200k_tokens,
  ].some((rate) => rate !== undefined);
}

/** Adds the known amounts. The sum is null when no row has one. */
export function sumEstimates(estimates: Iterable<Pick<UsageEstimate, 'usd'>>): {
  usd: number | null;
  /** Rows that are not in `usd`, because they have no amount. */
  unpriced: number;
} {
  let usd: number | null = null;
  let unpriced = 0;
  for (const estimate of estimates) {
    if (estimate.usd === null) unpriced += 1;
    else usd = (usd ?? 0) + estimate.usd;
  }
  return { usd, unpriced };
}
