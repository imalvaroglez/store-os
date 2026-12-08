import { describe, expect, it } from "vitest";
import type { Order, OrderPayment } from "../types";
import { orderSettlement } from "./orderSettlement";

const order = (patch: Partial<Order> = {}): Order => ({
  id: "order-abcdef", storeId: "s", customerId: "customer", deposit: 0,
  orderStatus: "delivered", paymentStatus: "unpaid",
  createdAt: "2026-10-13T18:00:00Z", updatedAt: "2026-12-01T18:00:00Z",
  items: [{ productName: "Pieza", quantity: 1, subtotal: 300, unitPrice: 300, cost: 100 }],
  ...patch,
});
const payment = (id: string, date: string, amount: number, method: OrderPayment["method"] = "cash"): OrderPayment => ({
  id, date, amount, amountCents: amount * 100, method, orderId: "order-abcdef", storeId: "s",
  kind: amount < 0 ? "adjustment" : "payment", createdBy: "owner", createdAt: date,
});

describe("settlement basis", () => {
  it("recognizes an order once, at full payment regardless of order or delivery date", () => {
    const o = order({ promisedDate: "2027-01-01" });
    const payments = [payment("advance", "2026-11-30", 100), payment("final", "2026-12-02", 200, "transfer")];
    expect(orderSettlement(o, payments, "2026-11")).toMatchObject({ grossCents: 0, advanceCents: 10000, receivableCents: 20000 });
    expect(orderSettlement(o, payments, "2026-12")).toMatchObject({ grossCents: 30000, recognizedAt: "2026-12-02", advanceCents: 0, receivableCents: 0 });
    expect(orderSettlement(o, [payment("final", "2026-11-30", 300)], "2026-11").grossCents).toBe(30000);
  });
  it("includes a dated, auditable credit toward payoff but does not treat it as cash", () => {
    const o = order({ creditAppliedCents: 8000, creditLedger: [
      { id: "credit", fromOrderId: "other", amountCents: 8000, kind: "application", at: "2026-12-02T20:00:00Z", by: "owner" },
    ] });
    const payments = [payment("tender", "2026-11-30", 220)];
    expect(orderSettlement(o, payments, "2026-11").grossCents).toBe(0);
    expect(orderSettlement(o, payments, "2026-12").grossCents).toBe(30000);
    expect(orderSettlement(order({ creditAppliedCents: 8000 }), payments, "2026-12").unverified).toBeTruthy();
  });
  it("retains cancelled cash as potentially refundable without selling or exposing a fictitious debt", () => {
    expect(orderSettlement(order({ orderStatus: "cancelled" }), [payment("advance", "2026-11-04", 100)], "2026-11"))
      .toMatchObject({ grossCents: 0, receivableCents: 0, refundExposureCents: 10000 });
  });
  it("uses a documented month without manufacturing a day or adding a second receipt", () => {
    const o = order({ deposit: 300, paymentStatus: "paid" });
    expect(orderSettlement(o, [], "2026-11")).toMatchObject({ grossCents: 0, unverified: true });
    expect(orderSettlement(o, [], "2026-11", { kind: "settled", date: "2026-11", orderCents: 30000, legacyCents: 30000 }))
      .toMatchObject({ grossCents: 30000, recognizedAt: "2026-11" });
    expect(orderSettlement(o, [], "2026-11", { kind: "settled", date: "2026-11", orderCents: 29999, legacyCents: 30000 }).unverified).toBeTruthy();
  });
  it("keeps an order unsettled when a documented charge leaves part of its value unpaid — never a sale", () => {
    const o = order({ deposit: 190, paymentStatus: "paid", items: [{ productName: "Pieza", quantity: 1, subtotal: 190, unitPrice: 190, cost: 100 }] });
    const charge = { kind: "legacy_receipt", date: "2026-11-01", amountCents: 18500, method: "transfer", orderCents: 19000, legacyCents: 19000 } as const;
    // $185 of $190 without the documented remainder: the evidence is incomplete and the order stays unreadable.
    expect(orderSettlement(o, [], "2026-11", charge)).toMatchObject({ grossCents: 0, unverified: true, receivableCents: 0 });
    // With the remainder documented: no sale, the charge is an advance and the unpaid $5 is the open balance.
    expect(orderSettlement(o, [], "2026-11", { ...charge, unsettledCents: 500 })).toMatchObject({
      grossCents: 0, advanceCents: 18500, receivableCents: 500, unverified: false, unresolvedLegacyCents: 0,
    });
    // A remainder that does not account for the registered value exactly is not evidence.
    for (const unsettledCents of [499, 501, 0, -500, 12.5]) {
      expect(orderSettlement(o, [], "2026-11", { ...charge, unsettledCents }).unverified, `remainder ${unsettledCents}`).toBe(true);
    }
  });
  it("keeps a receipt reversal from manufacturing a recognized sale", () => {
    const payments = [payment("tender", "2026-11-10", 300), payment("undo", "2026-11-11", -100)];
    expect(orderSettlement(order(), payments, "2026-11")).toMatchObject({ grossCents: 0, advanceCents: 20000, receivableCents: 10000 });
  });
  it("never recognizes a converted order or documented consignment", () => {
    const payments = [payment("tender", "2026-11-10", 300)];
    expect(orderSettlement(order({ convertedToPointId: "point" }), payments, "2026-11").grossCents).toBe(0);
    expect(orderSettlement(order(), [], "2026-11", { kind: "consignment", orderCents: 30000 }).receivableCents).toBe(0);
  });
});
