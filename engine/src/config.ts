import { join } from 'node:path';
import { loadBudgetLimits, type BudgetLimits } from './app/guardrails/guard.js';
import type { ProviderId } from './app/guardrails/pricing.js';

export interface DatabaseConfig {
  host: string;
  port: number;
  user: string;

  password: string;
  database: string;
}

export interface Config {
  apiKey: string | undefined;

  apiKeys: Partial<Record<ProviderId, string>>;
  budget: BudgetLimits;
  database: DatabaseConfig;
  tracing: {
    otlpEndpoint?: string;
  };

  fitnessAppDir?: string;
}

export const API_KEY_VARIABLES: Record<ProviderId, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

const BUDGET_FILE = join(import.meta.dirname, '..', 'kovach.budget.json');
const DEFAULT_POSTGRES_PORT = 5432;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env['DEEPSEEK_API_KEY']?.trim();
  const apiKeys: Partial<Record<ProviderId, string>> = {};
  for (const [provider, variable] of Object.entries(API_KEY_VARIABLES) as [ProviderId, string][]) {
    const value = env[variable]?.trim();
    if (value !== undefined && value !== '') apiKeys[provider] = value;
  }
  const otlpEndpoint = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  const fitnessAppDir = env['FITNESS_APP_DIR']?.trim();
  return {
    apiKey: apiKey === undefined || apiKey === '' ? undefined : apiKey,
    apiKeys,
    budget: loadBudgetLimits(BUDGET_FILE),
    database: loadDatabaseConfig(env),
    tracing: otlpEndpoint === undefined || otlpEndpoint === '' ? {} : { otlpEndpoint },
    ...(fitnessAppDir === undefined || fitnessAppDir === '' ? {} : { fitnessAppDir }),
  };
}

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
