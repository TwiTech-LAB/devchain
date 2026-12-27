import { Logger } from '@nestjs/common';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { resolveCatalogKey, type ModelAliases } from './catalog-key';

/**
 * GitHub Copilot model → `pricing.json` key mapping (USD cost parity).
 *
 * Copilot proxies third-party models (Claude / GPT / Gemini) and records the
 * underlying model id in `assistant.message.model`, `session.shutdown.modelMetrics`
 * keys, and `currentModel`, in the form `<family>-<variant>-<version>`
 * (`claude-haiku-4.5`, `gpt-5-mini`). `pricing.json` has `github_copilot/` entries
 * for most of them, which can differ from the generic rate; `resolveCatalogKey`
 * tries those first. The rules below only add spellings that the catalog lacks,
 * and each matches a WHOLE id: an unlisted variant is unpriced and never gets
 * the price of its family.
 *
 * `auto` is a SELECTOR, not a billable model (`session.model_change.newModel`):
 * it returns `null`. Callers must resolve `auto` to the concrete per-message
 * `assistant.message.model` before pricing.
 *
 * UNKNOWN model → `null`. Cost callers MUST treat this as fail-loud ($0 + a
 * warning) and never silently fold an unpriced model into parity or invent a
 * rate (see `calculateCopilotMessageCost`).
 */

const logger = new Logger('CopilotModelPricing');

// `max` is not listed: it also names models (`gpt-5.1-codex-max`).
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/;

/** Each `pricingKey` is an EXACT key present in `data/pricing.json`. */
const FAMILY_RULES: Array<{ test: RegExp; pricingKey: string }> = [
  { test: /^(claude-)?haiku-4[.-]5$/, pricingKey: 'claude-haiku-4-5' },
  { test: /^(claude-)?sonnet-4[.-]5$/, pricingKey: 'claude-sonnet-4-5' },
  { test: /^(claude-)?opus-4[.-]5$/, pricingKey: 'claude-opus-4-5' },
  { test: /^gpt-?5-?mini$/, pricingKey: 'gpt-5-mini' },
  { test: /^gpt-?5$/, pricingKey: 'gpt-5' },
  { test: /^gemini-2[.-]5-pro$/, pricingKey: 'gemini-2.5-pro' },
  { test: /^gemini-2[.-]5-flash$/, pricingKey: 'gemini-2.5-flash' },
];

/**
 * The generic `pricing.json` key that a Copilot model id is a spelling of, or
 * `null` when the id is empty, `auto`, or has no rule (the caller treats `null`
 * as a fail-loud "unknown model" signal, never silently free).
 */
export function mapCopilotModelToPricing(modelId?: string | null): string | null {
  if (!modelId) return null;
  const id = modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, '');
  return FAMILY_RULES.find((rule) => rule.test.test(id))?.pricingKey ?? null;
}

export const COPILOT_MODEL_ALIASES: ModelAliases = {
  prefix: 'github_copilot/',
  effort: EFFORT_SUFFIX_RE,
  spelling: mapCopilotModelToPricing,
};

/** Per-message token usage for Copilot cost calculation. */
export interface CopilotPricingUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * Compute USD cost for a Copilot message by resolving its underlying model id to
 * a `pricing.json` key and delegating to `PricingService`. An UNKNOWN model (no
 * catalog entry) is fail-loud: it logs a WARNING and returns `$0` — it never
 * folds into parity or invents a rate. (Copilot's own `session.shutdown`
 * `requests.cost` AI-Credits figure is a separate native metric, not this USD map.)
 */
export function calculateCopilotMessageCost(
  modelId: string | null | undefined,
  usage: CopilotPricingUsage,
  pricingService: PricingServiceInterface,
  log: Pick<Logger, 'warn'> = logger,
): number {
  const pricingKey = resolveCatalogKey(modelId, pricingService, COPILOT_MODEL_ALIASES)?.key;
  if (!pricingKey) {
    log.warn(
      `No USD pricing mapping for Copilot model "${modelId ?? ''}" — cost reported as $0 ` +
        `(not folded into parity). Refresh pricing.json, or add a spelling in copilot-model-pricing.ts.`,
    );
    return 0;
  }
  return pricingService.calculateMessageCost(
    pricingKey,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheCreationTokens,
  );
}
