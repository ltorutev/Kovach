import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BudgetGuard } from '../../src/app/guardrails/guard.js';
import { loadConfig } from '../../src/config.js';
import { main } from '../../src/index.js';

const freshEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  KOVACH_SPEND_LEDGER: join(mkdtempSync(join(tmpdir(), 'kovach-')), 'spend.jsonl'),
  ...extra,
});

describe('startup (config + ledger + budget guard)', () => {
  it('starts with an empty ledger and reports the key as missing', () => {
    const lines: string[] = [];
    expect(main(freshEnv(), (l) => lines.push(l))).toBe(0);
    expect(lines).toContain('Kovach ready.');
    expect(lines).toContain('DEEPSEEK_API_KEY: missing');
    expect(lines.join('\n')).toContain('Spent today (UTC): $0.0000 of $2');
  });

  it('never prints the API key', () => {
    const lines: string[] = [];
    main(freshEnv({ DEEPSEEK_API_KEY: 'sk-secret-value' }), (l) => lines.push(l));
    expect(lines).toContain('DEEPSEEK_API_KEY: set');
    expect(lines.join('\n')).not.toContain('sk-secret-value');
  });

  it('shows spending recorded in the ledger', () => {
    const env = freshEnv();
    const config = loadConfig(env);
    new BudgetGuard(config.budget, config.ledgerPath).record('deepseek-flash', {
      cacheHitInputTokens: 0,
      cacheMissInputTokens: 1_000_000,
      outputTokens: 0,
    });
    const lines: string[] = [];
    main(env, (l) => lines.push(l));
    expect(lines.join('\n')).toMatch(/Spent today \(UTC\): \$0\.(15|30)00/);
  });
});
