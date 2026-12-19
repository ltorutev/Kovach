import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { z } from 'zod';
import { buildAgentTask, TaskSpecSchema } from './app/agent/buildAgentTask.js';
import { runAgent } from './app/agent/runAgent.js';
import { stopDetail } from './app/contract/stop.js';
import { BudgetGuard } from './app/guardrails/guard.js';
import { integrate } from './app/integration/integrate.js';
import { describeIntegration } from './app/integration/describeIntegration.js';
import { modelEntry } from './app/guardrails/pricing.js';
import { createPostgresPool } from './app/repository/PostgresConnection.js';
import { UpdateDbVersion } from './app/repository/UpdateDbVersion.js';
import { ChatService } from './app/services/ChatService.js';
import { startRunTracing } from './app/tracing/runTracing.js';
import { API_KEY_VARIABLES, loadConfig } from './config.js';
import { RUNS_DIR } from './trace.js';

const USAGE = 'Usage: npm run agent -- <task.json> [--integrate]';

export async function agent(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = console.log,
): Promise<number> {
  const flags = args.filter((a) => a.startsWith('--'));
  const [file] = args.filter((a) => a !== '' && !a.startsWith('--'));
  const unknown = flags.filter((flag) => flag !== '--integrate');
  if (unknown.length > 0) {
    out(`Unknown option ${unknown.join(', ')}. ${USAGE}`);
    return 1;
  }
  const wantsIntegration = flags.includes('--integrate');
  if (file === undefined || !existsSync(file)) {
    out(file === undefined ? USAGE : `${file} does not exist.`);
    return 1;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    out(`${file} is not valid JSON.`);
    return 1;
  }
  const spec = TaskSpecSchema.safeParse(raw);
  if (!spec.success) {
    out(`${file} is not a valid task:\n${z.prettifyError(spec.error)}`);
    return 1;
  }
  let task;
  try {
    task = buildAgentTask(spec.data);
  } catch (error) {
    out(`Could not build the task: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (wantsIntegration && task.integration === undefined) {
    out(
      '--integrate needs an integration branch: add "integration": { "branch": "..." } to the kovach block of AGENTS.md.',
    );
    return 1;
  }

  const config = loadConfig(env);
  for (const model of [task.models.executor, ...task.models.reviewers]) {
    const { provider } = modelEntry(model);
    if (config.apiKeys[provider] === undefined) {
      out(`${API_KEY_VARIABLES[provider]} is missing (needed for ${model}). Put it in engine/.env.`);
      return 1;
    }
  }

  const pool = createPostgresPool(config.database);
  try {
    await new UpdateDbVersion(pool).run();
    const guard = new BudgetGuard(config.budget, pool);
    const service = new ChatService({
      guard,
      providers: Object.fromEntries(Object.entries(config.apiKeys).map(([provider, apiKey]) => [provider, { apiKey }])),
    });
    const runId = `agent-${Date.now()}`;
    const tracing = startRunTracing({
      projectId: task.projectId,
      runId,
      runsDir: RUNS_DIR,
      ...(config.tracing.otlpEndpoint === undefined ? {} : { otlpEndpoint: config.tracing.otlpEndpoint }),
      secrets: [...Object.values(config.apiKeys), config.database.password, env['PHOENIX_DB_PASSWORD'] ?? ''],
      warn: (message) => out(`WARNING: ${message}`),
    });
    out(`Task: ${task.id}   Repo: ${task.repo.path} @ ${task.repo.baseCommit.slice(0, 10)}`);
    out(`Executor: ${task.models.executor}   Reviewers: ${task.models.reviewers.join(', ')}`);
    out(`Run folder: ${tracing.dir}`);

    out('Note: validations run as this user, without a sandbox (no network or file isolation).');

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
    writeFileSync(join(tracing.dir, 'task.json'), `${JSON.stringify(task, null, 2)}\n`);
    writeFileSync(join(tracing.dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(tracing.dir, 'diff.patch'), output.diff);

    const detail = stopDetail(result.stop);
    out(
      `End: ${result.stop.reason}${detail === undefined ? '' : ` (${detail})`}: ${result.stop.message}  ` +
        `${result.attempts} attempt(s), ${result.iterations} executor calls, $${result.usd.toFixed(6)}.`,
    );
    for (const change of result.changes) out(`  ${change.change}: ${change.path}`);
    for (const problem of result.openProblems) out(`  open: ${problem}`);
    if (result.stop.reason === 'completed') {
      if (!result.assumptionsReported) out('  assumptions: the agent did not report any (no "Assumptions:" block)');
      else if (result.assumptions.length === 0) out('  assumptions: none');
      else for (const assumption of result.assumptions) out(`  assumed: ${assumption}`);
    }
    if (output.workspaceDir !== undefined) {
      out(
        `Work on branch ${output.branch}${output.commit === undefined ? ' (no changes)' : ` (commit ${output.commit.slice(0, 10)})`}, worktree ${output.workspaceDir}. Nothing was merged.`,
      );
      if (process.platform === 'win32') {
        for (const link of task.workspace.link) {
          out(
            `First unlink the shared folder (git would delete its contents): cmd /c rmdir "${join(output.workspaceDir, ...link.split('/'))}"`,
          );
        }
      }
      out(`When you are done with it: git -C "${task.repo.path}" worktree remove "${output.workspaceDir}"`);
    }
    let integrated = true;
    if (wantsIntegration && task.integration !== undefined) {
      integrated = false;
      if (result.stop.reason !== 'completed' || output.commit === undefined) {
        out(`Not integrated into ${task.integration.branch}: the task did not complete with changes.`);
      } else {
        const outcome = await integrate({
          repoDir: task.repo.path,
          branch: task.integration.branch,
          runCommit: output.commit,
          baseCommit: task.repo.baseCommit,
          taskId: task.id,
          runId,
          dir: join(tracing.dir, 'integration'),
          validation: task.validation,
          link: task.workspace.link,
        });
        const { json, lines } = describeIntegration(task.integration.branch, outcome);
        writeFileSync(join(tracing.dir, 'integration.json'), `${JSON.stringify(json, null, 2)}\n`);
        for (const line of lines) out(line);
        integrated = outcome.status === 'merged' || outcome.status === 'already_integrated';
      }
    }
    const spent = await guard.spent();
    out(`Today (UTC): $${spent.dailyUsd.toFixed(6)}. Result: ${join(tracing.dir, 'result.json')}`);
    return result.stop.reason === 'completed' && integrated ? 0 : 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await agent();
}
