import { join } from 'node:path';
import { DEFAULT_LEDGER_PATH, loadBudgetLimits, type BudgetLimits } from './app/guardrails/guard.js';

export interface Config {
  /** Never print or log this. */
  apiKey: string | undefined;
  budget: BudgetLimits;
  ledgerPath: string;
}

const BUDGET_FILE = join(import.meta.dirname, '..', 'kovach.budget.json');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env['DEEPSEEK_API_KEY']?.trim();
  return {
    apiKey: apiKey === undefined || apiKey === '' ? undefined : apiKey,
    budget: loadBudgetLimits(BUDGET_FILE),
    ledgerPath: env['KOVACH_SPEND_LEDGER'] ?? DEFAULT_LEDGER_PATH,
  };
}
