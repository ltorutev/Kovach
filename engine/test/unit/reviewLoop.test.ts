import { describe, expect, it } from 'vitest';
import { runReviewLoop, type ReviewIssue, type Validation } from '../../src/app/agent/reviewLoop.js';
import { ToolLoopLimitError } from '../../src/app/agent/toolLoop.js';
import { BudgetExceededError } from '../../src/app/guardrails/guard.js';
import type { ChatRequest, ChatResult } from '../../src/app/services/ChatService.js';
import type { TraceEvent } from '../../src/app/tracing/TraceEvent.js';

const usage = { cacheHitInputTokens: 0, cacheMissInputTokens: 100, outputTokens: 20 };

function result(partial: Partial<ChatResult>, usd = 0.01): ChatResult {
  return {
    content: null,
    toolCalls: [],
    finishReason: 'stop',
    spend: {
      at: '2026-12-16T20:00:00Z',
      provider: 'deepseek',
      model: 'deepseek-flash',
      tariff: 'off_peak',
      usage,
      usd,
      priceTable: 'test',
      projectId: 'fitness-app',
    },
    ...partial,
  };
}

const writeCall = result({
  finishReason: 'tool_calls',
  toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{}' }],
});
const done = result({ content: 'Written.' });
const review = (issues: ReviewIssue[]) => result({ content: JSON.stringify({ issues }) });
const blocking: ReviewIssue = { item: 'push-up', severity: 'blocking', problem: 'Hips sag.', fix: 'Keep a plank.' };
const minor: ReviewIssue = { item: 'push-up', severity: 'minor', problem: 'Wordy.', fix: 'Shorter.' };

const pass: Validation = { command: 'check', exitCode: 0, passed: true, output: 'Catalog OK' };
const fail: Validation = { command: 'check', exitCode: 1, passed: false, output: '- exercises/chest.json: bad id' };

function setup(options: {
  checks: Validation[];
  reviews?: ChatResult[];
  maxAttempts?: number;
  maxRunUsd?: number;
  fail?: Error;
}) {
  const requests: ChatRequest[] = [];
  const events: TraceEvent[] = [];
  const checks = [...options.checks];
  const reviews = [...(options.reviews ?? [])];
  const service = {
    chatCompletion: (request: ChatRequest): Promise<ChatResult> => {
      requests.push({ ...request, messages: [...request.messages] });
      if (options.fail !== undefined) return Promise.reject(options.fail);
      if (request.model === 'deepseek-v4-pro') return Promise.resolve(reviews.shift() ?? review([]));
      const last = request.messages.at(-1);
      return Promise.resolve(last?.role === 'tool' ? done : writeCall);
    },
  };
  const run = runReviewLoop({
    runId: 'r1',
    service,
    trace: { write: (event) => events.push(event) },
    maxAttempts: options.maxAttempts ?? 5,
    maxRunUsd: options.maxRunUsd ?? 10,
    executor: {
      request: { model: 'deepseek-flash', maxTokens: 100, projectId: 'fitness-app', runId: 'r1' },
      messages: [{ role: 'user', content: 'Write chest.json.' }],
      runTool: () => 'OK: wrote 10 bytes to chest.json.',
      maxIterationsPerAttempt: 4,
    },
    validate: () => checks.shift() ?? pass,
    reviewers: [
      {
        request: { model: 'deepseek-v4-pro', maxTokens: 100, responseFormat: 'json_object', projectId: 'fitness-app' },
        buildMessages: () => [{ role: 'user', content: 'Review this.' }],
        parse: (content) => {
          try {
            const parsed = JSON.parse(content) as { issues: ReviewIssue[]; discarded?: number };
            return { issues: parsed.issues, discarded: parsed.discarded ?? 0 };
          } catch {
            return undefined;
          }
        },
      },
    ],
  });
  const executorCalls = () => requests.filter((r) => r.model === 'deepseek-flash');
  const reviewerCalls = () => requests.filter((r) => r.model === 'deepseek-v4-pro');
  return { run, events, executorCalls, reviewerCalls };
}

