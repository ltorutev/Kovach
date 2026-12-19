import { pathToFileURL } from 'node:url';
import { buildAgentTask } from './app/agent/buildAgentTask.js';
import { runAgent } from './app/agent/runAgent.js';
import { createSmokeRepo, SMOKE_PROJECT_ID } from './app/agent/smokeRepo.js';
import { stopDetail } from './app/contract/stop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

export async function smoke(
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const config = loadConfig(env);
  if (config.apiKeys.deepseek === undefined) {
    out('DEEPSEEK_API_KEY is missing. Put it in engine/.env.');
    return 1;
  }
  const repo = createSmokeRepo();
  const task = buildAgentTask({
    id: 'kovach#smoke',
    projectId: SMOKE_PROJECT_ID,
    goal: 'Add a note notes/kovach.json about Kovach: a lab to build and measure coding agents.',
    acceptanceCriteria: [
      'notes/kovach.json exists with a title and a one or two sentence body.',
      'check-notes passes.',
    ],
    repo: { path: repo },
    tools: ['read_file', 'search', 'write_file', 'edit_file', 'exec'],
    models: { executor: 'deepseek-flash', reviewers: ['deepseek-flash'] },
    limits: {
      maxRunUsd: 0.02,
      maxAttempts: 2,
      maxIterationsPerAttempt: 6,
      maxReviewerIterations: 6,
      maxOutputTokensPerCall: 2000,
      maxRunMs: 300_000,
      loop: { sameCall: 3, sameError: 3, noProgress: 5 },
    },
  });

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new ChatService({ guard, providers: { deepseek: { apiKey: config.apiKeys.deepseek } } });
    const runId = `smoke-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: SMOKE_PROJECT_ID,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [...Object.values(config.apiKeys), config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    out(`Smoke repo: ${repo}`);
    out(`Run folder: ${tracing.dir}`);
    let output;
    try {
      output = await runAgent({
        task,
        runId,
        runDir: tracing.dir,
        service,
        trace: tracing.sink,
        traceId: tracing.traceId,
        log: out,
      });
    } finally {
      await tracing.shutdown();
    }
    const { result } = output;
    const detail = stopDetail(result.stop);
    out(`End: ${result.stop.reason}${detail === undefined ? '' : ` (${detail})`}, $${result.usd.toFixed(6)}.`);
    const spent = await guard.spent();
    out(`Today (UTC): $${spent.dailyUsd.toFixed(6)}. Trace: ${tracing.traceFile}`);
    return result.stop.reason === 'completed' ? 0 : 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await smoke();
}
