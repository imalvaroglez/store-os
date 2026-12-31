// @vitest-environment jsdom
// #963: an empty directory snapshot used to transit the app through "no
// store": SET_ACTIVE_STORE("") filtered every collection out and the
// follow-up no-store load republished the empty seed, transiently erasing a
// loaded workspace until the directory re-emitted the store — the
// PointInventory remount that reset its capture (point-inventory-touch-target
// flake). The fallback now holds the loaded workspace when there is no store
// to re-select: the empty directory empties the picker, never the workspace.
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, PointExhibitor, Store } from "../types";
import type { AppUser } from "./firebase/auth";

const hooks = vi.hoisted(() => ({
  user: null as AppUser | null,
  load: vi.fn(),
  subscribe: vi.fn(),
  storeChange: null as ((stores: Store[]) => void) | null,
}));
vi.mock("./firebase/AuthProvider", () => ({ useAuth: () => ({ user: hooks.user }) }));
vi.mock("./firebase/config", () => ({ isFirebaseConfigured: () => true, FIREBASE_EMULATOR_ENABLED: false }));
vi.mock("../lib/storage", () => ({
  loadState: () => null,
  loadPreferredStoreId: () => "s1",
  savePreferredStoreId: vi.fn(),
  saveState: vi.fn(),
}));
vi.mock("./firebase/firestoreData", async (importOriginal) => ({
  ...await importOriginal<typeof import("./firebase/firestoreData")>(),
  loadCloudState: hooks.load,
  subscribeCloudState: hooks.subscribe,
  saveEntity: vi.fn().mockResolvedValue(undefined),
  normalizePendingInvitesTx: vi.fn().mockResolvedValue(null),
  projectPublicForStore: vi.fn().mockResolvedValue(undefined),
  unprojectPublicForStore: vi.fn().mockResolvedValue(undefined),
}));
import { StoreProvider, useStore } from "./StoreProvider";

const store: Store = {
  id: "s1", name: "Tienda", slug: "tienda", type: "on_demand",
  ownerUid: "owner-1", memberUids: ["owner-1"],
  createdAt: "", updatedAt: "",
};
const exhibitor: PointExhibitor = { id: "e1", storeId: "s1", pointId: "p1", name: "Vitrina" } as PointExhibitor;
const loadedState = (activeStoreId: string | null): AppState => ({
  stores: activeStoreId ? [store] : [],
  activeStoreId,
  products: [], categories: [], suppliers: [], purchases: [], customers: [],
  orders: [], expenses: [], points: [], pointEntries: [], pointOperations: [],
  pointExhibitors: [],
});
const dataState = (): AppState => ({ ...loadedState("s1"), pointExhibitors: [exhibitor] });

let context: ReturnType<typeof useStore>;
function Probe() {
  context = useStore();
  return <span data-testid="exhibitors">{context.state.pointExhibitors.length}</span>;
}

beforeEach(() => {
  hooks.storeChange = null;
  hooks.user = { uid: "owner-1", role: "member", email: "owner@example.test" } as AppUser;
  hooks.load.mockReset().mockResolvedValue(loadedState("s1"));
  hooks.subscribe.mockReset().mockImplementation(
    (_user: AppUser, initialState: AppState, onChange: (state: AppState) => void, _onError: unknown, onStoresChange?: (stores: Store[]) => void) => {
      hooks.storeChange = onStoresChange ?? null;
      if (initialState.activeStoreId) onChange(dataState());
      else onChange(initialState);
      return () => {};
    }
  );
});

describe("un directorio vacío no borra el workspace cargado (#963)", () => {
  it("sostiene el workspace en el hueco del directorio y lo conserva al volver", async () => {
    render(<StoreProvider><Probe /></StoreProvider>);
    await waitFor(() => expect(screen.getByTestId("exhibitors").textContent).toBe("1"));
    const loadsBefore = hooks.load.mock.calls.length;

    await act(async () => {
      // The directory transiently reports no stores: no SET_ACTIVE_STORE,
      // no reload, no empty-seed publish.
      hooks.storeChange?.([]);
    });
    expect(context.state.activeStoreId).toBe("s1");
    expect(context.state.pointExhibitors).toHaveLength(1);
    expect(hooks.load.mock.calls.length).toBe(loadsBefore);

    await act(async () => {
      // The directory re-emits the store; the workspace never blinked.
      hooks.storeChange?.([store]);
    });
    expect(context.state.activeStoreId).toBe("s1");
    expect(context.state.stores).toEqual([store]);
    expect(context.state.pointExhibitors).toHaveLength(1);
  });

  it("una eliminación real deja el directorio vacío sin vaciar el workspace", async () => {
    render(<StoreProvider><Probe /></StoreProvider>);
    await waitFor(() => expect(screen.getByTestId("exhibitors").textContent).toBe("1"));

    await act(async () => {
      // The only store was really deleted; the directory stays empty.
      hooks.storeChange?.([]);
    });
    // The workspace is held (a reload shows the empty reality), and the
    // picker reflects the empty directory.
    expect(context.state.activeStoreId).toBe("s1");
    expect(context.state.stores).toEqual([]);
    expect(context.state.pointExhibitors).toHaveLength(1);
  });
});
