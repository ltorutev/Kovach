import { describe, expect, it } from 'vitest';
import { parseCount } from '../../src/smoke.js';
import {
  buildShoulderPrompt,
  exerciseNames,
  SHOULDER_FILE,
  validateShoulderFile,
} from '../../src/app/tasks/shoulderExercises.js';

const exercise = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  muscles: { primary: ['deltoides lateral'], secondary: ['trapecio'] },
  equipment: 'mancuernas',
  difficulty: 'beginner',
  setup: 'De pie, mancuernas a los lados.',
  steps: ['Sube los brazos', 'Pausa arriba', 'Baja con control'],
  tips: ['Codos ligeramente flexionados'],
  commonMistakes: ['Balancear el tronco'],
  safetyNotes: 'Usa un peso que controles.',
  ...overrides,
});
const file = (...exercises: unknown[]) => JSON.stringify({ exercises });

describe('validateShoulderFile', () => {
  it('accepts a complete file with the expected count', () => {
    expect(validateShoulderFile(file(exercise('A'), exercise('B')), 2)).toEqual([]);
  });

  it('accepts an empty secondary muscle list', () => {
    expect(validateShoulderFile(file(exercise('A', { muscles: { primary: ['x'], secondary: [] } })), 1)).toEqual([]);
  });

  it('rejects text that is not JSON', () => {
    expect(validateShoulderFile('{"exercises": [', 1)).toEqual(['The file is not valid JSON.']);
  });

  it.each([['[]'], ['{}'], ['{"exercises": "none"}'], ['null']])('rejects the wrong shape %s', (text) => {
    expect(validateShoulderFile(text, 1)).toEqual(['The file must be an object with an "exercises" array.']);
  });

  it('reports a wrong count', () => {
    expect(validateShoulderFile(file(exercise('A')), 3)).toContain('Expected 3 exercises, found 1.');
  });

  it('reports repeated names, ignoring case and spaces', () => {
    expect(validateShoulderFile(file(exercise('Press'), exercise(' press ')), 2)).toContain(
      'Exercise " press " is repeated.',
    );
  });

  it.each([
    ['name', { name: '' }, /has no name/],
    ['primary muscles', { muscles: { primary: [], secondary: [] } }, /muscles\.primary/],
    ['muscles shape', { muscles: 'deltoides' }, /muscles\.primary/],
    ['secondary muscles', { muscles: { primary: ['x'], secondary: [3] } }, /muscles\.secondary/],
    ['equipment', { equipment: ' ' }, /no equipment/],
    ['difficulty', { difficulty: 'easy' }, /invalid difficulty/],
    ['setup', { setup: undefined }, /no setup/],
    ['steps', { steps: ['one', 'two'] }, /at least 3 steps/],
    ['a blank step', { steps: ['one', 'two', ''] }, /at least 3 steps/],
    ['tips', { tips: [] }, /at least 1 tip/],
    ['common mistakes', { commonMistakes: 'none' }, /common mistake/],
    ['safety notes', { safetyNotes: '' }, /no safety notes/],
  ])('reports a bad %s', (_label, override, message) => {
    const problems = validateShoulderFile(file(exercise('Press', override)), 1);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(message);
  });

  it('reports an entry that is not an object', () => {
    expect(validateShoulderFile(file('Press'), 1)).toEqual(['Exercise #1 is not an object.']);
  });
});

describe('exerciseNames', () => {
  it('lists the names', () => {
    expect(exerciseNames(file(exercise('A'), exercise('B')))).toEqual(['A', 'B']);
  });
});

describe('buildShoulderPrompt', () => {
  it('asks for the count, the file name and the language', () => {
    const prompt = buildShoulderPrompt(7);
    expect(prompt).toContain('7 different gym exercises');
    expect(prompt).toContain(SHOULDER_FILE);
    expect(prompt).toContain('Spanish');
  });

  it('names every field the validator requires, so the two cannot drift apart', () => {
    const prompt = buildShoulderPrompt(1);
    for (const field of [
      'name',
      'muscles',
      'primary',
      'secondary',
      'equipment',
      'difficulty',
      'setup',
      'steps',
      'tips',
      'commonMistakes',
      'safetyNotes',
    ]) {
      expect(prompt).toContain(`"${field}"`);
    }
  });
});

describe('parseCount', () => {
  it.each([
    [[], 6],
    [['8'], 8],
    [['1'], 1],
    [['12'], 12],
  ])('reads %j as %d', (args, expected) => {
    expect(parseCount(args)).toBe(expected);
  });

  it.each([['0'], ['13'], ['-2'], ['2.5'], ['many'], ['']])('rejects %j', (arg) => {
    expect(parseCount([arg])).toBeUndefined();
  });
});
