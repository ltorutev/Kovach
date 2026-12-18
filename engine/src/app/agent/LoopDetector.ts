import { createHash } from 'node:crypto';
import type { Limits } from '../contract/agentTask.js';
import type { ToolResult } from '../contract/tools.js';
import type { ToolCall } from '../services/ChatService.js';
import { LoopDetectedError } from './errors.js';

export class LoopDetector {
  private readonly calls = new Map<string, number>();
  private lastError: string | undefined;
  private errorsInARow = 0;
  private roundsWithoutProgress = 0;
  private progressThisRound = false;
  private roundOpen = false;
  private readonly validationResults = new Map<string, string>();
  private readonly lookedUp = new Set<string>();

  private version = 0;

  constructor(private readonly limits: Limits['loop']) {}

  startRound(): void {
    if (this.roundOpen) {
      this.roundsWithoutProgress = this.progressThisRound ? 0 : this.roundsWithoutProgress + 1;
      if (this.roundsWithoutProgress >= this.limits.noProgress) {
        throw new LoopDetectedError(
          'no_progress',
          `${this.roundsWithoutProgress} rounds in a row without changing a file, reading or searching something new, or getting a new validation result.`,
        );
      }
    }
    this.roundOpen = true;
    this.progressThisRound = false;
  }

  beforeCall(call: ToolCall): void {
    const key = createHash('sha256')
      .update(`${this.version}\0${call.name}\0${normalizeArgs(call.arguments)}`)
      .digest('hex');
    const seen = (this.calls.get(key) ?? 0) + 1;
    this.calls.set(key, seen);
    if (seen >= this.limits.sameCall) {
      throw new LoopDetectedError(
        'same_call',
        `${call.name} was called ${seen} times with the same arguments and no file changed in between.`,
      );
    }
  }

  afterCall(call: ToolCall, result: ToolResult, mutates: boolean): void {
    if (!result.ok) {
      const key = `${call.name}:${result.error.code}:${result.error.message}`;
      this.errorsInARow = key === this.lastError ? this.errorsInARow + 1 : 1;
      this.lastError = key;
      if (this.errorsInARow >= this.limits.sameError) {
        throw new LoopDetectedError(
          'same_error',
          `${call.name} failed ${this.errorsInARow} times in a row: ${result.error.message}`,
        );
      }
      return;
    }
    this.errorsInARow = 0;
    this.lastError = undefined;
    const lookup = `${call.name}\0${normalizeArgs(call.arguments)}`;
    if (!mutates && !this.lookedUp.has(lookup)) {
      this.lookedUp.add(lookup);
      this.progressThisRound = true;
    }
    if (mutates) {
      this.progressThisRound = true;
      this.version++;
    }
  }

  validationResult(name: string, passed: boolean, output: string): void {
    const digest = createHash('sha256')
      .update(`${String(passed)}\0${output}`)
      .digest('hex');
    if (this.validationResults.get(name) !== digest) this.progressThisRound = true;
    this.validationResults.set(name, digest);
  }
}

function normalizeArgs(json: string): string {
  try {
    return JSON.stringify(sortKeys(JSON.parse(json)));
  } catch {
    return json;
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, sortKeys(v)]),
  );
}
