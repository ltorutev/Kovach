import { z } from 'zod';
import { CommandSchema, ModelIdSchema, NonEmptySchema, RepoPathSchema } from './common.js';
import { StopSchema } from './stop.js';

export const CommandRunSchema = z.strictObject({
  name: CommandSchema.shape.name,
  attempt: z.int().min(1),
  exitCode: z.int().nullable(),
  passed: z.boolean(),
  durationMs: z.int().min(0),
  output: z.string(),
});
export type CommandRun = z.infer<typeof CommandRunSchema>;

export const ReviewRunSchema = z.strictObject({
  reviewer: ModelIdSchema,
  attempt: z.int().min(1),
  valid: z.boolean(),
  blocking: z.int().min(0),
  minor: z.int().min(0),
});
export type ReviewRun = z.infer<typeof ReviewRunSchema>;

const count = z.int().min(0);

export const AgentResultSchema = z
  .strictObject({
    taskId: NonEmptySchema,
    runId: NonEmptySchema,
    traceId: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    stop: StopSchema,
    summary: z.string(),
    assumptions: z.array(NonEmptySchema).default([]),
    assumptionsReported: z.boolean().default(false),
    changes: z.array(z.strictObject({ path: RepoPathSchema, change: z.enum(['added', 'modified', 'deleted']) })),
    commands: z.array(CommandRunSchema),
    reviews: z.array(ReviewRunSchema),
    openProblems: z.array(NonEmptySchema),
    usage: z.strictObject({ inputTokens: count, cacheHitInputTokens: count, outputTokens: count }),
    usd: z.number().min(0),
    attempts: count,
    iterations: count,
    durationMs: count,
    blockedWrites: count.default(0),
  })
  .refine((r) => r.stop.reason !== 'completed' || lastRunsPassed(r.commands), {
    message: 'a completed run needs every validation command to have passed in its last run',
    path: ['stop'],
  })
  .refine((r) => r.stop.reason !== 'completed' || r.openProblems.length === 0, {
    message: 'a completed run cannot leave open problems',
    path: ['openProblems'],
  });
export type AgentResult = z.infer<typeof AgentResultSchema>;

function lastRunsPassed(commands: CommandRun[]): boolean {
  if (commands.length === 0) return false;
  const last = new Map<string, CommandRun>();
  for (const run of commands) last.set(run.name, run);
  return [...last.values()].every((run) => run.passed);
}
