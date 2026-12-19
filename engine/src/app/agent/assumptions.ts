const HEADING = /^\s*(?:[*_#>\s-]*)assumptions\s*:?(?:[*_]*)\s*:?\s*(.*)$/i;
const NONE = /^(?:none|no assumptions?|n\/a|-)\.?$/i;

export interface AssumptionsReport {
  readonly reported: boolean;
  readonly assumptions: readonly string[];
}

export function parseAssumptions(answer: string): AssumptionsReport {
  const lines = answer.split(/\r?\n/);
  let start = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (HEADING.test(lines[index] ?? '')) {
      start = index;
      break;
    }
  }
  if (start === -1) return { reported: false, assumptions: [] };

  const inline = (HEADING.exec(lines[start] ?? '')?.[1] ?? '').trim();
  const items = [inline, ...lines.slice(start + 1)]
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[-*•]|\d+[.)])\s+/, '')
        .trim(),
    )
    .filter((line) => line !== '');
  if (items.length === 0 || (items.length === 1 && NONE.test(items[0] ?? ''))) {
    return { reported: true, assumptions: [] };
  }
  return { reported: true, assumptions: items.filter((item) => !NONE.test(item)) };
}

export const ASSUMPTIONS_RULE =
  '- End your final answer with a block that starts with the line "Assumptions:" and then one line per decision you made yourself where the task and the repo are silent (a rule you guessed, a case you chose to handle one way). Do not list what the task already says, what the checks verify, or routine choices. Most tasks have none: then write "Assumptions: none". If a guess could change what the person wants, call ask_human instead of guessing.';
