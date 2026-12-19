import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentResultSchema, type AgentResult } from '../contract/agentResult.js';
import type { AgentTask } from '../contract/agentTask.js';
import type { Stop } from '../contract/stop.js';
import { toolError, type ToolResult } from '../contract/tools.js';
import type { ChatRequest, ChatResult, ChatService, ToolCall } from '../services/ChatService.js';
import { AskHuman } from '../tools/workspace/AskHuman.js';
import { EditFile } from '../tools/workspace/EditFile.js';
import { ReadFile } from '../tools/workspace/ReadFile.js';
import { RunValidation, Validations, type ValidationRun } from '../tools/workspace/RunValidation.js';
import { SearchFiles } from '../tools/workspace/SearchFiles.js';
import { WorkspaceWriteFile } from '../tools/workspace/WriteFile.js';
import type { AgentTool } from '../tools/workspace/AgentTool.js';
import type { TraceSink } from '../tracing/TraceEvent.js';
import { countAddedLines } from '../workspace/diffStats.js';
import { Workspace } from '../workspace/Workspace.js';
import { HumanNeededError, RunBudgetError, TimeLimitError, ToolFailedError } from './errors.js';
import { LoopDetector } from './LoopDetector.js';
import { parseAssumptions } from './assumptions.js';
import { assumptionsRequestMessages, executorMessages, reviewerFollowUpMessages, reviewerMessages } from './prompts.js';
import { parseReview } from './reviewFormat.js';
import {
  EDIT_IN_PLACE_FIX,
  runReviewLoop,
  type ReviewContext,
  type ReviewerTools,
  type ReviewLoopResult,
  type Validation,
} from './reviewLoop.js';

export interface RunAgentOptions {
  task: AgentTask;
  runId: string;
  runDir: string;
  service: Pick<ChatService, 'chatCompletion'>;
  trace?: TraceSink;
  traceId?: () => string | undefined;
  log?: (line: string) => void;
}

export interface RunAgentOutput {
  result: AgentResult;
  workspaceDir: string | undefined;
  branch: string;
  commit?: string;
  diff: string;
}

const RESULT_OUTPUT_CHARS = 4_000;

