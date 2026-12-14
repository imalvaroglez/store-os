# Modelo operativo Lean SDLC — Store OS

La issue es el contrato de negocio. El [tablero Store OS](https://github.com/users/imalvaroglez/projects/1) registra el estado y [LOOPS.md](../LOOPS.md) define las transiciones y la evidencia del desarrollo de producto.

## Maduración y consolidación funcional — decisión permanente del PO, 8 de diciembre de 2026

La etapa actual prioriza terminar el trabajo existente, la integridad financiera, la estabilidad y la mejora de UI/UX. Store OS incorpora funcionalidades nuevas únicamente ante una solicitud explícita de Fer y aprobación del PO. Cada cambio reduce, cuando sea posible, la carga operativa y administrativa de la usuaria; no añade obligaciones, verificaciones manuales, formularios ni procesos sin una necesidad operativa demostrada. La complejidad técnica se resuelve en el producto. Los procesos concluidos se conservan como concluidos, salvo evidencia concreta que amerite reabrirlos. Las pantallas hacen comprensibles los estados normales y reservan avisos e intervención para excepciones accionables; la incertidumbre financiera permanece visible y sujeta a los controles vigentes.

Esta directiva rige todas las sesiones y se aplica de inmediato. Un cambio de gobierno no omite el ciclo Development → Testing → Release si modifica comportamiento del producto. Las historias existentes se refinan dentro de su alcance, sin crear épicas ni flujos administrativos paralelos para materializar esta decisión.

## Clasificación y vigencia — decisión del PO, 2 de diciembre de 2026

Antes de elegir el proceso, distingue **gobierno/administración**, **operación/mantenimiento/incidentes** y **desarrollo del producto**. Las decisiones explícitas del PO sobre gobierno rigen de inmediato. Los archivos versionados usan el control de cambios del repositorio, pero una integración o release de la aplicación no es condición para aplicarlas. En incidentes, separa contención/recuperación inmediata, diagnóstico, corrección permanente y prevención; no detengas una recuperación segura y autorizada por esperar un PR de mejora. El código de herramientas operativas conserva control de versiones y pruebas/revisiones proporcionales al riesgo. Solo desarrollo de producto sigue automáticamente el Lean SDLC completo. Seguridad, privacidad, permisos, integridad de datos y cero costos rigen en las tres categorías. Ningún rol o sesión tiene autorización ordinaria para leer o escribir datos de producción; Release puede comprobar solo metadatos de despliegue como versión, identidad y SHA. Para una auditoría o un incidente, el PO puede conceder una autorización extraordinaria, explícita, delimitada y de solo lectura, que no constituye precedente de acceso general ni se extiende a otras sesiones; las escrituras y regularizaciones productivas requieren su propia autorización.

## Roles

| Rol | Asignación habitual | Responsabilidad |
| --- | --- | --- |
| Product Owner (PO) | Álvaro, con Fer en las validaciones acordadas | Define intención, prioridades, reglas de negocio y compuertas explícitas. |
| Tech Lead / Product Architect | Codex | Aterriza necesidades en una issue verificable, comprueba trabajos previos y resuelve decisiones técnicas de rutina. |
| Development | Codex | Diseña la solución operativa y visual, implementa con TDD, inspecciona la interfaz antes del handoff y entrega con draft PR, comprobaciones enfocadas y CI iniciado. |
| Revisión de Código | Revisor independiente de solo lectura | Revisa el diff y SHA exactos por bugs, regresiones, reglas de negocio, seguridad, integridad y pruebas insuficientes; entrega hallazgos reproducibles. No implementa ni hereda la conclusión del autor. |
| Testing | ZCode, en sesión independiente de Development | Coordina pruebas funcionales/regresión, misión de operadora y evidencia por issue/SHA. Code y UX son revisores read-only distintos entre sí y de Development; cada uno recibe issue, candidato y contexto necesario, sin conclusiones del autor ni hallazgos del otro. Si no puede mantenerse la independencia, se bloquea. Testing no implementa el candidato. |
| Release | ZCode, en una sesión separada | Comprueba aprobación de Testing, CI y compuertas, integra lo aprobado y verifica la publicación por GitHub Actions. |

## Gobierno de modelos y recursos

**Decisión del PO, 4 de diciembre de 2026.**

Antes de crear una sesión, chat o agente, busca primero una sesión existente que pueda asumir la tarea. La configuración efectiva de cada delegación, incluidos los agentes secundarios, no puede superar al delegador en modelo ni esfuerzo de razonamiento y debe conservar velocidad normal. No uses GPT-6.2 Sol ni un modelo superior, no elijas esfuerzo mayor que el de la sesión actual y no habilites aceleración —incluido 1.5x— ni consumo de créditos adicionales sin autorización expresa del PO. Si no puedes verificar la configuración efectiva, no crees la sesión o agente.

Por defecto, las delegaciones heredan el modelo y esfuerzo del padre; elimina overrides explícitos que puedan aumentarlos. No presupongas que dos familias de modelos tienen un orden equivalente: si la plataforma no permite garantizar el límite, usa una sesión existente o trabaja en la sesión actual. Al detectar sesiones creadas con una configuración que incumple esta regla, identifica quién las creó y detén solo las ejecuciones innecesarias después de conservar su trabajo y evidencia.

El PO fija para esta sesión el techo operativo actual en **GPT-6 Luna, esfuerzo medio, velocidad normal**. Cualquier excepción o cambio de ese techo requiere autorización expresa del PO y aplica solo al alcance autorizado. Esta política rige Development, Testing, Release y todos sus agentes secundarios.

## Autorización del Lean SDLC ordinario

Una solicitud de trabajo autoriza los pasos ordinarios necesarios para completarla: commits, pushes a ramas de trabajo, creación/actualización de PRs y ejecuciones de CI mediante workflows existentes. No se pide aprobación por cada paso; evita pushes y ejecuciones redundantes. Esto no autoriza crear/reactivar sesiones ni enviarles instrucciones, elevar modelo/esfuerzo/velocidad, contratar servicios nuevos, ampliar capacidad facturable o usar recursos extraordinarios. Tampoco elimina revisiones independientes ni compuertas de Testing y Release. Merge y producción se rigen por la autoridad permanente de Release, sus gates y cualquier restricción específica del PO para la tarea.

## Gobierno de costos

**Decisión del PO, 10 de diciembre de 2026.** El costo incremental de cero es el objetivo operativo. Que Cloud Billing esté habilitado o exista cuota gratuita no autoriza gasto. No se contratan servicios, aumentan cuotas/capacidad facturable ni incorporan costos directos, indirectos o recurrentes sin autorización expresa del PO. Cada implementación identifica esos costos y fija límites técnicos de consumo, frecuencia, concurrencia, almacenamiento y retención cuando correspondan. Presupuestos y alertas previenen excesos, pero no autorizan gasto. Toda excepción autorizada especifica importe máximo, finalidad, duración y alcance. Las funciones de diagnóstico tienen un interruptor independiente, apagado por defecto, cuya desactivación no interrumpe la operación comercial. Esta decisión rige inmediatamente y complementa [Seguridad, datos y costos en AGENTS.md](../AGENTS.md#security-data-and-costs).

Estas asignaciones indican roles, no modelos ni versiones fijos, y están sujetas a la política de recursos anterior. La misma entrega exige sesiones distintas de Development, Testing y Release. Las reglas de coordinación y handoff están en [Continuidad y handoffs](#continuidad-y-handoffs). Code es read-only y lo revisa una persona/sesión distinta de UX; UX se ejecuta en Testing mediante la misión de operadora, por una persona/sesión distinta de Code y Development. Cada revisor recibe su handoff por separado y no ve conclusiones del autor ni hallazgos del otro.

La asignación o activación de cada revisor corresponde al PO. Si no hay revisores independientes disponibles o no puede preservarse el contexto separado, deja Code/UX pendiente y bloquea aprobación; no presentes dos perspectivas de la misma persona/agente como revisiones independientes.

## Dictamen de Integridad Financiera

Decisión del PO, 7 de diciembre de 2026. Todo cambio de clase F2 o F3 lleva un dictamen de Integridad Financiera, además de los dictámenes de Código y de UX. Se registra de forma explícita y verificable dentro de los mecanismos de revisión existentes y no crea sesiones adicionales permanentes. Las reglas, la clasificación y la evidencia exigida están en [docs/FINANCIAL-INTEGRITY.md](FINANCIAL-INTEGRITY.md).

- **Code Review** verifica los invariantes, los contratos, la autorización y los riesgos técnicos. Lo registra el revisor independiente de Código, con un apartado propio en su informe, sobre el SHA exacto y sin conclusiones del autor.
- **Testing** confirma de forma independiente los resultados financieros y los recorridos operativos: recalcula las cifras y no reutiliza las tablas del autor sin verificarlas.
- **Release** verifica los dictámenes aplicables sobre el SHA exacto que libera.
- **Bloqueo:** un Código aprobado, una UX aprobada y un CI verde no compensan una falla de integridad financiera. Un defecto confirmado bloquea el candidato, se registra como incidente financiero y regresa a Development con su reproducción.

## Entornos de Testing

Para misiones de operadora, pruebas integrales y regresiones entre módulos, Testing prefiere Firebase conectado en `store-os-dev` y la tienda permanente Olivia QA, preparada con datos sintéticos representativos, historial comercial y escenarios complejos reutilizables. Los emuladores se reservan principalmente para TDD, CI, pruebas deterministas, concurrencia controlada y pruebas de volumen. La validación recorre ciclos comerciales completos y verifica efectos en dinero, inventario, obligaciones e historial. Conserva privacidad, aislamiento de producción, compatibilidad de versiones y estructura entre ambientes y cero costos; ningún dato sintético se copia a producción.

Las consultas de evidencia que una sesión ejecuta (issues, PR, CI, comentarios) deben paginar resultados completos: GraphQL hasta `hasNextPage=false`, REST con `--paginate` o enlaces `Link`; una respuesta truncada o que alcance el límite no acredita una consulta completa. Descubre los IDs actuales desde la API antes de usarlos. Las consultas del tablero son otra cosa: pertenecen en exclusiva al reconciliador único ([modelo de estados](STATUS-MODEL.md)) y son específicas e incrementales por issue — nunca volcados completos del proyecto.

## Resiliencia y eficiencia de la API de GitHub (decisión del PO, 2026-12-11)

Queda prohibido mantener una sesión inactiva esperando que la cuota GraphQL se restablezca.

1. Consulta la cuota disponible antes de realizar operaciones GraphQL. El campo `remaining` de `/rate_limit` puede quedar congelado frente al limitador real: confírmalo con una consulta viva antes de asumir disponibilidad.
2. Usa REST preferentemente para issues, PR, CI, comentarios, dependencias y evidencia.
3. Evita volcados completos y repetidos del tablero. Reutiliza identificadores y snapshots de la memoria compartida; realiza consultas incrementales y específicas.
4. Coordina las operaciones GraphQL entre sesiones para evitar consultas redundantes y agotamiento concurrente.
5. Si GraphQL está agotado, registra en la memoria compartida una transición pendiente con: issue e identificador del elemento si está disponible; estado anterior conocido y estado destino; PR, SHA y evidencia que justifican la transición; fecha, sesión y motivo del aplazamiento.
6. Continúa de inmediato con otras actividades ejecutables. No uses temporizadores, esperas prolongadas ni ciclos de sondeo en reposo.
7. Al comienzo de cada ejecución programada, reconcilia las transiciones pendientes: verifica que la evidencia y el estado siguen vigentes antes de aplicar cada movimiento, confirma con lectura posterior a la escritura y elimina los pendientes satisfechos.
8. No confundas una limitación administrativa del tablero con un bloqueo técnico de la historia, ni declarar ejecutado un movimiento no confirmado.
9. Si no queda trabajo ejecutable, concluye la ejecución normalmente con los pendientes persistidos para el siguiente ciclo.

Esta política no agrega costo ni infraestructura y conserva todas las compuertas existentes de Testing y Release.

## Contrato de entrega en la issue

El Tech Lead debe escribir o refinar la issue hasta que una sesión nueva de desarrollo **y otra de QA**, sin haber participado en el descubrimiento, puedan trabajar correctamente sin reconstruir la conversación original.

La profundidad es **proporcional al riesgo y tamaño**: no convertir un ajuste trivial en una ceremonia. Para cambios relevantes, el cuerpo de la issue debe dejar explícitos:

1. **Intención de negocio:** quién opera, qué intenta lograr, por qué importa y cuál es el resultado observable.
2. **Estado actual y recorrido objetivo:** pasos antes/después, acción principal, información requerida, excepciones y continuidad del contexto. Considerar operación habitual y volumen realista.
3. **Reglas del dominio y datos:** definiciones, fórmulas, estados, permisos, origen de verdad, validaciones, efectos secundarios y casos límite. Señalar explícitamente lo que falta decidir; no inventar valores. En historias con impacto financiero, directo o indirecto, fijar la clase de riesgo (F0–F3, con su etiqueta `fin:F*`) y los invariantes afectados conforme a [docs/FINANCIAL-INTEGRITY.md](FINANCIAL-INTEGRITY.md).
4. **Contrato de interfaz si aplica:** distribución y jerarquía concretas (filas/columnas, etiquetas, importes, acciones), estados vacío/carga/error, móvil/escritorio, accesibilidad y ejemplos suficientes para reproducir la intención visual. No dejar la experiencia a interpretaciones genéricas de "hacerlo intuitivo" o "más compacto".
5. **Criterios de aceptación verificables:** escenarios normales, negativos, regresiones y datos representativos. Separar resultado esperado de sugerencias de implementación; precisar evidencia esperada en QA. En historias financieramente sensibles, los resultados esperados se calculan de forma independiente del código y fijan conciliación exacta, casos negativos y datos históricos.
6. **Restricciones y alcance:** dependencias, no objetivos, seguridad, aislamiento multitienda, dinero/inventario, Firestore, costos, migración y consecuencias sobre datos existentes cuando corresponda.
7. **Puertas de decisión:** qué ya resolvió el PO, qué sigue pendiente, si Fer debe validar algo, y qué condición bloquea desarrollo, merge o publicación.

Si la issue es pequeña, basta el conjunto mínimo de objetivo, regla/resultado esperado y casos de aceptación inequívocos. La **spec de archivo** continúa siendo excepcional para arquitectura o reglas de negocio y debe viajar en el mismo PR del código cuando aplique; no se crea un PR documental por cada feedback. Los estados y el significado de `Testing`, `Por liberar` y `Done` son los del tablero/LOOPS vigentes.

Antes de escribir UI, Development define composición, jerarquía, estados y recomposición responsive; antes de Testing, abre la aplicación, inspecciona las superficies afectadas y corrige problemas visuales observables. Los patrones concretos reutilizables viven en [la guía de diseño](DESIGN.md).

## Continuidad y handoffs

- Development retoma En progreso y toma Por iniciar dentro del objetivo. Usa la [Definition of Done de Development](../LOOPS.md#development) y sigue con la cola mientras corre CI. Una consulta, diagnóstico o plan de implementación no basta para pasar a Testing. Registra en la issue los bloqueos verificables y sigue con el trabajo independiente.
- **Handoff a Testing:** tras DoD, aplica la etiqueta `status:testing` por REST (`scripts/issue-status.mjs set`) conforme al [modelo de estados](STATUS-MODEL.md) y publica handoffs individuales en issue y PR con SHA exacto, criterios, diff/contexto técnico imprescindible y evidencia ejecutada/pendiente; no incluyas conclusiones del autor. Si no hay sesión de Testing disponible, deja estado y handoffs preparados y continúa el trabajo ejecutable propio. No crees/reactives ni envíes instrucciones a otra sesión sin autorización expresa del PO; respeta cierres y rechazos.
- Testing consume `status:testing` y usa la issue y el PR para registrar su evidencia. Devuelve los defectos bloqueantes a `status:en-progreso` con el caso reproducible. Las correcciones viajan en el PR original. Testing promueve a `status:por-liberar` con aprobación independiente para el SHA vigente, CI completo en verde y las validaciones explícitas satisfechas.
- Release consume `status:por-liberar` por REST y comprueba que la evidencia sigue vigente. Solo después de acreditar la publicación productiva aplica `status:done` y cierra la issue. Un fallo de GraphQL no impide una publicación cuya elegibilidad pueda acreditarse completamente con fuentes autorizadas. El despliegue ordinario usa GitHub Actions con CI completo, paridad, release guard y verificación de producción. Solo la publicación verificada cierra la historia de producto.

## Resiliencia y eficiencia de la API de GitHub (PO, 2026-12-12)

El estado operativo canónico vive en las etiquetas `status:*` de las issues
(ver [STATUS-MODEL.md](STATUS-MODEL.md), ampliación de esta política del mismo
día): Development, Testing y Release operan por REST sin depender de GraphQL;
la sincronización ordinaria del tablero pertenece exclusivamente al
reconciliador de la gestión de Bloqueados (`scripts/board-reconcile.mjs`).


- Antes de cualquier operación GraphQL, consulta la cuota disponible. Prefiere REST para issues, PR, CI, comentarios, dependencias y evidencia.
- Evita volcados completos y repetidos del tablero: reutiliza identificadores y snapshots de la memoria compartida y realiza consultas incrementales y específicas. Coordina las operaciones GraphQL entre sesiones para evitar consultas redundantes y agotamiento concurrente.
- Si GraphQL está agotado, **no esperes su restablecimiento**: registra en la memoria compartida una transición pendiente con issue e identificador del ítem, estado anterior conocido y destino, PR/SHA y evidencia justificativa, fecha, sesión y motivo del aplazamiento. Continúa de inmediato con el trabajo ejecutable, sin temporizadores ni esperas prolongadas.
- Al comienzo de cada ejecución reconcilia las transiciones pendientes: verifica que la evidencia y el estado siguen vigentes antes de mover, confirma con read-after-write y elimina los pendientes satisfechos.
- Una limitación administrativa del tablero no es un bloqueo técnico de la historia, y no se declara ejecutado un movimiento no confirmado. Si no queda trabajo ejecutable, concluye la ejecución con los pendientes persistidos para el siguiente ciclo.

## Cierre de cambios y worktrees

Al comenzar y antes de entregar, comprueba `git status --short --untracked-files=all` y conserva los cambios ajenos. Usa una rama desde `main`, cambios atómicos con mensajes Conventional Commits y sin trailer `Co-Authored-By`. Guarda capturas y evidencia temporal fuera del árbol de código. Si queda trabajo sin commit, deja en issue/PR qué falta, quién lo retoma y la ruta del worktree; si el PR sigue activo, conserva el worktree limpio. Retira worktrees solo después de confirmar que commits, cambios y archivos locales necesarios están a salvo; ante una ruta desaparecida, usa primero `git worktree prune --dry-run --verbose`. En la entrega indica si el worktree queda limpio y conservado, retirado o con trabajo pendiente documentado.

## Coordinación operativa por memoria (decisión permanente del PO, 2026-12-08)

Todas las sesiones de Store OS, independientemente del agente utilizado, utilizan `store-os-memory` como mecanismo de **coordinación operativa**, además de su función de continuidad y aprendizaje técnico:

- **Registrar asignaciones activas:** responsable, rama, worktree, PR y estado del trabajo. **Consultarlas antes de intervenir** en una historia y mantenerlas actualizadas durante la ejecución.
- **Comunicar** en la memoria las entregas, transferencias de responsabilidad y conclusiones de misión.
- Un **worktree abandonado o una rama con conflictos no es evidencia** de que existe otro responsable activo. Si el PO asigna una historia sin responsable activo, la sesión la **asume**, preserva el trabajo existente y resuelve autónomamente los impedimentos técnicos.
- Una **historia bloqueada no detiene** las demás actividades ejecutables.
- **No trasladar al PO la coordinación rutinaria** entre sesiones.
- La memoria **complementa** al tablero y a GitHub: no sustituye sus registros ni compromete la independencia de Testing (las reflexiones del implementador siguen sin pasarse al QA independiente).

Si la memoria no está disponible, la coordinación degradada se documenta en las issues/PRs correspondientes y no bloquea el trabajo; al recuperarse, se registran las asignaciones vigentes.

## Memoria técnica y reflexiones editoriales (acuerdo del PO, 2026-11-18)

El MCP `store-os-memory` de Codex/ZCode sirve ante todo para **continuidad y aprendizaje técnico**. Como uso secundario, las reflexiones pueden aportar material a una bitácora profesional **personal** del PO en X (Twitter). No es una tarea de marketing, ni un requisito adicional para dar por terminada una issue.

- **Cuándo registrar:** solo si surge una decisión de arquitectura con alternativas reales, un experimento, un error corregido, un incidente con lección transferible, una mejora de calidad/UX o una hipótesis refutada. Evitar notas repetitivas, logros triviales y conclusiones prematuras.
- **Qué registrar:** fecha, proyecto y rol que observó el hecho; contexto/problema, opciones consideradas, decisión y motivo, evidencia verificable (issue/PR/test/commit cuando corresponda), resultado efectivamente observado, incertidumbres y aprendizaje reutilizable. Separar hechos comprobados de expectativas. Puede identificarse como `candidato editorial — pendiente de revisión`, usando texto o etiquetas compatibles con el servidor, sin suponer un esquema o API que no exista.
- **Cómo preservar el trabajo:** usar el `store-os-memory` ya configurado, **si está disponible y autorizado para esos datos**. No presuponer que las instancias de Codex y ZCode apuntan al mismo almacenamiento: verificarlo antes de depender de memoria compartida. Si falla, no bloquear el desarrollo, QA ni release. La memoria no sustituye el contrato de la issue, evidencia de PR, pruebas ni tablero; para asignaciones y responsables, aplica además la sección de [coordinación operativa](#coordinación-operativa-por-memoria-decisión-permanente-del-po-2026-12-08).
- **Independencia del QA:** las reflexiones del implementador acerca de la entrega en revisión **no se pasan como contexto al QA independiente** ni a quienes Testing convoque como apoyo. El QA puede documentar después sus hallazgos propios, manteniendo la distinción entre evidencia y opinión.
- **Seguridad y privacidad:** no introducir en reflexiones destinadas a reutilización editorial secretos, credenciales, tokens, información personal de clientas o terceros, importes o estrategias comerciales privadas, datos productivos, vulnerabilidades no divulgadas, detalles internos del empleador (incluido IBM), clientes o arquitectura no pública. La memoria privada **no implica permiso de publicación**. Cuando un aprendizaje parta de información sensible, abstraerlo hasta un principio general no identificable; si no es posible, no marcarlo como candidato.
- **Selección editorial:** aproximadamente **cada 2–3 días**, y solo cuando haya material relevante, se podrán seleccionar aprendizajes y preparar hasta **tres propuestas** de publicaciones personales en primera persona. Preferir problema → decisión/experimento → resultado verificable → lección. No atribuirse acciones no ejecutadas ni inventar métricas; diferenciar proyectos personales de trabajo profesional. Cualquier referencia a IBM será a alto nivel, a título personal y sujeta a sus políticas aplicables.
- **Control humano:** preparar borradores **no equivale a publicar**. Ningún agente enviará publicaciones, conectará cuentas sociales, expondrá memorias o compartirá contenido externamente sin autorización expresa del PO para el contenido concreto. El PO revisa redacción, exactitud y confidencialidad antes de publicar.

Esta práctica es **no bloqueante y subordinada al flujo operativo**: las reflexiones son breves y no condicionan el handoff, la aprobación ni el release.

Las reflexiones también pueden registrar causas transferibles de estancamiento administrativo o fallas de instrucciones; distinguir evidencia de hipótesis y no guardar datos sensibles. La gobernanza de modelos no se modifica al crear una reflexión o asignar un rol.
