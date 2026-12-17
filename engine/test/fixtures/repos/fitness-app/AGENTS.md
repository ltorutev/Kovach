# AGENTS.md

Gym training app: a TypeScript monorepo (`packages/*`) and its content (`content/catalog`).

## Catalog content

- The catalog lives in `content/catalog`. `equipment.json` and `muscle-groups.json` are the vocabulary: an exercise
  may only use their ids. Agents never change them.
- Exercises go in `content/catalog/exercises/<group>.json`, in the format described in `content/catalog/README.md`.
- Everything an agent writes is `"status": "draft"`. Only a person marks content as `reviewed`.
- Write in English. Describe the technique precisely. No medical advice, no promised results.
- Ids and names must be unique across the whole catalog, not only inside one file.

## For Kovach

```json kovach
{
  "version": 1,
  "writable": ["content/catalog/exercises/*.json"],
  "workspace": { "link": ["node_modules"] },
  "validation": [
    {
      "name": "build-core",
      "argv": ["node", "../../node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"],
      "cwd": "packages/core",
      "timeoutMs": 180000
    },
    {
      "name": "catalog-check",
      "argv": ["node", "packages/core/dist/catalogCheck.js", "content/catalog"],
      "timeoutMs": 60000
    }
  ],
  "review": { "guide": "docs/review-guide.md" }
}
```
