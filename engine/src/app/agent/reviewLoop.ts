import { stopDetail, type Stop, type StopReason } from '../contract/stop.js';
import type { Usage } from '../guardrails/pricing.js';
import type { ChatMessage, ChatRequest, ChatService, ToolDefinition } from '../services/ChatService.js';
import type { TraceSink } from '../tracing/TraceEvent.js';
import { stopForError } from './errors.js';
import { runToolLoop, type ToolLoopOptions } from './toolLoop.js';

export interface Validation {
  command: string;
  exitCode: number | null;
  passed: boolean;
  output: string;
}

export interface ReviewIssue {
  item: string;
  severity: 'blocking' | 'minor';
  problem: string;
  fix: string;
}

export interface ParsedReview {
  issues: ReviewIssue[];
  discarded: number;
}

export interface ReviewContext {
  previousBlocking: readonly ReviewIssue[] | undefined;
  answer: string;
}

export interface Reviewer {
  request: Omit<ChatRequest, 'messages' | 'tools' | 'toolChoice'>;
  buildMessages: (context: ReviewContext) => ChatMessage[];
  parse: (content: string) => ParsedReview | undefined;
  tools?: ReviewerTools;
}

export interface ReviewRecord {
  reviewer: string;
  attempt: number;
  valid: boolean;
  blocking: number;
  minor: number;
}

export interface ReviewLoopOptions {
  runId: string;
  service: Pick<ChatService, 'chatCompletion'>;
  executor: {
    request: Omit<ChatRequest, 'messages'>;
    messages: ChatMessage[];
    runTool: ToolLoopOptions['runTool'];
    maxIterationsPerAttempt: number;
    onStep?: ToolLoopOptions['onStep'];
  };
  validate: () => Validation | Promise<Validation>;
  reviewers: Reviewer[];
  maxAttempts: number;
  maxRunUsd: number;
  fixInstruction?: string;
  hasChanges?: () => boolean;
  finalFullReview?: boolean;
  trace?: TraceSink;
  log?: (line: string) => void;
}

export interface ReviewLoopResult {
  stop: Stop;
  stopReason: StopReason;
  attempts: number;
  totalUsd: number;
  iterations: number;
  lastValidation: Validation | undefined;
  openProblems: string[];
  minorIssues: ReviewIssue[];
  reviews: ReviewRecord[];
  lastAnswer: string;
}

