# Preview local del frontend en el emulador de Firebase Hosting (#743, preparación)

**Estado: preparación LOCAL, opt-in y reversible (PO, 2026-12-18).** Este documento describe cómo servir el frontend ya construido con el **emulador de Hosting** de Firebase, con la misma política de rewrites/caché que `vercel.json`, sin tocar Vercel, sin desplegar nada y con costo cero. El proyecto es siempre `store-os-dev` vía emuladores locales (`127.0.0.1`). **No es CI, no es producción, y ninguna referencia de CI usa esta ruta** (hay una prueba que lo verifica).

Archivos que introduce esta preparación:

| Archivo | Papel |
| --- | --- |
| `firebase.hosting-preview.emulator.json` | Config dedicada del emulador: `hosting.public = dist`, rewrites/headers espejo de `vercel.json`, hosting en **5005**, UI en 4001, auth/firestore/storage en los mismos puertos que `firebase.emulator.json`. Storage usa `storage.rules.emulator`. |
| `scripts/hosting-preview-emulator.mjs` | Lanzador con guardas fail-closed: bloquea CI, bloquea `VITE_VERCEL_ENV`, exige proyecto `store-os-dev`, exige la config dedicada (nunca `firebase.json`), verifica puertos con `lsof` antes de arrancar. No contiene ninguna ruta de deploy ni de build. |
| `scripts/hosting-preview-emulator.test.mjs` | Pruebas puras (node --test) de las guardas y de la paridad de rewrites/headers contra `vercel.json`. |

## Comandos exactos

```bash
# 1) Build local (una vez; el emulador solo SIRVE dist, nunca construye):
npm run build                                   # preview estático (usa tu .env local → store-os-dev)
# o, para probar login contra emuladores locales:
VITE_FIREBASE_EMULATOR=true npm run build

# 2) Verificación de guardas sin arrancar nada (no bind, solo lsof):
node scripts/hosting-preview-emulator.mjs --check

# 3) Arrancar el preview (hosting + auth + firestore + storage):
node scripts/hosting-preview-emulator.mjs
# El sitio queda en http://127.0.0.1:5005 y la UI de emuladores en http://127.0.0.1:4001

# 4) Solo hosting estático:
node scripts/hosting-preview-emulator.mjs --only hosting

# 5) Pruebas puras de guardas/paridad (sin red):
node --test scripts/hosting-preview-emulator.test.mjs
```

Para login operativo completo, arranca auth/firestore del stack principal en otra terminal solo si este preview corre con `--only hosting` (los puertos coinciden con `npm run emulators`; si ambos stack corren a la vez, la guarda de puertos falla cerrado y no inicia nada).

## Guardas (fail-closed)

1. **Solo local:** se niega a arrancar si `CI` o `GITHUB_ACTIONS` están presentes (los archivos de `.github/workflows/` no referencian esta ruta; la prueba lo fija).
2. **Solo emulador:** se niega si `VITE_VERCEL_ENV` está presente; el propio `check-env.cjs` también prohíbe esa combinación al construir con `VITE_FIREBASE_EMULATOR=true`.
3. **Proyecto único:** `--project store-os-dev` explícito en argv; cualquier otro proyecto (incluido `store-os-f7cf8`) lanza error.
4. **Config única:** solo `firebase.hosting-preview.emulator.json`; `firebase.json` queda sin sección `hosting` (la prueba lo fija), así que ningún `firebase deploy` existente cambia de superficie.
5. **Puertos:** `lsof -nP -iTCP:<puerto> -sTCP:LISTEN` por cada puerto del stack; ocupado → no inicia nada; lsof sin respuesta clara → no inicia nada. El puerto 5000 (AirPlay de macOS) se evita deliberadamente: hosting usa **5005**.

## Paridad verificada contra vercel.json (2026-12-18, build 1.39.0 local)

Evidencia capturada con el emulador corriendo en `127.0.0.1:5005` (`dist` de `VITE_FIREBASE_EMULATOR=true npm run build`, prerender omitido ruidosamente por no haber credenciales de servicio — comportamiento documentado de `prerender-public.mjs`):

| Ruta | Documento servido | ¿Igual que Vercel? |
| --- | --- | --- |
| `/` | `index.html` (chunk `main-*`) | Sí |
| `/dashboard` (recarga profunda) | `index.html` (chunk `main-*`) | Sí |
| `/catalogo/olivia` | `public.html` (chunk `public-*`) | Sí |
| `/catalogo/olivia/editar` | `index.html` (chunk `main-*`) — la regla editar antecede al catch-all de catálogo | Sí |
| `/sw.js` | `Cache-Control: no-cache` | Sí |
| `/assets/<hash>.js` | `Cache-Control: public, max-age=31536000, immutable` | Sí |
| Todas | `nosniff`, `X-Frame-Options: DENY`, `COOP`, `Referrer-Policy`, `Permissions-Policy`, `CSP Report-Only` byte a byte | Sí |
| `/assets/inexistente.js` | **200 con el shell** (DIFERENCIA, ver abajo) | No |

## Diferencias documentadas del emulador (y del servicio Hosting) frente a Vercel

Estas diferencias se descubrieron en esta preparación; la historia real #743 debe confirmarlas también contra el **servicio real** en `store-os-dev` (el preview aislado que esta preparación habilita):

1. **Asset faltante bajo `/assets/` sirve el shell con 200 en vez de 404.** La regex de Vercel `/((?!assets/).*)` excluye `assets/` del fallback SPA; Firebase Hosting no soporta lookahead (RE2 sin lookarounds), y el fallback glob `**` aplica a todo lo que no sea archivo estático. Consecuencia: un asset con hash ausente falla ruidosamente en el navegador (HTML en lugar de JS) igual que con 404, pero el estado HTTP difiere. Mitigación propuesta para la historia real: sondeo postdeploy que verifique que los assets del HTML existen (ya previsto en el plan de #746).
2. **Caché por fusión de reglas.** Firebase aplica todos los bloques de headers que coinciden y el **último bloque que coincide gana** ante conflicto; Vercel resuelve por exclusión en la fuente. Por eso el catch-all `no-cache` va ANTES de los bloques específicos (`/assets/**`, `/sw.js`) en la config (la prueba fija el orden). Debe re-verificarse contra el servicio real: si el orden de resolución difiriera, la política de caché sería distinta a la de Vercel.
3. **Regex no soportada en `firebase.json` de hosting:** solo globs (`*`, `**`) o RE2 sin lookarounds; la paridad con las regex de `vercel.json` es estructural (orden de reglas + estáticos primero), no textual. Las pruebas de paridad de esta preparación fijan la equivalencia semántica para detectar drift en cualquiera de los dos archivos.
4. **Prerender:** `prerender-public.mjs` funciona igual (escribe en `dist/catalogo/<slug>/index.html`), pero sin credenciales de servicio se omite ruidosamente y el SPA sirve todas las rutas — idéntico al comportamiento en Vercel Preview.
5. **El emulador no es el CDN real:** el comportamiento de TTL/desplegado incremental, compresión y `Vary` del CDN de Hosting solo se valida en el servicio real con un preview en `store-os-dev` (historia #743/#746, requiere autorización).

## Lo que NO hace esta preparación

- No despliega nada (ni hosting, ni reglas, ni funciones); no hay comando de deploy en los archivos nuevos.
- No toca `firebase.json`, `vercel.json` ni ningún workflow de CI.
- No enlaza proyectos compartidos ni producción; no crea secretos; costo incremental cero (emuladores locales).
- No abandona Vercel: `vercel.json` sigue siendo la fuente canónica; las pruebas de paridad fallan si los dos archivos divergen.
