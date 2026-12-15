import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  BudgetGuard,
  loadBudgetLimits,
  type BudgetLimits,
} from '../../src/app/guardrails/guard.js';

const limits: BudgetLimits = {
  dailyUsd: 1,
  monthlyUsd: 3,
  maxInputTokensPerCall: 100_000,
  maxOutputTokensPerCall: 8_192,
};
const smallCall = { model: 'deepseek-flash', inputTokens: 1_000, maxOutputTokens: 1_000 } as const;
// 1M cache-miss input tokens off-peak on Flash = $0.15
const usage015 = { cacheHitInputTokens: 0, cacheMissInputTokens: 1_000_000, outputTokens: 0 };

let ledger: string;
let clock: Date;
const guard = () => new BudgetGuard(limits, ledger, () => clock);

beforeEach(() => {
  ledger = join(mkdtempSync(join(tmpdir(), 'kovach-')), 'spend.jsonl');
  clock = new Date('2026-12-15T12:00:00Z');
});

function scopeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof BudgetExceededError) return e.scope;
    throw e;
  }
  return undefined;
}

describe('BudgetGuard', () => {
  it('allows a call with an empty ledger', () => {
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('records actual cost with tariff and price table version', () => {
    const e = guard().record('deepseek-flash', usage015, 'run-1');
    expect(e).toMatchObject({ tariff: 'off_peak', priceTable: '2026-12-15', runId: 'run-1' });
    expect(e.usd).toBeCloseTo(0.15, 10);
    expect(guard().spent().dailyUsd).toBeCloseTo(0.15, 10);
  });

  it('blocks the next call once the daily cap would be passed', () => {
    for (let i = 0; i < 6; i++) guard().record('deepseek-flash', usage015); // $0.90
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBeUndefined();
    guard().record('deepseek-flash', usage015); // $1.05
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBe('daily');
  });

  it('counts the worst case of the next call, not just what was spent', () => {
    for (let i = 0; i < 6; i++) guard().record('deepseek-flash', usage015); // $0.90
    // 100k miss + 8192 out at peak ≈ $0.0398 → still under $1
    expect(
      scopeOf(() => guard().assertCanCall({ ...smallCall, inputTokens: 100_000, maxOutputTokens: 8_192 })),
    ).toBeUndefined();
    const pro = { model: 'deepseek-v4-pro', inputTokens: 100_000, maxOutputTokens: 8_192 } as const; // ≈ $0.164
    expect(scopeOf(() => guard().assertCanCall(pro))).toBe('daily');
  });

  it('resets the day at 00:00 UTC, not local midnight', () => {
    clock = new Date('2026-12-15T23:30:00Z');
    for (let i = 0; i < 7; i++) guard().record('deepseek-flash', usage015);
    clock = new Date('2026-12-16T00:30:00+01:00'); // 23:30 UTC, same UTC day
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBe('daily');
    clock = new Date('2026-12-16T00:00:01Z');
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('blocks on the monthly cap across days', () => {
    for (const day of ['10', '11', '12']) {
      clock = new Date(`2026-12-${day}T12:00:00Z`);
      for (let i = 0; i < 6; i++) guard().record('deepseek-flash', usage015);
    }
    clock = new Date('2026-12-13T12:00:00Z'); // $2.70 this month, $0 today
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBeUndefined();
    guard().record('deepseek-flash', usage015);
    guard().record('deepseek-flash', usage015); // $3.00
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBe('monthly');
    clock = new Date('2027-01-01T00:00:00Z');
    expect(scopeOf(() => guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('rejects calls over the per-call token limits', () => {
    expect(scopeOf(() => guard().assertCanCall({ ...smallCall, inputTokens: 100_001 }))).toBe('input_tokens');
    expect(scopeOf(() => guard().assertCanCall({ ...smallCall, maxOutputTokens: 8_193 }))).toBe('output_tokens');
  });

  it('fails closed on a corrupt ledger', () => {
    writeFileSync(ledger, '{"at":"2026-12-15T10:00:00Z","usd":0.1}\nnot json\n');
    expect(() => guard().assertCanCall(smallCall)).toThrow(/corrupt at line 2/);
  });
});

describe('loadBudgetLimits', () => {
  it('loads the committed limits', () => {
    expect(loadBudgetLimits('kovach.budget.json')).toEqual({
      dailyUsd: 2,
      monthlyUsd: 40,
      maxInputTokensPerCall: 100_000,
      maxOutputTokensPerCall: 8_192,
    });
  });

  it('rejects missing or non-positive values', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kovach-')), 'b.json');
    writeFileSync(path, JSON.stringify({ ...limits, dailyUsd: 0 }));
    expect(() => loadBudgetLimits(path)).toThrow(/dailyUsd/);
  });
});
