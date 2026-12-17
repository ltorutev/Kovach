import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runToolLoop } from './app/agent/toolLoop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import {
  buildShoulderPrompt,
  exerciseNames,
  MAX_EXERCISES,
  MIN_EXERCISES,
  SHOULDER_FILE,
  SHOULDER_PROJECT_ID,
  validateShoulderFile,
} from './app/tasks/shoulderExercises.js';
import { ConfinedWriteFile } from './app/tools/ConfinedWriteFile.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

const DEFAULT_COUNT = 6;
/** Room for a whole exercise file in one write_file call: the file travels inside the model's answer. */
const MAX_OUTPUT_TOKENS = 4000;

/** `npm run smoke -- 8` asks for 8 exercises (1 to 12). Default 6. */
export function parseCount(args: string[]): number | undefined {
  if (args[0] === undefined) return DEFAULT_COUNT;
  const count = Number(args[0]);
  return Number.isInteger(count) && count >= MIN_EXERCISES && count <= MAX_EXERCISES ? count : undefined;
}

/**
 * A real end-to-end run with a useful task: the model writes shoulder exercises for the fitness app through a
 * write_file tool confined to this run's folder. Our code then checks the file; the model's word is not enough.
 */
export async function smoke(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const count = parseCount(args);
  if (count === undefined) {
    out(`The number of exercises must be a whole number from ${MIN_EXERCISES} to ${MAX_EXERCISES}.`);
    return 1;
  }
  const config = loadConfig(env);
  if (config.apiKey === undefined) {
    out('DEEPSEEK_API_KEY is missing. Put it in engine/.env.');
    return 1;
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new ChatService({ guard, providers: { deepseek: { apiKey: config.apiKey } } });

    const runId = `smoke-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: SHOULDER_PROJECT_ID,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [config.apiKey, config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    // The model's files go to output/, apart from the trace, so the confined tool cannot overwrite it.
    const workDir = join(tracing.dir, 'output');
    mkdirSync(workDir, { recursive: true });
    const writeFile = new ConfinedWriteFile(workDir);
    const trace = tracing.sink;
    out(`Project: ${SHOULDER_PROJECT_ID}`);
    out(`Task: ${count} shoulder exercises`);
    out(`Working folder: ${workDir}`);
    out(`Trace: ${tracing.traceFile}`);
    out(`Viewer: ${config.tracing.otlpEndpoint ?? 'none (set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)'}`);

    let result;
    try {
      result = await runToolLoop({
        service,
        trace,
        request: {
          model: 'deepseek-flash',
          maxTokens: MAX_OUTPUT_TOKENS,
          tools: [writeFile.definition],
          projectId: SHOULDER_PROJECT_ID,
          runId,
        },
        messages: [{ role: 'user', content: buildShoulderPrompt(count) }],
        maxIterations: 6,
        runTool: (call) => {
          out(`  tool call: ${call.name} (${call.arguments.length} characters of arguments)`);
          const answer =
            call.name === writeFile.definition.name
              ? writeFile.execute(call.arguments)
              : `Error: unknown tool "${call.name}".`;
          out(`  tool result: ${answer}`);
          return answer;
        },
        onStep: ({ iteration, result: step }) => {
          const u = step.spend.usage;
          out(
            `Round ${iteration}: finish=${step.finishReason} in(hit/miss)=${u.cacheHitInputTokens}/${u.cacheMissInputTokens} out=${u.outputTokens} cost=$${step.spend.usd} (${step.spend.tariff})`,
          );
        },
      });
    } finally {
      // Flush every span, also when the run failed: that trace is the one most worth reading.
      await tracing.shutdown();
    }

    out(`Model said: ${result.content}`);
    const file = join(workDir, SHOULDER_FILE);
    if (!existsSync(file)) {
      out(`CHECK FAILED: ${SHOULDER_FILE} was not written.`);
    } else {
      const text = readFileSync(file, 'utf8');
      const problems = validateShoulderFile(text, count);
      if (problems.length === 0) {
        out(`Check passed: ${count} valid exercises:`);
        for (const name of exerciseNames(text)) out(`  - ${name}`);
      } else {
        out(`CHECK FAILED (${problems.length} problems):`);
        for (const problem of problems) out(`  - ${problem}`);
      }
      out(`File: ${file}`);
    }

    const spent = await guard.spent();
    out(`This run: $${result.totalUsd} in ${result.iterations} rounds. Today (UTC): $${spent.dailyUsd.toFixed(6)}.`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await smoke();
}
