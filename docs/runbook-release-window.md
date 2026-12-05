# Runbook — Ventana diaria de liberación (#317)

Mecanismo: `.github/workflows/release-window.yml`. Orquestador programado que
**despacha el botón que ya existía** (`ci.yml` con `release_production=true`
sobre un SHA congelado de `main`). No abre gates nuevos; no relaja ninguno.

## Horario

- **Vercel Cron `0 9 * * *` y `0 10 * * *` UTC = 03:00 y 04:00 CDMX**. Son
  dos oportunidades para detectar que no existe un intento de hoy y despachar
  el workflow existente, independientes del scheduler de GitHub. En Hobby la
  precisión es por hora (±59 min), así que se adelantan para dejar margen antes
  de las 07:00; no constituyen una garantía horaria.
- **GitHub Actions conserva `30 13 * * *` UTC = 07:30 CDMX** como tercera
  oportunidad. Su historial en este repo mostró retrasos de 5 h 49 min a
  8 h 20 min, por lo que no se usa como único reloj de la ventana.
- Duración medida del release dispatch: **18–25 min** (suites + deploy-rules +
  deploy + verificación). Si el primer cron Vercel arranca dentro de su
  precisión documentada, la verificación normalmente ocurre antes de las
  05:00; el segundo deja otra oportunidad de concluir antes de las 06:00. Una
  caída compartida de los schedulers todavía puede retrasar la liberación.
- El candidato se congela al iniciar el primer intento que llega a GitHub. Los
  merges posteriores esperan a la siguiente ventana. Los gates nunca se
  acortan para cumplir el reloj.

## Causa raíz de las ventanas ausentes

- Se verificó que el workflow estaba `active`, vive en `main` y conservaba el
  cron correcto. En varios días no existía run alguno del evento `schedule`,
  mientras que otros runs sí aparecieron con retrasos de hasta 8 h 20 min.
- Eso descarta una falla del orquestador después de iniciar: en los días
  ausentes GitHub no materializó el evento en una corrida visible. GitHub
  documenta que la cola `schedule` puede retrasar o descartar eventos durante
  alta carga; la API del repositorio no expone un registro del evento que se
  perdió, así que no se puede atribuir cada ausencia a una causa interna más
  precisa.
- La solución registra el intento en la API de Actions y consulta ese
  historial desde Vercel. No depende de una sesión interactiva ni de una
  terminal abierta.

## Watchdog persistente

- `vercel.json` programa dos invocaciones diarias de
  `/api/release-window-watchdog`; la función es Node.js sin almacenamiento
  adicional. Lee las corridas del workflow `release-window.yml` en `main`
  usando la API de GitHub y solo despacha ese mismo workflow si no existe un
  intento hoy ni uno activo. El workflow conserva su congelamiento de SHA,
  release guard, CI, deploy-rules/paridad, verificación posdeploy y tags.
- Un intento fallido del día bloquea nuevos despachos automáticos. El watchdog
  no reintenta CI ni un deploy fallido; el runbook conserva la recuperación
  manual tras revisar la causa. Si el primer POST de GitHub queda ambiguo, el
  siguiente chequeo vuelve a leer el historial antes de despachar y el guard
  dentro de GitHub evita un segundo intento automático.
- Vercel Cron no reintenta una invocación fallida. El segundo cron recupera una
  primera invocación ausente; el schedule de GitHub sigue siendo la tercera
  oportunidad. Si ambos proveedores fallan, se mantiene el despacho manual.
- Para activarlo se requieren secretos **solo de Production**: `CRON_SECRET`
  (autenticación del endpoint) y `GITHUB_RELEASE_TOKEN` (token fine-grained con
  permiso `Actions: read/write` únicamente en este repositorio). Nunca se
  registran sus valores. La función responde 503 si falta alguno. Por el
  mandato actual no se crean ni modifican secretos desde esta entrega; el
  watchdog no estará activo en producción hasta que el PO autorice y configure
  esos valores y se publique el cambio.
- El volumen esperado es de dos invocaciones diarias; cada una hace cinco
  consultas pequeñas de estados activos y una lectura del día (con páginas
  adicionales solo si hay más de 100 corridas hoy), más un despacho cuando
  corresponde. Aun en el caso normal son menos de 400 lecturas de API al mes y
  hasta 60 invocaciones de Function, muy por debajo del millón incluido en
  Hobby. Vercel Cron está disponible sin cargo; no se usa Firestore, Storage ni
  otro servicio facturable.

## Qué hace la ventana, en orden

