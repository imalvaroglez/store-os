import { pendingQueues } from "./closeQueues";
import { closeStatus, snapshotFingerprint } from "./closeAuthorization";
import { migrateOrder, orderTotals, validateThirdPartyCollections } from "./orders";
import { describe, expect, it } from "vitest";
import { cdmxMonthKey, cdmxToday, monthKeyOf, monthlyClose, type CloseInputs } from "./monthlyClose";
import type { LooseExpense, Order, OrderIncident, OrderPayment, PointOperation } from "../types";

// #129 (etapa lista): vista previa de cierre mensual — solo lectura.
// Ventas/costos reconocidos por ENTREGAS verificables (#333), cobros por su
// fecha real, gastos una sola vez; todo por mes calendario CDMX en centavos.

const order = (overrides: Partial<Order> & { id: string }): Order => ({
  storeId: "s1",
  customerId: "c1",
  items: [],
  deposit: 0,
  orderStatus: "asked",
  paymentStatus: "unpaid",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  ...overrides,
});

const payment = (id: string, amount: number, date?: string): OrderPayment => ({
  id,
  orderId: "o1",
  storeId: "s1",
  method: "cash",
  kind: "payment",
  amount,
  ...(date ? { date } : {}),
  createdAt: `${date ?? "2026-11-01"}T10:00:00.000Z`,
  createdBy: "u1",
});

const inputs = (overrides: Partial<CloseInputs> = {}): CloseInputs => ({
  storeId: "s1",
  month: { year: 2026, month: 12 },
  orders: [],
  paymentsByOrder: {},
  expenses: [],
  ...overrides,
});

describe("cdmxMonthKey / monthKeyOf (#129)", () => {
  it("un timestamp cerca del cambio de mes se resuelve en la zona CDMX", () => {
    // 2026-12-01 05:00 UTC = 2026-11-30 23:00 en CDMX (UTC-6): mes de NOVIEMBRE.
    expect(cdmxMonthKey("2026-12-01T05:00:00.000Z")).toBe("2026-11");
    // 2026-12-01 07:00 UTC = 2026-12-01 01:00 CDMX: DICIEMBRE.
    expect(cdmxMonthKey("2026-12-01T07:00:00.000Z")).toBe("2026-12");
  });

  it("monthKeyOf formatea el mes consultado", () => {
    expect(monthKeyOf({ year: 2026, month: 12 })).toBe("2026-12");
    expect(monthKeyOf({ year: 2027, month: 1 })).toBe("2027-01");
  });
});

