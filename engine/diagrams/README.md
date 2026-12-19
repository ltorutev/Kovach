# Diagramas de Kovach

Diagramas en [Mermaid](https://mermaid.js.org/): son texto, van en git y se ven directamente en GitHub, en Obsidian y en VS Code (extensión «Markdown Preview Mermaid Support»). Los nombres de funciones y ficheros son los del código; se comparan con el código una vez por semana, no con cada cambio.

| Fichero                                            | Qué muestra                                                            |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| [01-vision-general.md](01-vision-general.md)       | Comandos `npm run`, capas y quién llama a quién                        |
| [02-agent.md](02-agent.md)                         | `npm run agent`: de `agent()` a `result.json` y la integración         |
| [03-runAgent.md](03-runAgent.md)                   | `runAgent()` por dentro: workspace, herramientas, límites              |
| [04-bucle-de-revision.md](04-bucle-de-revision.md) | `runReviewLoop()`: intentos, validación, revisores y motivos de parada |
| [05-integracion.md](05-integracion.md)             | `integrate()`: merge en la rama de integración (ADR-0013)              |
| [06-eval-y-review.md](06-eval-y-review.md)         | `npm run eval` y `npm run review`                                      |

Para exportar a imagen o a draw.io: pega el bloque en <https://mermaid.live> (PNG/SVG) o, en draw.io, _Arrange → Insert → Advanced → Mermaid_.
