// DeepSeek price table. Prices change: re-check the source and bump `version`
// (the date it was checked) whenever a value here changes.

export const PRICE_TABLE = {
  version: '2026-12-15',
  currency: 'USD',
  unit: 'per 1M tokens',
  source: 'https://api-docs.deepseek.com/quick_start/pricing',
  rates: {
    'deepseek-flash': {
      off_peak: { cacheHitInput: 0.003, cacheMissInput: 0.15, output: 0.6 },
      peak: { cacheHitInput: 0.006, cacheMissInput: 0.3, output: 1.2 },
    },
    'deepseek-v4-pro': {
      off_peak: { cacheHitInput: 0.022, cacheMissInput: 0.66, output: 1.98 },
      peak: { cacheHitInput: 0.044, cacheMissInput: 1.32, output: 3.96 },
    },
  },
} as const;

export type ModelId = keyof typeof PRICE_TABLE.rates;
export type Tariff = 'peak' | 'off_peak';

/** Tokens billed for one response, as reported by the API (`usage`). */
export interface Usage {
  cacheHitInputTokens: number;
  cacheMissInputTokens: number;
  /** Includes reasoning tokens when thinking is on. */
  outputTokens: number;
}

/**
 * Peak is 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday.
 * Always computed in UTC: the machine's local clock is irrelevant.
 * Chinese public holidays are off-peak but not modelled, so they are billed
 * here as peak: the error only ever overestimates cost.
 */
export function tariffAt(at: Date): Tariff {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return 'off_peak';
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10) ? 'peak' : 'off_peak';
}

export function costUsd(model: ModelId, usage: Usage, at: Date): { usd: number; tariff: Tariff } {
  const tariff = tariffAt(at);
  const r = PRICE_TABLE.rates[model][tariff];
  const usd =
    (usage.cacheHitInputTokens * r.cacheHitInput +
      usage.cacheMissInputTokens * r.cacheMissInput +
      usage.outputTokens * r.output) /
    1_000_000;
  return { usd, tariff };
}

/**
 * Upper bound for a call that has not happened yet: every input token as a
 * cache miss, the full output allowance used, at peak rates (a call can start
 * in off-peak and be billed in peak).
 */
export function worstCaseCostUsd(model: ModelId, inputTokens: number, maxOutputTokens: number): number {
  const r = PRICE_TABLE.rates[model].peak;
  return (inputTokens * r.cacheMissInput + maxOutputTokens * r.output) / 1_000_000;
}
