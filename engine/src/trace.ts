import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeTrace } from './app/tracing/summarizeTrace.js';

/** Where each run leaves its files: runs/<projectId>/<runId>/ (trace.jsonl, messages.jsonl, the model's output). */
export const RUNS_DIR = join(import.meta.dirname, '..', 'runs');

/** Every runs/<project>/<run>/trace.jsonl, newest first. */
export function listTraceFiles(runsDir: string = RUNS_DIR): string[] {
  const dirs = (path: string) => {
    try {
      return readdirSync(path).filter((name) => statSync(join(path, name)).isDirectory());
    } catch {
      return [];
    }
  };
  return dirs(runsDir)
    .flatMap((project) => dirs(join(runsDir, project)).map((run) => join(runsDir, project, run, 'trace.jsonl')))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .map((entry) => entry.file);
}

/** `npm run trace` shows the newest run; `npm run trace -- <trace.jsonl>` shows that one. */
export function trace(args: string[], out: (line: string) => void = console.log, runsDir: string = RUNS_DIR): number {
  const file = args[0] === undefined ? listTraceFiles(runsDir)[0] : resolve(args[0]);
  if (file === undefined) {
    out(`No traces in ${runsDir}.`);
    return 1;
  }
  out(`Trace: ${file}`);
  out(summarizeTrace(readFileSync(file, 'utf8')));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = trace(process.argv.slice(2));
}
