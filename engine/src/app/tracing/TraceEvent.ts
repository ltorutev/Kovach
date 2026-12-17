import type { ChatMessage, ToolCall } from '../services/ChatService.js';
import type { StopReason } from '../contract/stop.js';
import type { Usage } from '../guardrails/pricing.js';

export type { StopReason };

export type TraceEvent =
  | {
      type: 'run_start';
      runId: string;
      model: string;
      maxIterations: number;

      maxAttempts?: number;
      messages: ChatMessage[];
    }
  | { type: 'attempt_start'; runId: string; attempt: number; messages: ChatMessage[] }
  | {
      type: 'validation';
      runId: string;
      attempt: number;
      command: string;

      exitCode: number | null;
      passed: boolean;
      output: string;
      durationMs: number;
    }
  | {
      type: 'review';
      runId: string;
      attempt: number;
      model: string;
      responseModel?: string;
      messages: ChatMessage[];
      content: string | null;
      finishReason: string;

      valid: boolean;
      blockingIssues: number;
      minorIssues: number;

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

      model: string;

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

      stopReason?: StopReason;

      stopDetail?: string;
      attempts?: number;
    }
  | { type: 'run_error'; runId: string; iteration: number; error: string; message: string };

export interface TraceSink {
  write(event: TraceEvent): void;
}

export type TraceLine = TraceEvent & { ts: string };
