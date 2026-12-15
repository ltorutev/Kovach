import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ToolDefinition } from '../services/DeepSeekService.js';

/**
 * The `write_file` tool, confined to one folder.
 *
 * The model chooses the path and the content; this code decides whether to obey. Anything that would land outside
 * `rootDir` is refused, and the refusal is returned as text so the model can correct itself. It never throws for a
 * mistake the model made.
 */
export class ConfinedWriteFile {
  readonly definition: ToolDefinition = {
    name: 'write_file',
    description: 'Creates or overwrites a text file. The path is relative to the working folder.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path, for example "src/hello.txt".' },
        content: { type: 'string', description: 'Full content of the file.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  };

  private readonly root: string;

  constructor(
    rootDir: string,
    private readonly maxBytes = 100_000,
  ) {
    this.root = resolve(rootDir);
  }

  /** Runs the tool with the arguments exactly as the model wrote them (JSON text). Returns what the model will read. */
  execute(argumentsJson: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(argumentsJson);
    } catch {
      return 'Error: the arguments are not valid JSON.';
    }
    if (typeof parsed !== 'object' || parsed === null) return 'Error: the arguments must be a JSON object.';
    const { path, content } = parsed as Record<string, unknown>;
    if (typeof path !== 'string' || path.trim() === '') return 'Error: "path" must be a non-empty string.';
    if (typeof content !== 'string') return 'Error: "content" must be a string.';
    if (Buffer.byteLength(content, 'utf8') > this.maxBytes) return `Error: the content is over ${this.maxBytes} bytes.`;
    if (path.includes('\0')) return 'Error: the path is not valid.';
    // Checked on every platform, so a path that is harmless here cannot be an escape on Windows (drive letters, backslashes).
    if (isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.includes('\\')) {
      return 'Error: the path must be relative to the working folder and use forward slashes.';
    }

    const target = resolve(this.root, path);
    const inside = relative(this.root, target);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return 'Error: the path is outside the working folder.';
    }

    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    } catch (error) {
      return `Error: could not write the file (${error instanceof Error ? error.message : 'unknown error'}).`;
    }
    return `OK: wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${inside.split(sep).join('/')}.`;
  }
}
