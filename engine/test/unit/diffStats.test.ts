import { describe, expect, it } from 'vitest';
import { countAddedLines, isTestFile } from '../../src/app/workspace/diffStats.js';

const file = (path: string, added: number) =>
  [`diff --git a/${path} b/${path}`, 'new file mode 100644', `--- /dev/null`, `+++ b/${path}`, '@@ -0,0 +1 @@']
    .concat(Array.from({ length: added }, (_, i) => `+line ${i}`))
    .join('\n');

describe('countAddedLines', () => {
  it('counts the added lines and ignores the file headers and removed lines', () => {
    expect(countAddedLines(`${file('src/a.ts', 3)}\n-old\n context`)).toBe(3);
  });

  it('does not count the lines added to test files', () => {
    const diff = [
      file('packages/core/src/app/merge.ts', 31),
      file('packages/core/src/index.ts', 1),
      file('packages/core/test/unit/merge.test.ts', 55),
      file('src/other.spec.mjs', 7),
    ].join('\n');
    expect(countAddedLines(diff)).toBe(32);
  });

  it('counts an added line that starts with two plus signs, such as ++counter', () => {
    expect(
      countAddedLines(`${file('src/a.ts', 1)}
+++counter;`),
    ).toBe(2);
  });

  it.each([
    ['packages/core/test/unit/a.ts', true],
    ['test/a.mjs', true],
    ['src/__tests__/a.ts', true],
    ['src/a.test.ts', true],
    ['src/a.spec.cjs', true],
    ['src/latest/a.ts', false],
    ['src/testing.ts', false],
    ['src/contest.ts', false],
  ])('knows whether %s is a test file', (path, expected) => {
    expect(isTestFile(path)).toBe(expected);
  });
});
