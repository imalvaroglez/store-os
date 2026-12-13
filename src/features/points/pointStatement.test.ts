// #774 — unit tests for the point statement model. Expected figures are
// computed from the business rules and seed data, never from the model.
import { describe, expect, it } from "vitest";
import { buildPointStatement, pointStatementWhatsAppText } from "./pointStatement";
import type { Order, PointEntry, PointOperation } from "../../types";

const baseEntry = (over: Partial<PointEntry> & Pick<PointEntry, "id" | "pointId" | "productId">): PointEntry => ({
  storeId: "store-1",
  productName: "Blusa",
  entryDate: "2026-12-01",
  quantity: 5,
  consumedQty: 0,
  markedPriceCents: 10000,
  ...over,
} as PointEntry);

const baseCorte = (over: Partial<PointOperation> & Pick<PointOperation, "id" | "pointId">): PointOperation => ({
  storeId: "store-1",
  kind: "corte",
  confirmedBy: "op-1",
  confirmedAt: "2026-12-05T10:00:00.000Z",
  status: "cobrado",
  ...over,
} as PointOperation);

const baseOrder = (over: Partial<Order> & Pick<Order, "id">): Order => ({
  storeId: "store-1",
  orderStatus: "confirmed",
  createdAt: "2026-12-06T12:00:00.000Z",
  items: [{ productId: "p1", name: "Blusa", quantity: 2, unitPriceCents: 10000 }],
  payments: [],
  ...over,
} as unknown as Order);

describe("buildPointStatement (#774)", () => {
  it("separa existencias, reservadas y por surtir sin mezclar cifras", () => {
    const entries = [
      baseEntry({ id: "e1", pointId: "pt1", productId: "p1", consumedQty: 2 }), // 3 left
      baseEntry({ id: "e2", pointId: "pt1", productId: "p2", productName: "Falda", consumedQty: 5 }), // sold out, stays named
    ];
    const operations = [
      baseCorte({
        id: "c1",
        pointId: "pt1",
        status: "pendiente_de_cobro",
        lines: [{ productId: "p2", markedPriceCents: 10000, soldQty: 5 }],
      }),
    ];
    const statement = buildPointStatement({
      pointId: "pt1",
      storeId: "store-1",
      entries,
      operations,
      orders: [baseOrder({ id: "o1", convertedToPointId: undefined })],
      now: "2026-12-12T20:00:00.000Z",
    });
    expect(statement.onHand).toEqual([{ key: "p1|", label: "Blusa", quantity: 3 }]);
    expect(statement.onHandUnits).toBe(3);
    expect(statement.reserved).toEqual([{ key: "p2|", label: "Falda", quantity: 5 }]);
    expect(statement.reservedUnits).toBe(5);
    expect(statement.pendingSurtido).toEqual([
      { orderId: "o1", reference: expect.any(String), customerName: null, createdAt: "2026-12-06T12:00:00.000Z", pieces: 2 },
    ]);
    expect(statement.pendingSurtidoUnits).toBe(2);
    expect(statement.asOf).toBe("2026-12-12");
  });

  it("aislamiento: ignora entradas y cortes de OTRO punto (negativo #774)", () => {
    const statement = buildPointStatement({
      pointId: "pt1",
      storeId: "store-1",
      entries: [baseEntry({ id: "e-other", pointId: "pt2", productId: "p9", productName: "Ajena" })],
      operations: [
        baseCorte({
          id: "c-other",
          pointId: "pt2",
          status: "pendiente_de_cobro",
          lines: [{ productId: "p9", markedPriceCents: 1, soldQty: 4 }],
        }),
      ],
      orders: [],
      now: "2026-12-12T20:00:00.000Z",
    });
    expect(statement.onHand).toEqual([]);
    expect(statement.onHandUnits).toBe(0);
    expect(statement.reserved).toEqual([]);
    expect(statement.reservedUnits).toBe(0);
  });

  it("reservadas excluye cortes cobrados y anulados (las anuladas devolvieron piezas)", () => {
    const entries = [baseEntry({ id: "e1", pointId: "pt1", productId: "p1", quantity: 4, consumedQty: 2 })];
    const operations = [
      baseCorte({ id: "c-paid", pointId: "pt1", status: "cobrado", lines: [{ productId: "p1", markedPriceCents: 100, soldQty: 2 }] }),
      baseCorte({ id: "c-annulled", pointId: "pt1", status: "anulado", lines: [{ productId: "p1", markedPriceCents: 100, soldQty: 2 }] }),
    ];
    const statement = buildPointStatement({ pointId: "pt1", entries, operations, orders: [], now: "2026-12-12T20:00:00.000Z" });
    expect(statement.reserved).toEqual([]);
    expect(statement.onHandUnits).toBe(2);
  });

  it("por surtir excluye pedidos convertidos y pedidos totalmente entregados", () => {
    const converted = baseOrder({ id: "o-conv", convertedToPointId: "pt1" });
    const delivered = baseOrder({
      id: "o-del",
      orderStatus: "delivered",
      deliveries: [
        {
          id: "d1",
          orderId: "o-del",
          storeId: "store-1",
          deliveredAt: "2026-12-07",
          recordedAt: "2026-12-07T10:00:00.000Z",
          by: "op-1",
          lines: [{ productId: "p1", quantity: 2 }],
        },
      ],
    });
    const statement = buildPointStatement({ pointId: "pt1", entries: [], operations: [], orders: [converted, delivered], now: "2026-12-12T20:00:00.000Z" });
    expect(statement.pendingSurtido).toEqual([]);
    expect(statement.pendingSurtidoUnits).toBe(0);
  });
});

describe("pointStatementWhatsAppText (#774)", () => {
  it("refleja exactamente los tres bloques con sus totales", () => {
    const statement = buildPointStatement({
      pointId: "pt1",
      storeId: "store-1",
      entries: [baseEntry({ id: "e1", pointId: "pt1", productId: "p1", quantity: 3 })],
      operations: [],
      orders: [],
      now: "2026-12-12T20:00:00.000Z",
    });
    const text = pointStatementWhatsAppText(statement, "Mostrador centro");
    expect(text).toContain("*Extracto de inventario — Mostrador centro*");
    expect(text).toContain("Corte al 2026-12-12");
    expect(text).toContain("*Existencias*");
    expect(text).toContain("• Blusa — 3");
    expect(text).toContain("Reservadas (vendidas por cobrar): 0");
    expect(text).toContain("Sin piezas reservadas");
    expect(text).toContain("Por surtir: 0 pieza(s) de 0 pedido(s)");
  });
});
