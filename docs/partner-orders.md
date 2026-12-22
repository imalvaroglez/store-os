# Pedidos de partner · #923

## Transición de la operación

1. Acordar con la operadora la fecha de cambio y el porcentaje. Revisar en el punto anterior las piezas, los exhibidores, los cortes, los cobros, los saldos y los ajustes pendientes. Conciliar cada pendiente en su origen y conservar su historial.
2. En Clientes, buscar primero la ficha para evitar duplicados. Elegir **Partner**, capturar la comisión sugerida y guardar. El nivel de precio se elige por separado.
3. Desde la fecha acordada capturar las ventas nuevas sólo en **Ventas → Pedidos**. Seleccionar al cliente, revisar el porcentaje de ese pedido y confirmar. Preparar y entregar como cualquier otro pedido. En **Cobros** registrar sólo los importes realmente recibidos, con su fecha y medio. La comisión ya se descontó del importe por cobrar.
4. Conservar el punto mientras haya pendientes. La operadora confirma su desactivación sólo cuando lo permitan las condiciones de #670. No volver a capturar las ventas del punto como pedidos. No hay migración automática.

### Mensaje para compartir después de la publicación

> Ya puedes registrar las ventas nuevas del intermediario en Ventas → Pedidos. En Clientes elige Partner y guarda el porcentaje acordado. En cada pedido podrás revisarlo antes de confirmar. Si vendes $100 con 20% de comisión, te aparecen $80 por cobrar. Si recibes $30, registra sólo esos $30 y quedarán $50. Puedes filtrar por Partner y por cliente. Conserva el punto anterior hasta conciliar las piezas, exhibidores, cobros y ajustes pendientes.

## Contrato financiero y consumidores

| Superficie | Antes | Con acuerdo Partner |
| --- | --- | --- |
| Clientes y precios | Regular o Emprendedora, precio independiente | La sugerencia se usa al elegir el cliente. Cambiarla o reclasificarlo conserva los acuerdos anteriores. Sin membresía, tarifa ni beneficios automáticos. |
| Pedido y persistencia | Líneas congeladas y dinero del documento | Se conserva el bruto elegible, la tasa en millonésimas de punto porcentual y los centavos de comisión. Los importes de terceros, cuando existen, se separan de la base. La ausencia del acuerdo conserva la semántica anterior. |
| Totales, cliente, Inicio, filtros y cuotas | Las líneas definen la deuda inicial | El bruto sigue visible. La deuda parte del neto. El saldo descuenta recibos y crédito aplicado. Las cotizaciones Partner quedan fuera de cobranza y compensación. |
| Cobros, crédito y reembolsos | Recibos, ajustes firmados y libro de crédito | Los pagos y las aplicaciones concurrentes se validan con el neto vigente. Sólo el excedente real puede respaldar crédito. En cancelación rigen permisos y límites sobre dinero recibido, con sus compromisos. |
| Almacén, preparación y entrega | Reservas y evidencia por pedido | Se conservan las transacciones de stock. La deuda de entrega y los abonos usan el neto. No se admite conversión a surtido ni generación de cortes. |
| Ticket y resultado | Total de líneas, costo histórico y gastos | El ticket muestra comisión, neto y dinero real, sin costos ni margen. La rentabilidad interna resta la comisión una vez. Una línea sin costo impide presentar una ganancia definitiva. |
| Cierre, conciliación y autorización | Política vigente por tienda y periodo | Bajo liquidación total, el cruce del neto por evidencia fechada reconoce venta bruta, costo y un gasto de comisión con referencia al pedido. Sólo los recibos alimentan caja. La huella del cierre incluye ese desglose. Se mantienen los cierres sellados y sus compuertas. |

La aritmética común vive en `functions/src/creditMath.mjs` y reutiliza la función pura de #599. Por ejemplo, 25 centavos por 58% son 14.5 centavos, que se redondean una vez a 15. La tasa admite de 0 a 100 con hasta seis decimales. Para una pieza de $100 con costo de $50, al 20% quedan $80 por cobrar, utilidad bruta de $50 y resultado de $30 antes de otros gastos. Al 25% en un nuevo pedido quedan $75 por cobrar y $25 de resultado.

Las reglas comprueban tienda, cliente al crear o reasignar, rango, aritmética del acuerdo, inmutabilidad y separación de evidencia. Firestore Rules no puede sumar listas de longitud arbitraria. La aplicación y las operaciones de crédito del servidor vuelven a calcular el acuerdo contra las líneas y rechazan discrepancias. El alta o cambio de cliente del pedido consulta como dependencia de reglas el documento de ese cliente. No se crean servicios, tareas ni escuchas adicionales.

## Excepciones pendientes de decisión del PO

- **Precio, comisión, piezas, cliente y devoluciones tras confirmar.** Las vías de edición y posventa que cambiarían el acuerdo quedan bloqueadas. La cancelación y el reembolso documentado de dinero recibido siguen disponibles. Se propone una corrección vinculada con motivo, responsable, fechas y diferencias entre ambos acuerdos. Para una devolución parcial, recalcular sobre las piezas conservadas con la tasa original y ajustar sólo la diferencia de comisión. Reconciliar crédito, dinero e inventario antes de apuntar el efecto en un periodo abierto.
- **Neto cero sin cruce de cobros.** El pedido no debe dinero. Si se entregó y no hay una fecha de liquidación demostrable, la proyección queda incompleta. Se propone reconocer con la última entrega comprobada. Mientras se decide, no se genera un recibo de cero ni una fecha ficticia.
- **Base anterior por entregas parciales en periodos distintos.** La parte sin asignación de comisión queda pendiente. Se propone distribuir por bruto acumulado, con el remanente exacto en la entrega final. Esta excepción no modifica el reconocimiento por liquidación total.
