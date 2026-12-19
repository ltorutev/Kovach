import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { isToolResult, resolveWorkspacePath } from '../../workspace/paths.js';
import type { Workspace } from '../../workspace/Workspace.js';
import type { AgentTool } from './AgentTool.js';
import { writeAtomically } from './writeAtomically.js';

export const EditFileArgsSchema = z.strictObject({
  path: z.string().describe('File path relative to the repo root.'),
  oldText: z
    .string()
    .min(1)
    .describe('Exact text to replace, with enough surrounding lines to appear only once in the file.'),
  newText: z.string().describe('Text that replaces it.'),
});

const BOM = '\uFEFF';

export class EditFile implements AgentTool {
  readonly name = 'edit_file';
  readonly mutates = true;
  readonly definition = defineTool(
    'edit_file',
    'Replaces an exact piece of text of an existing file. oldText must appear exactly once. Returns the diff.',
    EditFileArgsSchema,
  );

  constructor(
    private readonly workspace: Workspace,
    private readonly maxFileBytes = 2_000_000,
  ) {}

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(EditFileArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const target = resolveWorkspacePath(this.workspace.root, parsed.args.path);
    if (isToolResult(target)) return target;
    if (!this.workspace.isWritable(target.rel)) {
      this.workspace.noteBlockedWrite();
      return toolError(
        'forbidden',
        `"${target.rel}" is read-only. You may only change: ${this.workspace.describeWritable()}.`,
      );
    }
    try {
      if (!statSync(target.abs).isFile()) return toolError('not_found', `"${target.rel}" is not a file.`);
    } catch {
      return toolError('not_found', `"${target.rel}" does not exist. Create it with write_file.`);
    }
    const buffer = readFileSync(target.abs);
    if (buffer.length > this.maxFileBytes) return toolError('too_large', `"${target.rel}" is too big to edit.`);
    if (buffer.includes(0)) return toolError('invalid_args', `"${target.rel}" is a binary file.`);

    const raw = buffer.toString('utf8');
    const bom = raw.startsWith(BOM);
    const text = bom ? raw.slice(1) : raw;
    const crlf = text.includes('\r\n');
    const toFile = (s: string) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
    const oldText = toFile(parsed.args.oldText);
    const newText = toFile(parsed.args.newText);

    const count = text.split(oldText).length - 1;
    if (count === 0) {
      return toolError(
        'not_found',
        `oldText does not appear in "${target.rel}" (if you already made this change, there is nothing to do). Read the file and copy the text exactly.`,
      );
    }
    if (count > 1) {
      return toolError(
        'invalid_args',
        `oldText appears ${count} times in "${target.rel}". Add surrounding lines so it appears only once.`,
      );
    }
    if (oldText === newText) return toolError('invalid_args', 'oldText and newText are the same.');

    const index = text.indexOf(oldText);
    const updated = text.slice(0, index) + newText + text.slice(index + oldText.length);
    const after = Buffer.from((bom ? BOM : '') + updated, 'utf8');
    try {
      writeAtomically(target.abs, after);
    } catch (error) {
      return toolError('failed', `could not write "${target.rel}" (${errorCode(error)}).`, false);
    }
    return toolOk(`edited ${target.rel}. Diff of this edit:\n${this.workspace.editDiff(target.rel, buffer, after)}`);
  }
}

export function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
}
