import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Command } from '../../src/app/contract/common.js';
import { integrate, type IntegrationRequest } from '../../src/app/integration/integrate.js';
import { gitIn, makeRepo, scratchDir } from './gitRepo.js';

const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

const requireFiles = (...files: string[]): Command => ({
  name: 'files',
  argv: ['node', '-e', `process.exit(${JSON.stringify(files)}.every((f) => require('fs').existsSync(f)) ? 0 : 1)`],
  timeoutMs: 20_000,
});

function setup() {
  const repo = makeRepo({ 'a.txt': 'a\n', 'shared.txt': 'one\n' });
  const main = gitIn(repo.dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const work = (name: string, files: Record<string, string>): string => {
    gitIn(repo.dir, 'switch', '--quiet', '-c', name, repo.commit);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo.dir, path), content);
    gitIn(repo.dir, 'add', '--all');
    gitIn(repo.dir, ...identity, 'commit', '--quiet', '-m', name);
    const commit = gitIn(repo.dir, 'rev-parse', 'HEAD');
    gitIn(repo.dir, 'switch', '--quiet', main);
    return commit;
  };
  const request = (runCommit: string, over: Partial<IntegrationRequest> = {}): IntegrationRequest => ({
    repoDir: repo.dir,
    branch: 'main-kovach',
    runCommit,
    baseCommit: repo.commit,
    taskId: 'task',
    runId: 'run-1',
    dir: join(scratchDir(), 'integration'),
    validation: [requireFiles('a.txt')],
    link: [],
    ...over,
  });
  return { repo, work, request, main };
}

describe('integrate', () => {
  it('creates the branch at a merge commit of the run when it does not exist yet', async () => {
    const { repo, work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    const req = request(run, { validation: [requireFiles('a.txt', 'b.txt')] });

    const outcome = await integrate(req);

    expect(outcome.status).toBe('merged');
    const tip = gitIn(repo.dir, 'rev-parse', 'main-kovach');
    expect(outcome.status === 'merged' && outcome.commit).toBe(tip);
    expect(gitIn(repo.dir, 'rev-parse', `${tip}^1`)).toBe(repo.commit);
    expect(gitIn(repo.dir, 'rev-parse', `${tip}^2`)).toBe(run);
    expect(gitIn(repo.dir, 'log', '-1', '--format=%s', tip)).toBe('Integrate task (run-1)');
    expect(existsSync(req.dir)).toBe(false);
  });

  it('keeps each task as its own commit and stacks the merges', async () => {
    const { repo, work, request } = setup();
    const first = work('kovach/one', { 'b.txt': 'b\n' });
    const second = work('kovach/two', { 'c.txt': 'c\n' });

    await integrate(request(first));
    const afterFirst = gitIn(repo.dir, 'rev-parse', 'main-kovach');
    const outcome = await integrate(request(second, { validation: [requireFiles('b.txt', 'c.txt')] }));

    expect(outcome.status).toBe('merged');
    expect(gitIn(repo.dir, 'rev-parse', 'main-kovach^1')).toBe(afterFirst);
    expect(gitIn(repo.dir, 'rev-list', '--merges', '--count', 'main-kovach')).toBe('2');
  });

  it('does not move the branch and lists the files when two tasks conflict', async () => {
    const { repo, work, request } = setup();
    const first = work('kovach/one', { 'shared.txt': 'from one\n' });
    const second = work('kovach/two', { 'shared.txt': 'from two\n' });
    await integrate(request(first));
    const tip = gitIn(repo.dir, 'rev-parse', 'main-kovach');

    const req = request(second);
    const outcome = await integrate(req);

    expect(outcome).toEqual({ status: 'conflict', files: ['shared.txt'] });
    expect(gitIn(repo.dir, 'rev-parse', 'main-kovach')).toBe(tip);
    expect(existsSync(req.dir)).toBe(false);
  });

  it('does not move the branch when a validation fails on the merge result', async () => {
    const { repo, work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    const req = request(run, { validation: [requireFiles('a.txt', 'missing.txt')] });

    const outcome = await integrate(req);

    expect(outcome.status === 'validation_failed' && outcome.failed).toBe('files');
    expect(gitIn(repo.dir, 'branch', '--list', 'main-kovach')).toBe('');
    expect(existsSync(req.dir)).toBe(false);
  });

  it('refuses a merge result whose checks changed files', async () => {
    const { repo, work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    const writes: Command = {
      name: 'writes',
      argv: ['node', '-e', "require('fs').writeFileSync('generated.txt', 'x')"],
      timeoutMs: 20_000,
    };

    const outcome = await integrate(request(run, { validation: [writes] }));

    expect(outcome.status === 'validation_failed' && outcome.failed).toBe('working-tree');
    expect(gitIn(repo.dir, 'branch', '--list', 'main-kovach')).toBe('');
  });

  it('does not touch a branch that is checked out in a folder', async () => {
    const { repo, work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    gitIn(repo.dir, 'switch', '--quiet', '-c', 'main-kovach');
    const tip = gitIn(repo.dir, 'rev-parse', 'main-kovach');

    const outcome = await integrate(request(run));

    expect(outcome.status).toBe('branch_checked_out');
    expect(gitIn(repo.dir, 'rev-parse', 'main-kovach')).toBe(tip);
  });

  it('says so when the run is already in the branch', async () => {
    const { work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    await integrate(request(run));

    const outcome = await integrate(request(run, { dir: join(scratchDir(), 'again') }));

    expect(outcome.status).toBe('already_integrated');
  });

  it('shares the linked folders with the validations', async () => {
    const { repo, work, request } = setup();
    const run = work('kovach/run-1', { 'b.txt': 'b\n' });
    mkdirSync(join(repo.dir, 'deps'));
    writeFileSync(join(repo.dir, 'deps', 'tool.txt'), 't');

    const outcome = await integrate(request(run, { link: ['deps'], validation: [requireFiles('deps/tool.txt')] }));

    expect(outcome.status).toBe('merged');
    expect(existsSync(join(repo.dir, 'deps', 'tool.txt'))).toBe(true);
  });
});
