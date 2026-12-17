import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { globToRegExp } from '../../workspace/glob.js';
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
    private readonly limits: SearchLimits = DEFAULT_SEARCH_LIMITS,
  ) {}

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(SearchArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const { pattern, glob, caseSensitive = false } = parsed.args;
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

    const results: string[] = [];
    let files = 0;
    let stoppedAt: string | undefined;
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (stoppedAt !== undefined) return;
        const entryRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
        const abs = join(dir, entry.name);

        if (entry.name === '.git' || entry.isSymbolicLink() || lstatSync(abs).isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) walk(abs, entryRel);
          continue;
        }
        if (!entry.isFile() || (filter !== undefined && !filter.test(entryRel))) continue;
        if (++files > this.limits.maxFiles) {
          stoppedAt = `${this.limits.maxFiles} files`;
          return;
        }
        if (lstatSync(abs).size > this.limits.maxFileBytes) continue;
        const buffer = readFileSync(abs);
        if (buffer.includes(0)) continue;
        const lines = buffer.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? '';
          if (!regex.test(line)) continue;
          if (results.length >= this.limits.maxResults) {
            stoppedAt = `${this.limits.maxResults} results`;
            return;
          }
          const shown = line.length > this.limits.maxLineChars ? `${line.slice(0, this.limits.maxLineChars)}…` : line;
          results.push(`${entryRel}:${i + 1}: ${shown.trim()}`);
        }
      }
    };
    walk(this.root, '');

    const scanned = Math.min(files, this.limits.maxFiles);
    const summary =
      stoppedAt === undefined
        ? `${results.length} result(s) in ${scanned} file(s) searched.`
        : `${results.length} result(s); stopped at the limit of ${stoppedAt}. Narrow the pattern or the glob.`;
    return toolOk(results.length === 0 ? `No matches. ${summary}` : `${results.join('\n')}\n${summary}`);
  }
}
