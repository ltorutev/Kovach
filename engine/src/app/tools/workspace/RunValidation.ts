import { join } from 'node:path';
import { z } from 'zod';
import type { Command } from '../../contract/common.js';
import { defineTool, parseToolArgs, toolError, toolOk, type ToolResult } from '../../contract/tools.js';
import { runCommand, type CommandRun } from '../../exec/runCommand.js';
import type { AgentTool } from './AgentTool.js';

export interface ValidationRun extends CommandRun {
  name: string;

  attempt: number;
}

export class Validations {
  readonly runs: ValidationRun[] = [];

  constructor(
    private readonly root: string,
    readonly commands: readonly Command[],

    private readonly attempt: () => number = () => 1,
  ) {}

  async run(command: Command): Promise<ValidationRun> {
    const cwd = command.cwd === undefined ? this.root : join(this.root, ...command.cwd.split('/'));
    const result = { name: command.name, attempt: this.attempt(), ...(await runCommand(command, { cwd })) };
    this.runs.push(result);
    return result;
  }

  async runAll(): Promise<ValidationRun[]> {
    const done: ValidationRun[] = [];
    for (const command of this.commands) {
      const run = await this.run(command);
      done.push(run);
      if (!run.passed) break;
    }
    return done;
  }
}

export class RunValidation implements AgentTool {
  readonly name = 'exec';
  readonly mutates = false;
  readonly definition;
  private readonly schema;

  constructor(private readonly validations: Validations) {
    const names = validations.commands.map((c) => c.name);
    this.schema = z.strictObject({
      validation: z
        .enum(names as [string, ...string[]])
        .describe(`Which validation of the repo to run: ${names.join(', ')}.`),
    });
    this.definition = defineTool(
      'exec',
      'Runs one of the repo validations (build, tests, checks) and returns its exit code and output.',
      this.schema,
    );
  }

  async run(argumentsJson: string): Promise<ToolResult> {
    const parsed = parseToolArgs(this.schema, argumentsJson);
    if (!parsed.ok) return parsed.result;
    const command = this.validations.commands.find((c) => c.name === parsed.args.validation);
    if (command === undefined) return toolError('invalid_args', 'unknown validation.');
    const run = await this.validations.run(command);
    const status = run.timedOut ? 'TIMEOUT' : run.passed ? 'PASSED' : 'FAILED';

    return toolOk(
      `${command.name}: ${status} (exit code ${String(run.exitCode)}, ${run.durationMs} ms)\n${run.output}`,
    );
  }
}
