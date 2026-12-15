import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createServer } from 'node:net';
import { Pool } from 'pg';

/**
 * A real Postgres engine (PGlite, WASM) in this process, reachable over TCP like the Docker one.
 * It is a single session, so concurrent connections are multiplexed: do not use it to test concurrency.
 */
export interface TestPostgres {
  /** Environment variables that point Kovach at this server. */
  env: NodeJS.ProcessEnv;
  pool: Pool;
  /** Drops everything: the next test starts from an empty database. */
  reset: () => Promise<void>;
  stop: () => Promise<void>;
}

export async function startTestPostgres(): Promise<TestPostgres> {
  const db = await PGlite.create();
  const port = await freePort();
  const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 5 });
  await server.start();

  const env: NodeJS.ProcessEnv = {
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: 'test-password',
    POSTGRES_DB_NAME: 'postgres',
    POSTGRES_DB_HOST: `127.0.0.1:${port}`,
  };
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 1 });

  return {
    env,
    pool,
    reset: async () => {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    },
    stop: async () => {
      await pool.end();
      await server.stop();
      await db.close();
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
