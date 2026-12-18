import type { LoopRule, Stop } from '../contract/stop.js';
import { BudgetExceededError } from '../guardrails/guard.js';

export class ToolLoopLimitError extends Error {
  override readonly name = 'ToolLoopLimitError';
}

export class TimeLimitError extends Error {
  override readonly name = 'TimeLimitError';
}

export class RunBudgetError extends Error {
  override readonly name = 'RunBudgetError';
}

export class HumanNeededError extends Error {
  override readonly name = 'HumanNeededError';
}

export class LoopDetectedError extends Error {
  override readonly name = 'LoopDetectedError';
  constructor(
    readonly rule: LoopRule,
    message: string,
  ) {
    super(message);
  }
}

export class ToolFailedError extends Error {
  override readonly name = 'ToolFailedError';
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
  }
}

export function stopForError(error: unknown): Stop | undefined {
  if (error instanceof BudgetExceededError) {
    const limit = error.scope === 'daily' || error.scope === 'monthly' ? 'usd' : 'tokens';
    return { reason: 'budget', limit, message: error.message };
  }
  if (error instanceof ToolLoopLimitError) return { reason: 'budget', limit: 'iterations', message: error.message };
  if (error instanceof TimeLimitError) return { reason: 'budget', limit: 'time', message: error.message };
  if (error instanceof RunBudgetError) return { reason: 'budget', limit: 'usd', message: error.message };
  if (error instanceof HumanNeededError) return { reason: 'needs_human', message: error.message };
  if (error instanceof LoopDetectedError) return { reason: 'loop', rule: error.rule, message: error.message };
  if (error instanceof ToolFailedError) return { reason: 'tool_error', tool: error.tool, message: error.message };
  return undefined;
}
