# Compuertas contra regresiones recurrentes

Decisión del PO, 4-dic-2026. Las compuertas se aplican según el cambio; no añaden ejecuciones duplicadas a CI.

| Riesgo del cambio | Comprobación requerida | Alcance de ejecución |
| --- | --- | --- |
| Campo monetario de captura nuevo o corregido | **Mecánico:** prueba unitaria/componente enfocada. Teclear `26.25` carácter por carácter, probar valor negativo conforme a la regla vigente del campo y `26.25.7`; rechazar la entrada inválida sin redondeo ni guardado silencioso. | PR enlaza nombre/archivo y resultado de prueba. No hay linter global que certifique todos los campos monetarios. |
| E2E que invoca `httpsCallable` | **Mecánico:** etiquetar `@functions`; `npm run e2e:firebase` excluye esos casos del proyecto normal y los ejecuta en `foundation` con Functions. La segunda sesión amplía el inventario de archivos spec y Playwright selecciona por `@functions`, de modo que archivos nuevos no requieren una allowlist manual. | CI `rules-and-e2e` o corrida enfocada registra el test/caso y resultado. Confirmar que no quede E2E callable sin etiqueta. La prueba `scripts/e2e-functions-routing.test.mjs` confirma que un archivo spec nuevo se incluye en esa sesión y que el modo normal mantiene su selección acotada. Esto no implica que todos los proyectos E2E ejecuten Functions. |
| Derivado, huella o señal consumida desde varios lugares | **Mecánico:** prueba unitaria/integradora llama a la función canónica con scopes de al menos dos tiendas y verifica ambos consumidores. La revisión del diff confirma que ambos consumen esa fuente única. | PR enlaza prueba y líneas/funciones consumidoras; no existe detector estático que pruebe unicidad de derivaciones. |
| Escritura de documento compartido entre versiones | **Mecánico:** prueba del adaptador/transacción crea campos conocidos y desconocidos, ejecuta escritura de versión anterior y verifica que los desconocidos sobrevivan; alternativamente, prueba el rechazo explícito del conflicto. Rules/Functions solo cuando el límite lo requiere. | PR enlaza prueba y resultado. No existe un gate global que infiera compatibilidad de cada escritura. |

El autor registra qué filas aplican y enlaza la evidencia por SHA. Una regla que no aplica se omite con una frase que identifique el límite del cambio; una prueba no ejecutada no se describe como aprobada. Solo el ruteo de `@functions` está automatizado en el script E2E/CI existente; las otras filas exigen evidencia de pruebas enfocadas y revisión del diff, no son automatizaciones nuevas ni validaciones universales de CI. Estas obligaciones forman parte de la Definition of Done y no reemplazan Testing independiente, revisiones ni CI requerido.

Las observaciones de las dos tandas siguientes sirven para medir reincidencias, no para retrasar la adopción. Aprendizaje registrado como candidato editorial no aprobado; ninguna reflexión habilita publicación externa.

## Manifiesto obligatorio y composición de CI

`scripts/rules-test-manifest.json` es la fuente única de suites de reglas/emulador obligatorias y de su grupo de emulador. El runner valida el árbol completo antes de iniciar Firebase: suite nueva sin declarar, ruta declarada ausente, duplicado, grupo inválido o suite no obligatoria hacen fallar el gate. Después ejecuta cada suite declarada una vez; no se omiten archivos faltantes con `continue`.

CI dispara también en `merge_group`. Ese evento evalúa el SHA sintético que GitHub propone incorporar desde la cola de merge, incluyendo la composición de los PRs agrupados. El job agregado `ci-required` siempre se ejecuta y falla si `build-test` o `rules-and-e2e` falta, se cancela, se omite en un cambio ejecutable o falla. Solo reporta `not-required` cuando el detector de cambios declara explícitamente que el candidato no contiene cambios de aplicación; la reutilización Sev-1 requiere el resultado exitoso del verificador existente.

El resumen del job `ci-required` registra evento, SHA candidato, ID de corrida y resultado de cada gate. El log de `rules-and-e2e` identifica las suites obligatorias que inicia y confirma cuántas terminaron. Testing y Release verifican esos datos en la corrida del SHA exacto; un check verde de otra cabeza no sustituye la evidencia.

**Activación de Release pendiente:** el ruleset actual de `main` solo exige PR; no exige checks ni merge queue. Después de integrar la definición de workflow, Release debe exigir el check `ci-required` y habilitar merge queue en el ruleset para que GitHub no permita incorporar el candidato sin esas dos validaciones. Hasta entonces, el workflow produce evidencia, pero GitHub no impone esa política de forma automática.

**Impacto de CI:** no se añade una segunda ejecución de reglas: el manifest reemplaza las listas que ya ejecutaba `test-rules.sh`. En el árbol del candidato se detectaron 42 suites frente a 38 entradas previas; cuatro suites nuevas quedan incluidas. El costo marginal es el tiempo de esas cuatro ejecuciones aisladas más la validación del manifest y el resumen del gate. No se añade servicio ni emulador compartido; el tiempo real se registra sobre el SHA del PR.
