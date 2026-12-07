# Integridad financiera — reglas permanentes

Decisión del PO, 7-dic-2026. Este documento desarrolla la sección «Financial integrity» de [AGENTS.md](../AGENTS.md). Rige en las tres categorías de trabajo de [LOOPS.md](../LOOPS.md) para cualquier cambio con impacto financiero, directo o indirecto. El origen de estas reglas es la [retrospectiva del cierre de noviembre de 2026](retrospectives/2026-12-07-close-financial-integrity.md); la auditoría financiera de ese incidente sigue abierta.

Qué es cada parte de este documento:

- **Mandato del PO:** apartados 1, 2 y 5. Principios e invariantes establecidos expresamente; ningún agente los suspende ni los reinterpreta.
- **Control normativo que materializa el mandato:** apartado 4. La evidencia exigida reproduce la lista del PO; cómo se registra es la forma propuesta de aplicarla.
- **Propuesta pendiente de aprobación:** la escala F0–F3, quién emite el dictamen y la escalación de decisiones bloqueantes (apartados 3 y 6). Rigen con el valor recomendado desde su integración, hasta que el PO confirme o cambie.
- **Acciones técnicas futuras:** apartado 7. Registradas como issues; este documento no las implementa.

## 1. Principio rector

**La integridad del dinero es la prioridad absoluta de Store OS.** La confiabilidad financiera tiene precedencia sobre la velocidad de implementación, la cantidad de historias completadas, la frecuencia de releases, las mejoras de experiencia de usuario, las funcionalidades nuevas, el rendimiento y los objetivos ordinarios del backlog.

Store OS administra dinero, mercancía, obligaciones y decisiones económicas reales. Una cifra incorrecta puede causar pérdidas, cobros indebidos, repartos excesivos de utilidades o decisiones comerciales equivocadas. Un peso incorrecto es una discrepancia que se investiga: la materialidad determina la severidad y el impacto operativo, nunca si la diferencia se oculta o se ignora. Una aplicación que funciona técnicamente no es lo mismo que una aplicación que produce resultados financieros correctos.

## 2. Invariantes financieros

No negociables. Ningún criterio de aceptación, fecha, volumen de trabajo o instrucción de sesión los suspende.

### Exactitud monetaria

- **Representación exacta.** Los importes finales se calculan en centavos enteros mediante conversión decimal exacta. El costo unitario puede conservar su precisión de origen, pero se redondea al distribuirse y la suma de lo distribuido iguala el total de origen.
- **Redondeo explícito y único.** Cada operación tiene una regla de redondeo definida y una sola función que la aplica. No hay aritmética de punto flotante para importes finales.
- **Los desgloses suman exactamente los totales.** Toda cifra nueva nace con su prueba de reconciliación: la suma de sus filas, en centavos, iguala el agregado que se muestra.
- **Sin tolerancias.** Una comparación de importes finales no admite margen. La tolerancia en un costo unitario derivado de una división no exime de probar que la distribución conserva el total exacto.
- **Nunca ajustar hacia la cifra esperada.** Una diferencia entre el sistema, una revisión manual o un banco se investiga y se explica con su origen; no se “cuadra” con un ajuste de compensación.

### Integridad y completitud

- **Nada se omite ni se duplica en silencio.** Ninguna operación válida queda fuera de un cálculo sin causa identificable; ninguna se reconoce más veces de lo que corresponde. Toda exclusión es enumerable y lleva su causa.
- **Desconocido no es cero.** Un dato ausente, no cargado, ilegible o pendiente se representa como un estado, nunca como valor cero ni como “no ocurrió nada”.
- **La completitud viaja con la cifra.** Todo agregado financiero declara si sus entradas están completas o parciales, y con qué causa. Cerrar, repartir, cobrar o conciliar consume esa declaración: ninguna cifra con una fuente incompleta o fallida se presenta como definitiva ni habilita una autorización.
- **Las excepciones son visibles y accionables.** Un registro incompleto produce una excepción con causa, impacto y vínculo a su registro de origen.
- **Sin hechos inventados.** La ausencia de evidencia no se sustituye por una fecha, un costo, un medio de pago o un folio que el sistema no puede sostener.

### Trazabilidad

