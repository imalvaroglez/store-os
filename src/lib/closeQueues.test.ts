import { describe, expect, it } from "vitest";
import { pendingQueues, type QueueInputs } from "./closeQueues";
import type { Customer, Order } from "../types";

// #457 — the review QUEUE: grouped by cause, with classification (periodo por
// determinar vs afecta este mes), counts that never claim false zeros, and
// deep links to the origin entity. Derived from the SAME coverage data the
// dashboard shows — no second source of truth.

const NOW = "2026-11-14T10:00:00.000Z";
const order = (id: string, extra: Partial<Order> = {}): Order => ({
  id, storeId: "s1", customerId: "c1",
  items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 300, subtotal: 300 }],
  deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid",
  createdAt: NOW, updatedAt: NOW, ...extra,
} as Order);

const customers: Customer[] = [
  { id: "c1", storeId: "s1", name: "Lucía", createdAt: NOW, updatedAt: NOW },
] as Customer[];

const inputs = (over: Partial<QueueInputs> = {}): QueueInputs => ({
  storeId: "s1",
  month: { year: 2026, month: 11 },
  coverage: {
    deliveredWithoutDate: [
      { orderId: "order_demo01", reference: "#DEMO01" },
      { orderId: "order_demo02", reference: "#DEMO02" },
    ],
    linesWithoutCost: [
      { orderId: "order_nov5", reference: "#NOV5", productName: "Accesorio demo", quantity: 2 },
    ],
    unconfirmedCollections: [
      { orderId: "order_nov5", reference: "#NOV5", paymentId: "pay_x", amountCents: 17000 },
    ],
    deliveredWithoutLine: [],
    unreadableData: [],
    linesWithInheritedCost: [],
    unreadableExpenses: [],
    pointCortesWithoutCost: [],
    pendingPointAdjustments: [],
    purchaseTicketsWithoutMethod: [],
    complete: false,
  },
  orders: [
    order("order_demo01", { customerId: "c1", orderStatus: "delivered" }),
    order("order_demo02", { customerId: "c9", orderStatus: "delivered" }),
    order("order_nov5"),
  ],
  customers,
  ...over,
});

describe("pendingQueues (#457)", () => {
  it("tres colas con conteo por revisar y clasificación de afectación del mes", () => {
    const queues = pendingQueues(inputs());
    expect(queues.pedidosSinFecha.total).toBe(2);
    expect(queues.cobrosSinFecha.total).toBe(1);
    expect(queues.sinCosto.total).toBe(2); // PIEZAS (quantity 2), no líneas — mismo número que el dashboard
    // «X atribuibles aún al mes» = DESCONOCIDO mientras no haya evidencia:
    // jamás un «0 afectan noviembre» sin prueba.
    expect(queues.pedidosSinFecha.mesDesconocido).toBe(2);
    expect(queues.pedidosSinFecha.atribuidosAlMes).toBe(0);
  });

  it("cada fila habla humano: folio + clienta cuando existe + concepto, y lleva enlace al origen", () => {
    const queues = pendingQueues(inputs());
    const row = queues.pedidosSinFecha.rows[0];
    expect(row).toMatchObject({ reference: "#DEMO01", customerName: "Lucía", linkPath: "/pedidos/order_demo01/ver" });
    expect(row.concept).toMatch(/Entregado legacio|entregado legado|Fecha efectiva desconocida/i);
    // Clienta desconocida no deja el campo vacío-engadoso.
    expect(queues.pedidosSinFecha.rows[1].customerName).toBe("Sin clienta");
    const cobro = queues.cobrosSinFecha.rows[0];
    expect(cobro).toMatchObject({ reference: "#NOV5", amountCents: 17000, concept: /sin fecha/i, linkPath: "/pedidos/order_nov5/ver" });
    const costo = queues.sinCosto.rows[0];
    expect(costo).toMatchObject({ reference: "#NOV5", productName: "Accesorio demo", quantity: 2, linkPath: "/pedidos/order_nov5/ver" });
  });

  it("búsqueda y filtros de estado/afectación operan sobre las filas", () => {
    const queues = pendingQueues(inputs());
    expect(queues.pedidosSinFecha.rows.filter((r) => r.customerName.includes("Lucía"))).toHaveLength(1);
    expect(queues.cobrosSinFecha.rows.filter((r) => r.status === "pendiente")).toHaveLength(1);
  });

  it("aislamiento por tienda: pedidos de otra tienda no alimentan la cola", () => {
    const foreign = order("order_for", { storeId: "otra", orderStatus: "delivered" });
    const queues = pendingQueues(inputs({
      coverage: { ...inputs().coverage, deliveredWithoutDate: [{ orderId: "order_for", reference: "#FOR" }] },
      orders: [foreign],
    }));
    expect(queues.pedidosSinFecha.total).toBe(0);
  });

  it("#880 — una excepción sin pedido de origen entra a la cola SIN deep link (nunca /pedidos//ver)", () => {
    const queues = pendingQueues(inputs({
      coverage: { ...inputs().coverage, unreadableData: [{ orderId: "", reference: "ref_sin_origen", reason: "Confirmación de fecha de cobro sin pedido de origen (pay_9)." }] },
      orders: [order("order_demo01")],
    }));
    const row = queues.evidenciaPendiente.rows.find((r) => r.orderId === "");
    expect(row).toBeTruthy();
    expect(row!.linkPath).toBe("");
  });
});

