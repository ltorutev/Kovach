# Kovach

*Ковач* means **blacksmith** in Bulgarian.

Kovach is a personal software factory: a small, measurable lab for building and evaluating coding agents. The agent hammers on the code; a human decides whether the piece is good enough to keep.

The goal is not to automate everything. It is to learn, with evidence, how coding agents behave, where they fail, what they really cost, and how to govern them safely.

## Principles

- **Measure before adding.** No framework, multi-agent setup or extra infrastructure without a measured problem that justifies it.
- **Deterministic checks decide.** Tests, type checks and linters judge the result, not the model's opinion of its own work.
- **Tests are protected.** An agent may not weaken, skip or rewrite a test to make it pass.
- **Minimal complete change.** No unnecessary abstractions, layers or "just in case" generalizations.
- **Humans merge.** The agent proposes; a person reviews and decides.
- **No real personal data.** Prompts, traces, fixtures and tests use synthetic data only.
- **No secrets in the repository.** Keys live in environment variables, never in code or traces.

## Status

Phase 0: a minimal agent loop (read, search, edit, restricted exec), JSONL traces with cost per call, and five evaluation tasks on a small target project.

Nothing here is production-ready. Expect breaking changes.

## Stack

TypeScript (strict), Node.js, Vitest. The model provider sits behind a small adapter so it can be swapped and compared.

## Author

Lyubomir Torutev, from Smolyan, in the Rhodope Mountains.

## License

Copyright 2026 Lyubomir Torutev.

Licensed under the [Apache License, Version 2.0](LICENSE). Contributions are welcome and are accepted under the same license.
