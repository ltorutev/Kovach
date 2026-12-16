import type { ChatMessage, ToolCall } from '../services/DeepSeekService.js';
import type { Usage } from '../guardrails/pricing.js';

/**
 * What a run leaves behind, one event per line. Together they rebuild the whole conversation: the starting messages,
 * then every answer of the model and every tool result in order. Nothing here is a secret: the API key never reaches
 * these events, but the messages may hold project content, which is why traces are gitignored.
 */
/** Why a run ended without an error. `needs_human`: the attempts ran out with problems left; `budget`: a spending cap. */
export type StopReason = 'completed' | 'needs_human' | 'budget';

export type TraceEvent =
  | {
      type: 'run_start';
      runId: string;
      model: string;
      maxIterations: number;
      /** Only for runs with attempts (reviewLoop): the cap on attempts. */
      maxAttempts?: number;
      messages: ChatMessage[];
    }
  /** A new attempt of the executor. `messages` are the ones added to its conversation now (task or feedback). */
  | { type: 'attempt_start'; runId: string; attempt: number; messages: ChatMessage[] }
  /** A deterministic check run by our code (e.g. the target repo's catalog:check). */
  | {
      type: 'validation';
      runId: string;
      attempt: number;
      command: string;
      /** null when the process could not start or was killed. */
      exitCode: number | null;
      passed: boolean;
      output: string;
      durationMs: number;
    }
  /** The reviewer model's verdict on the executor's work. */
  | {
      type: 'review';
      runId: string;
      attempt: number;
      model: string;
      responseModel?: string;
      messages: ChatMessage[];
      content: string | null;
      finishReason: string;
      /** False when the answer did not follow the review format. */
      valid: boolean;
      blockingIssues: number;
      minorIssues: number;
      /** Items dropped for not following the issue format. */
      discardedIssues: number;
      usage: Usage;
      usd: number;
      tariff: string;
      durationMs: number;
    }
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
  | {
      type: 'run_end';
      runId: string;
      iterations: number;
      totalUsd: number;
      content: string;
      /** Defaults to `completed`. */
      stopReason?: StopReason;
      attempts?: number;
    }
  | { type: 'run_error'; runId: string; iteration: number; error: string; message: string };

export interface TraceSink {
  write(event: TraceEvent): void;
}

/** A line as it is stored: the event plus its timestamp. */
export type TraceLine = TraceEvent & { ts: string };
