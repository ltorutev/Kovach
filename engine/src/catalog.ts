import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatIssue, runReviewLoop } from './app/agent/reviewLoop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { DeepSeekService } from './app/services/DeepSeekService.js';
import {
  buildCatalogPrompt,
  buildReviewMessages,
  CATALOG_PROJECT_ID,
  CHECK_SCRIPT,
  CONTENT_DIR,
  createCatalogCheck,
  DEFAULT_EXERCISES,
  loadCatalogBase,
  MAX_EXERCISES,
  MIN_EXERCISES,
  parseReview,
} from './app/tasks/catalogExercises.js';
import { ConfinedWriteFile } from './app/tools/ConfinedWriteFile.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

/** Executor attempts (the first one included). Decided 2026-12-16; revisit with the logs of the first group. */
const MAX_ATTEMPTS = 5;
/**
 * Model calls inside one attempt: write the file, read the result, answer. 6 and not 4: the executor sometimes
 * rewrites the file on its own before answering (three writes in run catalog-chest-1797453848693).
 */
const MAX_ITERATIONS_PER_ATTEMPT = 6;
/** No new call once a run has spent this much (the daily cap of the budget guard still applies). */
const MAX_RUN_USD = 0.5;
/** Room for a whole group file in one write_file call. */
const EXECUTOR_MAX_TOKENS = 8000;
/** The review of a whole group, with a short note per exercise, fits well below this. */
const REVIEWER_MAX_TOKENS = 6000;

export interface CatalogArgs {
  group: string;
  count: number;
  replace: boolean;
}

/** `npm run catalog -- <group> [count] [--replace]` */
export function parseCatalogArgs(args: string[]): CatalogArgs | string {
  const replace = args.includes('--replace');
  const [group, rawCount] = args.filter((arg) => arg !== '--replace');
  if (group === undefined) return 'Usage: npm run catalog -- <group> [count] [--replace]';
  const count = rawCount === undefined ? DEFAULT_EXERCISES : Number(rawCount);
  if (!Number.isInteger(count) || count < MIN_EXERCISES || count > MAX_EXERCISES) {
    return `The number of exercises must be a whole number from ${MIN_EXERCISES} to ${MAX_EXERCISES}.`;
  }
  return { group, count, replace };
}

/**
 * Writes the draft exercises of one muscle group for the fitness app: executor (DeepSeek Flash) → the fitness app's
 * catalog check → reviewer (DeepSeek Pro), up to MAX_ATTEMPTS. Only a completed run is copied into the fitness app,
 * as a draft: a person reviews it before it counts.
 */
export async function catalog(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseCatalogArgs(args);
  if (typeof parsed === 'string') {
    out(parsed);
    return 1;
  }
  const config = loadConfig(env);
  if (config.apiKey === undefined) {
    out('DEEPSEEK_API_KEY is missing. Put it in engine/.env.');
    return 1;
  }
  const fitnessAppDir = config.fitnessAppDir;
  if (fitnessAppDir === undefined) {
    out('FITNESS_APP_DIR is missing. Put the path of your fitness-app clone in engine/.env.');
    return 1;
  }
  if (!existsSync(join(fitnessAppDir, CHECK_SCRIPT))) {
    out(`The fitness app's catalog check is not built. Run "npm run build" in ${fitnessAppDir} first.`);
    return 1;
  }
  const base = loadCatalogBase(fitnessAppDir, parsed.group);
  const group = base.groups.find((g) => g.id === parsed.group);
  if (group === undefined) {
    out(`Unknown group "${parsed.group}". Groups: ${base.groups.map((g) => g.id).join(', ')}.`);
    return 1;
  }
  const destination = join(fitnessAppDir, CONTENT_DIR, 'exercises', `${group.id}.json`);
  if (existsSync(destination) && !parsed.replace) {
    out(`${destination} already exists. Add --replace to overwrite it (git keeps the old version).`);
    return 1;
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new DeepSeekService({ apiKey: config.apiKey, guard });
    const runId = `catalog-${group.id}-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: CATALOG_PROJECT_ID,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [config.apiKey, config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    const workDir = join(tracing.dir, 'output');
    mkdirSync(workDir, { recursive: true });
    const writeFile = new ConfinedWriteFile(workDir);
    const candidateFile = join(workDir, `${group.id}.json`);
    out(`Project: ${CATALOG_PROJECT_ID}   Group: ${group.id}   Exercises: ${parsed.count}`);
    out(`Run folder: ${tracing.dir}`);

    let result;
    try {
      result = await runReviewLoop({
        runId,
        service,
        trace: tracing.sink,
        log: out,
        maxAttempts: MAX_ATTEMPTS,
        maxRunUsd: MAX_RUN_USD,
        executor: {
          request: {
            model: 'deepseek-flash',
            maxTokens: EXECUTOR_MAX_TOKENS,
            tools: [writeFile.definition],
            projectId: CATALOG_PROJECT_ID,
            runId,
          },
          messages: [{ role: 'user', content: buildCatalogPrompt(base, group, parsed.count) }],
          maxIterationsPerAttempt: MAX_ITERATIONS_PER_ATTEMPT,
          runTool: (call) => {
            const answer =
              call.name === writeFile.definition.name
                ? writeFile.execute(call.arguments)
                : `Error: unknown tool "${call.name}".`;
            out(`  ${call.name}: ${answer}`);
            return answer;
          },
        },
        validate: createCatalogCheck({
          fitnessAppDir,
          checkDir: join(tracing.dir, 'check'),
          candidateFile,
          group: group.id,
        }),
        reviewer: {
          request: {
            model: 'deepseek-v4-pro',
            maxTokens: REVIEWER_MAX_TOKENS,
            // No thinking: it spent all 8000 output tokens reasoning and never answered (run
            // catalog-chest-1797453352505). It reasons in the per-exercise "notes" of the answer instead.
            responseFormat: 'json_object',
            projectId: CATALOG_PROJECT_ID,
            runId,
          },
          buildMessages: () => buildReviewMessages(base, group, readCandidate(candidateFile)),
          parse: parseReview,
        },
      });
    } finally {
      await tracing.shutdown();
    }

    // What a person needs to review the draft, next to the trace.
    writeFileSync(
      join(tracing.dir, 'review.json'),
      `${JSON.stringify(
        { stopReason: result.stopReason, openProblems: result.openProblems, minorIssues: result.minorIssues },
        null,
        2,
      )}\n`,
    );

    out(
      `End: ${result.stopReason} after ${result.attempts} attempt(s), ${result.iterations} executor calls, $${result.totalUsd.toFixed(6)}.`,
    );
    if (result.stopReason === 'completed') {
      // The first group of all creates exercises/: it does not exist in the fitness app until then.
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(candidateFile, destination);
      out(`Draft copied to ${destination} (not committed: review it first).`);
      if (result.minorIssues.length > 0) {
        out('Minor issues from the reviewer (not fixed):');
        for (const issue of result.minorIssues) out(`  - ${formatIssue(issue)}`);
      }
    } else {
      out('Not copied to the fitness app. Open problems:');
      for (const problem of result.openProblems) out(`  - ${problem}`);
      if (existsSync(candidateFile)) out(`Last file: ${candidateFile}`);
    }
    const spent = await guard.spent();
    out(`Today (UTC): $${spent.dailyUsd.toFixed(6)}. Trace: ${tracing.traceFile}`);
    return result.stopReason === 'completed' ? 0 : 1;
  } finally {
    await pool.end();
  }
}

function readCandidate(file: string): string {
  // The reviewer only runs after the check passed, so the file exists; read it fresh every time.
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await catalog();
}
