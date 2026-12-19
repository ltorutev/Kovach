import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TaskSpecSchema } from '../../src/app/agent/buildAgentTask.js';
import { AgentResultSchema } from '../../src/app/contract/agentResult.js';
import { AgentTaskSchema } from '../../src/app/contract/agentTask.js';
import { STOP_REASONS, StopSchema, stopDetail } from '../../src/app/contract/stop.js';
import { parseToolArgs, renderToolResult, toolError, ToolResultSchema } from '../../src/app/contract/tools.js';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'contract', name), 'utf8'));

function problems(result: { success: boolean; error?: z.ZodError }): string[] {
  const paths = (result.error?.issues ?? []).map((issue) =>
    issue.code === 'unrecognized_keys' ? `unrecognized: ${issue.keys.join(',')}` : issue.path.join('.'),
  );
  return [...new Set(paths)];
}

describe('AgentTask', () => {
  it('accepts the catalog task written with the generic contract', () => {
    const parsed = AgentTaskSchema.parse(fixture('agent-task.valid.json'));
    expect(parsed.limits.loop).toEqual({ sameCall: 3, sameError: 3, noProgress: 5 });
  });

  it('rejects the invalid example and says where each problem is', () => {
    expect(problems(AgentTaskSchema.safeParse(fixture('agent-task.invalid.json'))).sort()).toEqual(
      [
        'unrecognized: secretKey',
        'projectId',
        'acceptanceCriteria',
        'repo.baseCommit',
        'tools.2',
        'models.executor',
        'models.reviewers',
        'limits.maxRunMs',
        'limits.maxReviewerIterations',
        'validation.0.name',
        'validation.0.argv',
        'workspace.writable.0',
        'review.guide',
      ].sort(),
    );
  });

  it('refuses a repeated tool or validation name', () => {
    const task = fixture('agent-task.valid.json') as Record<string, unknown>;
    const command = { name: 'catalog-check', argv: ['node', 'check.js'], timeoutMs: 60_000 };
    expect(problems(AgentTaskSchema.safeParse({ ...task, tools: ['write_file', 'write_file'] }))).toEqual(['tools']);
    expect(problems(AgentTaskSchema.safeParse({ ...task, validation: [command, command] }))).toEqual(['validation']);
  });

  it('has no hidden limit: removing any of them makes the task invalid', () => {
    const task = fixture('agent-task.valid.json') as { limits: Record<string, unknown> };
    const accepted = Object.keys(task.limits).filter((key) => {
      const { [key]: _removed, ...limits } = task.limits;
      return AgentTaskSchema.safeParse({ ...task, limits }).success;
    });
    expect(accepted).toEqual([]);
  });

  it.each([
    ['npm', ['npm', 'run', 'check']],
    ['a shell line', ['node check.js && rm -rf /']],
    ['node alone', ['node']],
  ])('only takes validation commands run with node: refuses %s', (_label, argv) => {
    const task = fixture('agent-task.valid.json') as Record<string, unknown>;
    const validation = [{ name: 'check', argv, timeoutMs: 60_000 }];
    expect(problems(AgentTaskSchema.safeParse({ ...task, validation }))).toEqual(['validation.0.argv']);
  });

  it('can be published as JSON Schema', () => {
    expect(z.toJSONSchema(AgentTaskSchema)).toMatchObject({ type: 'object', additionalProperties: false });
  });
});

describe('AgentResult', () => {
  it('accepts the valid example', () => {
    expect(AgentResultSchema.parse(fixture('agent-result.valid.json')).stop.reason).toBe('completed');
  });

  it('refuses a completed run whose checks did not pass, with problems left or a change outside the repo', () => {
    expect(problems(AgentResultSchema.safeParse(fixture('agent-result.invalid.json'))).sort()).toEqual(
      ['changes.0.path', 'openProblems', 'stop'].sort(),
    );
  });

  it('accepts a run that stopped without passing, as long as it says why', () => {
    const result = fixture('agent-result.invalid.json') as Record<string, unknown>;
    const stopped = {
      ...result,
      changes: [],
      stop: { reason: 'needs_human', message: 'No clean result after 1 attempt.' },
    };
    expect(AgentResultSchema.safeParse(stopped).success).toBe(true);
  });
});

describe('Stop', () => {
  it('has a closed list of reasons', () => {
    expect(STOP_REASONS).toEqual(['completed', 'needs_human', 'budget', 'loop', 'tool_error', 'error']);
    expect(StopSchema.safeParse({ reason: 'done', message: 'ok' }).success).toBe(false);
  });

  it.each([
    [{ reason: 'budget', limit: 'iterations', message: 'm' }, 'iterations'],
    [{ reason: 'budget', limit: 'attempts', message: 'm' }, 'attempts'],
    [{ reason: 'loop', rule: 'same_call', message: 'm' }, 'same_call'],
    [{ reason: 'tool_error', tool: 'exec', message: 'm' }, 'exec'],
    [{ reason: 'completed', message: 'm' }, undefined],
  ])('keeps the detail each reason needs: %o', (stop, detail) => {
    expect(stopDetail(StopSchema.parse(stop))).toBe(detail);
  });

  it.each([
    { reason: 'budget', message: 'which limit?' },
    { reason: 'loop', rule: 'forever', message: 'm' },
    { reason: 'completed', limit: 'usd', message: 'm' },
    { reason: 'error', message: '   ' },
  ])('refuses a stop without its detail or with one it does not take: %o', (stop) => {
    expect(StopSchema.safeParse(stop).success).toBe(false);
  });
});

describe('tool results', () => {
  const schema = z.strictObject({ path: z.string().min(1) });

  it('turns a bad call into invalid_args naming the argument, never an exception', () => {
    expect(parseToolArgs(schema, '{"path": 3}')).toMatchObject({
      ok: false,
      result: { ok: false, error: { code: 'invalid_args', retryable: true, message: expect.stringMatching(/"path"/) } },
    });
    expect(parseToolArgs(schema, 'not json')).toMatchObject({ ok: false, result: { error: { code: 'invalid_args' } } });
    expect(parseToolArgs(schema, '{"path": "a.txt"}')).toEqual({ ok: true, args: { path: 'a.txt' } });
  });

  it('renders what the model reads with the error code', () => {
    expect(renderToolResult({ ok: true, output: 'wrote 2 bytes.' })).toBe('OK: wrote 2 bytes.');
    expect(renderToolResult(toolError('not_found', 'no such file.'))).toBe('Error (not_found): no such file.');
  });

  it('refuses a result without a code, a message or retryable', () => {
    expect(ToolResultSchema.safeParse({ ok: false, error: { message: 'x' } }).success).toBe(false);
    expect(ToolResultSchema.safeParse({ ok: false, error: { code: 'failed', message: 'x' } }).success).toBe(false);
  });
});

describe('example tasks (engine/examples)', () => {
  const dir = join(import.meta.dirname, '..', '..', 'examples');
  it.each(readdirSync(dir).filter((f) => f.endsWith('.json')))('%s is a valid task spec', (file) => {
    const spec: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    expect(problems(TaskSpecSchema.safeParse(spec))).toEqual([]);
  });
});
