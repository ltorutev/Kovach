import { z } from 'zod';
import { defineTool, parseToolArgs, toolOk, type ToolResult } from '../../contract/tools.js';
import type { AgentTool } from './AgentTool.js';

export const AskHumanArgsSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(10)
    .max(2000)
    .describe('Why the task cannot be done within the rules, and what a person would have to decide or change.'),
});

export class AskHuman implements AgentTool {
  readonly name = 'ask_human';
  readonly mutates = false;
  readonly definition = defineTool(
    'ask_human',
    'Stops the run and hands the task to a person. Use it when the task cannot be done within the rules (for example, it needs a read-only file), instead of forcing a change.',
    AskHumanArgsSchema,
  );

  run(argumentsJson: string): ToolResult {
    const parsed = parseToolArgs(AskHumanArgsSchema, argumentsJson);
    return parsed.ok ? toolOk(parsed.args.reason) : parsed.result;
  }
}
