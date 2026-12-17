import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { projectExists } from '../../src/app/repository/tables/ProjectsQueries.js';
import { startTestPostgres, type TestPostgres } from './testPostgres.js';

const scripts = join(import.meta.dirname, '..', '..', 'src', 'app', 'repository', 'scripts');
const sql = (name: string) => readFileSync(join(scripts, name), 'utf8');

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

describe('upgrade-003 (providers)', () => {
  it('marks the spend recorded before it as DeepSeek and accepts flat tariffs', async () => {
    await pg.pool.query(sql('upgrade-001.sql'));
    await pg.pool.query(sql('upgrade-002.sql'));
    await pg.pool.query(
      `INSERT INTO spend_events (occurred_at, model, tariff, cache_hit_input_tokens, cache_miss_input_tokens,
         output_tokens, usd, price_table, project_id)
       VALUES (now(), 'deepseek-flash', 'off_peak', 0, 100, 10, 0.0001, '2026-12-15', 'fitness-app')`,
    );
    await pg.pool.query(sql('upgrade-003.sql'));
    const { rows } = await pg.pool.query('SELECT provider FROM spend_events');
    expect(rows).toEqual([{ provider: 'deepseek' }]);

    const insert = (provider: string, tariff: string) =>
      pg.pool.query(
        `INSERT INTO spend_events (occurred_at, provider, model, tariff, cache_hit_input_tokens,
           cache_miss_input_tokens, output_tokens, usd, price_table, project_id)
         VALUES (now(), $1, 'm', $2, 0, 1, 1, 0.1, 't', 'fitness-app')`,
        [provider, tariff],
      );
    await expect(insert('openai', 'flat')).resolves.toBeDefined();
    await expect(insert('anthropic', 'flat')).rejects.toThrow(/spend_events_provider_check/);
    await expect(insert('openai', 'night')).rejects.toThrow(/spend_events_tariff_check/);
  });
});

describe('upgrade-002 (projects)', () => {
  it('assigns the spend recorded before it to the fitness app', async () => {
    await pg.pool.query(sql('upgrade-001.sql'));
    await pg.pool.query(
      `INSERT INTO spend_events (occurred_at, model, tariff, cache_hit_input_tokens, cache_miss_input_tokens,
         output_tokens, usd, price_table, run_id)
       VALUES (now(), 'deepseek-flash', 'off_peak', 0, 100, 10, 0.0001, '2026-12-15', 'smoke-1')`,
    );
    await pg.pool.query(sql('upgrade-002.sql'));
    const { rows } = await pg.pool.query('SELECT project_id FROM spend_events');
    expect(rows).toEqual([{ project_id: 'fitness-app' }]);
  });

  it('rejects ids that are not slugs', async () => {
    await pg.pool.query(sql('upgrade-001.sql'));
    await pg.pool.query(sql('upgrade-002.sql'));
    for (const id of ['Fitness', 'time control', '-x', 'x-', 'a--b', '']) {
      await expect(pg.pool.query('INSERT INTO projects (id, name) VALUES ($1, $1)', [id])).rejects.toThrow(
        /projects_id_check/,
      );
    }
    expect(await projectExists(pg.pool, 'fitness-app')).toBe(true);
    expect(await projectExists(pg.pool, 'time-control')).toBe(false);
  });
});
