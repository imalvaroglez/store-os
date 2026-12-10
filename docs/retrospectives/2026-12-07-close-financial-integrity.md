# Retrospectiva — integridad financiera del cierre de noviembre de 2026

**Estado: misión cerrada por el PO el 7-dic-2026; pendiente el complemento con la auditoría definitiva.** La auditoría financiera del incidente sigue en curso y su causa raíz no se conoce. Este documento se complementa con esa auditoría; el seguimiento está en la issue #758 y las acciones resultantes en la sección 9. Las reglas que origina están en [AGENTS.md](../../AGENTS.md) y [docs/FINANCIAL-INTEGRITY.md](../FINANCIAL-INTEGRITY.md).

## 1. Alcance y método

El 7 de diciembre de 2026 el PO reportó un incidente de integridad financiera en el cierre de noviembre del primer cliente real: la operadora llevaba varios días reconstruyendo el cierre a mano porque no podía confiar plenamente en las cifras de Store OS. Esta retrospectiva es independiente de la auditoría financiera y no la duplica: no lee datos de producción ni interviene en sus correcciones. Examina cómo el proceso de desarrollo permitió el incidente y qué controles lo habrían detenido.

Fuentes: issues, PRs y tablero de GitHub; código y pruebas de `main` en `f6d61fba` (1.31.0); documentos de gobernanza; memoria del proyecto. No se ejecutó nada contra datos reales.

Cada afirmación lleva una de estas etiquetas:

- **Demostrado:** verificado con evidencia ejecutada o con un registro público.
- **Observado en código:** se lee en `main` en el SHA indicado; no se ha ejecutado ni observado en uso.
- **Hipótesis:** por confirmar en la auditoría.

## 2. Cronología

| Fecha | Hecho | Fuente |
| --- | --- | --- |
| Noviembre | Mes de transición: durante el mismo periodo se introducen evidencia de entregas, costos históricos, medios de pago, posición financiera y puntos de venta, mientras el negocio ya operaba. | #628 |
| 30-nov | Primera revisión real del cierre. Aparecen entregas sin fecha efectiva, cobros sin medio o fecha sustentados, costos históricos inexistentes al capturar, pedidos usados para surtir puntos y diferencias de inventario. El resultado preliminar cambia durante la revisión. | #628 |
| 1-dic | Épica #628 e historias #629–#633. Decisión del PO sobre fechas heredadas estimadas. Ampliación de retrospectiva: #651 (P0) a #655. | #628, #629 |
| 2-dic a 7-dic | #629, la historia de prevención, recorre seis devoluciones y re-entregas y termina bloqueada por una decisión del PO. #630 y #631 llegan a Done. #651 (P0) y #633 quedan bloqueadas. | #629, #651, #633 |
| 4-dic a 7-dic | #723 (hojas de Cobros, Entregas y Empaques sin identificar el pedido) se clasifica Bug P2, aprueba las tres compuertas el 6-dic, 1.30.0 la deja no integrable y su re-entrega del 7-dic no entra en 1.31.0. | #723 |
| 1-dic a 7-dic | Cinco liberaciones (1.27.0 a 1.31.0) y 61 issues cerradas; tres con el área de cierre. | `src/releases/releases.json`, GitHub |
| 7-dic | El PO reporta el incidente. Comienza la auditoría financiera y esta retrospectiva. La PR #756 unifica el folio y abre el pedido desde el detalle del cierre; se integra en `main` como 1.31.1. | PR #756, #757 |

## 3. Hallazgos: qué está demostrado y qué no

