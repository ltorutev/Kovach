import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TraceEvent, TraceLine, TraceSink } from './TraceEvent.js';

/**
 * Appends one JSON object per line to a file. Each write is synchronous, so a crash loses nothing that was already
 * reported, and a line is never half-written between two events.
 */
export class JsonlTraceWriter implements TraceSink {
  constructor(
    readonly filePath: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  write(event: TraceEvent): void {
    const line: TraceLine = { ts: this.now().toISOString(), ...event };
    appendFileSync(this.filePath, `${JSON.stringify(line)}\n`, 'utf8');
  }
}
