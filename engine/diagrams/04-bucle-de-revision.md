# Bucle de revisión: `runReviewLoop()`

Fichero: `src/app/agent/reviewLoop.ts`. Cada intento: el ejecutor trabaja con herramientas, se validan las comprobaciones del repo y, si pasan y hay cambios, los revisores dan su opinión. Si hay bloqueantes o falla algo, el mensaje de vuelta va al ejecutor y empieza otro intento.

```mermaid
flowchart TD
  S(["runReviewLoop(options)"]) --> W{"attempt &lt; maxAttempts?"}
  W -->|no| B1(["finish: budget(attempts)<br/>«No clean result after N attempts»"])
  W -->|sí| OB1{"overBudget()?<br/>totalUsd ≥ maxRunUsd"}
  OB1 -->|sí| B2(["finish: budget(usd)"])
  OB1 -->|no| AT["attempt++<br/>trace: attempt_start"]
  AT --> TL["runToolLoop() del ejecutor<br/>hasta maxIterationsPerAttempt llamadas<br/>(endAttemptAtLimit: true)"]
  TL --> VA["options.validate()<br/>→ trace: validation"]
  VA --> P1{"¿pasan las<br/>comprobaciones?"}
  P1 -->|no| FB1["validationFeedback(output)<br/>vuelve al ejecutor"]
  FB1 --> W
  P1 -->|sí| CH{"hasChanges() ?"}
  CH -->|no hay cambios| FB2["NO_CHANGE_FEEDBACK"]
  FB2 --> W
  CH -->|sí| RP["reviewPass(false)"]
  RP --> INV{"¿alguna revisión<br/>inválida?"}
  INV -->|sí| E1(["finish: error<br/>«Invalid review: …»"])
  INV -->|no| BL{"¿bloqueantes?"}
  BL -->|sí| FB3["reviewFeedback(blocking)<br/>vuelve al ejecutor"]
  FB3 --> W
  BL -->|no| FULL{"finalFullReview y hubo<br/>revisiones de seguimiento?"}
  FULL -->|sí| RP2["reviewPass(true)<br/>revisión completa final"]
  RP2 --> BL2{"¿bloqueantes?"}
  BL2 -->|sí| FB3
  BL2 -->|no| OK(["finish: completed"])
  FULL -->|no| OK
  TL -.->|"excepción con stopForError()"| LIM(["finish: budget(time/usd/iterations)<br/>loop · tool_error · needs_human"])
```

## `reviewPass(full)`: una ronda de revisión

```mermaid
sequenceDiagram
  participant RL as runReviewLoop
  participant R as reviewer (por modelo)
  participant RO as reviewOnce()
  participant AR as askReviewer()
  participant TL as runToolLoop()
  participant CS as ChatService

  loop por cada reviewer
    RL->>RL: overBudget()?
    RL->>R: buildMessages({ previousBlocking })
    Note over R: primera vez: reviewerMessages(task, ws.diff())<br/>después: reviewerFollowUpMessages(…, ws.diffSince(snapshot))
    RL->>RO: reviewOnce({ reviewer, messages })
    RO->>AR: askReviewer(service, reviewer, messages)
    alt el reviewer tiene tools (read_file, search)
      AR->>TL: runToolLoop(maxIterations = maxReviewerIterations)
      TL->>CS: chatCompletion() con tools
      CS-->>TL: lecturas del repo… respuesta
      TL-->>AR: respuesta (o ToolLoopLimitError → inválida)
    else sin tools (sin readRepo, p. ej. una revisión sin copia del repo)
      AR->>CS: chatCompletion() con response_format json_object
    end
    AR-->>RO: contenido, uso, USD
    RO->>RO: parseReview(content) → issues
    Note over RO: blocking · minor · discarded (fuera de formato)
    RO-->>RL: { blocking, minor, invalidReason, usd }
  end
```

## Motivos de parada y quién los produce

| `stop.reason`          | Se produce en                                     | Cuándo                                                              |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------------- |
| `completed`            | `runReviewLoop`                                   | Comprobaciones OK y 0 bloqueantes (tras la revisión completa final) |
| `budget(attempts)`     | `runReviewLoop`                                   | Se agotan `maxAttempts` sin resultado limpio                        |
| `budget(usd)`          | `runReviewLoop` / servicio envuelto en `runAgent` | `totalUsd ≥ maxRunUsd` (`RunBudgetError`)                           |
| `budget(usd · tokens)` | `ChatService` → `BudgetGuard.assertCanCall()`     | Tope diario o mensual global (`BudgetExceededError`)                |
| `budget(time)`         | servicio envuelto en `runAgent`                   | Pasa `maxRunMs` (`TimeLimitError`)                                  |
| `budget(iterations)`   | `runToolLoop`                                     | `ToolLoopLimitError` fuera de un intento del ejecutor               |
| `loop(regla)`          | `LoopDetector` en `runTool`                       | Misma llamada, mismo error o sin progreso                           |
| `tool_error(tool)`     | `runTool` / `validate`                            | Error no reintentable (`ToolFailedError`)                           |
| `needs_human`          | `runTool`                                         | Solo cuando el agente llama a `ask_human` (`HumanNeededError`)      |
| `error`                | `runReviewLoop` / `runAgent`                      | Revisión inválida o excepción inesperada                            |

Las excepciones se convierten en `Stop` con `stopForError()` (`src/app/agent/errors.ts`).