1. **Congela el candidato**: SHA de `origin/main` al arranque; los guards se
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
4. **Despacho congelado**: `gh workflow run ci.yml --ref main -f
   release_production=true` (por la RAMA: los jobs deploy exigen
   `ref_name == 'main'`; el run se verifica contra el SHA congelado) — el run
   construye EXACTO ese commit (suites completas, deploy-rules con paridad,
   release guard, deploy Vercel prod).
5. **Espera el run** (`gh run watch --exit-status`, timeout 75 min). Gate en
   rojo → la ventana FALLA; **sin auto-reintento**.
6. **Verificación posdeploy**: sondea el `<meta name="store-os-version">` de
   `https://store-os-alpha.vercel.app` hasta coincidir con la versión del
   candidato; sin coincidencia → fail-closed.
7. **Trazabilidad**: tags `release/<versión>` y `release/last` sobre el SHA.

Anti-carreras: `concurrency: release-window` (una ventana a la vez; una
ventana tardía jamás cancela la anterior). Anti-duplicado: guard de versión
contra lo servido + tag `release/last`.

## Fallas y recuperación

| Síntoma | Acción |
|---|---|
| El endpoint watchdog devuelve 503 | Confirmar que ambos secretos están configurados en Production; no ejecutar un despacho directo desde la función. Usar el respaldo manual si falta autorización/configuración. |
| El endpoint watchdog devuelve 502 | Revisar log sin copiar credenciales; confirmar permisos/API de GitHub. El siguiente chequeo reevalúa el historial, y solo intenta despachar si no se creó una corrida. |
| El watchdog informa `already-attempted` | Abrir la corrida de hoy. Si pasó, la ventana ya fue atendida; si falló, corregir la causa y usar el despacho manual deliberado. |
| Gate del run en rojo (suite/deploy) | La ventana se detiene sola (fail-closed). Revisar el run; si es un flake conocido (ver #291), `gh run rerun <id> --failed` y luego **despacho manual** (abajo). Si es real: corregir en rama+PR; la historia queda Por liberar para la siguiente ventana. |
| El scheduler no arrancó / corrido tarde | **Despacho manual de respaldo**: Actions → `release-window` → Run workflow (sin dry_run). Idéntico camino y gates. Alternativa última: el despacho directo de siempre (`ci.yml` → `release_production=true`). |
| Ventana anterior aún corriendo | `concurrency` encola la nueva; no hay acción. |
| «main se movió tras el congelamiento» | El orquestador canceló el run y NO liberó nada. Reintentar con despacho manual en cuanto main esté quieto (segundos). |
| Producción no sirve la versión tras el deploy | La ventana falla en verificación. NO reintentar a ciegas: revisar el deploy en Vercel y el log del run; recuperar por despacho manual tras entender la causa. |

Ninguna recuperación salta pruebas: siempre reusa el camino completo del
dispatch (la única excepción Sev-1 con `sev1_reuse_ci` sigue siendo exclusiva
del runbook Sev-1).

## Qué NO hace la ventana

- No toca issues ni el tablero: el cierre `Por liberar → Done` lo reconcilia
  la sesión ejecutora tras leer el resultado y el tag, con evidencia.
- No construye desde ramas arbitrarias (solo SHAs de `main`).
- No escribe datos/seeds productivos; no crea versiones vacías.

## Notas para Fer

- **Dentro de la app:** la nota de cada versión viaja en
  `src/releases/releases.json` (se escribe en el PR de cada historia) y Fer la
  ve en el pie de la app al desplegar — disponible desde las ~08:00 aunque la
  sesión ejecutora esté caída.
- **Mensaje WhatsApp copiable (`docs/releases/notas-para-fer.md`):** lo
  redacta la sesión ejecutora al reconciliar el tablero tras la ventana (usa
  la sección "En esta versión" del job summary como fuente). Si la sesión
  está caída a la hora de la ventana, ese mensaje queda pendiente hasta su
  siguiente ciclo — el bloqueo se ve en el tablero (historias aún en Por
  liberar) y no pierde información.

## Primera vez / adopción

1. Integrar el workflow tras la aprobación de Testing independiente y CI completo en verde.
2. **Dry-run**: Actions → `release-window` → Run workflow → `dry_run=true`.
   Debe imprimir candidato+versión y "NO se despachó nada".
3. **Ventana manual real** (bautismo): Run workflow sin dry_run con un
   candidato válido — valida congelamiento, dispatch, verificación y tags.
4. Desde entonces el cron gobierna; el tag `release/last` queda sembrado.
