import type { Pool } from 'pg';
import type { ModelId, ProviderId, Tariff, Usage } from '../../guardrails/pricing.js';

/** One row of `spend_events`. */
export interface SpendEvent {
  /** ISO 8601 instant. */
  at: string;
  provider: ProviderId;
  model: ModelId;
  tariff: Tariff;
  usage: Usage;
  usd: number;
  priceTable: string;
  projectId: string;
  runId?: string;
}

/** Half-open time range [from, to). */
export interface TimeRange {
  from: Date;
  to: Date;
}

export async function insertSpendEvent(pool: Pool, event: SpendEvent): Promise<void> {
  await pool.query(
    `INSERT INTO spend_events
       (occurred_at, provider, model, tariff, cache_hit_input_tokens, cache_miss_input_tokens, output_tokens, usd, price_table, project_id, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      event.at,
      event.provider,
      event.model,
      event.tariff,
      event.usage.cacheHitInputTokens,
      event.usage.cacheMissInputTokens,
      event.usage.outputTokens,
      event.usd,
      event.priceTable,
      event.projectId,
      event.runId ?? null,
    ],
  );
}

/** Total spent in USD inside each range, in one query. The ranges may overlap (a day inside a month). */
export async function sumSpendUsd(pool: Pool, ranges: TimeRange[]): Promise<number[]> {
  if (ranges.length === 0) return [];
  const columns = ranges.map(
    (_, i) =>
      `COALESCE(SUM(usd) FILTER (WHERE occurred_at >= $${2 * i + 1} AND occurred_at < $${2 * i + 2}), 0) AS total_${i}`,
  );
  const values = ranges.flatMap((range) => [range.from, range.to]);
  const { rows } = await pool.query<Record<string, string>>(`SELECT ${columns.join(', ')} FROM spend_events`, values);
  const row = rows[0] ?? {};
  // numeric arrives as a string: convert here, once.
  return ranges.map((_, i) => Number(row[`total_${i}`] ?? 0));
}
