import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

const DEFAULT_SCRIPTS_DIR = join(import.meta.dirname, 'scripts');
const SCRIPT_NAME = /^upgrade-(\d{3,})\.sql$/;
/** Arbitrary constant: every Kovach process that migrates this database takes the same lock. */
const MIGRATION_LOCK_KEY = 7_364_001;

interface UpgradeScript {
  version: number;
  filename: string;
  sql: string;
}

/**
 * Brings the database schema up to the latest `upgrade-NNN.sql` in `scripts/`.
 *
 * - The `versions` table holds one row per applied script; the current version is its highest row.
 * - All pending scripts run in ONE transaction: the database ends at the old version or the new one,
 *   never halfway. Consequence: statements that cannot run in a transaction
 *   (such as CREATE INDEX CONCURRENTLY) do not work in these scripts.
 * - A transaction-level advisory lock serializes concurrent starts, so two processes never apply the
 *   same script twice.
 * - Applied scripts are never re-run, and never edited: fix a mistake with a new upgrade.
 */
export class UpdateDbVersion {
  constructor(
    private readonly pool: Pool,
    private readonly scriptsDir: string = DEFAULT_SCRIPTS_DIR,
  ) {}

  /** Returns the versions applied by this call (empty when the database was already up to date). */
  async run(): Promise<number[]> {
    const scripts = await this.loadScripts();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS versions (
          version    integer     PRIMARY KEY,
          filename   text        NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);

      const current = await currentVersion(client);
      const latest = scripts.at(-1)?.version ?? 0;
      if (current > latest) {
        throw new Error(
          `The database is at version ${current} but the newest script is ${latest}: it was upgraded by a newer Kovach.`,
        );
      }

      const applied: number[] = [];
      for (const script of scripts.filter((s) => s.version > current)) {
        try {
          await client.query(script.sql);
        } catch (error) {
          throw new Error(`${script.filename} failed: ${errorMessage(error)}`, { cause: error });
        }
        await client.query('INSERT INTO versions (version, filename) VALUES ($1, $2)', [
          script.version,
          script.filename,
        ]);
        applied.push(script.version);
      }
      await client.query('COMMIT');
      return applied;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Reads, validates and sorts the scripts. Strict on purpose: a typo must not silently skip a script. */
  private async loadScripts(): Promise<UpgradeScript[]> {
    const names = (await readdir(this.scriptsDir)).filter((name) => name.endsWith('.sql'));
    const scripts: UpgradeScript[] = [];
    for (const filename of names) {
      const match = SCRIPT_NAME.exec(filename);
      if (match === null) {
        throw new Error(`${filename}: SQL files in the scripts folder must be named upgrade-NNN.sql.`);
      }
      const sql = await readFile(join(this.scriptsDir, filename), 'utf8');
      if (sql.trim() === '') throw new Error(`${filename} is empty.`);
      scripts.push({ version: Number(match[1]), filename, sql });
    }
    scripts.sort((a, b) => a.version - b.version);

    scripts.forEach((script, index) => {
      const expected = index + 1;
      if (script.version !== expected) {
        throw new Error(
          `Upgrade numbering must be consecutive from 001: expected version ${expected} but found ${script.filename}.`,
        );
      }
    });
    return scripts;
  }
}

async function currentVersion(client: { query: (sql: string) => Promise<{ rows: { version: number | null }[] }> }) {
  const { rows } = await client.query('SELECT max(version) AS version FROM versions');
  return rows[0]?.version ?? 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
