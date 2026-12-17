import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { defineTool, parseToolArgs, renderToolResult, toolError, toolOk, type ToolResult } from '../contract/tools.js';
import type { ToolDefinition } from '../services/ChatService.js';

export const WriteFileArgsSchema = z.strictObject({
  path: z.string().trim().min(1).describe('Relative path, for example "src/hello.txt".'),
  content: z.string().describe('Full content of the file.'),
});

export class ConfinedWriteFile {
  readonly definition: ToolDefinition = defineTool(
    'write_file',
    'Creates or overwrites a text file. The path is relative to the working folder.',
    WriteFileArgsSchema,
  );

  private readonly root: string;

  constructor(
    rootDir: string,
    private readonly maxBytes = 100_000,
  ) {
    this.root = resolve(rootDir);
  }

  execute(argumentsJson: string): string {
    return renderToolResult(this.run(argumentsJson));
  }

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(WriteFileArgsSchema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const { path, content } = parsed.args;
    if (Buffer.byteLength(content, 'utf8') > this.maxBytes) {
      return toolError('too_large', `the content is over ${this.maxBytes} bytes.`);
    }
    if (path.includes('\0')) return toolError('invalid_args', 'the path is not valid.');

    if (isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.includes('\\')) {
      return toolError('forbidden', 'the path must be relative to the working folder and use forward slashes.');
    }

    const target = resolve(this.root, path);
    const inside = relative(this.root, target);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return toolError('forbidden', 'the path is outside the working folder.');
    }

    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    } catch (error) {
      return toolError(
        'failed',
        `could not write the file (${error instanceof Error ? error.message : 'unknown error'}).`,
        false,
      );
    }
    return toolOk(`wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${inside.split(sep).join('/')}.`);
  }
}
