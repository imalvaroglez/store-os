// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ToastProvider } from "../../design-system";
import { PurchasesScreen } from "./PurchasesScreen";
import { resetListRestoreForTests } from "../../lib/listRestore";
import { fixtureState } from "../../lib/testFixtures";
import type { AppState, Purchase, Supplier } from "../../types";

// #979 ola 3: Compras en la anatomía EntityCard profile + su contrato propio
// de filtros (chips de estado con conteos y búsqueda sin acentos sobre
// proveedor/folio/renglón). Mock directo de useStore como CustomersScreen.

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

const supplier = (id: string, name: string): Supplier => ({ id, storeId: STORE, name, createdAt: "", updatedAt: "" });

const purchase = (overrides: Partial<Purchase> & { id: string }): Purchase => ({
  storeId: STORE,
  date: "2026-12-20",
  status: "received",
  lines: [{ productId: "prod_1", name: "Aretes dorados", quantity: 3, unitCost: 10 }],
  subtotal: 30,
  totalConfirmed: 30,
  createdAt: "2026-12-20T00:00:00Z",
  updatedAt: "2026-12-20T00:00:00Z",
  ...overrides,
});

function renderCompras(state: AppState) {
  mocks.state = state;
  return render(
    <ToastProvider>
      <PurchasesScreen />
    </ToastProvider>
  );
}

/** El Block de identidad del perfil: el padre del h3 también porta el Badge —
 * el contrato que el e2e purchase-ux2 explota vía xpath=.. sobre el heading. */
function identityBlock(title: string) {
  return screen.getByText(title).parentElement!;
}

beforeEach(() => {
  localStorage.clear();
  resetListRestoreForTests();
  mocks.state = null;
});

describe("#979 ola 3 · Compras con EntityCard profile y filtros", () => {
  it("lista en orden descendente con chips de estado, conteos y anatomía profile", () => {
    const state = fixtureState();
    state.purchases = [
      purchase({ id: "p_rec", name: "Compra recibida", date: "2026-12-21", supplierOrder: "F-1" }),
      purchase({ id: "p_draft", name: "Surtido domingo", date: "2026-12-19", status: "draft" }),
      purchase({ id: "p_review", name: "Compra por revisar", date: "2026-12-18", status: "needs_review" }),
    ];
    renderCompras(state);

    const first = screen.getByText("Compra recibida");
    const second = screen.getByText("Surtido domingo");
    const third = screen.getByText("Compra por revisar");
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(second.compareDocumentPosition(third) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(within(screen.getByRole("button", { name: /Todas/ })).getByText("3")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /Recibidas/ })).getByText("1")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /Por revisar/ })).getByText("1")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /Listas/ })).getByText("0")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /Borradores/ })).getByText("1")).toBeTruthy();

    const identity = identityBlock("Compra recibida");
    expect(within(identity).getByText("#F-1")).toBeTruthy();
    expect(within(identity).getByText(/1 renglón · 3 piezas/)).toBeTruthy();
    expect(within(identity).getByText("Recibida")).toBeTruthy();
    // El Badge vive en la MISMA columna de identidad que el h3 (e2e xpath=..);
    // el dinero, en la pila derecha de la tarjeta, fuera de esa columna.
    expect(within(identity).getByText("Recibida").closest(".min-w-0")).toBe(identity);
    const card = identity.parentElement!;
    expect(within(card).getByText("Proveedor")).toBeTruthy();
    expect(within(card).getByText("$30.00")).toBeTruthy();
    expect(within(card).getByText("Proveedor").closest(".min-w-0")).not.toBe(identity);
  });

  it("el chip de estado filtra la lista y el encabezado cuenta lo visible", () => {
    const state = fixtureState();
    state.purchases = [
      purchase({ id: "p_rec", name: "Compra recibida", date: "2026-12-21" }),
      purchase({ id: "p_draft", name: "Surtido domingo", date: "2026-12-19", status: "draft" }),
      purchase({ id: "p_review", name: "Compra por revisar", date: "2026-12-18", status: "needs_review" }),
    ];
    renderCompras(state);

    fireEvent.click(screen.getByRole("button", { name: /Borradores/ }));
    expect(screen.queryByText("Compra recibida")).toBeNull();
    expect(screen.queryByText("Compra por revisar")).toBeNull();
    expect(screen.getByText("Surtido domingo")).toBeTruthy();
    expect(screen.getByText("1 de 3 compras")).toBeTruthy();
  });

  it("busca sin acentos por proveedor, folio y producto", () => {
    const state = fixtureState();
    state.suppliers = [supplier("sup_colore", "Colore Lucía")];
    state.purchases = [
      purchase({
        id: "p1", name: "", supplierName: "Colore Lucía", supplierOrder: "PED-77",
        lines: [{ productId: "x", name: "Anillo Tulipán", quantity: 2, unitCost: 5 }], subtotal: 10, totalConfirmed: 10,
      }),
      purchase({ id: "p2", name: "Compra surtida", lines: [{ productId: "y", name: "Aretes Árabes", quantity: 1, unitCost: 9 }], subtotal: 9, totalConfirmed: 9 }),
    ];
    renderCompras(state);
    const search = screen.getByLabelText("Buscar compras");

    fireEvent.change(search, { target: { value: "lucia" } });
    expect(screen.getByText("#PED-77")).toBeTruthy();
    expect(screen.queryByText("Compra surtida")).toBeNull();
    expect(screen.getByText("1 de 2 compras")).toBeTruthy();

    fireEvent.change(search, { target: { value: "tulipan" } });
    expect(screen.getByText("#PED-77")).toBeTruthy();

    fireEvent.change(search, { target: { value: "arabes" } });
    expect(screen.queryByText("PED-77")).toBeNull();
    expect(screen.getByText("Compra surtida")).toBeTruthy();
  });

  it("sin coincidencias muestra el vacío de búsqueda con el conteo en cero", () => {
    const state = fixtureState();
    state.purchases = [purchase({ id: "p1", name: "Compra recibida" })];
    renderCompras(state);
    fireEvent.change(screen.getByLabelText("Buscar compras"), { target: { value: "zzz" } });
    expect(screen.getByText("No hay coincidencias")).toBeTruthy();
    expect(screen.getByText("0 de 1 compra")).toBeTruthy();
  });

  it("abre la compra desde la tarjeta (click y teclado) y regresa con ← Compras", () => {
    const state = fixtureState();
    state.purchases = [purchase({ id: "p1", name: "Compra editable", status: "draft" })];
    renderCompras(state);

    expect(screen.getByRole("button", { name: "Abrir compra Compra editable" })).toBeTruthy();
    fireEvent.click(screen.getByText("Compra editable"));
    expect(screen.getByText("Editar compra")).toBeTruthy();

    fireEvent.click(screen.getByText("← Compras"));
    expect(screen.getByText("Compra editable")).toBeTruthy();
    expect(screen.queryByText("Editar compra")).toBeNull();
  });

  it("sin compras muestra el vacío inicial y no renderiza filtros", () => {
    renderCompras(fixtureState());
    expect(screen.getByText("Registra tus compras a proveedores")).toBeTruthy();
    expect(screen.queryByLabelText("Buscar compras")).toBeNull();
    expect(screen.queryByRole("button", { name: /Todas/ })).toBeNull();
  });
});
