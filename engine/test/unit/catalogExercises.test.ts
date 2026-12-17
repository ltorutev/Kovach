import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCatalogPrompt,
  buildReviewMessages,
  createCatalogCheck,
  loadCatalogBase,
  parseReview,
} from '../../src/app/tasks/catalogExercises.js';
import { parseCatalogArgs } from '../../src/catalog.js';

/** A tiny fitness-app clone: content folder plus a fake checker that fails on the word "bosu". */
function fakeFitnessApp() {
  const dir = mkdtempSync(join(tmpdir(), 'kovach-fitness-'));
  const content = join(dir, 'content', 'catalog');
  mkdirSync(join(content, 'exercises'), { recursive: true });
  writeFileSync(
    join(content, 'equipment.json'),
    JSON.stringify({
      categories: ['free-weight', 'machine'],
      equipment: [
        { id: 'barbell', name: 'Barbell', category: 'free-weight', muscleGroups: ['chest', 'back'] },
        { id: 'leg-press', name: 'Leg press', category: 'machine', muscleGroups: ['legs-quads'] },
      ],
    }),
  );
  writeFileSync(
    join(content, 'muscle-groups.json'),
    JSON.stringify({
      groups: [
        { id: 'chest', name: 'Chest', muscles: ['chest'] },
        { id: 'back', name: 'Back', muscles: ['back'] },
      ],
    }),
  );
  writeFileSync(
    join(content, 'exercises', 'back.json'),
    JSON.stringify({ group: 'back', exercises: [{ id: 'barbell-row', name: 'Barbell row' }] }),
  );
  writeFileSync(join(content, 'exercises', 'chest.json'), JSON.stringify({ group: 'chest', exercises: [] }));
  const script = join(dir, 'packages', 'core', 'dist');
  mkdirSync(script, { recursive: true });
  writeFileSync(
    join(script, 'catalogCheck.js'),
    [
      "const { readFileSync, readdirSync } = require('node:fs');",
      "const { join } = require('node:path');",
      'const dir = process.argv[2];',
      "const files = readdirSync(join(dir, 'exercises'));",
      "const text = files.map((f) => readFileSync(join(dir, 'exercises', f), 'utf8')).join('');",
      "if (text.includes('bosu')) { console.error('- exercises/chest.json: unknown equipment \"bosu\"'); process.exit(1); }",
      "console.log('Catalog OK: ' + files.sort().join(','));",
    ].join('\n'),
  );
  writeFileSync(join(dir, 'packages', 'core', 'dist', 'package.json'), '{"type":"commonjs"}');
  return dir;
}

describe('the catalog task', () => {
  it('tells the model the group, the allowed equipment and the exercises it must not repeat', () => {
    const base = loadCatalogBase(fakeFitnessApp(), 'chest');
    const chest = base.groups.find((g) => g.id === 'chest');
    if (chest === undefined) throw new Error('no chest group');
    const prompt = buildCatalogPrompt(base, chest, 8);
    expect(prompt).toContain('Create 8 different exercises');
    expect(prompt).toContain('named chest.json');
    expect(prompt).toContain('- barbell: Barbell');
    expect(prompt).not.toContain('leg-press');
    expect(prompt).toContain('- barbell-row: Barbell row');
    expect(prompt).toContain('"status": "draft"');
  });

  it('does not list the exercises of the group being replaced as existing', () => {
    expect(loadCatalogBase(fakeFitnessApp(), 'back').otherExercises).toEqual([]);
  });

  it('gives the reviewer the file and asks for JSON only', () => {
    const base = loadCatalogBase(fakeFitnessApp(), 'chest');
    const [system, user] = buildReviewMessages(
      base,
      base.groups[0] ?? { id: 'chest', name: 'Chest', muscles: [] },
      '{"x":1}',
    );
    expect(system?.role).toBe('system');
    expect(user?.content).toContain('{"x":1}');
    expect(user?.content).toContain('Answer only with JSON');
    expect(user?.content).toContain('choose blocking');
    expect(user?.content).toContain('Never report an item to say it is fine');
    expect(user?.content).toContain('Use "notes" to think about every exercise');
  });

  it('reads valid reviews and rejects anything off format', () => {
    const issue = { item: 'push-up', severity: 'blocking', problem: 'p', fix: 'f' };
    expect(parseReview(JSON.stringify({ issues: [issue] }))).toEqual({ issues: [issue], discarded: 0 });
    expect(parseReview('{"issues": []}')).toEqual({ issues: [], discarded: 0 });
    expect(parseReview('not json')).toBeUndefined();
    expect(parseReview('{"problems": []}')).toBeUndefined();
  });

  it('ignores the notes and reads only the issues', () => {
    const content = JSON.stringify({ notes: [{ item: 'push-up', notes: 'Fine.' }], issues: [] });
    expect(parseReview(content)).toEqual({ issues: [], discarded: 0 });
  });

  it('reads a review inside a ```json fence', () => {
    expect(parseReview('Here it is:\n```json\n{"issues": []}\n```')).toEqual({ issues: [], discarded: 0 });
  });

  it('drops and counts single items that break the format, keeping the rest', () => {
    const issue = { item: 'push-up', severity: 'blocking', problem: 'p', fix: 'f' };
    // Seen in run catalog-chest-1797453168394: an item thinking aloud with "fix": null.
    const thinkingAloud = {
      item: 'incline-dumbbell-press',
      severity: 'blocking',
      problem: 'Wait, check... No issue.',
      fix: null,
    };
    const content = JSON.stringify({ issues: [issue, thinkingAloud, { ...issue, severity: 'critical' }, 'text'] });
    expect(parseReview(content)).toEqual({ issues: [issue], discarded: 3 });
  });
});

