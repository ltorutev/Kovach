import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { toolError, type ToolResult } from '../contract/tools.js';

export interface WorkspacePath {
  rel: string;
  abs: string;
}

export function resolveWorkspacePath(root: string, path: string): WorkspacePath | ToolResult {
  if (path.trim() === '' || path.includes('\0')) return toolError('invalid_args', 'the path is empty or not valid.');
  if (isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.includes('\\')) {
    return toolError('forbidden', `"${path}" must be relative to the repo root and use forward slashes.`);
  }
  const abs = resolve(root, path);
  const inside = relative(root, abs);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return toolError('forbidden', `"${path}" is outside the repo.`);
  }
  const parts = inside === '' ? [] : inside.split(sep);
  if (parts[0] === '.git') return toolError('forbidden', `"${path}" is inside .git.`);

  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch {
      break;
    }
    if (isLink) return toolError('forbidden', `"${path}" goes through a link; links are not followed.`);
  }
  return { rel: parts.join('/'), abs };
}

export function isToolResult(value: WorkspacePath | ToolResult): value is ToolResult {
  return 'ok' in value;
}
