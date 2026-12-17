import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SpanKind, SpanStatusCode, context, trace, type Attributes, type Span, type Tracer } from '@opentelemetry/api';
import { isModelId, modelEntry } from '../guardrails/pricing.js';
import type { ChatMessage } from '../services/ChatService.js';
import { ERROR_TYPE, GEN_AI, KOVACH, OPERATION, SPAN, STOP_REASON, TRACE_SCHEMA_VERSION } from './attributes.js';
import { redact, truncate } from './redact.js';
import type { TraceEvent, TraceSink } from './TraceEvent.js';

/** gen_ai.provider.name of a Kovach model id. */
function providerOf(model: string): string {
  return isModelId(model) ? modelEntry(model).provider : 'unknown';
}

export interface OtelTraceSinkOptions {
  tracer: Tracer;
  /** Full message contents go here, one JSON object per line; spans only carry their hash (F0-08). */
  messagesFile: string;
  /** Values that must never be written: API key, database password... */
  secrets: readonly string[];
  now?: () => Date;
}

/**
 * Turns the events of the tool loop into OpenTelemetry spans:
 *
 *   factory.run
 *   └─ agent.iteration (one per round)
 *      ├─ chat <model>
 *      └─ execute_tool <name> (one per tool call)
 *
 * A run with attempts (reviewLoop) adds a level and the checks of each attempt:
 *
 *   factory.run
 *   └─ agent.attempt
 *      ├─ agent.iteration ...
 *      ├─ validation.run
 *      └─ agent.review
 *
 * The loop reports each step when it ends, with its duration, so spans are created afterwards with their real start
 * time (end minus duration). Every span gets `kovach.seq`, its order of creation, which is also its order of start:
 * the file is written when spans end, so without it the order would be ambiguous.
 */
export class OtelTraceSink implements TraceSink {
  private readonly tracer: Tracer;
  private readonly now: () => Date;
  private readonly secrets: readonly string[];
  private readonly messagesFile: string;
  private seq = 0;
  private root: Span | undefined;
  private iteration: { number: number; span: Span } | undefined;
  private attempt: Span | undefined;
  /** The conversation as the model sees it, to hash the prompt of each call. */
  private readonly conversation: ChatMessage[] = [];

  constructor(options: OtelTraceSinkOptions) {
    this.tracer = options.tracer;
    this.now = options.now ?? (() => new Date());
    this.secrets = options.secrets;
    this.messagesFile = options.messagesFile;
    mkdirSync(dirname(this.messagesFile), { recursive: true });
  }

