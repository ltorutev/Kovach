import { join } from 'node:path';
import { loadBudgetLimits, type BudgetLimits } from './app/guardrails/guard.js';

export interface DatabaseConfig {
  host: string;
  port: number;
  user: string;
  /** Never print or log this. */
  password: string;
  database: string;
}

export interface Config {
  /** Never print or log this. */
  apiKey: string | undefined;
  budget: BudgetLimits;
  database: DatabaseConfig;
  tracing: {
    /** OTLP gRPC endpoint of the trace viewer (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT). Absent: traces only go to runs/. */
    otlpEndpoint?: string;
  };
  /** Local clone of the fitness app (FITNESS_APP_DIR), target of the catalog tasks. */
  fitnessAppDir?: string;
}

const BUDGET_FILE = join(import.meta.dirname, '..', 'kovach.budget.json');
const DEFAULT_POSTGRES_PORT = 5432;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env['DEEPSEEK_API_KEY']?.trim();
  const otlpEndpoint = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  const fitnessAppDir = env['FITNESS_APP_DIR']?.trim();
  return {
    apiKey: apiKey === undefined || apiKey === '' ? undefined : apiKey,
    budget: loadBudgetLimits(BUDGET_FILE),
    database: loadDatabaseConfig(env),
    tracing: otlpEndpoint === undefined || otlpEndpoint === '' ? {} : { otlpEndpoint },
    ...(fitnessAppDir === undefined || fitnessAppDir === '' ? {} : { fitnessAppDir }),
  };
}

/**
 * Reads POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB_NAME and POSTGRES_DB_HOST.
 * The host may carry the port ("localhost:5433"); without it, 5432 is used.
 * Errors name the variables, never their values.
 */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const names = ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB_NAME', 'POSTGRES_DB_HOST'] as const;
  const missing = names.filter((name) => (env[name] ?? '').trim() === '');
  if (missing.length > 0) throw new Error(`Missing database environment variables: ${missing.join(', ')}.`);

  const { host, port } = parseHostAndPort(String(env['POSTGRES_DB_HOST']).trim());
  return {
    host,
    port,
    user: String(env['POSTGRES_USER']),
    password: String(env['POSTGRES_PASSWORD']),
    database: String(env['POSTGRES_DB_NAME']).trim(),
  };
}

function parseHostAndPort(value: string): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value);
  if (match === null) throw new Error('POSTGRES_DB_HOST must look like "host" or "host:port".');
  const host = (match[1] ?? '').replace(/^\[|\]$/g, '');
  const port = match[2] === undefined ? DEFAULT_POSTGRES_PORT : Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('POSTGRES_DB_HOST has an invalid port (expected 1-65535).');
  }
  return { host, port };
}
