import { stopDetail } from '../contract/stop.js';
import type { AgentTask } from '../contract/agentTask.js';
import { BudgetExceededError } from '../guardrails/guard.js';
import type { ModelId } from '../guardrails/pricing.js';
import type { ChatService } from '../services/ChatService.js';
import type { TraceSink } from '../tracing/TraceEvent.js';
import { stopForError } from './errors.js';
import { reviewerMessages } from './prompts.js';
import { readOnlyTools } from './runAgent.js';
import { parseReview } from './reviewFormat.js';
import { reviewOnce, type ReviewIssue } from './reviewLoop.js';

export interface ReviewOnlyResult {
  reviewer: ModelId;
  invalidReason?: string;
  blocking: ReviewIssue[];
  minor: ReviewIssue[];
  discarded: number;
  usd: number;
  finishReason?: string;
}

export interface ReviewOnlyOptions {
  task: AgentTask;
  diff: string;
  reviewers: readonly ModelId[];
  readRepo?: { root: string; isHidden: (rel: string) => boolean };
  runId: string;
  service: Pick<ChatService, 'chatCompletion'>;
  trace?: TraceSink;
  log?: (line: string) => void;
}

export async function runReviewOnly(
  options: ReviewOnlyOptions,
): Promise<{ results: ReviewOnlyResult[]; totalUsd: number }> {
  const { task, runId, service, trace } = options;
  const log = options.log ?? (() => undefined);
  const results: ReviewOnlyResult[] = [];
  const readCalls = options.readRepo === undefined ? undefined : task.limits.maxReviewerIterations;
  const messages = reviewerMessages(task, options.diff, readCalls);
  const tools =
    options.readRepo === undefined
      ? undefined
      : readOnlyTools(options.readRepo.root, options.readRepo.isHidden, task.limits.maxReviewerIterations);
  let totalUsd = 0;
  trace?.write({ type: 'run_start', runId, model: 'review-only', maxIterations: 0, messages: [] });
  trace?.write({ type: 'attempt_start', runId, attempt: 1, messages: [] });
  try {
    for (const reviewer of options.reviewers) {
      try {
        const outcome = await reviewOnce({
          runId,
          attempt: 1,
          service,
          reviewer: {
            request: {
              model: reviewer,
              maxTokens: task.limits.maxOutputTokensPerCall,
              responseFormat: 'json_object',
              projectId: task.projectId,
              runId,
            },
            parse: parseReview,
            ...(tools === undefined ? {} : { tools }),
          },
          messages,
          ...(trace === undefined ? {} : { trace }),
        });
        totalUsd += outcome.usd;
        results.push({
          reviewer,
          ...(outcome.invalidReason === undefined ? {} : { invalidReason: outcome.invalidReason }),
          blocking: outcome.blocking,
          minor: outcome.minor,
          discarded: outcome.discarded,
          usd: outcome.usd,
          finishReason: outcome.finishReason,
        });
        log(
          `  ${reviewer}: ${outcome.invalidReason ?? `${outcome.blocking.length} blocking, ${outcome.minor.length} minor`}  $${outcome.usd.toFixed(5)}`,
        );
      } catch (error) {
        if (error instanceof BudgetExceededError) throw error;
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        results.push({ reviewer, invalidReason: reason, blocking: [], minor: [], discarded: 0, usd: 0 });
        log(`  ${reviewer}: FAILED ${reason}`);
      }
    }
  } catch (error) {
    const stop = stopForError(error) ?? {
      reason: 'error' as const,
      message: error instanceof Error ? error.message : String(error),
    };
    const detail = stopDetail(stop);
    trace?.write({
      type: 'run_end',
      runId,
      iterations: 0,
      totalUsd,
      content: stop.message,
      stopReason: stop.reason,
      ...(detail === undefined ? {} : { stopDetail: detail }),
      attempts: 1,
    });
    throw error;
  }
  trace?.write({ type: 'run_end', runId, iterations: 0, totalUsd, content: 'Review only.', attempts: 1 });
  return { results, totalUsd };
}
