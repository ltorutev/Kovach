import { pathToFileURL } from 'node:url';
import { BudgetGuard } from './app/guardrails/guard.js';
import { loadConfig } from './config.js';

/** Entry point. Returns the process exit code. */
export function main(env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log): number {
  const config = loadConfig(env);
  const spent = new BudgetGuard(config.budget, config.ledgerPath).spent();
  out('Kovach ready.');
  out(`Spent today (UTC): $${spent.dailyUsd.toFixed(4)} of $${config.budget.dailyUsd}`);
  out(`Spent this month (UTC): $${spent.monthlyUsd.toFixed(4)} of $${config.budget.monthlyUsd}`);
  out(`DEEPSEEK_API_KEY: ${config.apiKey === undefined ? 'missing' : 'set'}`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