describe("monthlyClose (#129 etapa lista)", () => {
  it("#568: una entrega convertida a punto no vuelve a sumar venta ni costo del pedido", () => {
    const converted = order({
      id: "o-converted",
      orderStatus: "delivered",
      convertedToPointId: "s1__mostrador",
      items: [{ lineId: "l1", productId: "p1", productName: "Reloj", quantity: 2, unitPrice: 1400, subtotal: 2800, cost: 900 }],
      deliveries: [{
        id: "d-converted", orderId: "o-converted", storeId: "s1", deliveredAt: "2026-10-14",
        recordedAt: "2026-10-14T12:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 2 }],
      }],
    });
    const close = monthlyClose(inputs({ month: { year: 2026, month: 10 }, orders: [converted] }));
    expect(close.salesCents).toBe(0);
    expect(close.costCents).toBe(0);
    expect(close.details.sales).toEqual([]);
    expect(close.details.costs).toEqual([]);
    expect(close.coverage.deliveredWithoutDate).toEqual([]);
  });

  it("#568: un pedido legado convertido sin fecha no bloquea cobertura ni vuelve a sumar cobros o posventa", () => {
    const converted = order({
      id: "o-converted-legacy",
      orderStatus: "delivered",
      convertedToPointId: "s1__mostrador",
      items: [{ lineId: "l1", productId: "p1", productName: "Reloj", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
      incidents: [{
        id: "i1", productId: "p1", productName: "Reloj", quantity: 1,
        originalUnitPriceCents: 50000,
        resolution: { kind: "refund", destination: "refund_pending", saleAdjustmentUnitCents: 50000, refundOwedCents: 50000 },
        events: [{ id: "e1", kind: "confirmed", at: "2026-11-20T12:00:00.000Z", by: "u1", detail: { refundExecutedCents: 50000 } }],
      } as unknown as NonNullable<Order["incidents"]>[number]],
    });
    const close = monthlyClose(inputs({
      month: { year: 2026, month: 11 },
      orders: [converted],
      paymentsByOrder: { [converted.id]: [payment("pay-converted", 500, "2026-11-20")] },
    }));
    expect(close.salesCents).toBe(0);
    expect(close.costCents).toBe(0);
    expect(close.collectionsCents).toBe(0);
    expect(close.coverage.deliveredWithoutDate).toEqual([]);
    expect(close.coverage.unconfirmedCollections).toEqual([]);
    expect(close.details.sales).toEqual([]);
    expect(close.details.collections).toEqual([]);
  });

  it("el caso del contrato: $500 entregados en diciembre con costo $200; cobros en sus meses reales", () => {
    const o = order({
      id: "o1",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
      deliveries: [{
        id: "d1", orderId: "o1", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const dic = monthlyClose(inputs({ orders: [o], paymentsByOrder: { o1: [payment("pay_dic", 350, "2026-12-20")] } }));
    expect(dic.salesCents).toBe(50000);
    expect(dic.costCents).toBe(20000);
    expect(dic.grossMarginCents).toBe(30000);
    expect(dic.collectionsCents).toBe(35000);
    expect(dic.coverage.complete).toBe(true);

    // Noviembre: el anticipo de $150 es el único cobro; SIN ventas.
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o], paymentsByOrder: { o1: [payment("pay_nov", 150, "2026-11-15"), payment("pay_dic", 350, "2026-12-20")] } }));
    expect(nov.salesCents).toBe(0);
    expect(nov.collectionsCents).toBe(15000);

    // Enero: sin ventas ni cobros de este pedido.
    const ene = monthlyClose(inputs({ month: { year: 2027, month: 1 }, orders: [o], paymentsByOrder: { o1: [payment("pay_dic", 350, "2026-12-20")] } }));
    expect(ene.salesCents).toBe(0);
    expect(ene.collectionsCents).toBe(0);
  });

  it("#918: el costo reconocido lee el SELLO del evento, no el costo mutable de la línea", () => {
    // La línea fue recosteada por escritura directa ($999) DESPUÉS de una
    // entrega sellada a $150: el cierre reconoce el sello (15000¢), no 99900¢.
    const sealed = order({
      id: "o918",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 999 }],
      deliveries: [{
        id: "d1", orderId: "o918", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1, unitCostCents: 15000 }],
      }],
    });
    const dic = monthlyClose(inputs({ orders: [sealed] }));
    expect(dic.salesCents).toBe(50000);
    expect(dic.costCents).toBe(15000);
    expect(dic.grossMarginCents).toBe(35000);

    // Evento legado sin sello: respaldo en el costo de la línea (compatibilidad).
    const legacy = order({
      id: "o918b",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
      deliveries: [{
        id: "d1", orderId: "o918b", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const dicLegacy = monthlyClose(inputs({ orders: [legacy] }));
    expect(dicLegacy.costCents).toBe(20000);
  });

  it("el caso EXACTO del contrato: anticipo noviembre, entrega diciembre, cobro final enero", () => {
    const o = order({
      id: "o1",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
      deliveries: [{
        id: "d1", orderId: "o1", storeId: "s1",
        deliveredAt: "2026-12-15", recordedAt: "2026-12-15T18:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const payments = {
      o1: [
        payment("pay_anticipo", 150, "2026-11-20"),
        payment("pay_final", 350, "2027-01-10"),
      ],
    };
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o], paymentsByOrder: payments }));
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [o], paymentsByOrder: payments }));
    const ene = monthlyClose(inputs({ month: { year: 2027, month: 1 }, orders: [o], paymentsByOrder: payments }));
    // Noviembre: SOLO el anticipo como cobro; sin venta.
    expect(nov.salesCents).toBe(0);
    expect(nov.collectionsCents).toBe(15000);
    // Diciembre: la venta y su costo; sin cobros.
    expect(dic.salesCents).toBe(50000);
    expect(dic.costCents).toBe(20000);
    expect(dic.grossMarginCents).toBe(30000);
    expect(dic.collectionsCents).toBe(0);
    // Enero: el cobro final; sin venta nueva.
    expect(ene.salesCents).toBe(0);
    expect(ene.collectionsCents).toBe(35000);
    expect([nov.coverage.complete, dic.coverage.complete, ene.coverage.complete]).toEqual([true, true, true]);
  });

  it("entrega del día 1 con su fecha local: pertenece a ESE mes, no al anterior", () => {
    const o = order({
      id: "o_d1",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 100, subtotal: 100, cost: 40 }],
      deliveries: [{
        id: "d1", orderId: "o_d1", storeId: "s1",
        deliveredAt: "2026-12-01", recordedAt: "2026-12-02T04:30:00.000Z", by: "u1", // capturada después, fecha efectiva día 1
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const dic = monthlyClose(inputs({ orders: [o] }));
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o] }));
    expect(dic.salesCents).toBe(10000);
    expect(nov.salesCents).toBe(0);
  });

  it("cierra costos de color en centavos y conserva el costo legítimo de $2,625", () => {
    const o = order({
      id: "o_variants",
      orderStatus: "delivered",
      items: [
        { lineId: "gold", productId: "ring", variantId: "v_gold", variantColor: "Dorado", productName: "Anillo Sol", quantity: 1, unitPrice: 40, subtotal: 40, cost: 26.25 },
        { lineId: "silver", productId: "ring", variantId: "v_silver", variantColor: "Plateado", productName: "Anillo Sol", quantity: 1, unitPrice: 3000, subtotal: 3000, cost: 2625 },
      ],
      deliveries: [{
        id: "d_variants", orderId: "o_variants", storeId: "s1", deliveredAt: "2026-12-05",
        recordedAt: "2026-12-05T12:00:00.000Z", by: "u1",
        lines: [{ productId: "ring", variantId: "v_gold", quantity: 1 }, { productId: "ring", variantId: "v_silver", quantity: 1 }],
      }],
    });
    const result = monthlyClose(inputs({ orders: [o] }));
    expect(result.costCents).toBe(265125);
    expect(result.details.costs.map((row) => row.amountCents)).toEqual([-2625, -262500]);
  });

  it("un abono registrado ANTES de la entrega es cobro de su mes; la venta espera a la entrega", () => {
    const o = order({
      id: "o_abono",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 400, subtotal: 400, cost: 100 }],
      deliveries: [{
        id: "d1", orderId: "o_abono", storeId: "s1",
        deliveredAt: "2026-12-20", recordedAt: "2026-12-20T18:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const payments = { o_abono: [payment("pay_abono", 200, "2026-11-05")] };
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o], paymentsByOrder: payments }));
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [o], paymentsByOrder: payments }));
    expect(nov.collectionsCents).toBe(20000); // el abono, en su mes real
    expect(nov.salesCents).toBe(0);           // sin entrega aún
    expect(dic.salesCents).toBe(40000);       // la venta al entregar
    expect(dic.collectionsCents).toBe(0);     // el cobro no se repite
  });

  it("un anticipo SIN recibo queda «Fecha por confirmar», fuera de todos los totales", () => {
    const o = order({
      id: "o_dep",
      orderStatus: "asked",
      deposit: 150, // anticipo capturado en la ficha, sin registro de cobro
      items: [{ productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
    });
    const res = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o], paymentsByOrder: { o_dep: [] } }));
    expect(res.collectionsCents).toBe(0);
    expect(res.coverage.unconfirmedCollections).toHaveLength(1);
    expect(res.coverage.unconfirmedCollections[0]).toMatchObject({ amountCents: 15000, paymentId: "anticipo_sin_recibo" });
    expect(res.coverage.complete).toBe(true);
  });

  it("#716 conserva en la cola de conciliación un anticipo heredado no fechado de un pedido convertido, fuera de los totales", () => {
    const converted = order({
      id: "o_converted_legacy_deposit",
      orderStatus: "confirmed",
      convertedToPointId: "s1__mostrador",
      deposit: 150,
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500 }],
    });
    const res = monthlyClose(inputs({
      month: { year: 2026, month: 11 },
      orders: [converted],
      paymentsByOrder: { [converted.id]: [] },
    }));
    expect(res.salesCents).toBe(0);
    expect(res.collectionsCents).toBe(0);
    expect(res.collectionsByMedium.undatedCents).toBe(15000);
    expect(res.coverage.unconfirmedCollections).toEqual([
      expect.objectContaining({
        orderId: converted.id,
        paymentId: "anticipo_sin_recibo",
        amountCents: 15000,
        convertedOrder: true,
      }),
    ]);
    expect(res.details.excludedCollections).toEqual([
      expect.objectContaining({
        orderId: converted.id,
        amountCents: 15000,
        cause: expect.stringContaining("conciliación"),
      }),
    ]);
    expect(res.coverage.complete).toBe(true);
  });

  it("entrega parcial a fin de mes y el resto al siguiente: cada pieza UNA vez, evento repetido idempotente", () => {
    const o = order({
      id: "o2",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 2, unitPrice: 100, subtotal: 200, cost: 40 }],
      deliveries: [
        { id: "d1", orderId: "o2", storeId: "s1", deliveredAt: "2026-11-30", recordedAt: "2026-11-30T23:50:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] },
        { id: "d1", orderId: "o2", storeId: "s1", deliveredAt: "2026-11-30", recordedAt: "2026-11-30T23:50:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }, // reintento: MISMO id
        { id: "d2", orderId: "o2", storeId: "s1", deliveredAt: "2026-12-02", recordedAt: "2026-12-02T12:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] },
      ],
    });
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [o] }));
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [o] }));
    expect(nov.salesCents).toBe(10000); // una sola pieza (el reintento no duplica)
    expect(dic.salesCents).toBe(10000); // la segunda pieza en diciembre
    expect(nov.costCents).toBe(4000);
    expect(dic.costCents).toBe(4000);
  });

  it("entregado SIN fecha verificable (legado) queda fuera de las ventas y visible en cobertura", () => {
    const legacy = order({ id: "o3", orderStatus: "delivered", items: [{ productName: "Aro", quantity: 1, unitPrice: 100, subtotal: 100 }] });
    const res = monthlyClose(inputs({ orders: [legacy] }));
    expect(res.salesCents).toBe(0);
    expect(res.coverage.deliveredWithoutDate).toHaveLength(1);
    expect(res.coverage.complete).toBe(true);
  });

  it("línea sin costo: la venta cuenta, el costo 0 y queda visible", () => {
    const o = order({
      id: "o4",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300 }],
      deliveries: [{ id: "d1", orderId: "o4", storeId: "s1", deliveredAt: "2026-12-05", recordedAt: "2026-12-05T12:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    });
    const res = monthlyClose(inputs({ orders: [o] }));
    expect(res.salesCents).toBe(30000);
    expect(res.costCents).toBe(0);
    expect(res.coverage.linesWithoutCost).toHaveLength(1);
    expect(res.coverage.complete).toBe(true);
  });

  it("un gasto cuenta UNA vez por su fecha — su asignación a un pedido no lo duplica", () => {
    const expense = {
      id: "e1", storeId: "s1", amount: 33, date: "2026-12-03", category: "sale_delivery" as const,
      assignments: [{ id: "a1", at: "2026-12-03T10:00:00.000Z", by: "u1", amountCents: 3300, target: { kind: "order" as const, orderId: "o1" } }],
      createdAt: "2026-12-03T10:00:00.000Z", updatedAt: "2026-12-03T10:00:00.000Z",
    } as unknown as LooseExpense;
    const res = monthlyClose(inputs({ expenses: [expense] }));
    expect(res.expensesCents).toBe(3300); // una sola vez
    expect(res.operatingResultCents).toBe(-3300);
  });

  it("cobro heredado SIN fecha queda «Fecha por confirmar», fuera del total mensual", () => {
    const o = order({ id: "o5", orderStatus: "delivered", deposit: 150, paymentsReceivedCents: 15000, inheritedDepositMaterialized: true, items: [] });
    const res = monthlyClose(inputs({
      orders: [o],
      paymentsByOrder: { o5: [payment("inherited_deposit", 150)] }, // sin date
    }));
    expect(res.collectionsCents).toBe(0);
    expect(res.coverage.unconfirmedCollections).toHaveLength(1);
    expect(res.coverage.unconfirmedCollections[0].amountCents).toBe(15000);
    expect(res.coverage.complete).toBe(true);
  });

  it("solo la tienda consultada entra al cierre", () => {
    const ajena = order({
      id: "x1", storeId: "OTRA",
      orderStatus: "delivered",
      items: [{ productId: "p9", productName: "Ajena", quantity: 1, unitPrice: 999, subtotal: 999, cost: 1 }],
      deliveries: [{ id: "dx", orderId: "x1", storeId: "OTRA", deliveredAt: "2026-12-05", recordedAt: "2026-12-05T12:00:00.000Z", by: "u1", lines: [{ productId: "p9", quantity: 1 }] }],
    });
    const res = monthlyClose(inputs({ orders: [ajena] }));
    expect(res.salesCents).toBe(0);
    expect(res.coverage.complete).toBe(true);
  });

  it("resultado operativo del mes: ventas − costo − gastos", () => {
    const o = order({
      id: "o6",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
      deliveries: [{ id: "d1", orderId: "o6", storeId: "s1", deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    });
    const expense = { id: "e1", storeId: "s1", amount: 50, date: "2026-12-11", category: "operation" as const, createdAt: "", updatedAt: "" } as unknown as LooseExpense;
    const res = monthlyClose(inputs({ orders: [o], expenses: [expense] }));
    expect(res.salesCents).toBe(50000);
    expect(res.costCents).toBe(20000);
    expect(res.expensesCents).toBe(5000);
    expect(res.grossMarginCents).toBe(30000);
    expect(res.operatingResultCents).toBe(25000);
  });
});

describe("#456 — detalles trazables y conciliación", () => {
  const M = (y: number, m: number) => ({ year: y, month: m });

  // Fixture 1 (contrato): $500 entregado en diciembre con costo $200;
  // anticipo $150 en noviembre; liquidación $350 en enero.
  const fixtureOrder = (deliverMonth: string): Order => ({
    id: "order_nov", storeId: "s1", customerId: "c1",
    items: [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500, cost: 200 }],
    deposit: 0, orderStatus: "delivered", paymentStatus: "paid",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z",
    deliveries: [{ id: "d1", orderId: "order_nov", storeId: "s1", deliveredAt: `2026-${deliverMonth}-15`, recordedAt: "", by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
  } as unknown as Order);
  const pay = (id: string, date: string, amount: number): OrderPayment =>
    ({ id, orderId: "order_nov", storeId: "s1", date, method: "cash", kind: "payment", amount, createdAt: "", createdBy: "u1" });

  it("fixture 1: los detalles reparten las mismas cifras por mes — venta/costo en diciembre, cobro anticipado en noviembre", () => {
    const inputs = {
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")],
      paymentsByOrder: { order_nov: [pay("a", "2026-11-20", 150), pay("b", "2027-01-10", 350)] },
      expenses: [],
    } as unknown as Parameters<typeof monthlyClose>[0];
    const dec = monthlyClose(inputs);
    expect(dec.salesCents).toBe(50000);
    expect(dec.costCents).toBe(20000);
    // Detalle de ventas: UNA fila con fecha efectiva, folio y producto.
    expect(dec.details.sales).toHaveLength(1);
    expect(dec.details.sales[0]).toMatchObject({ amountCents: 50000, date: "2026-12-15", productName: "Collar", reference: "#DERNOV" });
    expect(dec.details.costs[0]).toMatchObject({ amountCents: -20000, date: "2026-12-15" });
    // Noviembre: sin ventas NI costos; el anticipo SÍ es cobro del mes.
    const nov = monthlyClose({ ...inputs, month: M(2026, 11) });
    expect(nov.salesCents).toBe(0);
    expect(nov.costCents).toBe(0);
    expect(nov.collectionsCents).toBe(15000);
    expect(nov.details.sales).toHaveLength(0);
  });

  it("la suma del detalle == la cifra mostrada, por concepto (conciliación exacta en centavos)", () => {
    const inputs = {
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")],
      paymentsByOrder: { order_nov: [pay("b", "2026-12-20", 350)] },
      expenses: [
        { id: "e1", storeId: "s1", amount: 100.5, date: "2026-12-02", category: "operation" },
        { id: "e2", storeId: "s1", amount: 50, date: "2026-12-03", category: "supplies" },
      ] as unknown as LooseExpense[],
    };
    const close = monthlyClose(inputs);
    expect(close.details.sales.reduce((s, d) => s + d.amountCents, 0)).toBe(close.salesCents);
    expect(close.details.costs.reduce((s, d) => s + d.amountCents, 0)).toBe(-close.costCents);
    expect(close.details.expenses.reduce((s, d) => s + d.amountCents, 0)).toBe(-close.expensesCents);
    expect(close.details.collections.reduce((s, d) => s + d.amountCents, 0)).toBe(close.collectionsCents);
    // Gastos: cada gasto UNA fila con concepto legible de su categoría.
    expect(close.details.expenses.map((e) => e.concept)).toEqual(["Operación", "Suministros"]);
  });

  it("#980: el gasto suelto lleva concepto humano, folio secundario, origen exacto y naturaleza; si el reconocimiento difiere del registro, ambas fechas viajan", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [], paymentsByOrder: {},
      expenses: [
        { id: "exp_abc123def", storeId: "s1", amount: 80, date: "2026-12-08", category: "operation", description: "Cinta navideña" },
      ],
      settlementEvidence: {
        startsIn: "2026-01",
        orders: {},
        expenses: { exp_abc123def: { kind: "operating", recordedDate: "2026-12-08", amountCents: 8000, effectiveDate: "2026-12-20" } },
      },
    } as unknown as Parameters<typeof monthlyClose>[0]);
    expect(close.details.expenses).toHaveLength(1);
    expect(close.details.expenses[0]).toMatchObject({
      date: "2026-12-20",        // reconocimiento acreditado
      sourceDate: "2026-12-08",  // registro original — nunca se sustituye
      expenseId: "exp_abc123def",
      folio: "#EXP_AB",
      reference: "#EXP_AB",      // folio canónico — la huella sellada lo exige
      concept: "Cinta navideña", // el concepto humano guía la lectura
      expenseCategoryLabel: "Operación",
      amountCents: -8000,
      expenseClass: "operating",
    });
    expect(close.expensesCents).toBe(8000);
  });

  it("#980/#904: la huella sellada sobrevive el intercambio de concepto humano y folio en gastos sueltos", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [], paymentsByOrder: {},
      expenses: [
        { id: "exp_abc123def", storeId: "s1", amount: 80, date: "2026-12-08", category: "supplies", description: "Cinta navideña" },
      ],
    } as unknown as Parameters<typeof monthlyClose>[0]);
    // La forma sellada pre-#980: folio como reference y la etiqueta de
    // categoría como concept — exactamente esas llaves, en ese orden.
    const legacyExpenses = close.details.expenses.map((row) =>
      row.folio && row.expenseCategoryLabel
        ? { date: row.date, kind: row.kind, reference: row.folio, concept: row.expenseCategoryLabel, amountCents: row.amountCents, evidence: row.evidence }
        : row);
    const legacy = { ...close, details: { ...close.details, expenses: legacyExpenses } };
    expect(legacy.details.expenses[0]).toEqual({
      date: "2026-12-08", kind: "expense", reference: "#EXP_AB", concept: "Suministros",
      amountCents: -8000, evidence: "verified",
    });
    expect(snapshotFingerprint(close)).toBe(snapshotFingerprint(legacy));
  });


  it("cobros agrupados: anticipos / liquidaciones / pagos de ventas previas — los grupos reconcilian contra el total", () => {
    const inputs = {
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")], // entrega 15-dic
      paymentsByOrder: {
        order_nov: [
          pay("ant", "2026-12-01", 150),  // antes de la entrega → anticipo
          pay("liq", "2026-12-20", 350),  // tras entrega del MISMO mes → liquidación
          pay("prev", "2027-01-10", 0),   // (fuera de este mes, no cuenta aquí)
        ],
      },
      expenses: [],
    } as unknown as Parameters<typeof monthlyClose>[0];
    const close = monthlyClose(inputs);
    const groups = Object.fromEntries(close.collectionGroups.map((g) => [g.group, g]));
    expect(groups.anticipos_del_mes.totalCents).toBe(15000);
    expect(groups.liquidaciones_del_mes.totalCents).toBe(35000);
    // Pago de venta previa: entrega en noviembre, cobro en diciembre.
    const prev = monthlyClose({
      ...inputs,
      orders: [fixtureOrder("11")],
      paymentsByOrder: { order_nov: [pay("prev", "2026-12-05", 300)] },
    });
    expect(prev.collectionGroups.find((g) => g.group === "pagos_de_ventas_previas")?.totalCents).toBe(30000);
    // Sin evidencia de entrega → origen pendiente de clasificar.
    const unlinked = monthlyClose({
      ...inputs, orders: [{
        id: "order_x", storeId: "s1", customerId: "c2", items: [], deposit: 0,
        orderStatus: "confirmed", paymentStatus: "partial", createdAt: "", updatedAt: "",
      } as unknown as Order],
      paymentsByOrder: { order_x: [pay("u", "2026-12-05", 100)] },
    });
    expect(unlinked.collectionGroups.find((g) => g.group === "sin_clasificar")?.totalCents).toBe(10000);
    // Conciliación de grupos en TODOS los casos.
    for (const c of [close, prev, unlinked]) {
      expect(c.collectionGroups.reduce((s, g) => s + g.totalCents, 0)).toBe(c.collectionsCents);
    }
  });

  it("cobro sin fecha queda FUERA del total y listado como excluido con causa explícita", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")],
      paymentsByOrder: { order_nov: [pay("sfecha", "", 200)] },
      expenses: [],
    });
    expect(close.collectionsCents).toBe(0);
    expect(close.details.excludedCollections).toHaveLength(1);
    expect(close.details.excludedCollections[0]).toMatchObject({ amountCents: 20000, cause: "sin fecha verificable" });
  });

  it("fixture 4: una compra de inventario pagada con tarjeta no aparece como gasto NI resta dos veces", () => {
    // purchases NO son LooseExpense: jamás entran a gastos por construcción.
    // El pago con tarjeta del proveedor no es un cobro de clienta; el abono
    // posterior de la clienta SÍ es cobro — una sola vez.
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")],
      paymentsByOrder: { order_nov: [pay("card", "2026-12-10", 300), pay("again", "2026-12-11", 0)] },
      expenses: [],
    });
    expect(close.expensesCents).toBe(0);
    expect(close.collectionsCents).toBe(30000); // solo el dinero real de clienta
  });

  it("fixture 5: suministro reconocido UNA vez (compra); el consumo no genera segunda fila", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [fixtureOrder("12")],
      paymentsByOrder: {},
      expenses: [{
        id: "sup", storeId: "s1", amount: 15, date: "2026-12-01", category: "supplies",
        supply: { quantityInitial: 100, consumptions: [{ id: "c1", at: "2026-12-20", by: "u1", quantity: 3, orderId: "order_nov" }] },
      }] as unknown as LooseExpense[],
    });
    expect(close.expensesCents).toBe(1500); // $15 UNA vez
    expect(close.details.expenses).toHaveLength(1);
  });

  it("el cierre sigue disponible si un suministro consumido trae fecha no serializada y deja el gasto pendiente", () => {
    const consumedSupply = {
      id: "sup_consumido",
      storeId: "s1",
      amount: 341,
      date: new Date("2026-12-01T12:00:00.000Z"),
      category: "supplies",
      supply: { quantityInitial: 600, consumptions: [{ id: "c1", at: "2026-12-20T12:00:00.000Z", by: "u1", quantity: 1, orderId: "order_nov" }] },
    } as unknown as LooseExpense;
    const consumedOrder = order({
      id: "order_nov",
      saleExpenses: [{
        id: "sup_c1", at: "2026-12-20T12:00:00.000Z", by: "u1", amountCents: 57,
        description: "Bolsas", expenseId: "sup_consumido", supplyConsumptionId: "c1",
      }],
    });

    const close = monthlyClose(inputs({ orders: [consumedOrder], expenses: [consumedSupply] }));

    expect(close.expensesCents).toBe(0);
    expect(close.details.expenses).toHaveLength(0);
    expect(close.coverage.complete).toBe(true);
    expect(close.coverage.unreadableExpenses).toEqual([{ expenseId: "sup_consumido", reason: "fecha no interpretable" }]);
  });

  it("fixture 6: línea sin costo → la fila de costo NO existe (nunca $0 que infle margen) y el periodo queda marcado parcial", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 12),
      orders: [{
        ...fixtureOrder("12"),
        items: [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 500, subtotal: 500 }],
      }],
      paymentsByOrder: {}, expenses: [],
    });
    expect(close.salesCents).toBe(50000);
    expect(close.costCents).toBe(0);
    expect(close.details.costs).toHaveLength(0);
    expect(close.costCoverage.partialByMissingCost).toBe(true);
  });

  it("reintento del mismo evento de entrega aparece UNA sola vez en el detalle", () => {
    const order = fixtureOrder("12");
    order.deliveries = [...order.deliveries!, { ...order.deliveries![0] }]; // mismo id
    const close = monthlyClose({ storeId: "s1", month: M(2026, 12), orders: [order], paymentsByOrder: {}, expenses: [] });
    expect(close.details.sales).toHaveLength(1);
    expect(close.salesCents).toBe(50000);
  });

  it("aislamiento por tienda: los detalles de otra tienda no aparecen", () => {
    const foreign = { ...fixtureOrder("12"), storeId: "otra" };
    const close = monthlyClose({ storeId: "s1", month: M(2026, 12), orders: [foreign], paymentsByOrder: {}, expenses: [] });
    expect(close.details.sales).toHaveLength(0);
    expect(close.details.collections).toHaveLength(0);
  });
});

