import type { TraceLine } from './TraceEvent.js';

const clip = (text: string, max = 90): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};
const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

/** Turns the text of a trace file into a short timeline a person can read. Lines that are not valid are counted, not fatal. */
export function summarizeTrace(fileText: string): string {
  const out: string[] = [];
  let invalid = 0;
  let totalMs = 0;

  for (const raw of fileText.split('\n')) {
    if (raw.trim() === '') continue;
    let line: TraceLine;
    try {
      line = JSON.parse(raw) as TraceLine;
    } catch {
      invalid++;
      continue;
    }

    switch (line.type) {
      case 'run_start':
        out.push(`Run ${line.runId}  model=${line.model}  max rounds=${line.maxIterations}`);
        for (const message of line.messages) out.push(`  ${message.role}: ${clip(message.content ?? '')}`);
        break;
      case 'response': {
        totalMs += line.durationMs;
        const u = line.usage;
        const asked = line.toolCalls.map((call) => call.name).join(', ');
        out.push(
          `Round ${line.iteration}: ${seconds(line.durationMs)}  finish=${line.finishReason}  ` +
            `in(hit/miss)=${u.cacheHitInputTokens}/${u.cacheMissInputTokens}  out=${u.outputTokens}  $${line.usd} (${line.tariff})` +
            (asked === '' ? '' : `  asks: ${asked}`),
        );
        if (line.content !== null && line.content !== '') out.push(`  model: ${clip(line.content)}`);
        break;
      }
      case 'tool_result':
        totalMs += line.durationMs;
        out.push(
          `  tool ${line.name}(${clip(line.arguments, 60)}) → ${clip(line.result)}  [${seconds(line.durationMs)}]`,
        );
        break;
      case 'run_end':
        out.push(
          `End: ${line.iterations} rounds, $${line.totalUsd}, ${seconds(totalMs)} measured. Answer: ${clip(line.content)}`,
        );
        break;
      case 'run_error':
        out.push(`FAILED in round ${line.iteration}: ${line.error}: ${clip(line.message, 200)}`);
        break;
    }
  }

  if (invalid > 0) out.push(`(${invalid} line${invalid === 1 ? '' : 's'} could not be read)`);
  return out.join('\n');
}
