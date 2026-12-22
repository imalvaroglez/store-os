# Entrega por resultado

[Astra QB](QB.md) aplica desde el 21 de diciembre de 2026 a todo trabajo abierto y nuevo. Los roles describen funciones bajo su coordinación. LOOPS conserva los controles técnicos.

## Decidir, construir, comprobar

1. **Astra QB** mantiene la responsabilidad hasta verificar el resultado publicado. Reutiliza la rama y el PR, respeta al escritor activo, consulta el registro compartido y fija el contrato antes de editar. Diseño, diagnóstico y pruebas son parte del mismo trabajo. La issue enlaza una única referencia vigente. En cambios menores basta un caso comprobable en la issue. Para UI nueva, ambigua o dinero, versionar objetivo, restricciones, casos sintéticos, evidencia esperada y decisiones en el repositorio. Si dos fuentes chocan, aislar el caso y resolverlo antes de aceptarlo. El PR nunca modifica por sí solo la intención.
2. **Preview** para decisiones visuales. Usar el componente real con los datos sintéticos del caso diario primero. Congelar referencia, versión, dimensiones, tema, estado y decisión del PO para variantes nuevas. Reutilizar patrones ya aprobados. Una captura de otra variante, un modal que oculta la pantalla o la opinión del autor no resuelven una referencia ausente. Continuar los casos independientes. El autor no puede aprobar ni sustituir la referencia. Probar después el recorrido integrado.
3. **Evaluator** reproduce la tarea sin conclusiones del autor. Reúne en paralelo las revisiones independientes de Código y UX y las comprobaciones financieras F0–F3 aplicables según LOOPS. Adjunta al PR un registro por SHA con contrato, riesgos, comando, esperado, observado, enlaces y conclusión. Para UI, exigir referencia, captura real y diferencia por estado, además de pruebas semánticas y de navegación. Una discrepancia esencial bloquea aunque la diferencia en píxeles sea pequeña. Sin evidencia aplicable no hay pase.
4. El Engineer corrige cada fallo reproducible en la misma rama y añade regresión. Tras tres fallos iguales, cambiar diagnóstico y aislar la causa. Escalar al PO sólo decisiones de negocio o diseño irresueltas. Actualizar el mismo registro, sin informes duplicados. Marcar ready cuando se cumplan las condiciones y no haya retención explícita. Un draft administrativo no invalida pruebas.
5. **Publicación** usa la automatización existente y la verificación de Astra para controles aún manuales. Verificar CI y dictámenes del SHA, composición integrada, controles de publicación, versión servida y tarea cotidiana tras publicar. Nunca autoaprobar ni saltar ventanas, permisos, aislamientos o restricciones expresas. Agrupar sólo por dependencia o ventana obligatoria. El Engineer responde por corregir una regresión. Done exige evidencia de producción o resultado operativo verificado según el tipo de trabajo.

## Migración inmediata sin perder historial

[Inventario de transición](migration.json) fija el corte. La regla se aplica también a cualquier alta u omisión del inventario. Al retomar, releer main y estado vivo, conservar escritor, rama, bloqueos, decisiones y evidencia válida. Si existe sesión activa, ella conserva responsabilidad. Sin escritor, reclamar según registro compartido antes de editar. No reactivar descartados, duplicar tickets, sobrescribir ramas o cambiar etiquetas en masa. El inventario es histórico, nunca una segunda cola.

| Vista | Traducción de las etiquetas existentes y acción |
|---|---|
| Backlog | por-iniciar sin contrato o pendientes. Respetar aplazamientos. |
| Ready | por-iniciar con contrato verificable y sin dependencias. |
| Building | en-progreso, testing y por-liberar. El mismo Engineer continúa. El Evaluator cubre sólo evidencia faltante o invalidada. Revalidar contrato antes de integrar incluso los ya promovidos. |
| Preview | Decisión humana concreta pendiente con enlace funcional. Conservar estado subyacente y registrar la pregunta. |
| Done | done verificado. Cancelado queda fuera. |