  write(event: TraceEvent): void {
    switch (event.type) {
      case 'run_start': {
        this.root = this.start(SPAN.run, this.now(), undefined, {
          [GEN_AI.operationName]: OPERATION.invokeAgent,
          [GEN_AI.requestModel]: event.model,
          [KOVACH.schemaVersion]: TRACE_SCHEMA_VERSION,
          [KOVACH.maxIterations]: event.maxIterations,
          ...(event.maxAttempts === undefined ? {} : { [KOVACH.maxAttempts]: event.maxAttempts }),
        });
        for (const message of event.messages) this.addMessage(message, 0, 0);
        break;
      }
      case 'attempt_start': {
        const now = this.now();
        this.leaveIteration(now);
        this.attempt?.end(now);
        this.attempt = this.start(SPAN.attempt, now, this.root, { [KOVACH.attempt]: event.attempt });
        for (const message of event.messages) this.addMessage(message, this.seq - 1, 0);
        break;
      }
      case 'validation': {
        const end = this.now();
        const start = new Date(end.getTime() - event.durationMs);
        this.leaveIteration(start);
        const output = truncate(redact(event.output, this.secrets));
        const span = this.start(SPAN.validation, start, this.attempt ?? this.root, {
          [KOVACH.attempt]: event.attempt,
          [KOVACH.validationCommand]: redact(event.command, this.secrets),
          ...(event.exitCode === null ? {} : { [KOVACH.validationExitCode]: event.exitCode }),
          [KOVACH.validationPassed]: event.passed,
          [KOVACH.validationOutput]: output.text,
          [KOVACH.truncated]: output.truncated,
        });
        if (!event.passed) span.setStatus({ code: SpanStatusCode.ERROR, message: 'validation failed' });
        span.end(end);
        break;
      }
      case 'review': {
        const end = this.now();
        const start = new Date(end.getTime() - event.durationMs);
        this.leaveIteration(start);
        const u = event.usage;
        const span = this.start(SPAN.review, start, this.attempt ?? this.root, {
          [GEN_AI.operationName]: OPERATION.chat,
          [GEN_AI.providerName]: providerOf(event.model),
          [GEN_AI.requestModel]: event.model,
          ...(event.responseModel === undefined ? {} : { [GEN_AI.responseModel]: event.responseModel }),
          [GEN_AI.responseFinishReasons]: [event.finishReason],
          [GEN_AI.inputTokens]: u.cacheHitInputTokens + u.cacheMissInputTokens,
          [GEN_AI.cacheReadInputTokens]: u.cacheHitInputTokens,
          [GEN_AI.outputTokens]: u.outputTokens,
          [KOVACH.cacheHitTokens]: u.cacheHitInputTokens,
          [KOVACH.cacheMissTokens]: u.cacheMissInputTokens,
          [KOVACH.costUsd]: event.usd,
          [KOVACH.tariff]: event.tariff,
          [KOVACH.attempt]: event.attempt,
          [KOVACH.promptSha256]: sha256(JSON.stringify(event.messages)),
          [KOVACH.responseSha256]: sha256(JSON.stringify(event.content)),
          [KOVACH.reviewValid]: event.valid,
          [KOVACH.reviewBlockingIssues]: event.blockingIssues,
          [KOVACH.reviewMinorIssues]: event.minorIssues,
          [KOVACH.reviewDiscardedIssues]: event.discardedIssues,
        });
        if (!event.valid) span.setStatus({ code: SpanStatusCode.ERROR, message: 'invalid review format' });
        span.end(end);
        // The reviewer's conversation is apart from the executor's: it goes to the file, not to the prompt hash.
        const seq = this.seq - 1;
        for (const message of event.messages) this.writeMessage({ seq, agent: 'reviewer', ...message });
        this.writeMessage({ seq, agent: 'reviewer', role: 'assistant', content: event.content });
        break;
      }
      case 'response': {
        const end = this.now();
        const start = new Date(end.getTime() - event.durationMs);
        const iteration = this.enterIteration(event.iteration, start);
        const promptHash = sha256(JSON.stringify(this.conversation));
        const response = { content: event.content, toolCalls: event.toolCalls };
        const u = event.usage;
        const span = this.start(SPAN.chat(event.model), start, iteration, {
          [GEN_AI.operationName]: OPERATION.chat,
          [GEN_AI.providerName]: providerOf(event.model),
          [GEN_AI.requestModel]: event.model,
          ...(event.responseModel === undefined ? {} : { [GEN_AI.responseModel]: event.responseModel }),
          [GEN_AI.responseFinishReasons]: [event.finishReason],
          [GEN_AI.inputTokens]: u.cacheHitInputTokens + u.cacheMissInputTokens,
          [GEN_AI.cacheReadInputTokens]: u.cacheHitInputTokens,
          [GEN_AI.outputTokens]: u.outputTokens,
          [KOVACH.cacheHitTokens]: u.cacheHitInputTokens,
          [KOVACH.cacheMissTokens]: u.cacheMissInputTokens,
          [KOVACH.costUsd]: event.usd,
          [KOVACH.tariff]: event.tariff,
          [KOVACH.iteration]: event.iteration,
          [KOVACH.promptSha256]: promptHash,
          [KOVACH.messageCount]: this.conversation.length,
          [KOVACH.responseSha256]: sha256(JSON.stringify(response)),
        });
        span.end(end);
        this.addMessage(
          {
            role: 'assistant',
            content: event.content,
            ...(event.toolCalls.length === 0 ? {} : { toolCalls: event.toolCalls }),
          },
          this.seq - 1,
          event.iteration,
        );
        break;
      }
      case 'tool_result': {
        const end = this.now();
        const start = new Date(end.getTime() - event.durationMs);
        const args = truncate(redact(event.arguments, this.secrets));
        const result = truncate(redact(event.result, this.secrets));
        const span = this.start(SPAN.tool(event.name), start, this.iteration?.span, {
          [GEN_AI.operationName]: OPERATION.executeTool,
          [GEN_AI.toolName]: event.name,
          [GEN_AI.toolCallId]: event.callId,
          [GEN_AI.toolCallArguments]: args.text,
          [GEN_AI.toolCallResult]: result.text,
          [KOVACH.iteration]: event.iteration,
          [KOVACH.truncated]: args.truncated || result.truncated,
        });
        if (/^error\b/i.test(event.result)) span.setStatus({ code: SpanStatusCode.ERROR, message: result.text });
        span.end(end);
        this.addMessage(
          { role: 'tool', content: event.result, toolCallId: event.callId },
          this.seq - 1,
          event.iteration,
        );
        break;
      }
      case 'run_end': {
        const end = this.now();
        this.leaveIteration(end);
        this.leaveAttempt(end);
        this.root?.setAttributes({
          [KOVACH.iterations]: event.iterations,
          [KOVACH.totalCostUsd]: event.totalUsd,
          [KOVACH.stopReason]: event.stopReason ?? STOP_REASON.completed,
          ...(event.attempts === undefined ? {} : { [KOVACH.attempts]: event.attempts }),
        });
        this.root?.end(end);
        break;
      }
      case 'run_error': {
        const end = this.now();
        const message = redact(event.message, this.secrets);
        this.iteration?.span.setStatus({ code: SpanStatusCode.ERROR, message });
        this.leaveIteration(end);
        this.attempt?.setStatus({ code: SpanStatusCode.ERROR, message });
        this.leaveAttempt(end);
        this.root?.setAttributes({
          [KOVACH.iterations]: event.iteration,
          [KOVACH.stopReason]: STOP_REASON.error,
          [ERROR_TYPE]: event.error,
        });
        this.root?.setStatus({ code: SpanStatusCode.ERROR, message });
        this.root?.end(end);
        break;
      }
    }
  }

