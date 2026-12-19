# `npm run agent -- <task.json> [--integrate]`

Fichero: `src/agent.ts`, función `agent()`. Devuelve el código de salida: 0 solo si `stop.reason === 'completed'` y, con `--integrate`, la rama quedó integrada.

```mermaid
flowchart TD
  START(["agent(args, env, out)"]) --> FLAGS{"Flags y fichero<br/>válidos?"}
  FLAGS -->|no| X1(["exit 1: USAGE / no existe"])
  FLAGS -->|sí| PARSE["JSON.parse + TaskSpecSchema.safeParse"]
  PARSE -->|inválido| X2(["exit 1: no es una tarea válida"])
  PARSE --> BUILD["buildAgentTask(spec)<br/>resolveCommit() + loadRepoInstructions()"]
  BUILD -->|error| X3(["exit 1: Could not build the task"])
  BUILD --> INTCHK{"--integrate sin<br/>integration.branch?"}
  INTCHK -->|sí| X4(["exit 1: falta la rama de integración"])
  INTCHK -->|no| CONF["loadConfig(env)<br/>¿hay API key de cada modelo?"]
  CONF -->|falta clave| X5(["exit 1: API key missing"])
  CONF --> POOL["createPostgresPool()<br/>UpdateDbVersion.run()"]
  POOL --> SVC["new BudgetGuard() · new ChatService()"]
  SVC --> TRC["runId = agent-&lt;timestamp&gt;<br/>startRunTracing()"]
  TRC --> RUN["runAgent({ task, runId, runDir, service, trace })"]
  RUN --> SHUT["tracing.shutdown()"]
  SHUT --> FILES["Escribe en la carpeta de la ejecución:<br/>task.json · result.json · diff.patch"]
  FILES --> PRINT["Imprime End: motivo, intentos, llamadas, USD<br/>cambios y problemas abiertos<br/>rama + worktree (no se fusiona nada)"]
  PRINT --> WANT{"--integrate?"}
  WANT -->|no| SPENT
  WANT -->|sí| OK{"stop = completed<br/>y hay commit?"}
  OK -->|no| NOINT["«Not integrated…»"]
  OK -->|sí| INT["integrate({ repoDir, branch, runCommit,<br/>baseCommit, validation, link, dir })"]
  INT --> DESC["describeIntegration()<br/>→ integration.json + líneas"]
  NOINT --> SPENT
  DESC --> SPENT["guard.spent()<br/>imprime gasto del día (UTC)"]
  SPENT --> END(["pool.end()<br/>exit 0 / 1"])
```

## Qué queda en disco

```mermaid
flowchart LR
  subgraph RUNS["engine/runs/&lt;proyecto&gt;/&lt;run&gt;/"]
    TJ["task.json"]
    RJ["result.json"]
    DP["diff.patch"]
    TRJ["trace.jsonl"]
    MJ["messages.jsonl"]
    IJ["integration.json<br/>(solo con --integrate)"]
    AP["attempted.patch<br/>(solo si ask_human)"]
    WSD["workspace/<br/>worktree de la rama kovach/&lt;run&gt;"]
    ID["integration/<br/>worktree temporal"]
  end
```
