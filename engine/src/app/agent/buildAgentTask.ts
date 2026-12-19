import { z } from 'zod';
import { AgentTaskObjectSchema, AgentTaskSchema, type AgentTask } from '../contract/agentTask.js';
import { NonEmptySchema } from '../contract/common.js';
import { loadRepoInstructions } from '../contract/repoConfig.js';
import { resolveCommit } from '../workspace/git.js';

export const TaskSpecSchema = AgentTaskObjectSchema.omit({
  workspace: true,
  validation: true,
  review: true,
  integration: true,
  instructions: true,
}).extend({
  repo: z.strictObject({
    path: NonEmptySchema,
    baseCommit: z.string().optional(),
  }),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export function buildAgentTask(spec: TaskSpec): AgentTask {
  const baseCommit = resolveCommit(spec.repo.path, spec.repo.baseCommit ?? 'HEAD');
  const repo = loadRepoInstructions(spec.repo.path, baseCommit);
  return AgentTaskSchema.parse({
    ...spec,
    repo: { path: spec.repo.path, baseCommit },
    workspace: { writable: repo.writable, protected: repo.protectedPaths, hidden: repo.hidden, link: repo.link },
    validation: repo.validation,
    review: { guide: repo.review.guide },
    ...(repo.integration === undefined ? {} : { integration: repo.integration }),
    instructions: repo.instructions,
  });
}
