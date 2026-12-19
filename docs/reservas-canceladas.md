# Reservas canceladas · #859 · #883 · #886

## Desde Pedidos

Desde la versión 1.38.1 (#883), **cancelar un pedido devuelve automáticamente al disponible las piezas no entregadas**, aunque el reembolso siga pendiente: el dinero y la mercancía son eventos distintos. Con 8 disponibles y 1 comprometida, la cancelación deja 9 disponibles y 0 comprometidas; las físicas no cambian salvo por esa devolución.

### Confirmación de entregas al cancelar (#886)

Al cancelar un pedido que tiene piezas pendientes o entregas registradas, la app pregunta **«¿Qué piezas sí se entregaron a la clienta?»**. El default es **cero por renglón**: asume que ninguna se entregó y lo registra. La ruta habitual — nada entregado — es **una sola confirmación para todo el pedido** («Ninguna pieza entregada — Confirmar cancelación»); sin selección por pieza.

- **Entrega parcial o total:** captura las cantidades exactas por producto, color y talla. Lo confirmado queda como evidencia de entrega (una sola vez: esas piezas no vuelven al disponible) y solo el resto se libera. La vista previa muestra qué regresa al disponible y qué queda entregado; el dinero del pedido no cambia y no se crea ninguna devolución automática.
- **Entregas ya registradas:** se muestran como evidencia previa, nunca preseleccionadas como verdad. Si tu confirmación coincide con el registro, todo fluye en un paso; **si difiere** (hacia arriba o hacia abajo), la app exige un segundo paso explícito: «Confirmar discrepancia y cancelar».
- **Confirmas menos de lo registrado:** la evidencia registrada se conserva intacta y la diferencia queda como excepción visible en el pedido («Entrega por reconciliar»); esas piezas siguen consumidas hasta que una corrección vinculada autorizada las concilie. Nunca se reescribe una entrega registrada en silencio.
- La confirmación queda registrada en el pedido (quién, cuándo, qué confirmó, contra qué registro). Un pedido sin piezas pendientes ni entregas se cancela como siempre, sin preguntar; los pedidos con apartado monetario liberan sus piezas pendientes por el mismo camino de siempre (#883) después de tu confirmación.

Los pedidos cancelados ANTES de esa versión pueden seguir reteniendo piezas. Para liberarlos, en la tienda correcta abre **Pedidos → Cancelados → Cobros** del folio. Ya no es necesario registrar primero la devolución total: la dueña puede elegir **Revisar piezas** en cualquier momento.

**Confirmar y liberar devuelve únicamente las piezas pendientes** — las entregas registradas nunca se modifican. Si el historial muestra una entrega que físicamente no sucedió, no la liberes aquí: repórtala; su recuperación se hace en una operación aparte, autorizada y trazada.

Compara las cantidades y la variante con las piezas que permanecen en tienda sin entregar. Si alguien ya ajustó el inventario por esas piezas, si hubo una devolución física o si la cuenta no coincide, detente. No registres otra entrada. **Confirmar y liberar** devuelve al disponible únicamente lo pendiente. Con 8 disponibles y una pieza apartada, el resultado es 9 disponibles y 0 comprometidas. Las 9 físicas no cambian.

Al volver a abrir Cobros queda la fecha de liberación. Ante una interrupción, vuelve al mismo folio y comprueba el resultado antes de reintentar. Si aparece un fallo de catálogo, verifica la publicación del producto por separado. No repitas un ajuste de inventario.

## Diagnóstico privado e históricos

El mismo recorrido sirve para reservas anteriores con evidencia suficiente. No hay barrido ni migración. Para una excepción se necesita autorización específica antes de consultar datos productivos. Mantén identificadores y evidencia comercial en el ámbito privado autorizado.

1. Vincula tienda y pedido por ID. Verifica cancelación, revisión, testigo, ausencia de conversión y de resolución previa. Contrasta el acumulado con los recibos y el último ajuste negativo por ID. Un saldo cero aislado no prueba devolución ni presencia física.
2. Por producto, color y talla exactos, resta las entregas documentadas de las cantidades originales. Contrasta el disponible canónico con el conteo, compromisos de otros pedidos y ajustes previos. El stock sin seguimiento, una dimensión desaparecida o una incidencia requieren conciliación individual. No extrapoles de nombres o importes.
3. Una liberación válida conserva el testigo y agrega al pedido reservationRelease con responsable, fecha, motivo, revisión anterior, recibo y diferencias por dimensión. Relee pedido y existencias. La proyección pública solo cambia según el umbral vigente y se actualiza después del commit. Si hay discrepancia, conserva la evidencia y solicita una corrección vinculada con autorización específica.
4. Para cancelaciones desde #886, el pedido lleva `cancelDeliveryConfirmations`: la confirmación de entregas del momento de cancelar (confirmado, registrado y pendiente por dimensión, con responsable y fecha). El campo es evidencia append-only protegida por las reglas de Firestore (qa-20261217-01 B1): ninguna escritura directa de cliente puede fabricarlo en la creación, reescribirlo, borrarlo ni atribuir un registro a otra persona — solo el guardado de cancelación agrega exactamente un registro firmado. Un registro con discrepancia reconocida NO libera ni corrige nada por sí mismo — la diferencia confirmada/registrada permanece consumida con su excepción visible y solo una corrección vinculada autorizada la concilia. La ausencia del registro en pedidos cancelados antes de esa versión no prueba nada por sí sola: aplica el mismo contraste por dimensión de los puntos anteriores.
