/**
 * Every span and attribute name Kovach writes, in one place (ADR-0003).
 *
 * The OpenTelemetry GenAI conventions are still experimental and rename things, so the strings are copied here
 * instead of importing the `incubating` entry of @opentelemetry/semantic-conventions, as that package advises.
 * Checked against @opentelemetry/semantic-conventions 1.45.0 on 2026-12-16.
 */

/** Bump when a span or attribute changes meaning, so old traces can still be told apart. */
export const TRACE_SCHEMA_VERSION = 2;

export const SPAN = {
  run: 'factory.run',
  iteration: 'agent.iteration',
  chat: (model: string) => `chat ${model}`,
  tool: (name: string) => `execute_tool ${name}`,
  /** One try of the executor plus the checks of its work (schema 2). */
  attempt: 'agent.attempt',
  validation: 'validation.run',
  review: 'agent.review',
} as const;

/** Resource: who sends the spans. One run, one project. */
export const RESOURCE = {
  serviceName: 'service.name',
  /** Phoenix groups traces into projects by this attribute (OpenInference resource convention). */
  phoenixProject: 'openinference.project.name',
  projectId: 'kovach.project.id',
  runId: 'kovach.run.id',
} as const;

/** OpenTelemetry GenAI semantic conventions. */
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

/** Kovach's own attributes. */
export const KOVACH = {
  seq: 'kovach.seq',
  schemaVersion: 'kovach.schema_version',
  maxIterations: 'kovach.run.max_iterations',
  iteration: 'kovach.iteration',
  iterations: 'kovach.run.iterations',
  stopReason: 'kovach.run.stop_reason',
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

/** Why a run ended. */
export const STOP_REASON = {
  completed: 'completed',
  needsHuman: 'needs_human',
  budget: 'budget',
  error: 'error',
} as const;
