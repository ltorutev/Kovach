import type { ChatMessage, ChatRequest, ChatResult, ChatService, ToolCall } from '../services/ChatService.js';
import { stopDetail } from '../contract/stop.js';
import { renderToolResult, type ToolResult } from '../contract/tools.js';
import type { TraceSink } from '../tracing/TraceEvent.js';
import { stopForError, ToolLoopLimitError } from './errors.js';

export { ToolLoopLimitError };

export interface ToolLoopOptions {
  service: Pick<ChatService, 'chatCompletion'>;
  request: Omit<ChatRequest, 'messages'>;
  messages: ChatMessage[];
  runTool: (call: ToolCall) => ToolResult | string | Promise<ToolResult | string>;
  maxIterations: number;
  onStep?: (step: { iteration: number; result: ChatResult }) => void;
  trace?: TraceSink;
  ownsRun?: boolean;
  iterationOffset?: number;
  endAttemptAtLimit?: boolean;
}

export interface ToolLoopResult {
  content: string;
  hitLimit: boolean;
  iterations: number;
  totalUsd: number;
  messages: ChatMessage[];
}

export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const messages = [...options.messages];
  const runId = options.request.runId ?? 'no-run-id';
  const trace = options.trace;
  const ownsRun = options.ownsRun ?? true;
  const offset = options.iterationOffset ?? 0;
  let totalUsd = 0;
  let iteration = 0;

  if (ownsRun) {
    trace?.write({
      type: 'run_start',
      runId,
      model: options.request.model,
      maxIterations: options.maxIterations,
      messages: [...messages],
    });
  }

  try {
    for (iteration = 1; iteration <= options.maxIterations; iteration++) {
      const startedAt = performance.now();
      const result = await options.service.chatCompletion({ ...options.request, messages });
      totalUsd += result.spend.usd;
      trace?.write({
        type: 'response',
        runId,
        iteration: offset + iteration,
        model: options.request.model,
        ...(result.responseModel === undefined ? {} : { responseModel: result.responseModel }),
        finishReason: result.finishReason,
        content: result.content,
        toolCalls: result.toolCalls,
        usage: result.spend.usage,
        usd: result.spend.usd,
        tariff: result.spend.tariff,
        durationMs: Math.round(performance.now() - startedAt),
      });
      options.onStep?.({ iteration, result });

      if (result.toolCalls.length === 0) {
        const content = result.content ?? '';
        if (ownsRun) trace?.write({ type: 'run_end', runId, iterations: iteration, totalUsd, content });
        return { content, hitLimit: false, iterations: iteration, totalUsd, messages };
      }

      messages.push({ role: 'assistant', content: result.content, toolCalls: result.toolCalls });
      for (const call of result.toolCalls) {
        const toolStartedAt = performance.now();
        const answer = await options.runTool(call);
        const output = typeof answer === 'string' ? answer : renderToolResult(answer);
        trace?.write({
          type: 'tool_result',
          runId,
          iteration: offset + iteration,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
          result: output,
          durationMs: Math.round(performance.now() - toolStartedAt),
        });
        messages.push({ role: 'tool', content: output, toolCallId: call.id });
      }
    }

    if (options.endAttemptAtLimit === true) {
      return { content: '', hitLimit: true, iterations: options.maxIterations, totalUsd, messages };
    }
    throw new ToolLoopLimitError(`The model did not finish within ${options.maxIterations} iterations.`);
  } catch (error) {
    const limit = ownsRun ? stopForError(error) : undefined;
    if (limit !== undefined) {
      const detail = stopDetail(limit);
      trace?.write({
        type: 'run_end',
        runId,
        iterations: Math.min(iteration, options.maxIterations),
        totalUsd,
        content: limit.message,
        stopReason: limit.reason,
        ...(detail === undefined ? {} : { stopDetail: detail }),
      });
    } else if (ownsRun) {
      trace?.write({
        type: 'run_error',
        runId,
        iteration: Math.min(iteration, options.maxIterations),
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
}
