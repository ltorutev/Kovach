import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { hiddenMatcher, matchesAny } from './glob.js';
import { git, resolveCommit } from './git.js';

export interface WorkspaceOptions {
  repoDir: string;
  baseCommit: string;
  dir: string;
  branch: string;
  writable: readonly string[];
  protectedPaths?: readonly string[];
  hidden?: readonly string[];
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

  private blocked = 0;

  get blockedWrites(): number {
    return this.blocked;
  }

  noteBlockedWrite(): void {
    this.blocked++;
  }

  readonly isHidden = (rel: string): boolean => hiddenMatcher(this.options.hidden)(rel);

  describeWritable(): string {
    const protectedPaths = this.options.protectedPaths ?? [];
    const writable = this.options.writable.join(', ');
    return protectedPaths.length === 0 ? writable : `${writable} (except ${protectedPaths.join(', ')})`;
  }

  get writable(): readonly string[] {
    return this.options.writable;
  }

  isWritable(rel: string): boolean {
    return (
      matchesAny(rel, this.options.writable) &&
      !matchesAny(rel, this.options.protectedPaths ?? []) &&
      !this.isHidden(rel)
    );
  }

  discard(): string | undefined {
    this.stage();
    const diff = git(this.root, ['diff', '--cached', '--no-color', this.baseCommit]);
    if (diff.trim() === '') return undefined;
    git(this.root, ['reset', '--hard', '--quiet', this.baseCommit]);
    return diff;
  }

  commit(message: string): string | undefined {
    this.stage();
    const staged = git(this.root, ['diff', '--cached', '--name-only']).trim();
    if (staged === '') return undefined;
    git(this.root, [
      '-c',
      'user.name=Kovach',
      '-c',
      'user.email=kovach@ltorutev.bg',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '--quiet',
      '-m',
      message,
    ]);
    return git(this.root, ['rev-parse', 'HEAD']).trim();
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

  snapshot(): string {
    this.stage();
    return git(this.root, ['write-tree']).trim();
  }

  diffSince(tree: string): string {
    this.stage();
    return git(this.root, ['diff', '--cached', '--no-color', tree]);
  }

  editDiff(rel: string, before: Buffer, after: Buffer): string {
    const dir = mkdtempSync(join(tmpdir(), 'kovach-edit-'));
    try {
      writeFileSync(join(dir, 'before'), before);
      writeFileSync(join(dir, 'after'), after);
      const out = git(dir, ['diff', '--no-index', '--no-color', '-U3', '--', 'before', 'after'], { allowFail: true });
      return out
        .replace(/^diff --git a\/before b\/after$/m, `diff --git a/${rel} b/${rel}`)
        .replace(/^--- a\/before$/m, `--- a/${rel}`)
        .replace(/^\+\+\+ b\/after$/m, `+++ b/${rel}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  changesOutsideWritable(): string[] {
    return this.statusPaths().filter(
      (path) => !this.isWritable(path) && !this.options.link.some((l) => path === l || path === `${l}/`),
    );
  }
}
