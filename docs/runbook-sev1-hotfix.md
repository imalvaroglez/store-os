# Runbook: vía urgente Sev-1 (contención, hotfix y verificación)

La vía directa existe para restablecer una operación crítica durante un Sev-1. El PO declara el incidente y autoriza explícitamente la publicación directa. La vía ordinaria y el reuso de CI de #227 siguen disponibles.

## 1. Declarar el incidente

Solo el PO declara un Sev-1. Umbral: corrupción/pérdida activa de datos
financieros o existencias, cobro o saldo indebido causando operaciones
incorrectas, exposición de datos, o bloqueo de una operación crítica de venta o atención sin
alternativa segura. Un fallo visual es urgente pero no Sev-1 por sí mismo.

Al declarar: una sola issue (la del incidente), un responsable de la
contención, y pausa de features nuevas mientras exista daño activo.

## 2. Contener primero (paralelo al diagnóstico)

- **Contención específica del flujo inseguro** si es más rápida que un release
  (p. ej. deshabilitar el paso afectado). Preferible cuando existe.
- **Rollback de Vercel** solo como contención de la APP y después de aplicar el
  [procedimiento de recuperación parcial](partial-release-recovery.md): reconcilia
  los cinco componentes, demuestra que el destino es compatible y reversible, y
  obtiene autorización explícita del PO antes del despacho guardado por CI. No
  se infiere que la versión inmediatamente anterior sea segura. Este rollback
  NO revierte Firestore, reglas ni operaciones monetarias; cualquier reparación
  de datos es un cambio separado, exacto y autorizado.
- Respaldos: verificar el backup reciente ANTES de cualquier reparación.

## 3. El hotfix y su release

### Vía directa autorizada (parche de aplicación)

**Alcance exclusivo: parches de aplicación.** La excepción no incluye desplegar reglas de Firestore ni índices (requieren su ruta separada con CI completo y paridad verificada del desplegado) ni reparar datos (requieren alcance exacto, respaldo verificado y una autorización expresa separada del PO).

1. Identifica el despliegue activo y su commit. Crea un worktree sobre ese commit y registra en la issue **quién autorizó cada una de las dos condiciones y cuándo** (la declaración del Sev-1 y la publicación directa — una autorización no implica la otra), la operación bloqueada y el resultado esperado. Conserva el ID del despliegue previo para volver a él.
2. Reproduce el fallo con datos sintéticos en local. Aplica el cambio mínimo y comprueba que la regresión falla antes y pasa después. Usa emulador si el flujo toca Auth, Firestore, cobros o existencias. Si el fallo no se reproduce, registra qué evidencia falta y elige una contención que puedas verificar.
3. Comprueba que el parche es compatible con las reglas, índices y esquema que ya están en producción. Si necesita cambiar alguno, usa el flujo de CI correspondiente. No leas ni escribas datos de producción desde desarrollo.
4. **No publiques producción desde una estación local.** Sigue la ruta de GitHub Actions descrita en [el runbook de release](runbook-release-window.md); para Sev-1, despacha desde la punta de `main` con `release_production=true` y:
   - `sev1_reuse_ci=true` únicamente cuando el SHA exacto ya tenga build y suites obligatorias exitosos; o
   - `sev1_reuse_tree=<SHA acreditado>` únicamente cuando la punta integrada tenga árbol COMPLETO idéntico al del candidato acreditado (ver «Reuso de CI por identidad de árbol» abajo).

   El flujo conserva sus guards de release, despliegue de reglas, paridad y verificación. No ejecutes `firebase deploy`, `vercel deploy --prod` ni `vercel promote` localmente.

Si un Sev-1 deja componentes en SHAs distintos, falla la comprobación posterior o la evidencia es desconocida/contradictoria, conserva el run, aplica **HOLD** y sigue el [procedimiento de recuperación parcial](partial-release-recovery.md). Ese procedimiento exige inventario fresco por componente, registro de las acciones previas y sus efectos, y nueva evaluación de compatibilidad e idempotencia; toda incógnita mantiene el HOLD. Es diagnóstico y evaluación de elegibilidad, no autorización de mutaciones, excepciones ni restauraciones.
5. Comprueba la versión en el dominio público y pide a la operadora que reintente su tarea conservando el borrador solo después de reconciliar y validar el estado. Si la comprobación falla, aplica **HOLD**: no vuelvas al despliegue previo directamente. Usa el [procedimiento de recuperación parcial](partial-release-recovery.md); prueba incompatibilidad y reversibilidad para elegir rollback, prepara una reversión revisada en un PR hacia `main`, obtiene autorización explícita del PO y completa CI y los gates ordinarios de Release antes de cualquier despacho. Si compatibilidad, efectos previos o reversibilidad siguen desconocidos, no ejecutes el rollback y conserva el HOLD.
6. Registra commit, versión, despliegue y evidencia. Abre o actualiza el PR que incorpora el parche a `main`. Incorpóralo antes de cualquier otra publicación que pudiera retirar la corrección. La integración sigue las revisiones del repositorio.

