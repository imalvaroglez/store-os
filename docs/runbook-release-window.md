# Runbook — Ventana diaria de liberación (#317)

Mecanismo: `.github/workflows/release-window.yml`. Orquestador programado que
**despacha el botón que ya existía** (`ci.yml` con `release_production=true`
sobre un SHA congelado de `main`). No abre gates nuevos; no relaja ninguno.

## Horario

- **Diseño Vercel Cron `0 9 * * *` y `0 10 * * *` UTC = 03:00 y 04:00 CDMX**.
  Serían dos oportunidades independientes de GitHub para detectar que no hay
  intento del día. **No están activas en Production**: el plan Hobby actual no
  permite uso comercial de Store OS y el PO no autorizó cambiar de plan ni
  añadir servicios. Si en el futuro se autoriza una ruta compatible, Hobby
  tendría precisión por hora (±59 min), sin garantía horaria.
- **GitHub Actions mantiene `30 13 * * *` UTC = 07:30 CDMX** como la única
  automatización programada activa actualmente; su historial en este repo
  mostró retrasos de 5 h 49 min a 8 h 20 min, así que no garantiza el inicio
  diario. Sería la tercera oportunidad solo si en el futuro se activara el
  diseño Vercel.
- Duración medida del release dispatch: **18–25 min** (suites + deploy-rules +
  deploy + verificación). Si una ruta Vercel compatible se autorizara y el
  primer cron arrancara dentro de su precisión, la verificación normalmente
  ocurriría antes de las 05:00; el segundo dejaría otra oportunidad antes de
  las 06:00. Una caída compartida de schedulers todavía podría retrasar la
  liberación.
- El candidato se congela al iniciar el primer intento que llega a GitHub. Los
  merges posteriores esperan a la siguiente ventana. Los gates nunca se
  acortan para cumplir el reloj.

## Causa raíz de las ventanas ausentes

- Se verificó que el workflow estaba `active`, vive en `main` y conservaba el
  cron correcto. En varios días no existía run alguno del evento `schedule`,
  mientras que otros runs sí aparecieron con retrasos de 5 h 49 min a 8 h
  20 min.
- Eso descarta una falla del orquestador después de iniciar: en los días
  ausentes GitHub no materializó el evento en una corrida visible. GitHub
  documenta que la cola `schedule` puede retrasar o descartar eventos durante
  alta carga; la API del repositorio no expone un registro del evento que se
  perdió, así que no se puede atribuir cada ausencia a una causa interna más
  precisa.
- El diseño de solución registra el intento en la API de Actions y consulta
  ese historial desde Vercel. Una vez activado no dependería de una sesión
  interactiva ni de una terminal abierta; hoy sigue inactivo por la
  incompatibilidad del plan.

## Watchdog persistente

- `vercel.json` declara dos invocaciones diarias de
  `/api/release-window-watchdog`; la función es Node.js sin almacenamiento
  adicional. Lee las corridas del workflow `release-window.yml` en `main`
  usando la API de GitHub y solo despacha ese mismo workflow si no existe un
  intento hoy ni uno activo. El workflow conserva su congelamiento de SHA,
  release guard, CI, deploy-rules/paridad, verificación posdeploy y tags.
  Estas entradas solo operarían después de incluirse en un release autorizado
  y compatible; con el estado actual no están publicadas en Production.
- Un intento fallido del día bloquea nuevos despachos automáticos. El watchdog
  no reintenta CI ni un deploy fallido; el runbook conserva la recuperación
  manual tras revisar la causa. Si el primer POST de GitHub queda ambiguo, el
  siguiente chequeo vuelve a leer el historial antes de despachar y el guard
  dentro de GitHub evita un segundo intento automático.
- Cuando se habilite, Vercel Cron no reintentará una invocación fallida. El
  segundo cron recuperaría una primera invocación ausente; el schedule de
  GitHub es la tercera oportunidad. Si ambos proveedores fallan, se mantiene
  el despacho manual. Hoy el watchdog está inactivo y solo quedan el schedule
  de GitHub (no confiable) y la recuperación manual.
- Para activarlo se requieren secretos **solo de Production**: `CRON_SECRET`
  (autenticación del endpoint) y `GITHUB_RELEASE_TOKEN` (token fine-grained con
  permiso `Actions: read/write` únicamente en este repositorio). Nunca se
  registran sus valores. La función responde 503 si falta alguno. El PO ya
  autorizó configurarlos solo cuando se satisfagan las compuertas y el hosting
  sea elegible. El plan Hobby de Vercel fue verificado el 5-dic y no permite el
  uso comercial de Store OS; además sigue pendiente el gate P0 de respaldos
  #693. No cambiar secretos ni publicar la función en producción.
