# Transición de dominio, enlaces públicos, Authentication y PWA — estrategia reversible (#745, preparación)

**Estado: documentación de preparación (PO, 2026-12-18).** Este documento NO cambia ninguna configuración: inventaría lo que existe hoy en el repositorio y define el orden de ejecución reversible para pasar del origen Vercel al origen Firebase Hosting cuando el PO autorice el corte. Los cambios productivos de dominio/Auth siguen sujetos a autorización específica del PO y a #647/#693.

## 1. Inventario del origen canónico y sus consumidores (verificado en main, dic 2026)

El origen canónico actual es **`https://store-os-alpha.vercel.app`** (alias gestionado por Vercel; **no puede asignarse a Firebase**). Apariciones que la migración real debe tocar o re-verificar:

| Consumidor | Ubicación | Qué cambia con el origen |
| --- | --- | --- |
| Sitemap estático | `public/sitemap.xml` (`<loc>…/catalogo/olivia`) | URL absoluta del origen |
| Robots | `public/robots.txt` (`Sitemap: …`) | URL absoluta |
| Prerender + sitemap dinámico | `scripts/prerender-public.mjs` (`PUBLIC_SITE_URL` del entorno de build) | El workflow pasa la URL en `ci.yml` (solo target production: `PUBLIC_SITE_URL: 'https://store-os-alpha.vercel.app'`) |
| Canonical/OG de vitrinas prerender | `scripts/prerender-public.mjs` (`<link rel="canonical">`, JSON-LD) | Deriva de `PUBLIC_SITE_URL` |
| Release guard | `scripts/check-release.cjs --probe-url https://store-os-alpha.vercel.app` en `ci.yml` (job `deploy-functions`) y `release-window.yml` (guard + verificación posdeploy línea ~217) | El probe debe apuntar al origen que sirve producción DESPUÉS del corte; mientras ambos orígenes existan, el guard y el origen publicado deben apuntar al MISMO |
| Auth (cliente) | `VITE_FIREBASE_AUTH_DOMAIN` (secreto de GitHub por environment), usado por `src/app/firebase/config.ts` | `authDomain` puede seguir siendo `store-os.firebaseapp.com`-style en ambos orígenes; NO depende del dominio del frontend |
| Auth (consola) | Dominios autorizados de Firebase Auth — **configuración de consola, no vive en el repo** | Debe añadirse el origen nuevo (o el de preview de dev) ANTES de probar login ahí; es aditivo y reversible (se puede quitar) |
| PWA | `public/sw.js` (cache `store-os-v2`, scope `/`, shell `["/", "/index.html", "/manifest.webmanifest", "/icon.svg"]`), `public/manifest.webmanifest` (`start_url: "/"`, `scope: "/"`) | El SW y su caché son **por origen**: una PWA instalada desde Vercel sigue ligada a Vercel |
| Enlaces de Olivia | Enlaces compartidos con `store-os-alpha.vercel.app/catalogo/...` | Dependen de la decisión de redirección/convivencia del PO (ver §3) |

Hechos que NO cambian con el dominio: Firestore/Auth/Storage siguen en los mismos proyectos (`store-os-dev` / `store-os-f7cf8`); el catálogo público sigue anónimo leyendo proyecciones del mismo proyecto; `check-env.cjs` sigue fijando Preview→dev y Production→`store-os-f7cf8`.

## 2. Comportamiento esperado por componente al cambiar de origen

