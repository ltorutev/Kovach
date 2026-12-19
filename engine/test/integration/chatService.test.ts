import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BudgetExceededError, BudgetGuard, type BudgetLimits } from '../../src/app/guardrails/guard.js';
import { PRICE_TABLE, type ModelId } from '../../src/app/guardrails/pricing.js';
import { UpdateDbVersion } from '../../src/app/repository/UpdateDbVersion.js';
import { ChatService, type ChatRequest } from '../../src/app/services/ChatService.js';
import { jsonReply, startFakeDeepSeek, type FakeDeepSeek } from './fakeDeepSeek.js';
import { startTestPostgres, type TestPostgres } from './testPostgres.js';

const API_KEY = 'sk-test-key-123';

const NOW = new Date('2026-12-15T12:00:00Z');
const limits: BudgetLimits = {
  dailyUsd: 100,
  monthlyUsd: 1000,
  maxInputTokensPerCall: 100_000,
  maxOutputTokensPerCall: 8_192,
};

const request: ChatRequest = {
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: 'Say hello.' }],
  maxTokens: 500,
  projectId: 'fitness-app',
  runId: 'run-1',
};

const answer = (message: Record<string, unknown> = { role: 'assistant', content: 'Hello!' }, usage?: unknown) => ({
  id: 'chatcmpl-1',
  choices: [{ index: 0, finish_reason: 'stop', message }],
  usage: usage ?? {
    prompt_tokens: 1000,
    completion_tokens: 200,
    prompt_cache_hit_tokens: 400,
    prompt_cache_miss_tokens: 600,
  },
});

let pg: TestPostgres;
let fake: FakeDeepSeek;

beforeAll(async () => {
  pg = await startTestPostgres();
}, 60_000);

afterAll(async () => {
  await pg.stop();
});

beforeEach(async () => {
  await pg.reset();
  await new UpdateDbVersion(pg.pool).run();
  fake = await startFakeDeepSeek((_req, res) => jsonReply(res, 200, answer()));
});

afterEach(async () => {
  await fake.close();
});

function service(overrides: { baseUrl?: string; timeoutMs?: number; limits?: BudgetLimits } = {}): ChatService {
  const connection = { apiKey: API_KEY, baseUrl: overrides.baseUrl ?? fake.baseUrl };
  return new ChatService({
    guard: new BudgetGuard(overrides.limits ?? limits, pg.pool, () => NOW),
    providers: { deepseek: connection, openai: connection, openrouter: connection },
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
  });
}

async function spendRows(): Promise<
  {
    output_tokens: string;
    cache_hit_input_tokens: string;
    cache_miss_input_tokens: string;
    usd: string;
    run_id: string | null;
  }[]
> {
  const { rows } = await pg.pool.query('SELECT * FROM spend_events ORDER BY id');
  return rows;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject.');
}

