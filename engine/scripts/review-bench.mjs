import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const USAGE = 'Usage: node scripts/review-bench.mjs [--only id1,id2] [--reviewers a,b] (after npm run build)';
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
if (args.some((a) => a.startsWith('--') && !['--only', '--reviewers'].includes(a))) {
  console.log(USAGE);
  process.exit(1);
}

const bench = JSON.parse(readFileSync('scripts/review-bench.cases.json', 'utf8'));
const only = flag('--only')?.split(',');
const reviewers = flag('--reviewers')?.split(',') ?? bench.reviewers;
const cases = bench.cases.filter((c) => only === undefined || only.includes(c.id));
const refOf = (c) => `refs/review-test/${c.id}`;
const IDENTITY = ['-c', 'user.name=Kovach', '-c', 'user.email=kovach@ltorutev.bg', '-c', 'commit.gpgsign=false'];

function git(cwd, ...gitArgs) {
  const out = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`git ${gitArgs.join(' ')}: ${out.stderr}`);
  return out.stdout.trim();
}

// Each case is a commit on top of the agent's commit, kept under refs/review-test/ so no branch shows up.
function buildRef(c) {
  if (c.replace === undefined) return c.from;
  const dir = mkdtempSync(join(tmpdir(), 'kovach-bench-'));
  git(bench.repo, 'worktree', 'add', '--quiet', '--detach', dir, c.from);
  try {
    const path = join(dir, ...c.file.split('/'));
    let text = readFileSync(path, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    for (const [rawBefore, rawAfter] of c.replace) {
      const before = rawBefore.replaceAll('\n', eol);
      const after = rawAfter.replaceAll('\n', eol);
      if (text.split(before).length !== 2) throw new Error(`${c.id}: the text to replace must appear exactly once`);
      text = text.replace(before, () => after);
    }
    writeFileSync(path, text);
    git(dir, 'add', '--all');
    git(dir, ...IDENTITY, 'commit', '--quiet', '-m', `Review bench ${c.id}: ${c.kind}`);
    git(bench.repo, 'update-ref', refOf(c), git(dir, 'rev-parse', 'HEAD'));
  } finally {
    git(bench.repo, 'worktree', 'remove', '--force', dir);
  }
  return refOf(c);
}

const taskDir = mkdtempSync(join(tmpdir(), 'kovach-bench-task-'));
const results = [];
let total = 0;
try {
  for (const c of cases) {
    const ref = buildRef(c);
    const task = JSON.parse(readFileSync(`examples/fitness-core-${c.task}.json`, 'utf8'));
    task.repo.baseCommit = c.base;
    delete task.maxAddedLines;
    const taskFile = join(taskDir, `${c.id}.json`);
    writeFileSync(taskFile, JSON.stringify(task));
    console.log(`== ${c.id} (${c.kind})`);
    const run = spawnSync(
      'node',
      ['--env-file=.env', 'dist/review.js', taskFile, ref, '--reviewers', reviewers.join(',')],
      { encoding: 'utf8' },
    );
    const details = /Details: (.+reviews\.json)/.exec(run.stdout)?.[1];
    if (details === undefined) {
      console.log(`  review failed: ${(run.stdout + run.stderr).trim().split('\n').slice(-3).join(' | ')}`);
      continue;
    }
    const perReviewer = JSON.parse(readFileSync(details, 'utf8')).map((r) => {
      const issues = [...r.blocking, ...r.minor];
      const found =
        c.expect === undefined
          ? undefined
          : issues.some((i) => new RegExp(c.expect, 'i').test(`${i.item} ${i.problem} ${i.fix}`));
      total += r.usd;
      return {
        reviewer: r.reviewer,
        blocking: r.blocking.length,
        minor: r.minor.length,
        found,
        invalid: r.invalidReason,
        usd: r.usd,
        issues: issues.map((i) => `[${i.severity}] ${i.item}: ${i.problem}`),
      };
    });
    results.push({ id: c.id, kind: c.kind, expected: c.expect !== undefined, perReviewer });
    for (const r of perReviewer) {
      const mark = r.invalid !== undefined ? 'INVALID' : r.found === undefined ? '' : r.found ? 'CAUGHT' : 'MISSED';
      console.log(`  ${r.reviewer.padEnd(16)} ${r.blocking} blocking ${r.minor} minor  ${mark}  $${r.usd.toFixed(5)}`);
    }
  }
} finally {
  rmSync(taskDir, { recursive: true, force: true });
}

console.log('\n| case | ' + reviewers.join(' | ') + ' |');
console.log('|---|' + reviewers.map(() => '---').join('|') + '|');
for (const r of results) {
  const cells = reviewers.map((model) => {
    const x = r.perReviewer.find((p) => p.reviewer === model);
    if (x === undefined) return '-';
    if (x.invalid !== undefined) return 'invalid';
    const found = x.found === undefined ? '' : x.found ? ' caught' : ' MISSED';
    return `${x.blocking}b/${x.minor}m${found}`;
  });
  console.log(`| ${r.id} | ${cells.join(' | ')} |`);
}
console.log(`\nTotal: $${total.toFixed(4)}`);
mkdirSync('runs/review-bench', { recursive: true });
const file = `runs/review-bench/${Date.now()}.json`;
writeFileSync(file, `${JSON.stringify({ reviewers, results }, null, 2)}\n`);
console.log(`Details: ${file}`);
