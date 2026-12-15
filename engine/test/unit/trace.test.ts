import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '../../src/app/tracing/TraceEvent.js';
import { JsonlTraceWriter } from '../../src/app/tracing/JsonlTraceWriter.js';
import { summarizeTrace } from '../../src/app/tracing/summarizeTrace.js';
import { trace } from '../../src/trace.js';

const usage = { cacheHitInputTokens: 0, cacheMissInputTokens: 100, outputTokens: 20 };
const events: TraceEvent[] = [
  {
    type: 'run_start',
    runId: 'r1',
    model: 'deepseek-flash',
    maxIterations: 5,
    messages: [{ role: 'user', content: 'Create hello.txt' }],
  },
  {
    type: 'response',
    runId: 'r1',
    iteration: 1,
    finishReason: 'tool_calls',
    content: null,
    toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"hello.txt","content":"Hi"}' }],
    usage,
    usd: 0.000027,
    tariff: 'off_peak',
    durationMs: 1200,
  },
  {
    type: 'tool_result',
    runId: 'r1',
    iteration: 1,
    callId: 'c1',
    name: 'write_file',
    arguments: '{"path":"hello.txt"}',
    result: 'OK: wrote 2 bytes to hello.txt.',
    durationMs: 3,
  },
  {
    type: 'response',
    runId: 'r1',
    iteration: 2,
    finishReason: 'stop',
    content: 'Done.',
    toolCalls: [],
    usage,
    usd: 0.000027,
    tariff: 'off_peak',
    durationMs: 800,
  },
  { type: 'run_end', runId: 'r1', iterations: 2, totalUsd: 0.000054, content: 'Done.' },
];

const tempFile = (name = 'run.jsonl') => join(mkdtempSync(join(tmpdir(), 'kovach-trace-test-')), 'nested', name);

describe('JsonlTraceWriter', () => {
  it('creates the folder and writes one valid JSON object per line, with a timestamp', () => {
    const file = tempFile();
    const writer = new JsonlTraceWriter(file, () => new Date('2026-12-15T20:00:00Z'));
    for (const event of events) writer.write(event);

    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(events.length);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      ts: '2026-12-15T20:00:00.000Z',
      type: 'run_start',
      runId: 'r1',
    });
    expect(lines.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(events.map((e) => e.type));
  });

  it('appends to an existing file instead of replacing it', () => {
    const file = tempFile();
    new JsonlTraceWriter(file).write(events[0] as TraceEvent);
    new JsonlTraceWriter(file).write(events[4] as TraceEvent);
    expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(2);
  });

  it('keeps a message with newlines and quotes on a single line', () => {
    const file = tempFile();
    new JsonlTraceWriter(file).write({
      type: 'run_end',
      runId: 'r',
      iterations: 1,
      totalUsd: 0,
      content: 'line one\nline "two"',
    });
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0] ?? '') as { content: string }).content).toBe('line one\nline "two"');
  });
});

describe('summarizeTrace', () => {
  const text = events.map((event) => JSON.stringify({ ts: 'x', ...event })).join('\n');

  it('shows the rounds, tool calls, costs and the final answer', () => {
    const summary = summarizeTrace(text);
    expect(summary).toContain('Run r1  model=deepseek-flash');
    expect(summary).toContain('user: Create hello.txt');
    expect(summary).toMatch(/Round 1: 1\.20s {2}finish=tool_calls .*asks: write_file/);
    expect(summary).toContain('tool write_file(');
    expect(summary).toContain('OK: wrote 2 bytes to hello.txt.');
    expect(summary).toMatch(/Round 2: 0\.80s {2}finish=stop/);
    expect(summary).toContain('End: 2 rounds, $0.000054');
    expect(summary).toContain('Answer: Done.');
  });

  it('shows a failed run', () => {
    const failed = JSON.stringify({
      ts: 'x',
      type: 'run_error',
      runId: 'r1',
      iteration: 3,
      error: 'BudgetExceededError',
      message: 'daily cap',
    });
    expect(summarizeTrace(failed)).toBe('FAILED in round 3: BudgetExceededError: daily cap');
  });

  it('counts unreadable lines instead of failing, so a trace cut by a crash is still readable', () => {
    const summary = summarizeTrace(`${text}\n{"ts":"x","type":"respo`);
    expect(summary).toContain('End: 2 rounds');
    expect(summary).toContain('(1 line could not be read)');
  });

  it('shortens long text to one line', () => {
    const long = JSON.stringify({
      ts: 'x',
      type: 'run_end',
      runId: 'r',
      iterations: 1,
      totalUsd: 0,
      content: `a\n${'b'.repeat(500)}`,
    });
    const line = summarizeTrace(long);
    expect(line.split('\n')).toHaveLength(1);
    expect(line.length).toBeLessThan(200);
  });
});

describe('trace command', () => {
  it('prints the summary of the given file', () => {
    const file = tempFile();
    const writer = new JsonlTraceWriter(file);
    for (const event of events) writer.write(event);
    const out: string[] = [];

    expect(trace([file], (line) => out.push(line))).toBe(0);
    expect(out.join('\n')).toContain('End: 2 rounds');
  });

  it('fails clearly when the file does not exist', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'kovach-trace-test-')), 'nope.jsonl');
    expect(existsSync(missing)).toBe(false);
    expect(() => trace([missing], () => undefined)).toThrow(/ENOENT/);
    writeFileSync(missing, '');
  });
});
