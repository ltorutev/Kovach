import type { ChatMessage, ChatRequest, ChatResult, DeepSeekService, ToolCall } from '../services/DeepSeekService.js';
import type { TraceSink } from '../tracing/TraceEvent.js';

export interface ToolLoopOptions {
  service: Pick<DeepSeekService, 'chatCompletion'>;
  /** Everything of the request except the messages: model, maxTokens, tools, runId... */
  request: Omit<ChatRequest, 'messages'>;
  messages: ChatMessage[];
  /** Runs one tool call and returns the text the model will read. Must not throw for the model's mistakes. */
  runTool: (call: ToolCall) => string;
  /** Hard stop. Each round trip costs money, so a model that never finishes must not loop forever. */
  maxIterations: number;
  /** Called after every model answer, for logging. */
  onStep?: (step: { iteration: number; result: ChatResult }) => void;
  /** Where to leave the trace of the run. Nothing is recorded when absent. */
  trace?: TraceSink;
}

export interface ToolLoopResult {
  /** The model's final text answer. */
  content: string;
  iterations: number;
  totalUsd: number;
  messages: ChatMessage[];
}

export class ToolLoopLimitError extends Error {
  override readonly name = 'ToolLoopLimitError';
}

/**
 * The basic agent loop: ask the model, run the tools it requests, give it the results, repeat until it answers with
 * text. Budget checks live in the service (every call goes through the guard), so a loop cannot get around them.
 */
export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const messages = [...options.messages];
  const runId = options.request.runId ?? 'no-run-id';
  const trace = options.trace;
  let totalUsd = 0;
  let iteration = 0;

  trace?.write({
    type: 'run_start',
    runId,
    model: options.request.model,
    maxIterations: options.maxIterations,
    messages: [...messages],
  });

  try {
    for (iteration = 1; iteration <= options.maxIterations; iteration++) {
      const startedAt = performance.now();
      const result = await options.service.chatCompletion({ ...options.request, messages });
      totalUsd += result.spend.usd;
      trace?.write({
        type: 'response',
        runId,
        iteration,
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
        trace?.write({ type: 'run_end', runId, iterations: iteration, totalUsd, content });
        return { content, iterations: iteration, totalUsd, messages };
      }

      messages.push({ role: 'assistant', content: result.content, toolCalls: result.toolCalls });
      for (const call of result.toolCalls) {
        const toolStartedAt = performance.now();
        const output = options.runTool(call);
        trace?.write({
          type: 'tool_result',
          runId,
          iteration,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
          result: output,
          durationMs: Math.round(performance.now() - toolStartedAt),
        });
        messages.push({ role: 'tool', content: output, toolCallId: call.id });
      }
    }

    throw new ToolLoopLimitError(`The model did not finish within ${options.maxIterations} iterations.`);
  } catch (error) {
    trace?.write({
      type: 'run_error',
      runId,
      iteration: Math.min(iteration, options.maxIterations),
      error: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
