// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CommercialDateCard } from "./CommercialDateCard";
import { ToastProvider } from "../../design-system";
import type { Order } from "../../types";

// #773 — the consultation card: shows the declared commercial date, requires
// a motive to edit, surfaces the fail-closed period refusal verbatim, and
// renders the append-only history.

const editCommercialDate = vi.fn();
let mockUser: { uid: string; email: string | null; role: "super_admin" | "member" } | null = { uid: "u2", email: "op@example.com", role: "member" };
vi.mock("../../app/StoreProvider", () => ({
  useStore: () => ({ editCommercialDate, authUser: mockUser }),
}));

const order: Order = {
  id: "o773",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "o773_L0", productName: "Pinza", quantity: 1, unitPrice: 100, subtotal: 100 }],
  deposit: 0,
  orderStatus: "confirmed",
  paymentStatus: "unpaid",
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
} as unknown as Order;

function renderCard(overrides: Partial<Order> = {}) {
  return render(<ToastProvider><CommercialDateCard order={{ ...order, ...overrides }} /></ToastProvider>);
}

beforeEach(() => { vi.clearAllMocks(); mockUser = { uid: "u2", email: "op@example.com", role: "member" }; });

describe("#773 CommercialDateCard", () => {
  it("shows the declared date and the audit history", () => {
    renderCard({
      commercialDate: "2026-12-10",
      commercialDateEdits: [{ from: null, to: "2026-12-10", reason: "Captura tardía", by: "u2", at: "2026-12-11T00:00:00.000Z" }],
    });
    // es-MX formatting, never raw ISO.
    expect(screen.getAllByText(/10 dic.*2026/).length).toBeGreaterThan(0);
    expect(screen.getByText(/sin fecha → .* · Captura tardía/)).toBeTruthy();
  });

  it("an undeclared date is explicit, never substituted", () => {
    renderCard();
    expect(screen.getByText(/Sin declarar/)).toBeTruthy();
  });

  it("saves the edit with date and motive", async () => {
    editCommercialDate.mockResolvedValue(undefined);
    renderCard({ commercialDate: "2026-12-10" });
    fireEvent.click(screen.getByRole("button", { name: "Corregir fecha" }));
    const dateInput = screen.getByLabelText("Fecha comercial") as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2026-12-12" } });
    fireEvent.change(screen.getByLabelText(/Motivo de la corrección/), { target: { value: "Se capturó dos días después" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(editCommercialDate).toHaveBeenCalledWith(expect.objectContaining({ id: "o773" }), "2026-12-12", "Se capturó dos días después"));
  });

  it("refuses in Spanish when there is no session instead of a raw SDK error", async () => {
    mockUser = null;
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Declarar fecha" }));
    fireEvent.change(screen.getByLabelText("Fecha comercial"), { target: { value: "2026-11-20" } });
    fireEvent.change(screen.getByLabelText(/Motivo de la corrección/), { target: { value: "Motivo válido" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Inicia sesión"));
    expect(editCommercialDate).not.toHaveBeenCalled();
  });

  it("surfaces the fail-closed period refusal verbatim", async () => {
    editCommercialDate.mockRejectedValue(Object.assign(new Error("El periodo 2026-11 ya tiene un cierre autorizado."), { name: "CommercialDatePeriodClosed" }));
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Declarar fecha" }));
    fireEvent.change(screen.getByLabelText("Fecha comercial"), { target: { value: "2026-11-20" } });
    fireEvent.change(screen.getByLabelText(/Motivo de la corrección/), { target: { value: "Motivo válido" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("cierre autorizado"));
  });
});
