// #653 — pruebas del motor puro de distribución compensada. Los valores
// esperados provienen de los criterios de aceptación aprobados (PO, 11-dic),
// nunca del algoritmo bajo prueba.
import { describe, expect, it } from "vitest";
import {
  compensatedDistribution,
  effectiveDistributionLiquidity,
  compensationEventId,
} from "./compensatedDistribution";

const split = { ferCents: 50_000, oliviaCents: 30_000, investorCents: 20_000 };

describe("compensatedDistribution", () => {
  it("fixture 1: bruto 500/300/200, deuda confirmada 200 → compensación 200, transferencia 300, deuda 0", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [
        { counterpartyId: "operadora", balanceCents: 20_000, state: "pendiente" },
      ],
      elections: [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 20_000 }],
    });
    expect(result.shares.ferCents).toEqual({
      grossCents: 50_000,
      eligibleDebtCents: 20_000,
      compensatedCents: 20_000,
      netTransferCents: 30_000,
      receivableRemainingCents: 0,
    });
    // El fondo permanece en el negocio y el inversionista se provisiona:
    // nada de eso es transferencia neta de esta autorización.
    expect(result.shares.oliviaCents.netTransferCents).toEqual(30_000);
    expect(result.shares.investorCents.netTransferCents).toEqual(20_000);
    expect(result.totalCompensatedCents).toEqual(20_000);
    expect(result.totalNetTransferCents).toEqual(80_000);
    expect(result.blockers).toEqual([]);
  });

  it("fixture 2: base 200, participación 100, deuda 200 → compensación 100, neto 0, deuda remanente 100", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 20_000,
      split: { ferCents: 10_000, oliviaCents: 6_000, investorCents: 4_000 },
      receivables: [{ counterpartyId: "operadora", balanceCents: 20_000, state: "pendiente" }],
      elections: [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 10_000 }],
    });
    expect(result.shares.ferCents).toEqual({
      grossCents: 10_000,
      eligibleDebtCents: 20_000,
      compensatedCents: 10_000,
      netTransferCents: 0,
      receivableRemainingCents: 10_000,
    });
    expect(result.totalCompensatedCents).toEqual(10_000);
    expect(result.totalNetTransferCents).toEqual(10_000);
  });

  it("sin deuda elegible: sin compensación, sin efecto", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [],
      elections: [],
    });
    expect(result.totalCompensatedCents).toEqual(0);
    expect(result.totalNetTransferCents).toEqual(100_000);
    expect(result.shares.ferCents.netTransferCents).toEqual(50_000);
  });

  it("bloquea compensar una deuda de OTRA contraparte aunque se elija", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [{ counterpartyId: "otra", balanceCents: 20_000, state: "pendiente" }],
      elections: [{ shareKey: "ferCents", counterpartyId: "otra", amountCents: 20_000 }],
      holderByShare: { ferCents: "operadora" },
    });
    expect(result.shares.ferCents.compensatedCents).toEqual(0);
    expect(result.blockers.length).toBeGreaterThan(0);
    expect(result.blockers[0]).toContain("otra");
  });

  it("la elección se acota al mínimo entre participación y saldo confirmado (nunca excede)", () => {
    // Elección abusiva de 999 sobre participación 100 y deuda 50.
    const result = compensatedDistribution({
      authorizedAmountCents: 10_000,
      split: { ferCents: 10_000, oliviaCents: 0, investorCents: 0 },
      receivables: [{ counterpartyId: "operadora", balanceCents: 5_000, state: "parcial" }],
      elections: [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 99_900 }],
    });
    expect(result.shares.ferCents.compensatedCents).toEqual(5_000);
    expect(result.totalCompensatedCents).toEqual(5_000);
    expect(result.blockers.some((b) => b.includes("acotada"))).toBe(true);
  });

  it("dos elecciones sobre la misma contraparte no exceden su saldo confirmado", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [{ counterpartyId: "operadora", balanceCents: 20_000, state: "pendiente" }],
      elections: [
        { shareKey: "ferCents", counterpartyId: "operadora", amountCents: 15_000 },
        { shareKey: "oliviaCents", counterpartyId: "operadora", amountCents: 15_000 },
      ],
    });
    expect(result.totalCompensatedCents).toEqual(20_000);
    expect(result.shares.oliviaCents.compensatedCents).toEqual(5_000);
    expect(result.blockers.some((b) => b.includes("saldo"))).toBe(true);
  });

  it("una contraparte sin evidencia se distingue de saldo cero confirmado (desconocido ≠ cero)", () => {
    const unknown = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [],
      elections: [],
      receivablesEvidenceStatus: "unknown",
    });
    expect(unknown.receivablesEvidenceStatus).toEqual("unknown");
    expect(unknown.blockers).toEqual([]);
    const confirmedZero = compensatedDistribution({
      authorizedAmountCents: 100_000,
      split,
      receivables: [],
      elections: [],
      receivablesEvidenceStatus: "confirmed",
    });
    expect(confirmedZero.receivablesEvidenceStatus).toEqual("confirmed");
  });

  it("la suma exacta: bruto = compensado + transferido por participante y en total", () => {
    const result = compensatedDistribution({
      authorizedAmountCents: 100_001,
      split: { ferCents: 50_001, oliviaCents: 30_000, investorCents: 20_000 },
      receivables: [{ counterpartyId: "operadora", balanceCents: 12_345, state: "pendiente" }],
      elections: [{ shareKey: "ferCents", counterpartyId: "operadora", amountCents: 12_345 }],
    });
    expect(result.totalCompensatedCents + result.totalNetTransferCents).toEqual(100_001);
    for (const share of Object.values(result.shares)) {
      expect(share.compensatedCents + share.netTransferCents).toEqual(share.grossCents);
    }
  });
});