- **Cada importe se rastrea a su origen.** Toda cifra se abre en filas con fecha efectiva, concepto, referencia e identificador del registro que la produce.
- **Una sola identidad visible.** Cada identificador que se muestra (folio de pedido, corte, gasto) tiene una única función canónica. Todos los consumidores la importan y una prueba de contrato fija que las pantallas coinciden. Los enlaces navegan con el identificador completo, nunca con una representación truncada.
- **Los identificadores internos se conservan** en conversiones, correcciones y ajustes; la etiqueta visible no sustituye a la relación.
- **Todo cambio financiero deja evidencia auditable:** responsable, fecha efectiva, fecha de registro, diferencias exactas antes/después, motivo y vínculo al original.

### Temporalidad

- **Cada hecho económico usa su propia fecha efectiva.** Creación, entrega, cobro, cancelación, devolución y registro son fechas distintas; la fecha de actualización o de captura nunca las sustituye.
- **Zona horaria de la tienda.** Los límites de periodo se calculan en la zona de la tienda, con pruebas en los bordes (primer día, medianoche local frente a UTC).
- **Una fecha desconocida no se sustituye** por otra disponible (creación, cobro, promesa, movimiento bancario). Una referencia estimada se muestra aparte, rotulada como estimación y fuera de los totales.
- **Operaciones entre periodos.** Cada hecho cae en su propio periodo: la venta a la entrega, el costo de las mismas unidades, el cobro en su fecha real, el gasto en su periodo económico y la devolución en su ejecución.

### Reconocimiento

- **Conceptos que no se confunden.** Un pedido no es una venta entregada; una venta no es un cobro; un anticipo no es utilidad disponible; una cuenta por cobrar no es liquidez; una compra de inventario no es costo de mercancía vendida; un traslado interno no es ingreso; el pago de una tarjeta no es un gasto nuevo; el costo presupuestado para fijar precios no es el costo real.
- **Una sola vez.** La adquisición y el consumo de un suministro se reconocen una sola vez; cada venta, costo y cobro se reconoce una sola vez por su canal, incluso después de una conversión.
- **Estados separados.** Resultado operativo, caja, obligaciones y monto autorizado para reparto son conceptos distintos, con estados y autorizaciones distintos.

### Conservación histórica

- **Precios y costos históricos se preservan** en el registro de la operación. No se recalculan operaciones anteriores con valores actuales del catálogo.
- **Los cambios de criterio aplican hacia adelante**, salvo decisión explícita del PO, y dejan procedencia de los datos derivados y de las correcciones.
- **Un cierre autorizado es inmutable.** Las correcciones generan una versión nueva trazable; nunca editan el periodo sellado.
- **Conversiones, migraciones y ajustes no pierden información financiera relevante** ni la relación entre el original y su derivado.
- **Las excepciones de transición para datos heredados** requieren decisión explícita del PO, se muestran con su procedencia y no se extienden a datos nuevos.

### Seguridad de las decisiones financieras

- **Toda cifra lleva estado:** resultado preliminar, resultado conciliado o cierre autorizado. Una cifra incompleta nunca se presenta como definitiva.
- **Ningún reparto se apoya en información sin evidencia suficiente.** Se respetan las políticas de negocio vigentes y las autorizaciones del PO.
- **Ningún cambio implícito de criterio.** Toda variación de fórmula, criterio financiero o política de reparto exige una decisión explícita del PO registrada en la issue y una prueba que fije el criterio nuevo.
- **Las autorizaciones de dinero se validan en servidor o reglas**, no sólo en la interfaz.

## 3. Clasificación de riesgo financiero

Una historia o PR es **financieramente sensible** si puede afectar, directamente o por debajo, precios, cantidades, descuentos, costos, inventario valorizado, cobros, devoluciones, saldos, comisiones, gastos, obligaciones, utilidades, cierres o repartos. También lo es si puede alterar la persistencia, las fechas, las consultas, las migraciones, las transiciones de estado, los identificadores o la navegación que sostienen esas cifras.

La clase se fija **al definir la historia** y se revalida contra el diff del PR. Si el diff alcanza una superficie financiera, la clase sube.

