import { z } from 'zod';
import { git, GitError } from '../workspace/git.js';
import { CommandSchema, IntegrationBranchSchema, RepoGlobSchema, RepoPathSchema } from './common.js';

export const AGENTS_FILE = 'AGENTS.md';

const BLOCK = /^```json[ \t]+kovach[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

export const RepoConfigSchema = z.strictObject({
  version: z.literal(1),
  writable: z.array(RepoGlobSchema).min(1),
  protected: z.array(RepoGlobSchema).default([]),
  hidden: z.array(RepoGlobSchema).default([]),
  workspace: z
    .strictObject({
      link: z.array(RepoPathSchema).default([]),
    })
    .default({ link: [] }),
  validation: z
    .array(CommandSchema.extend({ timeoutMs: CommandSchema.shape.timeoutMs.default(120_000) }))
    .min(1)
    .refine((commands) => new Set(commands.map((c) => c.name)).size === commands.length, 'names must be unique'),
  review: z.strictObject({
    guide: RepoPathSchema.refine((path) => path.endsWith('.md'), 'must be a Markdown file'),
  }),
  integration: z.strictObject({ branch: IntegrationBranchSchema }).optional(),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export interface RepoInstructions {
  writable: string[];
  protectedPaths: string[];
  hidden: string[];
  link: string[];
  validation: RepoConfig['validation'];
  review: { guidePath: string; guide: string };
  integration?: { branch: string };
  instructions: string;
}

export class RepoConfigError extends Error {
  override readonly name = 'RepoConfigError';
}

export function parseAgentsMd(text: string): { config: RepoConfig; instructions: string } {
  const blocks = [...text.matchAll(BLOCK)];
  if (blocks.length !== 1) {
    throw new RepoConfigError(`${AGENTS_FILE} must have exactly one \`\`\`json kovach block; found ${blocks.length}.`);
  }
  const [block] = blocks;
  let raw: unknown;
  try {
    raw = JSON.parse(block?.[1] ?? '');
  } catch (error) {
    throw new RepoConfigError(`The kovach block of ${AGENTS_FILE} is not valid JSON (${String(error)}).`);
  }
  const parsed = RepoConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RepoConfigError(`The kovach block of ${AGENTS_FILE} is not valid:\n${z.prettifyError(parsed.error)}`);
  }
  const instructions = text
    .replace(block?.[0] ?? '', '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { config: parsed.data, instructions };
}

// Read from the base commit, never from the workspace: the agent edits the workspace and could rewrite its own checks.
export function loadRepoInstructions(repoDir: string, commit: string): RepoInstructions {
  const { config, instructions } = parseAgentsMd(showFile(repoDir, commit, AGENTS_FILE));
  const guide = showFile(repoDir, commit, config.review.guide).trim();
  if (guide === '') throw new RepoConfigError(`The review guide ${config.review.guide} is empty.`);
  return {
    writable: config.writable,
    protectedPaths: config.protected,
    hidden: config.hidden,
    link: config.workspace.link,
    validation: config.validation,
    review: { guidePath: config.review.guide, guide },
    ...(config.integration === undefined ? {} : { integration: config.integration }),
    instructions,
  };
}

function showFile(repoDir: string, commit: string, path: string): string {
  let entry: string;
  try {
    entry = git(repoDir, ['ls-tree', commit, '--', path]).trim();
  } catch (error) {
    throw new RepoConfigError(error instanceof GitError ? error.message : String(error));
  }
  if (entry === '') throw new RepoConfigError(`${path} does not exist in commit ${commit}.`);
  if (!entry.startsWith('100644 ') && !entry.startsWith('100755 ')) {
    throw new RepoConfigError(`${path} in commit ${commit} is not a regular file (a link or a folder).`);
  }
  return git(repoDir, ['show', `${commit}:${path}`]);
}
