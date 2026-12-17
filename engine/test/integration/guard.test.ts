import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  BudgetGuard,
  UnknownProjectError,
  type BudgetLimits,
} from '../../src/app/guardrails/guard.js';
import { UpdateDbVersion } from '../../src/app/repository/UpdateDbVersion.js';
import { startTestPostgres, type TestPostgres } from './testPostgres.js';

const limits: BudgetLimits = {
  dailyUsd: 1,
  monthlyUsd: 3,
  maxInputTokensPerCall: 100_000,
  maxOutputTokensPerCall: 8_192,
};
const smallCall = {
  model: 'deepseek-flash',
  inputTokens: 1_000,
  maxOutputTokens: 1_000,
  projectId: 'fitness-app',
} as const;
const scope = { projectId: 'fitness-app' };
// 1M cache-miss input tokens off-peak on Flash = $0.15
const usage015 = { cacheHitInputTokens: 0, cacheMissInputTokens: 1_000_000, outputTokens: 0 };

let pg: TestPostgres;
let clock: Date;
const guard = () => new BudgetGuard(limits, pg.pool, () => clock);

beforeAll(async () => {
  pg = await startTestPostgres();
}, 60_000);

afterAll(async () => {
  await pg.stop();
});

beforeEach(async () => {
  await pg.reset();
  await new UpdateDbVersion(pg.pool).run(); // the real scripts, so upgrade-001.sql is tested too
  clock = new Date('2026-12-15T12:00:00Z');
});

async function scopeOf(promise: Promise<void>): Promise<string | undefined> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof BudgetExceededError) return e.scope;
    throw e;
  }
  return undefined;
}

