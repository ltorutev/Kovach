/** The exercises are content for the fitness app: its spend and traces go to that project. */
export const SHOULDER_PROJECT_ID = 'fitness-app';
export const SHOULDER_FILE = 'shoulder-exercises.json';
export const MIN_EXERCISES = 1;
export const MAX_EXERCISES = 12;

const DIFFICULTIES = ['beginner', 'intermediate', 'advanced'] as const;

/** The task the agent receives. The format is a draft for the fitness app; adjust it there when the real model exists. */
export function buildShoulderPrompt(count: number): string {
  return [
    `Create ${count} different gym exercises for the shoulders, written in Spanish, for a fitness app.`,
    `Write them with the write_file tool into a single file named ${SHOULDER_FILE}. The content must be valid JSON with this shape:`,
    '{ "exercises": [ {',
    '  "name": string,',
    '  "muscles": { "primary": string[], "secondary": string[] },',
    '  "equipment": string,',
    '  "difficulty": "beginner" | "intermediate" | "advanced",',
    '  "setup": string (starting position, one or two sentences),',
    '  "steps": string[] (at least 3 short steps, in order),',
    '  "tips": string[] (at least 1),',
    '  "commonMistakes": string[] (at least 1),',
    '  "safetyNotes": string',
    '} ] }',
    `Cover different parts of the shoulder (front, side, rear) and mix compound and isolation work.`,
    'Use equipment found in a normal gym. Do not give medical advice, and do not promise results.',
    'When the file is written, answer with one sentence.',
  ].join('\n');
}

/** Checks the file the model wrote. Returns what is wrong, in plain words; an empty list means it is usable. */
export function validateShoulderFile(text: string, expectedCount: number): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return ['The file is not valid JSON.'];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['exercises']))
    return ['The file must be an object with an "exercises" array.'];

  const problems: string[] = [];
  const exercises: unknown[] = parsed['exercises'];
  if (exercises.length !== expectedCount)
    problems.push(`Expected ${expectedCount} exercises, found ${exercises.length}.`);

  const names = new Set<string>();
  exercises.forEach((entry, index) => {
    const label = isRecord(entry) && nonEmpty(entry['name']) ? `"${entry['name']}"` : `#${index + 1}`;
    if (!isRecord(entry)) {
      problems.push(`Exercise ${label} is not an object.`);
      return;
    }
    if (!nonEmpty(entry['name'])) problems.push(`Exercise ${label} has no name.`);
    else if (names.has(entry['name'].trim().toLowerCase())) problems.push(`Exercise ${label} is repeated.`);
    else names.add(entry['name'].trim().toLowerCase());

    const muscles = entry['muscles'];
    if (!isRecord(muscles) || !stringList(muscles['primary'], 1))
      problems.push(`Exercise ${label} needs muscles.primary.`);
    else if (!stringList(muscles['secondary'], 0)) problems.push(`Exercise ${label} has an invalid muscles.secondary.`);
    if (!nonEmpty(entry['equipment'])) problems.push(`Exercise ${label} has no equipment.`);
    if (!DIFFICULTIES.includes(entry['difficulty'] as (typeof DIFFICULTIES)[number])) {
      problems.push(`Exercise ${label} has an invalid difficulty.`);
    }
    if (!nonEmpty(entry['setup'])) problems.push(`Exercise ${label} has no setup.`);
    if (!stringList(entry['steps'], 3)) problems.push(`Exercise ${label} needs at least 3 steps.`);
    if (!stringList(entry['tips'], 1)) problems.push(`Exercise ${label} needs at least 1 tip.`);
    if (!stringList(entry['commonMistakes'], 1)) problems.push(`Exercise ${label} needs at least 1 common mistake.`);
    if (!nonEmpty(entry['safetyNotes'])) problems.push(`Exercise ${label} has no safety notes.`);
  });
  return problems;
}

/** The names of the exercises, for a quick look. Assumes the file already passed validation. */
export function exerciseNames(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed['exercises'])) return [];
  return (parsed['exercises'] as unknown[]).flatMap((entry) =>
    isRecord(entry) && nonEmpty(entry['name']) ? [entry['name']] : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
function stringList(value: unknown, min: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.every(nonEmpty);
}
