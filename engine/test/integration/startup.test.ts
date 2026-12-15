import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BudgetGuard } from '../../src/app/guardrails/guard.js';
import { loadConfig } from '../../src/config.js';
import { main } from '../../src/index.js';
import { startTestPostgres, type TestPostgres } from './testPostgres.js';

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startTestPostgres();
}, 60_000);

afterAll(async () => {
  await pg.stop();
});

beforeEach(async () => {
  await pg.reset();
});

const freshEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...pg.env,
  KOVACH_SPEND_LEDGER: join(mkdtempSync(join(tmpdir(), 'kovach-')), 'spend.jsonl'),
  ...extra,
});

describe('startup (config + database upgrade + ledger + budget guard)', () => {
  it('upgrades the database, then starts with an empty ledger and the key missing', async () => {
    const lines: string[] = [];
    expect(await main(freshEnv(), (l) => lines.push(l))).toBe(0);
    expect(lines[0]).toMatch(/^Database (is up to date|upgraded: applied [\d, ]+)\.$/);
    expect(lines).toContain('Kovach ready.');
    expect(lines).toContain('DEEPSEEK_API_KEY: missing');
    expect(lines.join('\n')).toMatch(/Spent today \(UTC\): \$0\.0000 of \$\d/);
    const { rows } = await pg.pool.query("SELECT to_regclass('public.versions') AS found");
    expect(rows[0]?.found).not.toBeNull();
  });

  it('starts twice in a row (the second start has nothing to upgrade)', async () => {
    await main(freshEnv(), () => undefined);
    const lines: string[] = [];
    expect(await main(freshEnv(), (l) => lines.push(l))).toBe(0);
    expect(lines[0]).toBe('Database is up to date.');
  });

  it('never prints the API key or the database password', async () => {
    const lines: string[] = [];
    await main(freshEnv({ DEEPSEEK_API_KEY: 'sk-secret-value' }), (l) => lines.push(l));
    expect(lines).toContain('DEEPSEEK_API_KEY: set');
    const output = lines.join('\n');
    expect(output).not.toContain('sk-secret-value');
    expect(output).not.toContain('test-password');
  });

  it('shows spending recorded in the ledger', async () => {
    const env = freshEnv();
    const config = loadConfig(env);
    new BudgetGuard(config.budget, config.ledgerPath).record('deepseek-flash', {
      cacheHitInputTokens: 0,
      cacheMissInputTokens: 1_000_000,
      outputTokens: 0,
    });
    const lines: string[] = [];
    await main(env, (l) => lines.push(l));
    expect(lines.join('\n')).toMatch(/Spent today \(UTC\): \$0\.(15|30)00/);
  });

  it('refuses to start without database settings', async () => {
    await expect(main(freshEnv({ POSTGRES_DB_HOST: '' }), () => undefined)).rejects.toThrow(/POSTGRES_DB_HOST/);
  });
});