describe("#457 r2 — deep links y conteo por piezas", () => {
  it("pedidos y cobros enlazan al PEDIDO exacto (la cola nunca re-busca el folio)", () => {
    const queues = pendingQueues(inputs());
    for (const row of [...queues.pedidosSinFecha.rows, ...queues.cobrosSinFecha.rows]) {
      expect(row.linkPath).toBe(`/pedidos/${row.orderId}/ver`);
    }
  });

  it("#716 identifica el anticipo heredado de un pedido convertido como excepción de conciliación", () => {
    const source = order("order_converted_legacy", { convertedToPointId: "s1__mostrador", deposit: 150 });
    const queues = pendingQueues(inputs({
      coverage: {
        ...inputs().coverage,
        unconfirmedCollections: [{
          orderId: source.id,
          reference: "#CONV",
          paymentId: "anticipo_sin_recibo",
          amountCents: 15000,
          convertedOrder: true,
        }],
      },
      orders: [source],
    }));
    expect(queues.cobrosSinFecha.rows).toContainEqual(expect.objectContaining({
      orderId: source.id,
      amountCents: 15000,
      concept: expect.stringContaining("conciliación"),
      // #457 r2 deep link: consult the read-only view (#668), like every queue row.
      linkPath: `/pedidos/${source.id}/ver`,
    }));
  });

  it("dos cobros sin fecha del MISMO pedido: paymentId distingue filas y keys", () => {
    const two = pendingQueues({
      ...inputs(),
      coverage: {
        ...inputs().coverage,
        unconfirmedCollections: [
          { orderId: "order_nov5", reference: "#NOV5", paymentId: "pay_1", amountCents: 17000 },
          { orderId: "order_nov5", reference: "#NOV5", paymentId: "pay_2", amountCents: 5000 },
        ],
      },
    });
    expect(two.cobrosSinFecha.rows.map((r) => r.paymentId)).toEqual(["pay_1", "pay_2"]);
    expect(two.cobrosSinFecha.total).toBe(2);
  });
});

// #629 — the queue labels the ESTIMATED reference (promised date) of a legacy
// delivered order, and says so when there is none. Never a verified date.
describe("#629 — referencia estimada en la cola de pedidos sin fecha", () => {
  it("con fecha prometida, el renglón anuncia la referencia estimada; sin ella, «sin referencia estimada»", () => {
    const order = (promisedDate?: string): Order => ({
      id: "o1", storeId: "s1", customerId: "c1", items: [], deposit: 0,
      orderStatus: "delivered", paymentStatus: "unpaid",
      createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
      ...(promisedDate ? { promisedDate } : {}),
    });
    const queuesOf = (orders: Order[]) => pendingQueues({
      storeId: "s1", month: { year: 2026, month: 12 },
      coverage: {
        deliveredWithoutDate: [{ orderId: "o1", reference: "#O1" }],
        linesWithoutCost: [], unconfirmedCollections: [], deliveredWithoutLine: [],
        unreadableData: [], unreadableExpenses: [], linesWithInheritedCost: [],
        pointCortesWithoutCost: [], pendingPointAdjustments: [], purchaseTicketsWithoutMethod: [], complete: false,
      },
      orders,
      customers: [],
    });
    const conPromesa = queuesOf([order("2026-12-05")]).pedidosSinFecha.rows[0];
    expect(conPromesa.concept).toContain("referencia estimada: fecha prometida 2026-12-05");
    expect(conPromesa.affectsMonth).toBe("desconocido");
    const sinPromesa = queuesOf([order(undefined)]).pedidosSinFecha.rows[0];
    expect(sinPromesa.concept).toContain("sin referencia estimada");
  });
});

