import { z } from 'zod';
import type { ToolDefinition } from '../services/ChatService.js';

export const ToolNameSchema = z.enum(['read_file', 'search', 'edit_file', 'write_file', 'exec', 'ask_human']);
export type ToolName = z.infer<typeof ToolNameSchema>;

export const ToolErrorCodeSchema = z.enum([
  'invalid_args',
  'unknown_tool',
  'not_found',
  'forbidden',
  'too_large',
  'timeout',
  'failed',
]);
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;

export const ToolResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), output: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({ code: ToolErrorCodeSchema, message: z.string().trim().min(1), retryable: z.boolean() }),
  }),
]);
export type ToolResult = z.infer<typeof ToolResultSchema>;

export function toolOk(output: string): ToolResult {
  return { ok: true, output };
}

export function toolError(code: ToolErrorCode, message: string, retryable = true): ToolResult {
  return { ok: false, error: { code, message, retryable } };
}

export function renderToolResult(result: ToolResult): string {
  return result.ok ? `OK: ${result.output}` : `Error (${result.error.code}): ${result.error.message}`;
}

export function parseToolArgs<S extends z.ZodType>(
  schema: S,
  argumentsJson: string,
): { ok: true; args: z.infer<S> } | { ok: false; result: ToolResult } {
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson);
  } catch {
    return { ok: false, result: toolError('invalid_args', 'the arguments are not valid JSON.') };
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, args: parsed.data };
  const problems = parsed.error.issues.map((issue) =>
    issue.path.length === 0 ? issue.message : `"${issue.path.join('.')}": ${issue.message}`,
  );
  return { ok: false, result: toolError('invalid_args', `${problems.join('; ')}.`) };
}

export function defineTool(name: ToolName, description: string, schema: z.ZodType): ToolDefinition {
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return { name, description, parameters };
}