describe('runReviewLoop', () => {
  it('completes when the work passes the check and the review on the first attempt', async () => {
    const s = setup({ checks: [pass], reviews: [review([minor])] });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'completed', attempts: 1, iterations: 2, openProblems: [] });
    expect(r.minorIssues).toEqual([minor]);
    expect(r.totalUsd).toBeCloseTo(0.03);
    expect(s.reviewerCalls()).toHaveLength(1);
    expect(s.reviewerCalls()[0]?.responseFormat).toBe('json_object');
  });

  it('sends the check output back to the executor and does not review work that failed it', async () => {
    const s = setup({ checks: [fail, pass] });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'completed', attempts: 2 });
    expect(s.reviewerCalls()).toHaveLength(1);
    const feedback = s.executorCalls()[2]?.messages.at(-1);
    expect(feedback?.role).toBe('user');
    expect(feedback?.content).toContain('did not pass the automatic check');
    expect(feedback?.content).toContain('- exercises/chest.json: bad id');
  });

  it('sends only blocking review issues back, keeping the conversation', async () => {
    const s = setup({ checks: [pass, pass], reviews: [review([blocking, minor]), review([])] });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'completed', attempts: 2 });
    const second = s.executorCalls()[2]?.messages ?? [];
    expect(second[0]?.content).toBe('Write chest.json.');
    expect(second.at(-1)?.content).toContain('[push-up] Hips sag. Fix: Keep a plank.');
    expect(second.at(-1)?.content).not.toContain('Wordy');
  });

  it('stops with the attempts budget when they run out, listing what is still wrong', async () => {
    const s = setup({
      checks: [pass, pass, pass],
      reviews: [review([blocking]), review([blocking]), review([blocking])],
      maxAttempts: 3,
    });
    const r = await s.run;
    expect(r).toMatchObject({
      stopReason: 'budget',
      stop: { reason: 'budget', limit: 'attempts' },
      attempts: 3,
    });
    expect(r.openProblems).toEqual(['[push-up] Hips sag. Fix: Keep a plank.']);
    expect(s.executorCalls()).toHaveLength(6);
  });

  it('stops with error, not with a request for a person, when the reviewer does not follow the format', async () => {
    const s = setup({ checks: [pass], reviews: [result({ content: 'Looks fine to me!' })] });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'error', attempts: 1 });
    expect(s.events.find((e) => e.type === 'review')).toMatchObject({ valid: false });
  });

  it('says so when the reviewer used all its output tokens', async () => {
    const s = setup({ checks: [pass], reviews: [result({ content: '', finishReason: 'length' })] });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'error' });
    expect(r.openProblems[0]).toMatch(/used all \d+ output tokens without a usable answer/);
    expect(s.events.find((e) => e.type === 'review')).toMatchObject({ finishReason: 'length', valid: false });
  });

  it('records how many review items were dropped for breaking the format', async () => {
    const s = setup({
      checks: [pass],
      reviews: [result({ content: JSON.stringify({ issues: [minor], discarded: 2 }) })],
    });
    const r = await s.run;
    expect(r.stopReason).toBe('completed');
    expect(s.events.find((e) => e.type === 'review')).toMatchObject({
      valid: true,
      minorIssues: 1,
      discardedIssues: 2,
    });
  });

  it('makes no new call once the run cap is reached', async () => {
    const s = setup({ checks: [fail, fail], maxRunUsd: 0.015 });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'budget', stop: { reason: 'budget', limit: 'usd' }, attempts: 1 });
    expect(s.executorCalls()).toHaveLength(2);
  });

  it('stops with budget when the budget guard refuses a call', async () => {
    const s = setup({ checks: [], fail: new BudgetExceededError('daily', 'Daily cap reached.') });
    const r = await s.run;
    expect(r).toMatchObject({ stopReason: 'budget', openProblems: ['Daily cap reached.'] });
    expect(s.events.at(-1)).toMatchObject({ type: 'run_end', stopReason: 'budget', stopDetail: 'usd' });
  });

  it.each([
    ['a per-call token cap', new BudgetExceededError('output_tokens', 'Too many tokens.'), 'tokens'],
    ['the model calls of an attempt', new ToolLoopLimitError('Did not finish within 4 iterations.'), 'iterations'],
  ])('stops with budget when it reaches %s', async (_label, error, limit) => {
    const s = setup({ checks: [], fail: error });
    const r = await s.run;
    expect(r.stop).toEqual({ reason: 'budget', limit, message: error.message });
    expect(s.events.at(-1)).toMatchObject({ type: 'run_end', stopReason: 'budget', stopDetail: limit });
  });

  it('rethrows other errors after recording them', async () => {
    const s = setup({ checks: [], fail: new Error('boom') });
    await expect(s.run).rejects.toThrow('boom');
    expect(s.events.at(-1)).toMatchObject({ type: 'run_error', message: 'boom' });
  });

  it('records one run with attempts, checks and reviews, and step numbers that keep growing', async () => {
    const s = setup({ checks: [fail, pass], reviews: [review([])] });
    await s.run;
    expect(s.events.map((e) => (e.type === 'response' ? `response ${e.iteration}` : e.type))).toEqual([
      'run_start',
      'attempt_start',
      'response 1',
      'tool_result',
      'response 2',
      'validation',
      'attempt_start',
      'response 3',
      'tool_result',
      'response 4',
      'validation',
      'review',
      'run_end',
    ]);
    expect(s.events[0]).toMatchObject({ maxAttempts: 5, messages: [] });
    expect(s.events[1]).toMatchObject({ attempt: 1, messages: [{ role: 'user', content: 'Write chest.json.' }] });
    expect(s.events.at(-1)).toMatchObject({ stopReason: 'completed', attempts: 2, iterations: 4 });
  });
});
