// @vitest-environment jsdom
// #883 — the REAL provider wiring must auto-release a money-backed
// cancellation's pending pieces through the trusted callable (witness-first),
// and never double-release (plain cancels release in the save transaction;
// a released order never re-triggers the callable).
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Order } from "../types";
import { fixtureState } from "../lib/testFixtures";
import type { AppUser } from "./firebase/auth";

const hooks = vi.hoisted(() => ({
  user: null as AppUser | null,
  save: vi.fn(),
  load: vi.fn(),
  subscribe: vi.fn(),
  release: vi.fn(),
  credit: vi.fn(),
}));
vi.mock("./firebase/AuthProvider", () => ({ useAuth: () => ({ user: hooks.user }) }));
vi.mock("./firebase/config", () => ({ isFirebaseConfigured: () => true, FIREBASE_EMULATOR_ENABLED: false }));
vi.mock("../lib/storage", () => ({
  loadState: () => ({ stores: [], activeStoreId: null, products: [], categories: [], suppliers: [], purchases: [], customers: [], orders: [] }),
  loadPreferredStoreId: () => null, savePreferredStoreId: vi.fn(), saveState: vi.fn(),
}));
vi.mock("./firebase/firestoreData", async (importOriginal) => ({
  ...await importOriginal<typeof import("./firebase/firestoreData")>(),
  loadCloudState: hooks.load,
  subscribeCloudState: hooks.subscribe,
  saveOrderWithStockTx: hooks.save,
  releaseCustomerCreditTx: hooks.credit,
  saveEntity: vi.fn().mockResolvedValue(undefined), projectPublicForStore: vi.fn().mockResolvedValue(undefined),
  republishStockSignals: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./firebase/cancelledRefund", () => ({ releaseCancelledReservation: hooks.release }));
import { StoreProvider, useStore } from "./StoreProvider";

const order = (extra: Partial<Order> = {}): Order => ({
  id: "order_883", storeId: "store_olivia", customerId: "c1", customerName: "Clienta",
  items: [{ lineId: "l1", productId: "prod_olivia_1", productName: "Anillo", quantity: 1, unitPrice: 200, subtotal: 200 }],
  deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 4,
  createdAt: "2026-12-16", updatedAt: "2026-12-16",
  ...extra,
});
const state = (orders: Order[]): AppState => {
  const base = fixtureState();
  base.products = base.products.map((p) =>
    p.id === "prod_olivia_1" ? { ...p, quantityOnHand: 8 } as typeof p : p);
  return { ...base, orders };
};

let context: ReturnType<typeof useStore>;
function Probe() {
  context = useStore();
  return <span data-testid="ok">ok</span>;
}

describe("#883 — liberación automática tras cancelar (testigo vía callable)", () => {
  beforeEach(() => {
    hooks.user = { uid: "operator-a", email: "op@test", role: "member" } as never;
    hooks.load.mockReset();
    hooks.subscribe.mockReset().mockImplementation((_user, initialState, onChange) => {
      onChange(initialState);
      return () => {};
    });
    hooks.save.mockReset();
    hooks.release.mockReset().mockResolvedValue(undefined);
    hooks.credit.mockReset().mockResolvedValue(0);
  });

  it("cancelar un pedido respaldado por dinero invoca el callable con las piezas pendientes exactas", async () => {
    const backed = order({ installmentsReservedAt: "2026-12-10T10:00:00.000Z", paymentsReceivedCents: 20000 });
    hooks.load.mockResolvedValue(state([backed]));
    render(<StoreProvider><Probe /></StoreProvider>);
    await waitFor(() => expect(context.state.orders).toHaveLength(1));
    hooks.save.mockResolvedValue({ order: { ...backed, orderStatus: "cancelled", revision: 5 },
      stock: [{ productId: "prod_olivia_1", quantityOnHand: 8 }], variantStock: undefined });
    await act(async () => { await context.upsertOrder({ ...backed, orderStatus: "cancelled" }); });
    await waitFor(() => expect(hooks.release).toHaveBeenCalledTimes(1));
    expect(hooks.release).toHaveBeenCalledWith(expect.objectContaining({
      storeId: "store_olivia", orderId: "order_883", revision: 5,
      confirmed: [{ productId: "prod_olivia_1", quantity: 1, before: 8 }],
    }));
  });

  it("una cancelación sin dinero NO invoca el callable (el delta de la transacción ya liberó)", async () => {
    hooks.load.mockResolvedValue(state([order()]));
    render(<StoreProvider><Probe /></StoreProvider>);
    await waitFor(() => expect(context.state.orders).toHaveLength(1));
    hooks.save.mockResolvedValue({ order: { ...order(), orderStatus: "cancelled", revision: 5 },
      stock: [{ productId: "prod_olivia_1", quantityOnHand: 9 }], variantStock: undefined });
    await act(async () => { await context.upsertOrder({ ...order(), orderStatus: "cancelled" }); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(hooks.release).not.toHaveBeenCalled();
  });

  it("un pedido ya liberado (testigo presente) no vuelve a invocar el callable", async () => {
    const backed = order({ installmentsReservedAt: "2026-12-10T10:00:00.000Z", paymentsReceivedCents: 20000 });
    hooks.load.mockResolvedValue(state([backed]));
    render(<StoreProvider><Probe /></StoreProvider>);
    await waitFor(() => expect(context.state.orders).toHaveLength(1));
    hooks.save.mockResolvedValue({ order: { ...backed, orderStatus: "cancelled", revision: 5,
      reservationRelease: { at: "2026-12-16T20:00:00Z", by: "owner", revision: 4, reason: "cancelled_pending_in_store",
        lines: [{ productId: "prod_olivia_1", quantity: 1, before: 8, after: 9 }] } },
      stock: [{ productId: "prod_olivia_1", quantityOnHand: 8 }], variantStock: undefined });
    await act(async () => { await context.upsertOrder({ ...backed, orderStatus: "cancelled" }); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(hooks.release).not.toHaveBeenCalled();
  });
});