Bloqueado conserva causa, condición y estado de retorno. El tablero técnico y el reconciliador mantienen su taxonomía. Las cinco vistas son semánticas. No hay modificación de Projects. Las historias sobre automatización del proceso deben comprobar compatibilidad antes de integrar. Una instrucción antigua de un agente no reactiva las colas.

## Piloto #903 · #880 · PR #904

[Contrato](903.json). [El PO aprobó las guías punteadas sin magnitud monetaria](https://github.com/imalvaroglez/store-os/issues/903#issuecomment-7875419083). La aceptación del recorrido integrado es independiente. No mezclar con cambios de reconocimiento o autorizaciones. Ejecutar desde raíz con Node 22+ sobre evidencia externa del Evaluator, nunca sobre datos productivos.

```sh
node --test docs/delivery/*.test.mjs
node docs/delivery/check.mjs <sha-del-candidato> <ruta-al-informe.json>
```

El informe contiene sha, contract y rows. Cada fila tiene state, width, theme, referenceHash, reference, actual, diff (rutas relativas al informe de PNG generados), decision (URL de aprobación aplicable), structure, task, finance y visual (true sólo si se verificó). Ver casos de prueba. El comprobador valida cobertura y presencia, no interpreta las imágenes ni autentica decisiones. El Evaluator contrasta la procedencia, el contenido y las comparativas. Registrar el resultado en el PR antes de promoción y repetir en la composición final. No hay sustitución de los checks requeridos de GitHub.

Medir desde Ready hasta verificación, intervenciones del PO, aceptación inicial y defectos escapados. Ante fallo de la transición, suspender promoción afectada y revertir el commit de gobierno por PR sin alterar datos ni trabajo en curso.

## Continuidad

Para #904, cuando el diagnóstico indique `verify-independent-evidence`, aplicar [QB local](QB.md) en la misma misión. Recoger resultados antes de corregir. El análisis estático no sustituye ninguna aprobación. `next.mjs` conserva su modo de solo lectura.

Al iniciar o retomar, ejecutar desde main confiable `node docs/delivery/next.mjs`. El diagnóstico REST incluye altas y trabajo anterior al corte, vuelve a consultar una fusión indeterminada una vez y conserva las lecturas incompletas. La tarea diaria de elegibilidad reutiliza este diagnóstico. No concede autorizaciones. Releer la cabeza, la base y cualquier retención antes de actuar. El reconciliador único deriva Projects de las etiquetas. No agregar un segundo escritor.

El Engineer conserva en el registro de responsabilidad la siguiente acción y su condición de cierre. Al terminar un paso, ejecuta el siguiente dentro de la misma misión. Si requiere independencia o juicio externo, registra la dependencia y sigue los casos disponibles. Un PR abierto, un borrador, una consulta fallida o una espera de CI no justifican devolver el control al PO. Ante tres fallos equivalentes, aislar la causa y cambiar de estrategia. Una petición de reanudación evitable se contabiliza como defecto de autonomía.

## Entrada operativa y lazo local

GitHub es el canal durable de entrada: issues del PO en `status:por-iniciar` y comentarios `MANDATO` del PO sobre historias abiertas. `docs/delivery/inbox.mjs` detecta y acusa con recepción acreditada antes de publicar; el estado durable vive en `~/.local/state/store-os/inbox/`. El lazo local es el coordinador único de continuación:

```sh
node docs/delivery/inbox.mjs                          # una pasada: detectar + acusar
node docs/delivery/loop.mjs --once                    # un paso completo (diagnóstico → despacho)
node docs/delivery/loop.mjs                           # lazo continuo, pacing >= 300 s, Ctrl-C = parada segura
node docs/delivery/loop.mjs --status                  # mandatos, fases, impedimentos y eventos
STORE_OS_INBOX_SIM=1 node docs/delivery/sim.mjs demo  # demo simulada; nunca publica
```

Requiere equipo despierto, gh autenticado y, para despachar, cobertura GLM confirmada (`OLIVIA_GLM_PLAN=confirmed`). Respeta PAUSE (`~/.local/state/store-os/reviews/PAUSE`); la cuota agotada pasa al siguiente proveedor elegible y, sin ejecutor, el impedimento queda visible sin prometer ejecución. No sustituye aprobaciones ni compuertas. No abrir un segundo coordinador sobre el mismo trabajo.

## Comparación reproducible

Desde un checkout limpio y aislado del SHA candidato con dependencias locales y Chromium de Playwright, usar el programa y contrato de la revisión de gobierno confiable, separados del candidato.

```sh
node "$GOVERNANCE/docs/delivery/capture.mjs" "$REFERENCES/capturas" "$NEW_OUTPUT"
```

Se montan siete variantes de MonthlyCloseScreen con mocks locales. Vitest comprueba importes y estados. Playwright abre la pantalla React en Chromium sin red usando CSS compilado. Comprueba el desglose y el regreso mediante toque o teclado, prueba las guías de costo parcial y abre Ver cortes. Exige el motivo correcto, la ruta del corte concreto y el mismo mes al volver. La ruta se verifica en el historial. La simulación no monta el módulo destino ni acredita el flujo autenticado completo. Cada apertura comienza en el mes actual. En la simulación de periodos anteriores usar Mes anterior. La galería incluye diferencias absolutas RGB. Los hashes fijan los archivos históricos recibidos. El prototipo final.html identifica 1 como sellado y 2 como incompleto, aunque el índice de la galería invierte sus nombres. Para complete se compara la anatomía mixta. Navegación exterior, fuentes remotas, fechas y cifras pueden diferir. No aplicar un umbral de píxeles para aceptar. El Evaluator debe reproducir los recorridos interactivos, origen, retorno, teclado, toque, permisos y controles financieros. El informe generado carece deliberadamente de dictámenes. El comprobador interactivo debe rechazar de6cdf72 por indicar que falta el periodo de un corte cuya fecha ya se conoce. El candidato 0a4bcc27 corrige el mensaje. Rechazar cambios a referencias o decisiones sin aprobación independiente acreditada contra la versión confiable.

## Línea base del 19 de diciembre

En #880 transcurrieron 28 h 14 min entre apertura e integración de #881 y 45 h 00 min en #891. Hubo dos implementaciones, nueve commits y una desviación visual reportada después de publicar (#903). Esas duraciones miden PR abierto y no el ciclo completo. Se registró una reanudación solicitada por el PO durante la transición. Sin marcas suficientes, espera, minutos humanos, cómputo y tasa de primera aceptación quedan sin determinar. Para las siguientes entregas reutilizar eventos de GitHub, duración de jobs y verificaciones existentes. Separar tiempo hasta publicación de tiempo hasta aceptación y contar devoluciones y defectos posteriores. Los objetivos experimentales son menos de 1 h para ajustes visuales pequeños, 4 h para componentes, un día hábil para funcionalidad mediana y 10 min del PO para cambios pequeños, con al menos 90 % de primera aceptación y cero desviaciones importantes, regresiones financieras críticas o esperas administrativas evitables.

El corte vivo previo al piloto recuperó los 20 PR y 24 historias, incluidas #903, #628 y #423 fuera del inventario inicial. Mantener las restricciones y titulares existentes. El reconciliador corrigió ocho divergencias y agotó la cola. Se conserva el disparador de publicación con fallback, despacho manual y controles de SHA y de componentes. La ventana externa sigue protegida. La revisión diaria existente reutiliza el diagnóstico sin aumentar frecuencia. Se elimina la obligación de agrupar cambios independientes en trenes. No introducir un merge automático basado únicamente en checks verdes.
