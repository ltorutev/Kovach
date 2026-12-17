import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function gitIn(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export function makeRepo(files: Record<string, string | Buffer>): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kovach-target-'));
  gitIn(dir, 'init', '--quiet');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  gitIn(dir, 'add', '--all');
  gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base');
  return { dir, commit: gitIn(dir, 'rev-parse', 'HEAD') };
}

export function scratchDir(): string {
  return mkdtempSync(join(tmpdir(), 'kovach-run-'));
}
