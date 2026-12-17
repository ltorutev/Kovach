import type { ParsedReview, ReviewIssue } from './reviewLoop.js';

export const REVIEW_ANSWER_FORMAT = [
  'Answer only with JSON in this shape:',
  '{',
  '  "notes": [ { "item": "<what you checked>", "notes": "<your brief check, one or two sentences>" } ],',
  '  "issues": [ { "item": "<what it is about>", "severity": "blocking" | "minor", "problem": "<what is wrong>", "fix": "<what to change>" } ]',
  '}',
  'Use "notes" to think. Put in "issues" only the final problems that need a change (an empty list if there are none).',
].join('\n');

export function parseReview(content: string): ParsedReview | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  let parsed: unknown;
  try {
    parsed = JSON.parse((fenced?.[1] ?? content).trim());
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { issues?: unknown }).issues)) {
    return undefined;
  }
  const issues: ReviewIssue[] = [];
  let discarded = 0;
  for (const raw of (parsed as { issues: unknown[] }).issues) {
    const { item, severity, problem, fix } =
      typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const texts = [item, problem, fix];
    if (
      (severity !== 'blocking' && severity !== 'minor') ||
      !texts.every((v) => typeof v === 'string' && v.trim() !== '')
    ) {
      discarded++;
      continue;
    }
    issues.push({ item: String(item), severity, problem: String(problem), fix: String(fix) });
  }
  return { issues, discarded };
}
