# Recuperar nombres comerciales de productos

Guía para investigar el reporte de #690 y corregir una ficha sólo cuando exista evidencia independiente del nombre correcto. El defecto reportado no se ha reproducido en el recorrido actual; esta guía no afirma que haya fichas afectadas ni que la clave visible demuestre cuál era su nombre.

## Antes de editar

1. Anota la tienda, el ticket de compra y su fecha aproximada. Conserva la versión o SHA de la app si está disponible. No copies datos personales, importes ni información comercial sensible en un issue o documento público.
2. Abre **Productos → Compras**, localiza la compra y revisa el ticket y sus líneas. Anota las líneas que requieren investigación y si cada una está asociada a una ficha de Store OS. Una clave de proveedor, SKU o texto similar a un código es sólo una señal para revisar; por sí sola no identifica el nombre comercial.
3. En **Productos**, busca la posible ficha por clave y por nombre. Compara la asociación de la línea de compra, la ficha, su historial y una fuente independiente disponible para el negocio (por ejemplo, comprobante legible, etiqueta o catálogo del proveedor). No deduzcas identidad por coincidencia de claves entre proveedores ni sólo por similitud de nombres.
4. Clasifica cada caso como **confirmado**, **posible** o **sin evidencia suficiente**. Registra la evidencia de respaldo fuera del repositorio y comparte únicamente una referencia sanitizada. Si no hay una fuente que establezca el nombre, detente: no lo inventes ni reemplaces el nombre por la clave.

## Corregir un caso confirmado

1. En **Productos**, abre la ficha identificada y elige **Editar**. Comprueba que pertenece a la tienda correcta y que la clave, variante y referencias coinciden con la evidencia. Si la ficha está archivada, fusionada o no se puede distinguir con certeza de otra, no la edites hasta confirmar el destino.
2. Cambia sólo **Nombre** al texto confirmado, incluidos acentos y espacios internos. Conserva la misma ficha y sus asociaciones. No crees otra ficha para sustituirla.
3. Antes de guardar, confirma que no cambiaste clave/SKU, color, talla, IDs, categoría, estado de publicación, costo, precio ni existencia. En fichas sin SKU, el editor puede sugerir una clave al cambiar el nombre; si aparece un cambio de clave, cancela y solicita una revisión técnica en vez de guardar.
4. Guarda y vuelve a abrir la ficha. Confirma que se conserva su identidad, clave, variantes, cantidades e historial y que el nombre coincide exactamente con la fuente. Revisa la compra relacionada: el texto capturado de la línea y su vínculo deben seguir presentes; no vuelvas a recibir la compra ni repitas sus cantidades.
5. Si el producto está publicado, comprueba el resultado público sólo dentro del flujo autorizado y según el estado de publicación que ya tenía. No publiques una ficha como parte de esta corrección.

## Detener y escalar

- No hay comprobante o fuente independiente del nombre original.
- Más de una ficha puede corresponder a la línea, la clave está compartida entre proveedores o la relación de la compra no está clara.
- El formulario propone cambiar la clave, una variante, el costo, el precio, el inventario o el estado junto con el nombre.
- La ficha está fusionada/archivada, existe una recepción duplicada, o la corrección parece requerir cambiar historial o referencias.
- El guardado falla o deja dudas sobre qué valores persistieron.

En esos casos conserva la captura, no repitas la operación y pide que una persona responsable confirme la identidad y el procedimiento. Una corrección de nombre no autoriza una reparación masiva, cambios directos a Firestore ni una regularización de inventario.

## Evidencia de cierre por ficha

Registra de forma privada: referencia de la compra y línea; ID estable de la ficha; fuente que acredita el nombre; nombre anterior y corregido; confirmación de que clave, variantes, asociaciones, costos/precios, existencias e historial no cambiaron; resultado al reabrir la ficha y la compra; y quién realizó la revisión. En seguimiento compartido publica sólo la referencia y el resultado sanitizados.

Esta guía resuelve la recuperación operativa solicitada en #690. No demuestra la causa del reporte original ni sustituye la validación independiente, Release o el análisis separado de las brechas de cobertura de la historia.