| Clase | Qué puede hacer el cambio | Mínimo exigido |
| --- | --- | --- |
| **F3 Crítico** | Cambiar cuánto dinero reconoce el sistema o qué puede autorizarse: motor de cierre, reparto, conciliación, cobros y devoluciones, conversión entre módulos, reglas de costo, redondeo, fechas efectivas, migraciones financieras, reglas y Functions sobre dinero. | Evidencia completa (E1–E9), dictamen de Integridad Financiera separado, ciclos de vida con oráculo independiente, casos negativos, datos históricos. Liberación prioritaria. |
| **F2 Sensible** | Alterar la entrada, lectura, identidad o navegación de datos financieros sin cambiar la fórmula: captura de dinero, reportes que muestran cifras, folios y referencias, enlaces al origen, filtros por fecha, carga de cobros. | Invariantes afectados, conciliación de lo mostrado contra su fuente, negativos de carga y omisión, dictamen de Integridad Financiera. |
| **F1 Exposición indirecta** | Código compartido que consumen módulos financieros: selectores, utilidades de dinero o fechas, adaptadores. | Identificar los consumidores financieros y ejecutar sus regresiones; reconciliar si toca un contrato consumido. |
| **F0 Sin impacto** | Ninguno de los anteriores. | Una frase que explique por qué no puede afectar dinero ni su trazabilidad. |

«No cambia reglas de dinero» no excluye la sensibilidad: la identidad de un registro, un enlace roto o una fecha de carga también protegen dinero. La profundidad de pruebas sigue siendo proporcional al riesgo; la clase baja nunca reduce el mínimo de evidencia de la clase alta.

**Un defecto confirmado de integridad financiera es un incidente financiero.** Tiene precedencia sobre el trabajo ordinario con independencia del campo de prioridad, se trata como P0 y su corrección viaja en la siguiente liberación por delante de las funcionalidades. Si afecta un cierre autorizado, un reparto o dinero ya cobrado, el PO evalúa la vía de [Sev-1](runbook-sev1-hotfix.md).

**La prioridad refleja el riesgo real.** Un defecto que permita autorizar un cierre con información incompleta o importes incorrectos no compite en igualdad con una mejora ordinaria. P0 se reserva para defectos activos; no se asigna a todo aprendizaje. La distinción entre tipos de acción la fija el PO y los valores por defecto son una recomendación:

| Tipo de acción | Prioridad por defecto |
| --- | --- |
| Defecto activo de integridad financiera | P0 |
| Control preventivo de un patrón que ya causó un defecto | P1 |
| Mejora de cobertura de la composición entre módulos | P1 |
| Mejora de proceso | Se resuelve por gobierno, sin historia de producto; P2 si requiere trabajo |

## 4. Compuertas por etapa

La evidencia mínima que exige una historia F3 (F2 y F1 aplican la que toque a su superficie):

| # | Evidencia |
| --- | --- |
| E1 | Reglas de negocio identificadas, con su fuente: decisión del PO, issue o spec. Lo pendiente de decidir se señala; no se inventan valores. |
| E2 | Invariantes afectados y cómo se preservan. |
| E3 | Resultados esperados calculados de forma independiente: a partir de las reglas aprobadas y de los datos de prueba originales, con importes literales. |
| E4 | Conciliación exacta: desgloses igualan sus totales, en centavos y sin tolerancia. |
| E5 | Casos negativos y de excepción cubiertos. |
| E6 | Trazabilidad: cada cifra abre en filas ligadas a su registro; referencias coinciden entre pantallas. |
| E7 | Ausencia de regresiones financieras: los consumidores del contrato modificado pasan sus pruebas. |
| E8 | Compatibilidad con datos históricos: qué registros existentes incumplen la regla nueva, cómo se muestran y qué política de transición aplica. |
| E9 | Excepciones y riesgos residuales declarados para Testing. |

### Definición de la historia

- La clase de riesgo financiero y su justificación forman parte del contrato de la issue.
- El contrato financiero deja explícitos fórmula, fechas efectivas, origen de verdad, efectos secundarios y consumidores.
- Los resultados esperados se entregan como tablas de control con importes calculados a mano sobre fixtures sintéticos.
- Un cambio de regla o de modelo de datos incluye el análisis de registros existentes (E8). Una excepción de transición se marca como puerta de decisión del PO.

### Development