- **Sesiones de Authentication:** persisten por origen (IndexedDB/localStorage del origen). Un usuario logueado en Vercel NO tiene sesión en Hosting; deberá iniciar sesión de nuevo en el origen nuevo. Ninguna migración de sesiones es necesaria ni recomendada.
- **OAuth (Google pop-up/redirect):** los callbacks validan contra el `authDomain` de Firebase y los dominios autorizados de la consola, no contra el origen del frontend; añadir el origen nuevo a dominios autorizados es suficiente para que el login funcione en el nuevo origen. La prueba real en dev (autorizada por #745) es lo que confirma esto — sin prueba real no se afirma compatibilidad.
- **PWA instalada (origen Vercel):** sigue funcionando y actualizándose MIENTRAS Vercel siga sirviendo; su SW (`store-os-v2`, network-first en navigations) no se traslada al nuevo origen. Una instalación desde Hosting es una instalación nueva e independiente. La sobreescritura de `/index.html` en cada navegación exitosa (belt) y el `skipWaiting`+`clients.claim` (activate) ya dan un camino de actualización probado dentro de un mismo origen.
- **Catálogo anónimo:** sin sesión ni SW de por medio (`/catalogo/` pasa de largo el SW, #359); prerender estático sirve la vitrina — riesgo de transición bajo, depende solo de que el nuevo origen sirva los mismos estáticos (#743 verificó la paridad de rutas en emulador).
- **SEO:** mientras existan dos orígenes, duplicarán contenido. El orden de la fase SEO (§3) evita ventanas largas de doble indexación.

## 3. Decisiones que el PO aún debe tomar (señaladas, no ejecutadas)

1. **Enlaces antiguos de Olivia:** las alternativas sin costo ni compra de dominio son (a) dejar Vercel sirviendo solo como origen legacy sin corte (convivencia), o (b) redirección permanente en Vercel hacia el origen Hosting (si es técnicamente viable con el alias en Vercel — requiere prueba en el proyecto Vercel antes de afirmarlo). La compra de dominio/redirección a nivel de dominio propio queda fuera de esta preparación.
2. **Origen de la PWA:** mantener ambas instalaciones independientes (por origen, sin acción) o indicar a Olivia reinstalar desde el origen final. Sin acción técnica adicional.
3. **Momento del corte productivo:** ventana según runbook de release, con #647/#693 satisfechos y autorización PO explícita.

## 4. Orden de ejecución reversible (cuando el PO autorice)

Regla transversal: **cada fase termina verificada antes de iniciar la siguiente, y cada fase define su rollback explícito antes de ejecutarse.** Nada en esta preparación ejecuta fases.

- **Fase 0 — Precondiciones (sin efecto productivo).** Preview de Hosting operativo en `store-os-dev` (#743/#746); evidencia de rutas/caché repetida contra el preview real; decisiones del §3 tomadas y registradas en el issue. *Rollback: no aplica (no hay cambio).*
- **Fase 1 — Validación Auth/PWA en origen de dev (sin efecto productivo).** Añadir el dominio del preview de dev a dominios autorizados de Auth **en `store-os-dev`** (aditivo, reversible: se elimina y listo); probar con cuentas sintéticas: login email/Google, recarga, PWA install/update/offline en `127.0.0.1`/preview. *Rollback: quitar el dominio autorizado de dev; no se tocó producción.*
- **Fase 2 — Congelar contenido y origen de la verdad (efecto productivo, reversible).** Publicar en Hosting Production la MISMA versión/SHA ya liberada en Vercel (mismo build, mismas notas). Verificación antes/después: mismo `store-os-version` y mismos hashes de assets en ambos orígenes. *Rollback: Vercel sigue sirviendo intacto; si Hosting falla, se detiene la fase sin tocar Vercel.*
- **Fase 3 — Corte de la verdad de producción (efecto productivo, único paso irreversible-suave).** Con la Fase 2 verificada: el release guard (`check-release.cjs --probe-url`) y la verificación posdeploy de `release-window.yml`/`ci.yml` pasan a apuntar al origen Hosting **en el mismo commit** que documenta el corte (un solo cambio atómico de referencias, listado en el PR: `ci.yml`, `release-window.yml`, `PUBLIC_SITE_URL`). Vercel permanece desplegado y servible durante toda la ventana. *Rollback: re-apuntar guard/posdeploy a Vercel en un commit único; Vercel nunca dejó de servir la versión vigente.*
- **Fase 4 — SEO y enlaces (efecto productivo, reversible).** Actualizar `PUBLIC_SITE_URL` + regenerar sitemap/canonical apuntando al origen Hosting; `robots.txt`/sitemap estáticos de `public/` en el mismo PR. Aplicar la decisión del §3.1 para enlaces antiguos. Mantener Vercel con redirect/convivencia según decisión. *Rollback: re-apuntar sitemap/canonical a Vercel y restaurar el comportamiento previo del alias.*
- **Fase 5 — Cierre (sin retorno automático).** Solo cuando la verificación posdeploy del origen Hosting esté verde de forma sostenida y Olivia confirme operación: retirar deploys Vercel (decisión PO explícita; **esta preparación no abandona Vercel**).

## 5. Matriz de verificación antes/después del corte (requisito de #745)

| Caso | Antes (Vercel) | Después (Hosting) |
| --- | --- | --- |
| Vitrina anónima `/catalogo/<slug>` | 200 + prerender + canonical | idéntico (paridad ya probada en emulador, repetir contra preview real) |
| Edición pública `/catalogo/<slug>/editar` | shell admin | idéntico |
| Recarga profunda admin | shell | idéntico |
| Login email/Google | sesión nueva por origen | sesión nueva por origen; dominio autorizado añadido en Fase 1 (prod en Fase 2/3) |
| PWA instalada Vercel | sigue viva mientras Vercel sirva | sin cambios (origen independiente) |
| PWA instalada Hosting | — | install/update/offline probados en Fase 1 |
| `/sw.js` | no-cache | no-cache |
| Assets con hash | immutable | immutable |
| Sitemap/canonical/robots | apuntan a Vercel | apuntan a Hosting (Fase 4) |
| Release guard / posdeploy | probe Vercel | probe Hosting (Fase 3, commit único) |

## 6. Lo que esta preparación NO hizo

- Ningún cambio de configuración: ni `vercel.json`, ni workflows, ni dominios autorizados, ni secretos, ni consola de Firebase.
- Ninguna afirmación de compatibilidad de redirect sin prueba real: la convivencia/redirección del alias se prueba en el proyecto Vercel solo con autorización del PO (§3.1).
- Ningún corte productivo; Vercel queda íntegro y es el origen vigente.
