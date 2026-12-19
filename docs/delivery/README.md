# Entrega por resultado

Vigencia al integrar este cambio en main tras validación. Alcance de todas las ramas nuevas y abiertas. La política anterior de colas queda sustituida. LOOPS.md conserva sus instrucciones técnicas, de incidentes, independencia, seguridad y publicación. Los nombres de roles históricos identifican funciones, sin colas ni propietarios adicionales.

## Decidir, construir, comprobar

1. **Engineer** mantiene la responsabilidad hasta verificar el resultado publicado. Reutiliza la rama y el PR, respeta al escritor activo, consulta el registro compartido y fija el contrato antes de editar. Diseño, diagnóstico y pruebas son parte del mismo trabajo. La issue enlaza una única referencia vigente. En cambios menores basta un caso comprobable en la issue. Para UI nueva, ambigua o dinero, versionar objetivo, restricciones, casos sintéticos, evidencia esperada y decisiones en el repositorio. Si dos fuentes chocan, aislar el caso y resolverlo antes de aceptarlo. El PR nunca modifica por sí solo la intención.
2. **Preview** para decisiones visuales. Usar el componente real con los datos sintéticos del caso diario primero. Congelar referencia, versión, dimensiones, tema, estado y decisión del PO para variantes nuevas. Reutilizar patrones ya aprobados. Una captura de otra variante, un modal que oculta la pantalla o la opinión del autor no resuelven una referencia ausente. Continuar los casos independientes. El autor no puede aprobar ni sustituir la referencia. Probar después el recorrido integrado.
3. **Evaluator** reproduce la tarea sin conclusiones del autor. Reúne en paralelo las revisiones independientes de Código y UX y las comprobaciones financieras F0–F3 aplicables según LOOPS. Adjunta al PR un registro por SHA con contrato, riesgos, comando, esperado, observado, enlaces y conclusión. Para UI, exigir referencia, captura real y diferencia por estado, además de pruebas semánticas y de navegación. Una discrepancia esencial bloquea aunque la diferencia en píxeles sea pequeña. Sin evidencia aplicable no hay pase.
4. El Engineer corrige cada fallo reproducible en la misma rama y añade regresión. Tras tres fallos iguales, cambiar diagnóstico y aislar la causa. Escalar al PO sólo decisiones de negocio o diseño irresueltas. Actualizar el mismo registro, sin informes duplicados. Marcar ready cuando se cumplan las condiciones y no haya retención explícita. Un draft administrativo no invalida pruebas.
5. **Publicación** usa la automatización existente y un ejecutor independiente para controles aún manuales. Verificar CI y dictámenes del SHA, composición integrada, controles de publicación, versión servida y tarea cotidiana tras publicar. Nunca autoaprobar ni saltar ventanas, permisos, aislamientos o restricciones expresas. Agrupar sólo por dependencia o ventana obligatoria. El Engineer responde por corregir una regresión. Done exige evidencia de producción o resultado operativo verificado según el tipo de trabajo.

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

[Contrato](903.json). Antes de validar #904, resolver la variante parcial en preview. La evidencia histórica no aprueba guías punteadas. No mezclar con cambios de reconocimiento o autorizaciones. Ejecutar desde raíz con Node 22+ sobre evidencia externa del Evaluator, nunca sobre datos productivos.

```sh
node --test docs/delivery/check.test.mjs
node docs/delivery/check.mjs <sha-del-candidato> <ruta-al-informe.json>
```

El informe contiene sha, contract y rows. Cada fila tiene state, width, theme, reference, actual, diff (rutas relativas al informe de PNG generados), decision (URL de aprobación aplicable), structure, task, finance y visual (true sólo si se verificó). Ver casos de prueba. El comprobador valida cobertura y presencia, no interpreta las imágenes ni autentica decisiones. El Evaluator contrasta la procedencia, el contenido y las comparativas. Registrar el resultado en el PR antes de promoción y repetir en la composición final. No hay sustitución de los checks requeridos de GitHub.

Medir desde Ready hasta verificación, intervenciones del PO, aceptación inicial y defectos escapados. Ante fallo de la transición, suspender promoción afectada y revertir el commit de gobierno por PR sin alterar datos ni trabajo en curso.
