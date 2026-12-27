import * as pricingData from '../data/pricing.json';
import { PricingService } from './pricing.service';
import {
  estimateUsageCost,
  resolveProviderCatalogKey,
  sumEstimates,
  type EstimateRow,
} from './usage-estimate';

const catalog = new PricingService();

function row(model: string, counts: Partial<EstimateRow> = {}): EstimateRow {
  return {
    model,
    evidence: 'request',
    input: 1000,
    output: 100,
    cacheRead: 0,
    cacheWrite: 0,
    ...counts,
  };
}

const keyOf = (provider: string, model: string) =>
  resolveProviderCatalogKey(provider, model, catalog)?.key ?? null;

describe('resolveProviderCatalogKey', () => {
  it('gives every Copilot model of the table its own entry', () => {
    const keys = Object.keys(pricingData).filter((key) => key.startsWith('github_copilot/'));
    expect(keys).toContain('github_copilot/gpt-5.6-sol');
    for (const key of keys) expect(keyOf('copilot', key.slice('github_copilot/'.length))).toBe(key);
  });

  it.each([
    ['copilot', 'claude-opus-4.5', 'claude-opus-4-5'],
    ['copilot', 'gpt-5.4-mini-high', 'github_copilot/gpt-5.4-mini'],
    ['agy', 'gemini-3.5-flash-lite-low', 'gemini-3.5-flash-lite'],
    ['agy', 'Gemini 3.1 Pro (High)', 'gemini-3.1-pro-preview'],
    ['agy', 'Claude Sonnet 4.6 (Thinking)', 'claude-sonnet-4-6'],
    ['devin', 'claude-fable-5-1-xhigh', 'claude-fable-5-1'],
  ])('resolves the %s spelling %s to %s', (provider, model, key) => {
    expect(keyOf(provider, model)).toBe(key);
  });

  it.each([
    ['copilot', 'gpt-5.4-ultra'],
    ['copilot', 'claude-haiku-4.5-fast'],
    ['agy', 'gemini-3.5-flash-ultra'],
    ['agy', 'gemini-3-flash'],
    ['devin', 'swe-2-flash-high'],
    ['codex', 'gpt-5.5-high'],
  ])('gives the unlisted %s variant %s no key', (provider, model) => {
    expect(keyOf(provider, model)).toBeNull();
  });
});