describe("#456 r2 — posventa confirmada ajusta el periodo", () => {
  const M = (y: number, m: number) => ({ year: y, month: m });
  const NOW2 = "2026-11-14T10:00:00.000Z";
  const baseOrder = (extra: Partial<Order> = {}): Order => ({
    id: "order_r", storeId: "s1", customerId: "c1",
    items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300, cost: 100 }],
    deposit: 0, orderStatus: "delivered", paymentStatus: "paid",
    createdAt: NOW2, updatedAt: NOW2,
    deliveries: [{ id: "d1", orderId: "order_r", storeId: "s1", deliveredAt: "2026-11-10", recordedAt: NOW2, by: "u1", lines: [{ productId: "p1", quantity: 1 }] }],
    ...extra,
  } as unknown as Order);
  const refundIncident = (confirmedAt: string, unitCents = 30000): OrderIncident => ({
    id: "inc1", orderId: "order_r", storeId: "s1",
    productId: "p1", productName: "Aro", quantity: 1, reason: "defecto", originalUnitPriceCents: 30000,
    status: "resolved", createdAt: NOW2, createdBy: "u1",
    events: [{ id: "e1", kind: "confirmed", at: confirmedAt, by: "u1" }],
    resolution: { kind: "refund", saleAdjustmentUnitCents: unitCents, refundOwedCents: unitCents },
  } as unknown as OrderIncident);

  it("devolución confirmada en el mes: la venta revierte CON fila trazable y el costo se revierte si es conocido", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 11),
      orders: [baseOrder({ incidents: [refundIncident("2026-11-20T12:00:00.000Z")] })],
      paymentsByOrder: {}, expenses: [],
    });
    expect(close.salesCents).toBe(0);   // 300 − 300 de devolución confirmada
    expect(close.costCents).toBe(0);    // la pieza vuelve al estante: costo reversible
    const refundRow = close.details.sales.find((row) => row.amountCents < 0);
    expect(refundRow).toMatchObject({ date: "2026-11-20", concept: /posventa|devoluci/i });
    const costRow = close.details.costs.find((row) => row.amountCents > 0);
    expect(costRow).toBeTruthy(); // reversión de costo trazable
  });

  it("devolución confirmada en OTRO mes: no toca este periodo", () => {
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 11),
      orders: [baseOrder({ incidents: [refundIncident("2026-12-05T12:00:00.000Z")] })],
      paymentsByOrder: {}, expenses: [],
    });
    expect(close.salesCents).toBe(30000);
  });

  it("reembolso sin confirmar NO ajusta nada (comprometido ≠ confirmado)", () => {
    const pending = refundIncident("2026-11-20T12:00:00.000Z");
    delete (pending as { events?: unknown }).events;
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 11),
      orders: [baseOrder({ incidents: [pending] })],
      paymentsByOrder: {}, expenses: [],
    });
    expect(close.salesCents).toBe(30000);
  });

  it("costo de la pieza devuelta desconocido: la venta revierte, el costo queda (conservador) y queda trazable", () => {
    const noCost = baseOrder({ incidents: [refundIncident("2026-11-20T12:00:00.000Z")] });
    noCost.items = [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300 }];
    const close = monthlyClose({
      storeId: "s1", month: M(2026, 11), orders: [noCost], paymentsByOrder: {}, expenses: [],
    });
    expect(close.salesCents).toBe(0);
    expect(close.costCents).toBe(0); // sin costo conocido originalmente, nada que revertir
    expect(close.details.sales.some((row) => row.amountCents < 0)).toBe(true);
  });
  it("el reembolso ejecutado resta del mes con fila y grupo propios", () => {
    const incident = refundIncident("2026-11-20T12:00:00.000Z", 18000);
    incident.events = [
      { id: "e1", kind: "resolution_agreed", at: "2026-11-19T12:00:00.000Z", by: "u1" },
      { id: "e2", kind: "confirmed", at: "2026-11-20T12:00:00.000Z", by: "u1", detail: { refundExecutedCents: 18000 } },
    ];
    const close = monthlyClose({ storeId: "s1", month: M(2026, 11), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    const outRow = close.details.collections.find((row) => row.concept === "Reembolso de posventa entregado");
    expect(outRow).toMatchObject({ amountCents: -18000, date: "2026-11-20" });
    const group = close.collectionGroups.find((g) => g.group === "reembolsos_posventa");
    expect(group).toMatchObject({ totalCents: -18000, count: 1 });
    expect(close.collectionsCents).toBe(-18000);
  });

  it("sin reembolso ejecutado no aparece la fila ni el grupo", () => {
    const incident = refundIncident("2026-11-20T12:00:00.000Z", 18000);
    // confirmada pero el dinero NO entregado (comprometido): sin salida.
    const close = monthlyClose({ storeId: "s1", month: M(2026, 11), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(close.details.collections.find((row) => row.concept === "Reembolso de posventa entregado")).toBeUndefined();
    expect(close.collectionGroups.find((g) => g.group === "reembolsos_posventa")).toBeUndefined();
  });

  it("#458 r5: la ejecución TARDÍA resta del mes de ejecución, no del de confirmación", () => {
    // Confirmada 28-nov con la devolución pendiente; «Devolví el dinero» 3-dic.
    const incident = refundIncident("2026-11-28T12:00:00.000Z", 18000);
    incident.events = [
      { id: "e1", kind: "resolution_agreed", at: "2026-11-19T12:00:00.000Z", by: "u1" },
      { id: "e2", kind: "confirmed", at: "2026-11-28T12:00:00.000Z", by: "u1" },
      { id: "e3", kind: "refund_executed", at: "2026-12-03T12:00:00.000Z", by: "u1", detail: { refundExecutedCents: 18000 } },
    ];
    const nov = monthlyClose({ storeId: "s1", month: M(2026, 11), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(nov.collectionsCents).toBe(0); // la salida NO pertenece a noviembre
    expect(nov.details.collections.find((row) => row.concept === "Reembolso de posventa entregado")).toBeUndefined();
    const dic = monthlyClose({ storeId: "s1", month: M(2026, 12), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(dic.collectionsCents).toBe(-18000);
    expect(dic.details.collections.find((row) => row.concept === "Reembolso de posventa entregado")).toMatchObject({ amountCents: -18000, date: "2026-12-03" });
  });

  it("#458 r5: ejecuciones repartidas entre meses — cada salida en el suyo", () => {
    const incident = refundIncident("2026-11-20T12:00:00.000Z", 18000);
    incident.events = [
      { id: "e1", kind: "resolution_agreed", at: "2026-11-19T12:00:00.000Z", by: "u1" },
      { id: "e2", kind: "confirmed", at: "2026-11-20T12:00:00.000Z", by: "u1", detail: { refundExecutedCents: 10000 } },
      { id: "e3", kind: "refund_executed", at: "2026-12-05T12:00:00.000Z", by: "u1", detail: { refundExecutedCents: 8000 } },
    ];
    const nov = monthlyClose({ storeId: "s1", month: M(2026, 11), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(nov.collectionsCents).toBe(-10000);
    const dic = monthlyClose({ storeId: "s1", month: M(2026, 12), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(dic.collectionsCents).toBe(-8000);
  });

  it("#458 r5: borde CDMX — una ejecución tras la medianoche UTC pertenece al mes CDMX anterior", () => {
    // 2026-12-01T05:30Z = 2026-11-30 23:30 en CDMX: la salida es de NOVIEMBRE
    // y la fila muestra la fecha CDMX, no el corte UTC.
    const incident = refundIncident("2026-11-20T12:00:00.000Z", 18000);
    incident.events = [
      { id: "e1", kind: "resolution_agreed", at: "2026-11-19T12:00:00.000Z", by: "u1" },
      { id: "e2", kind: "confirmed", at: "2026-11-20T12:00:00.000Z", by: "u1" },
      { id: "e3", kind: "refund_executed", at: "2026-12-01T05:30:00.000Z", by: "u1", detail: { refundExecutedCents: 18000 } },
    ];
    const nov = monthlyClose({ storeId: "s1", month: M(2026, 11), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    const row = nov.details.collections.find((r) => r.concept === "Reembolso de posventa entregado");
    expect(row).toMatchObject({ amountCents: -18000, date: "2026-11-30" });
    const dic = monthlyClose({ storeId: "s1", month: M(2026, 12), orders: [baseOrder({ incidents: [incident] })], paymentsByOrder: {}, expenses: [] });
    expect(dic.details.collections.find((r) => r.concept === "Reembolso de posventa entregado")).toBeUndefined();
  });

});

describe("#458 r3 — cobros con ajustes correctivos", () => {
  const M = (y: number, m: number) => ({ year: y, month: m });
  const NOV = M(2026, 11);
  const baseOrder = (): Order => ({
    id: "order_adj", storeId: "s1", customerId: "c1",
    items: [], deposit: 0, orderStatus: "confirmed", paymentStatus: "partial",
    createdAt: "", updatedAt: "",
  } as unknown as Order);

  it("materialización + cobro + ajuste correctivo: el panel muestra el dinero REAL (caso de la operadora)", () => {
    // El caso reproducido por la revisión: cobro $1,500 + anticipo
    // materializado $1,500 (duplicado aparente) y su ajuste correctivo −$1,500.
    const close = monthlyClose({
      storeId: "s1", month: NOV,
      orders: [baseOrder()],
      paymentsByOrder: {
        order_adj: [
          { id: "p1", orderId: "order_adj", storeId: "s1", date: "2026-11-05", method: "cash", kind: "payment", amount: 1500, createdAt: "", createdBy: "u1" },
          { id: "inherited_deposit", orderId: "order_adj", storeId: "s1", date: "2026-11-05", method: "cash", kind: "payment", amount: 1500, createdAt: "", createdBy: "u1" },
          { id: "a1", orderId: "order_adj", storeId: "s1", date: "2026-11-06", method: "cash", kind: "adjustment", amount: -1500, createdAt: "", createdBy: "u1" },
        ],
      },
      expenses: [],
    });
    expect(close.collectionsCents).toBe(150000); // $1,500 reales, no $3,000
    const adjustmentRow = close.details.collections.find((row) => row.amountCents < 0);
    expect(adjustmentRow).toMatchObject({ concept: /Ajuste correctivo/ });
  });

  it("un ajuste de OTRO mes no toca este periodo", () => {
    const close = monthlyClose({
      storeId: "s1", month: NOV,
      orders: [baseOrder()],
      paymentsByOrder: {
        order_adj: [
          { id: "a2", orderId: "order_adj", storeId: "s1", date: "2026-12-02", method: "cash", kind: "adjustment", amount: -1500, createdAt: "", createdBy: "u1" },
        ],
      },
      expenses: [],
    });
    expect(close.collectionsCents).toBe(0);
  });
});

describe("monthlyClose + puntos de venta (#524)", () => {
  const corteOp = (over: Partial<PointOperation> = {}): PointOperation =>
    ({
      id: "corte_p1", storeId: "s1", pointId: "pt1", kind: "corte", status: "cobrado",
      effectiveDate: "2026-11-21", confirmedBy: "u1", confirmedAt: "2026-11-21T12:00:00.000Z",
      totals: {
        grossSaleCents: 50000, commissionCents: 10000, netCents: 40000,
        soldCostCents: 25000, pendingCostUnits: 0,
        writeOffCostCents: 5000, writeOffPendingUnits: 0,
        resultCents: 10000, remainingUnits: 4,
      },
      ...over,
    });
  const cobroOp = (over: Partial<PointOperation> = {}): PointOperation =>
    ({
      id: "cobro_c1", storeId: "s1", pointId: "pt1", kind: "cobro",
      corteId: "corte_p1", amountCents: 40000, method: "cash", date: "2026-12-03",
      confirmedBy: "u1", confirmedAt: "2026-12-03T10:00:00.000Z",
      ...over,
    });

  const baseInputs = (month: { year: number; month: number }, ops: PointOperation[]): CloseInputs =>
    ({
      storeId: "s1", month, orders: [], paymentsByOrder: {}, expenses: [],
      pointOperations: ops,
      points: [{ id: "pt1", name: "Mostrador centro" }],
    });

  it("a zero sealed commission publishes no detail row, but keeps the totals (#989)", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 11 }, [
      corteOp({ id: "cut_c0", totals: { ...corteOp().totals!, commissionCents: 0, netCents: 50000, resultCents: 20000 } }),
    ]));
    expect(close.details.expenses.filter(row => row.concept.startsWith("Comisión de punto"))).toEqual([]);
    expect(close.expensesCents).toBe(5000);
    for (const row of [...close.details.sales, ...close.details.costs, ...close.details.expenses]) {
      expect(row.amountCents).not.toBe(0);
    }
  });

  it("an all-zero cut publishes no detail rows at all (#989)", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 11 }, [
      corteOp({
        id: "cut_z",
        totals: {
          grossSaleCents: 0, commissionCents: 0, netCents: 0, soldCostCents: 0, pendingCostUnits: 0,
          writeOffCostCents: 0, writeOffPendingUnits: 0, resultCents: 0, remainingUnits: 4,
        },
      }),
    ]));
    expect([...close.details.sales, ...close.details.costs, ...close.details.expenses]).toEqual([]);
    expect([close.salesCents, close.costCents, close.expensesCents]).toEqual([0, 0, 0]);
    expect(close.coverage.complete).toBe(true);
  });

  it.each([undefined, "", "ilegible", "2026-11-31", "2026-02-29", "2026-11", "2026-11-31T12:00:00Z"])(
    "keeps a live cut with date %s unassigned and reachable", effectiveDate => {
      for (const month of [{ year: 2026, month: 11 }, { year: 2026, month: 10 }]) {
        const input = baseInputs(month, [corteOp({ id: "cut?", pointId: "a/b", effectiveDate })]);
        const close = monthlyClose(input);
        expect(close.coverage.complete).toBe(true);
        expect([close.salesCents, close.costCents, close.expensesCents]).toEqual([0, 0, 0]);
        const status = closeStatus({ month, today: "2026-12-01", close });
        expect(status.canClose).toBe(true);
        expect(status.notices).toContainEqual({ queue: "cortes", reason: expect.stringContaining("periodo por determinar") });
        const queue = pendingQueues({ ...input, coverage: close.coverage, customers: [] }).cortesSinCosto;
        expect(queue).toMatchObject({ total: 1, mesDesconocido: 1, atribuidosAlMes: 0, rows: [{
          reference: "cut?", affectsMonth: "desconocido", linkPath: "/ventas/puntos/a%2Fb?corte=cut%3F",
          concept: expect.stringContaining("periodo por determinar"),
        }] });
        expect(queue.rows[0].quantity).toBeUndefined();
      }
    });

  it("ignores cancelled, foreign and other-period cuts and keeps dated instants in CDMX", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 11 }, [
      corteOp({ status: "anulado", effectiveDate: undefined }), corteOp({ storeId: "other", effectiveDate: "?" }),
      corteOp({ effectiveDate: "2026-10-31" }), corteOp({ id: "cut", effectiveDate: "2026-12-01T01:00:00Z" }),
    ]));
    expect(close.coverage.complete).toBe(true);
    const rows = [...close.details.sales, ...close.details.costs, ...close.details.expenses];
    expect(rows.map(row => row.amountCents)).toEqual([50000, -25000, -10000, -5000]);
    for (const row of rows) expect(row).toMatchObject({ pointId: "pt1", corteId: "cut", reference: "cut" });
  });

  it.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined])(
    "flags unreadable pending units %s alongside known pieces", value => {
      const month = { year: 2026, month: 11 };
      const close = monthlyClose(baseInputs(month, [corteOp({ totals: {
        ...corteOp().totals!, pendingCostUnits: value as number, writeOffPendingUnits: 2,
      } })]));
      expect(close.coverage.complete).toBe(true);
      const status = closeStatus({ month, today: "2026-12-01", close });
      expect(status.canClose).toBe(true);
      expect(status.notices[0].reason).toContain("cantidades ilegibles y costo de 2 piezas pendientes");
    });

  it.each([["netCents", 40001], ["resultCents", 10001]] as const)(
    "reports a single named gap for a one-cent contradiction in %s", (field, value) => {
      const month = { year: 2026, month: 11 };
      const close = monthlyClose(baseInputs(month, [corteOp({ totals: { ...corteOp().totals!, [field]: value } })]));
      const gaps = close.coverage.pointCortesWithoutCost.filter(gap => gap.issue === "amount");
      expect(gaps).toHaveLength(1);
      expect(gaps[0].field).toBe(field);
      const queues = pendingQueues({ storeId: "s1", month, coverage: close.coverage, orders: [], customers: [] });
      const label = field === "netCents" ? "neto no verificable" : "resultado no verificable";
      expect(queues.cortesSinCosto.rows[0].concept).toContain(label);
    });

  it("#904 sealed fingerprints ignore the added cut identity keys", () => {
    const month = { year: 2026, month: 11 };
    const close = monthlyClose(baseInputs(month, [corteOp()]));
    // A sealed month recomputed after this PR must keep its stored fingerprint:
    // pointId/corteId are display identity, not financial content.
    const strip = (rows: typeof close.details.sales) =>
      rows.map(({ pointId: _p, corteId: _c, ...rest }) => rest);
    const legacy = { ...close, details: {
      sales: strip(close.details.sales), costs: strip(close.details.costs),
      expenses: strip(close.details.expenses), collections: strip(close.details.collections),
      excludedCollections: close.details.excludedCollections,
    } };
    expect(snapshotFingerprint(close)).toBe(snapshotFingerprint(legacy));
  });

  it.each([["netCents", 40001], ["resultCents", 10001]] as const)(
    "reports a one-cent contradiction in %s as a notice without blocking", (field, value) => {
      const month = { year: 2026, month: 11 };
      const close = monthlyClose(baseInputs(month, [corteOp({ totals: { ...corteOp().totals!, [field]: value } })]));
      expect([close.coverage.complete, closeStatus({ month, today: "2026-12-01", close }).canClose]).toEqual([true, true]);
    });

  it("noviembre: venta por canal puntos, comisión como gasto, costo una vez y pérdida identificable; sin cobro", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 11 }, [corteOp(), cobroOp()]));
    expect(close.salesCents).toBe(50000);
    expect(close.costCents).toBe(25000);
    expect(close.expensesCents).toBe(15000); // comisión 10000 + pérdida 5000
    expect(close.collectionsCents).toBe(0); // el cobro es de diciembre
    expect(close.salesByChannel).toEqual([
      { channel: "pedidos", label: "Pedidos entregados", totalCents: 0 },
      { channel: "puntos_fisicos", label: "Puntos de venta", totalCents: 50000 },
    ]);
    const concepts = close.details.expenses.map((row) => row.concept);
    expect(concepts.some((c) => c.includes("Comisión"))).toBe(true);
    expect(concepts.some((c) => c.includes("pérdida") || c.includes("Pérdida"))).toBe(true);
    expect(close.details.sales.some((row) => row.concept.includes("Mostrador centro"))).toBe(true);
    expect(close.operatingResultCents).toBe(50000 - 25000 - 15000);
  });

  it("diciembre: sólo el cobro en su fecha real; el cobro no genera otra venta", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 12 }, [corteOp(), cobroOp()]));
    expect(close.salesCents).toBe(0);
    expect(close.collectionsCents).toBe(40000);
    expect(close.details.collections.some((row) => row.concept.includes("efectivo") || row.concept.includes("Efectivo"))).toBe(true);
    expect(close.details.collections[0].reference).toBe("Cobro en Mostrador centro · 2026-12-03");
    expect(close.details.collections[0].reference).not.toContain("cobro_c1");
    const group = close.collectionGroups.find((g) => g.group === "cobros_de_puntos");
    expect(group?.totalCents).toBe(40000);
  });

  it("un corte anulado no aporta nada", () => {
    const close = monthlyClose(baseInputs({ year: 2026, month: 11 }, [corteOp({ status: "anulado" }), cobroOp()]));
    expect(close.salesCents).toBe(0);
    expect(close.expensesCents).toBe(0);
    expect(close.costCents).toBe(0);
  });

  it.each([
    [null, 5000, ["soldCostCents"], 0, 15000],
    [25000, null, ["writeOffCostCents"], 25000, 10000],
    [null, null, ["soldCostCents", "writeOffCostCents"], 0, 10000],
  ] as const)("#904 distinguishes sold %s and written-off %s costs", (soldCostCents, writeOffCostCents, fields, cost, expenses) => {
    const month = { year: 2026, month: 11 };
    const close = monthlyClose(baseInputs(month, [corteOp({ totals: {
      ...corteOp().totals!, soldCostCents, writeOffCostCents,
      pendingCostUnits: soldCostCents === null ? 2 : 0, writeOffPendingUnits: writeOffCostCents === null ? 1 : 0,
    } })]));
    expect(close.coverage.pointCortesWithoutCost).toEqual(fields.map(field => ({
      field, corteId: "corte_p1", pointId: "pt1", pointName: "Mostrador centro",
      pendingUnits: field === "soldCostCents" ? 2 : 1,
    })));
    expect(close.costCoverage.partialByMissingCost).toBe(soldCostCents === null);
    expect([close.costCents, close.expensesCents]).toEqual([cost, expenses]);
    expect(close.coverage.complete).toBe(true);
    expect(closeStatus({ month, today: "2026-12-01", close }).canClose).toBe(true);
  });

  it.each([160000.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("#904 rejects invalid point cents %s before aggregation", value => {
    const month = { year: 2026, month: 11 };
    for (const field of ["soldCostCents", "writeOffCostCents", "commissionCents", "grossSaleCents"] as const) {
      const close = monthlyClose(baseInputs(month, [corteOp({ totals: { ...corteOp().totals!, [field]: value } })]));
      expect(closeStatus({ month, today: "2026-12-01", close }).canClose).toBe(true);
      expect(close.coverage.complete).toBe(true);
      expect(close.coverage.pointCortesWithoutCost).toMatchObject([{ corteId: "corte_p1", field }]);
      expect(close.salesCents).toBe(field === "grossSaleCents" ? 0 : 50000);
      expect(close.costCents).toBe(field === "soldCostCents" ? 0 : 25000);
      expect(close.expensesCents).toBe(field === "commissionCents" ? 5000 : field === "writeOffCostCents" ? 10000 : 15000);
      expect([...close.details.sales, ...close.details.costs, ...close.details.expenses]
        .every(row => Number.isSafeInteger(row.amountCents))).toBe(true);
    }
  });

  it.each([
    ["grossSaleCents", -50000, 0, 25000, 15000],
    ["soldCostCents", -25000, 50000, 0, 15000],
    ["commissionCents", -10000, 50000, 25000, 5000],
    ["commissionCents", 50001, 50000, 25000, 5000],
    ["writeOffCostCents", -5000, 50000, 25000, 10000],
  ] as const)("excludes ordinary %s = %s, retaining independent amounts", (field, value, sales, costs, expenses) => {
    const month = { year: 2026, month: 11 };
    const close = monthlyClose(baseInputs(month, [corteOp({ totals: { ...corteOp().totals!, [field]: value } })]));
    expect(closeStatus({ month, today: "2026-12-02", close }).canClose).toBe(true);
    expect(close.coverage.complete).toBe(true);
    expect(close.coverage.pointCortesWithoutCost).toMatchObject([{ field, corteId: "corte_p1" }]);
    expect([close.salesCents, close.costCents, close.expensesCents]).toEqual([sales, costs, expenses]);
  });


  it("#980: los ajustes financieros de punto llevan las llaves pointId/corteId del contrato #456 y su naturaleza", () => {
    const month = { year: 2026, month: 11 };
    const adjustment = corteOp({ kind: "ajuste_financiero", id: "adjustment", date: "2026-11-22", totals: undefined,
      delta: { complete: true, grossSaleCents: -50000, soldCostCents: -25000, commissionCents: -10000, writeOffCostCents: -5000 } });
    const close = monthlyClose(baseInputs(month, [adjustment]));
    for (const row of [...close.details.sales, ...close.details.costs, ...close.details.expenses]) {
      expect(row.pointId).toBe(corteOp().pointId);
      expect(row.corteId).toBe("adjustment");
    }
    expect(close.details.expenses.find((row) => row.concept.includes("comisión"))?.expenseClass).toBe("commission");
    expect(close.details.expenses.find((row) => row.concept.includes("bajas"))?.expenseClass).toBe("writeOff");
  });

  it("allows a real loss at 100% commission and preserves signed adjustments", () => {
    const month = { year: 2026, month: 11 };
    const loss = corteOp({ totals: { ...corteOp().totals!, commissionCents: 50000, netCents: 0, resultCents: -30000 } });
    const adjustment = corteOp({ kind: "ajuste_financiero", id: "adjustment", date: "2026-11-22", totals: undefined,
      delta: { complete: true, grossSaleCents: -50000, soldCostCents: -25000, commissionCents: -10000, writeOffCostCents: -5000 } });
    const close = monthlyClose(baseInputs(month, [loss, adjustment]));
    expect(close.operatingResultCents).toBe(-40000);
    expect(close.details.costs.map(row => row.amountCents)).toEqual([-25000, 25000]);
    expect(closeStatus({ month, today: "2026-12-02", close }).canClose).toBe(true);
  });

  it("#904 keeps known expenses when adding a write-off exceeds safe cents", () => {
    const month = { year: 2026, month: 11 };
    const close = monthlyClose(baseInputs(month, [corteOp({ totals: {
      ...corteOp().totals!, writeOffCostCents: Number.MAX_SAFE_INTEGER,
    } })]));
    expect(close.expensesCents).toBe(10000);
    expect(close.coverage.pointCortesWithoutCost).toMatchObject([{ field: "writeOffCostCents", corteId: "corte_p1" }]);
    expect(closeStatus({ month, today: "2026-12-01", close }).canClose).toBe(true);
  });

  it("costo de venta pendiente: la cobertura lo nombra y el resultado queda como estimado parcial", () => {
    const close = monthlyClose(
      baseInputs({ year: 2026, month: 11 }, [
        corteOp({ id: "corte_x", totals: { ...corteOp().totals!, soldCostCents: null, pendingCostUnits: 5 } }),
      ])
    );
    expect(close.coverage.pointCortesWithoutCost.length).toBe(1);
    expect(close.coverage.pointCortesWithoutCost[0].corteId).toBe("corte_x");
    expect(close.costCoverage.partialByMissingCost).toBe(true);
  });
});


