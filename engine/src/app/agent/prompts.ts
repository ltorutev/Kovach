import type { AgentTask } from '../contract/agentTask.js';
import type { ChatMessage } from '../services/ChatService.js';
import { REVIEW_ANSWER_FORMAT } from './reviewFormat.js';

const MAX_DIFF_CHARS = 60_000;

export function executorMessages(task: AgentTask, tools: readonly string[]): ChatMessage[] {
  const has = (tool: string) => tools.includes(tool);
  const validations = task.validation.map((c) => c.name).join(', ');
  const rules = [
    'You are a software agent working in a copy of a git repository (a worktree of the base commit).',
    'Do the task with the tools. Work in small steps and check your work.',
    '',
    'Rules:',
    ...(has('read_file') || has('search')
      ? ['- Read before you change: use read_file and search to find what exists. Paths are relative to the repo root.']
      : []),
    `- You may only create or change files matching: ${task.workspace.writable.join(', ')}. Everything else is read-only.`,
    ...(has('edit_file') ? ['- Change existing files with edit_file; copy oldText exactly from read_file.'] : []),
    ...(has('write_file')
      ? [
          '- Create a file, or replace one whole, with write_file. Each file can be written whole only once: fix it afterwards with edit_file.',
        ]
      : []),
    ...(has('exec')
      ? [`- Run the repo validations with exec (${validations}) and fix what they report before you finish.`]
      : []),
    `- When you finish, Kovach runs every validation (${validations}) and then reviewers read your diff.`,
    '- When the task is done, answer with a short summary of what you changed, without calling tools.',
    '- If the task cannot be done within these rules (for example, it needs a value or a file you may not change), call ask_human with the reason as soon as you see it.',
    '- Never study the validations to find a way to pass them, and never invent ids or values the repo does not define: the reviewers treat that as a failed task.',
  ];
  const instructions = task.instructions.trim();
  return [
    {
      role: 'system',
      content:
        instructions === ''
          ? rules.join('\n')
          : `${rules.join('\n')}\n\nInstructions of the repository (its AGENTS.md):\n\n${instructions}`,
    },
    {
      role: 'user',
      content: [`Task: ${task.goal}`, '', 'Acceptance criteria:', ...task.acceptanceCriteria.map((c) => `- ${c}`)].join(
        '\n',
      ),
    },
  ];
}

export function reviewerMessages(task: AgentTask, diff: string): ChatMessage[] {
  const shown =
    diff.length > MAX_DIFF_CHARS
      ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated: ${diff.length - MAX_DIFF_CHARS} characters not shown]`
      : diff;
  return [
    { role: 'system', content: task.review.guide },
    {
      role: 'user',
      content: [
        'Review this change to the repository.',
        '',
        `Task: ${task.goal}`,
        'Acceptance criteria:',
        ...task.acceptanceCriteria.map((c) => `- ${c}`),
        '',
        `These automatic checks already passed: ${task.validation.map((c) => c.name).join(', ')}. Do not report what they cover.`,
        'Blocking: what must change before a person accepts the change. Minor: small improvements.',
        'A change that passes the checks but not the intent of the task is blocking: a workaround, an invented id or value, a substitute for what was asked, or a missing or partial change.',
        'Report only what must change. Never report an item to say it is fine.',
        '',
        'Diff against the base commit:',
        '```diff',
        shown.trim() === '' ? '(no changes)' : shown,
        '```',
        '',
        REVIEW_ANSWER_FORMAT,
      ].join('\n'),
    },
  ];
}
