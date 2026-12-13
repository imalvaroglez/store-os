import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUser } from "./auth";
import type { Order } from "../../types";

const tx = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const getDoc = vi.hoisted(() => vi.fn());
type FakeSnap = { metadata: { hasPendingWrites: boolean }; docs: Array<{ data: () => unknown }> };
const getDocs = vi.hoisted(() => vi.fn(async (): Promise<FakeSnap> => ({ metadata: { hasPendingWrites: false }, docs: [] })));
vi.mock("./config", () => ({ getFirebase: () => ({ db: {} }) }));
vi.mock("firebase/firestore", async (original) => ({
  ...await original<typeof import("firebase/firestore")>(),
  doc: vi.fn(() => ({})),
  collection: vi.fn(() => ({})),
  query: vi.fn(() => ({})),
  where: vi.fn(() => ({})),
  getDoc: (a: unknown) => getDoc(a),
  getDocs: () => getDocs(),
  getDocsFromServer: () => getDocs(),
  runTransaction: vi.fn((_db, run) => run(tx)),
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
  getDocs.mockResolvedValue({ metadata: { hasPendingWrites: false }, docs: [] });
});

describe("editOrderCommercialDate (#773)", () => {
  it("appends the signed entry and writes exactly the audited fields", async () => {
    getDoc.mockResolvedValue({ exists: () => true, data: () => order });
    tx.get.mockResolvedValue({ exists: () => true, data: () => ({ ...order, commercialDate: "2026-12-10" }) });
    const edited = await editOrderCommercialDate(user, "o773", "2026-12-11", "Captura tardía");
    expect(edited.commercialDate).toBe("2026-12-11");
    expect(edited.commercialDateEdits).toEqual([
      { from: "2026-12-10", to: "2026-12-11", reason: "Captura tardía", by: "u2", at: expect.any(String) },
    ]);
    expect(tx.update.mock.calls[0][1]).toEqual({
      commercialDate: "2026-12-11",
      commercialDateEdits: edited.commercialDateEdits,
      updatedAt: expect.any(String),
    });
    // No money/evidence field is touched by the edit.
    expect(Object.keys(tx.update.mock.calls[0][1]).sort()).toEqual(["commercialDate", "commercialDateEdits", "updatedAt"]);
  });

  it("refuses fail-closed when the NEW period has an authorized close", async () => {
    getDoc.mockResolvedValue({ exists: () => true, data: () => order });
    getDocs.mockResolvedValue({
      metadata: { hasPendingWrites: false },
      docs: [{ data: () => ({ storeId: "s1", period: "2026-11", version: 1 }) }],
    });
    await expect(editOrderCommercialDate(user, "o773", "2026-11-20", "Motivo")).rejects.toMatchObject({
      name: "CommercialDatePeriodClosed",
    });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("refuses fail-closed when the OLD period has an authorized close", async () => {
    getDoc.mockResolvedValue({ exists: () => true, data: () => ({ ...order, commercialDate: "2026-11-15" }) });
    getDocs.mockImplementation(async () => ({
      metadata: { hasPendingWrites: false },
      docs: [{ data: () => ({ storeId: "s1", period: "2026-11", version: 1 }) }],
    }));
    await expect(editOrderCommercialDate(user, "o773", "2026-12-11", "Motivo")).rejects.toMatchObject({
      name: "CommercialDatePeriodClosed",
    });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("surfaces the helper's validation (invalid date / empty motive)", async () => {
    getDoc.mockResolvedValue({ exists: () => true, data: () => order });
    tx.get.mockResolvedValue({ exists: () => true, data: () => order });
    await expect(editOrderCommercialDate(user, "o773", "2026-02-31", "Motivo")).rejects.toThrow();
    await expect(editOrderCommercialDate(user, "o773", "2026-12-11", "  ")).rejects.toThrow();
  });

  it("a missing order refuses before any write", async () => {
    getDoc.mockResolvedValue({ exists: () => false, data: () => undefined });
    await expect(editOrderCommercialDate(user, "missing", "2026-12-11", "Motivo")).rejects.toThrow();
    expect(tx.update).not.toHaveBeenCalled();
  });
});