| Hallazgo reportado | Estado | Evidencia |
| --- | --- | --- |
| Pedidos con cobros y estado de entrega, sin eventos de entrega fechados | **Demostrado** que existen. Su origen es hipótesis (H1). | #628, #629. El motor los clasifica en `deliveredWithoutDate`. |
| Operaciones omitidas de cálculos financieros | **Hipótesis** (H2, H3). | La pantalla de cierre sólo carga los cobros de pedidos con ciertas señales (`MonthlyCloseScreen.tsx:363-368`). |
| Inconsistencias entre criterios de creación, entrega y cobro | **Hipótesis** (H3). | En investigación. |
| Folios distintos para un mismo pedido según la pantalla | **Demostrado** en código en 1.31.0; corregido por la PR #756. | `src/lib/orders.ts:165` tomaba los últimos seis caracteres del id; `src/lib/monthlyClose.ts:200`, los primeros seis con `#`. |
| Enlaces financieros que no conducen al registro de origen | **Demostrado.** Corregido en el detalle del cierre por la PR #756; pendiente en las hojas de cobros, entregas y empaques (#723). | PR #756 («Ver» no abría el pedido); #723; #457 r2. |
| Diferencias entre cierre, revisión manual y movimientos bancarios | **Reportado** por el PO. Sus causas son hipótesis (H4). | #628, #631, #632. |
| Reconocimiento de costos de mercancía, suministros y empaques | **Hipótesis** (H5). | #651 bloqueada; #696 corrigió el 4-dic una pérdida de precisión en costos de variantes. |
| Pérdida de trazabilidad histórica de líneas de pedido | **Hipótesis** (H6). | El motor contempla `deliveredWithoutLine`: el modelo permite que ocurra. |
| Riesgos de la conversión de pedidos a puntos de venta | Controles existentes; casos reales son **hipótesis** (H7). | #568, #563, #716, #734. |
| Dificultad para distinguir utilidad, dinero recibido y liquidez | **Demostrado** como necesidad de producto. | Ampliación de retrospectiva del 1-dic en #628; #632, #652, #653 abiertas. |
| Reconstrucción manual de información que Store OS debería dar | **Demostrado** (reporte del PO). | Mandato de esta retrospectiva. |

Hallazgo adicional de esta revisión:

> **Un periodo podía cerrarse con los cobros en cero si la carga de cobros falla.** En `main` `f6d61fba` (1.31.0; la vía seguía intacta en 1.31.1), si la lectura de cobros se rechazaba, la pantalla mostraba a la vez «No se pudieron cargar los cobros» y «Periodo íntegro y verificado», habilitaba «Cerrar» y llamaba a la autorización con un periodo sellado cuyo `collectionsCents` era 0. **Demostrado** con una sonda de componente sobre el código de `main` y persistencia simulada. Coincidía con el mayor que Testing reprodujo el 3-dic en el candidato de #629, cuya corrección vivía en la PR #657. **Corregido en `main` por la PR #763** (hotfix 1.31.3, sesión de auditoría financiera), que además lee los recibos de todos los pedidos. Issue #759. Falta la verificación de publicación (H9).
> **El costo repartido a una línea con variante no conserva el total de origen.** `src/lib/purchases.ts` redondea el costo unitario a centavos antes de multiplicarlo. Con un fixture sintético de 70 piezas y $744.00 de origen, a nivel producto se reconocen 74400 centavos y a nivel variante 74410. **Demostrado** con sonda sobre un árbol con el archivo idéntico a `main`. Magnitud acotada: hasta medio centavo por pieza y línea. Issue #764.

## 4. Evaluación de los controles

