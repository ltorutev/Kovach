import type { AgentTask } from '../contract/agentTask.js';
import type { ChatMessage } from '../services/ChatService.js';
import { ASSUMPTIONS_RULE } from './assumptions.js';
import { REVIEW_ANSWER_FORMAT } from './reviewFormat.js';
import { formatIssue, type ReviewIssue } from './reviewLoop.js';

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
    `- You may only create or change files matching: ${task.workspace.writable.join(', ')}${task.workspace.protected.length === 0 ? '' : ` (except ${task.workspace.protected.join(', ')})`}. Everything else is read-only.`,
    ...(has('edit_file') ? ['- Change existing files with edit_file; copy oldText exactly from read_file.'] : []),
    ...(has('write_file')
      ? [
          '- Create a file, or replace one whole, with write_file. Each file can be written whole only once: fix it afterwards with edit_file.',
        ]
      : []),
    ...(has('exec')
      ? [`- Run the repo validations with exec (${validations}) and fix what they report before you finish.`]
      : []),
    '- Before you finish, check that your change has the effect the task asks for: a validation that now catches or passes the case, or the code that uses what you changed. A change that nothing reads or enforces is not a fix. If you cannot show that it works, call ask_human instead of finishing.',
    `- When you finish, Kovach runs every validation (${validations}) and then reviewers read your diff.`,
    '- When the task is done, answer with a short summary of what you changed, without calling tools.',
    ASSUMPTIONS_RULE,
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

function shownDiff(diff: string): string {
  if (diff.trim() === '') return '(no changes)';
  return diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated: ${diff.length - MAX_DIFF_CHARS} characters not shown]`
    : diff;
}

function taskLines(task: AgentTask): string[] {
  return [`Task: ${task.goal}`, 'Acceptance criteria:', ...task.acceptanceCriteria.map((c) => `- ${c}`)];
}

function readLines(readCalls: number | undefined): string[] {
  return readCalls === undefined
    ? []
    : [
        `You can read the repository with read_file and search (at most ${readCalls} calls) to check what the diff does not show, for example whether a changed setting is read by any code or how a changed function is used. Then answer with the JSON.`,
      ];
}

const SEVERITY_RULES = [
  'Blocking: what must change before a person accepts the change. Minor: small improvements.',
  'A change that passes the checks but not the intent of the task is blocking: a workaround, an invented id or value, a substitute for what was asked, a setting or value that no code reads or enforces, or a missing or partial change.',
  'Report only what must change. Never report an item to say it is fine.',
];

export function assumptionsRequestMessages(task: AgentTask, diff: string, answer: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You finished a change to a repository and it passed every check. Do not change anything now and do not call tools.',
    },
    {
      role: 'user',
      content: [
        ...taskLines(task),
        '',
        'Your final answer:',
        answer.trim() === '' ? '(you gave none)' : answer.trim(),
        '',
        'Your diff:',
        '```diff',
        shownDiff(diff),
        '```',
        '',
        'List only the decisions you made yourself where the task and the repo are silent (a rule you guessed, a case you handled one way). Do not list what the task already says, what the checks verify, or routine choices; most tasks have none. Answer only with the block: a line "Assumptions:" and one line per decision, or "Assumptions: none".',
      ].join('\n'),
    },
  ];
}

function assumptionLines(assumptions: readonly string[] | undefined): string[] {
  return assumptions === undefined || assumptions.length === 0
    ? []
    : [
        '',
        'The author reports these decisions it made on its own. If one of them could change what the task asks for, report it as blocking:',
        ...assumptions.map((a) => `- ${a}`),
      ];
}

export function reviewerMessages(
  task: AgentTask,
  diff: string,
  readCalls?: number,
  assumptions?: readonly string[],
): ChatMessage[] {
  return [
    { role: 'system', content: task.review.guide },
    {
      role: 'user',
      content: [
        'Review this change to the repository.',
        '',
        ...taskLines(task),
        ...assumptionLines(assumptions),
        '',
        `These automatic checks already passed: ${task.validation.map((c) => c.name).join(', ')}. Do not report what they cover.`,
        ...SEVERITY_RULES,
        ...readLines(readCalls),
        '',
        'Diff against the base commit:',
        '```diff',
        shownDiff(diff),
        '```',
        '',
        REVIEW_ANSWER_FORMAT,
      ].join('\n'),
    },
  ];
}

export function reviewerFollowUpMessages(
  task: AgentTask,
  previousBlocking: readonly ReviewIssue[],
  diffSinceLastReview: string,
  readCalls?: number,
): ChatMessage[] {
  return [
    { role: 'system', content: task.review.guide },
    {
      role: 'user',
      content: [
        'This is a follow-up review of a change you already reviewed.',
        '',
        ...taskLines(task),
        '',
        previousBlocking.length === 0
          ? 'In your previous review you reported no blocking problems.'
          : 'In your previous review you reported these blocking problems:',
        ...previousBlocking.map((issue) => `- ${formatIssue(issue)}`),
        '',
        'Below is only what changed since your previous review. Do two things:',
        '1. For each previous blocking problem, check whether this diff fixes it. If it does not, report it again as blocking.',
        '2. Report new problems only if they are in the lines this diff adds or changes. Do not review anything outside it again.',
        '',
        `These automatic checks already passed: ${task.validation.map((c) => c.name).join(', ')}. Do not report what they cover.`,
        ...SEVERITY_RULES,
        ...readLines(readCalls),
        '',
        'Diff since your previous review:',
        '```diff',
        shownDiff(diffSinceLastReview),
        '```',
        '',
        REVIEW_ANSWER_FORMAT,
      ].join('\n'),
    },
  ];
}