export async function runReviewLoop(options: ReviewLoopOptions): Promise<ReviewLoopResult> {
  const { runId, service, executor, trace } = options;
  const log = options.log ?? (() => undefined);
  let messages = [...executor.messages];
  let added = [...executor.messages];
  let totalUsd = 0;
  let iterations = 0;
  let attempt = 0;
  let lastValidation: Validation | undefined;
  let openProblems: string[] = [];
  let minorIssues: ReviewIssue[] = [];
  const reviews: ReviewRecord[] = [];
  const lastBlocking = new Map<number, ReviewIssue[]>();
  let lastAnswer = '';

  trace?.write({
    type: 'run_start',
    runId,
    model: executor.request.model,
    maxIterations: executor.maxIterationsPerAttempt,
    maxAttempts: options.maxAttempts,
    messages: [],
  });

  const finish = (stop: Stop, content = stop.message): ReviewLoopResult => {
    if (stop.reason !== 'completed' && openProblems.length === 0) openProblems = [stop.message];
    const detail = stopDetail(stop);
    trace?.write({
      type: 'run_end',
      runId,
      iterations,
      totalUsd,
      content,
      stopReason: stop.reason,
      ...(detail === undefined ? {} : { stopDetail: detail }),
      attempts: attempt,
    });
    return {
      stop,
      stopReason: stop.reason,
      attempts: attempt,
      totalUsd,
      iterations,
      lastValidation,
      openProblems,
      minorIssues,
      reviews,
      lastAnswer,
    };
  };
  const runCap = (when: string): Stop => ({
    reason: 'budget',
    limit: 'usd',
    message: `Run cap of $${options.maxRunUsd} reached${when}.`,
  });
  const overBudget = () => totalUsd >= options.maxRunUsd;

  try {
    while (attempt < options.maxAttempts) {
      if (overBudget()) return finish(runCap(''));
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
        endAttemptAtLimit: true,
        iterationOffset: iterations,
        onStep: (step) => {
          iterations++;
          totalUsd += step.result.spend.usd;
          executor.onStep?.(step);
        },
        ...(trace === undefined ? {} : { trace }),
      });
      lastAnswer = loop.content;
      if (loop.hitLimit) {
        log(`  attempt ended: all ${executor.maxIterationsPerAttempt} model calls used; judging the work as it is`);
        messages = loop.messages;
      } else {
        messages = [...loop.messages, { role: 'assistant', content: loop.content }];
      }
      const limitNote = loop.hitLimit
        ? `You used all ${executor.maxIterationsPerAttempt} model calls of the last attempt. Finish in fewer steps.\n\n`
        : '';

      const startedAt = performance.now();
      lastValidation = await options.validate();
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
        added = [
          { role: 'user', content: limitNote + validationFeedback(lastValidation.output, options.fixInstruction) },
        ];
        messages = [...messages, ...added];
        continue;
      }
      log(`  check passed`);

      if (options.hasChanges?.() === false) {
        log('  no change yet: not reviewed');
        openProblems = ['No file was changed yet.'];
        added = [{ role: 'user', content: limitNote + NO_CHANGE_FEEDBACK }];
        messages = [...messages, ...added];
        continue;
      }

      const reviewPass = async (full: boolean): Promise<{ blocking: ReviewIssue[] } | { stop: ReviewLoopResult }> => {
        const passBlocking: ReviewIssue[] = [];
        minorIssues = [];
        for (const [index, reviewer] of options.reviewers.entries()) {
          if (overBudget()) return { stop: finish(runCap(' before the review')) };
          const previousBlocking = full ? undefined : lastBlocking.get(index);
          const review = await reviewOnce({
            runId,
            attempt,
            service,
            reviewer,
            messages: reviewer.buildMessages({ previousBlocking, answer: lastAnswer }),
            ...(trace === undefined ? {} : { trace }),
          });
          totalUsd += review.usd;
          reviews.push({
            reviewer: reviewer.request.model,
            attempt,
            valid: review.invalidReason === undefined,
            blocking: review.blocking.length,
            minor: review.minor.length,
          });
          if (review.invalidReason !== undefined) {
            log(`  ${reviewer.request.model}: ${review.invalidReason}`);
            openProblems = [review.invalidReason];
            return { stop: finish({ reason: 'error', message: `Invalid review: ${review.invalidReason}` }) };
          }
          log(
            `  ${full || previousBlocking === undefined ? 'full review' : 'follow-up review'} ${reviewer.request.model}: ${review.blocking.length} blocking, ${review.minor.length} minor${review.discarded === 0 ? '' : `, ${review.discarded} discarded (off format)`}`,
          );
          lastBlocking.set(index, review.blocking);
          passBlocking.push(...review.blocking);
          minorIssues.push(...review.minor);
        }
        return { blocking: passBlocking };
      };

      const onlyFullReviews = options.reviewers.every((_, index) => !lastBlocking.has(index));
      let pass = await reviewPass(false);
      if ('stop' in pass) return pass.stop;
      if (pass.blocking.length === 0 && options.finalFullReview === true && !onlyFullReviews) {
        log('  follow-up reviews are clean: final full review');
        pass = await reviewPass(true);
        if ('stop' in pass) return pass.stop;
      }
      const blocking = pass.blocking;
      if (blocking.length === 0) {
        openProblems = [];
        return finish({ reason: 'completed', message: 'Passed the checks and the review.' }, loop.content);
      }
      openProblems = blocking.map(formatIssue);
      added = [{ role: 'user', content: limitNote + reviewFeedback(blocking, options.fixInstruction) }];
      messages = [...messages, ...added];
    }
    return finish({
      reason: 'budget',
      limit: 'attempts',
      message: `No clean result after ${options.maxAttempts} attempts.`,
    });
  } catch (error) {
    const limit = stopForError(error);
    if (limit !== undefined) {
      openProblems = [limit.message];
      return finish(limit);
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
  invalidReason: string | undefined;
  blocking: ReviewIssue[];
  minor: ReviewIssue[];
  discarded: number;
  usd: number;
  finishReason: string;
  responseModel: string | undefined;
}

export interface ReviewerTools {
  definitions: ToolDefinition[];
  run: ToolLoopOptions['runTool'];
  maxIterations: number;
}

interface ReviewAnswer {
  content: string | null;
  finishReason: string;
  responseModel: string | undefined;
  usage: Usage;
  usd: number;
  tariff: string;
}

async function askReviewer(
  service: Pick<ChatService, 'chatCompletion'>,
  reviewer: Pick<Reviewer, 'request' | 'tools'>,
  messages: ChatMessage[],
): Promise<ReviewAnswer> {
  if (reviewer.tools === undefined) {
    const answer = await service.chatCompletion({ ...reviewer.request, messages });
    return {
      content: answer.content,
      finishReason: answer.finishReason,
      responseModel: answer.responseModel,
      usage: answer.spend.usage,
      usd: answer.spend.usd,
      tariff: answer.spend.tariff,
    };
  }
  const usage: Usage = { cacheHitInputTokens: 0, cacheMissInputTokens: 0, outputTokens: 0 };
  let finishReason = 'unknown';
  let responseModel: string | undefined;
  let tariff = 'flat';
  const { responseFormat: _jsonOnlyWithoutTools, ...request } = reviewer.request;
  const loop = await runToolLoop({
    service,
    request: { ...request, tools: reviewer.tools.definitions },
    messages,
    runTool: reviewer.tools.run,
    maxIterations: reviewer.tools.maxIterations,
    ownsRun: false,
    endAttemptAtLimit: true,
    onStep: ({ result }) => {
      usage.cacheHitInputTokens += result.spend.usage.cacheHitInputTokens;
      usage.cacheMissInputTokens += result.spend.usage.cacheMissInputTokens;
      usage.outputTokens += result.spend.usage.outputTokens;
      finishReason = result.finishReason;
      responseModel = result.responseModel ?? responseModel;
      tariff = result.spend.tariff;
    },
  });
  if (!loop.hitLimit) {
    return { content: loop.content, finishReason, responseModel, usage, usd: loop.totalUsd, tariff };
  }
  const final = await service.chatCompletion({
    ...reviewer.request,
    messages: [...loop.messages, { role: 'user', content: OUT_OF_CALLS_NOTE }],
  });
  usage.cacheHitInputTokens += final.spend.usage.cacheHitInputTokens;
  usage.cacheMissInputTokens += final.spend.usage.cacheMissInputTokens;
  usage.outputTokens += final.spend.usage.outputTokens;
  return {
    content: final.content,
    finishReason: final.content === null || final.content.trim() === '' ? 'tool_limit' : final.finishReason,
    responseModel: final.responseModel ?? responseModel,
    usage,
    usd: loop.totalUsd + final.spend.usd,
    tariff: final.spend.tariff,
  };
}

const OUT_OF_CALLS_NOTE =
  'You have no calls left to read the repository. Answer now, in the required JSON format, with what you have read so far.';

export async function reviewOnce(options: {
  runId: string;
  attempt: number;
  service: Pick<ChatService, 'chatCompletion'>;
  reviewer: Pick<Reviewer, 'request' | 'parse' | 'tools'>;
  messages: ChatMessage[];
  trace?: TraceSink;
}): Promise<ReviewOutcome> {
  const { reviewer, messages } = options;
  const startedAt = performance.now();
  const answer = await askReviewer(options.service, reviewer, messages);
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
    usage: answer.usage,
    usd: answer.usd,
    tariff: answer.tariff,
    durationMs: Math.round(performance.now() - startedAt),
  });
  const invalidReason =
    issues !== undefined
      ? undefined
      : answer.finishReason === 'length'
        ? `The reviewer used all ${reviewer.request.maxTokens} output tokens without a usable answer ` +
          '(finish_reason=length). Reasoning models count their thinking in that limit.'
        : answer.finishReason === 'tool_limit'
          ? `The reviewer used all ${reviewer.tools?.maxIterations ?? 0} of its calls reading the repository without answering.`
          : 'The reviewer did not answer in the expected format.';
  return {
    invalidReason,
    blocking,
    minor,
    discarded: parsed?.discarded ?? 0,
    usd: answer.usd,
    finishReason: answer.finishReason,
    responseModel: answer.responseModel,
  };
}

export function formatIssue(issue: ReviewIssue): string {
  return `[${issue.item}] ${issue.problem} Fix: ${issue.fix}`;
}

export const NO_CHANGE_FEEDBACK =
  'You have not changed any file yet. Make the change the task asks for, or call ask_human if it cannot be done within the rules.';

export const REWRITE_FILE_FIX = 'then write the whole file again with write_file';
export const EDIT_IN_PLACE_FIX =
  'then change only what they point at with edit_file: leave everything else exactly as it is and do not rewrite whole files';

export function validationFeedback(output: string, fix = REWRITE_FILE_FIX): string {
  return [`Your work did not pass the automatic check. Fix every problem below, ${fix}.`, output.trim()].join('\n\n');
}

export function reviewFeedback(blocking: readonly ReviewIssue[], fix = REWRITE_FILE_FIX): string {
  return [
    `A reviewer found these blocking problems. Fix them, ${fix}.`,
    blocking.map((issue) => `- ${formatIssue(issue)}`).join('\n'),
  ].join('\n\n');
}
