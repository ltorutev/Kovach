import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBudgetLimits } from '../../src/app/guardrails/guard.js';

describe('loadBudgetLimits', () => {
  it('loads the committed limits as numbers', () => {
    const limits = loadBudgetLimits('kovach.budget.json');
    expect(Object.keys(limits).sort()).toEqual([
      'dailyUsd',
      'maxInputTokensPerCall',
      'maxOutputTokensPerCall',
      'monthlyUsd',
    ]);
    for (const value of Object.values(limits)) expect(value).toBeGreaterThan(0);
  });

  it('rejects missing or non-positive values', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kovach-')), 'b.json');
    writeFileSync(
      path,
      JSON.stringify({ dailyUsd: 0, monthlyUsd: 3, maxInputTokensPerCall: 1, maxOutputTokensPerCall: 1 }),
    );
    expect(() => loadBudgetLimits(path)).toThrow(/dailyUsd/);
  });
});
