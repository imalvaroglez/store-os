// @vitest-environment jsdom
// #742 (Testing r6, B3): the agree→confirm credit reservation must be VISIBLE
// (destination, amount, window) and a release that failed post-confirm must
// be RETRYABLE from the sheet — symmetric with the restitution retry.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../design-system";
import { IncidentSheet } from "./IncidentSheet";
import type { Order, OrderIncident, Product } from "../../types";

const mocks = vi.hoisted(() => ({
  state: { products: [] as Product[] },
  activeStore: { id: "s1" },
  openIncident: vi.fn(),
  applyIncidentEvent: vi.fn(),
}));
vi.mock("../../app/StoreProvider", () => ({ useStore: () => mocks }));

const NOW = "2026-12-12T12:00:00.000Z";

function baseOrder(confirmed: boolean, commitments?: Record<string, number>): Order {
  const events: OrderIncident["events"] = [
    { id: "iev-1", at: NOW, by: "u1", kind: "opened" },
    { id: "iev-2", at: NOW, by: "u1", kind: "resolution_agreed" },
    ...(confirmed ? [{ id: "iev-c9", at: NOW, by: "u1", kind: "confirmed" } as const] : []),
  ];
  return {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [{ lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 100, subtotal: 100 }],
    deposit: 0,
    orderStatus: "delivered",
    paymentStatus: "paid",
    paymentsReceivedCents: 5000,
    createdAt: NOW,
    updatedAt: NOW,
    incidents: [{
      id: "inc-1",
      productId: "p1",
      productName: "Collar",
      quantity: 1,
      reason: "Piedra fallada",
      originalUnitPriceCents: 5000,
      resolution: { kind: "refund", destination: "credit_accepted", saleAdjustmentUnitCents: 5000, refundOwedCents: 0, creditPendingCents: 5000 },
      events,
    } as OrderIncident],
    ...(commitments ? { incidentRefundCommitments: commitments } : {}),
  } as Order;
}

function renderSheet(order: Order) {
  mocks.state.products = [];
  return render(
    <ToastProvider>
      <IncidentSheet order={order} open onClose={() => {}} />
    </ToastProvider>
  );
}

beforeEach(() => {
  mocks.applyIncidentEvent.mockReset();
});

describe("#742 B3 — reserva de crédito visible y liberable", () => {
  it("muestra destino, importe y ventana de la reserva mientras no se confirma", () => {
    renderSheet(baseOrder(false));
    expect(screen.getByText(/Crédito reservado/)).toBeTruthy();
    expect(screen.getAllByText("$50.00").length).toBeGreaterThan(0);
    expect(screen.getByText(/al confirmar la recepción/i)).toBeTruthy();
  });

  it("la reserva también se ve en modo consulta (pedido convertido)", () => {
    const order = { ...baseOrder(false), convertedToPointId: "pdv-1" } as Order;
    renderSheet(order);
    expect(screen.getByText(/Crédito reservado/)).toBeTruthy();
  });

  it("confirmada con liberación pendiente ofrece reintento que repite el evento confirmado", async () => {
    mocks.applyIncidentEvent.mockResolvedValue(undefined);
    renderSheet(baseOrder(true, { "inc-1": 5000 }));
    const retry = await screen.findByRole("button", { name: "Reintentar liberación del saldo" });
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.applyIncidentEvent).toHaveBeenCalledTimes(1));
    const [, incidentId, event] = mocks.applyIncidentEvent.mock.calls[0];
    expect(incidentId).toBe("inc-1");
    expect(event).toMatchObject({ id: "iev-c9", kind: "confirmed" });
  });

  it("sin reserva pendiente en el acumulador no ofrece reintento", () => {
    renderSheet(baseOrder(true, { "inc-1": 0 }));
    expect(screen.queryByRole("button", { name: "Reintentar liberación del saldo" })).toBeNull();
    expect(screen.queryByText(/no se completó/i)).toBeNull();
  });
});
