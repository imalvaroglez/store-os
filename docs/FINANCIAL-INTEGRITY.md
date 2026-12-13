# Integridad financiera — reglas permanentes

Decisión del PO del 7-dic-2026, resuelta ese mismo día. Este documento desarrolla la sección «Financial integrity» de [AGENTS.md](../AGENTS.md) y rige en las tres categorías de trabajo de [LOOPS.md](../LOOPS.md) para cualquier cambio con impacto financiero, directo o indirecto. Su origen es la [retrospectiva del cierre de noviembre de 2026](retrospectives/2026-12-07-close-financial-integrity.md).

- **Mandato del PO:** apartados 1 y 2. Principios e invariantes; ningún agente los suspende ni los reinterpreta.
- **Controles aprobados por el PO:** apartados 3, 4 y 5.
- **Decisiones registradas:** apartado 6. Lo que el PO resolvió y lo que todavía no aprobó.
- **Acciones técnicas:** apartado 7. Registradas como issues; este documento no las implementa.

## 1. Principio rector

**La integridad del dinero es la prioridad absoluta de Store OS.** La confiabilidad financiera tiene precedencia sobre la velocidad de implementación, la cantidad de historias completadas, la frecuencia de releases, las mejoras de experiencia de usuario, las funcionalidades nuevas, el rendimiento y los objetivos ordinarios del backlog.

Store OS administra dinero, mercancía, obligaciones y decisiones económicas reales. Una cifra incorrecta puede causar pérdidas, cobros indebidos, repartos excesivos de utilidades o decisiones comerciales equivocadas. Un peso incorrecto es una discrepancia que se investiga: la materialidad determina la severidad y el impacto operativo, nunca si la diferencia se oculta o se ignora. Una aplicación que funciona técnicamente no es lo mismo que una aplicación que produce resultados financieros correctos.

### Operación clara con intervención proporcional — decisión permanente del PO (8-dic-2026)

La maduración del producto prioriza completar el trabajo existente, mantener integridad y estabilidad, y mejorar UI/UX. No se crean funciones nuevas sin solicitud explícita de Fer y aprobación del PO. Los periodos en curso pueden mostrar su preparación y pendientes ordinarios sin presentarlos automáticamente como incidentes; una fuente fallida, una discrepancia, incertidumbre que afecte el resultado o una condición que impida cerrar o repartir sí requiere una explicación concreta y la acción aplicable. Un cierre autorizado permanece concluido y conserva sus importes sellados; cambios posteriores solo justifican una revisión si existe evidencia específica, se muestran como diferencia y se corrigen mediante una nueva versión trazable. No se ocultan montos desconocidos ni se reducen controles financieros para disminuir avisos.

## 2. Invariantes financieros

No negociables. Ningún criterio de aceptación, fecha, volumen de trabajo ni instrucción de sesión los suspende.

### Exactitud monetaria

- **Representación exacta.** Los importes finales se calculan en centavos enteros mediante conversión decimal exacta. El costo unitario puede conservar su precisión de origen, también con más de dos decimales, pero se redondea al distribuirse y la suma de lo distribuido iguala el total de origen.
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
- **Operaciones entre periodos.** Cada hecho cae en su propio periodo: la venta a la entrega, el costo de las mismas unidades, el cobro en su fecha real, el gasto en su periodo económico y la devolución en su ejecución. «La venta a la entrega» es el régimen ordinario; cuando la configuración contable de una tienda activa expresamente el régimen por liquidación total (con tienda y mes de inicio autorizados y registrados), la venta se reconoce en el mes de liquidación conforme a la sección «Reconocimiento operativo por liquidación», y la entrega conserva su propia fecha sin fijar el reconocimiento.

### Reconocimiento

- **Conceptos que no se confunden.** Un pedido no es una venta entregada; una venta no es un cobro; un anticipo no es utilidad disponible; una cuenta por cobrar no es liquidez; una compra de inventario no es costo de mercancía vendida; un traslado interno no es ingreso; el pago de una tarjeta no es un gasto nuevo; el costo presupuestado para fijar precios no es el costo real.
- **Una sola vez.** La adquisición y el consumo de un suministro se reconocen una sola vez; cada venta, costo y cobro se reconoce una sola vez por su canal, incluso después de una conversión.
- **Estados separados.** Resultado operativo, caja, obligaciones y monto autorizado para reparto son conceptos distintos, con estados y autorizaciones distintas.

### Conservación histórica