// #633 B3 (devolución Testing 13-dic): every impediment queue carries its OWN
// rows — unreadable evidence, delivered-without-line pieces and point cuts
// without cost never open an empty sheet.
describe("#633 B3 — colas propias de evidencia y cortes", () => {
  it("evidenciaPendiente junta ilegibles y entregas sin línea con sus conceptos", () => {
    const inputs: QueueInputs = {
      storeId: "s1", month: { year: 2026, month: 11 },
      coverage: {
        deliveredWithoutDate: [], linesWithoutCost: [], unconfirmedCollections: [],
        unreadableData: [{ orderId: "o1", reference: "#A", reason: "Liquidación histórica pendiente de acreditar" }],
        deliveredWithoutLine: [{ orderId: "o2", reference: "#B", quantity: 3 }],
        linesWithInheritedCost: [], unreadableExpenses: [],
        pointCortesWithoutCost: [], pendingPointAdjustments: [], purchaseTicketsWithoutMethod: [], complete: false,
      },
      orders: [], customers: [],
    };
    const queues = pendingQueues(inputs);
    expect(queues.evidenciaPendiente.rows).toHaveLength(2);
    expect(queues.evidenciaPendiente.rows.some((row) => row.concept.includes("Liquidación histórica"))).toBe(true);
    expect(queues.evidenciaPendiente.rows.some((row) => row.quantity === 3)).toBe(true);
  });

  it("counts mixed exceptions as rows and only reports verified piece counts", () => {
    const input = inputs();
    input.coverage.pointCortesWithoutCost = [3, -2, NaN, 0].map((pendingUnits, index) => ({
      corteId: String(index), pendingUnits,
    }));
    const queue = pendingQueues(input).cortesSinCosto;
    expect(queue.total).toBe(4);
    expect(queue.rows.map(row => row.quantity)).toEqual([3, undefined, undefined, undefined]);
    for (const row of queue.rows.slice(1, 3)) expect(row.concept).toContain("cantidad ilegible");
    expect(queue.rows[3].concept).toContain("importe");
  });

  it("cortesSinCosto lista cada corte con punto y piezas pendientes", () => {
    const inputs: QueueInputs = {
      storeId: "s1", month: { year: 2026, month: 11 },
      coverage: {
        deliveredWithoutDate: [], linesWithoutCost: [], unconfirmedCollections: [],
        unreadableData: [], deliveredWithoutLine: [],
        linesWithInheritedCost: [], unreadableExpenses: [],
        pointCortesWithoutCost: [
          { corteId: "corte-1", pointId: "plaza", pointName: "Plaza", pendingUnits: 2 },
          { corteId: "corte-2", pendingUnits: 5 },
        ],
        pendingPointAdjustments: [], purchaseTicketsWithoutMethod: [], complete: false,
      },
      orders: [], customers: [],
    };
    const queues = pendingQueues(inputs);
    expect(queues.cortesSinCosto.rows).toHaveLength(2);
    expect(queues.cortesSinCosto.total).toBe(7);
    expect(queues.cortesSinCosto.mesDesconocido).toBe(0);
    expect(queues.cortesSinCosto.rows.map(row => row.affectsMonth)).toEqual(["si", "si"]);
    expect(queues.cortesSinCosto.rows[0].customerName).toBe("Plaza");
    expect(queues.cortesSinCosto.rows[0].linkPath).toBe("/ventas/puntos/plaza?corte=corte-1");
    expect(queues.cortesSinCosto.rows[1].customerName).toBe("Punto de venta"); // sin nombre legible, nunca inventado
    expect(queues.cortesSinCosto.rows[0].concept).toContain("2");
  });
});
