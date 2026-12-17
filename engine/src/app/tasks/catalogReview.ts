import { reviewOnce, type ReviewIssue } from '../agent/reviewLoop.js';
import { BudgetExceededError } from '../guardrails/guard.js';
import type { ModelId } from '../guardrails/pricing.js';
import type { ChatService } from '../services/ChatService.js';
import type { TraceSink } from '../tracing/TraceEvent.js';
import {
  buildReviewMessages,
  CATALOG_PROJECT_ID,
  parseReview,
  type CatalogBase,
  type MuscleGroup,
} from './catalogExercises.js';

export interface ReviewResult {
  group: string;
  reviewer: ModelId;
  /** Set when there is no usable review: the reason. */
  invalidReason?: string;
  blocking: ReviewIssue[];
  minor: ReviewIssue[];
  discarded: number;
  usd: number;
  finishReason?: string;
}

export interface CatalogReviewOptions {
  runId: string;
  service: Pick<ChatService, 'chatCompletion'>;
  base: CatalogBase;
  /** The files to review: group and the text of its exercises file. */
  files: { group: MuscleGroup; text: string }[];
  reviewers: ModelId[];
  maxTokens: number;
  trace?: TraceSink;
  log?: (line: string) => void;
}

/**
 * Review only: every reviewer looks once at every file, with the same prompt as in the review loop. Nothing is
 * rewritten and nothing is sent back to an executor: it is for comparing reviewers on the same content.
 * In the trace, each group is one `agent.attempt` (attempt n = the n-th group) holding one `agent.review` per model.
 */
export async function runCatalogReview(
  options: CatalogReviewOptions,
): Promise<{ results: ReviewResult[]; totalUsd: number }> {
  const { runId, service, trace } = options;
  const log = options.log ?? (() => undefined);
  const results: ReviewResult[] = [];
  let totalUsd = 0;
  let attempt = 0;
  trace?.write({ type: 'run_start', runId, model: 'review-only', maxIterations: 0, messages: [] });

  try {
    for (const { group, text } of options.files) {
      attempt++;
      trace?.write({ type: 'attempt_start', runId, attempt, messages: [] });
      log(`Group ${group.id}:`);
      const messages = buildReviewMessages(options.base, group, text);
      for (const reviewer of options.reviewers) {
        try {
          const outcome = await reviewOnce({
            runId,
            attempt,
            service,
            reviewer: {
              request: {
                model: reviewer,
                maxTokens: options.maxTokens,
                responseFormat: 'json_object',
                projectId: CATALOG_PROJECT_ID,
                runId,
              },
              parse: parseReview,
            },
            messages,
            ...(trace === undefined ? {} : { trace }),
          });
          totalUsd += outcome.usd;
          results.push({
            group: group.id,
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
          // One reviewer failing (API error, no key) must not hide what the others found.
          const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          results.push({
            group: group.id,
            reviewer,
            invalidReason: reason,
            blocking: [],
            minor: [],
            discarded: 0,
            usd: 0,
          });
          log(`  ${reviewer}: FAILED ${reason}`);
        }
      }
    }
  } catch (error) {
    trace?.write({
      type: 'run_end',
      runId,
      iterations: 0,
      totalUsd,
      content: error instanceof Error ? error.message : String(error),
      stopReason: 'budget',
      attempts: attempt,
    });
    throw error;
  }
  trace?.write({ type: 'run_end', runId, iterations: 0, totalUsd, content: 'Review only.', attempts: attempt });
  return { results, totalUsd };
}
