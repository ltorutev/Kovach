import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../workspace/git.js';

export const SMOKE_PROJECT_ID = 'kovach';

const AGENTS_MD = `# AGENTS.md

A tiny repository of notes. Every note is a JSON file in notes/ with a "title" (a short string) and a "body" (one or two sentences).

\`\`\`json kovach
{
  "version": 1,
  "writable": ["notes/*.json"],
  "validation": [{ "name": "check-notes", "argv": ["node", "check-notes.mjs"], "timeoutMs": 30000 }],
  "review": { "guide": "REVIEW.md" }
}
\`\`\`
`;

const CHECK_NOTES = `import { existsSync, readdirSync, readFileSync } from 'node:fs';
const files = existsSync('notes') ? readdirSync('notes').filter((f) => f.endsWith('.json')) : [];
const problems = [];
for (const file of files) {
  let note;
  try {
    note = JSON.parse(readFileSync('notes/' + file, 'utf8'));
  } catch {
    problems.push(file + ': not valid JSON');
    continue;
  }
  if (typeof note.title !== 'string' || note.title.trim() === '') problems.push(file + ': missing title');
  if (typeof note.body !== 'string' || note.body.trim() === '') problems.push(file + ': missing body');
}
if (problems.length > 0) {
  console.log(problems.join('\\n'));
  process.exit(1);
}
console.log('Notes OK: ' + files.length + ' file(s).');
`;

const REVIEW_MD = `You review short notes. Blocking: a note that does not match what the task asked, or a body that is not one or two clear sentences.`;

export function createSmokeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kovach-smoke-'));
  const files: Record<string, string> = {
    'AGENTS.md': AGENTS_MD,
    'check-notes.mjs': CHECK_NOTES,
    'REVIEW.md': REVIEW_MD,
    'notes/welcome.json': '{ "title": "Welcome", "body": "This repository keeps short notes." }\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ['init', '--quiet']);
  git(dir, ['add', '--all']);
  git(dir, ['-c', 'user.name=Kovach', '-c', 'user.email=kovach@ltorutev.bg', 'commit', '--quiet', '-m', 'Smoke repo']);
  return dir;
}
