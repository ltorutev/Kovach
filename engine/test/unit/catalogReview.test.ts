import { describe, expect, it } from 'vitest';
import { BudgetExceededError } from '../../src/app/guardrails/guard.js';
import type { ChatRequest, ChatResult } from '../../src/app/services/ChatService.js';
import { ModelApiError } from '../../src/app/services/ChatService.js';
import type { CatalogBase } from '../../src/app/tasks/catalogExercises.js';
import { runCatalogReview } from '../../src/app/tasks/catalogReview.js';
import type { TraceEvent } from '../../src/app/tracing/TraceEvent.js';
import { DEFAULT_REVIEWERS, parseCatalogReviewArgs } from '../../src/catalogReview.js';

const base: CatalogBase = {
  equipment: [{ id: 'barbell', name: 'Barbell', category: 'free-weight', muscleGroups: ['chest', 'back'] }],
  groups: [
    { id: 'chest', name: 'Chest', muscles: ['chest'] },
    { id: 'back', name: 'Back', muscles: ['back'] },
  ],
  otherExercises: [],
};
const [chest, back] = base.groups as [CatalogBase['groups'][number], CatalogBase['groups'][number]];

function reply(content: string | null, model: ChatRequest['model'], finishReason = 'stop'): ChatResult {
  return {
    content,
    toolCalls: [],
    finishReason,
    spend: {
      at: '2026-12-17T08:00:00Z',
      provider: 'deepseek',
      model,
      tariff: 'flat',
      usage: { cacheHitInputTokens: 0, cacheMissInputTokens: 100, outputTokens: 50 },
      usd: 0.001,
      priceTable: 'test',
      projectId: 'fitness-app',
    },
  };
}

const issue = { item: 'bench-press', severity: 'blocking', problem: 'Bar too low.', fix: 'Raise it.' };

function setup(answer: (request: ChatRequest) => Promise<ChatResult>) {
  const events: TraceEvent[] = [];
  const requests: ChatRequest[] = [];
  const run = runCatalogReview({
    runId: 'r1',
    service: {
      chatCompletion: (request) => {
        requests.push(request);
        return answer(request);
      },
    },
    base,
    files: [
      { group: chest, text: '{"group":"chest"}' },
      { group: back, text: '{"group":"back"}' },
    ],
    reviewers: ['deepseek-v4-pro', 'gpt-6.1-terra'],
    maxTokens: 6000,
    trace: { write: (event) => events.push(event) },
  });
  return { run, events, requests };
}

describe('runCatalogReview', () => {
  it('asks every reviewer once per file with the same prompt, and nobody rewrites anything', async () => {
    const s = setup((request) =>
      Promise.resolve(
        reply(JSON.stringify({ issues: request.model === 'gpt-6.1-terra' ? [issue] : [] }), request.model),
      ),
    );
    const { results, totalUsd } = await s.run;
    expect(results.map((r) => `${r.group}/${r.reviewer}:${r.blocking.length}`)).toEqual([
      'chest/deepseek-v4-pro:0',
      'chest/gpt-6.1-terra:1',
      'back/deepseek-v4-pro:0',
      'back/gpt-6.1-terra:1',
    ]);
    expect(totalUsd).toBeCloseTo(0.004);
    expect(s.requests.every((r) => r.tools === undefined && r.responseFormat === 'json_object')).toBe(true);
    // Same prompt for both reviewers of a file.
    expect(s.requests[0]?.messages).toEqual(s.requests[1]?.messages);
    expect(s.requests[0]?.messages).not.toEqual(s.requests[2]?.messages);
  });

  it('records one attempt per group with its reviews', async () => {
    const s = setup((request) => Promise.resolve(reply('{"issues":[]}', request.model)));
    await s.run;
    expect(s.events.map((e) => e.type)).toEqual([
      'run_start',
      'attempt_start',
      'review',
      'review',
      'attempt_start',
      'review',
      'review',
      'run_end',
    ]);
  });

  it('keeps going when one reviewer fails or answers off format', async () => {
    const s = setup((request) =>
      request.model === 'gpt-6.1-terra'
        ? Promise.reject(new ModelApiError('api', 'OpenAI answered 500: boom', 500))
        : Promise.resolve(reply('', request.model, 'length')),
    );
    const { results } = await s.run;
    expect(results).toHaveLength(4);
    expect(results[0]?.invalidReason).toMatch(/used all 6000 output tokens/);
    expect(results[1]?.invalidReason).toMatch(/^ModelApiError: OpenAI answered 500/);
  });

  it('stops everything when the budget is reached', async () => {
    const s = setup(() => Promise.reject(new BudgetExceededError('daily', 'Daily cap.')));
    await expect(s.run).rejects.toThrow('Daily cap.');
    expect(s.events.at(-1)).toMatchObject({ type: 'run_end', stopReason: 'budget' });
  });
});

describe('parseCatalogReviewArgs', () => {
  it('reads a group or all, and the reviewers', () => {
    expect(parseCatalogReviewArgs(['chest'])).toEqual({ group: 'chest', reviewers: DEFAULT_REVIEWERS });
    expect(parseCatalogReviewArgs(['all', '--reviewers', 'gpt-6.1-terra, claude-sonnet-5.5'])).toEqual({
      group: 'all',
      reviewers: ['gpt-6.1-terra', 'claude-sonnet-5.5'],
    });
    expect(parseCatalogReviewArgs(['all', '--reviewers', 'gpt-4o'])).toMatch(/Unknown model\(s\): gpt-4o/);
    expect(parseCatalogReviewArgs([])).toMatch(/^Usage/);
    expect(parseCatalogReviewArgs(['chest', 'back'])).toMatch(/^Usage/);
  });
});
