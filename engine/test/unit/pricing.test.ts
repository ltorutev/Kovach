import { describe, expect, it } from 'vitest';
import {
  costUsd,
  isModelId,
  modelEntry,
  PRICE_TABLE,
  tariffAt,
  worstCaseCostUsd,
} from '../../src/app/guardrails/pricing.js';

describe('tariffAt (UTC)', () => {
  it.each([
    ['2026-12-15T00:59:59Z', 'off_peak'], // Tuesday
    ['2026-12-15T01:00:00Z', 'peak'],
    ['2026-12-15T03:59:59Z', 'peak'],
    ['2026-12-15T04:00:00Z', 'off_peak'],
    ['2026-12-15T06:00:00Z', 'peak'],
    ['2026-12-15T09:59:59Z', 'peak'],
    ['2026-12-15T10:00:00Z', 'off_peak'],
    ['2026-12-19T07:00:00Z', 'off_peak'], // Saturday
    ['2026-12-20T02:00:00Z', 'off_peak'], // Sunday
  ])('%s is %s', (iso, expected) => {
    expect(tariffAt(new Date(iso))).toBe(expected);
  });

  it('ignores the local offset of the timestamp', () => {
    // 08:30 in Barcelona (UTC+1) is 07:30 UTC: peak.
    expect(tariffAt(new Date('2026-12-15T08:30:00+01:00'))).toBe('peak');
    // 11:30 in Barcelona is 10:30 UTC: off-peak.
    expect(tariffAt(new Date('2026-12-15T11:30:00+01:00'))).toBe('off_peak');
  });
});

describe('costUsd', () => {
  const usage = { cacheHitInputTokens: 1_000_000, cacheMissInputTokens: 1_000_000, outputTokens: 1_000_000 };

  it('uses off-peak rates off-peak', () => {
    const r = costUsd('deepseek-flash', usage, new Date('2026-12-15T12:00:00Z'));
    expect(r.tariff).toBe('off_peak');
    expect(r.usd).toBeCloseTo(0.003 + 0.15 + 0.6, 10);
  });

  it('doubles at peak', () => {
    const r = costUsd('deepseek-v4-pro', usage, new Date('2026-12-15T07:00:00Z'));
    expect(r.tariff).toBe('peak');
    expect(r.usd).toBeCloseTo(0.044 + 1.32 + 3.96, 10);
  });
});

describe('worstCaseCostUsd', () => {
  it('prices all input as cache miss and full output at peak', () => {
    expect(worstCaseCostUsd('deepseek-flash', 100_000, 8_192)).toBeCloseTo((100_000 * 0.3 + 8_192 * 1.2) / 1e6, 10);
  });
});

describe('models with a single price', () => {
  const usage = { cacheHitInputTokens: 1_000_000, cacheMissInputTokens: 1_000_000, outputTokens: 1_000_000 };

  it('use the same rates at any time and record the tariff as flat', () => {
    const peakHour = costUsd('gpt-6.1-terra', usage, new Date('2026-12-15T07:00:00Z'));
    const offPeakHour = costUsd('gpt-6.1-terra', usage, new Date('2026-12-15T12:00:00Z'));
    expect(peakHour).toEqual(offPeakHour);
    expect(peakHour.tariff).toBe('flat');
    expect(peakHour.usd).toBeCloseTo(0.05 + 1 + 5, 10);
  });

  it('price the worst case with their single rate', () => {
    expect(worstCaseCostUsd('claude-sonnet-5.5', 10_000, 1_000)).toBeCloseTo((10_000 * 2.2 + 1_000 * 11) / 1e6, 10);
  });
});

describe('the model table', () => {
  it('sets reasoning only on OpenRouter models, the only provider that takes the field', () => {
    const withReasoning = Object.entries(PRICE_TABLE.models).filter(([, entry]) => 'reasoning' in entry);
    expect(withReasoning.filter(([, entry]) => entry.provider !== 'openrouter').map(([id]) => id)).toEqual([]);
  });

  it('knows each model and its provider', () => {
    expect(isModelId('deepseek-flash')).toBe(true);
    expect(isModelId('gpt-4o')).toBe(false);
    expect(isModelId('toString')).toBe(false);
    expect(modelEntry('claude-sonnet-5.5')).toMatchObject({
      provider: 'openrouter',
      apiModel: 'anthropic/claude-sonnet-5.5',
    });
  });
});
