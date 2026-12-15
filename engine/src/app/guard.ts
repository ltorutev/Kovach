import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRICE_TABLE, costUsd, worstCaseCostUsd, type ModelId, type Tariff, type Usage } from './pricing.js';

export interface BudgetLimits {
  dailyUsd: number;
  monthlyUsd: number;
  maxInputTokensPerCall: number;
  maxOutputTokensPerCall: number;
}

export interface SpendEntry {
  at: string;
  model: ModelId;
  tariff: Tariff;
  usage: Usage;
  usd: number;
  priceTable: string;
  runId?: string;
}

export type BudgetScope = 'daily' | 'monthly' | 'input_tokens' | 'output_tokens';

export class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
  constructor(
    readonly scope: BudgetScope,
    message: string,
  ) {
    super(message);
  }
}

export const DEFAULT_LEDGER_PATH = join(homedir(), '.kovach', 'spend.jsonl');

/**
 * Local spending cap. DeepSeek has no spending limit of its own (only the
 * prepaid balance), so every call must pass `assertCanCall` before it starts
 * and be recorded with `record` when it ends.
 *
 * The ledger is an append-only JSONL file kept outside the repository. Days
 * and months are UTC. Single process only: two processes sharing a ledger can
 * both pass the check before either records.
 */
export class BudgetGuard {
  constructor(
    private readonly limits: BudgetLimits,
    private readonly ledgerPath: string = DEFAULT_LEDGER_PATH,
    private readonly now: () => Date = () => new Date(),
  ) {}

  spent(): { dailyUsd: number; monthlyUsd: number } {
    const today = this.now().toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    let dailyUsd = 0;
    let monthlyUsd = 0;
    for (const e of this.entries()) {
      if (e.at.startsWith(month)) monthlyUsd += e.usd;
      if (e.at.startsWith(today)) dailyUsd += e.usd;
    }
    return { dailyUsd, monthlyUsd };
  }

  /** Throws BudgetExceededError if the call could break a limit. */
  assertCanCall(call: { model: ModelId; inputTokens: number; maxOutputTokens: number }): void {
    const { limits } = this;
    if (call.inputTokens > limits.maxInputTokensPerCall) {
      throw new BudgetExceededError(
        'input_tokens',
        `Call needs ~${call.inputTokens} input tokens; limit per call is ${limits.maxInputTokensPerCall}.`,
      );
    }
    if (call.maxOutputTokens > limits.maxOutputTokensPerCall) {
      throw new BudgetExceededError(
        'output_tokens',
        `Call asks for ${call.maxOutputTokens} output tokens; limit per call is ${limits.maxOutputTokensPerCall}.`,
      );
    }
    const worst = worstCaseCostUsd(call.model, call.inputTokens, call.maxOutputTokens);
    const { dailyUsd, monthlyUsd } = this.spent();
    if (dailyUsd + worst > limits.dailyUsd) {
      throw new BudgetExceededError(
        'daily',
        `Daily budget: spent ${usd(dailyUsd)} of ${usd(limits.dailyUsd)} (UTC day); next call could cost up to ${usd(worst)}.`,
      );
    }
    if (monthlyUsd + worst > limits.monthlyUsd) {
      throw new BudgetExceededError(
        'monthly',
        `Monthly budget: spent ${usd(monthlyUsd)} of ${usd(limits.monthlyUsd)} (UTC month); next call could cost up to ${usd(worst)}.`,
      );
    }
  }

  /** Records what a finished call actually cost. Call it even if the response is unusable. */
  record(model: ModelId, usage: Usage, runId?: string): SpendEntry {
    const at = this.now();
    const { usd, tariff } = costUsd(model, usage, at);
    const entry: SpendEntry = {
      at: at.toISOString(),
      model,
      tariff,
      usage,
      usd,
      priceTable: PRICE_TABLE.version,
      ...(runId === undefined ? {} : { runId }),
    };
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    appendFileSync(this.ledgerPath, JSON.stringify(entry) + '\n');
    return entry;
  }

  private entries(): SpendEntry[] {
    if (!existsSync(this.ledgerPath)) return [];
    // Fail closed: a line that does not parse stops every call until fixed.
    return readFileSync(this.ledgerPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line, i) => {
        try {
          return JSON.parse(line) as SpendEntry;
        } catch {
          throw new Error(`Spend ledger ${this.ledgerPath} is corrupt at line ${i + 1}.`);
        }
      });
  }
}

export function loadBudgetLimits(path: string): BudgetLimits {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const keys = ['dailyUsd', 'monthlyUsd', 'maxInputTokensPerCall', 'maxOutputTokensPerCall'] as const;
  if (typeof raw !== 'object' || raw === null) throw new Error(`${path}: expected an object.`);
  const obj = raw as Record<string, unknown>;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new Error(`${path}: "${key}" must be a positive number.`);
    }
  }
  return obj as unknown as BudgetLimits;
}

function usd(n: number): string {
  return `$${n.toFixed(4)}`;
}
