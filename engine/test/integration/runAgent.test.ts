import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentTask } from '../../src/app/agent/buildAgentTask.js';
import { runAgent } from '../../src/app/agent/runAgent.js';
import type { AgentTask } from '../../src/app/contract/agentTask.js';
import { AgentResultSchema } from '../../src/app/contract/agentResult.js';
import type { ChatRequest, ChatResult, ToolCall } from '../../src/app/services/ChatService.js';
import type { TraceEvent } from '../../src/app/tracing/TraceEvent.js';
import { gitIn, makeRepo, scratchDir } from './gitRepo.js';

const AGENTS_MD = `# AGENTS.md

Notes live in notes/. Every note is JSON with a "title".

\`\`\`json kovach
{
  "version": 1,
  "writable": ["notes/*.json"],
  "validation": [{ "name": "check", "argv": ["node", "check.js"], "timeoutMs": 10000 }],
  "review": { "guide": "REVIEW.md" }
}
\`\`\`
`;

const CHECK_JS = `
const fs = require('fs');
const files = fs.existsSync('notes') ? fs.readdirSync('notes') : [];
if (files.length === 0) { console.log('no notes'); process.exit(1); }
for (const f of files) {
  const note = JSON.parse(fs.readFileSync('notes/' + f, 'utf8'));
  if (!note.title) { console.log(f + ': missing title'); process.exit(1); }
}
if (fs.existsSync('STRAY')) fs.writeFileSync('stray-output.txt', 'x');
console.log('notes OK');
`;

function target(extra: Record<string, string> = {}) {
  return makeRepo({ 'AGENTS.md': AGENTS_MD, 'check.js': CHECK_JS, 'REVIEW.md': 'You review notes.', ...extra });
}

function task(repo: { dir: string; commit: string }, limits: Partial<AgentTask['limits']> = {}): AgentTask {
  return buildAgentTask({
    id: 'test#1',
    projectId: 'kovach',
    goal: 'Add a note about Kovach.',
    acceptanceCriteria: ['notes/kovach.json exists with a title.'],
    repo: { path: repo.dir, baseCommit: repo.commit },
    tools: ['read_file', 'search', 'write_file', 'edit_file', 'exec'],
    models: { executor: 'deepseek-flash', reviewers: ['deepseek-v4-pro'] },
    limits: {
      maxRunUsd: 1,
      maxAttempts: 3,
      maxIterationsPerAttempt: 6,
      maxReviewerIterations: 6,
      maxOutputTokensPerCall: 1000,
      maxRunMs: 600_000,
      loop: { sameCall: 3, sameError: 3, noProgress: 5 },
      ...limits,
    },
  });
}

const usage = { cacheHitInputTokens: 10, cacheMissInputTokens: 90, outputTokens: 20 };
function answer(partial: Partial<ChatResult>): ChatResult {
  return {
    content: null,
    toolCalls: [],
    finishReason: 'stop',
    spend: {
      at: '2026-12-17T20:00:00Z',
      provider: 'deepseek',
      model: 'deepseek-flash',
      tariff: 'off_peak',
      usage,
      usd: 0.001,
      priceTable: 'test',
      projectId: 'kovach',
    },
    ...partial,
  };
}
const tool = (name: string, args: object): ChatResult =>
  answer({
    finishReason: 'tool_calls',
    toolCalls: [{ id: `c-${Math.random()}`, name, arguments: JSON.stringify(args) } satisfies ToolCall],
  });
const text = (content: string) => answer({ content });
const review = (issues: object[] = []) => answer({ content: JSON.stringify({ notes: [], issues }) });

function scripted(executor: ChatResult[], reviews: ChatResult[] = []) {
  const requests: ChatRequest[] = [];
  return {
    requests,
    service: {
      chatCompletion: (request: ChatRequest): Promise<ChatResult> => {
        requests.push({ ...request, messages: [...request.messages] });
        if (request.model === 'deepseek-v4-pro') return Promise.resolve(reviews.shift() ?? review());
        return Promise.resolve(executor.shift() ?? text('Done.'));
      },
    },
  };
}

