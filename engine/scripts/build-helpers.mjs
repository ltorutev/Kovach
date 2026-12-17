import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const task = process.argv[2];

if (task === 'clean') {
  rmSync(join(root, 'dist'), { recursive: true, force: true });
} else if (task === 'copy-sql') {
  cpSync(join(root, 'src/app/repository/scripts'), join(root, 'dist/app/repository/scripts'), {
    recursive: true,
    filter: (source) => !source.endsWith('.gitkeep'),
  });
} else {
  console.error(`Unknown task: ${String(task)}`);
  process.exitCode = 1;
}
