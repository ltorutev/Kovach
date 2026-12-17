import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { matchesAny } from './glob.js';
import { git, resolveCommit } from './git.js';

export interface WorkspaceOptions {
  repoDir: string;
  baseCommit: string;

  dir: string;

  branch: string;

  writable: readonly string[];

  link: readonly string[];
}

export interface Change {
  path: string;
  change: 'added' | 'modified' | 'deleted';
}

export class Workspace {
  readonly root: string;
  readonly baseCommit: string;

  private constructor(
    private readonly options: WorkspaceOptions,
    baseCommit: string,
  ) {
    this.root = resolve(options.dir);
    this.baseCommit = baseCommit;
  }

  static create(options: WorkspaceOptions): Workspace {
    const base = resolveCommit(options.repoDir, options.baseCommit);
    if (existsSync(options.dir)) throw new Error(`The workspace folder already exists: ${options.dir}`);
    mkdirSync(dirname(resolve(options.dir)), { recursive: true });
    git(options.repoDir, ['worktree', 'add', '--quiet', '-b', options.branch, resolve(options.dir), base]);
    const workspace = new Workspace(options, base);
    for (const path of options.link) {
      const target = join(resolve(options.repoDir), ...path.split('/'));
      if (!existsSync(target)) continue;
      const linkPath = join(workspace.root, ...path.split('/'));
      mkdirSync(dirname(linkPath), { recursive: true });

      symlinkSync(target, linkPath, 'junction');
    }
    return workspace;
  }

  get writable(): readonly string[] {
    return this.options.writable;
  }

  isWritable(rel: string): boolean {
    return matchesAny(rel, this.options.writable);
  }

  private stage(): void {
    const paths = this.statusPaths().filter((path) => this.isWritable(path));
    if (paths.length > 0) git(this.root, ['add', '--all', '--', ...paths]);
  }

  private statusPaths(): string[] {
    return git(this.root, ['status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '-z'])
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
  }

  changes(): Change[] {
    this.stage();
    const out = git(this.root, ['diff', '--cached', '--name-status', '--no-renames', this.baseCommit]);
    return out
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [status, path] = line.split('\t');
        const change = status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified';
        return { path: path ?? '', change };
      });
  }

  diff(): string {
    this.stage();
    return git(this.root, ['diff', '--cached', '--no-color', this.baseCommit]);
  }

  fileDiff(rel: string): string {
    git(this.root, ['add', '--intent-to-add', '--', rel], { allowFail: true });
    return git(this.root, ['diff', '--no-color', this.baseCommit, '--', rel]);
  }

  changesOutsideWritable(): string[] {
    return this.statusPaths().filter(
      (path) => !this.isWritable(path) && !this.options.link.some((l) => path === l || path === `${l}/`),
    );
  }
}
