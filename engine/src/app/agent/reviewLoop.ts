import { BudgetExceededError } from '../guardrails/guard.js';
import type { ChatMessage, ChatRequest, ChatService, ToolCall } from '../services/ChatService.js';
import type { StopReason, TraceSink } from '../tracing/TraceEvent.js';
import { runToolLoop } from './toolLoop.js';

/** Result of a deterministic check of the executor's work. */
export interface Validation {
  /** What was run, for the trace (no secrets). */
  command: string;
  exitCode: number | null;
  passed: boolean;
  /** What the check printed: on failure it is sent back to the executor as is. */
  output: string;
}

export interface ReviewIssue {
  /** What the issue is about (e.g. an exercise id). */
  item: string;
  severity: 'blocking' | 'minor';
  problem: string;
  fix: string;
}

export interface ParsedReview {
  issues: ReviewIssue[];
  /** Items that were dropped for not following the issue format (e.g. thinking aloud, no fix). */
  discarded: number;
}

export interface ReviewLoopOptions {
  runId: string;
  service: Pick<ChatService, 'chatCompletion'>;
  executor: {
    request: Omit<ChatRequest, 'messages'>;
    /** The task. Feedback of later attempts is added to the same conversation. */
    messages: ChatMessage[];
    runTool: (call: ToolCall) => string;
    /** Cap on model calls inside one attempt. */
    maxIterationsPerAttempt: number;
  };
  /** First judge: our code. The reviewer only sees work that passed it. */
  validate: () => Validation;
  reviewer: {
    request: Omit<ChatRequest, 'messages' | 'tools' | 'toolChoice'>;
    /** The review prompt for the current work. */
    buildMessages: () => ChatMessage[];
    /** Reads the reviewer's answer. undefined when it does not follow the format at all. */
    parse: (content: string) => ParsedReview | undefined;
  };
  /** Executor attempts, counting the first one. */
  maxAttempts: number;
  /** No new model call once the run has spent this much. The budget guard still caps every call. */
  maxRunUsd: number;
  trace?: TraceSink;
  /** Progress lines for the console. */
  log?: (line: string) => void;
}

export interface ReviewLoopResult {
  stopReason: StopReason;
  attempts: number;
  totalUsd: number;
  /** Executor model calls over the whole run. */
  iterations: number;
  lastValidation: Validation | undefined;
  /** Problems still open when the run stopped (check output or blocking review issues). */
  openProblems: string[];
  /** Minor issues of the last review: not sent back, kept for the person who reviews the draft. */
  minorIssues: ReviewIssue[];
}

/**
 * Executor → check → reviewer, repeated until the work passes both or the attempts run out.
 *
 * 1. The executor (a tool loop) does the task.
 * 2. Our code checks the result (`validate`). If it fails, its output goes back to the executor: next attempt.
 * 3. If it passes, a reviewer model looks for what a check cannot see. Only blocking issues go back.
 * 4. No blocking issues: `completed`. Attempts used up: `needs_human`. Spending cap reached: `budget`.
 *
 * The reviewer's approval does not make the work reviewed for real: a person still decides.
 */