// #629 — preparación del mes y fechas heredadas ESTIMADAS (decisión PO
// 30-nov): un pedido heredado «Entregado» sin evidencia usa su fecha
// prometida como REFERENCIA ESTIMADA — nunca como OrderDelivery fabricado.
// El cierre muestra el impacto estimado POR SEPARADO del resultado verificado.
describe("#629 — impacto estimado de pedidos heredados con fecha prometida", () => {
  const legacyDelivered = (overrides: Partial<Order> = {}) => order({
    id: "o_heredado",
    orderStatus: "delivered",
    promisedDate: "2026-12-05",
    items: [{ lineId: "l1", productId: "p1", productName: "Aro ámbar", quantity: 2, unitPrice: 150, subtotal: 300, cost: 80 }],
    ...overrides,
  });

  it("el heredado con promesa del mes muestra su impacto estimado APARTE; no entra al resultado verificado", () => {
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [legacyDelivered()] }));
    // Resultado verificado: CERO (no hay evidencia de entrega).
    expect(dic.salesCents).toBe(0);
    expect(dic.costCents).toBe(0);
    // Impacto estimado: 2 × $150 de venta, 2 × $80 de costo, origen «promesa».
    expect(dic.estimatedLegacyDeliveries.rows).toEqual([
      expect.objectContaining({ orderId: "o_heredado", promisedDate: "2026-12-05", salesCents: 30000, costCents: 16000 }),
    ]);
    expect(dic.estimatedLegacyDeliveries.salesCents).toBe(30000);
    expect(dic.estimatedLegacyDeliveries.costCents).toBe(16000);
    // Sigue siendo un pendiente visible (nunca desaparece).
    expect(dic.coverage.deliveredWithoutDate).toHaveLength(1);
    expect(dic.coverage.complete).toBe(true);
  });

  it("la promesa de OTRO mes no estimula este mes: la estimación vive en su propio periodo", () => {
    const nov = monthlyClose(inputs({ month: { year: 2026, month: 11 }, orders: [legacyDelivered()] }));
    expect(nov.estimatedLegacyDeliveries.rows).toHaveLength(0);
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [legacyDelivered()] }));
    expect(dic.estimatedLegacyDeliveries.rows).toHaveLength(1);
  });

  it("sin promesa ni evidencia conserva «sin referencia estimada» — nunca createdAt ni cobro como sustituto", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [legacyDelivered({ promisedDate: undefined, createdAt: "2026-12-01T00:00:00.000Z" })],
      paymentsByOrder: { o_heredado: [payment("pay_bank", 300, "2026-12-20")] },
    }));
    expect(dic.estimatedLegacyDeliveries.rows).toHaveLength(0);
    expect(dic.coverage.deliveredWithoutDate).toHaveLength(1);
  });

  it("un costo desconocido en el heredado deja el costo estimado pendiente (nunca cero inventado)", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [legacyDelivered({ items: [{ lineId: "l1", productId: "p1", productName: "Aro ámbar", quantity: 2, unitPrice: 150, subtotal: 300 }] })],
    }));
    expect(dic.estimatedLegacyDeliveries.rows[0].salesCents).toBe(30000);
    expect(dic.estimatedLegacyDeliveries.rows[0].costCents).toBeNull();
    expect(dic.estimatedLegacyDeliveries.costCents).toBeNull();
  });

  it("una entrega con evidencia real NO es heredado: cuenta como venta verificada en su mes", () => {
    const o = order({
      id: "o_verificado",
      orderStatus: "delivered",
      promisedDate: "2026-12-05",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro ámbar", quantity: 1, unitPrice: 150, subtotal: 150, cost: 80 }],
      deliveries: [{
        id: "d1", orderId: "o_verificado", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p1", quantity: 1 }],
      }],
    });
    const dic = monthlyClose(inputs({ month: { year: 2026, month: 12 }, orders: [o] }));
    expect(dic.salesCents).toBe(15000);
    expect(dic.estimatedLegacyDeliveries.rows).toHaveLength(0);
  });
});

