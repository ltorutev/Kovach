import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ParsedReview, ReviewIssue, Validation } from '../agent/reviewLoop.js';
import type { ChatMessage } from '../services/DeepSeekService.js';

/** The catalog is content for the fitness app: its spend and traces go to that project. */
export const CATALOG_PROJECT_ID = 'fitness-app';
export const MIN_EXERCISES = 1;
export const MAX_EXERCISES = 12;
export const DEFAULT_EXERCISES = 8;

/** Where the fitness app keeps the catalog content and its checker (see its content/catalog/README.md). */
export const CONTENT_DIR = join('content', 'catalog');
export const CHECK_SCRIPT = join('packages', 'core', 'dist', 'catalogCheck.js');

// The fitness app's validator is the source of truth for these lists; they are repeated here only to tell the
// model what is allowed. If they drift, catalog:check fails and says so.
const PATTERNS = [
  'squat',
  'hinge',
  'lunge',
  'horizontal-push',
  'vertical-push',
  'horizontal-pull',
  'vertical-pull',
  'carry',
  'core',
  'isolation',
];
const LEVELS = ['beginner', 'intermediate', 'advanced'];

export interface EquipmentItem {
  id: string;
  name: string;
  category: string;
  muscleGroups: string[];
}
export interface MuscleGroup {
  id: string;
  name: string;
  muscles: string[];
}
export interface CatalogBase {
  equipment: EquipmentItem[];
  groups: MuscleGroup[];
  /** Exercises already in other groups' files: ids and names must stay unique across the catalog. */
  otherExercises: { id: string; name: string }[];
}

/** Reads what the task needs from the fitness app. Shapes are trusted loosely: catalog:check is the real judge. */
export function loadCatalogBase(fitnessAppDir: string, group: string): CatalogBase {
  const dir = join(fitnessAppDir, CONTENT_DIR);
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>;
  const equipment = read('equipment.json')['equipment'] as EquipmentItem[];
  const groups = read('muscle-groups.json')['groups'] as MuscleGroup[];
  const exercisesDir = join(dir, 'exercises');
  const otherExercises = existsSync(exercisesDir)
    ? readdirSync(exercisesDir)
        .filter((name) => name.endsWith('.json') && name !== `${group}.json`)
        .flatMap((name) => {
          const list = JSON.parse(readFileSync(join(exercisesDir, name), 'utf8')) as { exercises?: unknown[] };
          return (list.exercises ?? []).flatMap((e) =>
            typeof e === 'object' && e !== null && 'id' in e && 'name' in e
              ? [{ id: String(e.id), name: String(e.name) }]
              : [],
          );
        })
    : [];
  return { equipment, groups, otherExercises };
}

export function groupEquipment(base: CatalogBase, group: string): EquipmentItem[] {
  return base.equipment.filter((item) => item.muscleGroups.includes(group));
}

export function buildCatalogPrompt(base: CatalogBase, group: MuscleGroup, count: number): string {
  const allMuscles = [...new Set(base.groups.flatMap((g) => g.muscles))];
  const equipment = groupEquipment(base, group.id);
  return [
    `You are writing exercise data for the catalog of a gym training app. Muscle group: "${group.id}" (${group.name}).`,
    `Create ${count} different exercises whose main work is on this group. Mix equipment types where the list allows it: machines, free weights, cables and bodyweight.`,
    '',
    `Write them with the write_file tool into a single file named ${group.id}.json. The content must be valid JSON with exactly this shape:`,
    `{ "group": "${group.id}", "exercises": [ {`,
    '  "id": English id in kebab-case, unique (for example "barbell-bench-press"),',
    '  "name": English name,',
    '  "equipment": every equipment id the exercise needs, only from the list below ([] for pure bodyweight),',
    `  "primaryMuscles": at least one, and at least one of: ${group.muscles.join(', ')},`,
    '  "secondaryMuscles": others (can be []), never repeating a primary muscle,',
    `  "pattern": one of: ${PATTERNS.join(', ')},`,
    `  "level": one of: ${LEVELS.join(', ')},`,
    '  "setup": the starting position, one or two sentences,',
    '  "steps": at least 3 short steps, in order,',
    '  "tips": at least 1,',
    '  "commonMistakes": at least 1,',
    '  "safetyNotes": one or two sentences,',
    '  "status": "draft"',
    '} ] }',
    '',
    `Muscles you may use: ${allMuscles.join(', ')}.`,
    'Equipment you may use (id: name):',
    ...equipment.map((item) => `- ${item.id}: ${item.name}`),
    ...(base.otherExercises.length === 0
      ? []
      : [
          '',
          'These exercises already exist in other groups. Do not reuse their ids or names:',
          ...base.otherExercises.map((e) => `- ${e.id}: ${e.name}`),
        ]),
    '',
    'Write in English. Describe the technique precisely. Do not give medical advice and do not promise results.',
    'When the file is written, answer with one sentence.',
  ].join('\n');
}

