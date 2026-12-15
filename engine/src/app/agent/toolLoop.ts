import type { ChatMessage, ChatRequest, ChatResult, DeepSeekService, ToolCall } from '../services/DeepSeekService.js';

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
  let totalUsd = 0;

  for (let iteration = 1; iteration <= options.maxIterations; iteration++) {
    const result = await options.service.chatCompletion({ ...options.request, messages });
    totalUsd += result.spend.usd;
    options.onStep?.({ iteration, result });

    if (result.toolCalls.length === 0) {
      return { content: result.content ?? '', iterations: iteration, totalUsd, messages };
    }

    messages.push({ role: 'assistant', content: result.content, toolCalls: result.toolCalls });
    for (const call of result.toolCalls) {
      messages.push({ role: 'tool', content: options.runTool(call), toolCallId: call.id });
    }
  }

  throw new ToolLoopLimitError(`The model did not finish within ${options.maxIterations} iterations.`);
}
