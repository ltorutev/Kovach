import { describe, expect, it } from 'vitest';
import { buildAgentTask } from '../../src/app/agent/buildAgentTask.js';
import { runReviewOnly } from '../../src/app/agent/reviewOnly.js';
import { createSmokeRepo, SMOKE_PROJECT_ID } from '../../src/app/agent/smokeRepo.js';
import type { ModelId } from '../../src/app/guardrails/pricing.js';
import type { ChatRequest, ChatResult } from '../../src/app/services/ChatService.js';
import { parseReviewArgs } from '../../src/review.js';

const limits = {
  maxRunUsd: 0.02,
  maxAttempts: 2,
  maxIterationsPerAttempt: 6,
  maxReviewerIterations: 6,
  maxOutputTokensPerCall: 2000,
  maxRunMs: 300_000,
  loop: { sameCall: 3, sameError: 3, noProgress: 5 },
};

function smokeTask() {
  return buildAgentTask({
    id: 'kovach#smoke',
    projectId: SMOKE_PROJECT_ID,
    goal: 'Add a note.',
    acceptanceCriteria: ['check-notes passes.'],
    repo: { path: createSmokeRepo() },
    tools: ['read_file', 'write_file'],
    models: { executor: 'deepseek-flash', reviewers: ['deepseek-flash'] },
    limits,
  });
}

function answer(content: string, model: ModelId): ChatResult {
  return {
    content,
    toolCalls: [],
    finishReason: 'stop',
    spend: {
      at: '2026-12-18T20:00:00Z',
      provider: 'deepseek',
      model,
      tariff: 'flat',
      usage: { cacheHitInputTokens: 0, cacheMissInputTokens: 10, outputTokens: 10 },
      usd: 0.001,
      priceTable: 'test',
      projectId: SMOKE_PROJECT_ID,
    },
  };
}

describe('smoke repo', () => {
  it('is a valid target repo: its AGENTS.md builds a task', () => {
    const task = smokeTask();
    expect(task.workspace.writable).toEqual(['notes/*.json']);
    expect(task.validation.map((c) => c.name)).toEqual(['check-notes']);
  });
});

describe('review only', () => {
  it('passes every reviewer once over the same diff and keeps going when one fails', async () => {
    const requests: ChatRequest[] = [];
    const issue = { item: 'notes/x.json', severity: 'blocking', problem: 'Empty body.', fix: 'Write one.' };
    const service = {
      chatCompletion: (request: ChatRequest) => {
        requests.push(request);
        return request.model === 'gpt-6.1-terra'
          ? Promise.reject(new Error('OpenAI answered 500'))
          : Promise.resolve(answer(JSON.stringify({ issues: [issue] }), request.model));
      },
    };
    const { results, totalUsd } = await runReviewOnly({
      task: smokeTask(),
      diff: '+{ "title": "X", "body": "" }',
      reviewers: ['deepseek-flash', 'gpt-6.1-terra'],
      runId: 'review-1',
      service,
    });
    expect(results.map((r) => `${r.reviewer}:${r.blocking.length}:${r.invalidReason ?? ''}`)).toEqual([
      'deepseek-flash:1:',
      'gpt-6.1-terra:0:Error: OpenAI answered 500',
    ]);
    expect(totalUsd).toBeCloseTo(0.001);
    expect(requests[0]?.messages[1]?.content).toContain('+{ "title": "X", "body": "" }');
    expect(requests.every((r) => r.tools === undefined && r.responseFormat === 'json_object')).toBe(true);
  });

  it('lets the reviewers read the repository when it is given one, without the hidden paths', async () => {
    const task = smokeTask();
    const requests: ChatRequest[] = [];
    const call = (name: string, path: string): ChatResult => ({
      ...answer('', 'deepseek-flash'),
      finishReason: 'tool_calls',
      toolCalls: [{ id: `c-${requests.length}`, name, arguments: JSON.stringify({ path }) }],
    });
    const replies = [
      call('read_file', 'AGENTS.md'),
      call('read_file', '.env'),
      answer(JSON.stringify({ issues: [] }), 'deepseek-flash'),
    ];
    const service = {
      chatCompletion: (request: ChatRequest) => {
        requests.push(structuredClone(request));
        return Promise.resolve(replies.shift() ?? answer(JSON.stringify({ issues: [] }), request.model));
      },
    };
    const { results } = await runReviewOnly({
      task,
      diff: '+x',
      reviewers: ['deepseek-flash'],
      readRepo: { root: task.repo.path, isHidden: (rel) => rel === '.env' },
      runId: 'review-2',
      service,
    });
    expect(results[0]?.invalidReason).toBeUndefined();
    expect(results[0]?.blocking).toEqual([]);
    expect(requests[0]?.tools?.map((t) => t.name)).toEqual(['read_file', 'search']);
    expect(requests[0]?.messages[1]?.content).toMatch(/You can read the repository with read_file and search/);
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/^OK: AGENTS\.md/);
    expect(requests[2]?.messages.at(-1)?.content).toMatch(/hidden from agents/);
  });

  it.each([
    [['task.json', 'kovach/agent-1'], { taskFile: 'task.json', ref: 'kovach/agent-1', reviewers: undefined }],
    [
      ['task.json', 'main', '--reviewers', 'deepseek-flash,gpt-6.1-terra'],
      { ref: 'main', reviewers: ['deepseek-flash', 'gpt-6.1-terra'] },
    ],
  ])('reads its arguments: %o', (args, expected) => {
    expect(parseReviewArgs(args)).toMatchObject(expected);
  });

  it.each([[[]], [['task.json']], [['task.json', 'main', 'extra']], [['task.json', 'main', '--reviewers', 'gpt-4o']]])(
    'refuses bad arguments: %o',
    (args) => {
      expect(typeof parseReviewArgs(args)).toBe('string');
    },
  );
});
