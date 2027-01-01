# Modelo de estados operativos por etiquetas (canónico)

> **Vigencia 19-dic-2026.** [Entrega por resultado](delivery/README.md) sustituye la asignación por colas, los traspasos de responsabilidad y el draft obligatorio también para trabajo abierto. Los nombres de etapas que siguen describen funciones y compatibilidad técnica. Conservar controles independientes, pruebas y permisos. El contrato vigente enlazado desde la issue prevalece sobre interpretaciones del PR.

**Decisión del PO, 2026-12-12.** Las etiquetas de estado de las issues son la
fuente canónica del estado operativo del SDLC. GitHub Projects es una
representación derivada y sincronizada, nunca una dependencia indispensable.
Esta es la fuente documental única del contrato; el resto de los documentos
referencian este archivo y no lo duplican.

Motivo: el agotamiento recurrente de GraphQL detuvo simultáneamente sesiones
de Development, Testing y gestión del backlog. El PO autorizó modificar la
gobernanza del SDLC para eliminar esa dependencia operativa.

## Contrato operativo

- La issue identifica el contrato vigente funcional.
- Su etiqueta `status:*` determina el estado operativo canónico.
- Los PR, SHA, CI, reviews y comentarios acreditan las condiciones de transición.
- GitHub Projects refleja el estado canónico.
- `store-os-memory` coordina asignaciones, handoffs y reconciliaciones pendientes.

## Taxonomía

| Etiqueta canónica | Columna equivalente | Significado |
|---|---|---|
| `status:por-iniciar` | Por iniciar | Admitida y ejecutable; sin responsable activo. |
| `status:en-progreso` | En progreso | Development o investigación con responsable asignado. |
| `status:testing` | Testing | Handoff válido con SHA exacto; bajo revisión independiente. |
| `status:por-liberar` | Por liberar | Compuertas completas (Código/UX/Integridad Financiera/CI); espera Release. |
| `status:bloqueado` | Bloqueado | Impedimento real documentado con causa, dueño, condición verificable de desbloqueo y estado de retorno. |
| `status:pendientes` | Pendientes | Admitida y aplazada por decisión expresa del PO; fuera de la ejecución ordinaria. |
| `status:done` | Done | Completada y verificada en producción por Release. |
| `status:cancelado` | (sin columna) | Cerrada sin completar: descartada, duplicada o no planeada. |

Reglas:

