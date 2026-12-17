import { Pool } from 'pg';
import type { DatabaseConfig } from '../../config.js';

export function createPostgresPool(config: DatabaseConfig): Pool {
  return new Pool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    max: 5,
    connectionTimeoutMillis: 5_000,
  });
}
