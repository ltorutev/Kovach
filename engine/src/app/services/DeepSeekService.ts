import type { BudgetGuard } from '../guardrails/guard.js';
import type { ModelId, Usage } from '../guardrails/pricing.js';
import type { SpendEvent } from '../repository/tables/SpendEventsQueries.js';

export interface ToolCall {
  id: string;
  name: string;
  /** JSON text exactly as the model wrote it: it may not be valid JSON, so the caller parses it. */
  arguments: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Only on an assistant message that asked for tools. */
  toolCalls?: ToolCall[];
  /** Only on role 'tool': the id of the call this message answers. */
  toolCallId?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export type ToolChoice = 'none' | 'auto' | 'required' | { name: string };

export interface ChatRequest {
  model: ModelId;
  messages: ChatMessage[];
  /** Required: it is also what the budget guard counts as the worst-case output. */
  maxTokens: number;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  temperature?: number;
  /** Reasoning mode. Off unless asked for, because the API turns it on by default. */
  thinking?: boolean;
  /** `json_object` makes the API return valid JSON. The prompt must still ask for JSON and show the shape. */
  responseFormat?: 'json_object';
  /** Project the spend is charged to. Must exist in the projects table. */
  projectId: string;
  /** Groups spend events of one agent run. */
  runId?: string;
}

export interface ChatResult {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string;
  /** The exact model that answered, as the API reports it (`deepseek-flash` is an alias that moves). */
  responseModel?: string;
  /** What this call cost, as recorded in spend_events. */
  spend: SpendEvent;
}

export type DeepSeekErrorKind =
  /** The API answered with an error status. Nothing was recorded (assumed not billed). */
  | 'api'
  /** No answer in time. Billing is unknown, so the worst case was recorded. */
  | 'timeout'
  /** The request never got through (DNS, refused, reset). Nothing was recorded. */
  | 'network'
  /** The API answered 200 but the body is unusable. Usage was recorded when it could be read. */
  | 'response';

export class DeepSeekError extends Error {
  override readonly name = 'DeepSeekError';
  constructor(
    readonly kind: DeepSeekErrorKind,
    message: string,
    readonly status?: number,
    options?: { cause: unknown },
  ) {
    super(message, options);
  }
}

export interface DeepSeekServiceOptions {
  /** Never logged or put in an error. */
  apiKey: string;
  guard: BudgetGuard;
  baseUrl?: string;
  /** Covers the whole exchange, body included. */
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = process.env['DEEPSEEK_BASE_URL'] ?? 'https://api.deepseek.com';
const DEFAULT_TIMEOUT_MS = 120_000;
/** Tokens are at least ~3 bytes of JSON on average; dividing by 3 errs on the high side for text and code. */
const BYTES_PER_TOKEN = 3;

/**
 * Client for DeepSeek's chat completions endpoint (one POST, no streaming).
 *
 * Every call goes through the budget guard: checked before the request, recorded after it.
 * There are no automatic retries: a retry is a new call and the caller decides whether to make it.
 */
export class DeepSeekService {
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: DeepSeekServiceOptions) {
    if (options.apiKey.trim() === '') throw new Error('DeepSeekService needs an API key.');
    this.url = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}/chat/completions`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async chatCompletion(request: ChatRequest): Promise<ChatResult> {
    const body = JSON.stringify(toWireRequest(request));
    const estimate = {
      model: request.model,
      inputTokens: Math.ceil(Buffer.byteLength(body, 'utf8') / BYTES_PER_TOKEN),
      maxOutputTokens: request.maxTokens,
      projectId: request.projectId,
    };
    const scope = { projectId: request.projectId, ...(request.runId === undefined ? {} : { runId: request.runId }) };
    await this.options.guard.assertCanCall(estimate);

    // Used when the call may have been billed but we cannot read how much.
    const worstCase: Usage = {
      cacheHitInputTokens: 0,
      cacheMissInputTokens: estimate.inputTokens,
      outputTokens: estimate.maxOutputTokens,
    };

    let status: number;
    let text: string;
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.options.apiKey}` },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        await this.options.guard.record(request.model, worstCase, scope);
        throw new DeepSeekError('timeout', `DeepSeek did not answer within ${this.timeoutMs} ms.`, undefined, {
          cause: error,
        });
      }
      throw new DeepSeekError('network', 'Could not reach DeepSeek.', undefined, { cause: error });
    }

    if (status < 200 || status >= 300) {
      throw new DeepSeekError('api', `DeepSeek answered ${status}: ${text.slice(0, 500)}`, status);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      await this.options.guard.record(request.model, worstCase, scope);
      throw new DeepSeekError('response', 'DeepSeek answered 200 with a body that is not JSON.', status, {
        cause: error,
      });
    }

    // Money first: record the usage before looking at anything else in the answer.
    const usage = parseUsage(isRecord(json) ? json['usage'] : undefined) ?? worstCase;
    const spend = await this.options.guard.record(request.model, usage, scope);

    return { ...parseChoice(json), spend };
  }
}

