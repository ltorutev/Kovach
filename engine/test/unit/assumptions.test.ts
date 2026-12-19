import { describe, expect, it } from 'vitest';
import { parseAssumptions } from '../../src/app/agent/assumptions.js';

describe('parseAssumptions', () => {
  it('reads one line per assumption after the heading', () => {
    const answer =
      'Added sessionVolume.\n\nAssumptions:\n- a set without load counts as 0\n- skipped exercises still count';
    expect(parseAssumptions(answer)).toEqual({
      reported: true,
      assumptions: ['a set without load counts as 0', 'skipped exercises still count'],
    });
  });

  it('accepts "none" on the heading line, in any case', () => {
    expect(parseAssumptions('Done.\nAssumptions: none')).toEqual({ reported: true, assumptions: [] });
    expect(parseAssumptions('Done.\n**Assumptions:** None.')).toEqual({ reported: true, assumptions: [] });
  });

  it('accepts a single assumption on the heading line', () => {
    expect(parseAssumptions('Done.\nAssumptions: loads are in kg')).toEqual({
      reported: true,
      assumptions: ['loads are in kg'],
    });
  });

  it('accepts numbered items and a markdown heading', () => {
    expect(parseAssumptions('Done.\n\n## Assumptions\n1. first\n2) second')).toEqual({
      reported: true,
      assumptions: ['first', 'second'],
    });
  });

  it('says it was not reported when the block is missing', () => {
    expect(parseAssumptions('I changed two files.')).toEqual({ reported: false, assumptions: [] });
  });

  it('uses the last block when the text mentions the word earlier', () => {
    const answer = 'Assumptions: none were needed for the helper.\nMore text.\nAssumptions:\n- real one';
    expect(parseAssumptions(answer)).toEqual({ reported: true, assumptions: ['real one'] });
  });
});
