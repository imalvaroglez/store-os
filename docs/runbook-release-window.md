# Runbook — Ventana diaria de liberación (#317)

Mecanismo: `.github/workflows/release-window.yml`. Orquesta una ventana diaria
con tres entradas: cron, fallback al terminar CI exitoso de `main` y despacho
manual. Los tres congelan un SHA de `main`, comprueban guard de versión/notas
y usan el pipeline `ci.yml` con `release_production=true`. No abre gates de
producto ni relaja los existentes.

## Horario

- **Cron `30 13 * * *` UTC = 07:30 `America/Mexico_City`** (UTC-6 fijo; México
  no tiene DST; calendario del guardián diario de liberación, PO 2026-11-16).
  GitHub Actions puede retrasar el inicio; el cron sigue como respaldo y ya no
  es la única entrada.
- Duración medida del release dispatch: **18–25 min** (suites + deploy-rules +
  deploy + verificación). Objetivo: verificado ~08:00, al arranque de Fer.
- El scheduler y los eventos de GitHub no ofrecen SLA de inicio o conclusión.
  Si el cron se retrasa, el fallback puede iniciar al terminar CI de `main`
  después de las 06:00 CDMX. Si no hay un evento de CI elegible, queda el
  despacho manual; ninguna vía salta pruebas.

## Entradas y selección del candidato

- **`schedule`:** inicia la comprobación diaria a las 07:30 CDMX.
- **`workflow_run`:** escucha solo el workflow `CI` completado. El job acepta
  únicamente `event=push`, rama `main` y conclusión exitosa. No descarga
  artefactos ni ejecuta el código del payload: hace checkout del workflow en
  la rama predeterminada y compara el SHA del evento con la punta actual de
  `origin/main`. El corte de preparación es 06:00 CDMX; una corrida previa
  al corte no se publica por esta vía.
- **`workflow_dispatch`:** respaldo manual ya existente; `dry_run=true`
  evalúa guards sin despachar ni escribir tags.
- **Máximo una publicación verificada por día CDMX:** después de que el
  endpoint productivo sirve la versión esperada, se escribe el tag
  `release-window/AAAA-MM-DD` junto con `release/<versión>` y `release/last`.
  Las entradas posteriores ese día terminan como no-op. El tag diario no se
  escribe antes de verificar el endpoint.
- **Reuso sin segunda suite:** antes de despachar, el orquestador consulta el
  verificador fail-closed de CI existente. `release_reuse_ci=true` solo se
  envía si un run de `.github/workflows/ci.yml` está completo y exitoso para
  ese SHA exacto, en `push` de `main`, y sus jobs únicos `build-test` y
  `rules-and-e2e` concluyeron `success`. La CI de release vuelve a verificar
  esa evidencia y aún ejecuta release guard, Functions, reglas/paridad,
  despliegue de Vercel y posverificación. Si no hay evidencia exacta o la API
  falla, se despacha CI completo; no se omite ningún gate.

## Qué hace la ventana, en orden