- TDD con oráculo independiente. Lo esperado se calcula de las reglas de negocio y de los datos de prueba originales, nunca de la salida del algoritmo que se valida. No valen como oráculo: esperar que una función iguale su propia salida, derivar lo esperado con los mismos helpers del módulo, ni una captura de estado como única comprobación.
- Cobertura mínima de negativos según la superficie: datos incompletos, fechas faltantes, pagos parciales, entregas parciales, anticipos, operaciones entre meses, cancelaciones, devoluciones, créditos a favor, reintentos, duplicaciones, omisiones, conversiones entre módulos, cambios de costo, registros históricos, datos migrados, desconexiones y errores parciales.
- **Una prueba negativa aprueba cuando el resultado prohibido es inalcanzable**, no cuando se muestra un aviso. Toda cifra que alimenta una autorización se prueba también con su fuente fallida o vacía.
- Se ejecutan los ciclos de vida completos que atraviesen el cambio: pedido → anticipo → entrega → liquidación → cierre; compra → recepción → inventario → venta → costo; suministro → consumo → costo del pedido → cierre; surtido a punto → venta → comisión → corte → cobro.
- El PR lleva la sección «Integridad financiera»: clase, invariantes, evidencia por SHA y riesgos residuales. Si no aplica, una frase justifica por qué.

### Code Review

- Lista de verificación: oráculos independientes, invariantes, completitud de las entradas (si una fuente falla, ¿la cifra lo sabe?), fechas efectivas, conservación histórica, identificadores canónicos, autorización fuera de la interfaz y consumidores del contrato.
- Para F2 y F3 el revisor registra un **dictamen de Integridad Financiera** propio, distinto de su dictamen de Código: Aprobado, Bloqueado o No aplica.

### Testing

- Para F3 ejecuta ciclos de vida completos y reconcilia contra un oráculo propio: recalcula las cifras, no reutiliza las tablas del autor sin verificarlas.
- Simula fuentes caídas, vacías o parciales, datos heredados e incompletos, y las transiciones entre módulos.
- Emite el **dictamen de Integridad Financiera** por separado de los dictámenes de Código y UX. Un dictamen de UX o de Código aprobado no compensa un defecto financiero; un CI verde no certifica integridad financiera.
- Un defecto de integridad confirmado se registra como incidente financiero y regresa a Development con su reproducción.

### Release

- Verifica que el dictamen de Integridad Financiera corresponda al SHA exacto, junto con los de Código y UX.
- Las correcciones de integridad aprobadas se liberan antes que las funcionalidades. Un lote que al integrarse invalide una de ellas —por rebase o conflicto— la incluye o le cede el lugar.
- Comprueba el candidato compuesto, no sólo las ramas individuales: la composición no debe alterar un contrato financiero.
- Nunca libera un cambio F3 con evidencia incompleta. Omitir CI remoto es una excepción extraordinaria de incidente, autorizada cada vez por el PO; nunca se vuelve práctica ordinaria ni omite pruebas ni revisión independiente.
- Para F3 deja definida de antemano la comprobación posterior a la publicación, sin leer datos de producción: qué verá la dueña y qué verificará la operadora.

## 5. Discrepancias, excepciones y hechos

**Hechos frente a inferencias.** En issues, PRs, dictámenes y memoria se separa lo observado de lo supuesto: `Observado (evidencia): …` y `Hipótesis (a confirmar): …`. Mientras una investigación está abierta, no se presenta su causa raíz como conocida.

**Discrepancia.** Toda diferencia entre dos cifras que deberían coincidir —sistema frente a revisión manual o banco, desglose frente a total, una pantalla frente a otra— se registra con sus cifras, fuentes, alcance, hipótesis, responsable y siguiente acción. Se cierra con una causa, nunca por materialidad.

**Excepción financiera.** Un dato incompleto, heredado o fuera de alcance se muestra, se enumera y lleva causa y vínculo. Bloquea o restringe según la política explícita que le aplique; nunca se convierte en cero ni en un ajuste automático.

**Incidente financiero.** Se separan contención, diagnóstico, corrección permanente y prevención. La prevención deja una prueba de regresión derivada del incidente y, si revela una regla faltante, la regla se agrega a este documento.

## 6. Decisiones que requieren confirmación del PO

Cuatro puntos de la mecánica propuesta rigen con el valor recomendado desde la integración de este documento, hasta que el PO los confirme o cambie:

