import { statSync } from 'node:fs';
import { z } from 'zod';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { isToolResult, resolveWorkspacePath } from '../../workspace/paths.js';
import type { Workspace } from '../../workspace/Workspace.js';
import type { AgentTool } from './AgentTool.js';
import { errorCode } from './EditFile.js';
import { writeAtomically } from './writeAtomically.js';

export const WorkspaceWriteFileArgsSchema = z.strictObject({
  path: z.string().describe('File path relative to the repo root, e.g. "content/catalog/exercises/chest.json".'),
  content: z.string().describe('Full content of the file.'),
});

export class WorkspaceWriteFile implements AgentTool {
  readonly name = 'write_file';
  readonly mutates = true;
  readonly definition = defineTool(
    'write_file',
    'Creates a file, or replaces an existing one whole, once per file in a run. Only for paths you may change. Later changes to that file go through edit_file.',
    WorkspaceWriteFileArgsSchema,
  );

  private readonly written = new Set<string>();

  constructor(
    private readonly workspace: Workspace,
    private readonly maxBytes = 500_000,
  ) {}

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(WorkspaceWriteFileArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const target = resolveWorkspacePath(this.workspace.root, parsed.args.path);
    if (isToolResult(target)) return target;
    if (target.rel === '') return toolError('invalid_args', 'the path is the repo root.');
    if (!this.workspace.isWritable(target.rel)) {
      this.workspace.noteBlockedWrite();
      return toolError(
        'forbidden',
        `"${target.rel}" is read-only. You may only change: ${this.workspace.describeWritable()}.`,
      );
    }
    if (this.written.has(target.rel)) {
      return toolError(
        'forbidden',
        `you already wrote "${target.rel}" whole in this run. Change it with edit_file (copy oldText exactly from read_file); do not rewrite it.`,
      );
    }
    const bytes = Buffer.byteLength(parsed.args.content, 'utf8');
    if (bytes > this.maxBytes) return toolError('too_large', `the content is over ${this.maxBytes} bytes.`);
    let existed = false;
    try {
      const stat = statSync(target.abs);
      if (!stat.isFile()) return toolError('invalid_args', `"${target.rel}" is a folder.`);
      existed = true;
    } catch {}
    try {
      writeAtomically(target.abs, Buffer.from(parsed.args.content, 'utf8'));
    } catch (error) {
      return toolError('failed', `could not write "${target.rel}" (${errorCode(error)}).`, false);
    }
    this.written.add(target.rel);
    return toolOk(
      `${existed ? 'replaced' : 'created'} ${target.rel} (${bytes} bytes). From now on change it with edit_file.`,
    );
  }
}
