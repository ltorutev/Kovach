import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { globToRegExp, hiddenMatcher } from '../../workspace/glob.js';
import { isToolResult, resolveWorkspacePath } from '../../workspace/paths.js';
import type { AgentTool } from './AgentTool.js';

export const SearchArgsSchema = z.strictObject({
  pattern: z
    .string()
    .min(1)
    .max(200)
    .describe('JavaScript regular expression searched line by line, e.g. "function \\\\w+Check".'),
  glob: z
    .string()
    .max(200)
    .optional()
    .describe('Only files whose repo path matches, e.g. "src/**/*.ts" or "**/*.json". Default: every file.'),
  path: z
    .string()
    .optional()
    .describe(
      'Only this folder or file, relative to the repo root, e.g. "packages/core/src". Default: the whole repo.',
    ),
  caseSensitive: z.boolean().optional().describe('Default false.'),
});

export interface SearchLimits {
  maxResults: number;
  maxFiles: number;
  maxFileBytes: number;
  maxLineChars: number;
}

export const DEFAULT_SEARCH_LIMITS: SearchLimits = {
  maxResults: 50,
  maxFiles: 5_000,
  maxFileBytes: 1_000_000,
  maxLineChars: 300,
};

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

export class SearchFiles implements AgentTool {
  readonly name = 'search';
  readonly mutates = false;
  readonly definition = defineTool(
    'search',
    'Searches the repo files for a regular expression and returns matching lines as path:line: text.',
    SearchArgsSchema,
  );

  constructor(
    private readonly root: string,
    private readonly isHidden: (rel: string) => boolean = hiddenMatcher(),
    private readonly limits: SearchLimits = DEFAULT_SEARCH_LIMITS,
  ) {}

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(SearchArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const { pattern, glob, path, caseSensitive = false } = parsed.args;
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, caseSensitive ? '' : 'i');
    } catch {
      return toolError('invalid_args', 'the pattern is not a valid regular expression.');
    }
    if (glob !== undefined && (glob.startsWith('/') || glob.includes('\\') || glob.split('/').includes('..'))) {
      return toolError('invalid_args', 'the glob must be relative to the repo, with forward slashes and no "..".');
    }
    const filter = glob === undefined ? undefined : globToRegExp(glob);
    const start = path === undefined ? { rel: '', abs: this.root } : resolveWorkspacePath(this.root, path);
    if (isToolResult(start)) return start;
    if (this.isHidden(start.rel)) return toolError('forbidden', `"${start.rel}" is hidden from agents.`);
    if (start.rel === '.git' || start.rel.startsWith('.git/') || start.rel.split('/').includes('node_modules')) {
      return toolError('forbidden', `"${start.rel}" is not searched.`);
    }
    let startIsFile: boolean;
    try {
      startIsFile = statSync(start.abs).isFile();
    } catch {
      return toolError('not_found', `"${start.rel}" does not exist.`);
    }

    const results: string[] = [];
    let files = 0;
    let hiddenSkipped = 0;
    let stoppedAt: string | undefined;
    const searchFile = (abs: string, rel: string): void => {
      if (filter !== undefined && !filter.test(rel)) return;
      if (this.isHidden(rel)) {
        hiddenSkipped++;
        return;
      }
      if (++files > this.limits.maxFiles) {
        stoppedAt = `${this.limits.maxFiles} files`;
        return;
      }
      if (lstatSync(abs).size > this.limits.maxFileBytes) return;
      const buffer = readFileSync(abs);
      if (buffer.includes(0)) return;
      const lines = buffer.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (!regex.test(line)) continue;
        if (results.length >= this.limits.maxResults) {
          stoppedAt = `${this.limits.maxResults} results`;
          return;
        }
        const shown = line.length > this.limits.maxLineChars ? `${line.slice(0, this.limits.maxLineChars)}…` : line;
        results.push(`${rel}:${i + 1}: ${shown.trim()}`);
      }
    };
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (stoppedAt !== undefined) return;
        const entryRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
        const abs = join(dir, entry.name);
        if (entry.name === '.git' || entry.isSymbolicLink() || lstatSync(abs).isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (this.isHidden(entryRel)) hiddenSkipped++;
          else if (!SKIPPED_DIRS.has(entry.name)) walk(abs, entryRel);
        } else if (entry.isFile()) {
          searchFile(abs, entryRel);
        }
      }
    };
    if (startIsFile) searchFile(start.abs, start.rel);
    else walk(start.abs, start.rel);

    const scanned = Math.min(files, this.limits.maxFiles);
    const hiddenNote = hiddenSkipped === 0 ? '' : ` ${hiddenSkipped} hidden path(s) skipped.`;
    const summary =
      stoppedAt === undefined
        ? `${results.length} result(s) in ${scanned} file(s) searched.${hiddenNote}`
        : `${results.length} result(s); stopped at the limit of ${stoppedAt}. Narrow the pattern, the path or the glob.${hiddenNote}`;
    return toolOk(results.length === 0 ? `No matches. ${summary}` : `${results.join('\n')}\n${summary}`);
  }
}
