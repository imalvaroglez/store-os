# Reservas canceladas · #859

## Desde Pedidos

En la tienda correcta, abre **Pedidos → Cancelados → Cobros** del folio que aparece en Comprometido. Devolver dinero y liberar mercancía son acciones independientes. Si sigue pendiente el reembolso, conserva el apartado. Tras registrar la devolución total, la dueña puede elegir **Revisar reserva**.

Compara las cantidades y la variante con las piezas que permanecen en tienda sin entregar. Si alguien ya ajustó el inventario por esas piezas, si hubo una devolución física o si la cuenta no coincide, detente. No registres otra entrada. **Confirmar y liberar** devuelve al disponible únicamente lo pendiente. Con 8 disponibles y una pieza apartada, el resultado es 9 disponibles y 0 comprometidas. Las 9 físicas no cambian.

Al volver a abrir Cobros queda la fecha de liberación. Ante una interrupción, vuelve al mismo folio y comprueba el resultado antes de reintentar. Si aparece un fallo de catálogo, verifica la publicación del producto por separado. No repitas un ajuste de inventario.

## Diagnóstico privado e históricos

El mismo recorrido sirve para reservas anteriores con evidencia suficiente. No hay barrido ni migración. Para una excepción se necesita autorización específica antes de consultar datos productivos. Mantén identificadores y evidencia comercial en el ámbito privado autorizado.

1. Vincula tienda y pedido por ID. Verifica cancelación, revisión, testigo, ausencia de conversión y de resolución previa. Contrasta el acumulado con los recibos y el último ajuste negativo por ID. Un saldo cero aislado no prueba devolución ni presencia física.
2. Por producto, color y talla exactos, resta las entregas documentadas de las cantidades originales. Contrasta el disponible canónico con el conteo, compromisos de otros pedidos y ajustes previos. El stock sin seguimiento, una dimensión desaparecida o una incidencia requieren conciliación individual. No extrapoles de nombres o importes.
3. Una liberación válida conserva el testigo y agrega al pedido reservationRelease con responsable, fecha, motivo, revisión anterior, recibo y diferencias por dimensión. Relee pedido y existencias. La proyección pública solo cambia según el umbral vigente y se actualiza después del commit. Si hay discrepancia, conserva la evidencia y solicita una corrección vinculada con autorización específica.