describe("#629 r2 — resiliencia de la estimación heredada (hallazgos de revisión)", () => {
  it("un costo NEGATIVO en datos heredados dañados no revienta el cierre: la estimación queda sin costo, el periodo sigue calculando", () => {
    // Repro del revisor: pedido delivered sin entregas, promesa del mes y
    // items[0].cost = -1 → orderAmountCents lanzaba RangeError y ABORTABA
    // todo el cálculo del cierre.
    const danado = order({
      id: "o_danado",
      orderStatus: "delivered",
      promisedDate: "2026-12-05",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 150, subtotal: 150, cost: -1 }],
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [danado],
    }));
    expect(dic.estimatedLegacyDeliveries.rows).toEqual([
      expect.objectContaining({ orderId: "o_danado", salesCents: 15000, costCents: null }),
    ]);
    expect(dic.estimatedLegacyDeliveries.costCents).toBeNull();
  });

  it("una fecha promesa IMPOSIBLE (2026-02-31) no se atribuye a febrero: queda sin referencia estimada", () => {
    const imposible = order({
      id: "o_feb31",
      orderStatus: "delivered",
      promisedDate: "2026-02-31",
      items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 150, subtotal: 150, cost: 80 }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const feb = monthlyClose(inputs({ month: { year: 2026, month: 2 }, orders: [imposible] }));
    expect(feb.estimatedLegacyDeliveries.rows).toHaveLength(0);
    // El pedido no desaparece: sigue como pendiente por determinar.
    expect(feb.coverage.deliveredWithoutDate.length).toBeGreaterThanOrEqual(1);
  });
});

