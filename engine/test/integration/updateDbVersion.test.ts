import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UpdateDbVersion } from '../../src/app/repository/UpdateDbVersion.js';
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

/** Creates a scripts folder with the given files (name → SQL). */
function scriptsDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'kovach-scripts-'));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

const run = (dir: string) => new UpdateDbVersion(pg.pool, dir).run();

async function tableExists(name: string): Promise<boolean> {
  const { rows } = await pg.pool.query('SELECT to_regclass($1) AS found', [`public.${name}`]);
  return rows[0]?.found !== null;
}

async function recordedVersions(): Promise<{ version: number; filename: string }[]> {
  const { rows } = await pg.pool.query('SELECT version, filename FROM versions ORDER BY version');
  return rows as { version: number; filename: string }[];
}

describe('UpdateDbVersion', () => {
  it('creates the versions table on first run, even with no scripts', async () => {
    expect(await run(scriptsDir())).toEqual([]);
    expect(await tableExists('versions')).toBe(true);
    expect(await recordedVersions()).toEqual([]);
  });

  it('applies every script in order and records them', async () => {
    const dir = scriptsDir({
      'upgrade-002.sql': 'ALTER TABLE accounts ADD COLUMN name text;',
      'upgrade-001.sql': 'CREATE TABLE accounts (id integer PRIMARY KEY);',
    });
    expect(await run(dir)).toEqual([1, 2]);
    expect(await recordedVersions()).toEqual([
      { version: 1, filename: 'upgrade-001.sql' },
      { version: 2, filename: 'upgrade-002.sql' },
    ]);
    await pg.pool.query("INSERT INTO accounts (id, name) VALUES (1, 'ok')");
  });

  it('applies several statements from one script', async () => {
    const dir = scriptsDir({
      'upgrade-001.sql': 'CREATE TABLE a (id integer); CREATE INDEX a_id ON a (id); INSERT INTO a VALUES (1);',
    });
    expect(await run(dir)).toEqual([1]);
    const { rows } = await pg.pool.query('SELECT count(*)::int AS n FROM a');
    expect(rows[0]?.n).toBe(1);
  });

  it('does nothing when the database is already up to date', async () => {
    const dir = scriptsDir({ 'upgrade-001.sql': 'CREATE TABLE a (id integer);' });
    await run(dir);
    expect(await run(dir)).toEqual([]);
  });

  it('applies only the scripts newer than the current version, never re-running old ones', async () => {
    const dir = scriptsDir({ 'upgrade-001.sql': 'CREATE TABLE a (id integer);' }); // fails if run twice
    await run(dir);
    writeFileSync(join(dir, 'upgrade-002.sql'), 'CREATE TABLE b (id integer);');
    expect(await run(dir)).toEqual([2]);
    expect(await tableExists('b')).toBe(true);
  });

  it('rolls back every script of the run when one fails, and names the failing file', async () => {
    const dir = scriptsDir({
      'upgrade-001.sql': 'CREATE TABLE a (id integer);',
      'upgrade-002.sql': 'CREATE TABLE b (id integer); THIS IS NOT SQL;',
    });
    await expect(run(dir)).rejects.toThrow(/upgrade-002\.sql failed/);
    expect(await tableExists('a')).toBe(false);
    expect(await tableExists('b')).toBe(false);
    // On a first run the versions table is created in the same transaction, so it is rolled back too.
    expect(await tableExists('versions')).toBe(false);
  });

  it('keeps earlier versions when a later run fails', async () => {
    const dir = scriptsDir({ 'upgrade-001.sql': 'CREATE TABLE a (id integer);' });
    await run(dir);
    writeFileSync(join(dir, 'upgrade-002.sql'), 'CREATE TABLE a (id integer);'); // already exists
    await expect(run(dir)).rejects.toThrow(/upgrade-002\.sql failed/);
    expect((await recordedVersions()).map((v) => v.version)).toEqual([1]);
  });

  it('rejects a gap in the numbering before touching the database', async () => {
    const dir = scriptsDir({
      'upgrade-001.sql': 'CREATE TABLE a (id integer);',
      'upgrade-003.sql': 'CREATE TABLE c (id integer);',
    });
    await expect(run(dir)).rejects.toThrow(/consecutive.*expected version 2/);
    expect(await tableExists('a')).toBe(false);
  });

  it('rejects a numbering that does not start at 001', async () => {
    await expect(run(scriptsDir({ 'upgrade-002.sql': 'SELECT 1;' }))).rejects.toThrow(/expected version 1/);
  });

  it('rejects a misspelled script name instead of silently skipping it', async () => {
    const dir = scriptsDir({
      'upgrade-001.sql': 'CREATE TABLE a (id integer);',
      'ugrade-002.sql': 'CREATE TABLE b (id integer);',
    });
    await expect(run(dir)).rejects.toThrow(/ugrade-002\.sql.*upgrade-NNN\.sql/);
    expect(await tableExists('a')).toBe(false);
  });

  it('rejects the same version written two ways', async () => {
    const dir = scriptsDir({ 'upgrade-001.sql': 'SELECT 1;', 'upgrade-0001.sql': 'SELECT 2;' });
    await expect(run(dir)).rejects.toThrow(/consecutive/);
  });

  it('rejects an empty script', async () => {
    await expect(run(scriptsDir({ 'upgrade-001.sql': '  \n' }))).rejects.toThrow(/upgrade-001\.sql is empty/);
  });

  it('ignores files that are not SQL', async () => {
    const dir = scriptsDir({ '.gitkeep': '', 'README.md': 'notes', 'upgrade-001.sql': 'CREATE TABLE a (id integer);' });
    expect(await run(dir)).toEqual([1]);
  });

  it('refuses to run against a database newer than the scripts', async () => {
    const full = scriptsDir({
      'upgrade-001.sql': 'CREATE TABLE a (id integer);',
      'upgrade-002.sql': 'CREATE TABLE b (id integer);',
    });
    await run(full);
    const older = scriptsDir({ 'upgrade-001.sql': 'CREATE TABLE a (id integer);' });
    await expect(run(older)).rejects.toThrow(/database is at version 2 but the newest script is 1/);
  });
});
