import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startRunTracing } from '../../src/app/tracing/runTracing.js';
import { MAX_ATTRIBUTE_CHARS, REDACTED } from '../../src/app/tracing/redact.js';
import { parseTrace, summarizeTrace, type TraceSpan } from '../../src/app/tracing/summarizeTrace.js';
import type { TraceEvent } from '../../src/app/tracing/TraceEvent.js';
import { trace } from '../../src/trace.js';

const SECRET = 'sk-canary-1234567890';
const usage = { cacheHitInputTokens: 40, cacheMissInputTokens: 60, outputTokens: 20 };
const longContent = 'x'.repeat(MAX_ATTRIBUTE_CHARS + 500);

const events: TraceEvent[] = [
  {
    type: 'run_start',
    runId: 'r1',
    model: 'deepseek-flash',
    maxIterations: 5,
    messages: [{ role: 'user', content: `Create hello.txt. Do not leak ${SECRET}.` }],
  },
  {
    type: 'response',
    runId: 'r1',
    iteration: 1,
    model: 'deepseek-flash',
    responseModel: 'deepseek-v4.1-flash-1214',
    finishReason: 'tool_calls',
    content: null,
    toolCalls: [
      { id: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: longContent }) },
    ],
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
    arguments: JSON.stringify({ path: 'hello.txt', content: longContent, token: SECRET }),
    result: 'OK: wrote 2500 bytes to hello.txt.',
    durationMs: 3,
  },
  {
    type: 'response',
    runId: 'r1',
    iteration: 2,
    model: 'deepseek-flash',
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

const tempDir = () => mkdtempSync(join(tmpdir(), 'kovach-trace-test-'));

async function record(list: TraceEvent[], options: { otlpEndpoint?: string; warn?: (m: string) => void } = {}) {
  const runsDir = tempDir();
  const tracing = startRunTracing({
    projectId: 'fitness-app',
    runId: 'r1',
    runsDir,
    secrets: [SECRET],
    warn: options.warn ?? (() => undefined),
    viewerExportTimeoutMs: 500,
    ...(options.otlpEndpoint === undefined ? {} : { otlpEndpoint: options.otlpEndpoint }),
  });
  for (const event of list) tracing.sink.write(event);
  await tracing.shutdown();
  const text = readFileSync(tracing.traceFile, 'utf8');
  return { runsDir, tracing, text, messages: readFileSync(tracing.messagesFile, 'utf8'), ...parseTrace(text) };
}

const byName = (spans: TraceSpan[], prefix: string) => spans.filter((s) => s.name.startsWith(prefix));

describe('OpenTelemetry trace of a run', () => {
  it('writes one OTLP JSON line per span, in runs/<project>/<run>/trace.jsonl', async () => {
    const { tracing, text, spans, invalid } = await record(events);
    expect(tracing.traceFile).toMatch(/fitness-app[\\/]r1[\\/]trace\.jsonl$/);
    expect(invalid).toBe(0);
    expect(text.trim().split('\n')).toHaveLength(spans.length);
    expect(spans.map((s) => s.name)).toEqual([
      'factory.run',
      'agent.iteration',
      'chat deepseek-flash',
      'execute_tool write_file',
      'agent.iteration',
      'chat deepseek-flash',
    ]);
  });

  it('builds the tree run → iteration → chat/tool, with kovach.seq in start order', async () => {
    const { spans } = await record(events);
    const [root, it1, chat1, tool1, it2, chat2] = spans;
    expect(root?.parentSpanId).toBeUndefined();
    expect(it1?.parentSpanId).toBe(root?.spanId);
    expect(it2?.parentSpanId).toBe(root?.spanId);
    expect(chat1?.parentSpanId).toBe(it1?.spanId);
    expect(tool1?.parentSpanId).toBe(it1?.spanId);
    expect(chat2?.parentSpanId).toBe(it2?.spanId);
    expect(spans.map((s) => s.attributes['kovach.seq'])).toEqual([0, 1, 2, 3, 4, 5]);
    // No orphans: every parent is in the file.
    const ids = new Set(spans.map((s) => s.spanId));
    const orphans = spans.filter((s) => s.parentSpanId !== undefined && !ids.has(s.parentSpanId));
    expect(orphans).toEqual([]);
  });

  it('names the project in the resource, which is where Phoenix reads it over gRPC', async () => {
    const { spans } = await record(events);
    expect(spans[0]?.resource).toMatchObject({
      'service.name': 'kovach',
      'openinference.project.name': 'fitness-app',
      'kovach.project.id': 'fitness-app',
      'kovach.run.id': 'r1',
    });
  });

  it('puts GenAI tokens, DeepSeek cache, cost and the exact model on each chat span', async () => {
    const { spans } = await record(events);
    const [chat1, chat2] = byName(spans, 'chat ');
    expect(chat1?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'deepseek',
      'gen_ai.request.model': 'deepseek-flash',
      'gen_ai.response.model': 'deepseek-v4.1-flash-1214',
      'gen_ai.response.finish_reasons': ['tool_calls'],
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.cache_read.input_tokens': 40,
      'gen_ai.usage.output_tokens': 20,
      'kovach.cache.hit_tokens': 40,
      'kovach.cache.miss_tokens': 60,
      'kovach.cost.usd': 0.000027,
      'kovach.cost.tariff': 'off_peak',
    });
    expect(chat1?.attributes['kovach.prompt.sha256']).toMatch(/^[0-9a-f]{64}$/);
    // The second call saw a longer conversation, so its prompt hash differs.
    expect(chat2?.attributes['kovach.prompt.sha256']).not.toBe(chat1?.attributes['kovach.prompt.sha256']);
    expect(chat2?.attributes['kovach.prompt.message_count']).toBe(3);
    // Start is the end minus the reported duration.
    expect((chat1?.endMs ?? 0) - (chat1?.startMs ?? 0)).toBe(1200);
  });

  it('closes the run with its stop reason, rounds and total cost', async () => {
    const { spans } = await record(events);
    expect(spans[0]?.attributes).toMatchObject({
      'kovach.run.stop_reason': 'completed',
      'kovach.run.iterations': 2,
      'kovach.run.cost.usd': 0.000054,
      'kovach.schema_version': 2,
    });
  });

  it('truncates long tool arguments in the span and keeps the full text in messages.jsonl', async () => {
    const { spans, messages } = await record(events);
    const tool = byName(spans, 'execute_tool ')[0];
    const args = String(tool?.attributes['gen_ai.tool.call.arguments']);
    expect(args.length).toBeLessThan(MAX_ATTRIBUTE_CHARS + 100);
    expect(args).toMatch(/more characters\]$/);
    expect(tool?.attributes['kovach.truncated']).toBe(true);
    expect(messages).toContain(longContent);
    const lines = messages
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { role: string; seq: number });
    expect(lines.map((l) => l.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('never writes a secret, neither in the trace nor in the messages', async () => {
    const { text, messages } = await record(events);
    expect(text).not.toContain(SECRET);
    expect(messages).not.toContain(SECRET);
    expect(messages).toContain(REDACTED);
  });

  it('marks the run as failed, with the error type, when the loop fails', async () => {
    const failed: TraceEvent[] = [
      ...events.slice(0, 3),
      { type: 'run_error', runId: 'r1', iteration: 1, error: 'BudgetExceededError', message: `Daily budget ${SECRET}` },
    ];
    const { spans, text } = await record(failed);
    expect(spans[0]?.status.code).toBe(2);
    expect(spans[0]?.attributes).toMatchObject({
      'kovach.run.stop_reason': 'error',
      'error.type': 'BudgetExceededError',
    });
    expect(byName(spans, 'agent.iteration')[0]?.status.code).toBe(2);
    expect(text).not.toContain(SECRET);
  });

  it('finishes the run and warns once when the viewer is down; the file stays complete', async () => {
    const port = await closedPort();
    const warnings: string[] = [];
    const { spans } = await record(events, { otlpEndpoint: `http://127.0.0.1:${port}`, warn: (m) => warnings.push(m) });
    expect(spans).toHaveLength(6);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/not receiving spans/);
  }, 20_000);

  it('refuses project or run ids that are not safe folder names', () => {
    const base = { runsDir: tempDir(), secrets: [], warn: () => undefined };
    expect(() => startRunTracing({ ...base, projectId: '../etc', runId: 'r1' })).toThrow(/folder name/);
    expect(() => startRunTracing({ ...base, projectId: 'fitness-app', runId: 'a/b' })).toThrow(/folder name/);
  });
});

const reviewedRun: TraceEvent[] = [
  { type: 'run_start', runId: 'r1', model: 'deepseek-flash', maxIterations: 4, maxAttempts: 5, messages: [] },
  { type: 'attempt_start', runId: 'r1', attempt: 1, messages: [{ role: 'user', content: 'Write chest.json.' }] },
  { ...(events[1] as Extract<TraceEvent, { type: 'response' }>), iteration: 1 },
  {
    type: 'validation',
    runId: 'r1',
    attempt: 1,
    command: 'node catalogCheck.js <copy>',
    exitCode: 1,
    passed: false,
    output: `- exercises/chest.json: bad id ${SECRET}`,
    durationMs: 50,
  },
  { type: 'attempt_start', runId: 'r1', attempt: 2, messages: [{ role: 'user', content: 'Fix it.' }] },
  { ...(events[3] as Extract<TraceEvent, { type: 'response' }>), iteration: 2 },
  {
    type: 'validation',
    runId: 'r1',
    attempt: 2,
    command: 'node catalogCheck.js <copy>',
    exitCode: 0,
    passed: true,
    output: 'Catalog OK',
    durationMs: 40,
  },
  {
    type: 'review',
    runId: 'r1',
    attempt: 2,
    model: 'deepseek-v4-pro',
    responseModel: 'deepseek-v4-pro-1214',
    messages: [{ role: 'user', content: 'Review this.' }],
    content: '{"issues":[]}',
    finishReason: 'stop',
    valid: true,
    blockingIssues: 0,
    minorIssues: 1,
    discardedIssues: 0,
    usage,
    usd: 0.0002,
    tariff: 'off_peak',
    durationMs: 900,
  },
  {
    type: 'run_end',
    runId: 'r1',
    iterations: 2,
    totalUsd: 0.000254,
    content: 'Done.',
    stopReason: 'completed',
    attempts: 2,
  },
];

describe('trace of a run with attempts (reviewLoop)', () => {
  it('builds run → attempt → iteration/validation/review', async () => {
    const { spans } = await record(reviewedRun);
    expect(spans.map((s) => s.name)).toEqual([
      'factory.run',
      'agent.attempt',
      'agent.iteration',
      'chat deepseek-flash',
      'validation.run',
      'agent.attempt',
      'agent.iteration',
      'chat deepseek-flash',
      'validation.run',
      'agent.review',
    ]);
    const [root, attempt1, iteration1, , check1, attempt2, , , check2, review] = spans;
    expect(attempt1?.parentSpanId).toBe(root?.spanId);
    expect(iteration1?.parentSpanId).toBe(attempt1?.spanId);
    expect(check1?.parentSpanId).toBe(attempt1?.spanId);
    expect(review?.parentSpanId).toBe(attempt2?.spanId);
    expect(check1?.status.code).toBe(2);
    expect(check2?.status.code).toBeUndefined();
    expect(check1?.attributes).toMatchObject({ 'kovach.validation.passed': false, 'kovach.validation.exit_code': 1 });
    expect(String(check1?.attributes['kovach.validation.output'])).not.toContain(SECRET);
    expect(review?.attributes).toMatchObject({
      'gen_ai.request.model': 'deepseek-v4-pro',
      'kovach.review.blocking_issues': 0,
      'kovach.review.minor_issues': 1,
      'kovach.cost.usd': 0.0002,
    });
    expect(root?.attributes).toMatchObject({
      'kovach.run.stop_reason': 'completed',
      'kovach.run.attempts': 2,
      'kovach.run.max_attempts': 5,
    });
  });

  it("keeps the reviewer's messages in messages.jsonl, apart from the executor's", async () => {
    const { messages } = await record(reviewedRun);
    const lines = messages
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { agent?: string; content: string | null });
    expect(lines.filter((l) => l.agent === 'reviewer').map((l) => l.content)).toEqual([
      'Review this.',
      '{"issues":[]}',
    ]);
    expect(lines.some((l) => l.content === 'Fix it.')).toBe(true);
  });

  it('shows attempts, checks and reviews in the summary', async () => {
    const summary = summarizeTrace((await record(reviewedRun)).text);
    expect(summary).toContain('max attempts=5');
    expect(summary).toMatch(/Attempt 1:\n.*\n {2}check FAILED \(exit 1\)/);
    expect(summary).toMatch(/ {2}review by deepseek-v4-pro-1214: 0 blocking, 1 minor/);
    expect(summary).toMatch(/End \(completed\): 2 attempts, 2 rounds/);
  });
});

