# Visión general

Cada comando es un fichero de `src/` con una función exportada que lee argumentos, carga la configuración, abre la base de datos y llama al motor (`src/app/`).

```mermaid
flowchart TB
  subgraph CLI["Comandos (src/)"]
    A["npm run agent<br/>agent.ts · agent()"]
    E["npm run eval<br/>eval.ts · evaluate()"]
    R["npm run review<br/>review.ts · review()"]
    S["npm run smoke<br/>smoke.ts · smoke()"]
    T["npm run trace<br/>trace.ts · trace()"]
  end

  subgraph COMUN["Común a los comandos"]
    CFG["config.ts<br/>loadConfig()"]
    DB["UpdateDbVersion.run()<br/>createPostgresPool()"]
    TR["startRunTracing()<br/>→ trace.jsonl + Phoenix"]
  end

  subgraph MOTOR["Motor (src/app/)"]
    BT["buildAgentTask()<br/>AGENTS.md + task.json → AgentTask"]
    RA["runAgent()"]
    RL["runReviewLoop()"]
    RO["runReviewOnly()"]
    INT["integrate()"]
    JU["runEval() · judge()"]
  end

  subgraph BASE["Base"]
    CS["ChatService.chatCompletion()"]
    BG["BudgetGuard<br/>assertCanCall() · record()"]
    WS["Workspace<br/>git worktree + rutas"]
    TL["Tools: read_file · search<br/>edit_file · write_file · exec · ask_human"]
    VAL["Validations.runAll()<br/>lint · test del repo objetivo"]
  end

  subgraph EXT["Fuera"]
    LLM["Proveedores de modelos<br/>(DeepSeek, OpenAI…)"]
    PG[("Postgres<br/>gasto")]
    PX["Phoenix :6006<br/>trazas"]
    REPO["Repo objetivo<br/>AGENTS.md"]
  end

  A --> CFG
  E --> CFG
  R --> CFG
  CFG --> DB --> PG
  A --> TR
  E --> TR
  R --> TR
  TR --> PX

  A --> BT --> RA
  E --> JU --> RA
  R --> BT
  R --> RO
  E --> RO
  A -->|"--integrate"| INT

  RA --> RL
  RA --> WS
  RA --> TL
  RL --> CS
  RO --> CS
  CS --> BG --> PG
  CS --> LLM
  TL --> WS
  RL --> VAL
  INT --> VAL
  WS --> REPO
  BT --> REPO
  INT --> REPO
```

## Contratos (`src/app/contract/`)

```mermaid
flowchart LR
  AGENTS["AGENTS.md<br/>bloque json kovach"] -->|loadRepoInstructions| T["AgentTask<br/>agentTask.ts"]
  SPEC["task.json<br/>TaskSpecSchema"] -->|buildAgentTask| T
  T -->|runAgent| RES["AgentResult<br/>agentResult.ts"]
  RES --> STOP["Stop<br/>stop.ts"]
  STOP --- R1["completed"]
  STOP --- R2["needs_human"]
  STOP --- R3["budget(usd · tokens · iterations · time · attempts)"]
  STOP --- R4["loop(regla)"]
  STOP --- R5["tool_error(herramienta)"]
  STOP --- R6["error"]
```