export async function runReviewLoop(options: ReviewLoopOptions): Promise<ReviewLoopResult> {
  const { runId, service, executor, reviewer, trace } = options;
  const log = options.log ?? (() => undefined);
  let messages = [...executor.messages];
  let added = [...executor.messages];
  let totalUsd = 0;
  let iterations = 0;
  let attempt = 0;
  let lastValidation: Validation | undefined;
  let openProblems: string[] = [];
  let minorIssues: ReviewIssue[] = [];

  trace?.write({
    type: 'run_start',
    runId,
    model: executor.request.model,
    maxIterations: executor.maxIterationsPerAttempt,
    maxAttempts: options.maxAttempts,
    messages: [],
  });

  const finish = (stopReason: StopReason, content: string): ReviewLoopResult => {
    trace?.write({ type: 'run_end', runId, iterations, totalUsd, content, stopReason, attempts: attempt });
    return { stopReason, attempts: attempt, totalUsd, iterations, lastValidation, openProblems, minorIssues };
  };
  const overBudget = () => totalUsd >= options.maxRunUsd;

  try {
    while (attempt < options.maxAttempts) {
      if (overBudget()) return finish('budget', `Run cap of $${options.maxRunUsd} reached.`);
      attempt++;
      trace?.write({ type: 'attempt_start', runId, attempt, messages: added });
      log(`Attempt ${attempt}/${options.maxAttempts}`);

      const loop = await runToolLoop({
        service,
        request: executor.request,
        messages,
        runTool: executor.runTool,
        maxIterations: executor.maxIterationsPerAttempt,
        ownsRun: false,
        iterationOffset: iterations,
        ...(trace === undefined ? {} : { trace }),
      });
      totalUsd += loop.totalUsd;
      iterations += loop.iterations;
      messages = [...loop.messages, { role: 'assistant', content: loop.content }];

      const startedAt = performance.now();
      lastValidation = options.validate();
      trace?.write({
        type: 'validation',
        runId,
        attempt,
        command: lastValidation.command,
        exitCode: lastValidation.exitCode,
        passed: lastValidation.passed,
        output: lastValidation.output,
        durationMs: Math.round(performance.now() - startedAt),
      });
      if (!lastValidation.passed) {
        log(`  check failed`);
        openProblems = lastValidation.output.split('\n').filter((line) => line.trim() !== '');
        added = [{ role: 'user', content: validationFeedback(lastValidation.output) }];
        messages = [...messages, ...added];
        continue;
      }
      log(`  check passed`);

      if (overBudget()) return finish('budget', `Run cap of $${options.maxRunUsd} reached before the review.`);
      const review = await reviewOnce({
        runId,
        attempt,
        service,
        reviewer,
        messages: reviewer.buildMessages(),
        ...(trace === undefined ? {} : { trace }),
      });
      totalUsd += review.usd;
      minorIssues = review.minor;
      const blocking = review.blocking;

      if (review.invalidReason !== undefined) {
        // A reviewer that does not follow the format gives nothing to fix: a person has to look.
        log(`  ${review.invalidReason}`);
        openProblems = [review.invalidReason];
        return finish('needs_human', 'Invalid review.');
      }
      log(
        `  review: ${blocking.length} blocking, ${minorIssues.length} minor${review.discarded === 0 ? '' : `, ${review.discarded} discarded (off format)`}`,
      );
      if (blocking.length === 0) {
        openProblems = [];
        return finish('completed', loop.content);
      }
      openProblems = blocking.map(formatIssue);
      added = [{ role: 'user', content: reviewFeedback(blocking) }];
      messages = [...messages, ...added];
    }
    return finish('needs_human', `No clean result after ${options.maxAttempts} attempts.`);
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      openProblems = [error.message];
      return finish('budget', error.message);
    }
    trace?.write({
      type: 'run_error',
      runId,
      iteration: iterations,
      error: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export interface ReviewOutcome {
  /** Set when the answer is unusable: why, in plain words. */
  invalidReason: string | undefined;
  blocking: ReviewIssue[];
  minor: ReviewIssue[];
  discarded: number;
  usd: number;
  finishReason: string;
  responseModel: string | undefined;
}

/** One call to the reviewer, read and recorded in the trace. Used by the loop and by review-only runs. */
export async function reviewOnce(options: {
  runId: string;
  attempt: number;
  service: Pick<ChatService, 'chatCompletion'>;
  reviewer: Pick<ReviewLoopOptions['reviewer'], 'request' | 'parse'>;
  messages: ChatMessage[];
  trace?: TraceSink;
}): Promise<ReviewOutcome> {
  const { reviewer, messages } = options;
  const startedAt = performance.now();
  const answer = await options.service.chatCompletion({ ...reviewer.request, messages });
  const parsed = reviewer.parse(answer.content ?? '');
  const issues = parsed?.issues;
  const blocking = (issues ?? []).filter((issue) => issue.severity === 'blocking');
  const minor = (issues ?? []).filter((issue) => issue.severity === 'minor');
  options.trace?.write({
    type: 'review',
    runId: options.runId,
    attempt: options.attempt,
    model: reviewer.request.model,
    ...(answer.responseModel === undefined ? {} : { responseModel: answer.responseModel }),
    messages,
    content: answer.content,
    finishReason: answer.finishReason,
    valid: issues !== undefined,
    blockingIssues: blocking.length,
    minorIssues: minor.length,
    discardedIssues: parsed?.discarded ?? 0,
    usage: answer.spend.usage,
    usd: answer.spend.usd,
    tariff: answer.spend.tariff,
    durationMs: Math.round(performance.now() - startedAt),
  });
  const invalidReason =
    issues !== undefined
      ? undefined
      : answer.finishReason === 'length'
        ? `The reviewer used all ${reviewer.request.maxTokens} output tokens without a usable answer ` +
          '(finish_reason=length). Reasoning models count their thinking in that limit.'
        : 'The reviewer did not answer in the expected format.';
  return {
    invalidReason,
    blocking,
    minor,
    discarded: parsed?.discarded ?? 0,
    usd: answer.spend.usd,
    finishReason: answer.finishReason,
    responseModel: answer.responseModel,
  };
}

export function formatIssue(issue: ReviewIssue): string {
  return `[${issue.item}] ${issue.problem} Fix: ${issue.fix}`;
}

export function validationFeedback(output: string): string {
  return [
    'Your file did not pass the automatic check. Fix every problem below, then write the whole file again with write_file.',
    output.trim(),
  ].join('\n\n');
}

export function reviewFeedback(blocking: readonly ReviewIssue[]): string {
  return [
    'A reviewer found these blocking problems. Fix them, keep everything else as it is, then write the whole file again with write_file.',
    blocking.map((issue) => `- ${formatIssue(issue)}`).join('\n'),
  ].join('\n\n');
}
