import { z } from 'zod';
import {
  CommandSchema,
  IntegrationBranchSchema,
  ModelIdSchema,
  NonEmptySchema,
  RepoGlobSchema,
  RepoPathSchema,
} from './common.js';
import { ToolNameSchema } from './tools.js';

export const LimitsSchema = z.strictObject({
  maxRunUsd: z.number().positive().max(10),
  maxAttempts: z.int().min(1).max(10),
  maxIterationsPerAttempt: z.int().min(1).max(100),
  maxReviewerIterations: z.int().min(1).max(20),
  maxOutputTokensPerCall: z.int().min(256).max(64_000),
  maxRunMs: z
    .int()
    .min(10_000)
    .max(4 * 60 * 60 * 1000),
  loop: z.strictObject({
    sameCall: z.int().min(2),
    sameError: z.int().min(2),
    noProgress: z.int().min(1),
  }),
});
export type Limits = z.infer<typeof LimitsSchema>;

export const AgentTaskObjectSchema = z.strictObject({
  id: NonEmptySchema,
  projectId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be kebab-case'),
  goal: NonEmptySchema,
  acceptanceCriteria: z.array(NonEmptySchema).min(1),
  repo: z.strictObject({
    path: NonEmptySchema,
    baseCommit: z.string().regex(/^[0-9a-f]{7,40}$/, 'must be a git commit hash'),
  }),
  tools: z
    .array(ToolNameSchema)
    .min(1)
    .refine((tools) => new Set(tools).size === tools.length, 'must not repeat a tool'),
  models: z.strictObject({ executor: ModelIdSchema, reviewers: z.array(ModelIdSchema).min(1) }),
  limits: LimitsSchema,
  workspace: z.strictObject({
    writable: z.array(RepoGlobSchema).min(1),
    protected: z.array(RepoGlobSchema).default([]),
    hidden: z.array(RepoGlobSchema).default([]),
    link: z.array(RepoPathSchema),
  }),
  validation: z.array(CommandSchema).min(1),
  maxAddedLines: z.int().min(1).optional(),
  review: z.strictObject({ guide: NonEmptySchema }),
  integration: z.strictObject({ branch: IntegrationBranchSchema }).optional(),
  instructions: z.string(),
});

export const AgentTaskSchema = AgentTaskObjectSchema.refine(
  (task) => new Set(task.validation.map((c) => c.name)).size === task.validation.length,
  {
    message: 'validation command names must be unique',
    path: ['validation'],
  },
);
export type AgentTask = z.infer<typeof AgentTaskSchema>;