describe('ChatService', () => {
  it('returns the answer and records what the call cost', async () => {
    const result = await service().chatCompletion(request);

    expect(result.content).toBe('Hello!');
    expect(result.finishReason).toBe('stop');
    expect(result.toolCalls).toEqual([]);

    expect(result.spend.usd).toBeCloseTo(0.0002112, 10);

    const rows = await spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      run_id: 'run-1',
      cache_hit_input_tokens: '400',
      cache_miss_input_tokens: '600',
      output_tokens: '200',
    });
  });

  it('sends the request the API expects: auth, model, max_tokens, thinking off, no streaming', async () => {
    await service().chatCompletion(request);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({ method: 'POST', url: '/chat/completions' });
    expect(fake.requests[0]?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(fake.requests[0]?.body).toEqual({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'Say hello.' }],
      max_tokens: 500,
      thinking: { type: 'disabled' },
      stream: false,
    });
  });

  it('asks for JSON output only when requested', async () => {
    await service().chatCompletion({ ...request, responseFormat: 'json_object' });
    expect(fake.requests[0]?.body).toMatchObject({ response_format: { type: 'json_object' } });
  });

  it('turns thinking on only when asked', async () => {
    await service().chatCompletion({ ...request, thinking: true });
    expect(fake.requests[0]?.body).toMatchObject({ thinking: { type: 'enabled' } });
  });

  it('sends tools and tool results in the API format and parses the tool calls it gets back', async () => {
    fake.respondWith((_req, res) =>
      jsonReply(
        res,
        200,
        answer({
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          ],
        }),
      ),
    );

    const result = await service().chatCompletion({
      ...request,
      messages: [
        { role: 'user', content: 'Read a.ts' },
        { role: 'assistant', content: null, toolCalls: [{ id: 'c0', name: 'list_files', arguments: '{}' }] },
        { role: 'tool', content: 'a.ts', toolCallId: 'c0' },
      ],
      tools: [{ name: 'read_file', description: 'Reads a file', parameters: { type: 'object', properties: {} } }],
      toolChoice: { name: 'read_file' },
    });

    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' }]);
    expect(fake.requests[0]?.body).toMatchObject({
      messages: [
        { role: 'user', content: 'Read a.ts' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c0', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
        },
        { role: 'tool', content: 'a.ts', tool_call_id: 'c0' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'read_file', description: 'Reads a file', parameters: { type: 'object', properties: {} } },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'read_file' } },
    });
  });

  it('reads the cache split when the API nests it under prompt_tokens_details', async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 900 } };
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, usage)));
    const result = await service().chatCompletion(request);
    expect(result.spend.usage).toEqual({ cacheHitInputTokens: 900, cacheMissInputTokens: 100, outputTokens: 10 });
  });

  it('prices every input token as a cache miss when the split is missing', async () => {
    fake.respondWith((_req, res) =>
      jsonReply(res, 200, answer(undefined, { prompt_tokens: 1000, completion_tokens: 10 })),
    );
    const result = await service().chatCompletion(request);
    expect(result.spend.usage).toEqual({ cacheHitInputTokens: 0, cacheMissInputTokens: 1000, outputTokens: 10 });
  });

  it.each([
    ['is missing', undefined],
    ['is not an object', 'lots'],
    ['has a negative count', { prompt_tokens: 100, completion_tokens: -5 }],
    ['has a fractional count', { prompt_tokens: 100.5, completion_tokens: 5 }],
    ['has no output count', { prompt_tokens: 100 }],
  ])('records the worst case, never zero, when usage %s', async (_label, usage) => {
    fake.respondWith((_req, res) => jsonReply(res, 200, { ...answer(), usage }));
    const result = await service().chatCompletion(request);

    expect(result.content).toBe('Hello!');
    expect(result.spend.usage.outputTokens).toBe(request.maxTokens);
    expect(result.spend.usage.cacheHitInputTokens).toBe(0);
    expect(result.spend.usage.cacheMissInputTokens).toBeGreaterThan(0);
    expect(await spendRows()).toHaveLength(1);
  });

  it('does not retry on an API error, records nothing and names the status', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 500, { error: { message: 'boom' } }));
    const error = await rejection(service().chatCompletion(request));

    expect(error).toMatchObject({ kind: 'api', status: 500 });
    expect(fake.requests).toHaveLength(1);
    expect(await spendRows()).toHaveLength(0);
  });

  it('never puts the API key in an error', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 401, { error: { message: 'Authentication Fails' } }));
    const error = await rejection(service().chatCompletion(request));
    expect(error).toMatchObject({ kind: 'api', status: 401 });
    expect(String(error)).not.toContain(API_KEY);
  });

  it('records the worst case when DeepSeek does not answer in time', async () => {
    fake.respondWith(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      jsonReply(res, 200, answer());
    });
    const error = await rejection(service({ timeoutMs: 100 }).chatCompletion(request));

    expect(error).toMatchObject({ kind: 'timeout' });
    const rows = await spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ output_tokens: String(request.maxTokens), cache_hit_input_tokens: '0' });
  });

  it('records nothing when the request never gets through', async () => {
    const deadUrl = fake.baseUrl;
    await fake.close();
    const error = await rejection(service({ baseUrl: deadUrl }).chatCompletion(request));

    expect(error).toMatchObject({ kind: 'network' });
    expect(await spendRows()).toHaveLength(0);
    fake = await startFakeDeepSeek((_req, res) => jsonReply(res, 200, answer()));
  });

  it('records the worst case when a 200 answer is not JSON', async () => {
    fake.respondWith((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>gateway</html>');
    });
    const error = await rejection(service().chatCompletion(request));

    expect(error).toMatchObject({ kind: 'response', status: 200 });
    expect(await spendRows()).toHaveLength(1);
  });

  it('records the usage even when the rest of the answer is malformed', async () => {
    fake.respondWith((_req, res) =>
      jsonReply(res, 200, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } }),
    );
    const error = await rejection(service().chatCompletion(request));

    expect(error).toMatchObject({ kind: 'response' });
    const rows = await spendRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cache_miss_input_tokens: '50', output_tokens: '7' });
  });

  it('makes no request when the budget is exhausted', async () => {
    const tiny: BudgetLimits = { ...limits, dailyUsd: 0.00001 };
    const error = await rejection(service({ limits: tiny }).chatCompletion(request));

    expect(error).toBeInstanceOf(BudgetExceededError);
    expect(error).toMatchObject({ scope: 'daily' });
    expect(fake.requests).toHaveLength(0);
  });

  it('makes no request when max_tokens is over the per-call limit', async () => {
    const error = await rejection(
      service().chatCompletion({ ...request, maxTokens: limits.maxOutputTokensPerCall + 1 }),
    );

    expect(error).toMatchObject({ scope: 'output_tokens' });
    expect(fake.requests).toHaveLength(0);
  });

  it('refuses to be built without an API key', () => {
    const guard = new BudgetGuard(limits, pg.pool);
    expect(() => new ChatService({ guard, providers: { deepseek: { apiKey: '  ' } } })).toThrow(/API key/);
    expect(() => new ChatService({ guard, providers: {} })).toThrow(/at least one provider/);
  });
});

