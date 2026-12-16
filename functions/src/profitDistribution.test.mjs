// #653 — unit tests of the server-side receivable balance the compensation
// validations rely on. Expected values come from the approved contract.
import { describe, expect, it } from "vitest";
import { confirmedReceivableBalances } from "./profitDistribution.mjs";

const event = (over) => ({ id: "e1", storeId: "s1", counterpartyId: "operadora", amountCents: 100, economicDate: "2026-11-01", concept: "x", createdAt: "t", createdBy: "u", ...over });

describe("confirmedReceivableBalances (#653)", () => {
  it("cargo 200 − reembolso 50 = saldo confirmado 150", () => {
    const balances = confirmedReceivableBalances([
      event({ id: "c1", kind: "personal_charge_covered", amountCents: 20000 }),
      event({ id: "r1", kind: "reimbursement", amountCents: 5000 }),
    ]);
    expect(balances.get("operadora")).toBe(15000);
  });

  it("la compensación previa reduce el saldo disponible sin caja", () => {
    const balances = confirmedReceivableBalances([
      event({ id: "c1", kind: "personal_charge_covered", amountCents: 20000 }),
      event({ id: "s1__d1__ferCents", kind: "distribution_compensation", amountCents: 5000, originRef: "d1", shareKey: "ferCents" }),
    ]);
    expect(balances.get("operadora")).toBe(15000);
  });

  it("la reversión bounded del reembolso reintegra solo el remanente", () => {
    const balances = confirmedReceivableBalances([
      event({ id: "c1", kind: "personal_charge_covered", amountCents: 20000 }),
      event({ id: "r1", kind: "reimbursement", amountCents: 5000 }),
      event({ id: "r1_rev", kind: "reimbursement_reversal", amountCents: 4000, reverses: "r1" }),
    ]);
    expect(balances.get("operadora")).toBe(19000);
  });

  it("un adelanto de tercero NO es saldo por cobrar compensable", () => {
    const balances = confirmedReceivableBalances([
      event({ id: "a1", kind: "third_party_advance", amountCents: 20000 }),
    ]);
    expect(balances.get("operadora")).toBeUndefined();
  });

  it("cero cargos confirmados = sin saldo (no compensable)", () => {
    const balances = confirmedReceivableBalances([]);
    expect(balances.size).toBe(0);
  });
});
