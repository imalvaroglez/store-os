// @vitest-environment jsdom
// #886 (qa-20261217-01 M5): when the FRESH doc rejects the cancellation's
// delivery confirmation (stale session evidence, lines edited elsewhere),
// the transaction's exact fail-closed reason is surfaced by the PARENT's
// toast — the dialog is already closed by then — never a generic
// save-failure note, and the capture stays as a local draft. Own file: the
// toast singleton carries state across the long OrderForm suite.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { OrderForm } from "./OrderForm";
import { CancelDeliveryConfirmationError } from "../../app/firebase/firestoreData";
import type { Order } from "../../types";

const { mockUpsertOrder, activeStore, state } = vi.hoisted(() => ({
  mockUpsertOrder: vi.fn().mockResolvedValue(undefined),
  activeStore: {
    id: "store_olivia",
    name: "Olivia",
    slug: "olivia",
    type: "inventory_tiered" as const,
    priceTiers: [{ id: "t_retail", label: "Iconic", order: 0 }],
    defaultTierId: "t_retail",
  },
  state: {
    products: [],
    categories: [],
    customers: [{ id: "customer_1", storeId: "store_olivia", name: "Cliente Olivia", createdAt: "", updatedAt: "" }],
    purchases: [],
  },
}));

vi.mock("../../app/StoreProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/StoreProvider")>();
  return {
    ...actual,
    useStore: () => ({ state, activeStore, upsertOrder: mockUpsertOrder, draftOwnerId: "uid_test" }),
  };
});

// A confirmed order holding 5 pieces — cancelling it asks the dialog.
const order: Order = {
  id: "cancel-conflicto",
  storeId: "store_olivia",
  customerId: "customer_1",
  items: [
    { lineId: "l1", productId: "p1", productName: "Anillo", quantity: 5, unitPrice: 100, subtotal: 500 },
  ],
  deposit: 0,
  orderStatus: "confirmed",
  paymentStatus: "unpaid",
  schemaVersion: 2,
  createdAt: "2026-12-10",
  updatedAt: "2026-12-11",
} as unknown as Order;

function mount() {
  return render(
    <ToastProvider>
      <OrderForm order={order} onDone={() => {}} />
    </ToastProvider>
  );
}

describe("#886 M5 — el desacuerdo sesión-fresco explica su razón desde el padre", () => {
  it("el rechazo del documento fresco muestra SU razón exacta, no el genérico del diálogo desmontado", async () => {
    localStorage.clear();
    mockUpsertOrder.mockReset().mockRejectedValueOnce(
      new CancelDeliveryConfirmationError("Tu confirmación no coincide con las entregas ya registradas: confírmala una vez más para dejar la discrepancia por escrito.")
    );
    const rendered = mount();
    // Cancel from the editor: the save intercepts and the dialog opens
    // (the order holds pieces).
    fireEvent.change(screen.getByLabelText("Estado del pedido"), { target: { value: "cancelled" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar pedido" }));
    expect(screen.getByText("¿Qué piezas sí se entregaron a la clienta?")).toBeInTheDocument();
    expect(mockUpsertOrder).not.toHaveBeenCalled();
    // Default 0 — the usual route confirms the whole order in one step.
    fireEvent.click(screen.getByRole("button", { name: "Ninguna pieza entregada — Confirmar cancelación" }));
    await waitFor(() => expect(mockUpsertOrder).toHaveBeenCalledTimes(1));
    expect(mockUpsertOrder.mock.calls[0][1]?.cancelDeliveryConfirmation).toMatchObject({ discrepancyAcknowledged: false });
    // The exact reason reaches the operator from the parent toast…
    await waitFor(() => expect(screen.getByText(/no coincide con las entregas ya registradas/)).toBeInTheDocument());
    // …and the generic save-failure note never appears.
    expect(screen.queryByText(/No se pudo guardar el pedido/)).toBeNull();
    rendered.unmount();
  });
});
