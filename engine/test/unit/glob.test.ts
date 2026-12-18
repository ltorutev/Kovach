import { describe, expect, it } from 'vitest';
import { globToRegExp } from '../../src/app/workspace/glob.js';

describe('globToRegExp', () => {
  it.each([
    ['content/*.json', 'content/a.json', true],
    ['content/*.json', 'content/x/a.json', false],
    ['content/**/*.json', 'content/a.json', true],
    ['content/**/*.json', 'content/x/y/a.json', true],
    ['**/*.{json,ts}', 'src/a.ts', true],
    ['**/*.{json,ts}', 'a.json', true],
    ['**/*.{json,ts}', 'src/a.js', false],
    ['src/{app,test}/**', 'src/test/x.ts', true],
    ['src/{app,test}/**', 'src/other/x.ts', false],
    ['a{b', 'a{b', true],
    ['file?.txt', 'file1.txt', true],
  ])('%s matches %s: %s', (glob, path, expected) => {
    expect(globToRegExp(glob).test(path)).toBe(expected);
  });
});
