import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatIssue } from './app/agent/reviewLoop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { isModelId, modelEntry, PRICE_TABLE, type ModelId } from './app/guardrails/pricing.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import { CATALOG_PROJECT_ID, CONTENT_DIR, loadCatalogBase } from './app/tasks/catalogExercises.js';
import { runCatalogReview } from './app/tasks/catalogReview.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { API_KEY_VARIABLES, loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

/** Reviewers from three families: DeepSeek, OpenAI and Anthropic (through OpenRouter). */
export const DEFAULT_REVIEWERS: ModelId[] = ['deepseek-v4-pro', 'gpt-6.1-terra', 'claude-sonnet-5.5'];
const REVIEWER_MAX_TOKENS = 6000;
const USAGE = 'Usage: npm run catalog:review -- <group|all> [--reviewers model1,model2]';

export interface CatalogReviewArgs {
  /** A group id, or "all". */
  group: string;
  reviewers: ModelId[];
}

export function parseCatalogReviewArgs(args: string[]): CatalogReviewArgs | string {
  const rest: string[] = [];
  let reviewers: string[] = DEFAULT_REVIEWERS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--reviewers') {
      const value = args[++i];
      if (value === undefined || value.trim() === '') return USAGE;
      reviewers = value.split(',').map((model) => model.trim());
    } else if (arg !== '') rest.push(arg);
  }
  const [group] = rest;
  if (group === undefined || rest.length > 1) return USAGE;
  const unknown = reviewers.filter((model) => !isModelId(model));
  if (unknown.length > 0) {
    return `Unknown model(s): ${unknown.join(', ')}. Models: ${Object.keys(PRICE_TABLE.models).join(', ')}.`;
  }
  return { group, reviewers: reviewers.filter(isModelId) };
}

/**
 * Review only: runs each reviewer once over the existing exercise files of the fitness app, without rewriting
 * anything, so reviewers can be compared on the same content. Results go to reviews.json in the run folder.
 */
export async function catalogReview(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseCatalogReviewArgs(args);
  if (typeof parsed === 'string') {
    out(parsed);
    return 1;
  }
  const config = loadConfig(env);
  const fitnessAppDir = config.fitnessAppDir;
  if (fitnessAppDir === undefined) {
    out('FITNESS_APP_DIR is missing. Put the path of your fitness-app clone in engine/.env.');
    return 1;
  }
  const missingKeys = parsed.reviewers.filter((model) => config.apiKeys[modelEntry(model).provider] === undefined);
  if (missingKeys.length > 0) {
    const variables = [...new Set(missingKeys.map((model) => API_KEY_VARIABLES[modelEntry(model).provider]))];
    out(
      `Missing ${variables.join(', ')} for ${missingKeys.join(', ')}. Put them in engine/.env or leave those models out.`,
    );
    return 1;
  }

  const base = loadCatalogBase(fitnessAppDir, '');
  const groups = parsed.group === 'all' ? base.groups : base.groups.filter((g) => g.id === parsed.group);
  if (groups.length === 0) {
    out(`Unknown group "${parsed.group}". Groups: ${base.groups.map((g) => g.id).join(', ')}, or all.`);
    return 1;
  }
  const files = groups.flatMap((group) => {
    const file = join(fitnessAppDir, CONTENT_DIR, 'exercises', `${group.id}.json`);
    return existsSync(file) ? [{ group, text: readFileSync(file, 'utf8') }] : [];
  });
  if (files.length === 0) {
    out('No exercise files to review: generate them first with npm run catalog.');
    return 1;
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new ChatService({
      guard,
      providers: Object.fromEntries(Object.entries(config.apiKeys).map(([provider, apiKey]) => [provider, { apiKey }])),
    });
    const runId = `review-${parsed.group}-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: CATALOG_PROJECT_ID,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [...Object.values(config.apiKeys), config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    out(`Review only   Files: ${files.map((f) => f.group.id).join(', ')}   Reviewers: ${parsed.reviewers.join(', ')}`);
    out(`Run folder: ${tracing.dir}`);

    let outcome;
    try {
      outcome = await runCatalogReview({
        runId,
        service,
        base,
        files,
        reviewers: parsed.reviewers,
        maxTokens: REVIEWER_MAX_TOKENS,
        trace: tracing.sink,
        log: out,
      });
    } finally {
      await tracing.shutdown();
    }

    writeFileSync(join(tracing.dir, 'reviews.json'), `${JSON.stringify(outcome.results, null, 2)}\n`);
    out('');
    for (const result of outcome.results) {
      if (result.blocking.length === 0 && result.minor.length === 0) continue;
      out(`${result.group} / ${result.reviewer}:`);
      for (const issue of [...result.blocking, ...result.minor]) out(`  [${issue.severity}] ${formatIssue(issue)}`);
    }
    out(`Total: $${outcome.totalUsd.toFixed(5)}. Details: ${join(tracing.dir, 'reviews.json')}`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await catalogReview();
}
