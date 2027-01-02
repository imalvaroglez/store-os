# Watchdog → Functions v2 + Cloud Scheduler: contrato fijado y deltas de migración (#744, preparación)

**Estado: preparación LOCAL, sin despliegues, sin secretos, sin habilitación de servicios (PO, 2026-12-18).** Este documento fija, con pruebas sintéticas, los comportamientos que la migración real del watchdog (#740 → #744) debe conservar, y enumera los deltas concretos de la migración. La referencia de #740/#317 vive en los worktrees de sus sesiones (`codex/317-release-watchdog`, `codex/317-event-driven-fallback`) y **no fue modificada**.

## Entregable: harness sintético

- `scripts/watchdog-v2/contract.mjs` — modelo puro del objetivo: compuerta HTTP estilo Functions v2 (método, configuración, identidad OIDC) + política de decisión (puerto semántico del helper puro de #740). Toda I/O es inyectada (`fetchImpl`, `env`, reloj). No contiene secretos ni llamadas reales.
- `scripts/watchdog-v2/contract.test.mjs` — 18 pruebas node --test con payloads sintéticos de Cloud Scheduler (JWT/OIDC con `sub`/`aud`/`exp`), un GitHub falso mutable y reloj inyectado.

Ejecución: `node --test scripts/watchdog-v2/contract.test.mjs`.

## Comportamientos fijados (la migración debe conservarlos)

1. **Un watchdog global único** para todas las tiendas (el config no tiene dimensión de tienda); workflow `release-window.yml`, repositorio `imalvaroglez/store-os`.
2. **Dos cortes PO-aprobados de #317: 03:00 y 04:00 America/Mexico_City** → mapeo fijo UTC-6 (México abolió el DST en 2022): **09:00Z y 10:00Z**. La prueba fija el mapeo en fechas de verano e invierno.
3. **Matriz de decisión de #740:** corrida activa (`queued/in_progress/waiting/requested/pending`) → `already-running`, jamás despacha; intento real del día (cualquier estado) → `already-attempted`; sin intento → exactamente **un** despacho con payload `{ref:"main", inputs:{watchdog:"true", dry_run:"false"}}`.
4. **Un intento fallido o cancelado CONSUME el corte** — sin reintento automático del candidato (pruebas separadas para `failure` y `cancelled`).
5. **Los dry-run nunca cuentan como intento** (una corrida `/ dry-run` del mismo día no bloquea el despacho).
6. **Idempotencia ante entrega repetida:** la invocación de las 04:00 después de un despacho de las 03:00 ve la corrida activa → `already-running`; al terminar, la corrida completada consume el día → `already-attempted`. Nunca dos despachos.
7. **Compuerta fail-closed:** método distinto → 405; función sin configuración completa → 503; identidad OIDC inválida (sub ajeno, audience incorrecta, expirado, malformado, ausente) → 401 — **en todos esos casos no hay ninguna llamada a GitHub** (verificado por la prueba).
8. **Fallos de GitHub cierran cerrado:** 502 opaco (`github_runs_http_*`, `github_dispatch_http_*`, `github_runs_invalid_response`), despacho cero parcial, y **el token de GitHub nunca aparece en la respuesta** (viaja solo en el header `Authorization` hacia `api.github.com`).
9. **`Cache-Control: no-store` en toda respuesta** (405/401/503/200/502).
10. Comparación de tokens timing-safe con guard de longitud (utilidad preservada de #740 para cualquier chequeo estático opcional).

## Deltas de migración (Vercel #740 → Functions v2 #744)

| Aspecto | Hoy (#740, candidato Vercel, draft sin activar) | Objetivo (#744) | Notas |
| --- | --- | --- | --- |
| Adaptador | `api/release-window-watchdog.ts` (serverless Vercel, GET + Bearer `CRON_SECRET`) | Función HTTPS **Functions v2** (`onRequest`), POST | La compuerta sintética de este harness ya modela el POST; #740 solo aceptaba GET |
| Trigger | Cron de Vercel (no configurado; plan Hobby incompatible con uso comercial) | **Cloud Scheduler** ×2 (jobs HTTP con OIDC) | Los cortes los define #317; ver discrepancia de cadencia abajo |
| Autenticación | `CRON_SECRET` por Bearer + `timingSafeEqual` | **OIDC + invoker mínimo IAM** (`cloudfunctions.invoker` solo a la SA del scheduler); la validación criptográfica es de plataforma; la función puede re-afirmar `sub`/`aud`/`exp` | El harness fija exactamente esas 3 comprobaciones |
| Secreto GitHub | `GITHUB_RELEASE_TOKEN` como variable de entorno | `GITHUB_RELEASE_TOKEN` en **Secret Manager** con permiso mínimo, montado como env de la función; sin exposición en logs/URL | **No se creó ningún secreto en esta preparación** |
| Helper puro | `src/lib/releaseWindowWatchdog.ts` (evidencia histórica de #740) | Reutilizar tal cual; solo cambia el adaptador | La política de este harness es su port semántico de referencia |
| Despliegue | `vercel deploy` (fuera del repo de workflows de Firebase) | `firebase deploy --only functions:<watchdog>` junto a los callables existentes (misma lista explícita, nunca `--force` global) | La lista de callables y su verificación viven en ci.yml (`deploy-functions`); añadir el watchdog ahí es trabajo de #746 |
| Región | N/A (Vercel) | Decisión pendiente propuesta: `us-east1` — es la región de los callables actuales (las verificaciones de ci.yml sondean `https://us-east1-<proyecto>.cloudfunctions.net`) | El doc de arquitectura dice que los callables responden en esa URL; confirmar al ejecutar |
| Cadencia | release-window.yml cron GitHub único `13:30 UTC` (07:30 CDMX, "guardián diario" PO 2026-11-16) | Dos cortes 03:00/04:00 CDMX | **Discrepancia a resolver con el PO al ejecutar:** los cortes PO-aprobados citados por #744 (03:00/04:00) difieren del cron vigente 07:30 CDMX de release-window.yml. Este harness fija 03:00/04:00 tal como #744 los enuncia |
| Observabilidad | `console.error("release_window_watchdog_failed", reason)` | Igual + logs de la función; nunca el token | Razones opacas ya fijadas por las pruebas |

## Validación con emuladores (cuando la historia se ejecute)

1. `firebase emulators:start --only functions,auth,firestore` con el proyecto `store-os-dev` (config `firebase.emulator.json`).
2. La función v2 se ejercita localmente con POSTs sintéticos idénticos a los fixtures del harness (JWT con sub/aud/exp, métodos prohibidos, env incompleta).
3. Cloud Scheduler **no** se emula: la configuración declarativa de los dos jobs (03:00/04:00 `America/Mexico_City`) se documenta y revisa, y su activación real queda detrás de la autorización del PO.

## Pendiente antes de cualquier activación (gates de #744, sin cambios)

- Medición de cuotas reales y estimación económica verificable: número de jobs de Cloud Scheduler disponibles en el proyecto/cuenta (cuota de jobs), cuota de invocaciones de Functions (2M/mes, 2/día ≈ 60/mes), costo de Secret Manager según su tier — **cifras por verificar, no se afirman aquí**.
- Habilitación de APIs (Cloud Scheduler, Secret Manager), creación de la SA del scheduler y del binding invoker mínimo: cambios de IAM/servicios que requieren autorización PO específica.
- Ningún deploy, ningún secreto, ninguna operación productiva formó parte de esta preparación.
