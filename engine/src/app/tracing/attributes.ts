import type { StopReason } from '../contract/stop.js';

export const TRACE_SCHEMA_VERSION = 2;

export const SPAN = {
  run: 'factory.run',
  iteration: 'agent.iteration',
  chat: (model: string) => `chat ${model}`,
  tool: (name: string) => `execute_tool ${name}`,

  attempt: 'agent.attempt',
  validation: 'validation.run',
  review: 'agent.review',
} as const;

export const RESOURCE = {
  serviceName: 'service.name',

  phoenixProject: 'openinference.project.name',
  projectId: 'kovach.project.id',
  runId: 'kovach.run.id',
} as const;

export const GEN_AI = {
  operationName: 'gen_ai.operation.name',
  providerName: 'gen_ai.provider.name',
  requestModel: 'gen_ai.request.model',
  requestMaxTokens: 'gen_ai.request.max_tokens',
  responseModel: 'gen_ai.response.model',
  responseFinishReasons: 'gen_ai.response.finish_reasons',
  inputTokens: 'gen_ai.usage.input_tokens',
  outputTokens: 'gen_ai.usage.output_tokens',
  cacheReadInputTokens: 'gen_ai.usage.cache_read.input_tokens',
  toolName: 'gen_ai.tool.name',
  toolCallId: 'gen_ai.tool.call.id',
  toolCallArguments: 'gen_ai.tool.call.arguments',
  toolCallResult: 'gen_ai.tool.call.result',
} as const;

export const OPERATION = { chat: 'chat', executeTool: 'execute_tool', invokeAgent: 'invoke_agent' } as const;

export const ERROR_TYPE = 'error.type';

export const KOVACH = {
  seq: 'kovach.seq',
  schemaVersion: 'kovach.schema_version',
  maxIterations: 'kovach.run.max_iterations',
  iteration: 'kovach.iteration',
  iterations: 'kovach.run.iterations',
  stopReason: 'kovach.run.stop_reason',
  stopDetail: 'kovach.run.stop_detail',
  costUsd: 'kovach.cost.usd',
  totalCostUsd: 'kovach.run.cost.usd',
  tariff: 'kovach.cost.tariff',
  cacheHitTokens: 'kovach.cache.hit_tokens',
  cacheMissTokens: 'kovach.cache.miss_tokens',
  promptSha256: 'kovach.prompt.sha256',
  responseSha256: 'kovach.response.sha256',
  messageCount: 'kovach.prompt.message_count',
  truncated: 'kovach.truncated',
  attempt: 'kovach.attempt',
  attempts: 'kovach.run.attempts',
  maxAttempts: 'kovach.run.max_attempts',
  validationCommand: 'kovach.validation.command',
  validationExitCode: 'kovach.validation.exit_code',
  validationPassed: 'kovach.validation.passed',
  validationOutput: 'kovach.validation.output',
  reviewValid: 'kovach.review.valid',
  reviewBlockingIssues: 'kovach.review.blocking_issues',
  reviewMinorIssues: 'kovach.review.minor_issues',
  reviewDiscardedIssues: 'kovach.review.discarded_issues',
} as const;

export const STOP_REASON = {
  completed: 'completed',
  needsHuman: 'needs_human',
  budget: 'budget',
  loop: 'loop',
  toolError: 'tool_error',
  error: 'error',
} as const satisfies Record<string, StopReason>;
