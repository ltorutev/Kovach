// Models Kovach may call, with their provider and prices. Prices change: re-check the sources and bump `version`
// (the date they were checked) whenever a value here changes. A model that is not here cannot be called.

export type ProviderId = 'deepseek' | 'openai' | 'openrouter';

interface Rates {
  cacheHitInput: number;
  cacheMissInput: number;
  output: number;
}

/** DeepSeek bills by time of day (peak / off-peak); the others have a single price. */
type ModelPricing = { off_peak: Rates; peak: Rates } | { flat: Rates };

/**
 * How much a reasoning model may think, sent as OpenRouter's `reasoning` field. Thinking counts against max_tokens,
 * so without it some models spend the whole allowance thinking and answer nothing (finish_reason=length).
 * `effort` is a level; `maxTokens` caps the thinking itself. OpenRouter only (DeepSeek uses ChatRequest.thinking).
 */
export type ReasoningSetting = { effort: 'low' | 'medium' | 'high' } | { maxTokens: number };

interface ModelEntry {
  provider: ProviderId;
  /** The name the provider's API expects. */
  apiModel: string;
  pricing: ModelPricing;
  /** Unset: the model's own default. */
  reasoning?: ReasoningSetting;
}

export const PRICE_TABLE = {
  version: '2026-12-17',
  currency: 'USD',
  unit: 'per 1M tokens',
  sources: {
    deepseek: 'https://api-docs.deepseek.com/quick_start/pricing',
    openai: 'https://developers.openai.com/api/docs/pricing',
    openrouter: 'https://openrouter.ai/<model slug> (model page)',
  },
  models: {
    'deepseek-flash': {
      provider: 'deepseek',
      apiModel: 'deepseek-flash',
      pricing: {
        off_peak: { cacheHitInput: 0.003, cacheMissInput: 0.15, output: 0.6 },
        peak: { cacheHitInput: 0.006, cacheMissInput: 0.3, output: 1.2 },
      },
    },
    'deepseek-v4-pro': {
      provider: 'deepseek',
      apiModel: 'deepseek-v4-pro',
      pricing: {
        off_peak: { cacheHitInput: 0.022, cacheMissInput: 0.66, output: 1.98 },
        peak: { cacheHitInput: 0.044, cacheMissInput: 1.32, output: 3.96 },
      },
    },
    'gpt-6.1-terra': {
      provider: 'openai',
      apiModel: 'gpt-6.1-terra',
      pricing: { flat: { cacheHitInput: 0.05, cacheMissInput: 1, output: 5 } },
    },
    'gpt-6-luna': {
      provider: 'openai',
      apiModel: 'gpt-6-luna',
      pricing: { flat: { cacheHitInput: 0.05, cacheMissInput: 1, output: 5 } },
    },
    // OpenRouter reports the real cost of each call (usage.cost), which is what gets recorded. These rates are only
    // for the budget check before the call: the dearest endpoint listed (regional ones are 10% above the base price).
    'claude-sonnet-5.5': {
      provider: 'openrouter',
      apiModel: 'anthropic/claude-sonnet-5.5',
      pricing: { flat: { cacheHitInput: 0.11, cacheMissInput: 2.2, output: 11 } },
    },
    'flint-v1.1': {
      provider: 'openrouter',
      apiModel: 'recursive/flint-v1.1:free',
      pricing: { flat: { cacheHitInput: 0, cacheMissInput: 0, output: 0 } },
    },
    'nemotron-3.5-super-vl:free': {
      provider: 'openrouter',
      apiModel: 'nvidia/nemotron-3.5-super-vl:free',
      pricing: { flat: { cacheHitInput: 0, cacheMissInput: 0, output: 0 } },
      reasoning: { effort: 'low' },
    },
    'muse-ember-1.1': {
      provider: 'openrouter',
      apiModel: 'meta/muse-ember-1.1',
      pricing: { flat: { cacheHitInput: 0.07, cacheMissInput: 0.07, output: 0.35 } },
      reasoning: { effort: 'low' },
    },
    'upstage/solar-mini-4-5': {
      provider: 'openrouter',
      apiModel: 'upstage/solar-mini-4-5',
      pricing: { flat: { cacheHitInput: 0, cacheMissInput: 0, output: 0 } },
      reasoning: { effort: 'low' },
    },
  },
} as const satisfies {
  version: string;
  currency: string;
  unit: string;
  sources: Record<ProviderId, string>;
  models: Record<string, ModelEntry>;
};

export type ModelId = keyof typeof PRICE_TABLE.models;
export type Tariff = 'peak' | 'off_peak' | 'flat';

/** Tokens billed for one response, as reported by the API (`usage`). */
export interface Usage {
  cacheHitInputTokens: number;
  cacheMissInputTokens: number;
  /** Includes reasoning tokens when thinking is on. */
  outputTokens: number;
}

export function isModelId(value: string): value is ModelId {
  return Object.hasOwn(PRICE_TABLE.models, value);
}

export function modelEntry(model: ModelId): ModelEntry {
  return PRICE_TABLE.models[model];
}

/**
 * DeepSeek's peak is 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday.
 * Always computed in UTC: the machine's local clock is irrelevant.
 * Chinese public holidays are off-peak but not modelled, so they are billed
 * here as peak: the error only ever overestimates cost.
 */
export function tariffAt(at: Date): 'peak' | 'off_peak' {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return 'off_peak';
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10) ? 'peak' : 'off_peak';
}

function ratesAt(model: ModelId, at: Date): { rates: Rates; tariff: Tariff } {
  const pricing: ModelPricing = PRICE_TABLE.models[model].pricing;
  if ('flat' in pricing) return { rates: pricing.flat, tariff: 'flat' };
  const tariff = tariffAt(at);
  return { rates: pricing[tariff], tariff };
}

export function costUsd(model: ModelId, usage: Usage, at: Date): { usd: number; tariff: Tariff } {
  const { rates: r, tariff } = ratesAt(model, at);
  const usd =
    (usage.cacheHitInputTokens * r.cacheHitInput +
      usage.cacheMissInputTokens * r.cacheMissInput +
      usage.outputTokens * r.output) /
    1_000_000;
  return { usd, tariff };
}

/**
 * Upper bound for a call that has not happened yet: every input token as a
 * cache miss, the full output allowance used, at peak rates where there are
 * any (a call can start in off-peak and be billed in peak).
 */
export function worstCaseCostUsd(model: ModelId, inputTokens: number, maxOutputTokens: number): number {
  const pricing: ModelPricing = PRICE_TABLE.models[model].pricing;
  const r = 'flat' in pricing ? pricing.flat : pricing.peak;
  return (inputTokens * r.cacheMissInput + maxOutputTokens * r.output) / 1_000_000;
}
