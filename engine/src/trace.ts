import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeTrace } from './app/tracing/summarizeTrace.js';

export const TRACES_DIR = join(import.meta.dirname, '..', 'traces');

/** `npm run trace` shows the newest trace; `npm run trace -- <file>` shows that one. */
export function trace(args: string[], out: (line: string) => void = console.log): number {
  let file = args[0] === undefined ? undefined : resolve(args[0]);
  if (file === undefined) {
    let names: string[];
    try {
      names = readdirSync(TRACES_DIR).filter((name) => name.endsWith('.jsonl'));
    } catch {
      names = [];
    }
    const newest = names
      .map((name) => ({ path: join(TRACES_DIR, name), mtime: statSync(join(TRACES_DIR, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (newest === undefined) {
      out(`No traces in ${TRACES_DIR}.`);
      return 1;
    }
    file = newest.path;
  }
  out(`Trace: ${file}`);
  out(summarizeTrace(readFileSync(file, 'utf8')));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = trace(process.argv.slice(2));
}
