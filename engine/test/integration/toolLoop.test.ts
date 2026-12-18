import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runToolLoop, ToolLoopLimitError } from '../../src/app/agent/toolLoop.js';
import { BudgetGuard, type BudgetLimits } from '../../src/app/guardrails/guard.js';
import { UpdateDbVersion } from '../../src/app/repository/UpdateDbVersion.js';
import { ChatService } from '../../src/app/services/ChatService.js';
import type { TraceEvent, TraceSink } from '../../src/app/tracing/TraceEvent.js';
import { WorkspaceWriteFile } from '../../src/app/tools/workspace/WriteFile.js';
import { Workspace } from '../../src/app/workspace/Workspace.js';
import { makeRepo, scratchDir } from './gitRepo.js';
import { jsonReply, startFakeDeepSeek, type FakeDeepSeek } from './fakeDeepSeek.js';
import { startTestPostgres, type TestPostgres } from './testPostgres.js';

const NOW = new Date('2026-12-15T12:00:00Z');
const limits: BudgetLimits = {
  dailyUsd: 100,
  monthlyUsd: 1000,
  maxInputTokensPerCall: 100_000,
  maxOutputTokensPerCall: 8_192,
};
const usage = { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 };

const toolCallReply = (path: string, content: string) => ({
  choices: [
    {
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
          },
        ],
      },
    },
  ],
  usage,
});
const textReply = (text: string) => ({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
  usage,
});

let pg: TestPostgres;
let fake: FakeDeepSeek;
let workDir: string;
let tool: WorkspaceWriteFile;

