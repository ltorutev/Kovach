import { describe, expect, it } from 'vitest';
import { parseReview } from '../../src/app/agent/reviewFormat.js';

const verdict = {
  notes: [{ item: 'src/format.mjs', notes: 'Matches the examples.' }],
  issues: [{ item: 'src/format.mjs', severity: 'blocking', problem: 'Wrong rounding.', fix: 'Round half up.' }],
};

describe('parseReview', () => {
  it('reads an answer that is only JSON', () => {
    expect(parseReview(JSON.stringify(verdict))?.issues).toHaveLength(1);
  });

  it('reads an answer wrapped in a code fence', () => {
    expect(parseReview(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``)?.issues).toHaveLength(1);
  });

  it('reads a verdict that comes after a sentence of prose', () => {
    const answer = `The implementation matches the requirement. No issues.\n\n${JSON.stringify({ ...verdict, issues: [] })}`;
    expect(parseReview(answer)).toEqual({ issues: [], discarded: 0 });
  });

  it('reads a verdict that comes before trailing prose and survives braces inside strings', () => {
    const tricky = { notes: [], issues: [{ ...verdict.issues[0], problem: 'Unbalanced { brace and "quote" here.' }] };
    const parsed = parseReview(`${JSON.stringify(tricky)}\n\nLet me know if you need more.`);
    expect(parsed?.issues[0]?.problem).toBe('Unbalanced { brace and "quote" here.');
  });

  it('does not take a nested note for the verdict', () => {
    expect(parseReview('Looks fine. {"item":"a","notes":"b"}')).toBeUndefined();
  });

  it('returns undefined when there is no verdict at all', () => {
    expect(parseReview('No issues.')).toBeUndefined();
    expect(parseReview('{"issues": "none"}')).toBeUndefined();
  });
});
