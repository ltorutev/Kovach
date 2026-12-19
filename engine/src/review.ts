import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { buildAgentTask, TaskSpecSchema } from './app/agent/buildAgentTask.js';
import { runReviewOnly } from './app/agent/reviewOnly.js';
import { formatIssue } from './app/agent/reviewLoop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { isModelId, modelEntry, PRICE_TABLE, type ModelId } from './app/guardrails/pricing.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { git, resolveCommit } from './app/workspace/git.js';
import { hiddenMatcher } from './app/workspace/glob.js';
import { API_KEY_VARIABLES, loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

const USAGE = 'Usage: npm run review -- <task.json> <branch or commit> [--reviewers model1,model2]';

export interface ReviewArgs {
  taskFile: string;
  ref: string;
  reviewers: ModelId[] | undefined;
}

export function parseReviewArgs(args: string[]): ReviewArgs | string {
  const rest: string[] = [];
  let reviewers: string[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--reviewers') {
      const value = args[++i];
      if (value === undefined || value.trim() === '') return USAGE;
      reviewers = value.split(',').map((model) => model.trim());
    } else if (arg !== '') rest.push(arg);
  }
  const [taskFile, ref] = rest;
  if (taskFile === undefined || ref === undefined || rest.length > 2) return USAGE;
  const unknown = (reviewers ?? []).filter((model) => !isModelId(model));
  if (unknown.length > 0) {
    return `Unknown model(s): ${unknown.join(', ')}. Models: ${Object.keys(PRICE_TABLE.models).join(', ')}.`;
  }
  return { taskFile, ref, reviewers: reviewers?.filter(isModelId) };
}

export async function review(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseReviewArgs(args);
  if (typeof parsed === 'string') {
    out(parsed);
    return 1;
  }
  if (!existsSync(parsed.taskFile)) {
    out(`${parsed.taskFile} does not exist.`);
    return 1;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(parsed.taskFile, 'utf8'));
  } catch {
    out(`${parsed.taskFile} is not valid JSON.`);
    return 1;
  }
  const spec = TaskSpecSchema.safeParse(raw);
  if (!spec.success) {
    out(`${parsed.taskFile} is not a valid task:\n${z.prettifyError(spec.error)}`);
    return 1;
  }
  let task;
  let ref;
  try {
    ref = resolveCommit(spec.data.repo.path, parsed.ref);
    const base = spec.data.repo.baseCommit ?? git(spec.data.repo.path, ['merge-base', 'HEAD', ref]).trim();
    task = buildAgentTask({ ...spec.data, repo: { path: spec.data.repo.path, baseCommit: base } });
  } catch (error) {
    out(`Could not build the task: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const reviewers = parsed.reviewers ?? task.models.reviewers;
  const config = loadConfig(env);
  const missing = reviewers.filter((model) => config.apiKeys[modelEntry(model).provider] === undefined);
  if (missing.length > 0) {
    const variables = [...new Set(missing.map((model) => API_KEY_VARIABLES[modelEntry(model).provider]))];
    out(
      `Missing ${variables.join(', ')} for ${missing.join(', ')}. Put them in engine/.env or leave those models out.`,
    );
    return 1;
  }
  const diff = git(task.repo.path, ['diff', '--no-color', task.repo.baseCommit, ref]);
  if (diff.trim() === '') {
    out(`No changes between ${task.repo.baseCommit.slice(0, 10)} and ${parsed.ref}: nothing to review.`);
    return 1;
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const service = new ChatService({
      guard: new BudgetGuard(config.budget, pool),
      providers: Object.fromEntries(Object.entries(config.apiKeys).map(([provider, apiKey]) => [provider, { apiKey }])),
    });
    const runId = `review-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: task.projectId,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [...Object.values(config.apiKeys), config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    out(`Review only   ${task.repo.baseCommit.slice(0, 10)}..${parsed.ref}   Reviewers: ${reviewers.join(', ')}`);
    out(`Run folder: ${tracing.dir}`);
    let outcome;
    const checkout = mkdtempSync(join(tmpdir(), 'kovach-review-'));
    try {
      git(task.repo.path, ['worktree', 'add', '--detach', '--quiet', checkout, ref]);
      outcome = await runReviewOnly({
        task,
        diff,
        reviewers,
        readRepo: { root: checkout, isHidden: hiddenMatcher(task.workspace.hidden) },
        runId,
        service,
        trace: tracing.sink,
        log: out,
      });
    } finally {
      try {
        git(task.repo.path, ['worktree', 'remove', '--force', checkout]);
      } catch {
        out(
          `WARNING: could not remove ${checkout}. Run: git -C "${task.repo.path}" worktree remove --force "${checkout}"`,
        );
      }
      await tracing.shutdown();
    }
    writeFileSync(join(tracing.dir, 'reviews.json'), `${JSON.stringify(outcome.results, null, 2)}\n`);
    for (const result of outcome.results) {
      if (result.blocking.length === 0 && result.minor.length === 0) continue;
      out(`${result.reviewer}:`);
      for (const issue of [...result.blocking, ...result.minor]) out(`  [${issue.severity}] ${formatIssue(issue)}`);
    }
    out(`Total: $${outcome.totalUsd.toFixed(5)}. Details: ${join(tracing.dir, 'reviews.json')}`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await review();
}