describe('BudgetGuard', () => {
  it('allows a call with nothing spent', async () => {
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('records actual cost with tariff and price table version', async () => {
    const e = await guard().record('deepseek-flash', usage015, { ...scope, runId: 'run-1' });
    expect(e).toMatchObject({ provider: 'deepseek', tariff: 'off_peak', priceTable: '2026-12-17', runId: 'run-1' });
    expect(e.usd).toBeCloseTo(0.15, 10);
    expect((await guard().spent()).dailyUsd).toBeCloseTo(0.15, 10);
  });

  it('stores the event with every column', async () => {
    await guard().record(
      'deepseek-v4-pro',
      { cacheHitInputTokens: 10, cacheMissInputTokens: 20, outputTokens: 30 },
      scope,
    );
    const { rows } = await pg.pool.query('SELECT * FROM spend_events');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      tariff: 'off_peak',
      price_table: '2026-12-17',
      project_id: 'fitness-app',
      run_id: null,
    });
    expect(Number(rows[0]?.cache_hit_input_tokens)).toBe(10);
    expect(Number(rows[0]?.cache_miss_input_tokens)).toBe(20);
    expect(Number(rows[0]?.output_tokens)).toBe(30);
  });

  it('records flat-priced models with their provider', async () => {
    const e = await guard().record('gpt-6.1-terra', usage015, scope);
    expect(e).toMatchObject({ provider: 'openai', tariff: 'flat', priceTable: '2026-12-17' });
    const { rows } = await pg.pool.query('SELECT provider, tariff FROM spend_events');
    expect(rows[0]).toEqual({ provider: 'openai', tariff: 'flat' });
  });

  it('records the cost reported by the provider instead of the table price', async () => {
    const e = await guard().record('claude-sonnet-5.5', usage015, scope, 0.0123);
    expect(e).toMatchObject({ provider: 'openrouter', usd: 0.0123, priceTable: 'reported-by-provider' });
    expect((await guard().spent()).dailyUsd).toBeCloseTo(0.0123, 10);
  });

  it('falls back to the table price when the reported cost is unusable', async () => {
    const e = await guard().record('claude-sonnet-5.5', usage015, scope, Number.NaN);
    expect(e.priceTable).toBe('2026-12-17');
  });

  it('adds up very small costs without rounding them away', async () => {
    const tiny = { cacheHitInputTokens: 1, cacheMissInputTokens: 0, outputTokens: 0 }; // $3e-9 each
    for (let i = 0; i < 1000; i++) await guard().record('deepseek-flash', tiny, scope);
    expect((await guard().spent()).dailyUsd).toBeCloseTo(3e-6, 12);
  });

  it('blocks the next call once the daily cap would be passed', async () => {
    for (let i = 0; i < 6; i++) await guard().record('deepseek-flash', usage015, scope); // $0.90
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBeUndefined();
    await guard().record('deepseek-flash', usage015, scope); // $1.05
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBe('daily');
  });

  it('counts the worst case of the next call, not just what was spent', async () => {
    for (let i = 0; i < 6; i++) await guard().record('deepseek-flash', usage015, scope); // $0.90
    // 100k miss + 8192 out at peak ≈ $0.0398 → still under $1
    const big = { ...smallCall, inputTokens: 100_000, maxOutputTokens: 8_192 };
    expect(await scopeOf(guard().assertCanCall(big))).toBeUndefined();
    const pro = { ...smallCall, model: 'deepseek-v4-pro', inputTokens: 100_000, maxOutputTokens: 8_192 } as const; // ≈ $0.164
    expect(await scopeOf(guard().assertCanCall(pro))).toBe('daily');
  });

  it('resets the day at 00:00 UTC, not local midnight', async () => {
    clock = new Date('2026-12-15T23:30:00Z');
    for (let i = 0; i < 7; i++) await guard().record('deepseek-flash', usage015, scope);
    clock = new Date('2026-12-16T00:30:00+01:00'); // 23:30 UTC, same UTC day
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBe('daily');
    clock = new Date('2026-12-16T00:00:01Z');
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('counts an event at exactly 00:00 UTC in the new day, not the old one', async () => {
    clock = new Date('2026-12-16T00:00:00Z');
    await guard().record('deepseek-flash', usage015, scope);
    expect((await guard().spent()).dailyUsd).toBeCloseTo(0.15, 10);
    clock = new Date('2026-12-15T23:59:59Z');
    expect((await guard().spent()).dailyUsd).toBe(0);
  });

  it('blocks on the monthly cap across days', async () => {
    for (const day of ['10', '11', '12']) {
      clock = new Date(`2026-12-${day}T12:00:00Z`);
      for (let i = 0; i < 6; i++) await guard().record('deepseek-flash', usage015, scope);
    }
    clock = new Date('2026-12-13T12:00:00Z'); // $2.70 this month, $0 today
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBeUndefined();
    await guard().record('deepseek-flash', usage015, scope);
    await guard().record('deepseek-flash', usage015, scope); // $3.00
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBe('monthly');
    clock = new Date('2027-01-01T00:00:00Z');
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBeUndefined();
  });

  it('rejects calls over the per-call token limits', async () => {
    expect(await scopeOf(guard().assertCanCall({ ...smallCall, inputTokens: 100_001 }))).toBe('input_tokens');
    expect(await scopeOf(guard().assertCanCall({ ...smallCall, maxOutputTokens: 8_193 }))).toBe('output_tokens');
  });

  it('rejects a call for an unknown project before anything is spent', async () => {
    const call = guard().assertCanCall({ ...smallCall, projectId: 'time-control' });
    await expect(call).rejects.toBeInstanceOf(UnknownProjectError);
    await expect(call).rejects.toThrow(/Unknown project "time-control"/);
    await pg.pool.query("INSERT INTO projects (id, name) VALUES ('time-control', 'Time Control')");
    expect(await scopeOf(guard().assertCanCall({ ...smallCall, projectId: 'time-control' }))).toBeUndefined();
  });

  it('keeps the limits global: spend of every project counts', async () => {
    await pg.pool.query("INSERT INTO projects (id, name) VALUES ('time-control', 'Time Control')");
    for (let i = 0; i < 4; i++) await guard().record('deepseek-flash', usage015, scope); // $0.60
    for (let i = 0; i < 3; i++) await guard().record('deepseek-flash', usage015, { projectId: 'time-control' }); // $1.05
    expect(await scopeOf(guard().assertCanCall(smallCall))).toBe('daily');
  });

  it('refuses to record spend for a project that does not exist', async () => {
    await expect(guard().record('deepseek-flash', usage015, { projectId: 'nope' })).rejects.toThrow(
      /Could not record spend/,
    );
  });

  it('fails closed when the database cannot be read', async () => {
    const dead = new Pool({
      host: '127.0.0.1',
      port: Number(pg.env['POSTGRES_DB_HOST']?.split(':')[1]),
      user: 'postgres',
    });
    await dead.end();
    const blind = new BudgetGuard(limits, dead, () => clock);
    await expect(blind.assertCanCall(smallCall)).rejects.toThrow(/pool/i);
  });

  it('puts the full event in the error when recording fails, so the spend is not lost', async () => {
    const dead = new Pool({
      host: '127.0.0.1',
      port: Number(pg.env['POSTGRES_DB_HOST']?.split(':')[1]),
      user: 'postgres',
    });
    await dead.end();
    const blind = new BudgetGuard(limits, dead, () => clock);
    const failure = blind.record('deepseek-flash', usage015, { ...scope, runId: 'run-9' });
    await expect(failure).rejects.toThrow(/Could not record spend:.*"usd":0\.15.*"runId":"run-9"/);
  });
});
