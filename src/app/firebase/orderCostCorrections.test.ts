import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUser } from "./auth";
import type { Order, OrderDelivery } from "../../types";

// #915 — transaction-level contract of cost corrections on delivered lines.
// Same mock discipline as orderPriceCorrections.test.ts; refs carry their
// path so the sealed-period barrier reads (closes/*, closeRefs/*) can be
// answered per test.
const tx = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), update: vi.fn() }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  doc: vi.fn((_db: unknown, col: string, id: string) => ({ path: `${col}/${id}` })),
  runTransaction: vi.fn((_db, run) => run(tx)),
}));
import { saveOrderWithStockTx, PriceCorrectionError } from "./firestoreData";
import { orderProfitBreakdown } from "../../lib/saleProfit";
import { orderTotals } from "../../lib/orders";

const user = { uid: "fer", role: "member" } as AppUser;

const deliveries: OrderDelivery[] = [{
  id: "d1", orderId: "o915", storeId: "s1", deliveredAt: "2026-12-05",
  recordedAt: "2026-12-05T20:00:00.000Z", by: "fer",
  lines: [{ productId: "p1", quantity: 1 }],
}];

function fixture(raw: Partial<Order> = {}): Order {
  return {
    id: "o915", storeId: "s1", customerId: "c1", deposit: 0,
    items: [{ lineId: "l1", productId: "p1", productName: "Arracada", quantity: 2, unitPrice: 875, subtotal: 1750, cost: 500 }],
    orderStatus: "delivered", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
    deliveries,
    ...raw,
  } as Order;
}
function recost(order: Order, cost: number): Order {
  return { ...order, items: [{ ...order.items[0], cost }] };
}
function seed(order: Order, closesExist = false) {
  tx.get.mockImplementation(async (ref: { path: string }) => {
    if (ref.path === "orders/o915") return { exists: () => true, data: () => order };
    if (ref.path.startsWith("closes/") || ref.path.startsWith("closeRefs/")) return { exists: () => closesExist, data: () => ({}) };
    return { exists: () => false, data: () => undefined };
  });
}
const written = () => tx.set.mock.calls[0]?.[1] as Record<string, unknown>;
const corrections = () => written()?.costCorrections as Array<Record<string, unknown>>;

beforeEach(() => vi.clearAllMocks());

describe("#915 corrección de costo en líneas entregadas", () => {
  it("A) entregado, costo 500→480 con motivo → guarda, firma la corrección y conserva el precio y la entrega", async () => {
    seed(fixture());
    const result = await saveOrderWithStockTx(user, recost(fixture(), 480), 0, "edit-1", {
      costCorrectionNote: "El costo real era $480, se capturó $500",
    });
    expect(result.order.items[0].cost).toBe(480);
    expect(result.order.items[0].unitPrice).toBe(875);
    expect(result.order.deliveries).toEqual(deliveries);
    expect(corrections()).toHaveLength(1);
    expect(corrections()[0]).toMatchObject({
      lineId: "l1", fromUnitCost: 500, toUnitCost: 480, deltaCents: -4000,
      reason: "El costo real era $480, se capturó $500", by: "fer",
    });
    // Solo costo: el dinero (total, cobros, saldo) queda intacto.
    expect(orderTotals(result.order)).toMatchObject({ estimatedTotal: 1750, paid: 0, balance: 1750 });
    expect(result.stock).toEqual([]);
  });

  it("A-neg) sin motivo no escribe NADA y explica qué falta", async () => {
    seed(fixture());
    await expect(saveOrderWithStockTx(user, recost(fixture(), 480), 0, "edit-2"))
      .rejects.toBeInstanceOf(PriceCorrectionError);
    expect(tx.set).not.toHaveBeenCalled();
  });

  it("B) la ganancia estimada se recalcula con el costo corregido", async () => {
    seed(fixture());
    const result = await saveOrderWithStockTx(user, recost(fixture(), 480), 0, "edit-3", {
      costCorrectionNote: "Costo capturado por error",
    });
    // (875 − 480) × 2 = 790 → 79000 centavos.
    expect(orderProfitBreakdown(result.order, [])?.profitCents).toBe(79000);
  });

  it("C) periodo sellado: el mes con cierre autorizado NO se recuesta (fail closed)", async () => {
    seed(fixture(), true);
    await expect(saveOrderWithStockTx(user, recost(fixture(), 480), 0, "edit-4", {
      costCorrectionNote: "Ya con cierre",
    })).rejects.toThrow(/cierre autorizado/);
    expect(tx.set).not.toHaveBeenCalled();
  });

  it("D) pedido sin entregas: el costo fluye sin fricción ni registros nuevos", async () => {
    const plain = fixture({ deliveries: undefined, orderStatus: "confirmed" });
    seed(plain);
    const result = await saveOrderWithStockTx(user, recost(plain, 480), 0, "edit-5");
    expect(result.order.items[0].cost).toBe(480);
    expect(result.order.costCorrections).toBeUndefined();
  });

  it("E) reintentos: re-guardar el costo ya corregido no duplica entradas", async () => {
    seed(fixture());
    const first = await saveOrderWithStockTx(user, recost(fixture(), 480), 0, "edit-6", {
      costCorrectionNote: "El costo real era $480",
    });
    seed(first.order);
    const again = await saveOrderWithStockTx(user, recost(first.order, 480), 1, "edit-7", {
      costCorrectionNote: "reintento",
    });
    expect(again.order.costCorrections).toEqual(first.order.costCorrections);
  });
});