async function run(t: AgentTask, service: { chatCompletion: (r: ChatRequest) => Promise<ChatResult> }) {
  const events: TraceEvent[] = [];
  const runDir = scratchDir();
  const output = await runAgent({
    task: t,
    runId: `agent-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    runDir,
    service,
    trace: { write: (e) => events.push(e) },
  });

  expect(AgentResultSchema.safeParse(output.result).success).toBe(true);
  return { ...output, events, runDir };
}

afterEach(() => vi.restoreAllMocks());

describe('runAgent (F0-07)', () => {
  it('builds the task from AGENTS.md at the base commit', () => {
    const t = task(target());
    expect(t.workspace.writable).toEqual(['notes/*.json']);
    expect(t.validation[0]).toMatchObject({ name: 'check', argv: ['node', 'check.js'] });
    expect(t.instructions).toMatch(/Notes live in notes\//);
  });

  it('reports what the agent assumed in the result, and in the commit of its branch', async () => {
    const repo = target();
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }),
      tool('exec', { validation: 'check' }),
      text('Added notes/kovach.json.\n\nAssumptions:\n- the title is not translated'),
    ]);
    const out = await run(task(repo), model.service);

    expect(out.result).toMatchObject({
      assumptions: ['the title is not translated'],
      assumptionsReported: true,
    });
    expect(gitIn(repo.dir, 'log', '-1', '--format=%B', out.branch)).toMatch(
      /Assumptions:\n- the title is not translated/,
    );
  });

  it('asks the executor once for its assumptions when the final answer has no block', async () => {
    const repo = target();
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }),
      tool('exec', { validation: 'check' }),
      text('Added notes/kovach.json.'),
      text('Assumptions:\n- the title stays in English'),
    ]);
    const out = await run(task(repo), model.service);

    expect(out.result).toMatchObject({ assumptions: ['the title stays in English'], assumptionsReported: true });
    const asked = model.requests.filter((r) => r.model !== 'deepseek-v4-pro' && r.tools === undefined);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0]?.messages)).toMatch(/notes\/kovach\.json/);
  });

  it('marks a completed run whose answer has no Assumptions block as not reported', async () => {
    const repo = target();
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }),
      tool('exec', { validation: 'check' }),
      text('Added notes/kovach.json.'),
    ]);
    const out = await run(task(repo), model.service);

    expect(out.result).toMatchObject({ assumptions: [], assumptionsReported: false });
  });

  it('completes a simple task: tools, checks, review, and the work stays on a branch', async () => {
    const repo = target();
    const model = scripted([
      tool('search', { pattern: 'title' }),
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }),
      tool('exec', { validation: 'check' }),
      text('Added notes/kovach.json.'),
    ]);
    const out = await run(task(repo), model.service);

    expect(out.result.stop).toEqual({ reason: 'completed', message: 'Passed the checks and the review.' });
    expect(out.result).toMatchObject({
      summary: 'Added notes/kovach.json.',
      changes: [{ path: 'notes/kovach.json', change: 'added' }],
      attempts: 1,
      reviews: [{ reviewer: 'deepseek-v4-pro', attempt: 1, valid: true, blocking: 0 }],
      usage: { inputTokens: 600, cacheHitInputTokens: 60, outputTokens: 120 },
    });
    expect(out.result.commands.map((c) => `${c.name}:${c.attempt}:${c.passed}`)).toEqual([
      'check:1:true',
      'check:1:true',
    ]);
    expect(out.diff).toMatch(/\+\{ "title": "Kovach" \}/);
    expect(readFileSync(join(out.workspaceDir ?? '', 'notes', 'kovach.json'), 'utf8')).toMatch(/Kovach/);
    expect(gitIn(repo.dir, 'status', '--porcelain')).toBe('');
    expect(gitIn(repo.dir, 'branch', '--list', out.branch)).toContain(out.branch);
    expect(out.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(gitIn(repo.dir, 'show', '--name-only', '--format=%an|%s', out.branch)).toMatch(
      /^Kovach\|Kovach test#1 \(agent-test-.*\): completed\n\nnotes\/kovach.json$/,
    );

    const [first] = model.requests;
    expect(first?.messages[0]?.content).toMatch(/Notes live in notes\//);
    expect(first?.tools?.map((t) => t.name)).toEqual([
      'read_file',
      'search',
      'write_file',
      'edit_file',
      'exec',
      'ask_human',
    ]);
    const reviewer = model.requests.find((r) => r.model === 'deepseek-v4-pro');
    expect(reviewer?.messages[0]?.content).toBe('You review notes.');
    expect(reviewer?.messages[1]?.content).toMatch(/notes\/kovach.json/);
  });

  it('sends a failed check back and completes on the next attempt', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{}' }),
      text('Done.'),
      tool('edit_file', { path: 'notes/kovach.json', oldText: '{}', newText: '{ "title": "Kovach" }' }),
      text('Fixed the title.'),
    ]);
    const out = await run(task(target()), model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 2 });
    expect(out.result.commands.map((c) => `${c.attempt}:${c.passed}`)).toEqual(['1:false', '2:true']);
  });

  it('sends a change that is longer than the task allows back to the executor, before any review', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{\n  "title": "Kovach"\n}\n' }),
      text('Done.'),
      tool('edit_file', {
        path: 'notes/kovach.json',
        oldText: '{\n  "title": "Kovach"\n}',
        newText: '{ "title": "Kovach" }',
      }),
      text('Shorter.'),
    ]);
    const out = await run({ ...task(target()), maxAddedLines: 1 }, model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 2 });
    expect(out.result.reviews.map((r) => r.attempt)).toEqual([2]);
    expect(model.requests[2]?.messages.at(-1)?.content).toMatch(/size: FAILED\nThe change adds 3 lines and the limit/);
  });

  it('does not call the reviewers while nothing has changed, and says so to the executor', async () => {
    const model = scripted([
      text('I looked around.'),
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "K" }' }),
      text('Done.'),
    ]);
    const out = await run(task(target({ 'notes/existing.json': '{ "title": "E" }' })), model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 2 });
    expect(out.result.reviews.map((r) => r.attempt)).toEqual([2]);
    expect(model.requests[1]?.messages.at(-1)?.content).toMatch(/^You have not changed any file yet/);
  });

  it('gives a reviewer its previous blocking problems and the diff since its last review, then a final full review', async () => {
    const issue = {
      item: 'notes/kovach.json',
      severity: 'blocking',
      problem: 'Title too short.',
      fix: 'Use "Kovach".',
    };
    const model = scripted(
      [
        tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "K" }' }),
        text('Done.'),
        tool('edit_file', { path: 'notes/kovach.json', oldText: '"K"', newText: '"Kovach"' }),
        text('Fixed.'),
      ],
      [review([issue]), review()],
    );
    const out = await run(task(target()), model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 2 });
    const [first, second, final] = model.requests
      .filter((r) => r.model === 'deepseek-v4-pro')
      .map((r) => r.messages[1]?.content ?? '');
    expect(first).toMatch(/^Review this change/);
    expect(second).toMatch(/^This is a follow-up review/);
    expect(second).toContain('[notes/kovach.json] Title too short. Fix: Use "Kovach".');
    expect(second).toMatch(/^-\{ "title": "K" \}$/m);
    expect(second).toMatch(/^\+\{ "title": "Kovach" \}$/m);
    expect(second).not.toMatch(/^new file mode/m);
    expect(final).toMatch(/^Review this change/);
    expect(final).toMatch(/^new file mode/m);
  });

  it('ends in the attempts budget when they run out, with the open problems', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{}' }),
      text('Done.'),
      text('Still done.'),
    ]);
    const out = await run(task(target(), { maxAttempts: 2 }), model.service);
    expect(out.result.stop).toMatchObject({ reason: 'budget', limit: 'attempts' });
    expect(out.result.openProblems.join('\n')).toMatch(/missing title/);
  });

  it('ends in loop when the agent repeats the same call', async () => {
    const same = () => tool('read_file', { path: 'check.js' });
    const out = await run(task(target()), scripted([same(), same(), same(), same()]).service);
    expect(out.result.stop).toMatchObject({ reason: 'loop', rule: 'same_call' });
    expect(out.events.at(-1)).toMatchObject({ type: 'run_end', stopReason: 'loop', stopDetail: 'same_call' });
  });

  it('ends in tool_error when something writes outside the writable paths', async () => {
    const model = scripted([tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "K" }' })]);
    const out = await run(task(target({ STRAY: 'yes' })), model.service);

    expect(out.result.stop).toMatchObject({
      reason: 'tool_error',
      tool: 'workspace',
      message: expect.stringMatching(/by the checks: stray-output.txt/),
    });
  });

  it('ends in budget (time) when the run goes over its wall time', async () => {
    const start = Date.now();
    let calls = 0;
    const service = {
      chatCompletion: () => {
        calls++;
        vi.spyOn(Date, 'now').mockReturnValue(start + 11 * 60_000);
        return Promise.resolve(tool('read_file', { path: 'check.js', startLine: calls }));
      },
    };
    const out = await run(task(target()), service);
    expect(out.result.stop).toMatchObject({ reason: 'budget', limit: 'time' });
    expect(calls).toBe(1);
  });

  it('judges the work of an attempt that runs out of model calls, and counts its calls and cost', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }),
      tool('read_file', { path: 'notes/kovach.json' }),
      tool('read_file', { path: 'check.js' }),
    ]);
    const out = await run(task(target(), { maxIterationsPerAttempt: 3 }), model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 1, iterations: 3, usd: 0.005 });
  });

  it('tells the next attempt that the last one ran out of model calls', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/kovach.json', content: '{}' }),
      tool('read_file', { path: 'check.js' }),
      tool('edit_file', { path: 'notes/kovach.json', oldText: '{}', newText: '{ "title": "K" }' }),
      text('Fixed.'),
    ]);
    const out = await run(task(target(), { maxIterationsPerAttempt: 2 }), model.service);
    expect(out.result).toMatchObject({ stop: { reason: 'completed' }, attempts: 2, iterations: 4 });
    const feedback = model.requests[2]?.messages.at(-1)?.content ?? '';
    expect(feedback).toMatch(/^You used all 2 model calls of the last attempt\. Finish in fewer steps\./);
    expect(feedback).toMatch(/missing title/);
    expect(feedback).toMatch(/change only what they point at with edit_file/);
    expect(feedback).not.toMatch(/write the whole file/);
  });

  it('ends in needs_human when the agent asks for a person, with its reason', async () => {
    const model = scripted([
      tool('ask_human', { reason: 'There is no battle rope equipment and equipment.json is read-only.' }),
    ]);
    const out = await run(task(target()), model.service);
    expect(out.result.stop).toEqual({
      reason: 'needs_human',
      message: 'The agent asked for a person: There is no battle rope equipment and equipment.json is read-only.',
    });
    expect(out.result.openProblems).toEqual([out.result.stop.message]);
    expect(out.result.commands).toEqual([]);
  });

  it('lets a reviewer read the repository before it answers, without the hidden paths', async () => {
    const model = scripted(
      [tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }), text('Done.')],
      [tool('read_file', { path: 'check.js' }), tool('read_file', { path: '.env' }), review()],
    );
    const out = await run(task(target({ '.env': 'SECRET=sk-hidden' })), model.service);
    expect(out.result.stop.reason).toBe('completed');
    const reviewerCalls = model.requests.filter((r) => r.model === 'deepseek-v4-pro');
    expect(reviewerCalls[0]?.tools?.map((t) => t.name)).toEqual(['read_file', 'search']);
    expect(reviewerCalls[0]?.responseFormat).toBeUndefined();
    expect(reviewerCalls[0]?.messages[1]?.content).toMatch(
      /You can read the repository with read_file and search \(at most 6 calls\)/,
    );
    expect(reviewerCalls[1]?.messages.at(-1)?.content).toMatch(/^OK: check\.js: lines/);
    expect(reviewerCalls[2]?.messages.at(-1)?.content).toMatch(/^Error \(forbidden\): "\.env" is hidden from agents/);
    expect(JSON.stringify(model.requests)).not.toContain('sk-hidden');
  });

  it('ends in error when a reviewer only reads and never answers', async () => {
    let n = 0;
    const reviewer = () => tool('search', { pattern: `x${++n}` });
    const model = scripted(
      [tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }), text('Done.')],
      Array.from({ length: 10 }, reviewer),
    );
    const out = await run(task(target()), model.service);
    expect(out.result.stop.reason).toBe('error');
    expect(out.result.openProblems[0]).toMatch(/used all 6 of its calls reading the repository/);
  });

  it('asks a reviewer for its verdict once its reading calls are used up', async () => {
    let n = 0;
    const reading = () => tool('search', { pattern: `x${++n}` });
    const model = scripted(
      [tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "Kovach" }' }), text('Done.')],
      [...Array.from({ length: 6 }, reading), review()],
    );
    const out = await run(task(target()), model.service);
    expect(out.result.stop.reason).toBe('completed');
    const reviewerCalls = model.requests.filter((r) => r.model === 'deepseek-v4-pro');
    expect(reviewerCalls).toHaveLength(7);
    expect(reviewerCalls[6]?.tools).toBeUndefined();
    expect(reviewerCalls[6]?.messages.at(-1)?.content).toMatch(/no calls left/);
  });

  it('undoes the changes when the agent asks for a person, and keeps them in attempted.patch', async () => {
    const model = scripted([
      tool('write_file', { path: 'notes/half.json', content: '{ "title": "Half" }' }),
      tool('ask_human', { reason: 'The task needs a file I may not change.' }),
    ]);
    const out = await run(task(target()), model.service);
    expect(out.result.stop.message).toMatch(/its changes were undone; they are in attempted\.patch/);
    expect(out.result.changes).toEqual([]);
    expect(out.commit).toBeUndefined();
    expect(readFileSync(join(out.runDir, 'attempted.patch'), 'utf8')).toMatch(/\+\+\+ b\/notes\/half\.json/);
    expect(existsSync(join(out.workspaceDir ?? '', 'notes', 'half.json'))).toBe(false);
  });

  it('stops before the call that would go over the run cap, not at the end of the attempt', async () => {
    let n = 0;
    const model = { chatCompletion: () => Promise.resolve(tool('read_file', { path: 'check.js', startLine: ++n })) };
    const out = await run(task(target(), { maxRunUsd: 0.0025 }), model);
    expect(out.result.stop).toMatchObject({ reason: 'budget', limit: 'usd' });
    expect(out.result).toMatchObject({ iterations: 3, usd: 0.003 });
    expect(out.result.openProblems).toEqual([out.result.stop.message]);
  });

  it('ends in error, still as a contract result, when the provider fails', async () => {
    const service = { chatCompletion: () => Promise.reject(new Error('OpenRouter answered 500')) };
    const out = await run(task(target()), service);
    expect(out.result.stop).toEqual({ reason: 'error', message: 'Error: OpenRouter answered 500' });
  });

  it('answers an unknown tool with an error the model can read, instead of stopping', async () => {
    const model = scripted([
      tool('rm', { path: 'x' }),
      tool('write_file', { path: 'notes/kovach.json', content: '{ "title": "K" }' }),
      text('Done.'),
    ]);
    const out = await run(task(target()), model.service);
    expect(out.result.stop.reason).toBe('completed');
    const toolMessage = model.requests[1]?.messages.at(-1);
    expect(toolMessage?.content).toMatch(/^Error \(unknown_tool\): there is no tool "rm"/);
  });
});