Los controles financieros no estaban ausentes. El motor de cierre (`src/lib/monthlyClose.ts`) ya implementa varios de los invariantes que hoy se vuelven regla: cubetas de cobertura para lo heredado y lo ilegible, exclusiones con causa, filas trazables que reconcilian al centavo, zona horaria de la tienda y aritmética exacta en centavos. Testing independiente encontró defectos financieros reales antes de liberar (#629, #689, #716, #734). El problema está en lo que esos controles **no alcanzaban**.

| Pregunta | Qué existe | Por qué no alcanzó |
| --- | --- | --- |
| ¿Probamos que opera o que el resultado financiero es correcto? | La prueba `MonthlyCloseScreen.test.tsx:112` se titula «(nunca $0 engañoso)». | Afirma el aviso y la etiqueta «no disponibles», no que el cierre sea inalcanzable. El botón «Cerrar» sigue disponible. |
| ¿Los resultados esperados son independientes del código? | Sí en el motor: 54 casos, 104 aserciones con importes literales, ninguna tolerancia, ningún esperado derivado de los propios helpers. | Los costos unitarios de compras, variantes y empaques usan punto flotante y 14 aserciones `toBeCloseTo` en 7 archivos. No hay oráculo para la composición entre módulos. |
| ¿Detectamos omisiones, además de duplicaciones? | La duplicación está cubierta: reintentos idempotentes, «cada pieza una vez». | Una omisión sólo se detecta si el motor puede verla. Una fuente fallida o filtrada no deja señal: `closeStatus()` no recibe el fallo de carga. |
| ¿Validamos flujos completos o pantallas aisladas? | El motor prueba ciclos entre meses. Los E2E ejercitan cobros y entregas. | Ninguno de los 23 specs de E2E recorre hasta el cierre; `smoke.spec.ts` no tiene aserciones sobre él. El recorrido integral (#633) está bloqueado. |
| ¿Consideramos datos históricos e incompletos? | El motor prueba heredados sin fecha y sin costo. Decisión del PO del 30-nov sobre fechas estimadas. | Las reglas llegaron después de los datos. La compatibilidad con registros existentes no era una entrega obligatoria del cambio que introdujo la regla. |
| ¿Validamos las transiciones entre módulos? | Parcial: #568, #563, #716, #734. | Las conversiones reales ocurrieron mientras las reglas aún cambiaban. |
| ¿Los desgloses coinciden con sus agregados? | Sí, probado: «la suma del detalle == la cifra mostrada». | La capa de costo unitario no tiene una prueba general de conservación. Testing halló un ajuste con fecha que no participaba (#458 r3). |
| ¿Hay contratos financieros claros entre componentes? | Por historia, en la issue y su spec. | No hay contrato transversal. El folio se derivaba dos veces hasta 1.31.0. `paymentsByOrder` no declara si está completa. |
| ¿Confundimos CI verde con evidencia financiera? | Ya estaba escrito que un CI verde no prueba una publicación. | El DoD y la plantilla de PR no pedían evidencia financiera: el CI era el único verificador automático del dinero. Además, un cambio sólo de documentación termina en verde con las suites omitidas: a los archivos de política no los valida ningún CI, sólo la revisión del PO en la PR. |
| ¿Pudimos detectar antes del cierre mensual? | Identificado el 1-dic: «la operadora no debe descubrir el último día lo que falta». | La solución entró a la cola ordinaria y no llegó. En producción el mes en curso sólo muestra «El mes aún no termina» e Inicio no lista pendientes. Ningún agente lee producción, por diseño. |
| ¿El DoD protege el dinero? | Alcance, pruebas, CI iniciado y PR. | No exige clasificar el riesgo financiero ni evidencia de integridad. |

## 5. Deficiencias sistémicas

**S1. El contrato de integridad terminaba en la frontera del módulo.** «Desconocido no es cero» se cumplía dentro del motor y no en su entrada, su identidad ni su composición. La bandera `coverageComplete` del sello no representa «una fuente falló».

**S2. La sensibilidad financiera se midió por la superficie del diff.** #723 se clasificó P2 por «sólo identificación perceptual», cuando su propio texto decía que registrar un cobro en el pedido equivocado es invisible hasta revisar historial.

**S3. La prioridad no tenía precedencia.** 137 de 330 tarjetas son P1. La remediación #651 se marcó P0 y siguió bloqueada por una decisión sin escalación, mientras 61 issues se cerraban y cinco versiones salían.

**S4. La velocidad de liberación dejaba atrás correcciones aprobadas.** #723 aprobó funcional, Código y UX el 6-dic; 1.30.0 la dejó no integrable y su re-entrega no entró en 1.31.0. #629 volvió a quedar no integrable tras 1.28.0 y refrescó su base otra vez tras 1.30.0.

**S5. La primera retrospectiva produjo funcionalidades, no controles.** La épica #628 convirtió el aprendizaje en historias de producto para el siguiente cierre. El DoD, la clasificación de riesgo y la práctica de pruebas no cambiaron, y el cierre en curso quedó sin resolución dentro del sistema.

**S6. Las reglas cambiaron mientras el negocio real operaba**, sin análisis obligatorio de los registros existentes. La regularización llegó después (#457, #630).

**S7. Nadie detecta entre cierres.** Por diseño ningún agente lee producción. La detección temprana sólo puede venir del producto, y el producto aún no mostraba las excepciones del mes en curso.

## 6. Lo que funcionó

- El motor de cierre: invariantes en el código, oráculos independientes, cero tolerancias.
- Testing independiente, cuando el candidato llega: halló los tres mayores de #629 y los defectos de #689, #716 y #734 antes de liberar.
- Las decisiones de dominio del PO del 30-nov y 1-dic, registradas y trazables.
- Las regresiones derivadas de incidentes (#716, #734, #696).
- La disciplina de no leer producción y de no publicar datos reales.

## 7. Lecciones y reglas

| Lección | Regla | Dónde |
| --- | --- | --- |
| Una etiqueta de aviso no es una guarda. | Una prueba negativa aprueba cuando el resultado prohibido es inalcanzable. Toda cifra que alimenta una autorización se prueba con su fuente fallida. | Compuertas de Development |
| El desconocido de un registro se cubría; el de una fuente, no. | La completitud viaja con la cifra y las autorizaciones la consumen. | Invariante de completitud |
| Un derivado con dos implementaciones diverge. | Un identificador visible, una función canónica y una prueba de contrato. | Invariante de trazabilidad |
| «No cambia reglas de dinero» no es una clasificación. | Riesgo financiero por consecuencia, desde la definición de la historia. | Clasificación F0–F3 |
| Un P0 que espera una decisión no se ve. | Incidente financiero: precedencia y decisión destacada en cada informe. | Clasificación y discrepancias |
| Liberar rápido puede dejar atrás la corrección. | Las correcciones de integridad van por delante de las funcionalidades. | Compuertas de Release |
| Una retrospectiva que sólo crea historias no cambia nada. | Todo incidente financiero deja regla, control o mejora de proceso; el gobierno rige de inmediato. | Esta retrospectiva |
| Una regla nueva sobre datos viejos necesita un plan. | Análisis de compatibilidad histórica obligatorio. | Invariantes y evidencia E8 |
| Sin lectura de producción, el producto tiene que avisar. | Prevención dentro del producto, visible para quien opera. | Prevención continua |

## 8. Decisiones normativas del PO

1. La integridad del dinero es la prioridad absoluta de Store OS.
2. Un peso incorrecto es una discrepancia que se investiga; la materialidad fija la severidad, nunca la ocultación.
3. Los invariantes financieros son obligatorios en cualquier implementación con impacto financiero.
4. Los resultados esperados se calculan de forma independiente del código que se valida.
5. Las historias financieras se prueban con ciclos de vida, negativos y datos históricos.
6. El riesgo financiero se clasifica desde la definición de la historia.
7. La aprobación exige evidencia de integridad; un dictamen de UX o de Código aprobado no compensa un defecto financiero.
8. Un CI verde no certifica integridad financiera.
9. No se presentan como resueltas las causas que la auditoría todavía investiga.

El texto normativo está en [AGENTS.md](../../AGENTS.md); su desarrollo, en [docs/FINANCIAL-INTEGRITY.md](../FINANCIAL-INTEGRITY.md).

### Resolución del PO (7-dic-2026)

El PO aprobó el mismo día: la clasificación F0–F3 con sus etiquetas; el dictamen de Integridad Financiera para F2 y F3, con Code Review, Testing y Release en los roles del documento normativo y sin sesiones adicionales permanentes; los valores de prioridad por defecto; el protocolo de siete pasos ante un defecto financiero crítico, en sustitución de informar el bloqueo en cada sesión; y la política de acceso a producción. Sobre las historias: #759 en P0 y a cargo de la sesión de auditoría; #629 con el camino A como ordinario y el B como excepcional; #651 con un primer alcance independiente (#764) y sin umbrales todavía; y #723 en P1.

### Cierre del PO (7-dic-2026)

El PO aceptó la integración documental en `main` y cerró la misión de retrospectiva. Sus resoluciones:

1. **Regla de arranque** para toda sesión nueva: consultar el estado vigente de `origin/main`, leer `AGENTS.md` y la documentación normativa de su misión, consultar `store-os-memory` y no comenzar trabajo desde una base desactualizada sin identificar expresamente su impacto. Para las sesiones ya activas, una actualización de las instrucciones normativas no implica modificar sus ramas ni worktrees. Está en [AGENTS.md](../../AGENTS.md).
2. **No retroactividad.** Las reglas nuevas no sirven para declarar que una revisión ocurrió cuando no ocurrió.
3. **Hotfix PR #765 (1.31.4).** Cambia criterios de reconocimiento financiero y requiere verificación independiente de integridad financiera sobre su SHA exacto, con una sesión distinta de Development. Queda registrado en esa PR y en #758, para el frente de auditoría financiera.
4. **#629.** Hito aceptado (versión 1.13.1, commit `ef594cac`, #123), sujeto a comprobar su entrada efectiva en operación. La elegibilidad de una excepción histórica se sustenta en la procedencia del registro, no sólo en una fecha. La restricción alcanza también al reparto cuando la incertidumbre sobre un cobro pueda afectar la utilidad distribuible o la liquidez disponible. El contrato aprobado se conserva.
5. **#764.** P0 confirmado: la sonda demuestra un defecto activo de precisión monetaria, de magnitud individual pequeña. No se presume impacto en resultados históricos hasta que lo determine la auditoría. Permanece en Por iniciar.
6. **#759** conserva la trazabilidad con la PR #763 hasta confirmar su liberación efectiva y su validación. **#651** conserva pendiente la decisión de umbrales sin bloquear el alcance aritmético separado. **#758** permanece bloqueada hasta la auditoría definitiva. Los conflictos de los PRs concurrentes los resuelve cada responsable.

La gobernanza quedó integrada en `main` por la PR #762 (`0fcd95fb`) y por la corrección de referencia de la PR #766 (`79ea4e1a`), con autorización expresa del PO y sin release de aplicación.

## 9. Matriz de acciones

Estado del tablero leído el 7-dic-2026, tras crear y complementar las issues y después del cierre decidido por el PO.

| Hallazgo | Evidencia | Lección aprendida | Acción concreta | Issue | Prioridad | Estado en el tablero |
| --- | --- | --- | --- | --- | --- | --- |
| Un periodo se cierra con los cobros en cero si falla su carga | Sonda de componente sobre `f6d61fba`: control sella 35000, carga fallida sella 0 | Una etiqueta de aviso no es una guarda; la completitud viaja con la cifra | Guarda en la autorización del cierre, ya en `main` por la PR #763 | #759 | P0 | Por liberar |
| El costo repartido a una variante no conserva el total de origen | Sonda: origen 74400 centavos, reconocido 74410 | Redondear el unitario antes de distribuir rompe la conservación | Validaciones, precisión y conservación exacta de costos | #764 | P0 | Por iniciar: P0 confirmado |
| El mismo patrón puede repetirse en reparto, conciliación y puntos; `formatMoney` muestra «$0» para un desconocido | Lectura de código; sin ejecutar. El filtro de carga de cobros quedó resuelto por la PR #763 | Un defecto recurrente (#406) necesita invariante, no parche local | Verificar agregado por agregado con fuentes fallidas; retirar «$0» como desconocido | #760 | P1 | Por iniciar |
| Ninguna prueba recorre hasta el cierre; 0 de 23 specs de E2E | Conteo sobre `f6d61fba`; #633 bloqueada | Sin oráculo de composición, los defectos entre módulos los halla la operadora | Suite de cuatro ciclos de vida con tabla de control independiente | #761 | P1 | Por iniciar |
| Excepciones del mes en curso invisibles; #629 sin liberar | `closeStatus()` cortocircuitea el mes en curso | La detección temprana debe vivir en el producto | Completar #629; contrato y criterios del PO en la issue | #629 | P1 | En progreso: decisiones del PO registradas (hito, procedencia y reparto) |
| Recorrido integral de cierre bloqueado por dependencias | #633 depende de #629, #632 y #601 | Un activo de prueba no debe esperar a las funcionalidades | #761 extrae la suite; #633 la reutiliza al desbloquearse | #633 | P1 | Bloqueado: dependencias |
| Costos unitarios en flotante con tolerancia; sin prueba general de conservación; #696 | 14 aserciones `toBeCloseTo` en 7 archivos | Lo distribuido debe sumar el total de origen | Primer alcance independiente: validaciones, precisión y conservación exacta | #764 · #651 | P0 | #764 Por iniciar · #651 Bloqueado: umbrales no aprobados |
| Cobro registrado en el pedido equivocado, invisible | #723 clasificada P2 por «no cambiar reglas de dinero» | El riesgo financiero se mide por consecuencia, no por diff | Prioridad P1 aprobada; confirmar función canónica en las tres hojas | #723 | P1 | Testing |
| Folio distinto por pantalla; «Ver» no abre el pedido | Dos derivaciones en 1.31.0 | Un derivado con dos implementaciones diverge | Ya corregido; #761 fija la igualdad entre pantallas | PR #756 | — | Integrada en `main` (1.31.1) |
| Causas del incidente sin resolver | Auditoría en curso | No presentar una causa raíz como conocida | Resolver H1–H11 al publicarse la auditoría | #758 | P1 | Bloqueado: auditoría en curso |
| La primera retrospectiva sólo produjo funcionalidades | Épica #628; 61 cierres y 5 versiones frente a 2 hijas en Done | Todo incidente financiero deja regla, control o historia | Reglas en `AGENTS.md` y `docs/FINANCIAL-INTEGRITY.md`; comentario en la épica | #628 | — | Por iniciar (épica) |
| Decisiones del PO que bloquean correcciones financieras | #629 y #651 llevaron días bloqueadas | Un bloqueo sin escalación no se ve | Protocolo aprobado de siete pasos ante un defecto crítico | — | — | Regla en `AGENTS.md` |
| Hotfix integrado antes de que rigieran las reglas | PR #765 (1.31.4) cambió el reconocimiento en el cierre, sin dictamen de Integridad Financiera | Una regla nueva no se declara cumplida retroactivamente; el cambio financiero sí se verifica | Verificación independiente de integridad financiera sobre su SHA exacto | PR #765 · #758 | — | Trasladada al frente de auditoría |
| Una sesión nueva podía arrancar de una base desactualizada | Al cerrar la misión, el checkout principal seguía en 1.30.0, con `main` ya en 1.31.4, y sin la sección de `AGENTS.md` | Una regla que nadie carga no rige | Regla de arranque en `AGENTS.md` | — | — | Regla en `AGENTS.md` |

Las mejoras de proceso quedan como regla y no generan historia: clasificación por consecuencia, dictamen de Integridad Financiera separado, precedencia del incidente financiero, correcciones de integridad antes que funcionalidades, análisis de compatibilidad histórica y regla de arranque de sesión.

## 10. Pendientes de complementar con la auditoría definitiva

Cada hipótesis se resuelve como confirmada, descartada o parcial, citando su fuente, sin borrar el texto original de esta retrospectiva.

| # | Hipótesis | Qué la resolvería |
| --- | --- | --- |
| H1 | Los pedidos entregados sin fecha son sólo dato heredado, o existe hoy una vía que los produce. | Buscar registros creados después de la evidencia de entregas (#333) en ese estado. |
| H2 | Hubo cobros que el cierre no cargaba en datos reales por el filtro de señales de la pantalla. El mecanismo quedó corregido en código por la PR #763. | Contar pedidos con pagos y sin entregas, sin anticipo y sin contador de cobros. |
| H3 | Qué combinaciones de estado, entrega y cobro existen en los datos reales y cómo las clasifica el cierre. | Matriz de combinaciones contra la cobertura del motor. |
| H4 | Qué parte de la diferencia con la revisión manual y el banco explica cada causa: fechas ausentes, medio o fecha de cobro, transferencias, tarjeta mixta, repartos previos. | Conciliación por origen, sin ajustes de compensación. |
| H5 | Si hay doble reconocimiento u omisión de costos, y si la distribución de costo unitario conservó los totales de compra. Existe un mecanismo sintético que no los conserva en variantes (#764). | Conciliar compras contra costo reconocido. |
| H6 | Si se perdió información de líneas al editar pedidos, convertir variantes o migrar. La corrección de #757 está integrada en `main` (1.31.2). | Comparar entregas contra líneas vigentes. |
| H7 | Si las conversiones de noviembre conservaron venta, costo, cobro e inventario una sola vez. | Revisar cada conversión con las reglas vigentes en su fecha. |
| H8 | Qué cifras se mostraron sin estado y qué decisiones dependieron de ellas. | Recorrido de las decisiones de reparto y pago del periodo. |
| H9 | Si ocurrió en producción un cierre sellado con una fuente incompleta. La guarda está en `main` desde la PR #763. | Revisar los sellos del periodo contra los cobros existentes. |
| H10 | La causa raíz del incidente. | Auditoría definitiva. |
| H11 | Un cliente desactualizado (PWA en caché) o una escritura directa por SDK puede sellar un periodo con totales que el servidor no recalcula. | Revisar la regla `closes` y el control de versión del cliente. Permite decidir si la autorización de cierre debe validarse en servidor. |

El mecanismo de seguimiento es la issue #758; la memoria del proyecto conserva la misma lista para que las sesiones futuras sepan por qué existen estas reglas.

## 11. Referencias

- [AGENTS.md](../../AGENTS.md), sección «Financial integrity».
- [docs/FINANCIAL-INTEGRITY.md](../FINANCIAL-INTEGRITY.md).
- [LOOPS.md](../../LOOPS.md) y [modelo operativo](../agent-operating-model.md).
- Épica y historias: #628, #629, #630, #631, #632, #633, #651.
- Integradas en `main`: PR #756 (1.31.1), #757 (1.31.2) y #763 (1.31.3, corrección de #759). En curso, pendiente de Testing independiente: PR #657 (#629), PR #741 (#723).
- Seguimiento del complemento con la auditoría definitiva: #758.
- Integración de la gobernanza en `main`: PR #762 (`0fcd95fb`) y PR #766 (`79ea4e1a`, enlace de la plantilla de PR).
- Hotfix PR #765 (1.31.4): requiere verificación independiente de integridad financiera sobre su SHA exacto; trasladada al frente de auditoría financiera.
