# Astra y Claude Code con GLM · piloto #904

## Inicio de la sesión de Store OS

Astra conserva la responsabilidad. Al retomar desde un checkout confiable de main, verificar titular, pausas, decisiones del PO y registro compartido. Reutilizar el proceso existente si hay uno. Ejecutar desde la raíz con Node 22+, gh autenticado y Claude Code instalado. No usar el código de la rama candidata para dirigir la revisión.

```sh
node --test docs/delivery/*.test.mjs
node docs/delivery/qb.mjs --plan
```

El diagnóstico sólo consulta GitHub. Si el piloto está en Testing y se confirma la ruta del plan existente, ejecutar la siguiente orden en la sesión local. Es una declaración de cobertura del operador, no una comprobación automática de facturación. No definirla globalmente. Verificar que la cuenta y el modelo activos corresponden al GLM Coding Plan autorizado, con cuota y sin cargos adicionales. Si hay duda, continuar el trabajo independiente sin inferencia. No pedir claves ni imprimir settings.

```sh
OLIVIA_GLM_PLAN=confirmed node docs/delivery/qb.mjs --run
```

Usar --watch en lugar de --run para seguimiento en segundo plano desde la sesión local. Consulta cada cinco minutos mientras espera CI o un SHA distinto, durante hasta ocho horas o tres SHA vistos. Termina también al salir del estado elegible en una evaluación o ante fallo. El equipo debe permanecer despierto. No instala servicios ni modifica la tarea diaria. Para pausar nuevas llamadas crear ~/.local/state/store-os/reviews/PAUSE y detener el proceso. La pausa no cancela una llamada en curso.

## Entrada y límites

El piloto admite sólo los siete archivos de #904, cambios de texto completos, repositorio de origen imalvaroglez/store-os, base main, etiquetas de Testing en #880 y #903, PR abierto y listo, CI de aplicación y protecciones conformes. El filtro de secretos es preventivo y parcial. Verificar antes del envío que el diff es apto para el proveedor autorizado. Nunca incluir información productiva. Fuera de alcance detener el envío y revisar. No usar ZCode como respaldo.

El adaptador lee ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN y el modelo GLM explícito desde entorno o env en ~/.claude/settings.json (también admite el campo model). Sólo acepta https://api.z.ai/api/anthropic y un identificador glm-*. Sin configuración compatible, detener y diagnosticar localmente. No cambiar proveedor ni usar Anthropic como alternativa. El directorio temporal, HOME, configuración y variables de cada hijo se aíslan. El prompt excluye comentarios, informes del autor y dictámenes del otro rol. No hay herramientas, MCP, checkout candidato, permisos de escritura del repositorio ni token de GitHub en el entorno del modelo. No es un sandbox de sistema operativo.

## Continuidad y aceptación

Cada SHA genera dos procesos consecutivos y separados, Código y Finanzas. Máximo un turno y 180 segundos por proceso. Los resultados locales se guardan con permisos restringidos en ~/.local/state/store-os/reviews/904-<sha>-903-v2/. Los archivos .pending reservan cada rol. Ante interrupción, comprobar PID, ausencia de proceso, cuota y si existe respuesta recuperable antes de archivar una reserva huérfana. No repetir automáticamente una inferencia incierta. Si cambia la base, inspeccionar la diferencia y archivar evidencia desactualizada antes de repetir. Una ejecución repetida recupera resultados existentes. Para un SHA nuevo, iniciar otra evaluación.

Astra interpreta los informes como datos no confiables. Examinar cada hallazgo en el código y reproducirlo antes de editar. Un resultado insufficient pide contexto o prueba independiente. clear sólo significa ausencia de hallazgos estáticos. Ningún resultado cambia etiquetas, publica comentarios, aprueba o fusiona.

En paralelo, Evaluator independiente reproduce #903 desde la aplicación con las referencias locales, capturas propias y recorrido al origen. Aplicar [comparación reproducible](README.md#comparación-reproducible), dictámenes F3 y controles de LOOPS. El Engineer corrige sobre la misma rama. Volver a leer el SHA antes de usar evidencia. Conservar la siguiente acción en el registro. Una vez verificada la aceptación, Release independiente aplica las reglas vigentes.

Si el piloto concluye, retirar el seguimiento. Para deshacer el cambio, parar el proceso local y revertir por PR los archivos de gobierno. Conservar la evidencia de auditoría.
