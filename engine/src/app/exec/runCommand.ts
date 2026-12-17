import { spawn, spawnSync } from 'node:child_process';
import type { Command } from '../contract/common.js';

const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'TZ',
];

export interface CommandRun {
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;

  output: string;
  durationMs: number;
}

export interface RunCommandOptions {
  cwd: string;

  maxOutputChars?: number;
}

// NOT a sandbox: the command runs with the rights of the user who runs Kovach, network and files included.
export function runCommand(command: Command, options: RunCommandOptions): Promise<CommandRun> {
  const [program, ...args] = command.argv;
  if (program !== 'node') throw new Error(`Only node commands run: ${command.name} starts with ${program ?? '?'}.`);
  const maxChars = options.maxOutputChars ?? 20_000;
  const env: NodeJS.ProcessEnv = { CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  for (const name of ENV_ALLOWLIST) if (process.env[name] !== undefined) env[name] = process.env[name];

  const startedAt = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,

      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let head = '';
    let tail = '';
    let total = 0;
    const keep = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      total += text.length;
      if (head.length < maxChars / 2) {
        const room = maxChars / 2 - head.length;
        head += text.slice(0, room);
        tail = (tail + text.slice(room)).slice(-maxChars / 2);
      } else {
        tail = (tail + text).slice(-maxChars / 2);
      }
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, command.timeoutMs);

    const finish = (exitCode: number | null, extra = '') => {
      clearTimeout(timer);
      const shown = head.length + tail.length;
      const output =
        total > shown
          ? `${head}\n[output truncated: ${total - shown} of ${total} characters not shown]\n${tail}`
          : head + tail;
      resolve({
        exitCode,
        timedOut,
        passed: !timedOut && exitCode === 0,
        output:
          `${output}${extra}${timedOut ? `\n[timed out after ${command.timeoutMs} ms: process tree ended]` : ''}`.trim(),
        durationMs: Math.round(performance.now() - startedAt),
      });
    };
    child.on('error', (error) => finish(null, `\n[could not start: ${error.message}]`));
    child.on('close', (code) => finish(code));
  });
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {}
}
