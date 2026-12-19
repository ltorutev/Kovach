import { existsSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Command } from '../contract/common.js';
import { Validations, type ValidationRun } from '../tools/workspace/RunValidation.js';
import { git, GitError, resolveCommit } from '../workspace/git.js';

export interface IntegrationRequest {
  repoDir: string;
  branch: string;
  runCommit: string;
  baseCommit: string;
  taskId: string;
  runId: string;
  dir: string;
  validation: readonly Command[];
  link: readonly string[];
}

export type IntegrationOutcome =
  | { status: 'merged'; commit: string; previousTip: string | undefined; runs: ValidationRun[] }
  | { status: 'already_integrated'; tip: string }
  | { status: 'conflict'; files: string[] }
  | { status: 'validation_failed'; failed: string; output: string; runs: ValidationRun[] }
  | { status: 'branch_checked_out'; where: string }
  | { status: 'branch_moved' };

const IDENTITY = ['-c', 'user.name=Kovach', '-c', 'user.email=kovach@ltorutev.bg', '-c', 'commit.gpgsign=false'];
const NO_COMMIT = '0000000000000000000000000000000000000000';

export async function integrate(request: IntegrationRequest): Promise<IntegrationOutcome> {
  const ref = `refs/heads/${request.branch}`;
  const checkedOutAt = worktreeHolding(request.repoDir, ref);
  if (checkedOutAt !== undefined) return { status: 'branch_checked_out', where: checkedOutAt };

  const previousTip = tipOf(request.repoDir, ref);
  const start = previousTip ?? resolveCommit(request.repoDir, request.baseCommit);
  if (isAncestor(request.repoDir, request.runCommit, start)) return { status: 'already_integrated', tip: start };

  const dir = resolve(request.dir);
  if (existsSync(dir)) throw new Error(`The integration folder already exists: ${dir}`);
  mkdirSync(dirname(dir), { recursive: true });
  git(request.repoDir, ['worktree', 'add', '--quiet', '--detach', dir, start]);
  try {
    linkShared(request, dir);
    const merged = mergeInto(dir, request);
    if (merged.status === 'conflict') return merged;

    const runs = await new Validations(dir, request.validation).runAll();
    const failed = runs.find((run) => !run.passed);
    if (failed !== undefined || runs.length < request.validation.length) {
      const last = failed ?? runs.at(-1);
      return { status: 'validation_failed', failed: last?.name ?? 'unknown', output: last?.output ?? '', runs };
    }
    const touched = changedByChecks(dir, request.link);
    if (touched.length > 0) {
      return {
        status: 'validation_failed',
        failed: 'working-tree',
        output: `The checks changed files of the merge result: ${touched.join(', ')}`,
        runs,
      };
    }

    const commit = git(dir, ['rev-parse', 'HEAD']).trim();
    return advance(request.repoDir, ref, commit, previousTip)
      ? { status: 'merged', commit, previousTip, runs }
      : { status: 'branch_moved' };
  } finally {
    removeWorktree(request.repoDir, dir, request.link);
  }
}

function mergeInto(
  dir: string,
  request: IntegrationRequest,
): { status: 'merged' } | { status: 'conflict'; files: string[] } {
  const message = `Integrate ${request.taskId} (${request.runId})`;
  const output = git(dir, [...IDENTITY, 'merge', '--no-ff', '--no-edit', '-m', message, request.runCommit], {
    allowFail: true,
  });
  const unmerged = git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })
    .split('\n')
    .filter((line) => line.trim() !== '');
  if (unmerged.length > 0) {
    git(dir, ['merge', '--abort'], { allowFail: true });
    return { status: 'conflict', files: unmerged };
  }
  if (gitSucceeds(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
    git(dir, ['merge', '--abort'], { allowFail: true });
    throw new GitError(`git merge stopped without conflicts: ${output.trim()}`);
  }
  return { status: 'merged' };
}

function advance(repoDir: string, ref: string, commit: string, previousTip: string | undefined): boolean {
  return gitSucceeds(repoDir, ['update-ref', '-m', 'Kovach integration', ref, commit, previousTip ?? NO_COMMIT]);
}

function tipOf(repoDir: string, ref: string): string | undefined {
  const tip = git(repoDir, ['rev-parse', '--verify', '--quiet', ref], { allowFail: true }).trim();
  return tip === '' ? undefined : tip;
}

function isAncestor(repoDir: string, ancestor: string, descendant: string): boolean {
  return gitSucceeds(repoDir, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

function gitSucceeds(cwd: string, args: string[]): boolean {
  try {
    git(cwd, args);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

function worktreeHolding(repoDir: string, ref: string): string | undefined {
  for (const entry of git(repoDir, ['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/)) {
    const lines = entry.split(/\r?\n/);
    if (lines.includes(`branch ${ref}`)) return lines.find((line) => line.startsWith('worktree '))?.slice(9);
  }
  return undefined;
}

function linkShared(request: IntegrationRequest, dir: string): void {
  for (const path of request.link) {
    const target = join(resolve(request.repoDir), ...path.split('/'));
    if (!existsSync(target)) continue;
    const linkPath = join(dir, ...path.split('/'));
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath, 'junction');
  }
}

function changedByChecks(dir: string, link: readonly string[]): string[] {
  return git(dir, ['status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '-z'])
    .split('\0')
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3))
    .filter((path) => !link.some((l) => path === l || path.startsWith(`${l}/`)));
}

function unlinkShared(link: readonly string[], dir: string): void {
  for (const path of link) {
    try {
      rmdirSync(join(dir, ...path.split('/')));
    } catch {
      continue;
    }
  }
}

function removeWorktree(repoDir: string, dir: string, link: readonly string[]): void {
  unlinkShared(link, dir);
  git(repoDir, ['worktree', 'remove', '--force', dir], { allowFail: true });
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  git(repoDir, ['worktree', 'prune'], { allowFail: true });
}