// #630 — costos heredados de transición: la mercancía registrada ANTES de la
// política de costos históricos (#457 regla 4, 1.21.0 · 2026-11-18) acepta su
// costo de catálogo como base de transición cuando no existe captura
// histórica; la registrada DESPUÉS conserva la política estricta.
describe("#630 — base heredada de transición para mercancía previa al hito", () => {
  const legacyProduct = (overrides: Partial<{ id: string; createdAt: string; cost?: number; variants?: Array<{ id: string; cost?: number }> }> = {}) => ({
    id: "p_legado",
    storeId: "s1",
    createdAt: "2026-10-05T10:00:00.000Z", // ANTES del hito 2026-11-18
    cost: 80,
    ...overrides,
  });
  const deliveredOrder = (itemCost: number | undefined) => order({
    id: "o1",
    orderStatus: "delivered",
    items: [{ lineId: "l1", productId: "p_legado", productName: "Aro plata", quantity: 1, unitPrice: 150, subtotal: 150, ...(itemCost !== undefined ? { cost: itemCost } : {}) }],
    deliveries: [{
      id: "d1", orderId: "o1", storeId: "s1",
      deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
      lines: [{ productId: "p_legado", quantity: 1 }],
    }],
  });

  it("pieza anterior al hito sin captura histórica adopta el costo de catálogo ($80) con procedencia visible", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(undefined)],
      products: [legacyProduct()],
    }));
    // Venta $150 − costo $80 = margen $70: el ejemplo del contrato.
    expect(dic.salesCents).toBe(15000);
    expect(dic.costCents).toBe(8000);
    expect(dic.grossMarginCents).toBe(7000);
    // Ya no es un pendiente: queda como línea con base heredada, visible.
    expect(dic.coverage.linesWithoutCost).toHaveLength(0);
    expect(dic.coverage.linesWithInheritedCost).toEqual([
      expect.objectContaining({ orderId: "o1", productName: "Aro plata", quantity: 1, unitCost: 80 }),
    ]);
    // La cobertura sigue completa y la estimación no es «parcial por costo».
    expect(dic.coverage.complete).toBe(true);
    expect(dic.costCoverage.partialByMissingCost).toBe(false);
    // El detalle explica la base adoptada.
    const costRow = dic.details.costs.find((row) => row.concept.includes("Aro plata"));
    expect(costRow).toBeDefined();
    expect(costRow!.concept).toContain("base heredada de transición");
    expect(costRow!.evidence).toBe("inherited");
  });

  it("un costo histórico verificable ($75) NUNCA se sustituye por el catálogo", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(75)],
      products: [legacyProduct()],
    }));
    expect(dic.costCents).toBe(7500);
    expect(dic.coverage.linesWithInheritedCost).toHaveLength(0);
  });

  it("pieza registrada DESPUÉS del hito con costo desconocido NO adopta el catálogo: queda como incidencia", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(undefined)],
      products: [legacyProduct({ id: "p_legado", createdAt: "2026-11-25T09:00:00.000Z", cost: 80 })],
    }));
    expect(dic.costCents).toBe(0);
    expect(dic.coverage.linesWithoutCost).toHaveLength(1);
    expect(dic.coverage.linesWithInheritedCost).toHaveLength(0);
    expect(dic.costCoverage.partialByMissingCost).toBe(true);
  });

  it("sin costo de catálogo no hay base que adoptar: el pendiente se conserva (nunca costo cero)", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(undefined)],
      products: [legacyProduct({ cost: undefined })],
    }));
    expect(dic.costCents).toBe(0);
    expect(dic.coverage.linesWithoutCost).toHaveLength(1);
  });

  it("el costo de la variante exacta es la base cuando el diseño vende por color", () => {
    const o = order({
      id: "o1",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p_variante", variantId: "v_amatel", productName: "Collar amatl", quantity: 2, unitPrice: 150, subtotal: 300 }],
      deliveries: [{
        id: "d1", orderId: "o1", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p_variante", variantId: "v_amatel", quantity: 2 }],
      }],
    });
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [o],
      products: [{
        id: "p_variante", storeId: "s1", createdAt: "2026-10-05T10:00:00.000Z",
        variants: [{ id: "v_amatel", cost: 60 }, { id: "v_jade", cost: 90 }],
      }],
    }));
    expect(dic.costCents).toBe(12000); // 2 × $60 de SU variante
    expect(dic.coverage.linesWithInheritedCost).toEqual([
      expect.objectContaining({ productName: "Collar amatl", quantity: 2, unitCost: 60 }),
    ]);
  });
});

describe("#630 r2 — la base adoptada se congela (hallazgo Testing)", () => {
  const legacyProduct = (overrides: Partial<{ createdAt: string; cost?: number; variants?: Array<{ id: string; cost?: number }> }> = {}) => ({
    id: "p_legado",
    storeId: "s1",
    createdAt: "2026-10-05T10:00:00.000Z", // ANTES del hito 2026-11-18
    cost: 80,
    ...overrides,
  });
  const deliveredOrder = (itemCost: number | undefined) => order({
    id: "o1",
    orderStatus: "delivered",
    items: [{ lineId: "l1", productId: "p_legado", productName: "Aro plata", quantity: 1, unitPrice: 150, subtotal: 150, ...(itemCost !== undefined ? { cost: itemCost } : {}) }],
    deliveries: [{
      id: "d1", orderId: "o1", storeId: "s1",
      deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
      lines: [{ productId: "p_legado", quantity: 1 }],
    }],
  });

  it("editar el costo de catálogo DESPUÉS de adoptar no altera el costo histórico del cierre", () => {
    // La venta ya fue reconocida con base $80; el catálogo se editó a $100.
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(undefined)],
      products: [legacyProduct({ cost: 100 })],
      adoptedCostBases: [{ productId: "p_legado", unitCost: 80 }],
    }));
    expect(dic.costCents).toBe(8000); // no 10000
    expect(dic.coverage.linesWithInheritedCost[0].unitCost).toBe(80);
  });

  it("la base congelada aplica por variante con su propia clave", () => {
    const orderVariant = order({
      id: "o2",
      orderStatus: "delivered",
      items: [{ lineId: "l1", productId: "p_legado", variantId: "v_cafe", productName: "Bolso café", quantity: 1, unitPrice: 150, subtotal: 150 }],
      deliveries: [{
        id: "d2", orderId: "o2", storeId: "s1",
        deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
        lines: [{ productId: "p_legado", variantId: "v_cafe", quantity: 1 }],
      }],
    });
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [orderVariant],
      products: [legacyProduct({ cost: 100, variants: [{ id: "v_cafe", cost: 100 }] })],
      adoptedCostBases: [{ productId: "p_legado", variantId: "v_cafe", unitCost: 60 }],
    }));
    expect(dic.costCents).toBe(6000);
    expect(dic.coverage.linesWithInheritedCost[0]).toMatchObject({ productId: "p_legado", variantId: "v_cafe", unitCost: 60 });
  });

  it("sin base adoptada sigue el catálogo vigente: la adopción queda pendiente de sellar", () => {
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [deliveredOrder(undefined)],
      products: [legacyProduct({ cost: 100 })],
      adoptedCostBases: [],
    }));
    expect(dic.costCents).toBe(10000);
    expect(dic.coverage.linesWithInheritedCost[0].unitCost).toBe(100);
  });
});

// #631 — cobros del periodo por MEDIO: lo que Fer coteja contra su estado de
// cuenta. Los «Fecha por confirmar» quedan fuera del cotejo, visibles.
describe("#631 — cobros por medio para la conciliación", () => {
  it("efectivo y transferencia separados; sin fecha fuera del cotejo", () => {
    const o = order({ id: "o1", orderStatus: "delivered", items: [], deliveries: [] });
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 },
      orders: [o],
      paymentsByOrder: {
        o1: [
          payment("pay_cash", 300, "2026-12-05"),
          { ...payment("pay_tr", 600, "2026-12-10"), method: "transfer" },
          payment("pay_nodate", 170),
        ],
      },
    }));
    expect(dic.collectionsByMedium).toEqual({ cashCents: 30000, transferCents: 60000, undatedCents: 17000, adjustmentsCents: 0 });
  });

  it("atribuye un cobro sin fecha solo tras una confirmación auditable de la dueña", () => {
    const o = order({ id: "o1", orderStatus: "delivered", items: [], deliveries: [] });
    const confirmation = {
      id: "s1__o1__pay_nodate__r1", storeId: "s1", kind: "payment_date_confirmation" as const, orderId: "o1", paymentId: "pay_nodate",
      amountCents: 17000, method: "cash" as const, date: "2026-12-04", evidenceRef: "Comprobante ref. 84",
      revision: 1, supersedes: null, createdAt: "2026-12-08T12:00:00.000Z", createdBy: "u_owner",
    };
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 }, orders: [o],
      paymentsByOrder: { o1: [payment("pay_nodate", 170)] },
      paymentDateConfirmations: [confirmation],
    }));
    expect(dic.collectionsCents).toBe(17000);
    expect(dic.collectionsByMedium).toEqual({ cashCents: 17000, transferCents: 0, undatedCents: 0, adjustmentsCents: 0 });
    expect(dic.coverage.unconfirmedCollections).toEqual([]);
    expect(dic.details.collections[0]).toMatchObject({ date: "2026-12-04", sourceId: "pay_nodate", amountCents: 17000 });
  });

  it("no usa una confirmación con fecha futura y conserva el cobro como desconocido", () => {
    const [year, month, day] = cdmxToday().split("-").map(Number);
    const future = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const o = order({ id: "o1", orderStatus: "delivered", items: [], deliveries: [] });
    const dic = monthlyClose(inputs({
      month: { year, month }, orders: [o],
      paymentsByOrder: { o1: [payment("pay_nodate", 170)] },
      paymentDateConfirmations: [{
        id: "s1__o1__pay_nodate__r1", storeId: "s1", kind: "payment_date_confirmation", orderId: "o1",
        paymentId: "pay_nodate", amountCents: 17000, method: "cash", date: future, evidenceRef: "Comprobante futuro",
        revision: 1, supersedes: null, createdAt: "2026-12-08T12:00:00.000Z", createdBy: "u_owner",
      }],
    }));
    expect(dic.collectionsCents).toBe(0);
    expect(dic.collectionsByMedium.undatedCents).toBe(17000);
    expect(dic.coverage.unconfirmedCollections).toMatchObject([{ paymentId: "pay_nodate", amountCents: 17000 }]);
    expect(dic.coverage.unreadableData).toHaveLength(1);
  });

  it("no usa una confirmación con importe distinto y mantiene el cobro desconocido", () => {
    const o = order({ id: "o1", orderStatus: "delivered", items: [], deliveries: [] });
    const dic = monthlyClose(inputs({
      month: { year: 2026, month: 12 }, orders: [o],
      paymentsByOrder: { o1: [payment("pay_nodate", 170)] },
      paymentDateConfirmations: [{ id: "s1__o1__pay_nodate__r1", storeId: "s1", kind: "payment_date_confirmation", orderId: "o1", paymentId: "pay_nodate", amountCents: 16999, method: "cash", date: "2026-12-04", evidenceRef: "Comprobante ref. 84", revision: 1, supersedes: null, createdAt: "2026-12-08T12:00:00.000Z", createdBy: "u_owner" }],
    }));
    expect(dic.collectionsCents).toBe(0);
    expect(dic.coverage.unconfirmedCollections).toMatchObject([{ paymentId: "pay_nodate", amountCents: 17000 }]);
    expect(dic.coverage.unreadableData).toHaveLength(1);
  });
});

describe("#631 r2 — ajustes correctivos en el desglose por medio", () => {
  const M = (y: number, m: number) => ({ year: y, month: m });
  const NOV = M(2026, 11);
  const baseOrder = (): Order => ({
    id: "order_adj", storeId: "s1", customerId: "c1",
    items: [], deposit: 0, orderStatus: "confirmed", paymentStatus: "partial",
    createdAt: "", updatedAt: "",
  } as unknown as Order);

  it("un ajuste con fecha y medio conocido participa FIRMADO en el desglose por medio", () => {
    const close = monthlyClose({
      storeId: "s1", month: NOV,
      orders: [baseOrder()],
      paymentsByOrder: {
        order_adj: [
          { id: "p1", orderId: "order_adj", storeId: "s1", date: "2026-11-05", method: "transfer", kind: "payment", amount: 6000, createdAt: "", createdBy: "u1" },
          { id: "a1", orderId: "order_adj", storeId: "s1", date: "2026-11-06", method: "transfer", kind: "adjustment", amount: -1500, createdAt: "", createdBy: "u1" },
          { id: "a2", orderId: "order_adj", storeId: "s1", date: "2026-11-06", method: "cash", kind: "adjustment", amount: -500, createdAt: "", createdBy: "u1" },
        ],
      },
      expenses: [],
    });
    // El cotejo por medio debe explicar el total: 6000 − 1500 transfer, −500 efectivo.
    expect(close.collectionsByMedium).toEqual({ cashCents: -50000, transferCents: 450000, undatedCents: 0, adjustmentsCents: 0 });
    expect(close.collectionsCents).toBe(400000);
  });

  it("un ajuste sin medio conocible queda reportado aparte, nunca oculto en un medio", () => {
    const close = monthlyClose({
      storeId: "s1", month: NOV,
      orders: [baseOrder()],
      paymentsByOrder: {
        order_adj: [
          { id: "p1", orderId: "order_adj", storeId: "s1", date: "2026-11-05", method: "cash", kind: "payment", amount: 3000, createdAt: "", createdBy: "u1" },
          { id: "a1", orderId: "order_adj", storeId: "s1", date: "2026-11-06", method: "unknown", kind: "adjustment", amount: -1500, createdAt: "", createdBy: "u1" },
        ],
      },
      expenses: [],
    });
    expect(close.collectionsByMedium).toEqual({ cashCents: 300000, transferCents: 0, undatedCents: 0, adjustmentsCents: -150000 });
    expect(close.collectionsCents).toBe(150000);

  });
});

