import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadRepoInstructions, parseAgentsMd, RepoConfigError } from '../../src/app/contract/repoConfig.js';

const fitnessApp = join(import.meta.dirname, '..', 'fixtures', 'repos', 'fitness-app');

const agentsMd = (block: string) =>
  `# AGENTS.md\n\nSome prose.\n\n\`\`\`json kovach\n${block}\n\`\`\`\n\nMore prose.\n`;
const config = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    writable: ['content/**/*.json'],
    validation: [{ name: 'check', argv: ['node', 'check.js'] }],
    review: { guide: 'docs/review.md' },
    ...extra,
  });

function gitIn(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function repoWith(files: Record<string, string>): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kovach-repo-'));
  gitIn(dir, 'init', '--quiet');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  commitAll(dir);
  return { dir, commit: gitIn(dir, 'rev-parse', 'HEAD') };
}

function commitAll(dir: string): void {
  gitIn(dir, 'add', '--all');
  gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'c');
}

describe('loadRepoInstructions (from a commit)', () => {
  let fitness: { dir: string; commit: string };
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'kovach-fitness-'));
    cpSync(fitnessApp, dir, { recursive: true });
    gitIn(dir, 'init', '--quiet');
    commitAll(dir);
    fitness = { dir, commit: gitIn(dir, 'rev-parse', 'HEAD') };
  });

  it('reads writable paths, links, validations, the review guide and the prose of the fitness app example', () => {
    const repo = loadRepoInstructions(fitness.dir, fitness.commit);
    expect(repo.writable).toEqual(['content/catalog/exercises/*.json']);
    expect(repo.link).toEqual(['node_modules']);
    expect(repo.validation.map((c) => c.name)).toEqual(['build-core', 'catalog-check']);
    expect(repo.validation[0]).toMatchObject({ cwd: 'packages/core', timeoutMs: 180_000 });
    expect(repo.review.guide).toMatch(/^# Review guide/);
    expect(repo.instructions).toMatch(/Only a person marks content as `reviewed`/);
    expect(repo.instructions).not.toContain('json kovach');
  });

  it('reads the commit, not the files on disk: an edited AGENTS.md changes nothing', () => {
    writeFileSync(join(fitness.dir, 'AGENTS.md'), agentsMd(config({ writable: ['**'] })));
    expect(loadRepoInstructions(fitness.dir, fitness.commit).writable).toEqual(['content/catalog/exercises/*.json']);
  });

  it('gives each command a default timeout, so the task still carries an explicit one', () => {
    const repo = repoWith({ 'AGENTS.md': agentsMd(config()), 'docs/review.md': 'Check the steps.' });
    expect(loadRepoInstructions(repo.dir, repo.commit).validation[0]?.timeoutMs).toBe(120_000);
  });

  it('refuses a commit without AGENTS.md, or a missing or empty guide', () => {
    const none = repoWith({ 'README.md': 'x' });
    expect(() => loadRepoInstructions(none.dir, none.commit)).toThrow(/AGENTS.md does not exist/);
    const noGuide = repoWith({ 'AGENTS.md': agentsMd(config()) });
    expect(() => loadRepoInstructions(noGuide.dir, noGuide.commit)).toThrow(/docs\/review.md does not exist/);
    const empty = repoWith({ 'AGENTS.md': agentsMd(config()), 'docs/review.md': '  \n' });
    expect(() => loadRepoInstructions(empty.dir, empty.commit)).toThrow(/is empty/);
  });

  it('refuses a review guide that is a link', () => {
    const repo = repoWith({ 'AGENTS.md': agentsMd(config()) });
    mkdirSync(join(repo.dir, 'docs'));
    symlinkSync('/etc/hostname', join(repo.dir, 'docs', 'review.md'));
    commitAll(repo.dir);
    expect(() => loadRepoInstructions(repo.dir, gitIn(repo.dir, 'rev-parse', 'HEAD'))).toThrow(/not a regular file/);
  });
});

describe('parseAgentsMd', () => {
  it.each([
    ['no kovach block', '# AGENTS.md\n\nJust prose.\n', /exactly one .*found 0/],
    ['two kovach blocks', agentsMd(config()) + agentsMd(config()), /exactly one .*found 2/],
    ['a block that is not JSON', agentsMd('{ version: 1 }'), /not valid JSON/],
    ['a guide outside the repo', agentsMd(config({ review: { guide: '../notes.md' } })), /review\.guide/],
    ['a guide that is not Markdown', agentsMd(config({ review: { guide: 'docs/review.txt' } })), /Markdown/],
    ['npm instead of node', agentsMd(config({ validation: [{ name: 'check', argv: ['npm', 'test'] }] })), /argv/],
    ['no writable paths', agentsMd(config({ writable: [] })), /writable/],
    ['a writable glob outside the repo', agentsMd(config({ writable: ['../**'] })), /writable/],
    ['an unknown version', agentsMd(config({ version: 2 })), /version/],
    ['an unknown key', agentsMd(config({ model: 'gpt' })), /model/],
  ])('refuses %s and says what is wrong', (_label, text, message) => {
    expect(() => parseAgentsMd(text)).toThrow(RepoConfigError);
    expect(() => parseAgentsMd(text)).toThrow(message);
  });

  it('ignores other JSON blocks of the prose', () => {
    const text = `\`\`\`json\n{ "example": true }\n\`\`\`\n\n${agentsMd(config())}`;
    expect(parseAgentsMd(text).config.version).toBe(1);
  });
});

describe('integration branch', () => {
  it.each(['main', 'master', 'develop', 'trunk', 'Main', 'release/1.0', 'hotfix/x', 'a..b', 'bad name', 'x.lock'])(
    'refuses %s',
    (branch) => {
      expect(() => parseAgentsMd(agentsMd(config({ integration: { branch } })))).toThrow(RepoConfigError);
    },
  );

  it('accepts a dedicated branch and leaves it out when not declared', () => {
    expect(parseAgentsMd(agentsMd(config({ integration: { branch: 'main-kovach' } }))).config.integration).toEqual({
      branch: 'main-kovach',
    });
    expect(parseAgentsMd(agentsMd(config())).config.integration).toBeUndefined();
  });
});
