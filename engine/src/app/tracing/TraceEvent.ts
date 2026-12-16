import type { ChatMessage, ToolCall } from '../services/DeepSeekService.js';
import type { Usage } from '../guardrails/pricing.js';

/**
 * What a run leaves behind, one event per line. Together they rebuild the whole conversation: the starting messages,
 * then every answer of the model and every tool result in order. Nothing here is a secret: the API key never reaches
 * these events, but the messages may hold project content, which is why traces are gitignored.
 */
export type TraceEvent =
  | { type: 'run_start'; runId: string; model: string; maxIterations: number; messages: ChatMessage[] }
  | {
      type: 'response';
      runId: string;
      iteration: number;
      /** Model asked for. */
      model: string;
      /** Model that answered, when the API says. */
      responseModel?: string;
      finishReason: string;
      content: string | null;
      toolCalls: ToolCall[];
      usage: Usage;
      usd: number;
      tariff: string;
      durationMs: number;
    }
  | {
      type: 'tool_result';
      runId: string;
      iteration: number;
      callId: string;
      name: string;
      arguments: string;
      result: string;
      durationMs: number;
    }
  | { type: 'run_end'; runId: string; iterations: number; totalUsd: number; content: string }
  | { type: 'run_error'; runId: string; iteration: number; error: string; message: string };

export interface TraceSink {
  write(event: TraceEvent): void;
}

/** A line as it is stored: the event plus its timestamp. */
export type TraceLine = TraceEvent & { ts: string };
