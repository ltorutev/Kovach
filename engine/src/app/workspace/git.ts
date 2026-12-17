import { spawnSync } from 'node:child_process';

export class GitError extends Error {
  override readonly name = 'GitError';
}

export function git(cwd: string, args: string[], options: { input?: string; allowFail?: boolean } = {}): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (result.error !== undefined) throw new GitError(`Could not run git: ${result.error.message}`);
  if (result.status !== 0 && options.allowFail !== true) {
    throw new GitError(`git ${args[0] ?? ''} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

export function resolveCommit(repoDir: string, commit: string): string {
  return git(repoDir, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]).trim();
}