export async function runAgent(options: RunAgentOptions): Promise<RunAgentOutput> {
  const { task, runId } = options;
  const log = options.log ?? (() => undefined);
  const startedAt = Date.now();
  const deadline = startedAt + task.limits.maxRunMs;
  const branch = `kovach/${runId}`;
  const usage = { inputTokens: 0, cacheHitInputTokens: 0, outputTokens: 0 };

  let spentUsd = 0;
  let workspace: Workspace | undefined;
  let validations: Validations | undefined;
  let attempt = 1;
  let finalAnswer = '';

  const commitWork = (stop: Stop): string | undefined => {
    try {
      const assumed = stop.reason === 'completed' ? parseAssumptions(finalAnswer).assumptions : [];
      const assumptionLines =
        assumed.length === 0 ? '' : `\n\nAssumptions:\n${assumed.map((a) => `- ${a}`).join('\n')}`;
      return workspace?.commit(`Kovach ${task.id} (${runId}): ${stop.reason}\n\n${stop.message}${assumptionLines}`);
    } catch (error) {
      log(`WARNING could not commit the work on ${branch}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  const finish = (stop: Stop, loop?: ReviewLoopResult): RunAgentOutput => {
    const runs: ValidationRun[] = validations?.runs ?? [];
    finalAnswer = loop?.lastAnswer ?? '';
    const report = stop.reason === 'completed' ? parseAssumptions(finalAnswer) : undefined;
    const traceId = options.traceId?.();
    const result = AgentResultSchema.parse({
      taskId: task.id,
      runId,
      ...(traceId === undefined ? {} : { traceId }),
      stop,
      summary: loop?.lastAnswer.trim() || stop.message,
      assumptions: report?.assumptions ?? [],
      assumptionsReported: report?.reported ?? false,
      changes: workspace?.changes() ?? [],
      commands: runs.map((run) => ({
        name: run.name,
        attempt: run.attempt,
        exitCode: run.exitCode,
        passed: run.passed,
        durationMs: run.durationMs,
        output: run.output.length > RESULT_OUTPUT_CHARS ? `${run.output.slice(-RESULT_OUTPUT_CHARS)}` : run.output,
      })),
      reviews: loop?.reviews ?? [],
      openProblems: stop.reason === 'completed' ? [] : (loop?.openProblems ?? []).filter((p) => p.trim() !== ''),
      usage,
      usd: spentUsd,
      attempts: loop?.attempts ?? 0,
      iterations: loop?.iterations ?? 0,
      durationMs: Date.now() - startedAt,
      blockedWrites: workspace?.blockedWrites ?? 0,
    });
    const commit = commitWork(stop);
    return {
      result,
      workspaceDir: workspace?.root,
      branch,
      ...(commit === undefined ? {} : { commit }),
      diff: workspace?.diff() ?? '',
    };
  };

  try {
    workspace = Workspace.create({
      repoDir: task.repo.path,
      baseCommit: task.repo.baseCommit,
      dir: join(options.runDir, 'workspace'),
      branch,
      writable: task.workspace.writable,
      protectedPaths: task.workspace.protected,
      hidden: task.workspace.hidden,
      link: task.workspace.link,
    });
    log(`Workspace: ${workspace.root} (branch ${branch})`);
    const ws = workspace;
    const checks = new Validations(ws.root, task.validation, () => attempt);
    validations = checks;
    const tools = createTools(task, ws, checks);
    const detector = new LoopDetector(task.limits.loop);
    const reviewedTrees = new Map<string, string>();

    const service = {
      chatCompletion: async (request: ChatRequest): Promise<ChatResult> => {
        if (Date.now() > deadline) throw new TimeLimitError(`The run went over its ${task.limits.maxRunMs} ms.`);
        if (spentUsd >= task.limits.maxRunUsd) {
          throw new RunBudgetError(`Run cap of $${task.limits.maxRunUsd} reached ($${spentUsd.toFixed(6)} spent).`);
        }
        const answer = await options.service.chatCompletion(request);
        usage.inputTokens += answer.spend.usage.cacheHitInputTokens + answer.spend.usage.cacheMissInputTokens;
        usage.cacheHitInputTokens += answer.spend.usage.cacheHitInputTokens;
        usage.outputTokens += answer.spend.usage.outputTokens;
        spentUsd += answer.spend.usd;
        return answer;
      },
    };

    const runTool = async (call: ToolCall): Promise<ToolResult> => {
      const tool = tools.get(call.name);
      if (tool === undefined) {
        return toolError('unknown_tool', `there is no tool "${call.name}". Tools: ${[...tools.keys()].join(', ')}.`);
      }
      detector.beforeCall(call);
      const before = checks.runs.length;
      const result = await tool.run(call.arguments);
      for (const run of checks.runs.slice(before)) detector.validationResult(run.name, run.passed, run.output);
      log(`  ${call.name}: ${result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`}`);
      if (!result.ok && !result.error.retryable) throw new ToolFailedError(call.name, result.error.message);
      if (tool.name === 'ask_human' && result.ok) {
        const attempted = ws.discard();
        if (attempted !== undefined) writeFileSync(join(options.runDir, 'attempted.patch'), attempted);
        throw new HumanNeededError(
          `The agent asked for a person: ${result.output}${attempted === undefined ? '' : ' (its changes were undone; they are in attempted.patch)'}`,
        );
      }
      detector.afterCall(call, result, tool.mutates);
      return result;
    };

    const assertOnlyWritableChanged = (when: string) => {
      const outside = ws.changesOutsideWritable();
      if (outside.length > 0) {
        throw new ToolFailedError(
          'workspace',
          `files changed outside the writable paths ${when}: ${outside.join(', ')}`,
        );
      }
    };
    const validate = async (): Promise<Validation> => {
      assertOnlyWritableChanged('before the checks');
      const runs = await checks.runAll();
      assertOnlyWritableChanged('by the checks');
      attempt++;
      for (const run of runs) detector.validationResult(run.name, run.passed, run.output);
      const checksPassed = runs.length === task.validation.length && runs.every((run) => run.passed);
      const last = runs.at(-1);
      const added = checksPassed && task.maxAddedLines !== undefined ? countAddedLines(ws.diff()) : 0;
      const tooLong = task.maxAddedLines !== undefined && added > task.maxAddedLines;
      const output = runs
        .map((run) => `${run.name}: ${run.timedOut ? 'TIMEOUT' : run.passed ? 'PASSED' : 'FAILED'}\n${run.output}`)
        .join('\n\n');
      return {
        command: [...runs.map((run) => run.name), ...(tooLong ? ['size'] : [])].join(' → '),
        exitCode: last?.exitCode ?? null,
        passed: checksPassed && !tooLong,
        output: tooLong
          ? `${output}\n\nsize: FAILED\nThe change adds ${added} lines and the limit for this task is ${task.maxAddedLines} (test files are not counted). Make it shorter: use the standard library and the helpers already in the repo, and remove any type or function that nothing else needs.`
          : output,
      };
    };

    const request = { projectId: task.projectId, runId, maxTokens: task.limits.maxOutputTokensPerCall };
    const loop = await runReviewLoop({
      runId,
      service,
      log,
      maxAttempts: task.limits.maxAttempts,
      maxRunUsd: task.limits.maxRunUsd,
      ...(tools.has('edit_file') ? { fixInstruction: EDIT_IN_PLACE_FIX } : {}),
      hasChanges: () => ws.changes().length > 0,
      finalFullReview: true,
      ...(options.trace === undefined ? {} : { trace: options.trace }),
      executor: {
        request: { ...request, model: task.models.executor, tools: [...tools.values()].map((t) => t.definition) },
        messages: executorMessages(task, [...tools.keys()]),
        runTool,
        maxIterationsPerAttempt: task.limits.maxIterationsPerAttempt,

        onStep: ({ result }) => {
          if (result.toolCalls.length > 0) detector.startRound();
        },
      },
      validate,
      reviewers: task.models.reviewers.map((model) => ({
        request: { ...request, model, responseFormat: 'json_object' as const },
        buildMessages: ({ previousBlocking, answer }: ReviewContext) => {
          const reviewedBefore = reviewedTrees.get(model);
          const now = ws.snapshot();
          reviewedTrees.set(model, now);
          return reviewedBefore === undefined || previousBlocking === undefined
            ? reviewerMessages(task, ws.diff(), task.limits.maxReviewerIterations, parseAssumptions(answer).assumptions)
            : reviewerFollowUpMessages(
                task,
                previousBlocking,
                ws.diffSince(reviewedBefore),
                task.limits.maxReviewerIterations,
              );
        },
        parse: parseReview,
        tools: readOnlyTools(ws.root, ws.isHidden, task.limits.maxReviewerIterations),
      })),
    });
    if (loop.stop.reason !== 'completed' || parseAssumptions(loop.lastAnswer).reported) return finish(loop.stop, loop);
    try {
      const asked = await service.chatCompletion({
        ...request,
        model: task.models.executor,
        messages: assumptionsRequestMessages(task, ws.diff(), loop.lastAnswer),
      });
      const text = asked.content ?? '';
      if (parseAssumptions(text).reported) {
        log('  assumptions: asked the executor once, because its answer had no Assumptions block');
        return finish(loop.stop, { ...loop, lastAnswer: `${loop.lastAnswer.trim()}\n\n${text.trim()}`.trim() });
      }
    } catch (error) {
      log(`WARNING could not ask for the assumptions: ${error instanceof Error ? error.message : String(error)}`);
    }
    return finish(loop.stop, loop);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    log(`ERROR ${message}`);
    return finish({ reason: 'error', message });
  }
}

function createTools(task: AgentTask, workspace: Workspace, validations: Validations): Map<string, AgentTool> {
  const all: Record<AgentTask['tools'][number], () => AgentTool> = {
    read_file: () => new ReadFile(workspace.root, workspace.isHidden),
    search: () => new SearchFiles(workspace.root, workspace.isHidden),
    edit_file: () => new EditFile(workspace),
    write_file: () => new WorkspaceWriteFile(workspace),
    exec: () => new RunValidation(validations),
    ask_human: () => new AskHuman(),
  };
  const names = [...new Set([...task.tools, 'ask_human' as const])];
  return new Map(names.map((name) => [name, all[name]()]));
}

export function readOnlyTools(root: string, isHidden: (rel: string) => boolean, maxIterations: number): ReviewerTools {
  const tools: AgentTool[] = [new ReadFile(root, isHidden), new SearchFiles(root, isHidden)];
  return {
    definitions: tools.map((tool) => tool.definition),
    run: (call) =>
      tools.find((tool) => tool.name === call.name)?.run(call.arguments) ??
      toolError('unknown_tool', `there is no tool "${call.name}". Tools: read_file, search.`),
    maxIterations,
  };
}
