/**
 * Antigravity (`agy`) model → pricing-key mapping.
 *
 * `agy models` lists its models by DISPLAY name; the per-conversation `.db`
 * records both a model id (protobuf field `1.19`) and the display name (`1.21`,
 * e.g. `Gemini 3.5 Flash (High)`). Two `1.19` id shapes occur across agy versions:
 * a family alias (`gemini-3-flash-a`) AND a per-variant form
 * (`gemini-3.5-flash-low|medium|high`, `gpt-oss-120b-medium`). The reasoning suffix
 * `(Low|Medium|High|Thinking)` does not change the per-token price.
 *
 * A rule matches a WHOLE name, so an unlisted variant (`…-flash-ultra`) is
 * unpriced and never gets the price of its family. A Gemini ID with no rule finds
 * only the `gemini/` entry of that exact ID. Each key of a rule is an exact
 * `data/pricing.json` key; `gemini-3.1-pro` is keyed `gemini-3.1-pro-preview` there.
 * GPT-OSS 120B is the free open-weight model agy hosts at no cost; no LiteLLM key
 * represents that free hosting, so it is mapped as `isFree` rather than to a paid
 * vendor key.
 */
import type { PricingServiceInterface } from '../services/pricing.interface';
import type { AgyTokenMetrics } from './antigravity-metrics.reader';
import { resolveCatalogKey, type CatalogMatch, type ModelAliases } from './catalog-key';

/** GPT-OSS 120B context window (tokens) — used for the free model's window. */
export const AGY_FREE_CONTEXT_WINDOW = 131_072;

export interface AgyPricingMapping {
  /** Exact `pricing.json` key, or `null` for the free model. */
  pricingKey: string | null;
  /** Whether agy runs this model at no cost (open-weight). */
  isFree: boolean;
  /** Context window override when the model is free (else read from pricing). */
  freeContextWindow?: number;
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|thinking)$/;

const FAMILY_RULES: Array<{ test: RegExp; mapping: AgyPricingMapping }> = [
  {
    test: /^(gemini-3[.-]5-flash|gemini-3-flash-a)$/,
    mapping: { pricingKey: 'gemini-3.5-flash', isFree: false },
  },
  {
    test: /^gemini-3[.-]1-pro$/,
    mapping: { pricingKey: 'gemini-3.1-pro-preview', isFree: false },
  },
  {
    test: /^(claude-)?sonnet-4[.-]6$/,
    mapping: { pricingKey: 'claude-sonnet-4-6', isFree: false },
  },
  {
    test: /^(claude-)?opus-4[.-]6$/,
    mapping: { pricingKey: 'claude-opus-4-6', isFree: false },
  },
  {
    test: /^gpt-?oss-120b$/,
    mapping: { pricingKey: null, isFree: true, freeContextWindow: AGY_FREE_CONTEXT_WINDOW },
  },
];

/** `Gemini 3.5 Flash (High)` → `gemini-3.5-flash-high`; an id stays as it is. */
function toId(name: string): string {
  return name.trim().toLowerCase().replace(/[()]/g, '').replace(/\s+/g, '-');
}

/**
 * Resolve a pricing mapping from an agy model id, else its display name. Returns
 * `null` when neither is a known name (caller treats this as a fail-loud
 * "unknown model" signal rather than silently free).
 */
export function mapAgyModelToPricing(
  displayName?: string,
  modelId?: string,
): AgyPricingMapping | null {
  for (const name of [modelId, displayName]) {
    if (!name) continue;
    const id = toId(name).replace(EFFORT_SUFFIX_RE, '');
    const rule = FAMILY_RULES.find(({ test }) => test.test(id));
    if (rule) return rule.mapping;
  }
  return null;
}

export const AGY_MODEL_ALIASES: ModelAliases = {
  normalize: toId,
  effort: EFFORT_SUFFIX_RE,
  spelling: (id) =>
    mapAgyModelToPricing(undefined, id)?.pricingKey ??
    (id.startsWith('gemini-') ? `gemini/${id}` : null),
  isFree: (id) => mapAgyModelToPricing(undefined, id)?.isFree ?? false,
};

/** The catalog entry of a generation or a conversation: its model id, else its display name. */
export function resolveAgyPricing(
  decoded: { modelId?: string; displayName?: string },
  pricing: Pick<PricingServiceInterface, 'hasPricing'>,
): CatalogMatch | null {
  return (
    resolveCatalogKey(decoded.modelId, pricing, AGY_MODEL_ALIASES) ??
    resolveCatalogKey(decoded.displayName, pricing, AGY_MODEL_ALIASES)
  );
}

/**
 * The cost of a conversation, each model at its own rate. A generation without a
 * name of its own uses the names of the conversation. A model without a price adds
 * $0 and one warning.
 */
export function priceAgyUsage(
  decoded: Pick<AgyTokenMetrics, 'modelId' | 'displayName' | 'usageByName'>,
  pricing: Pick<PricingServiceInterface, 'hasPricing' | 'calculateMessageCost'>,
): { costUsd: number; warnings: string[] } {
  const tokensByKey = new Map<string, { input: number; output: number }>();
  const unpriced = new Set<string>();
  for (const usage of decoded.usageByName) {
    const names = usage.modelId || usage.displayName ? usage : decoded;
    const match = resolveAgyPricing(names, pricing);
    const model = names.modelId || names.displayName;
    if (!match && model) unpriced.add(model);
    if (!match?.key || match.free) continue;
    const tokens = tokensByKey.get(match.key) ?? { input: 0, output: 0 };
    tokens.input += usage.inputTokens;
    tokens.output += usage.outputTokens;
    tokensByKey.set(match.key, tokens);
  }
  let costUsd = 0;
  for (const [key, { input, output }] of tokensByKey) {
    costUsd += pricing.calculateMessageCost(key, input, output, 0, 0);
  }
  return {
    costUsd,
    warnings: [...unpriced].map(
      (model) => `agy metrics: no pricing mapping for model "${model}" — cost reported as $0`,
    ),
  };
}
