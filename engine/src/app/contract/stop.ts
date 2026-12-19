import { z } from 'zod';

export const STOP_REASONS = ['completed', 'needs_human', 'budget', 'loop', 'tool_error', 'error'] as const;
export const StopReasonSchema = z.enum(STOP_REASONS);
export type StopReason = z.infer<typeof StopReasonSchema>;

export const BudgetLimitSchema = z.enum(['usd', 'tokens', 'iterations', 'time', 'attempts']);
export type BudgetLimit = z.infer<typeof BudgetLimitSchema>;

export const LoopRuleSchema = z.enum(['same_call', 'same_error', 'no_progress']);
export type LoopRule = z.infer<typeof LoopRuleSchema>;

const message = z.string().trim().min(1);

export const StopSchema = z.discriminatedUnion('reason', [
  z.strictObject({ reason: z.literal('completed'), message }),
  z.strictObject({ reason: z.literal('needs_human'), message }),
  z.strictObject({ reason: z.literal('budget'), limit: BudgetLimitSchema, message }),
  z.strictObject({ reason: z.literal('loop'), rule: LoopRuleSchema, message }),
  z.strictObject({ reason: z.literal('tool_error'), tool: z.string().trim().min(1), message }),
  z.strictObject({ reason: z.literal('error'), message }),
]);
export type Stop = z.infer<typeof StopSchema>;

export function stopDetail(stop: Stop): string | undefined {
  switch (stop.reason) {
    case 'budget':
      return stop.limit;
    case 'loop':
      return stop.rule;
    case 'tool_error':
      return stop.tool;
    case 'completed':
    case 'needs_human':
    case 'error':
      return undefined;
  }
}
