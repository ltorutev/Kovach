import type { ToolName, ToolResult } from '../../contract/tools.js';
import type { ToolDefinition } from '../../services/ChatService.js';

export interface AgentTool {
  name: ToolName;
  definition: ToolDefinition;

  mutates: boolean;
  run(argumentsJson: string): ToolResult | Promise<ToolResult>;
}
