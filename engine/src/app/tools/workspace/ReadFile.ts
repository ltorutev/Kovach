import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { hiddenMatcher } from '../../workspace/glob.js';
import { isToolResult, resolveWorkspacePath } from '../../workspace/paths.js';
import type { AgentTool } from './AgentTool.js';

export const ReadFileArgsSchema = z.strictObject({
  path: z.string().describe('File path relative to the repo root, e.g. "src/index.ts".'),
  startLine: z.int().min(1).optional().describe('First line to read (1-based). Default 1.'),
  endLine: z.int().min(1).optional().describe('Last line to read, included. Default: as many as the limit allows.'),
});

export interface ReadFileLimits {
  maxFileBytes: number;
  maxLines: number;
  maxChars: number;
}

export const DEFAULT_READ_LIMITS: ReadFileLimits = { maxFileBytes: 2_000_000, maxLines: 400, maxChars: 40_000 };

export class ReadFile implements AgentTool {
  readonly name = 'read_file';
  readonly mutates = false;
  readonly definition = defineTool(
    'read_file',
    'Reads a text file of the repo with line numbers. Long files come in parts: use startLine and endLine.',
    ReadFileArgsSchema,
  );

  constructor(
    private readonly root: string,
    private readonly isHidden: (rel: string) => boolean = hiddenMatcher(),
    private readonly limits: ReadFileLimits = DEFAULT_READ_LIMITS,
  ) {}

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(ReadFileArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const { path, startLine = 1, endLine } = parsed.args;
    if (endLine !== undefined && endLine < startLine) return toolError('invalid_args', 'endLine is before startLine.');

    const target = resolveWorkspacePath(this.root, path);
    if (isToolResult(target)) return target;
    if (this.isHidden(target.rel)) return toolError('forbidden', `"${target.rel}" is hidden from agents.`);
    let size: number;
    try {
      const stat = statSync(target.abs);
      if (!stat.isFile()) return toolError('not_found', `"${target.rel}" is not a file.`);
      size = stat.size;
    } catch {
      return toolError('not_found', `"${target.rel}" does not exist.`);
    }
    if (size > this.limits.maxFileBytes) {
      return toolError('too_large', `"${target.rel}" has ${size} bytes; the limit is ${this.limits.maxFileBytes}.`);
    }
    const buffer = readFileSync(target.abs);
    if (buffer.includes(0)) return toolError('invalid_args', `"${target.rel}" is a binary file.`);

    const lines = buffer
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/);
    if (lines.length > 1 && lines.at(-1) === '') lines.pop();
    const total = lines.length;
    if (startLine > total) return toolError('invalid_args', `"${target.rel}" has ${total} lines.`);

    const wanted = Math.min(endLine ?? total, total, startLine + this.limits.maxLines - 1);
    const out: string[] = [];
    let chars = 0;
    let last = startLine - 1;
    for (let n = startLine; n <= wanted; n++) {
      const line = `${n}\t${lines[n - 1] ?? ''}`;
      if (chars + line.length > this.limits.maxChars && out.length > 0) break;
      out.push(line);
      chars += line.length + 1;
      last = n;
    }
    const asked = Math.min(endLine ?? total, total);
    const header = `${target.rel}: lines ${startLine}-${last} of ${total}`;
    const cut =
      last < asked ? `\n[truncated: showing lines ${startLine}-${last}; read on with startLine=${last + 1}]` : '';
    return toolOk(`${header}\n${out.join('\n')}${cut}`);
  }
}
