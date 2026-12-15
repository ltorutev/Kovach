import { readFileSync, readdirSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};
const declared = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|js|mjs)$/.test(name) ? [path] : [];
  });
}

const code = [...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'test'))]
  .filter((f) => !f.endsWith('dependencies.test.ts'))
  .map((f) => readFileSync(f, 'utf8'))
  .join('\n');

/** Package names imported in code: `from 'x'`, `import 'x'`, `import('x')`, `require('x')`. */
const imported = new Set<string>();
for (const m of code.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'".][^'"]*)['"]/g)) {
  const spec = m[1];
  if (spec === undefined) continue;
  if (spec.startsWith('node:')) continue;
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? spec);
  if (!builtinModules.includes(name)) imported.add(name);
}

const scripts = Object.values(pkg.scripts ?? {}).join('\n');
const tsconfig = readFileSync(join(root, 'tsconfig.json'), 'utf8');
const oxlintrc = readFileSync(join(root, '.oxlintrc.json'), 'utf8');

/** Packages that are used without being imported: CLIs in scripts, @types in tsconfig. */
function usedOutsideImports(name: string): boolean {
  if (name.startsWith('@types/')) {
    // Global types are listed in tsconfig `types`; the rest are the types of a package that is imported.
    const target = name.slice('@types/'.length);
    return tsconfig.includes(`"${target}"`) || imported.has(target);
  }
  // Engine for oxlint's type-aware rules: never imported, enabled by config.
  if (name === 'oxlint-tsgolint') return /\boxlint\b/.test(scripts) && /"typeAware"\s*:\s*true/.test(oxlintrc);
  // typescript ships `tsc`; most other packages ship a bin named like the package.
  const bin = name === 'typescript' ? 'tsc' : name;
  return new RegExp(`(^|[\\s;&|])${bin}(\\s|$)`).test(scripts);
}

describe('dependencies', () => {
  it.each(declared)('%s is used', (name) => {
    expect(imported.has(name) || usedOutsideImports(name), `${name} is declared but nothing uses it`).toBe(true);
  });

  it('declares every package that the code imports', () => {
    const missing = [...imported].filter((name) => !declared.includes(name));
    expect(missing, `imported but not in package.json: ${missing.join(', ')}`).toEqual([]);
  });
});
