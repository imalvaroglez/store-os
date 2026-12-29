// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ToastProvider } from "../../design-system";
import { OrdersScreen } from "./OrdersScreen";
import { resetListRestoreForTests } from "../../lib/listRestore";
import { fixtureState } from "../../lib/testFixtures";
import type { AppState, Order, OrderDelivery } from "../../types";

// #979 ola 3: el selector de mes de Pedidos filtra por FECHA DE ENTREGA
// (deliveredAt resuelta con cdmxMonthKey — la misma fecha efectiva con la que
// el Cierre aparta ventas) y su etiqueta lo nombra: nunca createdAt.

const STORE = "store_olivia";

const mocks = vi.hoisted(() => ({ state: null as null | AppState }));
vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({
      state: mocks.state,
      activeStore: mocks.state?.stores.find((st) => st.id === mocks.state!.activeStoreId) ?? null,
    }),
  };
});

const delivery = (id: string, orderId: string, deliveredAt: string): OrderDelivery => ({
  id, orderId, storeId: STORE, deliveredAt, recordedAt: deliveredAt, by: "operadora", lines: [],
});

const order = (id: string, overrides: Partial<Order> = {}): Order => ({
  id, storeId: STORE, customerId: "",
  items: [{ productName: `Anillo ${id}`, quantity: 1, unitPrice: 100, subtotal: 100 }],
  deposit: 0, orderStatus: "delivered", paymentStatus: "paid",
  createdAt: "2026-12-05T10:00:00Z", updatedAt: "2026-12-05T10:00:00Z",
  ...overrides,
});

function renderPedidos(state: AppState) {
  mocks.state = state;
  return render(
    <ToastProvider>
      <OrdersScreen />
    </ToastProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetListRestoreForTests();
  mocks.state = null;
});

describe("#979 ola 3 · selector de mes en Pedidos", () => {
  it("el control se llama «Mes de entrega» y lista los meses con entregas", () => {
    const state = fixtureState();
    state.orders = [
      order("o_dic", { deliveries: [delivery("d1", "o_dic", "2026-12-06T20:00:00Z")] }),
      order("o_nov", { deliveries: [delivery("d2", "o_nov", "2026-11-03T20:00:00Z")] }),
      order("o_sin"),
    ];
    renderPedidos(state);
    const select = screen.getByLabelText("Mes de entrega") as HTMLSelectElement;
    const labels = [...select.options].map((option) => option.textContent);
    expect(labels[0]).toBe("Todos los meses");
    expect(labels).toContain("diciembre 2026");
    expect(labels).toContain("noviembre 2026");
  });

  it("al elegir un mes quedan solo los pedidos con entrega en ese mes", () => {
    const state = fixtureState();
    state.orders = [
      order("o_dic", { deliveries: [delivery("d1", "o_dic", "2026-12-06T20:00:00Z")] }),
      order("o_nov", { deliveries: [delivery("d2", "o_nov", "2026-11-03T20:00:00Z")] }),
      order("o_sin"),
    ];
    renderPedidos(state);
    const select = screen.getByLabelText("Mes de entrega") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "2026-12" } });
    expect(screen.getByText("1 de 3 pedidos")).toBeTruthy();
    expect(screen.getByText(/Anillo o_dic/)).toBeTruthy();
    expect(screen.queryByText(/Anillo o_nov/)).toBeNull();
    expect(screen.queryByText(/Anillo o_sin/)).toBeNull();
  });

  it("«Todos los meses» restaura la lista completa", () => {
    const state = fixtureState();
    state.orders = [
      order("o_dic", { deliveries: [delivery("d1", "o_dic", "2026-12-06T20:00:00Z")] }),
      order("o_sin"),
    ];
    renderPedidos(state);
    const select = screen.getByLabelText("Mes de entrega") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "2026-12" } });
    expect(screen.getByText("1 de 2 pedidos")).toBeTruthy();
    fireEvent.change(select, { target: { value: "" } });
    expect(screen.getByText("2 pedidos")).toBeTruthy();
    expect(screen.getByText(/Anillo o_sin/)).toBeTruthy();
  });
});
