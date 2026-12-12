// #742 (Testing r6, B1): a sibling incident's UNCONFIRMED credit reservation
// is money already spoken for — the reconciliation cap of another incident on
// the same order must subtract it, exactly like the trusted callable does
// (functions/src/creditMath.mjs incidentsRefundCommittedCents). Without this,
// the restitution cap frozen at confirm was deterministically inflated and the
// release could over-restitute the clienta's origins.
import { describe, expect, it } from "vitest";
import { reconcileIncidentMoney } from "./incidentMoney";
import type { Order, OrderIncident } from "../../types";

const NOW = "2026-12-12T12:00:00.000Z";

function baseOrder(siblingEvents: OrderIncident["events"]): Order {
  return {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [{ lineId: "l1", productId: "p1", productName: "Juego", quantity: 1, unitPrice: 140, subtotal: 140 }],
    deposit: 0,
    orderStatus: "delivered",
    paymentStatus: "paid",
    paymentsReceivedCents: 13000,
    createdAt: NOW,
    updatedAt: NOW,
    incidents: [
      {
        id: "inc-cur",
        productId: "p1",
        productName: "Collar",
        quantity: 1,
        reason: "Piedra fallada",
        originalUnitPriceCents: 6000,
      },
      {
        id: "inc-sib",
        productId: "p2",
        productName: "Aretes",
        quantity: 1,
        reason: "Otra pieza",
        originalUnitPriceCents: 8000,
        resolution: {
          kind: "refund",
          destination: "credit_accepted",
          saleAdjustmentUnitCents: 8000,
          refundOwedCents: 0,
          creditPendingCents: 8000,
        },
        events: siblingEvents,
      },
    ],
  } as Order;
}

const CURRENT = {
  id: "inc-cur",
  quantity: 1,
  originalUnitPriceCents: 6000,
} as OrderIncident;

// Venta 14000, recibido 13000. Ambas piezas fuera: excedente 13000, cap de la
// pieza actual 6000. La reserva hermana SIN confirmar consume 8000 → el tope
// real de la pieza actual baja a 5000 (13000 − 8000), por debajo del cap.
describe("#742 B1 — la reserva de crédito hermana reduce el tope de restitución", () => {
  it("descuenta la reserva sin confirmar de la incidencia hermana", () => {
    const order = baseOrder([{ id: "iev-s1", at: NOW, by: "u1", kind: "resolution_agreed" }]);
    const money = reconcileIncidentMoney(order, { ...CURRENT, resolution: { kind: "refund", destination: "refund_pending" } });
    expect(money.reconciledCents).toBe(5000);
    expect(money.refundOwedCents("refund_pending")).toBe(5000);
  });

  it("no descuenta la reserva una vez confirmada (la liberación la hizo real)", () => {
    const order = baseOrder([
      { id: "iev-s1", at: NOW, by: "u1", kind: "resolution_agreed" },
      { id: "iev-s2", at: NOW, by: "u1", kind: "confirmed" },
    ]);
    const money = reconcileIncidentMoney(order, { ...CURRENT, resolution: { kind: "refund", destination: "refund_pending" } });
    expect(money.reconciledCents).toBe(6000);
  });

  it("una hermana con reembolso pendiente común también reduce el tope (caso base)", () => {
    const order = baseOrder([{ id: "iev-s1", at: NOW, by: "u1", kind: "resolution_agreed" }]);
    (order.incidents![1] as OrderIncident).resolution = {
      kind: "refund",
      destination: "refund_pending",
      saleAdjustmentUnitCents: 8000,
      refundOwedCents: 8000,
    };
    const money = reconcileIncidentMoney(order, { ...CURRENT, resolution: { kind: "refund", destination: "refund_pending" } });
    expect(money.reconciledCents).toBe(5000);
  });
});