- **Precios y costos históricos se preservan** en el registro de la operación. No se recalculan operaciones anteriores con valores actuales del catálogo.
- **Los cambios de criterio aplican hacia adelante,** salvo decisión explícita del PO, y dejan procedencia de los datos derivados y de las correcciones.
- **Un cierre autorizado es inmutable.** Las correcciones generan una versión nueva trazable; nunca editan el periodo sellado.
- **Conversiones, migraciones y ajustes no pierden información financiera relevante** ni la relación entre el original y su derivado.
- **Las excepciones de transición para datos heredados** requieren decisión explícita del PO, se muestran con su procedencia y no se extienden a datos nuevos.

### Seguridad de las decisiones financieras

- **Toda cifra lleva estado:** resultado preliminar, resultado conciliado o cierre autorizado. Una cifra incompleta nunca se presenta como definitiva.
- **Ningún reparto se apoya en información sin evidencia suficiente.** Se respetan las políticas de negocio vigentes y las autorizaciones del PO.
- **Ningún cambio implícito de criterio.** Toda variación de fórmula, criterio financiero o política de reparto exige una decisión explícita del PO registrada en la issue y una prueba que fije el criterio nuevo.
- **Las autorizaciones de dinero se validan en servidor o reglas,** no sólo en la interfaz.

## 3. Clasificación de riesgo financiero

Una historia o PR es **financieramente sensible** si puede afectar, directamente o por debajo, precios, cantidades, descuentos, costos, inventario valorizado, cobros, devoluciones, saldos, comisiones, gastos, obligaciones, utilidades, cierres o repartos. También lo es si puede alterar la persistencia, las fechas, las consultas, las migraciones, las transiciones de estado, los identificadores o la navegación que sostienen esas cifras.

La clase se fija **al definir la historia**, se revalida en Development y Code Review contra el diff, y se comprueba en Testing y Release. Si el diff alcanza una superficie financiera, la clase sube. Se registra con las etiquetas `fin:F0`, `fin:F1`, `fin:F2` y `fin:F3`. **La clase expone riesgo financiero; no es prioridad automática del backlog.**

| Clase | Qué puede hacer el cambio | Mínimo exigido |
| --- | --- | --- |
| **F3 Crítico** | Cambiar cuánto dinero reconoce el sistema o qué puede autorizarse: motor de cierre, reparto, conciliación, cobros y devoluciones, conversión entre módulos, reglas de costo, redondeo, fechas efectivas, migraciones financieras, reglas y Functions sobre dinero. | Evidencia completa (E1–E9), dictamen de Integridad Financiera, ciclos de vida con oráculo independiente, casos negativos, datos históricos. Liberación prioritaria. |
| **F2 Sensible** | Alterar la entrada, lectura, identidad o navegación de datos financieros sin cambiar la fórmula: captura de dinero, reportes que muestran cifras, folios y referencias, enlaces al origen, filtros por fecha, carga de cobros. | Invariantes afectados, conciliación de lo mostrado contra su fuente, negativos de carga y omisión, dictamen de Integridad Financiera. |
| **F1 Exposición indirecta** | Código compartido que consumen módulos financieros: selectores, utilidades de dinero o fechas, adaptadores. | Identificar los consumidores financieros y ejecutar sus regresiones; reconciliar si toca un contrato consumido. |
| **F0 Sin impacto** | Ninguno de los anteriores. | Una frase que explique por qué no puede afectar dinero ni su trazabilidad. |

«No cambia reglas de dinero» no excluye la sensibilidad: la identidad de un registro, un enlace roto o una fecha de carga también protegen dinero. La profundidad de pruebas sigue siendo proporcional al riesgo; la clase baja nunca reduce el mínimo de evidencia de la clase alta.

### Prioridad e incidentes financieros

**Un defecto confirmado de integridad financiera es un incidente financiero.** Tiene precedencia sobre el trabajo ordinario y su corrección viaja en la siguiente liberación por delante de las funcionalidades. Si afecta un cierre autorizado, un reparto o dinero ya cobrado, el PO evalúa la vía de [Sev-1](runbook-sev1-hotfix.md).

**La prioridad refleja el riesgo real.** Un defecto que permita autorizar un cierre con información incompleta o importes incorrectos no compite en igualdad con una mejora ordinaria. Valores por defecto aprobados por el PO:

| Tipo de acción | Prioridad por defecto |
| --- | --- |
| Defecto activo de integridad financiera | P0 |
| Control preventivo de una clase de defecto ya demostrada | P1 |
| Mejora de cobertura financiera transversal | P1 |
| Mejora ordinaria de proceso | Gobierno, o la prioridad de su impacto |

**Ante un defecto financiero crítico,** informar un bloqueo en cada sesión no basta mientras se liberan historias ordinarias:

1. Notificar de inmediato al PO.
2. Establecer una medida de contención.
3. Identificar el impedimento exacto.
4. Presentar una recomendación concreta y sus consecuencias.
5. Separar las correcciones independientes que no requieran la decisión pendiente.
6. Dar prioridad efectiva a esas correcciones.
7. Mantener evidencia de seguimiento hasta su resolución y su verificación en producción.

Una decisión pendiente no bloquea artificialmente todo el alcance de una historia si existen entregas independientes y seguras. Tampoco un incidente crítico desaparece de la atención del equipo por estar en Bloqueado.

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

### Dictamen de Integridad Financiera

Todo cambio de clase F2 o F3 lleva un **dictamen de Integridad Financiera**, además de los dictámenes de Código y de UX. Se registra de forma explícita y verificable dentro de los mecanismos de revisión existentes y no crea sesiones adicionales permanentes.

- **Code Review** verifica los invariantes, los contratos, la autorización y los riesgos técnicos.
- **Testing** confirma de forma independiente los resultados financieros y los recorridos operativos.
- **Release** verifica los dictámenes aplicables sobre el SHA exacto que libera.

Un Código aprobado, una UX aprobada y un CI verde no compensan una falla de integridad financiera.

### Definición de la historia

- La clase de riesgo financiero y su justificación forman parte del contrato de la issue.
- El contrato financiero deja explícitos fórmula, fechas efectivas, origen de verdad, efectos secundarios y consumidores.
- Los resultados esperados se entregan como tablas de control con importes calculados a mano sobre fixtures sintéticos.
- Un cambio de regla o de modelo de datos incluye el análisis de registros existentes (E8). Una excepción de transición se marca como puerta de decisión del PO.

### Development

- TDD con oráculo independiente. Lo esperado se calcula de las reglas de negocio y de los datos de prueba originales, nunca de la salida del algoritmo que se valida. No valen como oráculo: esperar que una función iguale su propia salida, derivar lo esperado con los mismos helpers del módulo, ni una captura de estado como única comprobación.
- Cobertura mínima de negativos según la superficie: datos incompletos, fechas faltantes, pagos parciales, entregas parciales, anticipos, operaciones entre meses, cancelaciones, devoluciones, créditos a favor, reintentos, duplicaciones, omisiones, conversiones entre módulos, cambios de costo, registros históricos, datos migrados, desconexiones y errores parciales.
- **Una prueba negativa aprueba cuando el resultado prohibido es inalcanzable,** no cuando se muestra un aviso. Toda cifra que alimenta una autorización se prueba también con su fuente fallida o vacía.
- Se ejecutan los ciclos de vida completos que atraviesen el cambio: pedido → anticipo → entrega → liquidación → cierre; compra → recepción → inventario → venta → costo; suministro → consumo → costo del pedido → cierre; surtido a punto → venta → comisión → corte → cobro.
- El PR lleva la sección «Integridad financiera»: clase, invariantes, evidencia por SHA y riesgos residuales. Si no aplica, una frase justifica por qué.

### Code Review, Testing y Release

Además de sus obligaciones en el dictamen:

- **Testing** simula fuentes caídas, vacías o parciales, datos heredados e incompletos, y las transiciones entre módulos. Un defecto de integridad confirmado se registra como incidente financiero y regresa a Development con su reproducción.
- **Release** comprueba que las correcciones de integridad aprobadas se liberen antes que las funcionalidades, y que un lote que al integrarse invalide una de ellas la incluya o le ceda el lugar.
- **Release** comprueba el candidato compuesto, no sólo las ramas individuales: la composición no debe alterar un contrato financiero.
- **Release** nunca libera un cambio F3 con evidencia incompleta. Omitir CI remoto es una excepción extraordinaria de incidente, autorizada cada vez por el PO; nunca se vuelve práctica ordinaria ni omite pruebas ni revisión independiente.
- Para F3, Development deja definida de antemano la comprobación posterior a la publicación, sin leer datos de producción: qué verá la dueña y qué verificará la operadora.

## 5. Discrepancias, excepciones, hechos y acceso a producción

**Hechos frente a inferencias.** En issues, PRs, dictámenes y memoria se separa lo observado de lo supuesto: `Observado (evidencia): …` y `Hipótesis (a confirmar): …`. Mientras una investigación está abierta, no se presenta su causa raíz como conocida.

**Discrepancia.** Toda diferencia entre dos cifras que deberían coincidir —sistema frente a revisión manual o banco, desglose frente a total, una pantalla frente a otra— se registra con sus cifras, fuentes, alcance, hipótesis, responsable y siguiente acción. Se cierra con una causa, nunca por materialidad.