describe('createCatalogCheck', () => {
  function setup() {
    const fitnessAppDir = fakeFitnessApp();
    const runDir = mkdtempSync(join(tmpdir(), 'kovach-run-'));
    const candidateFile = join(runDir, 'output', 'chest.json');
    const check = createCatalogCheck({ fitnessAppDir, checkDir: join(runDir, 'check'), candidateFile, group: 'chest' });
    const write = (text: string) => {
      mkdirSync(join(runDir, 'output'), { recursive: true });
      writeFileSync(candidateFile, text);
    };
    return { check, write };
  }

  it('fails without running anything when the file was not written', () => {
    const { check } = setup();
    expect(check()).toMatchObject({
      passed: false,
      exitCode: null,
      output: expect.stringContaining('was not written'),
    });
  });

  it("runs the fitness app's checker on a copy with the candidate in place", () => {
    const { check, write } = setup();
    write('{"group":"chest","exercises":[{"equipment":["barbell"]}]}');
    expect(check()).toMatchObject({ passed: true, exitCode: 0, output: 'Catalog OK: back.json,chest.json' });
  });

  it('returns the checker output when it fails, so the executor can fix it', () => {
    const { check, write } = setup();
    write('{"group":"chest","exercises":[{"equipment":["bosu"]}]}');
    expect(check()).toMatchObject({
      passed: false,
      exitCode: 1,
      output: '- exercises/chest.json: unknown equipment "bosu"',
    });
  });
});

describe('parseCatalogArgs', () => {
  it('reads the group, the count and --replace', () => {
    const reviewer = 'deepseek-v4-pro';
    expect(parseCatalogArgs(['chest'])).toEqual({ group: 'chest', count: 8, replace: false, reviewer });
    expect(parseCatalogArgs(['back', '10', '--replace'])).toEqual({
      group: 'back',
      count: 10,
      replace: true,
      reviewer,
    });
    expect(parseCatalogArgs([])).toMatch(/^Usage/);
    expect(parseCatalogArgs(['chest', '8', ''])).toEqual({ group: 'chest', count: 8, replace: false, reviewer });
  });

  it('takes the reviewer model from --reviewer and refuses unknown models', () => {
    expect(parseCatalogArgs(['core', '--reviewer', 'gpt-6.1-terra'])).toMatchObject({
      group: 'core',
      reviewer: 'gpt-6.1-terra',
    });
    expect(parseCatalogArgs(['core', '--reviewer', 'gpt-4o'])).toMatch(/Unknown reviewer model "gpt-4o"/);
    expect(parseCatalogArgs(['core', '--reviewer'])).toMatch(/^Usage/);
    expect(parseCatalogArgs(['chest', '40'])).toMatch(/from 1 to 12/);
  });
});
