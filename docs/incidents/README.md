# Registro durable de incidentes Sev-1 (#885, incremento 2)

Cada incidente Sev-1 tiene **un** registro JSON versionado en este directorio:
`sev1-<AAAA-MM-DD>-<issue>.json` (fecha local de declaración en
`America/Mexico_City`). El registro es el **artefacto durable** que el
[runbook de vía urgente](../runbook-sev1-hotfix.md) referencia: vincula la
autorización verificable del PO, el alcance, el responsable activo, el
candidato, los sellos de evidencia, la versión, los componentes, los tiempos
por fase, el estado de rescate de ejecuciones huérfanas y el resultado
comercial. Se modifica **sólo por PR revisado**; nada externo (comentarios,
PRs, mensajes) es credencial.

## Reglas del registro

- **Lo desconocido nunca es cero.** Un hecho ausente se registra `null`;
  una fase ocurrida con instante desconocido se registra `{at: null,
  ref: <evidencia>}` y el plan de rescate la señala hasta tener el instante.
  Nunca se fabrican instantes, SHA ni cifras.
- **Correcciones append-only.** Toda corrección agrega una entrada a
  `revisions` (motivo, responsable, instantes, vínculo). La historia nunca se
  reescribe ni se destruye — misma política de «Registros confirmados y
  correcciones auditables» de `docs/ARCHITECTURE.md`.
- **Una publicación no cierra un incidente de datos.** `status: closed`
  exige publicación verificada, resultado de datos resuelto y la regresión
  de prevención registrada. Con excepciones acreditadas abiertas, el
  incidente sigue activo y visible.
- **Validación fail-closed.** Un registro inválido bloquea el despacho
  event-driven (`scripts/sev1-dispatch-decision.mjs`) hasta corregirse.

## Esquema (`schemaVersion: 1`)

| Campo | Contenido |
| --- | --- |
| `authorization` | `declarationRef/At` (declaración Sev-1 del PO) y `releaseRef/At` (autorización de publicación directa) — obligatorios desde `approved`. |
| `owner` | `active` (responsable del incidente, no del PR), `assignedAt`, `history`. `null` = sin dueño → lo señala el rescate. |
| `scope` | `components` (subconjunto de `functions, firestoreRules, storageRules, frontend, data`) y descripción del alcance. |
| `candidate` | `sha` completo (40 hex), `tree` completo, `version`, `pr`. `null` mientras no exista. |
| `seals` | Evidencia auditable: `po-declaration`, `po-release-authorization`, `code-verdict`, `ux-verdict`, `fin-verdict`, `ci-run`, `guards-run`, `tree-identity`, `publication`, `data-repair`, `prevention`. |
| `phases` | Instantes por fase: `declaration → containment → approval → dispatch → production → commercialOutcome`. Cadena en orden; `containment` corre en paralelo. Cada instante lleva su `ref`. |
| `commercialOutcome` | `codePublished` (`unknown, pending, verified, failed`), `dataRepair` (`not-required, pending, verified, exceptions`), `exceptions[]`, `verificationRef`, `prevention.regressionRef`. Tras producción, `codePublished` debe estar evaluado (`verified` exige `verificationRef`). |
| `orphanRescue` | Estado de rescate (`none, open, rescue-planned, rescued`), clave del último plan y notas. |
| `revisions` | Historia append-only `{revision, at, author, change, ref}`. |

Estados canónicos: `declared, contained, approved, dispatched, published,
resolved, closed, cancelled`.

## Comandos

```sh
# Validar todo el registro (falla cerrado; usado por CI y por el harness)
node scripts/incident-registry.mjs validate --dir docs/incidents

# Plan de rescate: determinista e idempotente; NUNCA ejecuta nada remoto
node scripts/incident-registry.mjs rescue-plan --dir docs/incidents [--now <ISO>]
```

El plan de rescate señala: incidente sin dueño, aprobación acreditada sin
despacho, despacho huérfano sin producción verificada, publicación sin
resultado comercial verificado, reparación de datos pendiente, excepciones
acreditadas abiertas, fases con evidencia e instante desconocido, incidentes
activos estancados y archivos de registro inválidos. Cada ítem indica
acciones sugeridas y si requiere autorización expresa del PO.

## Despacho event-driven

El harness `.github/workflows/sev1-dispatch.yml` despacha el candidato
acreditado cuando la señal acreditada ocurre (CI de push sobre `main` verde
en la punta de `main` — alternativa (a) ratificada por el PO). Requiere el
registro válido y el incidente acreditado; sin eso es un no-op documentado.
El camino automático es opt-in por la variable de repositorio
`SEV1_EVENT_DISPATCH_ENABLED=true` y comparte con la ventana ordinaria el
lock exclusivo de producción (grupo `release-window`). Detalles y ensayo en
el runbook de vía urgente.