- **La escala F0–F3 y dónde se registra.** Recomendado: la clase en el cuerpo de la historia y del PR, y una etiqueta `fin:F3`, `fin:F2`, `fin:F1` o `fin:F0` cuando el PO la apruebe. Las etiquetas no existen todavía.
- **Quién emite el dictamen de Integridad Financiera.** Recomendado: el revisor independiente de Código lo emite para F2 y F3 con la lista de verificación del apartado 4, y Testing lo confirma con su reconciliación funcional. No requiere sesiones adicionales. Para un F3 que modifique cierre, reparto o conversiones, el PO puede asignar un revisor dedicado.
- **Prioridad por defecto según el tipo de acción** (apartado 3).
- **Escalación de una decisión del PO que bloquea un incidente financiero.** Recomendado: se resuelve dentro del ciclo de liberación en curso; si no, la corrección espera y el bloqueo se informa en cada sesión.

## 7. Acciones registradas

Ninguna está implementada por este documento. Cada hallazgo accionable de la retrospectiva tiene issue; las que nacieron de ella cumplen la Definition of Ready y están en Por iniciar. Estado del tablero leído el 7-dic-2026.

| Acción | Issue | Tipo | Prioridad | Tablero |
| --- | --- | --- | --- | --- |
| Un periodo puede autorizarse y cerrarse con los cobros en cero si falla la carga de cobros | #759 | Defecto activo | P0 | Por iniciar |
| La completitud de las fuentes viaja con toda cifra financiera; lo desconocido nunca se ve como $0 | #760 | Control preventivo | P1 | Por iniciar |
| Suite de ciclos de vida financieros con oráculo independiente, fuente caída y folio canónico entre pantallas | #761 | Mejora de cobertura | P1 | Por iniciar |
| Complementar la retrospectiva con la auditoría definitiva (hipótesis H1–H11) | #758 | Gobierno | P1 | Bloqueado: auditoría en curso |
| Preparar el mes durante la operación y resolver excepciones desde el cierre | #629 | Funcionalidad | P1 | Bloqueado: decisión del PO y dictámenes pendientes |
| Recorrido integral de cierre guiado y prevalidación | #633 | Funcionalidad | P1 | Bloqueado: #629, #632, #601 |
| Validaciones de costo y conciliación desde líneas de origen | #651 | Funcionalidad | P0 | Bloqueado: decisión del PO sobre umbrales |
| Identificar el pedido en las hojas de cobros, entregas y empaques | #723 | Corrección | P2 | Testing |
| Unificar el folio del pedido y abrir el pedido desde el detalle del cierre | PR #756 | Corrección | — | Integrada en `main` (1.31.1) |

Cada issue vinculada documenta su evidencia, el impedimento real si está bloqueada y cómo resolverlo. Las mejoras de proceso no generan historia: rigen al integrarse este documento (clasificación por consecuencia, dictamen separado, precedencia del incidente financiero, correcciones de integridad antes que funcionalidades y análisis de compatibilidad histórica).

Ningún rol ni sesión lee datos de producción. Por eso la detección temprana tiene que vivir dentro del producto y ser visible para quien opera (#629, #633); no puede depender de que un agente revise la base de datos.

## 8. Relación con los documentos vigentes

- [LOOPS.md](../LOOPS.md): la profundidad de pruebas sigue siendo proporcional al riesgo; este documento define qué riesgo es financiero y cuál es su mínimo. Las obligaciones de este documento forman parte de la Definition of Done y no sustituyen a Testing independiente ni al CI requerido.
- [Compuertas de regresión](testing-regression-gates.md): la fila monetaria cubre la captura de campos; este documento cubre el resultado financiero. Se aplican ambas.
- [Modelo operativo](agent-operating-model.md): el contrato de la issue incorpora la clase de riesgo y el dictamen separado.
- La PR #674 (borrador) propone la sección «Registros confirmados y correcciones auditables»; desarrolla los invariantes de trazabilidad y conservación histórica de este documento. Su contrato técnico pertenece a `docs/ARCHITECTURE.md` y no se duplica aquí.
- `README.md` presenta a Store OS como un cuaderno que no es sistema de contabilidad, mientras el cierre mensual y el reparto se operan en el producto. La definición de producto corresponde al PO; este documento no la cambia.
