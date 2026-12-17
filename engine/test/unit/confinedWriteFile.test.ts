import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfinedWriteFile } from '../../src/app/tools/ConfinedWriteFile.js';

let root: string;
let tool: ConfinedWriteFile;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kovach-tool-test-'));
  tool = new ConfinedWriteFile(join(root, 'work'), 50);
});

const args = (path: unknown, content: unknown = 'x') => JSON.stringify({ path, content });

describe('ConfinedWriteFile', () => {
  it('writes the file, creating folders, and tells the model what it did', () => {
    const result = tool.execute(args('src/deep/hello.txt', 'hi'));
    expect(result).toBe('OK: wrote 2 bytes to src/deep/hello.txt.');
    expect(readFileSync(join(root, 'work', 'src', 'deep', 'hello.txt'), 'utf8')).toBe('hi');
  });

  it('overwrites an existing file', () => {
    tool.execute(args('a.txt', 'one'));
    tool.execute(args('a.txt', 'two'));
    expect(readFileSync(join(root, 'work', 'a.txt'), 'utf8')).toBe('two');
  });

  it.each([
    ['parent escape', '../escape.txt'],
    ['nested parent escape', 'a/../../escape.txt'],
    ['absolute path', '/etc/escape.txt'],
    ['windows absolute path', 'C:\\escape.txt'],
    ['the folder itself', '.'],
    ['a sibling folder with the same prefix', '../work-evil/escape.txt'],
    ['a nul byte', 'a\0b.txt'],
  ])('refuses %s and writes nothing outside', (_label, path) => {
    const result = tool.run(args(path));
    expect(result).toMatchObject({ ok: false, error: { retryable: true } });
    expect(tool.execute(args(path))).toMatch(/^Error \((forbidden|invalid_args)\): /);
    expect(existsSync(join(root, 'escape.txt'))).toBe(false);
    expect(existsSync(join(root, 'work-evil'))).toBe(false);
  });

  it('allows ".." that stays inside the folder', () => {
    expect(tool.execute(args('a/../b.txt'))).toBe('OK: wrote 1 bytes to b.txt.');
  });

  it('refuses content over the size limit', () => {
    expect(tool.execute(args('big.txt', 'x'.repeat(51)))).toBe('Error (too_large): the content is over 50 bytes.');
    expect(existsSync(join(root, 'work', 'big.txt'))).toBe(false);
  });

  it.each([
    ['invalid JSON', '{not json'],
    ['a JSON array', '[]'],
    ['null', 'null'],
    ['a missing path', JSON.stringify({ content: 'x' })],
    ['an empty path', args('  ')],
    ['a numeric path', args(5)],
    ['missing content', JSON.stringify({ path: 'a.txt' })],
    ['numeric content', args('a.txt', 7)],
  ])('answers with invalid_args for %s instead of throwing', (_label, raw) => {
    expect(tool.run(raw)).toMatchObject({ ok: false, error: { code: 'invalid_args', retryable: true } });
    expect(tool.execute(raw)).toMatch(/^Error \(invalid_args\): /);
  });

  it('names the wrong argument so the model can fix it', () => {
    expect(tool.execute(JSON.stringify({ path: 'a.txt' }))).toMatch(/"content"/);
    expect(tool.execute(JSON.stringify({ path: 'a.txt', content: 'x', mode: 'append' }))).toMatch(/mode/);
  });

  it('answers with an error text when the disk refuses, instead of throwing', () => {
    writeFileSync(join(root, 'blocker'), 'a file, not a folder');
    const blocked = new ConfinedWriteFile(join(root, 'blocker'));
    expect(blocked.execute(args('a.txt'))).toMatch(/^Error \(failed\): could not write/);

    expect(blocked.run(args('a.txt'))).toMatchObject({ ok: false, error: { code: 'failed', retryable: false } });
  });

  it('describes its arguments to the model with the schema that checks them', () => {
    expect(tool.definition).toEqual({
      name: 'write_file',
      description: 'Creates or overwrites a text file. The path is relative to the working folder.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path, for example "src/hello.txt".' },
          content: { type: 'string', description: 'Full content of the file.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    });
  });
});
