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

/** Who a call is for. The project must exist in `projects`; the run groups the calls of one agent run. */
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

/** Prefix of `price_table` when the provider reported the cost itself (OpenRouter) instead of our table pricing it. */
export const REPORTED_PRICE = 'reported-by-provider';

/**
 * Local spending cap.
 * The limits are global, for every project and every provider together: one budget to protect. The providers'
 * own limits are prepaid balances at best, so every call must pass `assertCanCall` before it starts
 * and be recorded with `record` when it ends.
 *
 * Spending lives in the `spend_events` table. Days and months are UTC. If the
 * database cannot be read, `assertCanCall` rejects: no call goes out without
 * knowing how much has been spent.
 *
 * Known gap: check and record are separate steps, so two processes can both
 * pass the check before either records. Closing it needs a reservation.
 */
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

  /**
   * Rejects with BudgetExceededError if the call could break a limit, and with UnknownProjectError if its project
   * does not exist: checked before spending, because once the money is gone the spend must be recordable.
   */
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

  /**
   * Records what a finished call actually cost. Call it even if the response is unusable.
   * `reportedUsd`: the cost the provider reported for this call (OpenRouter); it wins over our price table.
   * If the write fails the money is already spent, so the error carries the full event to log it elsewhere.
   */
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