1. **Evalúa la entrada y congela el candidato**: schedule/manual usan la punta
   de `origin/main`; `workflow_run` requiere que el SHA de ese run siga siendo
   la punta actual. Los guards se
   evalúan con checkout explícito de ese SHA. El despacho va por la RAMA
   `main` (los jobs deploy de `ci.yml` exigen `ref_name == 'main'`) y el run
   resultante se verifica contra el SHA congelado: si `main` se movió en la
   brecha, el run se **cancela** y la ventana falla cerrado — jamás se libera
   un commit distinto del evaluado (revisión #318 B3).
2. **Guard de contenido**: diff contra el tag `release/last`. Solo cambios
   documentales (`docs/`, `*.md`) o nada → **NO-OP** (nunca versión vacía).
3. **Guard de versión/notas (el existente)**: `scripts/check-release.cjs` con
   probe a producción. "Ya sirve esa versión" → NO-OP. Versión/notas
   inválidas → **fail-closed**.
4. **Dictámenes del lote**: `scripts/release-review-gate.mjs` recorre las PRs
   fusionadas desde `release/last`, asocia cada una con su historia y consulta
   las reviews públicas de GitHub. Exige clasificación `fin:F0`–`fin:F3`,
   Code, UX y Release en reviews separadas sobre el head SHA actual y, para
   F2/F3, Integridad Financiera en otra review. La descripción del PR identifica
   la sesión de Development y cada review incluye el UUID del thread que la
   origina. El gate exige UUIDs presentes y distintos, pero no autentica por sí
   mismo que pertenezcan a esos threads. Antes de firmar
   `Store-OS-Release: APPROVED`, la sesión Release contrasta cada UUID con el
   registro de threads y handoffs de Codex para confirmar roles, independencia
   y SHA. GitHub puede mostrar la misma cuenta para sesiones distintas. Si el
   registro de Codex no está disponible o no confirma la separación, Release
   no firma y el gate falla cerrado. Una solicitud de cambios, SHA anterior,
   error de API, referencia sin asociar o dictamen faltante detiene la ventana
   antes del dispatch. No se requiere secreto, proyecto ni servicio adicional.
5. **Despacho congelado**: `gh workflow run ci.yml --ref main -f
   release_production=true`. Si el verificador aprobó las suites exactas se
   añade `release_reuse_ci=true`; de lo contrario, el run las ejecuta. El
   workflow de release confirma que el SHA despachado es la punta de `main`.
   Ambos caminos conservan el release guard, deploy de Functions, reglas con
   paridad y deploy de Vercel Production.
6. **Espera el run** (`gh run watch --exit-status`, timeout 75 min). Gate en
   rojo → la ventana FALLA; **sin auto-reintento**.
7. **Verificación posdeploy**: sondea el `<meta name="store-os-version">` de
   `https://store-os-alpha.vercel.app` hasta coincidir con la versión del
   candidato; sin coincidencia → fail-closed.
8. **Trazabilidad**: tras la posverificación, tags `release/<versión>`,
   `release/last` y `release-window/AAAA-MM-DD` sobre el SHA.

Anti-carreras: `concurrency: release-window` (una ventana a la vez; una
ventana tardía jamás cancela la anterior). Anti-duplicado: guard de versión
contra lo servido + tag `release/last`.

## Fallas y recuperación

Para diagnosticar y decidir ante versiones parciales, usa el procedimiento
de solo lectura [Diagnóstico y recuperación de una publicación parcial](partial-release-recovery.md).
No reintentes ni despliegues desde una estación.

| Síntoma | Acción |
|---|---|
| Dictámenes ausentes, vencidos, rechazados o clasificación financiera ausente | No se despacha producción. Actualizar la historia/PR y obtener las reviews independientes sobre el head SHA vigente; no reusar aprobaciones de una cabeza anterior. |
| Gate del run en rojo (suite/deploy) | La ventana se detiene sola (fail-closed). Revisar el run; si es un flake conocido (ver #291), `gh run rerun <id> --failed` y luego **despacho manual** (abajo). Si es real: corregir en rama+PR; la historia queda Por liberar para la siguiente ventana. |
| El cron no arrancó / corrió tarde | CI exitoso elegible de `main` después de las 06:00 activa la ventana por evento. Si no hubo tal evento o también se retrasó, usar **despacho manual**: Actions → `release-window` → Run workflow (sin `dry_run`). Conserva los mismos guards y gates. |
| Ventana anterior aún corriendo | `concurrency` encola la nueva; no hay acción. |
| «main se movió tras el congelamiento» | El orquestador canceló el run y NO liberó nada. Reintentar con despacho manual en cuanto main esté quieto (segundos). |
| Ya existe `release-window/AAAA-MM-DD` | La publicación verificada de ese día está registrada; las entradas siguientes son no-op. No borrar el tag para repetir una publicación ordinaria. |
| Producción no sirve la versión tras el deploy | La ventana falla en verificación. NO reintentar a ciegas: revisar el deploy en Vercel y el log del run; recuperar por despacho manual tras entender la causa. |

Ninguna recuperación salta pruebas: siempre reusa el camino completo del
dispatch (las únicas excepciones Sev-1 — `sev1_reuse_ci` y `sev1_reuse_tree`
por identidad completa de árbol, #885 — siguen siendo exclusivas del runbook
Sev-1).

## Qué NO hace la ventana

- No toca issues: el cierre `status:por-liberar` → `status:done` por REST lo aplica
  la sesión ejecutora tras leer el resultado y el tag, con evidencia, y encola la
  sincronización del tablero al reconciliador único.
- No construye desde ramas arbitrarias (solo SHAs de `main`).
- No escribe datos/seeds productivos; no crea versiones vacías.

## Notas para Fer

- **Dentro de la app:** la nota de cada versión viaja en
  `src/releases/releases.json` (se escribe en el PR de cada historia) y Fer la
  ve en el pie de la app al desplegar — disponible desde las ~08:00 aunque la
  sesión ejecutora esté caída.
- **Mensaje WhatsApp copiable (`docs/releases/notas-para-fer.md`):** lo
  redacta la sesión ejecutora al cerrar los estados por REST tras la ventana (usa
  la sección "En esta versión" del job summary como fuente). Si la sesión
  está caída a la hora de la ventana, ese mensaje queda pendiente hasta su
  siguiente ciclo — el bloqueo se ve en las issues aún con `status:por-liberar` y no pierde información.

## Primera vez / adopción

1. Integrar el workflow tras la aprobación de Testing independiente y CI completo en verde.
2. **Dry-run**: Actions → `release-window` → Run workflow → `dry_run=true`.
   Debe imprimir candidato+versión y "NO se despachó nada".
3. **Ventana manual real** (bautismo): Run workflow sin dry_run con un
   candidato válido — valida congelamiento, dispatch, verificación y tags.
4. Desde entonces el cron gobierna; el tag `release/last` queda sembrado.