describe('ChatService with OpenAI and OpenRouter', () => {
  const openaiUsage = {
    prompt_tokens: 1000,
    completion_tokens: 200,
    prompt_tokens_details: { cached_tokens: 400 },
  };

  it('talks to OpenAI with its model name and max_completion_tokens, without thinking', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, openaiUsage)));
    const result = await service().chatCompletion({
      ...request,
      model: 'gpt-6.1-terra',
      responseFormat: 'json_object',
    });

    expect(fake.requests[0]?.body).toEqual({
      model: 'gpt-6.1-terra',
      messages: [{ role: 'user', content: 'Say hello.' }],
      max_completion_tokens: 500,
      stream: false,
      response_format: { type: 'json_object' },
    });

    expect(result.spend).toMatchObject({ provider: 'openai', tariff: 'flat' });
    expect(result.spend.usd).toBeCloseTo((400 * 0.05 + 600 * 1 + 200 * 5) / 1e6, 12);
  });

  it('turns reasoning off for OpenAI when tools are offered, because the API refuses both together', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, openaiUsage)));
    const tool = { name: 'search', description: 'Search the repo.', parameters: { type: 'object', properties: {} } };
    await service().chatCompletion({ ...request, model: 'gpt-6.1-terra', tools: [tool] });
    await service().chatCompletion({ ...request, model: 'gpt-6.1-terra' });

    expect(fake.requests[0]?.body).toMatchObject({ reasoning_effort: 'none' });
    expect(fake.requests[1]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('sends OpenRouter the provider-prefixed model and records the cost it reports', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, { ...openaiUsage, cost: 0.00421 })));
    const result = await service().chatCompletion({ ...request, model: 'claude-sonnet-5.5' });

    expect(fake.requests[0]?.body).toMatchObject({ model: 'anthropic/claude-sonnet-5.5', max_tokens: 500 });
    expect(fake.requests[0]?.body).not.toHaveProperty('thinking');
    expect(fake.requests[0]?.body).not.toHaveProperty('reasoning');
    expect(result.spend).toMatchObject({ provider: 'openrouter', usd: 0.00421, priceTable: 'reported-by-provider' });
  });

  it("sends OpenRouter the model's reasoning setting when the table has one", async () => {
    const [model, entry] = Object.entries(PRICE_TABLE.models).find(([, e]) => 'reasoning' in e) ?? [];
    expect(model).toBeDefined();
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, openaiUsage)));
    await service().chatCompletion({ ...request, model: model as ModelId });
    expect(fake.requests[0]?.body).toMatchObject({ model: entry?.apiModel });
    expect(fake.requests[0]?.body).toHaveProperty('reasoning');
  });

  it('prices an OpenRouter call with the table when it does not report the cost', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 200, answer(undefined, openaiUsage)));
    const result = await service().chatCompletion({ ...request, model: 'claude-sonnet-5.5' });
    expect(result.spend.priceTable).toBe('2026-12-19');
    expect(result.spend.usd).toBeCloseTo((400 * 0.11 + 600 * 2.2 + 200 * 11) / 1e6, 12);
  });

  it('refuses before spending when the provider has no API key', async () => {
    const onlyDeepSeek = new ChatService({
      guard: new BudgetGuard(limits, pg.pool, () => NOW),
      providers: { deepseek: { apiKey: API_KEY, baseUrl: fake.baseUrl } },
    });
    const error = await rejection(onlyDeepSeek.chatCompletion({ ...request, model: 'gpt-6.1-terra' }));
    expect(error).toMatchObject({ kind: 'config' });
    expect(String(error)).toMatch(/No API key for OpenAI/);
    expect(fake.requests).toHaveLength(0);
    expect(await spendRows()).toHaveLength(0);
  });

  it('refuses thinking mode outside DeepSeek instead of sending a field the API does not know', async () => {
    const error = await rejection(service().chatCompletion({ ...request, model: 'gpt-6.1-terra', thinking: true }));
    expect(error).toMatchObject({ kind: 'config' });
    expect(fake.requests).toHaveLength(0);
  });

  it('names the provider in its errors', async () => {
    fake.respondWith((_req, res) => jsonReply(res, 429, { error: { message: 'slow down' } }));
    const error = await rejection(service().chatCompletion({ ...request, model: 'claude-sonnet-5.5' }));
    expect(String(error)).toMatch(/^ModelApiError: OpenRouter answered 429/);
  });
});