describe("historical financial regularizations", () => {
  const month = { year: 2026, month: 11 };
  const legacy = order({ id: "legacy-1", orderStatus: "delivered" });
  const recognized = {
    id: "s1__2026-11__legacy-1", storeId: "s1", periodKey: "2026-11", orderId: legacy.id,
    kind: "historical_delivery" as const, salesCents: 12000, costCents: 3800,
    createdAt: "2026-12-07T20:00:00Z", createdBy: "owner", evidenceRef: "audit-1",
  };
  const bridge = order({
    id: "bridge-1", orderStatus: "cancelled",
    items: [{ productId: "p1", productName: "Pulsera", quantity: 2, unitPrice: 80, subtotal: 160, cost: 30 }],
    deliveries: [{
      id: "delivery-1", orderId: "bridge-1", storeId: "s1", deliveredAt: "2026-11-18",
      recordedAt: "2026-11-18T20:00:00Z", by: "owner", lines: [{ productId: "p1", quantity: 2 }],
    }],
  });
  const excluded = {
    ...recognized, id: "s1__2026-11__bridge-1", orderId: bridge.id, kind: "stock_transfer" as const,
    salesCents: -8000, costCents: -3000, baselineSalesCents: 16000, baselineCostCents: 6000,
  };

  it("recognizes a month without a day and excludes only the corroborated transfer", () => {
    const data = inputs({ month, orders: [legacy, bridge], paymentsByOrder: { [legacy.id]: [payment("p-1", 120, "2026-11-15")] } });
    const result = monthlyClose({ ...data, historicalAdjustments: [recognized, excluded] });
    expect(result).toMatchObject({ salesCents: 20000, costCents: 6800, collectionsCents: 12000 });
    expect(result.coverage.deliveredWithoutDate).toHaveLength(0);
    expect(result.details.sales).toContainEqual(expect.objectContaining({ date: "2026-11", sourceId: recognized.id, amountCents: 12000 }));
    expect(result.details.costs.reduce((sum, row) => sum + row.amountCents, 0)).toBe(-6800);
    expect(result.details.collections).toEqual(monthlyClose(data).details.collections);
  });

  it("rejects duplicates and changes in the underlying records without fabricating a sale", () => {
    const data = inputs({ month, orders: [legacy, bridge] });
    const result = monthlyClose({ ...data, historicalAdjustments: [recognized, recognized, { ...excluded, baselineSalesCents: 9000 }] });
    expect(result.salesCents).toBe(16000);
    expect(result.coverage.complete).toBe(true);
    expect(result.coverage.unreadableData.map((entry) => entry.orderId)).toEqual([legacy.id, bridge.id]);
    const dated = { ...bridge, id: legacy.id, orderStatus: "delivered" as const };
    const withDelivery = monthlyClose({ ...data, orders: [dated], historicalAdjustments: [recognized] });
    expect(withDelivery.salesCents).toBe(16000);
    expect(withDelivery.coverage.complete).toBe(true);
    expect(monthlyClose({ ...data, month: { year: 2026, month: 12 }, historicalAdjustments: [recognized, excluded] }).salesCents).toBe(0);
  });
});

describe("monthly close by full settlement", () => {
  const policy = { startsIn: "2026-11", orders: {}, expenses: {}, retainedCosts: {} };
  const month = { year: 2026, month: 11 };
  const settled = order({
    id: "order-paid1", orderStatus: "ready",
    items: [{ productName: "Pieza archivada", productId: "archived", quantity: 1, subtotal: 300, unitPrice: 300, cost: 100 }],
  });
  const outside = { ...settled, id: "order-paid2", orderStatus: "delivered" as const };
  const cancelled = { ...settled, id: "order-canc1", orderStatus: "cancelled" as const };
  const receipt = (o: Order, id: string, amount: number, date: string, method: OrderPayment["method"] = "cash"): OrderPayment => ({
    orderId: o.id, storeId: "s1", id, amount, amountCents: amount * 100, date, method,
    kind: "payment", createdBy: "u1", createdAt: date,
  });
  it("reconciles cash, sales, costs and receivables without using delivery dates", () => {
    const result = monthlyClose(inputs({
      month, orders: [settled, outside, cancelled], settlementEvidence: policy,
      paymentsByOrder: {
        [settled.id]: [receipt(settled, "one", 100, "2026-10-10"), receipt(settled, "two", 200, "2026-11-30", "transfer")],
        [outside.id]: [receipt(outside, "three", 100, "2026-11-29"), receipt(outside, "four", 200, "2026-12-01")],
        [cancelled.id]: [receipt(cancelled, "five", 100, "2026-11-30")],
      },
    }));
    expect(result).toMatchObject({
      salesCents: 30000, costCents: 10000, collectionsCents: 40000,
      settlement: { advanceCents: 10000, receivablesCents: 20000, refundExposureCents: 10000 },
      coverage: { deliveredWithoutDate: [], complete: true },
    });
    expect(result.details.sales.map((row) => row.orderId)).toEqual([settled.id]);
    expect(result.details.costs.map((row) => row.orderId)).toEqual([settled.id]);
  });

  it("allocates a documented legacy receipt only while it has no separate receipt", () => {
    const old = { ...settled, orderStatus: "delivered" as const, paymentStatus: "paid" as const, deposit: 300 };
    const base = inputs({
      month, orders: [old],
      settlementEvidence: { ...policy, orders: {
        [old.id]: { kind: "legacy_receipt", date: "2026-11-01", amountCents: 29500,
          legacyCents: 30000, orderCents: 30000, method: "transfer", sourceRef: "transfer agrupada" },
      } },
    });
    const verified = monthlyClose(base);
    expect(verified).toMatchObject({ collectionsCents: 29500, salesCents: 0, collectionsByMedium: { undatedCents: 500 } });
    expect(verified.details.collections[0].concept).toContain("transfer agrupada");
    const duplicate = monthlyClose({ ...base, paymentsByOrder: { [old.id]: [receipt(old, "new", 295, "2026-11-01")] } });
    expect(duplicate.collectionsCents).toBe(29500);
    expect(duplicate.coverage.complete).toBe(true);
  });

  it("keeps an order with a documented unpaid remainder out of sales, as an advance that does not block the close", () => {
    const old = { ...settled, orderStatus: "delivered" as const, paymentStatus: "paid" as const, deposit: 300 };
    const close = monthlyClose(inputs({
      month, orders: [old],
      settlementEvidence: { ...policy, orders: { [old.id]: {
        kind: "legacy_receipt", date: "2026-11-01", amountCents: 29500, unsettledCents: 500, method: "transfer",
        sourceRef: "transfer agrupada", legacyCents: 30000, orderCents: 30000,
      } } },
    }));
    // No sale and no cost until the order is really settled; the money received is an advance; the balance stays open.
    expect(close).toMatchObject({
      salesCents: 0, costCents: 0, collectionsCents: 29500,
      settlement: { advanceCents: 29500, receivablesCents: 500 }, coverage: { complete: true, unreadableData: [] },
    });
    expect(close.details.sales).toEqual([]);
    expect(close.collectionsByMedium.undatedCents).toBe(0);
    // Without the documented remainder the same charge is incomplete evidence: visible and blocking.
    expect(monthlyClose(inputs({
      month, orders: [old],
      settlementEvidence: { ...policy, orders: { [old.id]: {
        kind: "legacy_receipt", date: "2026-11-01", amountCents: 29500, method: "transfer", legacyCents: 30000, orderCents: 30000,
      } } },
    }))).toMatchObject({ salesCents: 0, coverage: { complete: true } });
  });
});

it("keeps cash-only reconciliation outstanding without blocking a proven operating close", () => {
  const month = { year: 2026, month: 11 };
  const legacy = order({ id: "order-paid5", orderStatus: "delivered", paymentStatus: "paid", deposit: 100,
    items: [{ productName: "Pieza", quantity: 1, subtotal: 100, unitPrice: 100, cost: 30 }],
  });
  const evidence = {
    startsIn: "2026-11",
    orders: { [legacy.id]: { kind: "settled" as const, date: "2026-11", orderCents: 10000, legacyCents: 10000 } },
    retainedCosts: {}, expenses: {},
    pending: [{ period: "2026-11", reference: "corte-1", reason: "Falta el cobro fechado", scope: "collections" as const }],
  };
  const close = monthlyClose(inputs({ month, orders: [legacy], settlementEvidence: evidence }));
  expect(close).toMatchObject({
    salesCents: 10000, collectionsCents: 0, coverage: { complete: true },
    settlement: { reconciliationNotes: [{ reference: "corte-1", reason: "Falta el cobro fechado" }] },
  });
  expect(close.coverage.unconfirmedCollections).toHaveLength(1);

  const withoutSettlement = monthlyClose(inputs({
    month, orders: [legacy], settlementEvidence: { ...evidence, orders: {} },
  }));
  expect(withoutSettlement).toMatchObject({ salesCents: 0, coverage: { complete: true } });
});

describe("monthlyClose #773 — la fecha comercial no alimenta el reconocimiento", () => {
  const deliveredOrder = (id: string, extra: Partial<Order>): Order => order({
    id,
    orderStatus: "delivered",
    items: [{ lineId: `${id}_L0`, productId: "p1", productName: "Pinza", quantity: 2, unitPrice: 100, subtotal: 200 }],
    deliveries: [{
      id: `${id}-d1`,
      orderId: id,
      storeId: "s1",
      deliveredAt: "2026-12-10",
      recordedAt: "2026-12-10T16:00:00.000Z",
      by: "u1",
      lines: [{ productId: "p1", quantity: 2 }],
    }],
    ...extra,
  });

  it("el resultado del cierre es idéntico con y sin commercialDate (caso negativo F3)", () => {
    const base = deliveredOrder("o1", {});
    const withCommercial = deliveredOrder("o1", {
      // Declarada en OTRO mes: si el cierre la leyera, la venta cambiaría de periodo.
      commercialDate: "2026-11-15",
      commercialDateEdits: [{ from: null, to: "2026-11-15", reason: "Captura tardía", by: "u1", at: "2026-12-11T00:00:00.000Z" }],
    });
    const a = monthlyClose(inputs({ orders: [base], paymentsByOrder: { o1: [payment("pay1", 20000, "2026-12-10")] } }));
    const b = monthlyClose(inputs({ orders: [withCommercial], paymentsByOrder: { o1: [payment("pay1", 20000, "2026-12-10")] } }));
    expect(b).toEqual(a);
    // Y la venta efectivamente quedó atribuida por la ENTREGA de diciembre.
    expect(a.salesCents).toBe(20000);
    expect(a.details.sales).toHaveLength(1);
  });
});

// #655 — a purchase ticket without a payment method is a PENDING state the
// close surfaces: never counted as cash, never zero, and the outlay's month
// attribution does not depend on the classification.
describe("#655 — tickets sin forma de pago en el cierre", () => {
  const deliveredOrder = () => order({
    id: "o1",
    orderStatus: "delivered",
    items: [{ lineId: "l1", productId: "p_legado", productName: "Aro plata", quantity: 1, unitPrice: 150, subtotal: 150, cost: 80 }],
    deliveries: [{
      id: "d1", orderId: "o1", storeId: "s1",
      deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "u1",
      lines: [{ productId: "p_legado", quantity: 1 }],
    }],
  });

  it("expone el ticket pendiente con su importe exacto y no altera los totales del mes", () => {
    const base = monthlyClose(inputs({ orders: [deliveredOrder()], paymentsByOrder: { o1: [payment("pay1", 20000, "2026-12-10")] } }));
    const withTicket = monthlyClose(inputs({
      orders: [deliveredOrder()],
      paymentsByOrder: { o1: [payment("pay1", 20000, "2026-12-10")] },
      purchases: [
        {
          id: "p1",
          storeId: "s1",
          date: "2026-12-05",
          name: "Compra de surtido",
          tickets: [
            { id: "t1", totalConfirmed: 300, paymentMethod: "cash" },
            { id: "t2", totalConfirmed: 90 },
          ],
        },
      ] as never,
    }));
    // The pending classification changes NO figure in the close.
    expect(withTicket.salesCents).toBe(base.salesCents);
    expect(withTicket.expensesCents).toBe(base.expensesCents);
    expect(withTicket.coverage.purchaseTicketsWithoutMethod).toEqual([
      { purchaseId: expect.any(String), ticketId: "t2", label: "Compra de surtido", amount: 90 },
    ]);
    // Informational: the close stays complete — the debt is real regardless
    // of the method; only its classification is pending.
    expect(withTicket.coverage.complete).toBe(true);
  });

  it("respeta el aislamiento por tienda", () => {
    const close = monthlyClose(inputs({
      purchases: [
        { storeId: "store_otra", date: "2026-12-05", tickets: [{ id: "tX", totalConfirmed: 500 }] },
      ] as never,
    }));
    expect(close.coverage.purchaseTicketsWithoutMethod).toEqual([]);
  });
});

it("#880 scopes pending tickets and respects whole-purchase evidence until individual classification", () => {
  const tickets = Array.from({ length: 28 }, (_, i) => ({ id: String(i), totalConfirmed: 30 }));
  const base = { storeId: "s1", date: "2026-12-05", tickets, paymentMethod: "cash" as const };
  const result = monthlyClose(inputs({ purchases: [
    { ...base, date: "2026-11-01", paymentMethod: undefined },
    base,
    { ...base, id: "mixed", tickets: tickets.slice(0, 2), ticketPaymentMethods: { "0": "cash" } },
  ] }));
  expect(result.coverage.purchaseTicketsWithoutMethod).toEqual([expect.objectContaining({purchaseId:"mixed", ticketId:"1"})]);
});