function toWireRequest(request: ChatRequest): Record<string, unknown> {
  return {
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.toolCalls === undefined
        ? {}
        : {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          }),
      ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
    })),
    max_tokens: request.maxTokens,
    thinking: { type: request.thinking === true ? 'enabled' : 'disabled' },
    stream: false,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.tools === undefined
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })),
        }),
    ...(request.toolChoice === undefined ? {} : { tool_choice: toWireToolChoice(request.toolChoice) }),
    ...(request.responseFormat === undefined ? {} : { response_format: { type: request.responseFormat } }),
  };
}

function toWireToolChoice(choice: ToolChoice): unknown {
  return typeof choice === 'string' ? choice : { type: 'function', function: { name: choice.name } };
}

/**
 * Reads billed tokens from the response. Returns undefined if they cannot be trusted,
 * so the caller records the worst case instead of a cost of zero.
 * When the cache split is missing, every input token is priced as a cache miss (the dearer one).
 */
function parseUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const details = isRecord(raw['prompt_tokens_details']) ? raw['prompt_tokens_details'] : {};

  const output = count(raw['completion_tokens']);
  const prompt = count(raw['prompt_tokens']);
  const hit =
    count(raw['prompt_cache_hit_tokens']) ??
    count(details['prompt_cache_hit_tokens']) ??
    count(details['cached_tokens']);
  const miss =
    count(raw['prompt_cache_miss_tokens']) ??
    count(details['prompt_cache_miss_tokens']) ??
    (prompt !== undefined && hit !== undefined && prompt >= hit ? prompt - hit : undefined);

  if (output === undefined) return undefined;
  if (hit !== undefined && miss !== undefined) {
    return { cacheHitInputTokens: hit, cacheMissInputTokens: miss, outputTokens: output };
  }
  if (prompt !== undefined) return { cacheHitInputTokens: 0, cacheMissInputTokens: prompt, outputTokens: output };
  return undefined;
}

function parseChoice(json: unknown): Omit<ChatResult, 'spend'> {
  const choice = isRecord(json) && Array.isArray(json['choices']) ? json['choices'][0] : undefined;
  const message = isRecord(choice) ? choice['message'] : undefined;
  if (!isRecord(choice) || !isRecord(message)) {
    throw new DeepSeekError('response', 'DeepSeek answered without a choice (usage was recorded).', 200);
  }

  const content = message['content'];
  const rawCalls = message['tool_calls'];
  const model = isRecord(json) ? json['model'] : undefined;
  return {
    ...(typeof model === 'string' && model !== '' ? { responseModel: model } : {}),
    content: typeof content === 'string' ? content : null,
    toolCalls: Array.isArray(rawCalls) ? rawCalls.map(parseToolCall) : [],
    finishReason: typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : 'unknown',
  };
}

function parseToolCall(raw: unknown): ToolCall {
  const fn = isRecord(raw) ? raw['function'] : undefined;
  if (!isRecord(raw) || !isRecord(fn) || typeof raw['id'] !== 'string' || typeof fn['name'] !== 'string') {
    throw new DeepSeekError('response', 'DeepSeek sent a malformed tool call (usage was recorded).', 200);
  }
  return { id: raw['id'], name: fn['name'], arguments: typeof fn['arguments'] === 'string' ? fn['arguments'] : '' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A non-negative whole number, or undefined. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
