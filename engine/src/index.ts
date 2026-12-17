import { pathToFileURL } from 'node:url';
import { BudgetGuard } from './app/guardrails/guard.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import type { ProviderId } from './app/guardrails/pricing.js';
import { API_KEY_VARIABLES, loadConfig } from './config.js';

/** Entry point. Returns the process exit code. */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const config = loadConfig(env);

  const pool = createPostgresPool(config.database);
  try {
    const applied = await new UpdateDbVersion(pool).run();
    out(applied.length === 0 ? 'Database is up to date.' : `Database upgraded: applied ${applied.join(', ')}.`);

    const spent = await new BudgetGuard(config.budget, pool).spent();
    out('Kovach ready.');
    out(`Spent today (UTC): $${spent.dailyUsd.toFixed(4)} of $${config.budget.dailyUsd}`);
    out(`Spent this month (UTC): $${spent.monthlyUsd.toFixed(4)} of $${config.budget.monthlyUsd}`);
    for (const [provider, variable] of Object.entries(API_KEY_VARIABLES) as [ProviderId, string][]) {
      out(`${variable}: ${config.apiKeys[provider] === undefined ? 'missing' : 'set'}`);
    }
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
