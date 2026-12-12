// #806 — order money must not render intermediate values during hydration.
// The orders listener freezes its FIRST publish until a server snapshot
// confirms the docs: a stale local-cache doc (older write: deposit present,
// accumulator absent) would otherwise render a transient wrong RECIBIDO that
// self-corrects only when the server answers. Other collections keep their
// immediate cache paint (no money exposure on first snapshot).
import { afterEach, describe, expect, it, vi } from "vitest";

const snapshots = vi.hoisted(() => ({
  // name → list of pending callbacks for that collection listener
  listeners: new Map<string, { cb: (snap: unknown) => void; err: (e: Error) => void }[]>(),
}));

vi.mock("./config", () => ({
  getFirebase: () => ({ db: {} }),
  isFirebaseConfigured: () => true,
}));

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => name,
  query: (name: string) => name,
  where: () => "where",
  orderBy: () => "orderBy",
  limit: () => "limit",
  onSnapshot: (
    name: string,
    optsOrCb: unknown,
    maybeCb?: (snap: unknown) => void,
    maybeErr?: (e: Error) => void
  ) => {
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (snap: unknown) => void;
    const err = maybeErr as ((e: Error) => void) | undefined;
    const list = snapshots.listeners.get(name) ?? [];
    list.push({ cb, err: err ?? (() => {}) });
    snapshots.listeners.set(name, list);
    return () => {};
  },
}));

import { subscribeCloudState } from "./firestoreData";
import type { AppState } from "../../types";

function snap(rows: { id: string; data: Record<string, unknown> }[], fromCache: boolean) {
  const docs = rows.map((row) => ({ id: row.id, data: () => row.data }));
  return { docs, metadata: { fromCache }, empty: rows.length === 0 };
}

function emit(name: string, docs: { id: string; data: Record<string, unknown> }[], fromCache: boolean) {
  for (const l of snapshots.listeners.get(name) ?? []) l.cb(snap(docs, fromCache));
}

const baseState = {
  stores: [{ id: "s1", name: "Tienda" }],
  activeStoreId: "s1",
  products: [], categories: [], suppliers: [], purchases: [], customers: [], orders: [], expenses: [],
} as unknown as AppState;

afterEach(() => snapshots.listeners.clear());

describe("subscribeCloudState orders hydration freeze (#806)", () => {
  it("withholds a stale cached orders snapshot until the server confirms", () => {
    const seen: AppState[] = [];
    subscribeCloudState({ uid: "u", email: "e", role: "member" } as never, baseState, (s) => seen.push(s));
    emit("stores", [{ id: "s1", data: { name: "Tienda" } }], false);
    // Every collection fires its cached first snapshot…
    for (const name of [
      "products", "categories", "suppliers", "purchases", "customers", "orders", "expenses",
      "supplierLinks", "rankingConfirmations", "points", "pointEntries", "pointOperations", "pointExhibitors",
    ]) {
      emit(name, [{ id: "x1", data: { storeId: "s1" } }], true);
    }
    // …but orders is the money-critical one: readiness waits for its SERVER
    // snapshot, so no onChange carried the stale cached order yet.
    expect(seen.length).toBe(0);
    const staleOrder = { id: "o1", data: { storeId: "s1", deposit: 500 } };
    emit("orders", [staleOrder], true);
    expect(seen.length).toBe(0); // cached order doc withheld — never rendered
    emit("orders", [{ id: "o1", data: { storeId: "s1", paymentsReceivedCents: 30000, inheritedDepositMaterialized: true } }], false);
    expect(seen.length).toBeGreaterThan(0);
    const published = seen[seen.length - 1];
    expect(published.orders[0]).toMatchObject({ paymentsReceivedCents: 30000 });
  });

  it("keeps publishing immediate cache snapshots for non-orders collections", () => {
    const seen: AppState[] = [];
    subscribeCloudState({ uid: "u", email: "e", role: "member" } as never, baseState, (s) => seen.push(s));
    emit("stores", [{ id: "s1", data: { name: "Tienda" } }], false);
    // Every non-orders collection paints from cache; orders waits for server.
    for (const name of [
      "products", "categories", "suppliers", "purchases", "customers", "expenses",
      "supplierLinks", "rankingConfirmations", "points", "pointEntries", "pointOperations", "pointExhibitors",
    ]) {
      emit(name, name === "products" ? [{ id: "p1", data: { storeId: "s1", name: "Anillo" } }] : [{ id: "x1", data: { storeId: "s1" } }], true);
    }
    expect(seen.length).toBe(0); // orders not yet confirmed
    emit("orders", [{ id: "o1", data: { storeId: "s1" } }], false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1].products[0]).toMatchObject({ name: "Anillo" }); // cached paint preserved
    // Latency-compensation updates (cached, AFTER the initial snapshot) still publish.
    emit("orders", [{ id: "o1", data: { storeId: "s1", deposit: 500 } }], true);
    expect(seen[seen.length - 1].orders[0]).toMatchObject({ deposit: 500 });
  });
});