- El volumen esperado es de dos invocaciones diarias; cada una hace cinco
  consultas pequeñas de estados activos y una lectura del día (con páginas
  adicionales solo si hay más de 100 corridas hoy), más un despacho cuando
  corresponde. Aun en el caso normal son menos de 400 lecturas de API al mes y
  hasta 60 invocaciones de Function, muy por debajo del millón incluido en
  Hobby. Cron no tiene un cargo separado, pero sus requests consumen la cuota
  de Functions. No se usa Firestore ni Storage para esta tarea. El reporte de
  uso/cargos de la cuenta no estuvo disponible, así que esta estimación no
  confirma el consumo total ni que la factura de toda la cuenta sea cero.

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

## Activación, evidencia y confiabilidad

La activación sigue bloqueada hasta que se cumplan los gates independientes de
#317 y la compuerta P0 de respaldo de producción de [#693](https://github.com/imalvaroglez/store-os/issues/693), que depende de la evidencia protegida de [#647](https://github.com/imalvaroglez/store-os/issues/647). El PR de esa compuerta es [#730](https://github.com/imalvaroglez/store-os/pull/730). El contrato de #693 exige detenerse antes de cualquier mutación productiva si la evidencia de recuperación está ausente, vencida o incompleta; la autorización para configurar estos secretos no sustituye ese gate. No configurar secretos ni publicar esta Function en producción mientras la compuerta no esté activa y satisfecha para el SHA de la ventana.

Verificación del 5-dic-2026: `vercel whoami --format json` confirma que el equipo del proyecto `store-os` tiene plan **Hobby**. Este plan permite 100 cron por proyecto y una ejecución diaria por entrada con precisión por hora (±59 min); los dos cron configurados caben en ese límite. Las hasta 60 invocaciones mensuales estimadas están por debajo del millón de invocaciones de Function incluido; Cron no tiene cargo separado, aunque usa la cuota de Functions. El reporte de uso/cargos de esta cuenta no estuvo disponible, por lo que no se afirma que el consumo total sea cero.

