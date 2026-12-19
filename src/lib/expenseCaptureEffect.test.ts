// #655 — the summarized effect shown BEFORE saving a loose expense. Contract
// (issue #655): "Mostrar efecto resumido antes de guardar: inventario, gasto
// del periodo, obligación y/o caja según clasificación, sin exigir
// conocimientos contables." The money semantics MUST mirror position.ts's
// classification switch exactly (one canonical rule, two presentations).
// All expected figures below are hand-computed integer cents.
import { describe, it, expect } from "vitest";
import { expenseCaptureEffect } from "./expenseCaptureEffect";

describe("expenseCaptureEffect", () => {
  it("returns nothing for an empty or invalid capture — nothing is saved yet", () => {
    expect(expenseCaptureEffect({ amount: 0, category: "operation", simplified: false, paymentMethod: "" })).toBeNull();
    expect(expenseCaptureEffect({ amount: -5, category: "operation", simplified: false, paymentMethod: "" })).toBeNull();
    expect(expenseCaptureEffect({ amount: Number.NaN, category: "operation", simplified: false, paymentMethod: "" })).toBeNull();
  });

  it("operation without simplification: pending assignment, cash leaves the box", () => {
    // 87.5 → 8750 cents; display exact $87.50.
    const effect = expenseCaptureEffect({ amount: 87.5, category: "operation", simplified: false, paymentMethod: "cash" });
    expect(effect).not.toBeNull();
    expect(effect!.money).toContain("$87.50");
    expect(effect!.money).toContain("caja");
    expect(effect!.destination).toContain("Pendiente de asignar");
  });

  it("simplified: recognized as period expense; credit card increases card debt, not cash", () => {
    // 1250 → 125000 cents → $1,250.00.
    const effect = expenseCaptureEffect({ amount: 1250, category: "operation", simplified: true, paymentMethod: "credit_card" });
    expect(effect!.destination).toContain("Gasto del periodo");
    expect(effect!.destination).toContain("$1,250.00");
    expect(effect!.money).toContain("adeudo de tarjeta");
    expect(effect!.money).toContain("$1,250.00");
    // Card debt does NOT leave the box today — the line says so explicitly.
    expect(effect!.money).toContain("la caja no cambia");
  });

  it("supplies with units: stash of units charged per unit on consumption, never today", () => {
    // 41.38 → 4138 cents over 100 units: floor 41¢, remainder 38 → the first
    // 38 units carry one extra cent. Exact total always 4138.
    const effect = expenseCaptureEffect({ amount: 41.38, category: "supplies", simplified: false, quantity: 100, paymentMethod: "account" });
    expect(effect!.destination).toContain("100 unidades");
    expect(effect!.destination).toContain("al consumirse");
    expect(effect!.details.join(" ")).toContain("$0.41");
    expect(effect!.details.join(" ")).toContain("$0.42");
    expect(effect!.details.join(" ")).toContain("38");
    expect(effect!.money).toContain("(débito)");
    expect(effect!.money).toContain("$41.38");
  });

  it("supplies without units keep the pending-assignment wording (form validates units)", () => {
    const effect = expenseCaptureEffect({ amount: 41.38, category: "supplies", simplified: false, paymentMethod: "cash" });
    expect(effect!.destination).toContain("Pendiente de asignar");
  });

  it("account and third-party money lines mirror the position classification", () => {
    const account = expenseCaptureEffect({ amount: 10, category: "operation", simplified: false, paymentMethod: "account" });
    expect(account!.money).toContain("caja");
    const thirdParty = expenseCaptureEffect({ amount: 10, category: "operation", simplified: false, paymentMethod: "third_party_advance" });
    expect(thirdParty!.money).toContain("tercero");
    expect(thirdParty!.money).toContain("$10.00");
  });

  it("an unclassified method is a pending STATE, never cash and never zero", () => {
    const effect = expenseCaptureEffect({ amount: 30, category: "operation", simplified: false, paymentMethod: "" });
    expect(effect!.money).toContain("pendiente");
    expect(effect!.money).toContain("no cuenta como caja");
  });

  it("qa-20261218-01 M4: a pre-activation date is annotated — it will NOT enter the position's caja/adeudos (T0 filter)", () => {
    const effect = expenseCaptureEffect({
      amount: 100, category: "operation", simplified: false, paymentMethod: "cash",
      expenseDate: "2026-01-10", activatedAt: "2026-11-01T00:00:00.000Z",
    });
    expect(effect!.details.some((detail) => detail.includes("anterior al inicio de la posición"))).toBe(true);
    expect(effect!.details.some((detail) => detail.includes("2026-11-01"))).toBe(true);
  });

  it("qa-20261218-01 M4: a date on/after activation, or without a loaded activation, gets no annotation", () => {
    const cases = [
      expenseCaptureEffect({ amount: 100, category: "operation", simplified: false, paymentMethod: "cash", expenseDate: "2026-11-01", activatedAt: "2026-11-01T00:00:00.000Z" }),
      expenseCaptureEffect({ amount: 100, category: "operation", simplified: false, paymentMethod: "cash", expenseDate: "2026-12-05", activatedAt: "2026-11-01T00:00:00.000Z" }),
      expenseCaptureEffect({ amount: 100, category: "operation", simplified: false, paymentMethod: "cash", expenseDate: "2026-01-10" }),
    ];
    for (const effect of cases) {
      expect(effect!.details.some((detail) => detail.includes("anterior al inicio de la posición"))).toBe(false);
    }
  });
});
