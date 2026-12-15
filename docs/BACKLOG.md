# Backlog

El estado vivo del trabajo vive en las etiquetas `status:*` de cada issue
(fuente canónica, [STATUS-MODEL.md](STATUS-MODEL.md), PO 2026-12-12), con
criterios de aceptación en su cuerpo, prioridad (P0–P3), tipo y ciclo. El
[tablero "Store OS"](https://github.com/users/imalvaroglez/projects/1)
(GitHub Projects) es una representación derivada sincronizada por el
reconciliador único. La issue es la unidad de trabajo; la
spec de archivo es excepcional (decisiones de arquitectura o reglas de negocio)
y viaja dentro del PR del código cuando aplica.

Este archivo ya no registra estados. Conserva solo el contexto de descubrimiento
que respalda al tablero:

- [Plan de acción de Fer](fer-action-plan-2026-11-01.md) — fotografía del backlog conciliado
  con los PR y la liberación del 1 de noviembre de 2026 (`aa26233`); secuencia de
  ciclos, decisiones confirmadas y pendientes por capacidad.
- [Backlog de Olivia (entrevista Fer)](fer-backlog-2026-10-28.md) — 17 candidatos con
  criterios de resultado; antecedente de descubrimiento.
- [Diagnóstico técnico y plan incremental](olivia-technical-diagnostic-2026-10-28.md) —
  contraste de las 39 historias OLI contra el código; antecedente.
- [Análisis del Excel de Fer](fer-excel-analysis-2026-10-28.md) — reglas de costos,
  reparto y corte mensual; referencia de descubrimiento.

Regla anti doble-fuente: si este documento y el tablero discrepan, gana el
tablero y este archivo se corrige. Nada vuelve a entrar aquí "para que quede
escrito". La migración de `docs/backlog.json` al tablero está especificada en
[`docs/superpowers/specs/2026-11-01-github-projects-board-design.md`](superpowers/specs/2026-11-01-github-projects-board-design.md).