Ejemplo: #391, versión 1.15.3. Se reprodujo el rechazo al sustituir colores de una ficha borrada, se publicó sobre la 1.15.1 y la operadora pudo guardar el pedido existente.

### Reuso de CI cuando el commit exacto ya está probado

1. Un PR mínimo desde `main`: parche + regresión exacta del incidente +
   **versión incrementada y notas** (el release guard sigue vigente en la vía
   Sev-1 — no se omite; vive en `deploy-functions`, la primera mutación de
   producción de un release). Merge con revisión humana.
2. Esperar el CI del push (build-test + rules-and-e2e sobre ese commit).
3. Despachar la vía Sev-1 desde la **punta de main**:

   ```bash
   gh workflow run ci.yml --ref main -f release_production=true -f sev1_reuse_ci=true
   ```

### Reuso de CI por identidad de árbol (#885): punta integrada idéntica al candidato acreditado

Precedente 1.38.1 (#883): el candidato acreditado `80cd1257` y la punta integrada tras el merge `8c31302e` tenían el MISMO árbol completo (`git rev-parse <sha>^{tree}` = `bd213582`; diff de cero archivos), y la vía vigente aun así esperó más de 12 h un CI de push redundante sobre el commit de merge. Cuando el árbol completo coincide, ese despacho puede salir de inmediato:

```bash
gh workflow run ci.yml --ref main -f release_production=true -f sev1_reuse_tree=<SHA acreditado>
```

Un solo mecanismo de reuso por despacho: combinar `sev1_reuse_tree` con `sev1_reuse_ci` o `release_reuse_ci` falla cerrado en `release-ci-verify` y no despliega nada.

`scripts/check-sev1-ci-reuse.cjs --tree-of` resuelve cada hecho con Git DENTRO del runner (el checkout corre con `fetch-depth: 0`) y **falla cerrado**: aprueba el reuso sólo si TODAS estas condiciones se verifican; cualquier fallo deniega con motivo preciso y el release no ocurre.

- El SHA acreditado y el despachado son ids completos de 40 hex; el claim del cliente nunca se cree: los datos los resuelve Git en el runner.
- El commit despachado es la punta VIGENTE de `origin/main` al momento de la verificación (frescura: ningún cambio de protecciones ni del workflow queda atrás).
- **Identidad de árbol COMPLETA**: `git rev-parse S^{tree}` === `git rev-parse A^{tree}`. `git diff --stat` es diagnóstico auxiliar y no acredita nada; tampoco un diff parcial ni un check de guards.
- **Procedencia**: el SHA acreditado es ancestro del despachado, o idéntico a él (merge/fast-forward real; cherry-pick u historia no relacionada deniega; ascendencia indeterminable deniega).
- **Evidencia confiable del acreditado, idéntica a la exigida hoy**: una corrida COMPLETADA y EXITOSA del workflow CI (`.github/workflows/ci.yml`) con evento `push` de `main` para el SHA acreditado, con jobs `build-test` y `rules-and-e2e` únicos y en `success` (corrida sólo de PR o push sólo-documentación NO acredita).
- La identidad de árbol ES la prueba de que `ci.yml` y los scripts de los jobs dependientes de la evidencia quedaron byte-idénticos entre ambos commits; no hay nada más que comparar.

Lo que NO cambia: release guard (versión+notas), despliegue/paridad de reglas, guard de entorno (`check-env.cjs` dentro del build de Vercel con secrets del environment Production), destino Firebase y permisos del environment Production. Sin `sev1_reuse_tree`, el despacho corre TODO como siempre.

### Qué hace `sev1_reuse_ci` (y qué no)

- `release-ci-verify` corre `scripts/check-sev1-ci-reuse.cjs`, que **falla cerrado**
  y solo aprueba el reuso si, para el commit exacto despachado:
  - es la punta actual de `origin/main`;
  - existe una corrida completada y exitosa del workflow CI con evento `push`
    para ese SHA; y
  - esa corrida tiene los jobs `build-test` y `rules-and-e2e` en `success`
    (un push solo-documentación da run verde SIN esas suites: no cuenta).
- Aprobado el reuso, `build-test` y `rules-and-e2e` se saltan y el release
  continúa: `deploy-functions` (con release guard), `deploy-rules` (paridad) y
  `deploy` (producción).
- Rechazado el reuso (SHA distinto, CI inexistente o fallido, corrida de PR,
  SHA no-punta), el release **no ocurre**: corre las suites o despacha desde la
  punta tras integrar el hotfix.
- Sin `sev1_reuse_ci`, el despacho corre TODO como siempre — la vía normal no
  cambia en nada.

### Registro durable por incidente y rescate de ejecuciones huérfanas (#885)

Todo Sev-1 declarado abre **un registro versionado** en
`docs/incidents/sev1-<fecha>-<issue>.json` ([contrato y esquema](incidents/README.md)).
Es el registro durable del incidente: vincula la autorización PO verificable,
el alcance, el **responsable activo del incidente** (que no termina al entregar
un PR), el candidato (SHA y árbol completos), los sellos de evidencia
(dictámenes, corridas CI y guards, identidad de árbol, publicación, reparación
de datos), la versión, los componentes y los tiempos por fase (declaración →
contención → aprobación → despacho → producción → resultado comercial).
Separa contención, reparación de código y reparación de datos; el **resultado
comercial** se mantiene abierto hasta verificarse — una publicación no cierra
un incidente de datos. Correcciones append-only vía `revisions`; lo
desconocido se registra `null`, nunca se fabrica.

```bash
# Validar (fail-closed; un registro inválido bloquea el despacho event-driven)
node scripts/incident-registry.mjs validate --dir docs/incidents

# Plan de rescate idempotente: detecta ejecuciones huérfanas y estados
# abandonados; NUNCA ejecuta nada remoto — actúa el dueño del incidente
node scripts/incident-registry.mjs rescue-plan --dir docs/incidents
```

El plan señala, con acciones concretas y si requieren autorización PO: sin
dueño activo, aprobación acreditada sin despacho, despacho huérfano sin
producción verificada, publicación sin resultado comercial verificado,
reparación de datos pendiente, excepciones acreditadas abiertas, instantes
faltantes con evidencia, incidente estancado y archivos inválidos. El dueño
del incidente lo ejecuta al inicio de su turno y ante cada handoff.

### Despacho event-driven acreditado (opt-in, #885)

`.github/workflows/sev1-dispatch.yml` extiende la vía urgente sin tocar
`ci.yml` ni la ventana: cuando la corrida CI de **push sobre `main`** termina
verde en la punta de `main` (la evidencia exigida por la decisión PO —
alternativa (a) ratificada) y el registro acredita **un** incidente activo
con autorización y aprobación registradas cuyo candidato es ese SHA, el
despacho sale de inmediato por el **mismo contrato probado** de la ventana
(`scripts/release-window-dispatch.mjs`): release guard, destino Production,
orden de componentes, paridad y verificación corren siempre; el reuso de
suites sólo se marca si `scripts/check-sev1-ci-reuse.cjs` aprueba el SHA
exacto (denegado, se despacha con suites completas).

- **Opt-in doble:** el camino automático requiere la variable de repositorio
  `SEV1_EVENT_DISPATCH_ENABLED=true` (Release/PO la activa tras el ensayo
  sintético acreditado de Testing) y el incidente acreditado en el registro.
  Sin cualquiera de las dos, cada corrida es un no-op documentado.
- **Lock exclusivo compartido** con la ventana ordinaria (grupo
  `release-window`): el tren en curso jamás se cancela — el harness cede con
  motivo y el plan de rescate cubre la espera; acreditado el Sev-1, la
  ventana queda en cola. Doble despacho imposible: bloquea cualquier corrida
  `workflow_dispatch` de producción en curso y la historia reciente del SHA.
- **Contenido no confiado:** sólo se hace checkout de `main` local; el
  payload nunca se ejecuta; la credencial vive en el registro revisado por
  PR, no en comentarios.
- **Ensayo (drill):** `gh workflow run sev1-dispatch.yml -f dry_run=true`
  documenta el plan sin ejecutar nada; con `-f dry_run=false` despacha sólo
  ante incidente acreditado. En esta base el reuso es exact-SHA; el reuso por
  identidad de árbol del incremento 1 (#890) aplica a la vía manual al
  integrarse.
- **Régimen de exclusión:** sin registro válido o con el incidente ya
  despachado, la decisión es no-op con motivo — jamás un doble despacho.

## 4. Verificar y cerrar

- Versión servida (`<meta name="store-os-version">` en la URL de producción),
  actualización de PWA y recorrido crítico (sin perder capturas en curso).
- Señal verificable de que el error cesó (la métrica del incidente).
- Registrar en la issue: tiempos (declaración→contención, aprobación→disponibilidad),
  SHA liberado, versión y evidencia de verificación.
- Mantener el [registro del incidente](incidents/README.md) al día: el dueño
  del incidente registra el resultado comercial — código publicado
  (verificado con evidencia), datos históricos corregidos o excepciones
  identificadas, verificación y prevención (regresión) — con una nueva
  `revision` por corrección. `status: closed` exige publicación verificada,
  resultado de datos resuelto y regresión de prevención; una publicación no
  cierra un incidente de datos (#883 como referencia de aceptación).

## 5. Casos de prueba a partir de respaldos

Usa el respaldo cifrado y verificado solo como referencia local autorizada. Antes de preparar un fixture, anota qué relaciones provocan el fallo (por ejemplo, un pedido que apunta a una ficha eliminada y dos fichas nuevas). Reconstruye esas relaciones con IDs, nombres, claves, fechas e importes sintéticos. Conserva las condiciones de negocio que afectan la reproducción, como cantidad, estado, variante y existencia; excluye nombres reales, contactos, cuentas, notas, imágenes, referencias privadas y credenciales.

Revisa los campos del fixture con una lista de lo que se necesita para la prueba. Comprueba que reproduce el rechazo y que el parche lo resuelve en `store-os-dev` con servicios en localhost. Solo el fixture sintético y su prueba van a Git o CI. El respaldo y sus extractos permanecen fuera de Git, CI y servicios externos.

## 6. Ensayo (a ejecutar tras integrar este cambio)

Ensayar en dev con incidentes sintéticos, sin tocar producción:

1. **Guarda pura**: `node scripts/check-sev1-ci-reuse.cjs --self-test` (30 casos:
   exact-SHA — camino verde, push doc-only, suite fallida, corrida de PR, SHA
   no-punta, SHA de otro commit, SHA malformado, sin corridas, jobs de otra
   corrida, homónimo ajeno, hermano fallido, otra rama, duplicados — y #885 por
   árbol — árbol idéntico+ancestro, A===S, árbol distinto, árbol no resoluble,
   no ancestro, ascendencia indeterminable, no-punta, evidencia de PR,
   doc-only, suite fallida, sin evidencia, homónimo ajeno, malformados).
   Los contratos puros viven además en `src/lib/checkSev1CiReuse.test.ts`
   (vitest) y en `scripts/ci-required-gates.test.mjs` (rollup `ci-required`).
2. **Rechazos del guard en vivo**: despachar `sev1_reuse_ci=true` con un SHA
   sin CI verde (p. ej. recién empujado) → `release-ci-verify` debe fallar y NO
   ejecutarse `deploy`/`deploy-rules`. Igual con `sev1_reuse_tree` en tres
   formas: árbol distinto (el candidato avanzó tras acreditarse), SHA acreditado
   no ancestro (historia no relacionada), y evidencia sólo de PR del acreditado
   — cada uno deniega con su motivo y ningún deploy corre.
3. **Aprobación por árbol (forma 1.38.1)**: integrar un candidato cuyo merge
   no cambia el árbol (p. ej. merge de una rama ya contenida) y despachar
   `sev1_reuse_tree=<SHA acreditado>` inmediatamente → las suites se saltan,
   `release-ci-verify` aprueba y el tiempo aprobación→despacho no espera el CI
   de push del merge.
4. **Aprobación**: tras un push con CI verde, despacho Sev-1 → medir el tiempo
   de aprobación→disponibilidad contra el despacho normal (~12 min de suites
   ahorrados).
5. **Vía normal intacta**: un push normal y un despacho `release_production`
   sin `sev1_reuse_ci` ni `sev1_reuse_tree` deben correr ambas suites como hoy.
6. **Destino Firebase cruzado**: confirmar que la vía Sev-1 no evade el guard
   de entorno — `check-env.cjs` corre dentro del `vercel build` del deploy con
   los secrets del environment Production, independiente de las suites
   saltadas; un bundle apuntando a `store-os-dev` no puede pasar a producción
   por ninguna vía.
7. Retorno compatible: ensayar el flujo de rollback de Vercel en el entorno de
   preview (elegibilidad del plan, sin contratar nada).

## Fuentes

- Workflow vigente: `.github/workflows/ci.yml`
- Guard: `scripts/check-sev1-ci-reuse.cjs`
- Registro durable por incidente: `docs/incidents/README.md`, CLI `scripts/incident-registry.mjs`
- Despacho event-driven opt-in: `.github/workflows/sev1-dispatch.yml`, decisión `scripts/sev1-dispatch-decision.mjs`
- Vercel instant rollback: https://vercel.com/docs/instant-rollback
- Uso seguro de Actions: https://docs.github.com/en/actions/reference/security/secure-use
