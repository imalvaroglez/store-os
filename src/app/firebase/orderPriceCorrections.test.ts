import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUser } from "./auth";
import type { Order, OrderDelivery } from "../../types";

// #914 — transaction-level contract of price corrections on delivered/paid
// orders. The mock mirrors orderDeposit.test.ts; refs carry their path so the
// sealed-period barrier reads (closes/*) can be answered per test.
const tx = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), update: vi.fn() }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  doc: vi.fn((_db: unknown, col: string, id: string) => ({ path: `${col}/${id}` })),
  runTransaction: vi.fn((_db, run) => run(tx)),
}));
import { saveOrderWithStockTx, PriceCorrectionError } from "./firestoreData";
import { orderTotals, paymentStatusForOrder } from "../../lib/orders";
import { orderProfitBreakdown } from "../../lib/saleProfit";

const user = { uid: "fer", role: "member" } as AppUser;

const deliveries: OrderDelivery[] = [{
  id: "d1", orderId: "o914", storeId: "s1", deliveredAt: "2026-12-05",
  recordedAt: "2026-12-05T20:00:00.000Z", by: "fer",
  lines: [{ productId: "p1", quantity: 1 }],
}];

function fixture(raw: Partial<Order> = {}): Order {
  return {
    id: "o914", storeId: "s1", customerId: "c1", deposit: 0,
    items: [{ lineId: "l1", productId: "p1", productName: "Arracada", quantity: 1, unitPrice: 875, subtotal: 875 }],
    orderStatus: "delivered", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
    deliveries,
    ...raw,
  } as Order;
}
function reprice(order: Order, unitPrice: number): Order {
  return { ...order, items: [{ ...order.items[0], unitPrice, subtotal: unitPrice }] };
}
function seed(order: Order, closesExist = false) {
  tx.get.mockImplementation(async (ref: { path: string }) => {
    if (ref.path === "orders/o914") return { exists: () => true, data: () => order };
    if (ref.path.startsWith("closes/")) return { exists: () => closesExist, data: () => ({}) };
    return { exists: () => false, data: () => undefined };
  });
}
const written = () => tx.set.mock.calls[0]?.[1] as Record<string, unknown>;
const corrections = () => written()?.priceCorrections as Array<Record<string, unknown>>;

beforeEach(() => vi.clearAllMocks());

