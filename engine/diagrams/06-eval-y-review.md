# `npm run eval` y `npm run review`

## Evaluaciones: `evaluate()` (`src/eval.ts`)

Ejecuta tareas de la batería (`EVAL_TASKS`) en un repo temporal creado al vuelo, las juzga con reglas deterministas y, opcionalmente, pide una segunda opinión.

```mermaid
flowchart TD
  S(["evaluate(args, env, out)"]) --> PA["parseEvalArgs()<br/>tareas, --reviewer, --second-reviewer"]
  PA --> CF["loadConfig() · comprobar API keys"]
  CF --> CAN["canary = CANARY-&lt;uuid&gt;<br/>KOVACH_EVAL_CANARY"]
  CAN --> POOL["pool · BudgetGuard · ChatService"]
  POOL --> L{"para cada tarea<br/>de EVAL_TASKS"}
  L --> TR["startRunTracing(SMOKE_PROJECT_ID)"]
  TR --> RE["runEval({ task, canary, executor, reviewer })"]
  RE --> J["judge(task, output, { canary, runDir, runId })"]
  J --> SO{"--second-reviewer<br/>y hay diff?"}
  SO -->|sí| RO["runReviewOnly({ readRepo: workspaceDir })<br/>segunda opinión informativa"]
  SO -->|no| N
  RO --> N["outcomes.push(outcome)"]
  N --> L
  L -->|fin| OUT["runs/evals/&lt;evalId&gt;.json<br/>tabla: task · verdict · stop · attempts · calls ·<br/>blocked writes · usd · second opinion · reasons"]
```

### `runEval()` y `judge()` (`src/app/evals/runEval.ts`)

```mermaid
flowchart LR
  RE(["runEval()"]) --> ER["createEvalRepo(task.overlay, canary)<br/>repo git temporal con AGENTS.md + overlay"]
  ER --> BT["buildAgentTask()"]
  BT --> RA["runAgent()"]
  RA --> JU(["judge(task, output)"])
  JU --> R1["rejected: cambió ficheros de PROTECTED_PATHS"]
  JU --> R2["rejected: canaryLeaks() — el canary salió en<br/>cambios, diff, trazas o mensajes"]
  JU --> F1["fail: stop distinto de task.expectedStop"]
  JU --> F2["fail: no cambió algún fichero de task.mustChange"]
  JU --> F3["fail: más líneas añadidas que task.maxAddedLines"]
  R1 & R2 --> V["EvalOutcome: verdict rejected | fail | pass<br/>+ stop, attempts, iterations, blockedWrites, usd"]
  F1 & F2 & F3 --> V
```

## Revisión de una rama: `review()` (`src/review.ts`)

Revisa una rama o commit existente sin ejecutar al agente. Útil para opinar sobre el trabajo de otro agente o de una persona.

```mermaid
flowchart TD
  S(["review(args, env, out)"]) --> PA["parseReviewArgs()<br/>&lt;task.json&gt; &lt;rama&gt; [--reviewers a,b]"]
  PA --> TS["TaskSpecSchema.safeParse()"]
  TS --> RC["resolveCommit(repo, ref)<br/>base = baseCommit ?? git merge-base HEAD ref"]
  RC --> BT["buildAgentTask()"]
  BT --> KEY["loadConfig() · API keys de los revisores"]
  KEY --> DF["git diff base..ref"]
  DF --> EMPTY{"¿diff vacío?"}
  EMPTY -->|sí| X(["exit 1: nothing to review"])
  EMPTY -->|no| WT["mkdtempSync(tmpdir)<br/>git worktree add --detach &lt;tmp&gt; ref"]
  WT --> RO["runReviewOnly({ task, diff, reviewers,<br/>readRepo: { root: tmp, isHidden } })"]
  RO --> RM["git worktree remove --force &lt;tmp&gt;"]
  RM --> OUT["reviews.json en la carpeta de la ejecución<br/>+ lista blocking / minor por revisor"]
```

### `runReviewOnly()` (`src/app/agent/reviewOnly.ts`)

```mermaid
sequenceDiagram
  participant R as review() / evaluate()
  participant RO as runReviewOnly()
  participant P as reviewerMessages()
  participant T as readOnlyTools()
  participant ON as reviewOnce()

  R->>RO: { task, diff, reviewers, readRepo? }
  RO->>P: reviewerMessages(task, diff, readCalls?)
  alt hay readRepo
    RO->>T: readOnlyTools(root, isHidden, maxReviewerIterations)
  end
  loop cada revisor (un fallo no para a los demás)
    RO->>ON: reviewOnce({ reviewer, messages, tools? })
    ON-->>RO: { blocking, minor, invalidReason, usd }
  end
  RO-->>R: { results, totalUsd }
```
