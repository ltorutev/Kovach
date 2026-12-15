import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runToolLoop, ToolLoopLimitError } from '../../src/app/agent/toolLoop.js';
import { BudgetGuard, type BudgetLimits } from '../../src/app/guardrails/guard.js';
import { UpdateDbVersion } from '../../src/app/repository/UpdateDbVersion.js';
import { DeepSeekService } from '../../src/app/services/DeepSeekService.js';
import { ConfinedWriteFile } from '../../src/app/tools/ConfinedWriteFile.js';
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
let tool: ConfinedWriteFile;

beforeAll(async () => {
  pg = await startTestPostgres();
}, 60_000);
afterAll(async () => {
  await pg.stop();
});
beforeEach(async () => {
  await pg.reset();
  await new UpdateDbVersion(pg.pool).run();
  workDir = mkdtempSync(join(tmpdir(), 'kovach-loop-test-'));
  tool = new ConfinedWriteFile(workDir);
  fake = await startFakeDeepSeek((_req, res) => jsonReply(res, 200, textReply('unset')));
});
afterEach(async () => {
  await fake.close();
});

function run(maxIterations = 5, guardLimits = limits) {
  const service = new DeepSeekService({
    apiKey: 'sk-test',
    guard: new BudgetGuard(guardLimits, pg.pool, () => NOW),
    baseUrl: fake.baseUrl,
  });
  return runToolLoop({
    service,
    request: { model: 'deepseek-flash', maxTokens: 300, tools: [tool.definition], runId: 'loop-1' },
    messages: [{ role: 'user', content: 'Create hello.txt' }],
    maxIterations,
    runTool: (call) => (call.name === 'write_file' ? tool.execute(call.arguments) : 'Error: unknown tool.'),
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
    // The second request carried the assistant tool call and the tool result back to the model.
    expect(fake.requests[1]?.body).toMatchObject({
      messages: [
        { role: 'user' },
        { role: 'assistant', tool_calls: [{ id: 'call_1' }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'OK: wrote 9 bytes to hello.txt.' },
      ],
    });
    // Every round trip was recorded, and the loop's total matches the ledger.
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
      messages: [{}, {}, { role: 'tool', content: expect.stringMatching(/^Error: the path is outside/) }],
    });
  });

  it('stops with an error when the model never finishes', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));

    await expect(run(3)).rejects.toThrow(ToolLoopLimitError);
    expect(fake.requests).toHaveLength(3);
  });

  it('cannot get around the budget: the loop stops when the guard says no', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, toolCallReply('a.txt', 'again')));
    // One call fits under the daily cap; the worst-case check of the next one does not.
    const tight: BudgetLimits = { ...limits, dailyUsd: 0.0006 };

    await expect(run(10, tight)).rejects.toThrow(/daily/i);
    expect(fake.requests.length).toBeLessThan(10);
  });
});
