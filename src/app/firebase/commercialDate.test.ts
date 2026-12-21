import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUser } from "./auth";
import type { Order } from "../../types";

const tx = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const runTransaction = vi.hoisted(() => vi.fn());
vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  doc: vi.fn((_db: unknown, ...parts: string[]) => ({ __ref: parts.join("/") })),
  collection: vi.fn(() => ({})),
  query: vi.fn((...parts: unknown[]) => parts),
  where: vi.fn(() => ({})),
  runTransaction: (_db: unknown, run: (tx: unknown) => unknown) => runTransaction(_db, run),
}));
import { editOrderCommercialDate } from "./firestoreData";

const user = { uid: "u2", email: "op@example.com", role: "member" } as AppUser;
const order: Order = {
  id: "o773", storeId: "s1", customerId: "c1", deposit: 0,
  items: [{ lineId: "o773_L0", productId: "p1", productName: "Pinza", quantity: 1, unitPrice: 100, subtotal: 100 }],
  orderStatus: "confirmed", paymentStatus: "unpaid",
  createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  // Default: order exists inside the tx, no closes. The order ref ends with
  // "orders/o773"; close refs end with "closes/<id>".
  tx.get.mockImplementation(async (ref: unknown) => {
    const path = (ref as { __ref: string }).__ref;
    if (path?.startsWith("closes/") || path?.startsWith("closeRefs/")) return { exists: () => false, data: () => undefined };
    return { exists: () => true, data: () => order };
  });
  runTransaction.mockImplementation((_db, run) => run(tx));
});

function withCloses(closedPeriods: string[]) {
  tx.get.mockImplementation(async (ref: unknown) => {
    const path = (ref as { __ref: string }).__ref;
    if (path?.startsWith("closeRefs/")) return { exists: () => false, data: () => undefined };
    if (path?.startsWith("closes/")) {
      const closed = closedPeriods.some((period) => path.includes(`__${period}__`));
      return { exists: () => closed, data: () => undefined };
    }
    return { exists: () => true, data: () => order };
  });
}

describe("editOrderCommercialDate (#773 devolución B1/B4)", () => {
  it("appends the signed entry, bumps revision and writes exactly the audited fields", async () => {
    const edited = await editOrderCommercialDate(user, "o773", "2026-12-11", "Captura tardía");
    expect(edited.commercialDate).toBe("2026-12-11");
    expect(edited.commercialDateEdits).toEqual([
      { from: null, to: "2026-12-11", reason: "Captura tardía", by: "u2", at: expect.any(String) },
    ]);
    // B4: the canonical doc must win reconcileOrderPayments.
    expect(edited.revision).toBe(1);
    expect(edited.lastMutationId).toMatch(/^commercial-date-/);
    expect(tx.update.mock.calls[0][1]).toMatchObject({
      commercialDate: "2026-12-11",
      commercialDateEdits: edited.commercialDateEdits,
      revision: 1,
      lastMutationId: expect.any(String),
      updatedAt: expect.any(String),
    });
    // No money/evidence field is touched by the edit.
    expect(Object.keys(tx.update.mock.calls[0][1]).sort())
      .toEqual(["commercialDate", "commercialDateEdits", "lastMutationId", "revision", "updatedAt"]);
  });

  it("B1: refuses fail-closed when the NEW period has an authorized close read INSIDE the transaction", async () => {
    withCloses(["2026-11"]);
    await expect(editOrderCommercialDate(user, "o773", "2026-11-20", "Motivo")).rejects.toMatchObject({
      name: "CommercialDatePeriodClosed",
    });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("B1: refuses fail-closed when the OLD period has an authorized close (fresh in-tx read)", async () => {
    tx.get.mockImplementation(async (ref: unknown) => {
      const path = (ref as { __ref: string }).__ref;
      if (path?.startsWith("closeRefs/")) return { exists: () => false, data: () => undefined };
      if (path?.startsWith("closes/")) {
        const closed = path.includes("__2026-11__");
        return { exists: () => closed, data: () => undefined };
      }
      return { exists: () => true, data: () => ({ ...order, commercialDate: "2026-11-15" }) };
    });
    await expect(editOrderCommercialDate(user, "o773", "2026-12-11", "Motivo")).rejects.toMatchObject({
      name: "CommercialDatePeriodClosed",
    });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("surfaces the helper's validation (invalid date / empty motive)", async () => {
    await expect(editOrderCommercialDate(user, "o773", "2026-02-31", "Motivo")).rejects.toThrow();
    await expect(editOrderCommercialDate(user, "o773", "2026-12-11", "  ")).rejects.toThrow();
  });

  it("a missing order refuses before any write", async () => {
    tx.get.mockImplementation(async (ref: unknown) => {
      const path = (ref as { __ref: string }).__ref;
      if (path?.startsWith("closes/") || path?.startsWith("closeRefs/")) return { exists: () => false, data: () => undefined };
      return { exists: () => false, data: () => undefined };
    });
    await expect(editOrderCommercialDate(user, "missing", "2026-12-11", "Motivo")).rejects.toThrow();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("B4: the edited order wins reconcileOrderPayments against the stale in-memory copy", async () => {
    // The canonical write carries revision = previous + 1, so the strict
    // greater-than comparison in reconcileOrderPayments adopts it without a
    // reload — the forbidden outcome (stale card until refresh / "equal"
    // retry error) is unreachable.
    const { reconcileOrderPayments } = await import("../../features/orders/payments");
    const stale: Order = { ...order, revision: 0 } as Order;
    const edited = await editOrderCommercialDate(user, "o773", "2026-12-11", "Captura tardía");
    const reconciled = reconcileOrderPayments(stale, edited);
    expect(reconciled.commercialDate).toBe("2026-12-11");
    expect(reconciled.commercialDateEdits).toEqual(edited.commercialDateEdits);
  });
});