describe("effectiveDistributionLiquidity", () => {
  it("fixture 3: liquidez 800 tras deuda bancaria y reservas previas; se valida transferencia 300 + reserva nueva 200", () => {
    const view = effectiveDistributionLiquidity({
      registeredCashCents: 80_000,
      pendingCardObligationCents: 0,
      pendingDistributionCents: 0,
      netTransferCents: 30_000,
      newReserveCents: 20_000,
    });
    expect(view.availableCents).toEqual(80_000);
    expect(view.requiredCents).toEqual(50_000);
    expect(view.status).toEqual("ok");
    expect(view.blockers).toEqual([]);
  });

  it("un requerimiento mayor que la disponibilidad bloquea aunque el escenario cuadre aritméticamente", () => {
    const view = effectiveDistributionLiquidity({
      registeredCashCents: 40_000,
      pendingCardObligationCents: 0,
      pendingDistributionCents: 0,
      netTransferCents: 30_000,
      newReserveCents: 20_000,
    });
    expect(view.status).toEqual("blocked");
    expect(view.blockers.length).toBeGreaterThan(0);
  });

  it("la obligación de tarjeta y los repartos comprometidos reducen la disponibilidad", () => {
    const view = effectiveDistributionLiquidity({
      registeredCashCents: 100_000,
      pendingCardObligationCents: 30_000,
      pendingDistributionCents: 20_000,
      netTransferCents: 10_000,
      newReserveCents: 0,
    });
    expect(view.availableCents).toEqual(50_000);
    expect(view.status).toEqual("ok");
  });

  it("caja desconocida nunca es cero: bloquea la autorización", () => {
    const view = effectiveDistributionLiquidity({
      registeredCashCents: undefined,
      pendingCardObligationCents: 0,
      pendingDistributionCents: 0,
      netTransferCents: 10_000,
      newReserveCents: 0,
    });
    expect(view.status).toEqual("unknown");
    expect(view.blockers).toContain("La caja registrada no está verificada: desconocido, no cero.");
  });
});

describe("compensationEventId", () => {
  it("es determinista por tienda, reparto y participación (reintento idempotente)", () => {
    expect(compensationEventId("s1", "s1__2026-11__dist1", "ferCents"))
      .toEqual("s1__s1__2026-11__dist1__ferCents");
    expect(compensationEventId("s1", "s1__2026-11__dist1", "ferCents"))
      .toEqual(compensationEventId("s1", "s1__2026-11__dist1", "ferCents"));
  });
});
