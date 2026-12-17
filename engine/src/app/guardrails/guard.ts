import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { projectExists } from '../repository/tables/ProjectsQueries.js';
import { insertSpendEvent, sumSpendUsd, type SpendEvent } from '../repository/tables/SpendEventsQueries.js';
import { PRICE_TABLE, costUsd, modelEntry, worstCaseCostUsd, type ModelId, type Usage } from './pricing.js';

export interface BudgetLimits {
  dailyUsd: number;
  monthlyUsd: number;
  maxInputTokensPerCall: number;
  maxOutputTokensPerCall: number;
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

export interface SpendScope {
  projectId: string;
  runId?: string;
}

export class UnknownProjectError extends Error {
  override readonly name = 'UnknownProjectError';
  constructor(readonly projectId: string) {
    super(`Unknown project "${projectId}": add it to the projects table first.`);
  }
}

export const REPORTED_PRICE = 'reported-by-provider';

export class BudgetGuard {
  constructor(
    private readonly limits: BudgetLimits,
    private readonly pool: Pool,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async spent(): Promise<{ dailyUsd: number; monthlyUsd: number }> {
    const now = this.now();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const day = now.getUTCDate();
    const [dailyUsd = 0, monthlyUsd = 0] = await sumSpendUsd(this.pool, [
      { from: new Date(Date.UTC(year, month, day)), to: new Date(Date.UTC(year, month, day + 1)) },
      { from: new Date(Date.UTC(year, month, 1)), to: new Date(Date.UTC(year, month + 1, 1)) },
    ]);
    return { dailyUsd, monthlyUsd };
  }

  async assertCanCall(call: {
    model: ModelId;
    inputTokens: number;
    maxOutputTokens: number;
    projectId: string;
  }): Promise<void> {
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
    if (!(await projectExists(this.pool, call.projectId))) throw new UnknownProjectError(call.projectId);
    const worst = worstCaseCostUsd(call.model, call.inputTokens, call.maxOutputTokens);
    const { dailyUsd, monthlyUsd } = await this.spent();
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

  async record(model: ModelId, usage: Usage, scope: SpendScope, reportedUsd?: number): Promise<SpendEvent> {
    const at = this.now();
    const priced = costUsd(model, usage, at);
    const reported = reportedUsd !== undefined && Number.isFinite(reportedUsd) && reportedUsd >= 0;
    const event: SpendEvent = {
      at: at.toISOString(),
      provider: modelEntry(model).provider,
      model,
      tariff: priced.tariff,
      usage,
      usd: reported ? reportedUsd : priced.usd,
      priceTable: reported ? REPORTED_PRICE : PRICE_TABLE.version,
      projectId: scope.projectId,
      ...(scope.runId === undefined ? {} : { runId: scope.runId }),
    };
    try {
      await insertSpendEvent(this.pool, event);
    } catch (error) {
      throw new Error(`Could not record spend: ${JSON.stringify(event)}`, { cause: error });
    }
    return event;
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