La compatibilidad comercial **no se cumple**: los términos de Hobby limitan el uso a personal o no comercial, mientras Store OS se usa para administrar tiendas comerciales. En consecuencia, el plan actual no autoriza activar estos Cron para Store OS. El PO indicó no cambiar de plan ni contratar otro servicio; por ello no configurar `CRON_SECRET` ni `GITHUB_RELEASE_TOKEN`, no publicar esta Function en producción y mantener el respaldo manual deliberado. El plan también afecta al proyecto actual alojado en ese equipo; resolver ese alcance existente queda fuera de esta autorización. Referencias vigentes: [plan Hobby](https://vercel.com/docs/plans/hobby), [uso y precios de Cron](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing), [términos de Vercel](https://vercel.com/legal/terms).

La lista siguiente solo aplica si en el futuro existe una ruta de hosting
comercialmente elegible y se satisface #693. No aplicar mientras rija el plan
Hobby actual ni cambiar de plan o contratar servicios para habilitarla:

- `CRON_SECRET`: valor aleatorio de al menos 32 bytes, tipo `Secret` en el panel de Vercel (tipo `sensitive` en la API), solo Production.
- `GITHUB_RELEASE_TOKEN`: token fine-grained con acceso únicamente a `imalvaroglez/store-os`, permiso `Actions: read/write`, tipo `Secret`/`sensitive`, solo Production y vencimiento de 90 días. No conceder acceso a otros repositorios. Referencias: [permisos de Actions para fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) y [vencimiento de tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
- Mantener ambos valores fuera de consola, logs, comentarios, GitHub, memoria y conversaciones. Rotarlos cada 90 días; iniciar la rotación 15 días antes del vencimiento: crear reemplazos, actualizar las dos variables, publicar una nueva versión por el flujo autorizado, verificar una invocación válida del watchdog y solo entonces revocar credenciales anteriores. Si falta la validación del proyecto, vence el token o falla la rotación, mantener el guard deshabilitado y usar el respaldo manual deliberado.

La evidencia de activación no contiene secretos. Registrar en #317: (1) SHA y URL de la publicación autorizada; (2) que Vercel muestra las dos entradas Cron asociadas a esa publicación; (3) presencia de ambas variables con destino Production y tipo sensible, nunca sus valores; (4) una invocación programada aceptada en el registro de Cron; (5) el run de `release-window` que ese disparo produjo o detectó; (6) SHA, versión, tags y comprobación posdeploy del flujo ordinario. Una solicitud sin Bearer debe responder 401 y no crear un run. No hacer un GET autenticado manual al endpoint: podría despachar un release.

Durante las primeras cinco ventanas observadas, registrar por fecha local: disparador que inició la ventana, hora programada y real, run ID, SHA candidato, resultado (`release`, `sin cambios`, `bloqueado` o `fallo`), hora de verificación productiva y si hubo intervención manual. Comparar inicio y conclusión con el objetivo de 07:00/08:00, retraso por disparador, ventanas sin invocación, duplicados suprimidos, no-op y fallas detectadas; reportar tiempos observados y mediana/p95 sin prometer SLA. Una ventana omitida, un despliegue no verificado, un intento duplicado que alcanza CI o cualquier gate saltado suspende la autonomía y requiere investigar antes de reactivarla.

## Corte de la ventana y trabajo humano restante

El **primer run no-dry-run del día CDMX fija el corte**. En el diseño aceptado, el primer Cron Vercel podría iniciarlo desde las 03:00; hoy esos Cron están inactivos. Una integración que no esté en `main` cuando llegue el primer intento espera a la siguiente ventana. Un no-op por falta de candidato, una cancelación o un CI fallido también consume ese corte y no se reintenta automáticamente. El corte temprano aumenta el margen para concluir cerca de las 07:00, pero puede dejar fuera PRs que Testing termine o que Release Management integre después de madrugada. La lista diaria `Por liberar` debe revisarse, con dependencias y notas completas, antes del primer disparo; cuando una ruta compatible se active, medir cuántas historias válidas quedan fuera por el corte. Si ese patrón se confirma, revisar el horario como decisión de proceso en #317 antes de moverlo: retrasarlo amplía el lote, pero reduce el margen para completar y verificar producción antes de la jornada.

El workflow ya automatiza el despacho, los gates, la verificación de versión y los tags. Siguen dependiendo de Release Management humano: comprobar que CI y revisiones son del SHA vigente; confirmar que el lote `Por liberar` está completo antes del corte; investigar intentos fallidos/cancelados y autorizar un reintento manual; reconciliar cada historia del tablero a `Hecho` solo tras verificar producción; revisar la nota copiable para Fer y decidir cuándo compartirla. No se envía ningún mensaje automáticamente: [#319](https://github.com/imalvaroglez/store-os/issues/319) no autorizó un canal de notificación.

La trazabilidad de componentes y la recuperación de despliegues parciales ya tienen trabajo vinculado: [#685](https://github.com/imalvaroglez/store-os/issues/685) aporta evidencia efectiva por componente y [#684](https://github.com/imalvaroglez/store-os/issues/684) define diagnóstico/recuperación; la prevención previa de invocaciones está en [#683](https://github.com/imalvaroglez/store-os/issues/683). La correlación del ID de despacho está cubierta por [#565](https://github.com/imalvaroglez/store-os/issues/565). Esos gates deben permanecer en el flujo antes de ampliar automatización.

La reconciliación posterior de proyectos podría automatizarse después: solo mover una historia a `Hecho` cuando el run exitoso, SHA candidato, versión servida, tags y referencias de PR/issue coincidan, con operación idempotente y una credencial aparte con permiso mínimo de Projects. **No** ampliar `GITHUB_RELEASE_TOKEN` para esa tarea, no automatizar aprobaciones ni reintentos y no enviar notas a Fer. Ninguna historia vigente cubre esa reconciliación; mantenerla manual en #317 hasta que las historias #647, #693 y #683–#685 queden resueltas y se refine una issue específica con permisos y casos de aceptación.

## Primera vez / adopción

Estado actual: **no activar**. El equipo Vercel usa Hobby (no permitido para el uso comercial de Store OS), el PO no autorizó cambios de plan/servicio y #693/#647 siguen siendo compuertas obligatorias. Mantener el despacho manual deliberado; el workflow `schedule` de GitHub puede iniciar tarde o no aparecer. Los pasos siguientes son solo para una futura reanudación autorizada.

1. Antes de publicar el endpoint/Cron en Production, debe existir una ruta de hosting comercialmente elegible autorizada por el PO, Testing independiente debe aprobar el SHA exacto, CI debe estar verde y #693 debe estar satisfecho.
   Production sirve actualmente `1.29.0`; esa publicación requeriría el siguiente release normal con versión y notas nuevas. Integrar este PR por sí solo o ejecutar con el mismo candidato `1.29.0` no activa el watchdog: el release guard hará no-op. No inventar una versión o fecha para habilitarlo.
2. **Dry-run**: Actions → `release-window` → Run workflow → `dry_run=true`.
   Debe imprimir candidato+versión y "NO se despachó nada".
   En el SHA `f3e2b3ee` se validó la ruta de no-op en el run
   [47547355454](https://github.com/imalvaroglez/store-os/actions/runs/47547355454):
   no había cambios aptos desde `main`; despacho, verificación y tags quedaron
   omitidos, y el resumen confirmó que no se despachó ni taggeó. Esto valida el
   no-op del workflow, no la invocación de los schedulers reales.
3. Después de cumplir las compuertas anteriores, ejecutar una ventana manual
   real con candidato válido para validar congelamiento, dispatch, verificación
   y tags.
4. Solo tras la evidencia de activación y una invocación programada aceptada
   pueden gobernar los Cron; hasta entonces los despachos siguen siendo
   deliberados/manuales. El tag `release/last` queda sembrado por la ventana
   real.
