import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Order, OrderDelivery } from "../../types";

const tx = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), update: vi.fn() }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: {}, auth: { currentUser: { uid: "fer" } } }) }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  doc: vi.fn((_db: unknown, col: string, id: string) => ({ path: `${col}/${id}` })),
  runTransaction: vi.fn((_db, run) => run(tx)),
}));
import { registerDeliveryTx } from "./firestoreData";

const ORDER: Order = {
  id: "o918", storeId: "s1", customerId: "c1", deposit: 0,
  items: [{ lineId: "l1", productId: "p1", productName: "Aro", quantity: 1, unitPrice: 500, subtotal: 500, cost: 150 }],
  orderStatus: "confirmed", paymentStatus: "unpaid", createdAt: "", updatedAt: "",
} as Order;

function event(lines: OrderDelivery["lines"]): OrderDelivery {
  return { id: "d1", orderId: "o918", storeId: "s1", deliveredAt: "2026-12-10", recordedAt: "2026-12-10T12:00:00.000Z", by: "fer", lines };
}
function seed(order: Order) {
  tx.get.mockResolvedValue({ exists: () => true, data: () => order });
}
const writtenDeliveries = () => (tx.update.mock.calls[0]?.[1] as { deliveries: OrderDelivery[] }).deliveries;

beforeEach(() => vi.clearAllMocks());

describe("#918 — el evento de entrega sella el costo histórico", () => {
  it("estampa unitCostCents desde el costo de la línea (centavos exactos)", async () => {
    seed(ORDER);
    await registerDeliveryTx({ orderId: "o918", storeId: "s1", delivery: event([{ productId: "p1", quantity: 1 }]) });
    expect(writtenDeliveries()[0].lines[0]).toMatchObject({ productId: "p1", quantity: 1, unitCostCents: 15000 });
  });

  it("costo desconocido queda AUSENTE (nunca inventado como cero)", async () => {
    seed({ ...ORDER, items: [{ ...ORDER.items[0], cost: undefined }] });
    await registerDeliveryTx({ orderId: "o918", storeId: "s1", delivery: event([{ productId: "p1", quantity: 1 }]) });
    expect(writtenDeliveries()[0].lines[0].unitCostCents).toBeUndefined();
  });

  it("el reintento idempotente no re-sella ni duplica", async () => {
    const delivered = { ...ORDER, orderStatus: "delivered" as const, deliveries: [event([{ productId: "p1", quantity: 1, unitCostCents: 15000 }])] };
    seed(delivered);
    const result = await registerDeliveryTx({ orderId: "o918", storeId: "s1", delivery: event([{ productId: "p1", quantity: 1 }]) });
    expect(tx.update).not.toHaveBeenCalled();
    expect(result.deliveries).toHaveLength(1);
  });
});