export function buildReviewMessages(base: CatalogBase, group: MuscleGroup, fileText: string): ChatMessage[] {
  const equipment = groupEquipment(base, group.id);
  return [
    {
      role: 'system',
      content:
        'You are an experienced strength coach. You review exercise descriptions for a gym app before a qualified trainer validates them. Be strict about safety and technique, not about style.',
    },
    {
      role: 'user',
      content: [
        `Review these draft exercises for the muscle group "${group.id}" (${group.name}).`,
        '',
        'Blocking problems (they must be fixed):',
        '- technique that is wrong or unsafe, or steps missing a key part or in the wrong order;',
        '- an equipment list that does not match what the exercise needs (missing or extra items);',
        '- wrong primary muscles;',
        '- an exercise that duplicates another one in the file (same movement with the same equipment);',
        '- a level that is clearly wrong;',
        '- safety notes that miss an important risk;',
        '- a name that does not match the description.',
        'Minor problems: wording, extra tips, small improvements that do not change how the exercise is done.',
        'If you hesitate between blocking and minor for technique, step order, equipment or safety, choose blocking.',
        'Report only what must change. Never report an item to say it is fine or needs no change.',
        'Do not report the JSON shape, ids or formatting: an automatic check already covers them.',
        '',
        'Equipment available (id: name):',
        ...equipment.map((item) => `- ${item.id}: ${item.name}`),
        '',
        'Exercises:',
        fileText,
        '',
        'Answer only with JSON in this shape:',
        '{',
        '  "notes": [ { "item": "<exercise id>", "notes": "<your brief check of this exercise, one or two sentences>" } ],',
        '  "issues": [ { "item": "<exercise id>", "severity": "blocking" | "minor", "problem": "<what is wrong>", "fix": "<what to change>" } ]',
        '}',
        'Use "notes" to think about every exercise. Put in "issues" only the final problems that need a change (an empty list if there are none).',
      ].join('\n'),
    },
  ];
}

/**
 * Reads the reviewer's answer: a JSON object with an `issues` list, alone or inside a ```json fence.
 * undefined when there is no such object. Single items that break the format (no fix, unknown severity, thinking
 * aloud) are dropped and counted, so one bad item does not throw away the whole review.
 */
export function parseReview(content: string): ParsedReview | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  let parsed: unknown;
  try {
    parsed = JSON.parse((fenced?.[1] ?? content).trim());
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { issues?: unknown }).issues)) {
    return undefined;
  }
  const issues: ReviewIssue[] = [];
  let discarded = 0;
  for (const raw of (parsed as { issues: unknown[] }).issues) {
    const { item, severity, problem, fix } =
      typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const texts = [item, problem, fix];
    if (
      (severity !== 'blocking' && severity !== 'minor') ||
      !texts.every((v) => typeof v === 'string' && v.trim() !== '')
    ) {
      discarded++;
      continue;
    }
    issues.push({ item: String(item), severity, problem: String(problem), fix: String(fix) });
  }
  return { issues, discarded };
}

export interface CatalogCheckOptions {
  fitnessAppDir: string;
  /** Where each attempt gets its own copy of the content folder. */
  checkDir: string;
  /** The file the executor writes. */
  candidateFile: string;
  group: string;
}

/**
 * The first judge: the fitness app's own catalog check, run on a copy of its content folder with the candidate file
 * in place. The fitness app is not touched until the run is accepted.
 */
export function createCatalogCheck(options: CatalogCheckOptions): () => Validation {
  const script = join(options.fitnessAppDir, CHECK_SCRIPT);
  let attempt = 0;
  return () => {
    attempt++;
    const fileName = `${options.group}.json`;
    if (!existsSync(options.candidateFile)) {
      return {
        command: '(not run: no file)',
        exitCode: null,
        passed: false,
        output: `The file ${fileName} was not written. Write it with write_file.`,
      };
    }
    const dir = join(options.checkDir, `attempt-${attempt}`);
    mkdirSync(dir, { recursive: true });
    cpSync(join(options.fitnessAppDir, CONTENT_DIR), dir, {
      recursive: true,
      // The group's current file, if any, is replaced by the candidate.
      filter: (source) => !source.endsWith(join('exercises', fileName)),
    });
    mkdirSync(join(dir, 'exercises'), { recursive: true });
    cpSync(options.candidateFile, join(dir, 'exercises', fileName));

    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', timeout: 60_000 });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    return {
      command: `node ${CHECK_SCRIPT.split('\\').join('/')} <copy of ${CONTENT_DIR.split('\\').join('/')}>`,
      exitCode: result.status,
      passed: result.status === 0,
      output: output === '' && result.error !== undefined ? result.error.message : output,
    };
  };
}
