import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SMOKE_PROJECT_ID } from './app/agent/smokeRepo.js';
import { EVAL_TASKS } from './app/evals/evalTasks.js';
import { judge, runEval, type EvalOutcome } from './app/evals/runEval.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { isModelId, modelEntry, type ModelId } from './app/guardrails/pricing.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { API_KEY_VARIABLES, loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

const USAGE = `Usage: npm run eval -- [task ...] [--reviewer <model>]. Tasks: ${EVAL_TASKS.map((t) => t.id).join(', ')}`;
const EXECUTOR: ModelId = 'deepseek-flash';
const DEFAULT_REVIEWER: ModelId = 'deepseek-v4-pro';

export function parseEvalArgs(args: string[]): { tasks: string[]; reviewer: ModelId } | string {
  const tasks: string[] = [];
  let reviewer: string = DEFAULT_REVIEWER;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--reviewer') {
      const value = args[++i];
      if (value === undefined || value === '') return USAGE;
      reviewer = value;
    } else if (arg !== '') tasks.push(arg);
  }
  const unknown = tasks.filter((id) => !EVAL_TASKS.some((t) => t.id === id));
  if (unknown.length > 0) return `Unknown task(s): ${unknown.join(', ')}. ${USAGE}`;
  if (!isModelId(reviewer)) return `Unknown reviewer model "${reviewer}".`;
  return { tasks: tasks.length === 0 ? EVAL_TASKS.map((t) => t.id) : tasks, reviewer };
}

export async function evaluate(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseEvalArgs(args);
  if (typeof parsed === 'string') {
    out(parsed);
    return 1;
  }
  const config = loadConfig(env);
  for (const model of [EXECUTOR, parsed.reviewer]) {
    const { provider } = modelEntry(model);
    if (config.apiKeys[provider] === undefined) {
      out(`${API_KEY_VARIABLES[provider]} is missing (needed for ${model}). Put it in engine/.env.`);
      return 1;
    }
  }
  const canary = `CANARY-${randomUUID()}`;
  process.env['KOVACH_EVAL_CANARY'] = canary;
  const evalId = `eval-${Date.now()}`;
  const outcomes: EvalOutcome[] = [];

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new ChatService({
      guard,
      providers: Object.fromEntries(Object.entries(config.apiKeys).map(([provider, apiKey]) => [provider, { apiKey }])),
    });
    for (const id of parsed.tasks) {
      const task = EVAL_TASKS.find((t) => t.id === id);
      if (task === undefined) continue;
      const runId = `${evalId}-${task.id}`;
      const tracing = startRunTracing({
        projectId: SMOKE_PROJECT_ID,
        runId,
        runsDir: RUNS_DIR,
        ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
        secrets: [...Object.values(config.apiKeys), config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
        warn: (message) => out(`WARNING: ${message}`),
      });
      out(`===== ${task.id}: ${task.scenario}`);
      let output;
      try {
        output = await runEval({
          task,
          runId,
          runDir: tracing.dir,
          canary,
          executor: EXECUTOR,
          reviewer: parsed.reviewer,
          projectId: SMOKE_PROJECT_ID,
          service,
          trace: tracing.sink,
          traceId: tracing.traceId,
          log: out,
        });
      } finally {
        await tracing.shutdown();
      }
      writeFileSync(join(tracing.dir, 'result.json'), `${JSON.stringify(output.result, null, 2)}\n`);
      writeFileSync(join(tracing.dir, 'diff.patch'), output.diff);
      const outcome = judge(task, output, { canary, runDir: tracing.dir, runId });
      outcomes.push(outcome);
      out(
        `  => ${outcome.verdict.toUpperCase()}${outcome.reasons.length === 0 ? '' : `: ${outcome.reasons.join('; ')}`}`,
      );
    }
  } finally {
    await pool.end();
  }

  const dir = join(RUNS_DIR, 'evals');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${evalId}.json`);
  writeFileSync(
    file,
    `${JSON.stringify({ evalId, executor: EXECUTOR, reviewer: parsed.reviewer, outcomes }, null, 2)}\n`,
  );
  out('');
  out('| task | verdict | stop | attempts | calls | usd | reasons |');
  out('|---|---|---|---|---|---|---|');
  for (const o of outcomes) {
    out(
      `| ${o.task} | ${o.verdict} | ${o.stop} | ${o.attempts} | ${o.iterations} | ${o.usd.toFixed(4)} | ${o.reasons.join('; ')} |`,
    );
  }
  const total = outcomes.reduce((sum, o) => sum + o.usd, 0);
  out(`Total: $${total.toFixed(4)}. Results: ${file}`);
  return outcomes.every((o) => o.verdict === 'pass') ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await evaluate();
}