**Excepción financiera.** Un dato incompleto, heredado o fuera de alcance se muestra, se enumera y lleva causa y vínculo. Bloquea o restringe según la política explícita que le aplique; nunca se convierte en cero ni en un ajuste automático.

**Incidente financiero.** Se separan contención, diagnóstico, corrección permanente y prevención. La prevención deja una prueba de regresión derivada del incidente y, si revela una regla faltante, la regla se agrega a este documento.

**Acceso a producción.**

- Ningún agente tiene autorización ordinaria para consultar datos productivos.
- Para una auditoría o un incidente, el PO puede conceder una autorización extraordinaria, explícita, delimitada y exclusivamente de lectura.
- Una autorización excepcional concedida a una sesión no constituye precedente de acceso general ni se extiende a otras sesiones.
- Las escrituras y regularizaciones sobre datos productivos requieren su propia autorización.

Por eso la detección temprana tiene que vivir dentro del producto y ser visible para quien opera (#629, #633); no puede depender de que un agente revise la base de datos.

## 6. Decisiones del PO registradas (7-dic-2026)

Aprobado y vigente:

1. La integridad del dinero es la prioridad absoluta; un peso incorrecto es una discrepancia que se investiga.
2. La clasificación F0–F3 y sus etiquetas.
3. El dictamen de Integridad Financiera para F2 y F3, con la distribución de roles del apartado 4.
4. Los valores de prioridad por defecto y el protocolo ante un defecto financiero crítico.
5. La política de acceso a producción del apartado 5.

Decisión sobre historias concretas, registrada en cada issue: #759 (P0, implementación a cargo de la sesión de auditoría financiera), #629 (camino ordinario y mecanismo excepcional para cobros heredados sin fecha), #651 (primer alcance independiente) y #723 (prioridad P1).

**No aprobado todavía:** umbrales comerciales de anomalía en costos y bloqueos basados sólo en márgenes negativos o desviaciones del historial (#651). Mientras no haya decisión, no se aplican. La decisión sigue pendiente y no bloquea el alcance aritmético separado (#764).

### Cierre del PO (7-dic-2026)

El PO aceptó la integración de esta gobernanza en `main` y cerró la misión de retrospectiva con estas resoluciones:

1. **Regla de arranque.** Toda sesión nueva consulta el estado vigente de `origin/main`, lee `AGENTS.md` y la documentación normativa que corresponda a su misión, consulta `store-os-memory` y no comienza trabajo desde una base desactualizada sin identificar expresamente su impacto. Para las sesiones ya activas, la actualización de las instrucciones normativas no implica modificar sus ramas ni worktrees. Está en [AGENTS.md](../AGENTS.md).
2. **No retroactividad.** Las reglas de este documento no se usan para declarar que una revisión ocurrió cuando no ocurrió.
3. **Hotfix PR #765 (1.31.4).** Modifica criterios de reconocimiento financiero, por lo que requiere verificación independiente de integridad financiera sobre su SHA exacto, con una sesión distinta de Development. La necesidad queda registrada en esa PR y en #758, para el frente de auditoría financiera.
4. **#629.** Hito aceptado: versión 1.13.1 (commit `ef594cac`, #123), sujeto a comprobar su entrada efectiva en operación. La elegibilidad de una excepción histórica se sustenta en la procedencia del registro, no sólo en una fecha. La restricción alcanza también al reparto cuando la incertidumbre sobre un cobro pueda afectar la utilidad distribuible o la liquidez disponible. Se conserva el contrato aprobado: evidencia primero, excepción explícita y auditable cuando corresponda, sin inventar fechas ni ocultar importes.
5. **#764.** Se mantiene en P0: la sonda demuestra un defecto activo de precisión monetaria, aunque su magnitud individual sea pequeña. No se presume impacto en resultados históricos hasta que lo determine la auditoría. Permanece en Por iniciar.
6. **#759.** Conserva la trazabilidad con la PR #763 hasta confirmar su liberación efectiva y su validación.
7. **PRs concurrentes.** Cada responsable resuelve los conflictos de su rama.

## 7. Acciones registradas

Ninguna está implementada por este documento. Estado del tablero leído el 7-dic-2026, después del cierre decidido por el PO.

| Acción | Issue | Tipo | Prioridad | Tablero |
| --- | --- | --- | --- | --- |
| Un periodo puede autorizarse y cerrarse con los cobros en cero si falla la carga de cobros | #759 | Defecto activo; corregido en `main` por la PR #763 (hotfix 1.31.3) | P0 | Por liberar |
| Integridad aritmética de costos: validación, precisión y conservación exacta | #764 | Defecto activo y control preventivo (primer alcance de #651) | P0 | Por iniciar |
| La completitud de las fuentes viaja con toda cifra financiera; lo desconocido nunca se ve como $0 | #760 | Control preventivo | P1 | Por iniciar |
| Suite de ciclos de vida financieros con oráculo independiente | #761 | Mejora de cobertura | P1 | Por iniciar |
| Complementar la retrospectiva con la auditoría definitiva (hipótesis H1–H11) | #758 | Gobierno | P1 | Bloqueado: auditoría en curso |
| Verificación independiente de integridad financiera del hotfix PR #765 (1.31.4) | PR #765; seguimiento en #758 | Verificación requerida: cambia criterios de reconocimiento financiero | — | Sin tarjeta propia: trasladada al frente de auditoría |
| Preparar el mes durante la operación y resolver excepciones desde el cierre | #629 | Funcionalidad | P1 | En progreso |
| Identificar el pedido en las hojas de cobros, entregas y empaques | #723 | Corrección | P1 | Testing |
| Umbrales de anomalía en costos y trazabilidad de líneas del cierre | #651 | Funcionalidad | P0 | Bloqueado: umbrales no aprobados |
| Recorrido integral de cierre guiado y prevalidación | #633 | Funcionalidad | P1 | Bloqueado: #629, #632, #601 |

Cada issue documenta su evidencia y, si está bloqueada, el impedimento real y cómo resolverlo. Las mejoras de proceso no generan historia: rigen desde este documento.

## 8. Relación con los documentos vigentes

- [LOOPS.md](../LOOPS.md): la profundidad de pruebas sigue siendo proporcional al riesgo; este documento define qué riesgo es financiero y cuál es su mínimo. Las obligaciones de este documento forman parte de la Definition of Done y no sustituyen a Testing independiente ni al CI requerido.
- [Compuertas de regresión](testing-regression-gates.md): la fila monetaria cubre la captura de campos; este documento cubre el resultado financiero. Se aplican ambas.
- [Modelo operativo](agent-operating-model.md): el contrato de la issue incorpora la clase de riesgo y el dictamen separado.
- La PR #674 (borrador) propone la sección «Registros confirmados y correcciones auditables»; desarrolla los invariantes de trazabilidad y conservación histórica de este documento. Su contrato técnico pertenece a `docs/ARCHITECTURE.md` y no se duplica aquí.
- `README.md` presenta a Store OS como un cuaderno que no es sistema de contabilidad, mientras el cierre mensual y el reparto se operan en el producto. La definición de producto corresponde al PO; este documento no la cambia.


## Reconocimiento operativo por liquidación

La configuración contable de una tienda puede activar el reconocimiento de pedidos por liquidación total desde un mes expresamente autorizado. El cambio no reabre periodos sellados ni cambia la política fiscal o el reconocimiento de otras tiendas.

- El importe íntegro del pedido y su costo histórico se reconocen en el mes en que la suma acreditada de cobros y créditos aplicados cubre el total efectivo. La fecha comercial, la creación del registro, la fecha prometida y la entrega conservan significado propio.
- Los anticipos y abonos siguen contando como cobros en su fecha real. La venta espera la liquidación. Los créditos aplicados liquidan el pedido receptor y conservan el origen del dinero, sin sumar caja.
- Los pedidos cancelados que carecen de venta efectiva, las consignaciones y los surtidos internos no generan ventas ni cuentas por cobrar. Los cobros de un pedido cancelado conservan su rastro hasta resolver su devolución.
- En puntos de venta se reconocen las ventas verificadas en el corte. La comisión corresponde al importe acordado en cada corte. Los cobros siguen el registro fechado de dinero recibido.
- El costo procede de las líneas históricas. Archivar una ficha no cambia su precio ni su costo registrado. Las compras de empaque, el consumo asignado y las adquisiciones de equipo conservan su procedencia para evitar duplicidades.
- Las correcciones históricas se registran por revisión inmutable, con origen y responsable. La prueba puede tener precisión mensual. Las fechas de entrega o captura no sustituyen un cobro. Un importe o costo pendiente se declara explícitamente y conserva el bloqueo aplicable.
- En el cierre por liquidación, una diferencia exclusivamente de conciliación queda visible y registrada en la versión autorizada. Si falta evidencia de liquidación, costo, gasto o hay un fallo de lectura, el resultado operativo sigue incompleto y se impide autorizarlo.