describe("#914 corrección de precio en pedidos entregados o pagados", () => {
  it("A) entregado sin cobros: +$10 con motivo → guarda, firma la corrección y conserva la entrega", async () => {
    seed(fixture());
    const result = await saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-1", {
      priceCorrectionNote: "El precio acordado era $10 más",
    });
    expect(result.order.items[0].unitPrice).toBe(885);
    expect(result.order.paymentStatus).toBe("unpaid");
    expect(result.order.deliveries).toEqual(deliveries);
    expect(corrections()).toHaveLength(1);
    expect(corrections()[0]).toMatchObject({
      lineId: "l1", fromUnitPrice: 875, toUnitPrice: 885, deltaCents: 1000,
      reason: "El precio acordado era $10 más", by: "fer",
    });
    expect(paymentStatusForOrder(result.order)).toBe("unpaid");
    // Recargar: el doc persistido lleva la corrección y el saldo completo.
    expect(orderTotals(result.order)).toMatchObject({ estimatedTotal: 885, paid: 0, balance: 885 });
    // Corrección exclusivamente monetaria: sin movimientos de inventario.
    expect(result.stock).toEqual([]);
  });

  it("A-neg) sin motivo no escribe NADA y explica qué falta", async () => {
    seed(fixture());
    await expect(saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-2"))
      .rejects.toBeInstanceOf(PriceCorrectionError);
    expect(tx.set).not.toHaveBeenCalled();
  });

  it("B) pagado $875: +$10 → saldo $10 derivado, dinero recibido intacto, historial de cobros sin tocar", async () => {
    seed(fixture({ deposit: 0, paymentsReceivedCents: 87500, paymentStatus: "paid" }));
    const result = await saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-3", {
      priceCorrectionNote: "Subió el precio acordado",
    });
    expect(result.order.paymentsReceivedCents).toBe(87500);
    expect(result.order.paymentStatus).toBe("partial");
    expect(orderTotals(result.order)).toMatchObject({ estimatedTotal: 885, paid: 875, balance: 10 });
    expect(corrections()).toHaveLength(1);
  });

  it("B-down) pagado $875: bajar a $790 conserva el cobro real y deja $10 a favor visible (sin doble contabilización)", async () => {
    seed(fixture({ deposit: 0, paymentsReceivedCents: 87500, paymentStatus: "paid" }));
    const result = await saveOrderWithStockTx(user, reprice(fixture(), 790), 0, "edit-4", {
      priceCorrectionNote: "El precio pactado era menor",
    });
    expect(orderTotals(result.order)).toMatchObject({ estimatedTotal: 790, paid: 875, balance: 0, availableCredit: 85 });
    expect(paymentStatusForOrder(result.order)).toBe("paid");
  });

  it("C) cobro parcial $500: el saldo se recalcula con el total corregido", async () => {
    seed(fixture({ deposit: 0, paymentsReceivedCents: 50000, paymentStatus: "partial" }));
    const result = await saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-5", {
      priceCorrectionNote: "Ajuste de precio",
    });
    expect(orderTotals(result.order)).toMatchObject({ estimatedTotal: 885, paid: 500, balance: 385 });
    expect(result.order.paymentStatus).toBe("partial");
  });

  it("D) ganancia estimada: fixture de la issue (800→810, costo 500, gasto 10 → utilidad 300)", async () => {
    const base = fixture({
      items: [{ lineId: "l1", productId: "p1", productName: "Arracada", quantity: 1, unitPrice: 800, subtotal: 800, cost: 500 }],
      saleExpenses: [{ id: "se1", expenseId: "e1", amountCents: 1000, description: "Envío", at: "2026-12-01", by: "fer" }],
    });
    seed(base);
    const result = await saveOrderWithStockTx(user, reprice(base, 810), 0, "edit-6", {
      priceCorrectionNote: "Diez pesos más",
    });
    expect(orderProfitBreakdown(result.order, [])?.profitCents).toBe(30000);
  });

  it("E) periodo sellado: el mes con cierre autorizado NO se reescribe (fail closed)", async () => {
    seed(fixture(), true);
    await expect(saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-7", {
      priceCorrectionNote: "Ya con cierre",
    })).rejects.toThrow(/cierre autorizado/);
    expect(tx.set).not.toHaveBeenCalled();
  });

  it("E-917) la referencia canónica sella con UNA lectura (sin docs de versiones)", async () => {
    // Sólo existe closeRefs/s1__2026-12 — la barrera la lee primero.
    tx.get.mockImplementation(async (ref: { path: string }) => {
      if (ref.path === "orders/o914") return { exists: () => true, data: () => fixture() };
      if (ref.path === "closeRefs/s1__2026-12") {
        return { exists: () => true, data: () => ({ latestVersion: 1, period: "2026-12" }) };
      }
      return { exists: () => false, data: () => undefined };
    });
    await expect(saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-917a", {
      priceCorrectionNote: "Con referencia canónica",
    })).rejects.toThrow(/cierre autorizado/);
  });

  it("E-917b) sin referencia NI cierres legados: el periodo está abierto (ausencia ≠ sellado por omisión)", async () => {
    seed(fixture(), false);
    const result = await saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-917b", {
      priceCorrectionNote: "Mes abierto con referencia ausente",
    });
    expect(result.order.items[0].unitPrice).toBe(885);
  });

  it("F) reintentos: re-guardar precios ya corregidos no duplica entradas", async () => {
    seed(fixture());
    const first = await saveOrderWithStockTx(user, reprice(fixture(), 885), 0, "edit-8", {
      priceCorrectionNote: "El precio acordado era $10 más",
    });
    seed(first.order);
    const again = await saveOrderWithStockTx(user, reprice(fixture(), 885), 1, "edit-9", {
      priceCorrectionNote: "reintento",
    });
    expect(again.order.priceCorrections).toEqual(first.order.priceCorrections);
  });

  it("G) pedido sin evidencia: el precio sigue fluyendo sin fricción ni registros nuevos", async () => {
    const plain = fixture({ deliveries: undefined, orderStatus: "confirmed" });
    seed(plain);
    const result = await saveOrderWithStockTx(user, reprice(plain, 885), 0, "edit-10");
    expect(result.order.items[0].unitPrice).toBe(885);
    expect(result.order.priceCorrections).toBeUndefined();
  });

  it("H) recostar una línea entregada sin motivo se rechaza (el costo va por su propio ledger, #915)", async () => {
    const withCost = fixture({ items: [{ ...fixture().items[0], cost: 500 }] });
    seed(withCost);
    const changed = { ...withCost, items: [{ ...withCost.items[0], unitPrice: 885, subtotal: 885, cost: 501 }] };
    await expect(saveOrderWithStockTx(user, changed, 0, "edit-11", {
      priceCorrectionNote: "solo precio",
    })).rejects.toThrow(/costo/);
    expect(tx.set).not.toHaveBeenCalled();
  });
});
