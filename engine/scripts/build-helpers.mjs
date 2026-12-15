// Tiny cross-platform helpers for `npm run build` (npm scripts run in cmd on Windows, so no rm/cp).
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const task = process.argv[2];

if (task === 'clean') {
  rmSync(join(root, 'dist'), { recursive: true, force: true });
} else if (task === 'copy-sql') {
  // The migrator reads upgrade-NNN.sql next to its compiled file, and tsc does not copy .sql files.
  cpSync(join(root, 'src/app/repository/scripts'), join(root, 'dist/app/repository/scripts'), {
    recursive: true,
    filter: (source) => !source.endsWith('.gitkeep'),
  });
} else {
  console.error(`Unknown task: ${String(task)}`);
  process.exitCode = 1;
}
