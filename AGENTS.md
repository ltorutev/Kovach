# Working on Kovach

Kovach's own code lives in `engine/` (TypeScript, strict, Node.js, Vitest). The principles in `README.md` apply to every change.

## Checks

Run from `engine/`:

```
npm run check    # typecheck, oxlint, prettier --check, tests
```

- Tests run with `vitest run --dir test`. A bare `vitest run` also picks up the copies of target repos under `engine/runs/` and fails.
- If many tests time out at once, the machine is under load: use `--maxWorkers=2 --testTimeout=60000`.
- Source files use LF line endings. Format with `npm run format` before committing.

## Diagrams

`engine/diagrams/` holds Mermaid diagrams of how the engine runs, with the real function and file names (see `engine/diagrams/README.md` for the index).

- When a change renames or moves a function, adds or removes a step in a flow, or changes what a stop reason means, update the matching diagram in the same commit.
- Use the names that appear in the code. Do not draw a step the code does not take.
- Keep each diagram readable on one screen. Split it rather than adding more boxes.

## Target repositories

Kovach reads `AGENTS.md` from the repository an agent works on, not from this one. Its format (the `json kovach` block with `writable`, `protected`, `hidden`, `validation`, `integration`) is parsed by `loadRepoInstructions()` in `engine/src/app/contract/repoConfig.ts`.

## Rules

- Do not hand-edit an integration branch of a target repository to fix an agent's output. Improve the task, the guide or the reviewer and run it again, so the evaluation stays honest.
- No real personal data and no secrets in code, fixtures or traces.
- Do not commit or push unless asked.
