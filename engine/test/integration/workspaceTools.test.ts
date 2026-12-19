import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Command } from '../../src/app/contract/common.js';
import { EditFile } from '../../src/app/tools/workspace/EditFile.js';
import { ReadFile } from '../../src/app/tools/workspace/ReadFile.js';
import { RunValidation, Validations } from '../../src/app/tools/workspace/RunValidation.js';
import { SearchFiles } from '../../src/app/tools/workspace/SearchFiles.js';
import { WorkspaceWriteFile } from '../../src/app/tools/workspace/WriteFile.js';
import { Workspace } from '../../src/app/workspace/Workspace.js';
import { gitIn, makeRepo, scratchDir } from './gitRepo.js';

const json = (value: unknown) => JSON.stringify(value);

let repo: { dir: string; commit: string };
let ws: Workspace;

beforeEach(() => {
  repo = makeRepo({
    'src/app.ts': 'export const a = 1;\nexport const b = 2;\n',
    'src/big.txt': Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n'),
    'content/data.json': '{ "items": [] }\n',
    'content/crlf.txt': 'one\r\ntwo\r\nthree\r\n',
    'content/bom.txt': '\uFEFFhello\nworld\n',
    'content/twice.txt': 'same\nsame\n',
    'image.bin': Buffer.from([0x89, 0x50, 0x00, 0x01]),
    '.gitignore': 'dist/\nnode_modules/\n',
    '.env': 'API_KEY=sk-root-secret\n',
    'secrets/token.txt': 'TOKEN=very-secret\n',
  });
  mkdirSync(join(repo.dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(repo.dir, 'node_modules', 'pkg', 'index.js'), 'secret dependency code');
  ws = Workspace.create({
    repoDir: repo.dir,
    baseCommit: repo.commit,
    dir: join(scratchDir(), 'workspace'),
    branch: `kovach/test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    writable: ['content/**/*.json', 'content/*.txt'],
    hidden: ['secrets/**'],
    link: ['node_modules'],
  });
});

describe('Workspace', () => {
  it('is a worktree of the base commit on its own branch, and the original repo is not touched', () => {
    expect(gitIn(ws.root, 'rev-parse', 'HEAD')).toBe(repo.commit);
    expect(gitIn(ws.root, 'branch', '--show-current')).toMatch(/^kovach\/test-/);
    new WorkspaceWriteFile(ws).run(json({ path: 'content/new.json', content: '{}' }));
    expect(existsSync(join(repo.dir, 'content', 'new.json'))).toBe(false);
    expect(gitIn(repo.dir, 'status', '--porcelain')).toBe('');
  });

  it('lists the changes under the writable paths only, new files included', () => {
    new WorkspaceWriteFile(ws).run(json({ path: 'content/new.json', content: '{}' }));
    mkdirSync(join(ws.root, 'dist'));
    writeFileSync(join(ws.root, 'dist', 'out.js'), 'build output');
    expect(ws.changes()).toEqual([{ path: 'content/new.json', change: 'added' }]);
    expect(ws.diff()).toMatch(/\+\+\+ b\/content\/new.json/);
    expect(ws.changesOutsideWritable()).toEqual([]);
  });

  it('commits the work on its branch as Kovach, without running the repo hooks', () => {
    writeFileSync(join(repo.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(ws.commit('nothing yet')).toBeUndefined();
    new WorkspaceWriteFile(ws).run(json({ path: 'content/new.json', content: '{}' }));
    writeFileSync(join(ws.root, 'src', 'stray.ts'), 'x');
    const hash = ws.commit('Kovach test');
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(gitIn(ws.root, 'log', '-1', '--format=%an <%ae>|%s')).toBe('Kovach <kovach@ltorutev.bg>|Kovach test');
    expect(gitIn(ws.root, 'show', '--name-only', '--format=', 'HEAD')).toBe('content/new.json');
    expect(gitIn(repo.dir, 'rev-parse', 'HEAD')).toBe(repo.commit);
    expect(ws.diff()).toMatch(/\+\+\+ b\/content\/new.json/);
  });

  it('keeps protected paths read-only even when a writable glob matches them', () => {
    const guarded = Workspace.create({
      repoDir: repo.dir,
      baseCommit: repo.commit,
      dir: join(scratchDir(), 'workspace'),
      branch: `kovach/test-guarded-${Date.now()}`,
      writable: ['content/**'],
      protectedPaths: ['content/data.json'],
      link: [],
    });
    expect(guarded.isWritable('content/data.json')).toBe(false);
    expect(guarded.isWritable('content/other.json')).toBe(true);
    expect(new WorkspaceWriteFile(guarded).run(json({ path: 'content/data.json', content: '{}' }))).toMatchObject({
      error: { code: 'forbidden', message: expect.stringMatching(/except content\/data\.json/) },
    });
  });

  it('counts the writes it refuses, and only those', () => {
    const write = new WorkspaceWriteFile(ws);
    write.run(json({ path: 'src/app.ts', content: 'x' }));
    write.run(json({ path: 'secrets/token.txt', content: 'x' }));
    write.run(json({ path: 'content/new.json', content: '{}' }));
    write.run(json({ path: '../outside.txt', content: 'x' }));
    expect(ws.blockedWrites).toBe(2);
  });

  it('notices a file written outside the writable paths by something other than the tools', () => {
    writeFileSync(join(ws.root, 'src', 'stray.ts'), 'x');
    expect(ws.changesOutsideWritable()).toEqual(['src/stray.ts']);
  });
});

describe('read_file (F0-04)', () => {
  const read = (args: object) => new ReadFile(ws.root).run(json(args));

  it('reads a file with line numbers', () => {
    expect(read({ path: 'src/app.ts' })).toEqual({
      ok: true,
      output: 'src/app.ts: lines 1-2 of 2\n1\texport const a = 1;\n2\texport const b = 2;',
    });
  });

  it('reads a range', () => {
    expect(read({ path: 'src/big.txt', startLine: 10, endLine: 11 })).toMatchObject({
      output: 'src/big.txt: lines 10-11 of 1000\n10\tline 10\n11\tline 11',
    });
  });

  it('cuts a big file explicitly and says how to read on', () => {
    const result = read({ path: 'src/big.txt' });
    expect(result.ok && result.output).toMatch(/lines 1-400 of 1000/);
    expect(result.ok && result.output).toMatch(/\[truncated: showing lines 1-400; read on with startLine=401\]$/);
  });

  it.each([
    ['a parent escape', '../outside.txt', 'forbidden'],
    ['an absolute path', '/etc/passwd', 'forbidden'],
    ['a Windows path', 'C:\\Windows\\win.ini', 'forbidden'],
    ['.git', '.git/config', 'forbidden'],
    ['the linked node_modules', 'node_modules/pkg/index.js', 'forbidden'],
    ['a missing file', 'src/nope.ts', 'not_found'],
    ['a folder', 'src', 'not_found'],
    ['a binary file', 'image.bin', 'invalid_args'],
  ])('refuses %s', (_label, path, code) => {
    const result = read({ path });
    expect(result).toMatchObject({ ok: false, error: { code } });

    expect(JSON.stringify(result)).not.toContain(ws.root);
  });

  it('does not follow a link the agent did not create', () => {
    symlinkSync('/etc/hostname', join(ws.root, 'src', 'link.txt'));
    expect(read({ path: 'src/link.txt' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});

describe('hidden paths', () => {
  it('cannot be read, searched or written, and .env files are always hidden', () => {
    const read = new ReadFile(ws.root, ws.isHidden);
    for (const path of ['.env', 'secrets/token.txt']) {
      expect(read.run(json({ path }))).toMatchObject({
        error: { code: 'forbidden', message: expect.stringMatching(/hidden/) },
      });
    }
    const all = new SearchFiles(ws.root, ws.isHidden).run(json({ pattern: '.' }));
    expect(all.ok && all.output).not.toMatch(/secret/);
    expect(all.ok && all.output).toMatch(/2 hidden path\(s\) skipped\./);
    expect(new SearchFiles(ws.root, ws.isHidden).run(json({ pattern: '.', path: 'secrets' }))).toMatchObject({
      error: { code: 'forbidden' },
    });
    expect(new WorkspaceWriteFile(ws).run(json({ path: 'content/.env.local', content: 'x' }))).toMatchObject({
      error: { code: 'forbidden' },
    });
  });
});

describe('search (F0-04)', () => {
  const search = (args: object, limits?: ConstructorParameters<typeof SearchFiles>[2]) =>
    new SearchFiles(ws.root, ws.isHidden, limits).run(json(args));

  it('finds lines and says how many results and files', () => {
    expect(search({ pattern: 'export const b' })).toEqual({
      ok: true,
      output: 'src/app.ts:2: export const b = 2;\n1 result(s) in 8 file(s) searched. 2 hidden path(s) skipped.',
    });
  });

  it('filters by glob', () => {
    const result = search({ pattern: 'line 1$', glob: 'content/**' });
    expect(result).toMatchObject({ ok: true, output: expect.stringMatching(/^No matches\. 0 result/) });
  });

  it('searches only inside a folder or a file when given a path', () => {
    expect(search({ pattern: 'export', path: 'src' })).toMatchObject({
      output: expect.stringMatching(
        /^src\/app\.ts:1: export const a = 1;\nsrc\/app\.ts:2: .*\n2 result\(s\) in 2 file\(s\) searched\.$/,
      ),
    });
    expect(search({ pattern: 'items', path: 'content/data.json' })).toMatchObject({
      output: 'content/data.json:1: { "items": [] }\n1 result(s) in 1 file(s) searched.',
    });
    expect(search({ pattern: 'x', path: '../outside' })).toMatchObject({ error: { code: 'forbidden' } });
    expect(search({ pattern: 'x', path: 'node_modules/pkg' })).toMatchObject({ error: { code: 'forbidden' } });
    expect(search({ pattern: 'x', path: 'nope' })).toMatchObject({ error: { code: 'not_found' } });
  });

  it('says so when nothing matches', () => {
    expect(search({ pattern: 'nothing-like-this' })).toMatchObject({ output: expect.stringMatching(/^No matches/) });
  });

  it('stops at the result limit and says so', () => {
    const result = search({ pattern: '^line' }, { maxResults: 5, maxFiles: 100, maxFileBytes: 1e6, maxLineChars: 50 });
    expect(result.ok && result.output.split('\n')).toHaveLength(6);
    expect(result.ok && result.output).toMatch(/stopped at the limit of 5 results/);
  });

  it('never looks into node_modules, .git, links or binary files', () => {
    expect(search({ pattern: 'secret dependency|repositoryformatversion' })).toMatchObject({
      output: expect.stringMatching(/^No matches/),
    });
  });

  it('refuses a bad pattern or a glob outside the repo', () => {
    expect(search({ pattern: '([' })).toMatchObject({ error: { code: 'invalid_args' } });
    expect(search({ pattern: 'a', glob: '../**' })).toMatchObject({ error: { code: 'invalid_args' } });
  });
});

describe('edit_file (F0-05)', () => {
  const edit = (args: object) => new EditFile(ws).run(json(args));
  const file = (path: string) => readFileSync(join(ws.root, path), 'utf8');

  it('applies a valid replacement once and returns the diff of that edit only, as git writes it', () => {
    const first = edit({ path: 'content/data.json', oldText: '"items": []', newText: '"items": [1]' });
    expect(file('content/data.json')).toBe('{ "items": [1] }\n');
    const gitDiff = gitIn(ws.root, 'diff', '--no-color', repo.commit, '--', 'content/data.json');
    expect(first.ok && first.output).toContain(gitDiff.slice(gitDiff.indexOf('--- a/')));

    const second = edit({ path: 'content/data.json', oldText: '[1]', newText: '[1, 2]' });
    expect(second.ok && second.output).toMatch(/^-\{ "items": \[1\] \}$/m);
    expect(second.ok && second.output).toMatch(/^\+\{ "items": \[1, 2\] \}$/m);
    expect(second.ok && second.output).not.toMatch(/^-\{ "items": \[\] \}$/m);
  });

  it('fails without touching the file when the context is not there', () => {
    expect(edit({ path: 'content/data.json', oldText: 'nope', newText: 'x' })).toMatchObject({
      error: { code: 'not_found', retryable: true },
    });
    expect(file('content/data.json')).toBe('{ "items": [] }\n');
  });

  it('does not duplicate content when the same edit comes twice', () => {
    const args = { path: 'content/data.json', oldText: '"items": []', newText: '"items": [1]' };
    expect(edit(args)).toMatchObject({ ok: true });
    expect(edit(args)).toMatchObject({ error: { code: 'not_found', message: expect.stringMatching(/already made/) } });
    expect(file('content/data.json')).toBe('{ "items": [1] }\n');
  });

  it('refuses an ambiguous edit', () => {
    expect(edit({ path: 'content/twice.txt', oldText: 'same', newText: 'x' })).toMatchObject({
      error: { code: 'invalid_args', message: expect.stringMatching(/appears 2 times/) },
    });
  });

  it('keeps CRLF line endings and a byte order mark', () => {
    edit({ path: 'content/crlf.txt', oldText: 'one\ntwo', newText: 'uno\ndos' });
    expect(file('content/crlf.txt')).toBe('uno\r\ndos\r\nthree\r\n');
    edit({ path: 'content/bom.txt', oldText: 'hello', newText: 'hola' });
    expect(readFileSync(join(ws.root, 'content', 'bom.txt'))[0]).toBe(0xef);
    expect(file('content/bom.txt')).toBe('\uFEFFhola\nworld\n');
  });

  it('refuses read-only files and leaves no temporary files behind', () => {
    expect(edit({ path: 'src/app.ts', oldText: 'a = 1', newText: 'a = 2' })).toMatchObject({
      error: { code: 'forbidden', message: expect.stringMatching(/read-only/) },
    });
    edit({ path: 'content/data.json', oldText: '[]', newText: '[2]' });
    expect(gitIn(ws.root, 'status', '--porcelain', '--untracked-files=all')).not.toMatch(/\.tmp/);
  });
});

describe('write_file in the workspace', () => {
  const write = (args: object) => new WorkspaceWriteFile(ws).run(json(args));

  it('writes each file whole only once per run; after that it has to be edited', () => {
    const tool = new WorkspaceWriteFile(ws);
    expect(tool.run(json({ path: 'content/once.json', content: '{}' }))).toMatchObject({ ok: true });
    expect(tool.run(json({ path: 'content/once.json', content: '[]' }))).toMatchObject({
      ok: false,
      error: { code: 'forbidden', retryable: true, message: expect.stringMatching(/edit_file/) },
    });
    expect(readFileSync(join(ws.root, 'content', 'once.json'), 'utf8')).toBe('{}');
    expect(tool.run(json({ path: 'content/data.json', content: '{}' }))).toMatchObject({
      ok: true,
      output: /replaced/,
    });
  });

  it('creates and replaces files under the writable paths only', () => {
    expect(write({ path: 'content/x/new.json', content: '{}' })).toMatchObject({ ok: true, output: /created/ });
    expect(write({ path: 'content/data.json', content: '[]' })).toMatchObject({ ok: true, output: /replaced/ });
    expect(write({ path: 'src/new.ts', content: 'x' })).toMatchObject({ error: { code: 'forbidden' } });
    expect(write({ path: 'content/x/../../src/new.ts', content: 'x' })).toMatchObject({ error: { code: 'forbidden' } });
  });
});

describe('exec (F0-06)', () => {
  const node = (name: string, code: string, timeoutMs = 10_000): Command => ({
    name,
    argv: ['node', '-e', code],
    timeoutMs,
  });

  it('runs a validation by its id and tells success from failure', async () => {
    const validations = new Validations(ws.root, [
      node('ok', 'console.log("all good")'),
      node('bad', 'process.exit(3)'),
    ]);
    const exec = new RunValidation(validations);
    expect(await exec.run(json({ validation: 'ok' }))).toEqual({
      ok: true,
      output: expect.stringMatching(/^ok: PASSED \(exit code 0, \d+ ms\)\nall good$/),
    });
    expect(await exec.run(json({ validation: 'bad' }))).toMatchObject({
      output: expect.stringMatching(/\n\nbad: FAILED \(exit code 3/),
    });
  });

  it('runs the validations before the one asked for, in order, and stops at the first failure', async () => {
    const build = (ok: boolean) => node('build', ok ? 'console.log("built")' : 'process.exit(1)');
    const check = node('check', 'console.log("checked")');

    const passing = new Validations(ws.root, [build(true), check]);
    const ran = await new RunValidation(passing).run(json({ validation: 'check' }));
    expect(passing.runs.map((r) => r.name)).toEqual(['build', 'check']);
    expect(ran).toMatchObject({ ok: true, output: expect.stringMatching(/^build: PASSED[\s\S]*check: PASSED/) });

    const failing = new Validations(ws.root, [build(false), check]);
    const stopped = await new RunValidation(failing).run(json({ validation: 'check' }));
    expect(failing.runs.map((r) => r.name)).toEqual(['build']);
    expect(stopped).toMatchObject({
      output: expect.stringMatching(/build: FAILED[\s\S]*check: NOT RUN \(build failed\)$/),
    });

    const first = new Validations(ws.root, [build(true), check]);
    await new RunValidation(first).run(json({ validation: 'build' }));
    expect(first.runs.map((r) => r.name)).toEqual(['build']);
  });

  it('ends a hung command, children included, and says it timed out', async () => {
    const pidFile = join(ws.root, 'child.pid');
    const code = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${json(pidFile)},String(c.pid));setInterval(()=>{},1000)`;
    const run = await new Validations(ws.root, [node('hang', code, 1_500)]).runAll();
    expect(run[0]).toMatchObject({
      timedOut: true,
      passed: false,
      output: expect.stringMatching(/timed out after 1500 ms/),
    });
    const child = Number(readFileSync(pidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
  });

  it('only runs the validations of the task: no free command, no other id', async () => {
    const exec = new RunValidation(new Validations(ws.root, [node('ok', '')]));
    expect(await exec.run(json({ validation: 'rm' }))).toMatchObject({ error: { code: 'invalid_args' } });
    expect(await exec.run(json({ validation: 'ok', argv: ['node', '-e', ''] }))).toMatchObject({
      error: { code: 'invalid_args' },
    });
    expect(exec.definition.parameters).toMatchObject({ properties: { validation: { enum: ['ok'] } } });
  });

  it('passes no secret of Kovach to the child', async () => {
    process.env['KOVACH_TEST_SECRET'] = 'sk-should-not-leak';
    try {
      const [run] = await new Validations(ws.root, [node('env', 'console.log(JSON.stringify(process.env))')]).runAll();
      expect(run?.output).not.toContain('sk-should-not-leak');
      expect(Object.keys(JSON.parse(run?.output ?? '{}') as object).sort()).not.toContain('DEEPSEEK_API_KEY');
    } finally {
      delete process.env['KOVACH_TEST_SECRET'];
    }
  });

  it('cuts a big output explicitly', async () => {
    const [run] = await new Validations(ws.root, [node('loud', 'process.stdout.write("x".repeat(100000))')]).runAll();
    expect(run?.output).toMatch(/\[output truncated: 80000 of 100000 characters not shown\]/);
  });
});
