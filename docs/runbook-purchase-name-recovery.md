# Recuperar nombres comerciales de productos

Guía para investigar el reporte de #690 y corregir una ficha sólo cuando exista evidencia independiente del nombre correcto. El defecto reportado no se ha reproducido en el recorrido actual; esta guía no afirma que haya fichas afectadas ni que la clave visible demuestre cuál era su nombre.

## Antes de editar

1. Anota la tienda, el ticket de compra y su fecha aproximada. Anota la versión de la app si aparece en pantalla; no necesitas buscar un SHA. No copies datos personales, importes ni información comercial sensible en un issue o documento público.
2. Abre **Compras** desde **Compras y abastecimiento** (o la pestaña **Compras** en móvil), localiza la compra y revisa el ticket y sus líneas. Anota las líneas que requieren investigación y si cada una está asociada a una ficha de Store OS. Una clave de proveedor, SKU o texto similar a un código es sólo una señal para revisar; por sí sola no identifica el nombre comercial.
3. En **Inventario y catálogo → Productos**, busca la posible ficha por clave y por nombre. Compara la asociación de la línea de compra, la ficha, su historial y una fuente independiente disponible para el negocio (por ejemplo, comprobante legible, etiqueta o catálogo del proveedor). No deduzcas identidad por coincidencia de claves entre proveedores ni sólo por similitud de nombres.
4. Clasifica cada caso como **confirmado**, **posible** o **sin evidencia suficiente**. Conserva la evidencia en el registro privado asociado con el reporte, no en el repositorio ni en documentos públicos. Si pides ayuda, comparte sólo la referencia de la compra y la línea, junto con capturas sin datos personales ni importes. Si no hay una fuente que establezca el nombre, detente: no lo inventes ni reemplaces el nombre por la clave.

## Corregir un caso confirmado

1. En **Productos**, abre la ficha identificada y elige **Editar**. Comprueba que pertenece a la tienda correcta y que la clave, variante y referencias coinciden con la evidencia. Si la ficha está archivada, fusionada o no se puede distinguir con certeza de otra, no la edites hasta confirmar el destino.
2. Cambia sólo **Nombre** al texto confirmado, incluidos acentos y espacios internos. Conserva la misma ficha y sus asociaciones. No crees otra ficha para sustituirla.
3. Antes de guardar, confirma que no cambiaste clave/SKU, color, talla, IDs, categoría, estado de publicación, costo, precio ni existencia. En fichas sin SKU, el editor puede sugerir una clave al cambiar el nombre; si aparece un cambio de clave, cancela y solicita una revisión técnica en vez de guardar.
4. Guarda y vuelve a abrir la ficha. Confirma que se conserva su identidad, clave, variantes, cantidades e historial y que el nombre coincide exactamente con la fuente. Revisa la compra relacionada: el texto capturado de la línea y su vínculo deben seguir presentes; no vuelvas a recibir la compra ni repitas sus cantidades.
5. Si el producto ya estaba publicado, abre el catálogo público de la tienda y comprueba que muestre el nombre corregido. No publiques una ficha que antes no estaba publicada.

## Detener y escalar

- No hay comprobante o fuente independiente del nombre original.
- Más de una ficha puede corresponder a la línea, la clave está compartida entre proveedores o la relación de la compra no está clara.
- El formulario propone cambiar la clave, una variante, el costo, el precio, el inventario o el estado junto con el nombre.
- La ficha está fusionada/archivada, las existencias no coinciden con lo recibido, o la corrección parece requerir cambiar historial o referencias.
- El guardado falla o deja dudas sobre qué valores persistieron.

En esos casos conserva la captura, no repitas la operación y pide a la persona responsable de compras que confirme la identidad y el procedimiento por el canal interno de soporte que ya usa la tienda. Una corrección de nombre no autoriza una reparación masiva, editar registros fuera de la app ni una regularización de inventario.

## Evidencia de cierre por ficha

Conserva en el registro privado asociado con el reporte: referencia de la compra y línea; captura de la ficha antes y después con la tienda y la clave visibles; fuente que acredita el nombre; nombre anterior y corregido; confirmación de que clave, variantes, asociaciones, costos/precios, existencias e historial no cambiaron; resultado al reabrir la ficha y la compra; y quién realizó la revisión. No publiques estas capturas en el repositorio ni en un issue público.

## Alcance y límites

Esta guía da pasos de recuperación para #690. No demuestra la causa del reporte original ni sustituye la validación independiente, Release o el análisis separado de las brechas de cobertura de la historia.
