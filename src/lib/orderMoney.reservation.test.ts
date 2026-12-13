// #742 (Testing r6, B2): "Devuelto" may only show money that actually left —
// an unconfirmed credit reservation is NOT a refund executed. The executed
// figure comes from the refundExecutedCents events, never from
// committed − pending (that subtraction minted $50 "Devuelto" out of a
// reservation, and made "Por devolver" contradict the server cap).
import { describe, expect, it } from "vitest";
import {
  incidentsRefundCommittedCents,
  incidentsRefundExecutedCents,
  incidentsRefundPendingCents,
} from "./orderMoney";
import type { OrderIncident } from "../types";

const NOW = "2026-12-12T12:00:00.000Z";

function incident(resolution: Partial<OrderIncident["resolution"]>, events: OrderIncident["events"]): OrderIncident {
  return {
    id: "inc-1",
    productId: "p1",
    productName: "Collar",
    quantity: 1,
    reason: "Piedra fallada",
    originalUnitPriceCents: 5000,
    resolution: { kind: "refund", saleAdjustmentUnitCents: 5000, ...resolution } as OrderIncident["resolution"],
    events,
  } as OrderIncident;
}

describe("#742 B2 — derivadas de devolución con reserva de crédito", () => {
  it("crédito acordado sin confirmar NO es dinero devuelto (escenario del retorno)", () => {
    const incidents = [incident(
      { destination: "credit_accepted", refundOwedCents: 0, creditPendingCents: 5000 },
      [{ id: "e1", at: NOW, by: "u", kind: "resolution_agreed" }],
    )];
    expect(incidentsRefundCommittedCents(incidents)).toBe(5000); // reserva el disponible
    expect(incidentsRefundPendingCents(incidents)).toBe(0); // no es efectivo pendiente
    expect(incidentsRefundExecutedCents(incidents)).toBe(0); // nada salió de la caja
  });

  it("reembolso confirmado con devolución ejecutada cuenta lo ejecutado, no la resta", () => {
    const incidents = [incident(
      { destination: "refund_pending", refundOwedCents: 3000 },
      [
        { id: "e1", at: NOW, by: "u", kind: "resolution_agreed" },
        { id: "e2", at: NOW, by: "u", kind: "confirmed", detail: { refundExecutedCents: 3000 } },
      ],
    )];
    expect(incidentsRefundExecutedCents(incidents)).toBe(3000);
    expect(incidentsRefundPendingCents(incidents)).toBe(0);
  });

  it("mixto: reembolso pendiente + crédito reservado no inventa devuelto ni efectivo", () => {
    const incidents = [
      incident(
        { destination: "refund_pending", refundOwedCents: 3000 },
        [{ id: "e1", at: NOW, by: "u", kind: "resolution_agreed" }],
      ),
      incident(
        { destination: "credit_accepted", refundOwedCents: 0, creditPendingCents: 4000 },
        [{ id: "e2", at: NOW, by: "u", kind: "resolution_agreed" }],
      ),
    ];
    expect(incidentsRefundCommittedCents(incidents)).toBe(7000);
    expect(incidentsRefundPendingCents(incidents)).toBe(3000); // techo del servidor
    expect(incidentsRefundExecutedCents(incidents)).toBe(0);
  });

  it("menor: la reserva sin confirmar suprime el fallback legado unit×qty", () => {
    const incidents = [incident(
      { creditPendingCents: 5000 }, // sin refundOwedCents: caería al fallback 5000×1
      [{ id: "e1", at: NOW, by: "u", kind: "resolution_agreed" }],
    )];
    expect(incidentsRefundCommittedCents(incidents)).toBe(5000);
  });
});