describe('summarizeTrace', () => {
  it('shows the run as a short timeline', async () => {
    const { text } = await record(events);
    const summary = summarizeTrace(text);
    expect(summary).toMatch(/^Run r1 {2}project=fitness-app {2}model=deepseek-flash {2}max rounds=5/);
    expect(summary).toMatch(
      /Round 1: 1\.20s {2}finish=tool_calls {2}in\(hit\/miss\)=40\/60 {2}out=20 {2}\$0\.000027 \(off_peak\) {2}answered by deepseek-v4\.1-flash-1214/,
    );
    expect(summary).toMatch(/ {2}tool write_file\(.*\) → OK: wrote 2500 bytes/);
    expect(summary).toMatch(/End \(completed\): 2 rounds, \$0\.000054/);
  });

  it('counts unreadable lines instead of failing', () => {
    expect(summarizeTrace('not json\n\n')).toBe('(1 line could not be read)');
  });
});

describe('npm run trace', () => {
  it('shows the newest run of any project', async () => {
    const { runsDir, text } = await record(events);
    const older = join(runsDir, 'time-control', 'r0');
    mkdirSync(older, { recursive: true });
    writeFileSync(join(older, 'trace.jsonl'), text);
    utimesSync(join(older, 'trace.jsonl'), new Date(0), new Date(0));
    const lines: string[] = [];
    expect(trace([], (l) => lines.push(l), runsDir)).toBe(0);
    expect(lines[0]).toMatch(/fitness-app[\\/]r1[\\/]trace\.jsonl$/);
  });

  it('says so when there are no runs', () => {
    const lines: string[] = [];
    expect(trace([], (l) => lines.push(l), tempDir())).toBe(1);
    expect(lines[0]).toMatch(/No traces/);
  });
});

function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