beforeAll(async () => {
  pg = await startTestPostgres();
}, 60_000);
afterAll(async () => {
  await pg.stop();
});
beforeEach(async () => {
  await pg.reset();
  await new UpdateDbVersion(pg.pool).run();
  const repo = makeRepo({ 'README.md': 'test' });
  const ws = Workspace.create({
    repoDir: repo.dir,
    baseCommit: repo.commit,
    dir: join(scratchDir(), 'workspace'),
    branch: `kovach/loop-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    writable: ['**'],
    link: [],
  });
  workDir = ws.root;
  tool = new WorkspaceWriteFile(ws);
  fake = await startFakeDeepSeek((_req, res) => jsonReply(res, 200, textReply('unset')));
});
afterEach(async () => {
  await fake.close();
});

function run(maxIterations = 5, guardLimits = limits, trace?: TraceSink) {
  const service = new ChatService({
    guard: new BudgetGuard(guardLimits, pg.pool, () => NOW),
    providers: { deepseek: { apiKey: 'sk-test', baseUrl: fake.baseUrl } },
  });
  return runToolLoop({
    service,
    ...(trace === undefined ? {} : { trace }),
    request: {
      model: 'deepseek-flash',
      maxTokens: 300,
      tools: [tool.definition],
      projectId: 'fitness-app',
      runId: 'loop-1',
    },
    messages: [{ role: 'user', content: 'Create hello.txt' }],
    maxIterations,
    runTool: (call) => (call.name === 'write_file' ? tool.run(call.arguments) : 'Error: unknown tool.'),
  });
}

describe('runToolLoop', () => {
  it('runs the requested tool, feeds the result back and stops on a text answer', async () => {
    let call = 0;
    fake.respondWith((_req, res) =>
      jsonReply(res, 200, ++call === 1 ? toolCallReply('hello.txt', 'Hi there!') : textReply('Done.')),
    );

    const result = await run();

    expect(result.content).toBe('Done.');
    expect(result.iterations).toBe(2);
    expect(readFileSync(join(workDir, 'hello.txt'), 'utf8')).toBe('Hi there!');

    expect(fake.requests[1]?.body).toMatchObject({
      messages: [
        { role: 'user' },
        { role: 'assistant', tool_calls: [{ id: 'call_1' }] },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: 'OK: created hello.txt (9 bytes). From now on change it with edit_file.',
        },
      ],
    });

    const { rows } = await pg.pool.query('SELECT count(*)::int AS n, sum(usd)::float8 AS usd FROM spend_events');
    expect(rows[0].n).toBe(2);
    expect(result.totalUsd).toBeCloseTo(rows[0].usd, 12);
  });

  it('tells the model when its tool call was refused, and nothing is written outside', async () => {
    let call = 0;
    fake.respondWith((_req, res) =>
      jsonReply(res, 200, ++call === 1 ? toolCallReply('../escape.txt', 'x') : textReply('Sorry.')),
    );

    await run();

    expect(fake.requests[1]?.body).toMatchObject({
      messages: [
        {},
        {},
        {
          role: 'tool',
          content: expect.stringMatching(/^Error \(forbidden\): "\.\.\/escape\.txt" is outside the repo/),
        },
      ],
    });
  });

  it('stops with an error when the model never finishes', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));

    await expect(run(3)).rejects.toThrow(ToolLoopLimitError);
    expect(fake.requests).toHaveLength(3);
  });

  it('cannot get around the budget: the loop stops when the guard says no', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));

    const tight: BudgetLimits = { ...limits, dailyUsd: 0.0006 };

    await expect(run(10, tight)).rejects.toThrow(/daily/i);
    expect(fake.requests.length).toBeLessThan(10);
  });

  describe('trace', () => {
    const recorder = () => {
      const events: TraceEvent[] = [];
      return { events, sink: { write: (event: TraceEvent) => void events.push(event) } };
    };

    it('records the start, every answer, every tool result and the end, in order', async () => {
      let call = 0;
      fake.respondWith((_req, res) =>
        jsonReply(res, 200, ++call === 1 ? toolCallReply('hello.txt', 'Hi') : textReply('Done.')),
      );
      const { events, sink } = recorder();

      const result = await run(5, limits, sink);

      expect(events.map((event) => event.type)).toEqual([
        'run_start',
        'response',
        'tool_result',
        'response',
        'run_end',
      ]);
      expect(events[0]).toMatchObject({
        runId: 'loop-1',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'Create hello.txt' }],
      });
      expect(events[1]).toMatchObject({
        iteration: 1,
        finishReason: 'tool_calls',
        toolCalls: [{ name: 'write_file' }],
      });
      expect(events[2]).toMatchObject({
        name: 'write_file',
        result: 'OK: created hello.txt (2 bytes). From now on change it with edit_file.',
      });
      expect(events[4]).toMatchObject({ iterations: 2, content: 'Done.' });
      expect(events[4]).toMatchObject({ totalUsd: result.totalUsd });
    });

    it('records the cost of each answer so the trace adds up to the ledger', async () => {
      let call = 0;
      fake.respondWith((_req, res) =>
        jsonReply(res, 200, ++call === 1 ? toolCallReply('a.txt', 'x') : textReply('Done.')),
      );
      const { events, sink } = recorder();
      await run(5, limits, sink);

      const traced = events.flatMap((event) => (event.type === 'response' ? [event.usd] : []));
      const { rows } = await pg.pool.query('SELECT sum(usd)::float8 AS usd FROM spend_events');
      expect(traced.reduce((a, b) => a + b, 0)).toBeCloseTo(rows[0].usd, 12);
    });

    it('ends the run with budget (iterations) when the model never finishes', async () => {
      fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));
      const { events, sink } = recorder();

      await expect(run(2, limits, sink)).rejects.toThrow(ToolLoopLimitError);

      expect(events.at(-1)).toMatchObject({
        type: 'run_end',
        stopReason: 'budget',
        stopDetail: 'iterations',
        iterations: 2,
      });
    });

    it('ends the run with budget (usd) when the guard stops it', async () => {
      fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));
      const { events, sink } = recorder();

      await expect(run(10, { ...limits, dailyUsd: 0.0006 }, sink)).rejects.toThrow(/daily/i);

      expect(events.at(-1)).toMatchObject({ type: 'run_end', stopReason: 'budget', stopDetail: 'usd' });
    });

    it('never contains the API key', async () => {
      fake.respondWith((_req, res) => jsonReply(res, 200, textReply('Done.')));
      const { events, sink } = recorder();
      await run(5, limits, sink);
      expect(JSON.stringify(events)).not.toContain('sk-test');
    });
  });
});