describe("#880 shipping evidence", () => {
  const base = order({ id: "o1", orderStatus: "ready", paymentStatus: "paid",
    items: [{lineId:"piece", productName:"Pieza", quantity:1, unitPrice:300, subtotal:300, cost:100}] });
  const settlementEvidence = { startsIn: "2026-12", orders: {}, retainedCosts: {}, expenses: {} };
  const date = "2026-12-10";
  it("a direct customer payment outside store records adds neither cost nor expense", () => {
    const result = monthlyClose(inputs({ orders:[base], settlementEvidence, paymentsByOrder:{ o1:[payment("a",300,date)] } }));
    expect(result).toMatchObject({ salesCents:30000, collectionsCents:30000, costCents:10000, expensesCents:0, operatingResultCents:20000 });
  });
  it("a store-paid shipment recorded as an expense is deducted once", () => {
    const result = monthlyClose(inputs({ orders:[base], settlementEvidence, paymentsByOrder:{ o1:[payment("a",300,date)] },
      expenses:[{id:"courier",storeId:"s1",date,category:"operation",amount:90,createdAt:date,updatedAt:date}] }));
    expect(result).toMatchObject({ salesCents:30000, collectionsCents:30000, costCents:10000, expensesCents:9000, operatingResultCents:11000 });
  });
  it("an intermediary receipt without payer evidence stays traceable and never implies a free product", () => {
    const courier = { ...base, items:[...base.items!,{lineId:"fee", productName:"Uber Moto",quantity:1,unitPrice:90,subtotal:90}] };
    const result = monthlyClose(inputs({ orders:[courier], settlementEvidence, paymentsByOrder:{ o1:[payment("a",390,date)] } }));
    expect(result).toMatchObject({ collectionsCents:39000, costCents:10000, expensesCents:0, coverage:{complete:true, linesWithoutCost:[{orderId:"o1",lineId:"fee"}]} });
  });
});

describe("#880 confirmed customer-paid shipping", () => {
  const shipping = { lineId: "fee", productName: "Uber Moto", quantity: 1, unitPrice: 90, subtotal: 90 };
  const proof = { storeId: "s1", lineId: "fee", description: "Uber Moto", quantity: 1,
    amountCents: 9000, orderCents: 39000, sourceRef: "#880 PO" };
  function calculate(evidence: typeof proof & { treatment?: "pass_through" } = proof, line = shipping) {
    return monthlyClose(inputs({
      orders: [order({id:"o1", orderStatus:"ready", paymentStatus:"paid", items:[
        { ...shipping, lineId:"piece", productName:"Pieza", unitPrice:300, subtotal:300, cost:100 }, line,
      ]})],
      paymentsByOrder:{o1:[payment("a",390,"2026-12-10")]},
      settlementEvidence:{startsIn:"2026-12", orders:{}, retainedCosts:{}, expenses:{}, customerPaidShipping:{o1:evidence}},
    }));
  }
  it("excludes only the service from merchandise costs without a zero-cost posting", () => {
    const result = calculate();
    expect(result.coverage.linesWithoutCost).toEqual([]);
    expect(result.coverage.customerPaidShipping).toEqual([{ orderId:"o1", lineId:"fee", reference:expect.any(String), productName:"Uber Moto", amountCents:9000 }]);
    expect(result.coverage.complete).toBe(true);
    expect(result.coverage.unreadableData[0].reason).toContain("conciliar");
    expect(result.details.costs).toHaveLength(1);
    expect(result).toMatchObject({salesCents:39000, collectionsCents:39000, costCents:10000, expensesCents:0});
  });
  it("keeps the transfer and settles the full order but only recognizes merchandise with explicit pass-through evidence", () => {
    const raw = order({id:"o1", orderStatus:"delivered", paymentStatus:"unpaid", paymentsReceivedCents:39000,
      items:[{ ...shipping, lineId:"piece", productName:"Pieza", unitPrice:300, subtotal:300, cost:100 },shipping]});
    const loaded = migrateOrder(raw);
    expect(loaded.paymentStatus).toBe("paid");
    expect(orderTotals(loaded)).toMatchObject({paid:390,balance:0});
    const result = monthlyClose(inputs({
      orders:[loaded], paymentsByOrder:{o1:[{...payment("a",390,"2026-12-10"),method:"transfer",amountCents:39000}]},
      settlementEvidence:{startsIn:"2026-12",orders:{},retainedCosts:{},expenses:{},
        customerPaidShipping:{o1:{...proof, treatment:"pass_through"}}},
    }));
    expect(result).toMatchObject({salesCents:30000, collectionsCents:39000, costCents:10000,
      expensesCents:0, grossMarginCents:20000, operatingResultCents:20000, coverage:{complete:true,linesWithoutCost:[]},
      collectionsByMedium:{transferCents:39000,cashCents:0}});
    expect(result.details.sales.map(row=>row.amountCents)).toEqual([30000]);
    expect(result.details.collections.map(row=>row.amountCents)).toEqual([39000]);
    expect(result.salesByChannel[0].totalCents).toBe(30000);
  });
  it("a documented direct shipment outside the charged amount needs no cost or classification", () => {
    const result = monthlyClose(inputs({
      orders:[order({id:"o1", orderStatus:"ready", paymentStatus:"paid", items:[
        { ...shipping, lineId:"piece", productName:"Pieza", unitPrice:300, subtotal:300, cost:100 },
        { ...shipping, unitPrice:0, subtotal:0 },
      ]})],
      paymentsByOrder:{o1:[payment("a",300,"2026-12-10")]},
      settlementEvidence:{startsIn:"2026-12",orders:{},retainedCosts:{},expenses:{},
        customerPaidShipping:{o1:{...proof,amountCents:0,orderCents:30000}}},
    }));
    expect(result).toMatchObject({salesCents:30000, collectionsCents:30000, costCents:10000,
      expensesCents:0, operatingResultCents:20000, coverage:{complete:true,linesWithoutCost:[]}});
    expect(result.details.costs).toHaveLength(1);
  });
  it.each([{storeId:"other"}, {lineId:"piece"}, {description:"Otro"}, {quantity:2}, {amountCents:8999},
    {orderCents:39001}, {sourceRef:" "}])("rejects unmatched evidence %o", change => {
    const result = calculate({...proof, treatment:"pass_through", ...change});
    expect(result.coverage.complete).toBe(true);
    expect(result.salesCents).toBe(39000);
    expect(result.collectionsCents).toBe(39000);
  });
});

it("#880 recognizes merchandise only at full settlement across periods with multiple third parties", () => {
  const loaded = migrateOrder(order({id:"o1",orderStatus:"ready",items:[
    {lineId:"goods",productName:"Mercancía",quantity:1,unitPrice:300,subtotal:300,cost:100},
    ...["Mensajería","Servicio externo"].map((productName,i)=>({lineId:"s"+i,productName,quantity:1,unitPrice:30,subtotal:30,thirdPartyCollection:true as const})),
  ]}));
  const data = inputs({orders:[loaded],paymentsByOrder:{o1:[payment("a",100,"2026-11-10"),payment("b",260,"2026-12-02")]},
    settlementEvidence:{startsIn:"2026-11",orders:{},expenses:{},retainedCosts:{}}});
  expect(monthlyClose({...data,month:{year:2026,month:11}})).toMatchObject({collectionsCents:10000,salesCents:0});
  expect(monthlyClose(data)).toMatchObject({salesCents:30000,collectionsCents:26000,costCents:10000,
    expensesCents:0,operatingResultCents:20000,coverage:{complete:true}});
  expect(orderTotals(loaded).estimatedTotal).toBe(360);
});

it("#880 prevents retroactive changes to third-party amounts and rejects catalog lines", () => {
  const fee = { lineId: "fee", productName: "Servicio", quantity: 1, unitPrice: 20, subtotal: 20, thirdPartyCollection: true as const };
  const paid = order({ id: "o1", paymentsReceivedCents: 2000, items: [fee] });
  expect(() => validateThirdPartyCollections(paid, paid)).not.toThrow();
  expect(() => validateThirdPartyCollections(paid, order({ id: "o1", items: [] }))).toThrow();
  expect(() => validateThirdPartyCollections(paid, order({ id: "o1", items: [{ ...fee, unitPrice: 21 }] }))).toThrow();
  expect(() => validateThirdPartyCollections(undefined, order({ id: "o1", items: [{ ...fee, productId: "sku" }] }))).toThrow();
});

describe("#923 · partner settlement", () => {
  const sale = order({ id: "o1", orderStatus: "delivered", paymentsReceivedCents: 8000,
    partner: { percentMicros: 20000000, grossCents: 10000, commissionCents: 2000 },
    items: [{ productName: "Pieza", cost: 50, quantity: 1, unitPrice: 100, subtotal: 100 }] });
  const close = (month: number, item = sale) => monthlyClose(inputs({ month: { year: 2026, month },
    orders: [item], settlementEvidence: { startsIn: "2026-10", orders: {}, expenses: {}, retainedCosts: {} },
    paymentsByOrder: { o1: [payment("a", 30, "2026-11-20"), payment("b", 50, "2026-12-04")] } }));
  it("keeps zero-net sales unverified in the delivery period without inventing receipts", () => {
    const item = { ...sale, partner: { percentMicros: 100000000, grossCents: 10000, commissionCents: 10000 },
      paymentsReceivedCents: 0, deliveries: [{ id: "d", orderId: sale.id, storeId: "s1", by: "u",
        deliveredAt: "2026-12-01", recordedAt: "2026-12-01T18:00:00Z", lines: [{ productId: "p", quantity: 1 }] }] };
    const data = inputs({ orders: [item], paymentsByOrder: { o1: [] },
      settlementEvidence: { startsIn: "2026-10", orders: {}, expenses: {}, retainedCosts: {} } });
    expect(monthlyClose(data)).toMatchObject({ salesCents: 0, collectionsCents: 0, expensesCents: 0,
      coverage: { complete: true, unreadableData: [{ orderId: "o1", reason: expect.stringMatching(/sin neto/) }] } });
    expect(monthlyClose({ ...data, month: { year: 2026, month: 11 } }).coverage.complete).toBe(true);
  });

  it("recognizes settled credit exactly once and never in cash", () => {
    const item = { ...sale, paymentsReceivedCents: 3000, creditAppliedCents: 5000, creditLedger: [
      { id: "credit", kind: "application" as const, amountCents: 5000, fromOrderId: "source", at: "2026-12-02T20:00:00Z", by: "u" },
    ] };
    const data = inputs({ orders: [item], paymentsByOrder: { o1: [payment("a", 30, "2026-11-20")] },
      settlementEvidence: { startsIn: "2026-10", orders: {}, expenses: {}, retainedCosts: {} } });
    expect(monthlyClose(data)).toMatchObject({ salesCents: 10000, collectionsCents: 0, expensesCents: 2000,
      operatingResultCents: 3000, coverage: { complete: true } });
  });

  it("recognizes gross, cost and one noncash commission only at net settlement", () => {
    expect(close(11)).toMatchObject({ salesCents: 0, expensesCents: 0, collectionsCents: 3000,
      settlement: { advanceCents: 3000, receivablesCents: 5000 } });
    expect(close(12)).toMatchObject({ salesCents: 10000, costCents: 5000, grossMarginCents: 5000,
      expensesCents: 2000, operatingResultCents: 3000, collectionsCents: 5000, coverage: { complete: true } });
    expect(close(12, { ...sale, paymentsReceivedCents: 8001 })).toMatchObject({
      salesCents: 0, expensesCents: 0, coverage: { complete: true },
    });
    expect(close(12).details.expenses).toMatchObject([{ orderId: "o1", amountCents: -2000 }]);
    expect(close(12, { ...sale, orderStatus: "cancelled" })).toMatchObject({ salesCents: 0, expensesCents: 0 });
    expect(close(12, { ...sale, items: [{ ...sale.items![0], cost: undefined }] }).coverage.complete).toBe(true);
    expect(close(12, { ...sale, partner: { ...sale.partner!, commissionCents: 0 } }).coverage.complete).toBe(true);
  });
});

it("#923 debits the commission once in delivery-basis closes too", () => {
  const sale = order({ id: "o1", orderStatus: "delivered", partner: { percentMicros: 20000000, grossCents: 10000, commissionCents: 2000 },
    items: [{ productId: "p", productName: "Pieza", cost: 50, quantity: 1, unitPrice: 100, subtotal: 100 }],
    deliveries: [{ id: "d", orderId: "o1", storeId: "s1", by: "u", deliveredAt: "2026-12-01",
      recordedAt: "2026-12-01T18:00:00Z", lines: [{ productId: "p", quantity: 1 }] }] });
  expect(monthlyClose(inputs({ orders: [sale] }))).toMatchObject({
    salesCents: 10000, costCents: 5000, expensesCents: 2000, operatingResultCents: 3000, collectionsCents: 0,
  });
});
