import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runToolLoop } from './app/agent/toolLoop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { DeepSeekService } from './app/services/DeepSeekService.js';
import { ConfinedWriteFile } from './app/tools/ConfinedWriteFile.js';
import { loadConfig } from './config.js';

const PROMPT =
  'Create a file named hello.txt with one short, friendly greeting line. Use the write_file tool. When it is done, answer in one sentence.';

/**
 * A real, cheap end-to-end check: one tiny task against the real API with a toy tool confined to a temp folder.
 * It shows the whole loop, and what each round trip costs, and where the money is recorded.
 */
export async function smoke(
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const config = loadConfig(env);
  if (config.apiKey === undefined) {
    out('DEEPSEEK_API_KEY is missing. Put it in engine/.env.');
    return 1;
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new DeepSeekService({ apiKey: config.apiKey, guard });

    const workDir = mkdtempSync(join(tmpdir(), 'kovach-smoke-'));
    const writeFile = new ConfinedWriteFile(workDir);
    out(`Working folder: ${workDir}`);

    const result = await runToolLoop({
      service,
      request: { model: 'deepseek-flash', maxTokens: 500, tools: [writeFile.definition], runId: `smoke-${Date.now()}` },
      messages: [{ role: 'user', content: PROMPT }],
      maxIterations: 5,
      runTool: (call) => {
        out(`  tool call: ${call.name} ${call.arguments}`);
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

    out(`Model said: ${result.content}`);
    for (const name of readdirSync(workDir).filter((entry) => statSync(join(workDir, entry)).isFile())) {
      out(`File ${name}: ${JSON.stringify(readFileSync(join(workDir, name), 'utf8'))}`);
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