- Cada issue tiene **exactamente una** etiqueta de estado; son mutuamente excluyentes.
- Las etiquetas de estado **no sustituyen** las clasificaciones financieras (`fin:F0`–`fin:F3`), prioridades, áreas, capas, tipos, impedimentos ni épicas.
- Una discrepancia etiqueta↔tablero se resuelve a favor de la etiqueta canónica, siempre que la transición tenga evidencia válida. Una transición inválida se investiga y corrige; **ninguna etiqueta sustituye las compuertas del SDLC**.
- `done` y `cancelado` son terminales: las correcciones de lo publicado viajan en issues nuevas trazables.
- No se etiqueta automáticamente toda issue cerrada como `done`: `state_reason=not_planned`, `duplicate`, `invalid` y `wontfix` son `status:cancelado`.
- **Pendientes** conserva su compuerta manual: no se elimina la columna ni sus referencias hasta que el PO verifique de forma independiente las ediciones de flujo solicitadas. El aplazamiento de hosting a enero de 2027 se conserva en `status:pendientes` (#743–#746).

## Transiciones

Matriz válida (verificada por `scripts/issue-status-lib.mjs` con pruebas):

- `por-iniciar` → `en-progreso` | `bloqueado` | `pendientes` | `cancelado`
- `en-progreso` → `testing` | `por-iniciar` | `bloqueado` | `pendientes` | `cancelado`
- `testing` → `en-progreso` (devolución bloqueante) | `por-liberar` | `bloqueado` | `cancelado`
- `por-liberar` → `en-progreso` (devolución de Release) | `done` | `cancelado`
- `bloqueado` → `por-iniciar` | `en-progreso` (estado de retorno documentado) | `cancelado`
- `pendientes` → `por-iniciar` | `cancelado`
- `done`, `cancelado` → terminal

Por rol:

- **Refinamiento:** clasifica por REST, asigna estado inicial (`status:por-iniciar`); ninguna issue nueva queda sin estado.
- **Development:** consume `status:por-iniciar`/`status:en-progreso`; al tomar marca `en-progreso`; con DoD registra el handoff y aplica `status:testing` por REST. No espera al tablero.
- **Testing:** consume `status:testing` con handoffs válidos por SHA exacto; devolución → `status:en-progreso`; aprobación completa → `status:por-liberar`. No repite validaciones por retraso administrativo del tablero.
- **Release:** consume `status:por-liberar` por REST; re-verifica elegibilidad, SHA, reviews, clasificación financiera, CI y controles; tras publicación productiva acreditada aplica `status:done` y cierra. Un fallo de GraphQL no impide una publicación cuya elegibilidad se acredite por completo con fuentes autorizadas; ningún gate se flexibiliza.
- **Gestión de Bloqueados:** consume `status:bloqueado`; elimina impedimentos (investigación, refinamiento, coordinación, resolución técnica, recuperación de decisiones); al desaparecer el impedimento aplica el estado de retorno documentado. Es además la dueña del reconciliador del tablero.

## Mecanismo (REST, idempotente, verificable)

`scripts/issue-status.mjs`:

```sh
node scripts/issue-status.mjs get 632
node scripts/issue-status.mjs set 632 --to por-liberar --from testing --sha <sha40>
node scripts/issue-status.mjs audit            # issues con 0 o >1 estados (falla cerrado)
node scripts/issue-status.mjs labels --ensure  # crea la taxonomía con read-after-write
```

La sustitución preserva todas las demás etiquetas, detecta estados
incompatibles (cero/múltiples), rechaza transiciones obsoletas contra el
estado esperado, evita regresiones administrativas (verifica el estado
canónico antes de mutar), reintenta una vez ante cambios concurrentes sin
sobrescribir trabajo ajeno y confirma con read-after-write. Contrato probado
en `scripts/issue-status.test.mjs`.

### Compuerta de dictámenes hacia por-liberar (#931, PO 2026-12-21)

La promoción `testing → por-liberar` es fail-closed ante evidencia: exige el
SHA del candidato (`--sha`, 40 hex) y comentarios en la issue que acrediten
los dictámenes exigidos citando ese SHA — **Testing independiente siempre**,
y **Integridad Financiera** para issues con etiqueta `fin:F2`/`fin:F3`. No
existe bandera de bypass; la idempotencia (estado ya vigente) no exige
evidencia. En paralelo, la **compuerta de despliegue** de #931
(`scripts/release-dictamen-gate.mjs`, cableada en la ventana ordinaria y en
el despacho directo de producción) bloquea la publicación efectiva de
cualquier contenido `fin:F2`/`fin:F3` integrado en el rango
`release/last...candidato` sin sus dictámenes vigentes, sin mirar etiquetas
de estado y fallando cerrado ante errores de obtención; la vía Sev-1
autorizada conserva sus controles propios (#885). Contratos probados en
`scripts/dictamen-evidence.test.mjs`, `scripts/dictamen-gate.test.mjs` y
`scripts/issue-status.test.mjs`.

## Reconciliador único del tablero

`scripts/board-reconcile.mjs` es la **única** automatización ordinaria de
sincronización tablero←etiquetas; pertenece a la gestión de Bloqueados. Las
demás sesiones operan por REST y encolan sus transiciones:

```sh
node scripts/board-reconcile.mjs enqueue 632 --target por-liberar --evidence "QA12: compuertas completas"
node scripts/board-reconcile.mjs run
node scripts/board-reconcile.mjs queue
node scripts/board-reconcile.mjs sync          # recuperación stateless
```

- Cola persistente en `~/.local/share/store-os/board-queue.json`; cache de IDs de proyecto/campo/opciones/ítems en `board-cache.json`.
- Consultas específicas e incrementales (nunca volcados completos recurrentes).
- Verifica el estado canónico antes de aplicar cada cambio —y lo re-verifica inmediatamente antes de cada mutación (último-canónico-gana)—; read-after-write en cada mutación.
- Detecta divergencias y re-objeta las entradas obsoletas al estado canónico.
- Ante un rate limit **real** de GraphQL termina ordenadamente conservando los pendientes; sin temporizadores, esperas ni ciclos de reintento. No se confía en la lectura de `rate_limit` (puede venir cacheada): el agotamiento se detecta en la operación. Un fallo transitorio (no rate limit) conserva la entrada y la pasada continúa con el resto.
- **Recuperación stateless (PO, 2026-12-13):** la cola local es una optimización, nunca una dependencia. `sync` deriva todo lo pendiente comparando las etiquetas canónicas (REST) con la columna de cada issue en el tablero (consulta específica por issue) y lo aplica con read-after-write: tras una interrupción, agotamiento de cuota o pérdida del archivo de cola, la siguiente ejecución de `sync` reconstruye y completa la sincronización sin perder transiciones.
- **Cobertura abiertas y cerradas + incorporación automática (#900, PO 19-dic-2026):** `sync` cubre issues abiertas y cerradas con etiqueta de estado (cerradas por consulta acotada por etiqueta, incluida la transición a Done; el caso #784) e incorpora automáticamente al Project las historias con estado canónico ausentes del tablero.
- **Verificación efectiva (#900, PO 19-dic-2026):** tras cada `sync` se relee el tablero contra las etiquetas canónicas vigentes; el informe (`report {...}`, JSON en una línea) lista la deriva residual y el comando termina con exit 2 si queda deriva. Sin verificación completa no se afirma éxito.
- **Disparo determinista (#900, PO 19-dic-2026):** `.github/workflows/status-labels-guard.yml` ejecuta `board-reconcile.mjs sync` cada día (11:10 UTC) con el token nativo del repositorio y `projects: write` a nivel de job, además de `workflow_dispatch`. Las transiciones vía `issue-status.mjs set` encolan solas en la misma cola; encolar es best-effort y nunca falla la transición.
- Prohibido contratar servicios, usar cuentas adicionales o eludir límites de GitHub.

## Prevención

El control periódico `audit` falla cerrado si alguna issue queda sin
exactamente una etiqueta de estado. Está cableado en CI
(`scripts/issue-status.test.mjs`, `scripts/board-reconcile.test.mjs`) y en el
flujo ligero `.github/workflows/status-labels-guard.yml`, sin infraestructura
ni dependencias facturables nuevas.

## Creación de issues

Toda issue nueva nace con su etiqueta de estado (`status:por-iniciar` por
defecto). Las plantillas de issue lo incluyen como campo obligatorio y CI lo
audita.