  private start(name: string, startTime: Date, parent: Span | undefined, attributes: Attributes): Span {
    const parentContext = parent === undefined ? context.active() : trace.setSpan(context.active(), parent);
    return this.tracer.startSpan(
      name,
      { kind: SpanKind.INTERNAL, startTime, attributes: { ...attributes, [KOVACH.seq]: this.seq++ } },
      parentContext,
    );
  }

  /** Opens the span of round `number`, closing the previous round where this one starts. */
  private enterIteration(number: number, start: Date): Span | undefined {
    if (this.iteration?.number === number) return this.iteration.span;
    this.leaveIteration(start);
    const span = this.start(SPAN.iteration, start, this.attempt ?? this.root, { [KOVACH.iteration]: number });
    this.iteration = { number, span };
    return span;
  }

  private leaveIteration(end: Date): void {
    this.iteration?.span.end(end);
    this.iteration = undefined;
  }

  private leaveAttempt(end: Date): void {
    this.attempt?.end(end);
    this.attempt = undefined;
  }

  private addMessage(message: ChatMessage, seq: number, iteration: number): void {
    this.conversation.push(message);
    this.writeMessage({ seq, iteration, ...message });
  }

  private writeMessage(entry: Record<string, unknown>): void {
    // Redact the serialized line, so tool call arguments are covered too, not only the content.
    const line = redact(JSON.stringify(entry), this.secrets);
    appendFileSync(this.messagesFile, `${line}\n`, 'utf8');
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
