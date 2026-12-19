import type { BudgetGuard } from '../guardrails/guard.js';
import { modelEntry, type ModelId, type ProviderId, type ReasoningSetting, type Usage } from '../guardrails/pricing.js';
import type { SpendEvent } from '../repository/tables/SpendEventsQueries.js';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ToolChoice = 'none' | 'auto' | 'required' | { name: string };

export interface ChatRequest {
  model: ModelId;
  messages: ChatMessage[];
  maxTokens: number;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  temperature?: number;
  thinking?: boolean;
  responseFormat?: 'json_object';
  projectId: string;
  runId?: string;
}

export interface ChatResult {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string;
  responseModel?: string;
  spend: SpendEvent;
}

export type ModelApiErrorKind = 'config' | 'api' | 'timeout' | 'network' | 'response';

export class ModelApiError extends Error {
  override readonly name = 'ModelApiError';
  constructor(
    readonly kind: ModelApiErrorKind,
    message: string,
    readonly status?: number,
    options?: { cause: unknown },
  ) {
    super(message, options);
  }
}

export interface ProviderConnection {
  apiKey: string;
  baseUrl?: string;
}

export interface ChatServiceOptions {
  guard: BudgetGuard;
  providers: Partial<Record<ProviderId, ProviderConnection>>;
  timeoutMs?: number;
}

const DEFAULT_BASE_URLS: Record<ProviderId, string> = {
  deepseek: process.env['DEEPSEEK_BASE_URL'] ?? 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};
const PROVIDER_NAMES: Record<ProviderId, string> = { deepseek: 'DeepSeek', openai: 'OpenAI', openrouter: 'OpenRouter' };
const DEFAULT_TIMEOUT_MS = 120_000;

const BYTES_PER_TOKEN = 3;

export class ChatService {
  private readonly timeoutMs: number;

  constructor(private readonly options: ChatServiceOptions) {
    const providers = Object.entries(options.providers);
    if (providers.length === 0) throw new Error('ChatService needs at least one provider.');
    for (const [provider, connection] of providers) {
      if (connection.apiKey.trim() === '') throw new Error(`ChatService needs an API key for ${provider}.`);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async chatCompletion(request: ChatRequest): Promise<ChatResult> {
    const { provider, apiModel, reasoning } = modelEntry(request.model);
    const name = PROVIDER_NAMES[provider];
    const connection = this.options.providers[provider];
    if (connection === undefined) {
      throw new ModelApiError('config', `No API key for ${name}: ${request.model} cannot be called.`);
    }
    if (request.thinking === true && provider !== 'deepseek') {
      throw new ModelApiError('config', `Thinking mode is only wired for DeepSeek, not for ${request.model}.`);
    }
    const url = `${(connection.baseUrl ?? DEFAULT_BASE_URLS[provider]).replace(/\/+$/, '')}/chat/completions`;
    const body = JSON.stringify(toWireRequest(request, provider, apiModel, reasoning));
    const estimate = {
      model: request.model,
      inputTokens: Math.ceil(Buffer.byteLength(body, 'utf8') / BYTES_PER_TOKEN),
      maxOutputTokens: request.maxTokens,
      projectId: request.projectId,
    };
    const scope = { projectId: request.projectId, ...(request.runId === undefined ? {} : { runId: request.runId }) };
    await this.options.guard.assertCanCall(estimate);

    const worstCase: Usage = {
      cacheHitInputTokens: 0,
      cacheMissInputTokens: estimate.inputTokens,
      outputTokens: estimate.maxOutputTokens,
    };

    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.apiKey}` },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        await this.options.guard.record(request.model, worstCase, scope);
        throw new ModelApiError('timeout', `${name} did not answer within ${this.timeoutMs} ms.`, undefined, {
          cause: error,
        });
      }
      throw new ModelApiError('network', `Could not reach ${name}.`, undefined, { cause: error });
    }

    if (status < 200 || status >= 300) {
      throw new ModelApiError('api', `${name} answered ${status}: ${text.slice(0, 500)}`, status);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      await this.options.guard.record(request.model, worstCase, scope);
      throw new ModelApiError('response', `${name} answered 200 with a body that is not JSON.`, status, {
        cause: error,
      });
    }

    const rawUsage = isRecord(json) ? json['usage'] : undefined;
    const usage = parseUsage(rawUsage) ?? worstCase;

    const reported = provider === 'openrouter' && isRecord(rawUsage) ? rawUsage['cost'] : undefined;
    const spend = await this.options.guard.record(
      request.model,
      usage,
      scope,
      typeof reported === 'number' ? reported : undefined,
    );

    return { ...parseChoice(json, name), spend };
  }
}

function toWireRequest(
  request: ChatRequest,
  provider: ProviderId,
  apiModel: string,
  reasoning: ReasoningSetting | undefined,
): Record<string, unknown> {
  return {
    model: apiModel,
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

    ...(provider === 'openai' ? { max_completion_tokens: request.maxTokens } : { max_tokens: request.maxTokens }),
    ...(provider === 'openai' && request.tools !== undefined ? { reasoning_effort: 'none' } : {}),
    ...(provider === 'deepseek' ? { thinking: { type: request.thinking === true ? 'enabled' : 'disabled' } } : {}),
    ...(provider === 'openrouter' && reasoning !== undefined ? { reasoning: toWireReasoning(reasoning) } : {}),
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

function toWireReasoning(reasoning: ReasoningSetting): unknown {
  return 'effort' in reasoning ? { effort: reasoning.effort } : { max_tokens: reasoning.maxTokens };
}

function toWireToolChoice(choice: ToolChoice): unknown {
  return typeof choice === 'string' ? choice : { type: 'function', function: { name: choice.name } };
}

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

function parseChoice(json: unknown, name: string): Omit<ChatResult, 'spend'> {
  const choice = isRecord(json) && Array.isArray(json['choices']) ? json['choices'][0] : undefined;
  const message = isRecord(choice) ? choice['message'] : undefined;
  if (!isRecord(choice) || !isRecord(message)) {
    throw new ModelApiError('response', `${name} answered without a choice (usage was recorded).`, 200);
  }

  const content = message['content'];
  const rawCalls = message['tool_calls'];
  const model = isRecord(json) ? json['model'] : undefined;
  return {
    ...(typeof model === 'string' && model !== '' ? { responseModel: model } : {}),
    content: typeof content === 'string' ? content : null,
    toolCalls: Array.isArray(rawCalls) ? rawCalls.map((raw) => parseToolCall(raw, name)) : [],
    finishReason: typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : 'unknown',
  };
}

function parseToolCall(raw: unknown, name: string): ToolCall {
  const fn = isRecord(raw) ? raw['function'] : undefined;
  if (!isRecord(raw) || !isRecord(fn) || typeof raw['id'] !== 'string' || typeof fn['name'] !== 'string') {
    throw new ModelApiError('response', `${name} sent a malformed tool call (usage was recorded).`, 200);
  }
  return { id: raw['id'], name: fn['name'], arguments: typeof fn['arguments'] === 'string' ? fn['arguments'] : '' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
