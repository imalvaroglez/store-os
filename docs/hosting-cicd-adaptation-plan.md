# CI/CD, release guard y recuperación con Firebase Hosting — plan de adaptación (#746, preparación)

**Estado: plan de preparación (PO, 2026-12-18).** Ningún workflow fue modificado; la única pieza ejecutable es una matriz de decisión pura con pruebas (`scripts/hosting-deploy-guard.mjs` + `scripts/hosting-deploy-guard.test.mjs`) que fija fail-closed la compuerta que el cambio real de `ci.yml` deberá implementar. #647/#693 no se modifican ni se eximen; #683/#684/#685 se integran tal como están.

## 1. Mapa de la entrega vigente (verificado en main, dic 2026)

`ci.yml` (un solo workflow, dos modos):

- **Validación (PR / merge_group / push main):** `env-select` (detección app/deploy-changed) → `build-test` (emuladores locales, sin credenciales de proyecto) → `rules-and-e2e` → `ci-required`.
- **Deploy (solo push main / dispatch manual en main):**
  - `deploy-functions`: **release guard** (`check-release.cjs --probe-url https://store-os-alpha.vercel.app`, solo producción) → snapshot de funciones → deploy de callables listados explícitamente (nunca `--force` global) → sondeo de cada callable esperando error Firebase (401/400/403), fail-closed si falta alguno.
  - `deploy-rules`: snapshot de releases de reglas → deploy firestore/storage → **paridad** (segunda pasada sin uploads).
  - `deploy`: build `vercel build` con `VITE_FIREBASE_*` de GitHub environments (Preview=store-os-dev, Production=store-os-f7cf8; Vercel NO guarda VITE_*) → `vercel deploy --prebuilt` → URL.
  - `release-ci-verify` (#227/#317): reuso de suites solo con CI verde probada del SHA exacto.
  - `release-components-report` (#685): evidencia por componente, incluyendo metadata Vercel del frontend.
- **release-window.yml (#317):** cron `30 13 * * *` (07:30 CDMX) + fallback `workflow_run` + despacho manual; congelamiento por rama `main` con verificación del par SHA→run; guard `check-release.cjs`; verificación posdeploy grepea `store-os-version` del HTML servido en Vercel; una ventana a la vez (`concurrency: release-window`).
- **Secrets en juego:** `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `VERCEL_TOKEN`, `FIREBASE_TOKEN` (repo-level), `VITE_FIREBASE_*` y `FIREBASE_PROD_SERVICE_ACCOUNT_JSON` (por environment GitHub), `#683` preflight productivo (`production_preflight_only`).

## 2. Cambios que requeriría la integración de Hosting (para ejecutar SOLO con autorización PO y tras #743)

| # | Cambio | Dónde hoy | Plan |
| --- | --- | --- | --- |
| 1 | Job de deploy de Hosting | job `deploy` (Vercel CLI) | Nuevo paso/job `firebase deploy --only hosting --project <P>` con `FIREBASE_TOKEN` existente; Preview → `store-os-dev`, producción → `store-os-f7cf8`. La compuerta exacta (evento/proyecto/environment) ya está fijada fail-closed en `scripts/hosting-deploy-guard.mjs` y sus 9 pruebas: push/schedule jamás publican producción; la única vía de producción es dispatch manual con `release_production=true` + `Production` + `store-os-f7cf8` |
| 2 | Previews de PR solo en `store-os-dev` | no existen previews de PR hoy (el deploy de PR es solo validación) | `firebase hosting:channel:deploy pr-<n> --project store-os-dev --expires <corto>` con datos sintéticos; banner/aviso documentado de que el preview habla con el backend REAL de dev; canales con expiración para higiene de cuota (10 GB Hosting, 360 MB/día — costo cero dentro de la cuota) |
| 3 | Release guard / posdeploy | probe fijo a Vercel en `ci.yml` y `release-window.yml` | Cambiar la URL de probe al origen vigente en un **único commit de corte** (#745 Fase 3); `resolveProbeTarget()` de esta preparación fija la coherencia probe↔deploy (jamás sondear una página desconocida); la verificación posdeploy debe pasar a comparar `store-os-version` + rutas + estado Auth **en el origen Hosting** |
| 4 | Metadatos de versión/SHA | `vite.config.ts` inyecta `<meta name="store-os-version">` y `x-build` en el build | Sin cambio de código; verificar que `firebase deploy` sirva el mismo `dist` (el emulador local ya lo sirvió igual en la evidencia de #743-prep) |
| 5 | Rollback no atómico entre componentes | `vercel rollback` cubre frontend | **Hosting rollback NO revierte Functions ni reglas.** Orden coordinado de recuperación: (a) identificar liberación parcial con #685 (`release-components-report` — extender el componente frontend de metadata Vercel a release hash de Hosting), (b) revertir cada componente a su versión buena conocida: `firebase hosting:rollback` para frontend, redeploy de funciones desde el SHA bueno, redeploy de reglas del SHA bueno, (c) documentar en `docs/partial-release-recovery.md`/runbook la reconciliación (#684) |
| 6 | Preflight (#683) | `production_preflight_only` | Añadir el deploy de Hosting al alcance del preflight (falla cerrado si el origen/proyecto no corresponden) |
| 7 | Required checks / protection | lista actual de checks requeridos | El job nuevo entra a required checks con paridad de reglas intacta; conservar CI completa, SHA congelado, revisiones independientes |
| 8 | Retiro de secrets Vercel | `VERCEL_*` en GitHub | Solo en la Fase 5 del plan #745 (cierre), nunca durante la migración; **esta preparación no abandona Vercel** |
| 9 | Política de build/prerender del catálogo | `PUBLIC_SITE_URL` solo en producción; Preview salta prerender | Igual política con Hosting: Production prerenderiza con `FIREBASE_PROD_SERVICE_ACCOUNT_JSON` (contróles vigentes), Preview nunca consulta datos de producción |

## 3. Garantías que NO cambian

- Congelamiento de SHA candidato, CI completa, revisiones independientes (código + UX + dictamen F de integridad financiera cuando aplique), release guard de versión/notas, reglas paritarias, verificación posdeploy efectiva, una ventana a la vez, y la regla #740: intento cancelado/fallido consume el corte sin reintento.
- Los tests usan emuladores locales bajo `store-os-dev` sin credenciales reales (política vigente); ningún job de test recibe credenciales de proyecto.

## 4. Pruebas de configuración inválida (AC #746: fail-closed) — entregadas como stub puro

`node --test scripts/hosting-deploy-guard.test.mjs` fija: push/schedule jamás publican producción; dispatch producción exige `store-os-f7cf8` + environment `Production` + `release_production=true`; PR/preview solo `store-os-dev`; ref fuera de main y eventos desconocidos se niegan; deploy-changed=false no publica; probe↔deploy deben apuntar al mismo origen. El cambio real de `ci.yml` deberá *reflejar* esta matriz (misma lógica en las condiciones del job) y conservar estas pruebas como su especificación.

## 5. Fuera de alcance de esta preparación

- Ninguna edición de workflows (ci.yml, release-window.yml, pr-guards.yml, status-labels-guard.yml intactos).
- Ningún deploy productivo, cambio de secretos, habilitación de APIs facturables o permisos productivos.
- No se presupuesta ningún servicio nuevo: Hosting preview (canales) y deploys viven dentro de la cuota gratuita de Hosting ya aprobada (10 GB / 360 MB-día); cualquier excedente requiere autorización PO.
