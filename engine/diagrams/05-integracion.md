# Integración: `integrate()` (ADR-0013)

Fichero: `src/app/integration/integrate.ts`. Solo se llama con `--integrate` y solo si el agente terminó `completed` con commit. Nunca toca `main`: la rama sale de `AGENTS.md` (`integration.branch`).

```mermaid
flowchart TD
  S(["integrate(request)"]) --> CO{"worktreeHolding():<br/>¿la rama está en uso<br/>en otro worktree?"}
  CO -->|sí| R1(["branch_checked_out"])
  CO -->|no| TIP["previousTip = tipOf(repoDir, ref)<br/>start = previousTip ?? baseCommit"]
  TIP --> ANC{"isAncestor(runCommit, start)?"}
  ANC -->|sí| R2(["already_integrated"])
  ANC -->|no| WT["git worktree add --detach &lt;dir&gt; start"]
  WT --> LINK["linkShared()<br/>junction de node_modules"]
  LINK --> MG["mergeInto(dir)<br/>git merge --no-ff runCommit"]
  MG --> CF{"¿conflicto?"}
  CF -->|sí| ABORT["git merge --abort"] --> R3(["conflict(files)<br/>sin resolver solo: se relanza la tarea"])
  CF -->|no| VAL["new Validations(dir).runAll()<br/>sobre el resultado del merge"]
  VAL --> VF{"¿fallan o faltan<br/>validaciones?"}
  VF -->|sí| R4(["validation_failed(failed, output)"])
  VF -->|no| TOUCH["changedByChecks()<br/>git status --porcelain"]
  TOUCH --> TC{"¿las comprobaciones<br/>cambiaron ficheros?"}
  TC -->|sí| R5(["validation_failed('working-tree')"])
  TC -->|no| UPD["advance():<br/>git update-ref ref commit previousTip<br/>(solo si la rama no se movió)"]
  UPD --> MV{"¿actualizada?"}
  MV -->|sí| R6(["merged(commit, previousTip)"])
  MV -->|no| R7(["branch_moved"])

  R1 & R2 & R3 & R4 & R5 & R6 & R7 --> FIN["finally: removeWorktree()<br/>1) unlinkShared(): rmdirSync de cada junction<br/>2) git worktree remove --force<br/>3) git worktree prune"]
```

## Por qué `unlinkShared()` va antes de `worktree remove`

En Windows, `git worktree remove --force` sigue las junctions y borra el contenido de su destino. Sin `unlinkShared()`, la limpieza vaciaba `node_modules` y `packages/core` del repo objetivo (F0-19).

## Qué se decide con el resultado (`describeIntegration()`)

```mermaid
flowchart LR
  O["IntegrationOutcome"] --> D["describeIntegration(branch, outcome)"]
  D --> J["integration.json"]
  D --> L["líneas para la consola"]
  O -->|"merged · already_integrated"| X0(["exit 0 si completed"])
  O -->|"conflict · validation_failed ·<br/>branch_checked_out · branch_moved"| X1(["exit 1"])
```
