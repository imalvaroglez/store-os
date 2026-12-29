# Guía de diseño del panel

## Product Design

Decisión PO del 16 de diciembre de 2026 · [épica #525](https://github.com/imalvaroglez/store-os/issues/525). Antes de rediseñar una pantalla o introducir un patrón, Development prepara un prototipo visual con datos sintéticos, navegación cuando haya recorrido, tamaños móvil y escritorio y estados representativos. Las historias relacionadas enlazan la misma composición versionada de pantalla, detalles y retorno. Quien integra mantiene la referencia común al cambiar el montaje. Para un ajuste menor basta el patrón vigente y la inspección enfocada en contexto. Sin nuevo visto bueno del PO salvo encargo expreso.

Bloquea la entrega si al ejecutar la tarea se observa cualquiera de estos efectos en la superficie completa, aun fuera del diff cuando la interacción de cambios lo provoca.

- **Jerarquía.** La operadora no distingue dato principal, alcance, incertidumbre o siguiente acción. Un estado ordinario parece una incidencia.
- **Coherencia.** Acciones o detalles equivalentes cambian de significado, signo, posición o tratamiento sin causa operativa.
- **Legibilidad.** Se pierden etiquetas, cifras, foco, contraste o controles. Una gráfica oculta datos, representa cero con longitud positiva o depende solo del color.
- **Densidad.** Repeticiones, tarjetas o texto desplazan datos necesarios o fuerzan pasos evitables. Compactar oculta evidencia o reduce objetivos táctiles.
- **Espacio.** Huecos, columnas descompensadas, recortes o desplazamiento evitable dificultan comparar o actuar. Comprobar contenido desigual y listas largas.

En el registro existente enlazar capturas completas reproducibles por SHA, tamaño, tema y estado, con detalle abierto y retorno cuando aplique. Comparar antes y después en cambios relevantes, incluyendo claro y oscuro, caso normal y excepción. Para cambios menores basta la vista afectada en contexto y variantes de riesgo. Evidencia visual aplicable ausente deja la comprobación pendiente. Una prueba de clases o DOM no demuestra el resultado visible.

## Carga operativa y estados de atención

La UI separa preparación normal de una incidencia que requiere intervención. Un aviso explica la condición observada, su impacto concreto y la acción disponible; no vuelve a solicitar pasos concluidos ni presenta datos faltantes ordinarios como fallas. Mantén visible la incertidumbre financiera que afecte el cierre, la conciliación o el reparto. No agregues formularios o comprobaciones manuales sin necesidad operativa demostrada; automatiza la complejidad en Store OS y conserva contexto al resolver una excepción.

Cómo se compone una vista del panel de Store OS. La referencia viva es la
vista **Pedidos**: si una pantalla nueva no se ve como su familia, está mal.
Esta guía existe porque llegaron a convivir dos anchos de contenido y bloques
pegados — eso no vuelve a suceder (el gate del design system lo impide).

## Principio rector

**El área principal es el recurso.** Las vistas de información fluyen a ancho
completo del área principal; el espacio libre se usa en lo que se debe usar
(datos, acciones), nunca en relleno ni en columnas vacías. Las únicas
excepciones son los **formularios**, que se auto-limitan a `max-w-5xl`
centrado porque una forma de captura de 1500px es hostil de leer y llenar.

Decisión del dueño (2026-09-01): Pedidos fija el estándar de espaciado; la
máxima es aprovechar el espacio disponible.

## Estándar UX: fricción operativa mínima

Una vista es exitosa cuando la persona dueña o colaboradora **completa su tarea con el menor esfuerzo posible**, sin perder control sobre dinero, inventario, permisos o decisiones. No digitalices pasos innecesarios.

Antes de cambiar un recorrido, define caso habitual y excepciones, qué información ya conoce StoreOS y cuántas interacciones requiere completar la tarea: **taps/clics, scrolls, cambios de foco, recapturas, retrocesos y confirmaciones**. Compara antes/después con fixtures representativos cuando sea viable; nunca conviertas números imaginados en mediciones. Un paso eliminado que causa errores no es una mejora.

- **Frecuencia primero:** prioriza el trabajo repetitivo (compras, artículos, pedidos, cobros, entregas). Acción principal accesible; excepción con detalle cuando se necesite.
- **Captura mínima:** reutiliza datos, recuerda decisiones confirmadas, facilita revisión/edición por lote y no obliga a copiar información entre pantallas.
- **Colecciones navegables (mandato del PO, 2026-11-09):** una vista que maneja conjuntos significativos de registros ofrece desde el inicio búsqueda, filtros relevantes, ordenamiento, estados, selección múltiple o visualización progresiva — nunca una lista interminable sin controles. Prueba con tienda nueva, pocos productos y cientos de registros.
- **Selección masiva revisable:** cuando la acción aplica a muchos registros, existe una selección contextual («seleccionar todo (N con cambios)») y forma de limpiarla; la aplicación sigue siendo explícita, por lotes, y reporta lo omitido (p. ej. bajo costo). El paso siguiente conserva el contexto de donde viene la persona (categoría, filtro) sin re-búsquedas.
- **Automatismos seguros:** no confundir sugerencia con confirmación. Para dinero, stock, autorizaciones y asignaciones ambiguas, muestra qué ocurrirá y exige confirmación cuando corresponda. Menos interacciones nunca elimina una autorización necesaria.
- **Dispositivos y accesibilidad:** prueba tarea real en ~390px y ~1280px, con tacto/teclado, feedback claro y sin scroll horizontal; respeta los mínimos del design system.
- **Densidad útil (mandato del PO, 2026-11-10):** aprovecha el espacio sin saturar; compacto no significa pequeño. Alinea datos relacionados y controles frecuentes; evita tarjetas, avisos, etiquetas y separadores redundantes; muestra la información necesaria sin clics extra y oculta lo que dejó de aplicar. Recompón en móvil sin letra diminuta, objetivos táctiles chicos, recortes, solapamientos ni scroll horizontal. En Testing revisa espacio desperdiciado, redundancias, datos alineables y legibilidad/accesibilidad. Evalúa pocos y muchos registros, nombres largos y estados excepcionales; no impongas medidas mágicas.
- **Misión de operadora en Testing:** la sesión independiente ejecuta el objetivo de negocio de principio a fin, con datos sintéticos y volumen representativo. Registra lo observado según [LOOPS.md](../LOOPS.md#testing-independiente), incluida la fricción evitable que bloquee el flujo principal. En un cambio sin interfaz, evalúa el impacto indirecto o justifica que UX no aplica.

Ejemplo: en compras, conservar el código original del proveedor, reconocer productos ya vinculados, evitar búsquedas duplicadas y corregir varias líneas sin cambiar de pantalla, pero no inferir precios ambiguos. En cobros, presentar importe exacto y acción clara es más importante que eliminar una confirmación protectora.

## Referencias concretas de composición

### Composición financiera canónica · Sankey

Ratificación del PO del 16 de diciembre de 2026, [#525](https://github.com/imalvaroglez/store-os/issues/525) y [#880](https://github.com/imalvaroglez/store-os/issues/880). Esta es la referencia de las pantallas financieras. Una desviación significativa bloquea la entrega. Comparar con la composición aprobada en [escritorio](design/financial/desktop.png), [móvil](design/financial/mobile.png), [Lujo](design/financial/luxury.png) y [periodo incompleto](design/financial/incomplete.png). Las imágenes son del prototipo sintético ratificado.

- **Jerarquía.** Mantén navegación, periodo, estado y versión visibles. El resultado lleva la cifra dominante en tipografía display. En escritorio la lectura avanza de izquierda a derecha, con costos y gastos debajo. En móvil usa dos bifurcaciones de arriba abajo, sin encoger la versión horizontal. Preparación y cobros ocupan columnas independientes que se apilan cuando falta espacio. La edición del cotejo dispone de todo el ancho.
- **Contrato.** Usa [FinancialFlow](../src/design-system/FinancialFlow.tsx) desde el barrel para relaciones aditivas verificadas. Ventas se dividen en costo y margen. El margen se divide en gasto y resultado. Todos los anchos comparten escala lineal sobre centavos originales. Los porcentajes sobre ventas redondean al punto básico más cercano, con mitades hacia arriba, solo al presentar. Cero tiene grosor cero. El origen procede de los canales acreditados del mismo periodo y versión. Nunca reconstruyas un sello con fuentes actuales. Cobros, anticipos y reparto permanecen separados.
- **Significado.** Una banda lisa distingue el resultado y las tramas opuestas distinguen las deducciones. Usa los tokens de margen, costo y gasto del tema. En Lujo se reserva el oro para el resultado, con salvia, cobre y rosa para los otros conceptos. Conserva etiquetas completas, signos e importes tabulares aun sin color.
- **Excepciones.** Antes de dibujar exige cobertura y fuentes completas además de la conservación aritmética. Para pérdida, importes negativos incompatibles, falta de evidencia, errores o base nula usa importes firmados y estados explícitos. No presentes un subtotal parcial como definitivo. Conserva acceso a la evidencia y el impedimento accionable sin cambiar permisos.
- **Interacción.** Cada concepto con evidencia navegable abre su hoja mediante teclado o toque. Mantén concepto, periodo, búsqueda, filtros aplicables, referencias originales, lista desplazable y pie estable. Distingue subtotal filtrado, suma parcial y total. Restituye foco y periodo al volver. Verifica 320, 390 y 1280 px en claro y oscuro, con la navegación real, detalles y excepciones, también en el lote integrado.


Usa estos casos como patrones reutilizables al modificar modales y flujos financieros; no sustituyen los criterios de aceptación de sus historias.

### Pedidos entregados sin fecha — #629

- Ajusta el modal a su contenido. En el estado vacío, mantén la explicación breve y oculta búsqueda o filtros que no ayuden. Cuando hay registros, aprovecha el espacio para mostrarlos en vez de dejar un panel grande vacío.
- Coloca la explicación general opcional en ayuda contextual junto al cierre. Mantén visibles los riesgos y errores necesarios para operar.
- Conserva una composición estable en estados vacío, carga, lista y error; abrir la ayuda no debe mover el cierre ni la lista.

### Conciliación de cobros — #631

- Alinea medio de pago, importe registrado, importe observado y diferencia para que puedan compararse de un vistazo.
- Reserva un lugar estable para el estado para que sus cambios no desplacen campos ni acciones. Muestra formularios secundarios solo cuando se necesiten.
- Permite elegir un reparto u otro registro con texto comprensible, en vez de pedir un identificador técnico que Store OS ya conoce.
- Conserva permisos, confirmaciones y trazabilidad financiera. Si cambia el origen, invalida solo la conciliación afectada que quedó desactualizada; la compacidad nunca oculta ni altera una diferencia.

## Anchura

- `Screen` (design system) es el único dueño del ancho: `p-4 md:p-8`, sin
  `max-w`. Una sola anchura para todas las vistas — no existe el prop `wide`.
- Formularios: la pantalla envuelve SU contenido en `mx-auto max-w-5xl`
  (ver `OrderEditorScreen`). `Sheet`/`Dialog` ya se auto-limitan.
- **Prohibido** `max-w-3xl` / `max-w-6xl` en `src/features/**` — el gate del
  design system (`npm run test`) falla si regresan.
- La tienda pública (`OliviaStorefront`, `PublicCatalogScreen`) es otra
  superficie (clienta final) con anchos propios intencionales: fuera de esta
  regla y fuera del gate de anchura.

## Ritmo vertical (la gramática de Pedidos)

| Situación | Regla |
|---|---|
| Título de pantalla | `ScreenHeader` — ya trae `mb-5` + `rule` |
| Bloque → bloque | `mb-5` (filtros, buscador, KPIs, secciones) |
| Dentro de un grid de tarjetas | `gap-4` |
| Título de sección (h2 serif) | `mb-2` + `rule mb-5` debajo |
| Sin márgenes ad-hoc | si necesitas otra cifra, probablemente el bloque sobra o falta |

## Reglas de composición (medibles, no tablas)

Las columnas no se copian a mano: las primitivas dueñas de cada situación ya
las llevan. Reglas por situación:

- **Tarjetas de entidad** → `EntityCard` (`src/design-system/EntityCard.tsx`).
  El panel tiene exactamente DOS anatomías de tarjeta (ver «Tarjetas de
  entidad» abajo); construir cualquiera de las dos con divs/flex a mano en
  `src/features/**` es una violación de gramática.
- **Filtros de lista** → `FilterBar` (`src/design-system/FilterBar.tsx`).
  Chips KPI: `grid grid-cols-2 gap-3 mb-5`; en `sm:` las columnas se adaptan
  al número de opciones (1→1, 2→2, 3→3, 4→4, 5 o más→5, la fila canónica de
  Pedidos). Controles: `grid gap-3 mb-5` con `sm:grid-cols-3` (3+) o
  `sm:grid-cols-2` (2); el search es `type="search"` con `autoComplete="off"`.
  Acciones de la pantalla (Por surtir, Más filtros, Limpiar): slot `actions`,
  fila `flex flex-wrap items-center gap-2 mb-5` bajo los controles. La
  pantalla describe dimensiones y estado; la barra pone la maquetación.
- **Listas y grids contenedores**: la lista envuelve las tarjetas en
  `grid grid-cols-1 gap-4`; las tarjetas ricas (Pedidos, Inicio) fluyen a
  `xl:grid-cols-2 2xl:grid-cols-3`, las de producto a
  `sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4`. La intención medible: las
  tarjetas ocupan el ancho disponible sin volverse absurdamente anchas —
  ninguna tarjeta de entidad supera ~1/2 del ancho útil en escritorio.
- **Formulario** → `mx-auto max-w-5xl`; pares de campos relacionados →
  `FormRow` (#971): una columna en móvil, 2–3 en escritorio, orden de DOM y
  tab intacto.

### FormRow — #971

Los formularios no apilan todo en una sola columna en escritorio: los campos
relacionados (nombre + teléfono, tipo + Instagram, fecha + hora) van en filas
compartidas con `FormRow`, que conserva el orden de DOM y de tab. Los campos
largos (descripciones, URLs, imágenes, notas) quedan a ancho completo. La barra
de acciones de un documento largo (Pedido) es persistente en escritorio
(`md:sticky`) para que el resumen de dinero — Piezas, Total, Saldo — esté
siempre visible mientras se trabaja.

## Tarjetas de entidad — #979

Una sola gramática, dos anatomías, ninguna hecha a mano fuera de la primitiva:

- **`document`** (referencias: Pedidos, Catálogo, Gastos) — identidad arriba
  (título truncado + subtítulo; `image` opcional junto a la identidad; menú
  esquina ⋯ y badges apilados a la derecha), fila meta `xs soft` con wrap,
  grupos de dinero en grid (`columns`: `"3"`, `"2"`, `"2 md:4"`, `"2 md:3"`;
  `gap-3` siempre), notas en prosa, bloque de contenido especializado que
  posee su propia superficie (Preparación, el ± de inventario), banderas
  inline (`flex flex-wrap gap-2`), fila de acciones (`mt-3 flex flex-wrap
  gap-2`), banda primaria de ancho completo (verbo + cobro) y remate
  posterior. Orden canónico: identidad → meta → dinero → notas → contenido →
  banderas → acciones → banda primaria → remate. En `document` la primitiva
  es dueña del `stopPropagation` del menú esquina y de la fila de acciones:
  una tarjeta con `onOpen` nunca abre por su menú ni por sus acciones.
- **`profile`** (referencia: Clientes; Compras como segundo consumidor) —
  identidad a la izquierda (título, subtítulo, meta como fragmento), dinero
  apilado y alineado a la derecha (`text-right space-y-1`), acciones de menú ⋯
  protegidas: la primitiva es dueña del `stopPropagation`, la pantalla nunca lo
  repite. En Compras el Badge de estado vive en la columna de identidad (meta),
  nunca en la pila de dinero — el e2e lo localiza vía el padre del heading.
- **Regla anti-maquetación**: toda tarjeta de entidad nueva o refactorizada
  renderiza vía `EntityCard`; un `flex justify-between` de cabecera o un grid
  de dinero escrito a mano en features es bug de gramática, no estilo.
- **Doble activación**: el patrón `keyboardActionLabel` de `Card` es el único
  camino de teclado; con sr-only presente, el keydown del contenedor queda
  apagado. `EntityCard` lo hereda — `onOpen` siempre va acompañado de su
  etiqueta de teclado.
- **Dinero**: las cifras usan `StatRow` dentro de las primitivas; en
  `document` cada celda del grid envuelve su contenido en `div.min-w-0` para
  que el truncate funcione dentro de la columna; un dato derivado que explica
  a UNA cifra va en el `footnote` de esa fila (dentro de la celda), nunca como
  fila propia.

## Densidad con propósito

Una tarjeta ancha gana su ancho con contenido que importa — no con vacío:

- Cada fila de pedido/inicio lleva dinero a la vista (`Total`, `Saldo`).
- Los botones de acción (verbo de avance, `Cobrar`) van al borde derecho,
  alineados al mismo eje en toda la vista.
- Un dato que no cambia la decisión de la dueña no va en la tarjeta.
- La acción primaria de cada pantalla vive en el `ScreenHeader` (`+ Nuevo`,
  `+ Agregar`) — nunca un botón gigante full-width perdiendo una fila.

## Acciones, ayuda y movimiento

- **Acciones equivalentes:** usa la misma variante y altura del sistema de diseño. Si aparecen en columnas vecinas, alínea ambas en un eje común y haz que el contenido de cada columna fluya de manera independiente. Usa el contraste de color cuando comunique una prioridad real o una acción destructiva. En móvil, cada acción puede ir junto a su contenido con el mismo tratamiento visual.
- **Etiquetas y ayuda:** empieza por una etiqueta que explique qué hará el botón. Si una aclaración aporta valor adicional, usa `HelpTip` (`src/design-system/HelpTip.tsx`), la ayuda contextual de solo texto del sistema de diseño: disparador propio de 40px junto al control, apertura con puntero tras una pausa breve y con foco de teclado, cierre con Esc conservando el foco, y panel absoluto que no desplaza campos ni botones. El globo decide su colocación contra el contenedor que lo recorta (el panel con desplazamiento de la hoja o diálogo, no la ventana): si abajo no cabe, se voltea hacia arriba y re-decide al hacer scroll, de modo que el texto queda completo dentro del área visible. En móvil, tocar el disparador muestra la aclaración sin ejecutar la acción. La tarea debe poder completarse por toque con la etiqueta visible. Los requisitos, riesgos, errores y pasos indispensables se muestran en el flujo.
- **Respuesta y transiciones:** usa los tokens de movimiento del tema para dar respuesta breve a un toque o clic y para abrir, cerrar o cambiar estados con continuidad visual. Conserva la posición y el tamaño del control cuando cambia su etiqueta. Respeta la preferencia de movimiento reducido y permite continuar de inmediato. Confirma el éxito cuando la operación realmente termina.
- **Revisión UX:** comprueba en el flujo real la alineación y jerarquía de las acciones, el acceso con cursor, teclado y toque, y el feedback con y sin movimiento reducido cuando aplique. Incluye un caso en que una columna tiene más contenido. Usa la evidencia del PR y la misión de operadora existentes.

Ejemplo en «Detalle para compartir»: «Copiar detalle» e «Imprimir / Guardar PDF» son dos opciones de la misma tarea. En escritorio, sus botones comparten variante, altura y eje. Una aclaración opcional de impresión va en `HelpTip` junto al botón — su primer uso (#530). Al terminar de copiar, el botón puede mostrar «Copiado» brevemente y conservar su tamaño.

## Identidad y tokens

- Jerarquía: `serif-display` para títulos y cifras de fondo, grotesk para UI.
- Color SIEMPRE por tokens (`text-ink`, `bg-surface`, `text-danger`,
  `terracotta` para énfasis). Un color hardcodeado es un bug.
- Fondos crema + tarjetas `bg-paper`/`bg-surface` con radio y sombra del
  sistema; la separación la lleva el espaciado, no los bordes.
- Mobile-first: tap targets ≥ 40px (`min-h-10`), inputs ≥ 16px (`text-base`),
  sin scroll horizontal (el e2e lo aserta a 390px).

## Aplicación

- Nueva vista ⇒ copia la gramática de su familia más cercana (Pedidos para
  listas, Catálogo para grids de entidad, OrderEditor para formularios).
- `npm run test` corre el gate: elementos crudos (`<button>`/`<select>`/
  `<input>` en features/app), imports fuera del barrel, y anchos legacy
  (`max-w-3xl`/`max-w-6xl`) — todo falla la suite.
