# `runAgent()` por dentro

Fichero: `src/app/agent/runAgent.ts`. Prepara todo lo que necesita el bucle de revisión (workspace, herramientas, límites) y convierte su resultado en un `AgentResult`.

```mermaid
flowchart TD
  IN(["runAgent({ task, runId, runDir, service, trace })"]) --> WCREATE["Workspace.create()<br/>git worktree add -b kovach/&lt;run&gt;<br/>enlaza node_modules (junction)"]
  WCREATE --> SETUP["new Validations(ws.root, task.validation)<br/>createTools(task, ws, checks)<br/>new LoopDetector(task.limits.loop)"]
  SETUP --> WRAP["service envuelto:<br/>chatCompletion() comprueba plazo (TimeLimitError)<br/>y tope de USD (RunBudgetError), suma uso y coste"]
  SETUP --> RT["runTool(call)"]
  SETUP --> VAL["validate()"]
  WRAP --> LOOP
  RT --> LOOP
  VAL --> LOOP
  LOOP["runReviewLoop({ executor, validate, reviewers,<br/>maxAttempts, finalFullReview: true })"]
  LOOP --> FIN["finish(stop, loop)"]
  WCREATE -.->|excepción| ERR["catch → finish({ reason: 'error' })"]
  LOOP -.->|excepción| ERR
  ERR --> FIN
  FIN --> RES["AgentResultSchema.parse({ stop, changes, commands,<br/>reviews, usage, usd, attempts, iterations,<br/>durationMs, blockedWrites })"]
  RES --> COMMIT["commitWork(stop)<br/>workspace.commit('Kovach &lt;task&gt; (&lt;run&gt;): &lt;reason&gt;')"]
  COMMIT --> OUT(["{ result, workspaceDir, branch, commit, diff }"])
```

## `runTool(call)`: cada llamada a una herramienta

```mermaid
flowchart TD
  C(["runTool(call)"]) --> FIND{"¿existe la<br/>herramienta?"}
  FIND -->|no| UNK["toolError('unknown_tool')"]
  FIND -->|sí| BEFORE["detector.beforeCall(call)<br/>(LoopDetector: misma llamada repetida)"]
  BEFORE --> RUN["tool.run(call.arguments)"]
  RUN --> VALS["detector.validationResult()<br/>por cada validación nueva"]
  VALS --> FATAL{"error no<br/>reintentable?"}
  FATAL -->|sí| TFE["throw ToolFailedError → tool_error"]
  FATAL -->|no| ASK{"tool = ask_human<br/>y ok?"}
  ASK -->|sí| DISC["ws.discard() → attempted.patch<br/>throw HumanNeededError → needs_human"]
  ASK -->|no| AFTER["detector.afterCall(call, result, tool.mutates)<br/>(sin progreso, mismo error)"]
  AFTER --> RET(["devuelve el resultado al modelo"])
```

## `validate()`: comprobaciones del repo objetivo

```mermaid
flowchart LR
  V(["validate()"]) --> A1["assertOnlyWritableChanged('before the checks')<br/>ws.changesOutsideWritable()"]
  A1 --> R["checks.runAll()<br/>lint, test… con runCommand()"]
  R --> A2["assertOnlyWritableChanged('by the checks')"]
  A2 --> N["attempt++ · detector.validationResult()"]
  N --> O(["{ command, exitCode, passed, output }"])
  A1 -.->|fuera de lo escribible| E["ToolFailedError('workspace') → tool_error"]
  A2 -.-> E
```

## Herramientas (`createTools()`)

| Nombre       | Clase                | Modifica | Notas                                                                     |
| ------------ | -------------------- | -------- | ------------------------------------------------------------------------- |
| `read_file`  | `ReadFile`           | no       | Rechaza rutas `hidden`                                                    |
| `search`     | `SearchFiles`        | no       | Rechaza rutas `hidden`                                                    |
| `edit_file`  | `EditFile`           | sí       | Si la ruta no es escribible: `forbidden` y `workspace.noteBlockedWrite()` |
| `write_file` | `WorkspaceWriteFile` | sí       | Igual que `edit_file`                                                     |
| `exec`       | `RunValidation`      | no       | Lanza las validaciones declaradas, no comandos libres                     |
| `ask_human`  | `AskHuman`           | no       | Siempre disponible; termina en `needs_human`                              |

Los revisores usan solo `read_file` y `search` (`readOnlyTools()`).
