import { z } from 'zod';
import { PRICE_TABLE, type ModelId } from '../guardrails/pricing.js';

export const NonEmptySchema = z.string().trim().min(1);

export const ModelIdSchema = z.enum(Object.keys(PRICE_TABLE.models) as [ModelId, ...ModelId[]]);

export const RepoPathSchema = NonEmptySchema.refine(
  (path) =>
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !/^[a-zA-Z]:/.test(path) &&
    !path.split('/').includes('..'),
  { message: 'must be a path relative to the repo, with forward slashes and no ".."' },
);

export const RepoGlobSchema = NonEmptySchema.refine(
  (glob) => !glob.startsWith('/') && !glob.includes('\\') && !glob.split('/').includes('..'),
  { message: 'must be a glob relative to the repo, with forward slashes and no ".."' },
);

const PROTECTED_BRANCHES = ['main', 'master', 'develop', 'trunk'];

export const IntegrationBranchSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'must be a plain branch name')
  .refine((branch) => !branch.includes('..') && !branch.endsWith('/') && !branch.endsWith('.lock'), {
    message: 'is not a valid branch name',
  })
  .refine((branch) => !PROTECTED_BRANCHES.includes(branch.toLowerCase()) && !/^(release|hotfix)\//.test(branch), {
    message: 'Kovach never moves main, master, develop, trunk, release/* or hotfix/*',
  });

export const CommandSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be kebab-case'),
  argv: z
    .array(NonEmptySchema)
    .min(2)
    .refine(
      (argv) => argv[0] === 'node',
      'argv[0] must be "node": scripts run with node, never through npm or a shell',
    ),
  cwd: RepoPathSchema.optional(),
  timeoutMs: z.int().min(1_000).max(600_000),
});
export type Command = z.infer<typeof CommandSchema>;
