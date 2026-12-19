import type { IntegrationOutcome } from './integrate.js';

export function describeIntegration(
  branch: string,
  outcome: IntegrationOutcome,
): { json: Record<string, unknown>; lines: string[] } {
  switch (outcome.status) {
    case 'merged':
      return {
        json: { status: outcome.status, branch, commit: outcome.commit, previousTip: outcome.previousTip ?? null },
        lines: [
          `Integrated into ${branch} (${outcome.commit.slice(0, 10)}); all validations passed on the merge result.`,
        ],
      };
    case 'already_integrated':
      return {
        json: { status: outcome.status, branch, tip: outcome.tip },
        lines: [`Already in ${branch}: nothing to integrate.`],
      };
    case 'conflict':
      return {
        json: { status: outcome.status, branch, files: outcome.files },
        lines: [
          `Not integrated: merging into ${branch} conflicts in ${outcome.files.join(', ')}. ${branch} was not changed.`,
          `Run the task again with its base commit set to ${branch}.`,
        ],
      };
    case 'validation_failed':
      return {
        json: { status: outcome.status, branch, failed: outcome.failed, output: outcome.output.slice(-4000) },
        lines: [
          `Not integrated: ${outcome.failed} failed on the merge result. ${branch} was not changed.`,
          ...outcome.output
            .trim()
            .split('\n')
            .slice(-12)
            .map((line) => `  ${line}`),
        ],
      };
    case 'branch_checked_out':
      return {
        json: { status: outcome.status, branch, where: outcome.where },
        lines: [`Not integrated: ${branch} is checked out in ${outcome.where}. Switch that folder to another branch.`],
      };
    case 'branch_moved':
      return {
        json: { status: outcome.status, branch },
        lines: [`Not integrated: ${branch} moved while the checks ran. Nothing was changed; run it again.`],
      };
  }
}