describe('estimateUsageCost', () => {
  // Rates per million tokens (input / output / cache read / cache write) are in each case name.
  it.each<[name: string, provider: string, stored: EstimateRow, usd: number]>([
    [
      'Claude 3 / 15 / 0.30 / 3.75',
      'claude',
      row('claude-sonnet-4-6', { cacheRead: 10_000, cacheWrite: 2000 }),
      0.003 + 0.0015 + 0.003 + 0.0075,
    ],
    [
      'Codex 5 / 30 / 0.50 / no rate',
      'codex',
      row('gpt-5.5', { evidence: 'turn_context', cacheRead: 10_000, cacheWrite: null }),
      0.005 + 0.003 + 0.005,
    ],
    [
      'OpenCode 2 / 10 / 0.20 / 2.50',
      'opencode',
      row('claude-sonnet-5', { cacheRead: 5000 }),
      0.002 + 0.001 + 0.001,
    ],
    [
      'Copilot 4 / 20 / 0.40 / 5, not the generic 5 / 30',
      'copilot',
      row('gpt-5.6-sol', { evidence: 'run_summary', cacheRead: 5000, cacheWrite: 1000 }),
      0.004 + 0.002 + 0.002 + 0.005,
    ],
    [
      'Devin 0.50 / 2.50 / 0.20 / no rate',
      'devin',
      row('swe-1-6', { cacheRead: 5000, cacheWrite: null }),
      0.0005 + 0.00025 + 0.001,
    ],
  ])('prices a complete row: %s', (_name, provider, stored, usd) => {
    const estimate = estimateUsageCost(provider, stored, catalog);
    expect(estimate.usd).toBeCloseTo(usd, 12);
    expect(estimate).toMatchObject({ incomplete: false, notes: [] });
  });

  // Rates per million, input / output: 1.50 / 9 and 3 / 15.
  it.each([
    ['gemini-3-flash-a', 0.0015 + 0.0009],
    ['gemini-4-neon', 0.003 + 0.0015],
  ])('marks an agy %s row, which has no cache split, as incomplete', (model, usd) => {
    const stored = row(model, { cacheRead: null, cacheWrite: null });
    const estimate = estimateUsageCost('agy', stored, catalog);
    expect(estimate.usd).toBeCloseTo(usd, 12);
    expect(estimate).toMatchObject({ incomplete: true, notes: ['cache_not_split'] });
  });

  it.each([
    ['cache read', 'codex', row('gpt-5.5', { cacheRead: null })],
    ['cache write', 'claude', row('claude-sonnet-4-6', { cacheWrite: null })],
    ['input', 'copilot', row('gpt-5.4', { input: null, cacheRead: null, cacheWrite: null })],
  ])('marks a row with no reported %s as incomplete', (_kind, provider, stored) => {
    const estimate = estimateUsageCost(provider, stored, catalog);
    expect(estimate.usd).toBeGreaterThan(0);
    expect(estimate).toMatchObject({ incomplete: true, notes: [] });
  });

  it.each([
    ['an unknown model', 'claude', row('claude-unknown-9')],
    ['no model', 'devin', row('', { evidence: 'none' })],
    ['a model that only looks like a listed one', 'copilot', row('gpt-5.4-ultra')],
    ['0/0 rates that nobody declares free', 'opencode', row('gemini-flash-experimental')],
    ['tokens of a kind with no rate', 'codex', row('gpt-5.5', { cacheWrite: 1 })],
    [
      'no reported count',
      'claude',
      row('claude-sonnet-4-6', { input: null, output: null, cacheRead: null, cacheWrite: null }),
    ],
  ])('gives no amount for %s', (_case, provider, stored) => {
    expect(estimateUsageCost(provider, stored, catalog).usd).toBeNull();
  });

  it.each([
    ['agy', 'gpt-oss-120b-medium'],
    ['devin', 'swe-2-flash-medium'],
  ])('prices the free %s model %s at 0', (provider, model) => {
    const stored = row(model, { cacheRead: null, cacheWrite: null });
    expect(estimateUsageCost(provider, stored, catalog)).toEqual({
      usd: 0,
      incomplete: false,
      notes: [],
    });
  });

  it.each([
    ['above 200k with a tier rate', 'gemini-2.5-pro', 150_000, 50_001, ['base_rate']],
    ['at 200k with a tier rate', 'gemini-2.5-pro', 150_000, 50_000, []],
    ['above 200k with no tier rate', 'gpt-5.5', 150_000, 50_001, []],
  ])('notes the base rate only when it matters: %s', (_case, model, input, cacheRead, notes) => {
    const estimate = estimateUsageCost('opencode', row(model, { input, cacheRead }), catalog);
    expect(estimate.notes).toEqual(notes);
  });

  it('uses the base rate for all tokens of a long row', () => {
    const stored = row('gemini-2.5-pro', { input: 1_000_000, output: 0 });
    expect(estimateUsageCost('opencode', stored, catalog).usd).toBeCloseTo(1.25, 9);
  });
});

describe('sumEstimates', () => {
  it.each([
    ['adds known amounts and counts the others', [0.5, null, 0.25], { usd: 0.75, unpriced: 1 }],
    ['keeps a real zero', [0], { usd: 0, unpriced: 0 }],
    ['has no sum when no row has an amount', [null, null], { usd: null, unpriced: 2 }],
    ['has no sum for no rows', [], { usd: null, unpriced: 0 }],
  ])('%s', (_name, amounts, expected) => {
    expect(sumEstimates(amounts.map((usd) => ({ usd })))).toEqual(expected);
  });
});
