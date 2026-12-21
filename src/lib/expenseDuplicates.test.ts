// #655 — possible-duplicate suggestions for the brief capture. Contract
// (issue #655): suggest by comercio/fecha/importe, NEVER discard or save
// automatically — the operator confirms. Two similar tickets can be
// legitimate: the suggestion is an alert with the exact figures, not a gate.
import { describe, it, expect } from "vitest";
import { possibleDuplicates } from "./expenseDuplicates";
import type { LooseExpense, Purchase } from "../types";

function expense(partial: Partial<LooseExpense>): LooseExpense {
  return {
    id: "exp_a",
    storeId: "store_1",
    amount: 87.5,
    date: "2026-12-10",
    category: "operation",
    createdAt: "2026-12-10T12:00:00.000Z",
    updatedAt: "2026-12-10T12:00:00.000Z",
    ...partial,
  };
}

function purchase(partial: Partial<Purchase>): Purchase {
  return {
    id: "pur_1",
    storeId: "store_1",
    date: "2026-12-08",
    lines: [],
    subtotal: 1250,
    totalConfirmed: 1250,
    createdAt: "2026-12-08T12:00:00.000Z",
    updatedAt: "2026-12-08T12:00:00.000Z",
    ...partial,
  };
}

describe("possibleDuplicates", () => {
  it("flags an existing expense with the same comercio, exact cents and date within ±3 days", () => {
    // 87.50 → 8750 cents exactly; captured again as "oxxo" on 2026-12-11.
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "oxxo",
      date: "2026-12-11",
      amount: 87.5,
      expenses: [expense({ id: "exp_old", description: "Oxxo", amount: 87.5, date: "2026-12-10" })],
      purchases: [],
    });
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ kind: "expense", id: "exp_old", amountCents: 8750 });
  });

  it("never matches on a one-cent difference — importe must be exact in cents", () => {
    // 8749 ≠ 8750: a different total is a different economic event.
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "oxxo",
      date: "2026-12-11",
      amount: 87.49,
      expenses: [expense({ id: "exp_old", description: "Oxxo", amount: 87.5, date: "2026-12-10" })],
      purchases: [],
    });
    expect(duplicates).toHaveLength(0);
  });

  it("honours the ±3-day window (3 days flags, 4 days does not)", () => {
    const base = { storeId: "store_1", description: "pemex", amount: 500, purchases: [], expenses: [expense({ id: "exp_old", description: "Pemex", amount: 500 })] };
    // 2026-12-10 base date: 12-13 is +3 → suggested; 12-14 is +4 → not.
    expect(possibleDuplicates({ ...base, date: "2026-12-13" })).toHaveLength(1);
    expect(possibleDuplicates({ ...base, date: "2026-12-14" })).toHaveLength(0);
    expect(possibleDuplicates({ ...base, date: "2026-12-07" })).toHaveLength(1);
    expect(possibleDuplicates({ ...base, date: "2026-12-06" })).toHaveLength(0);
  });

  it("suggests a purchase TICKET by supplier name — the classic double capture", () => {
    // Ticket totalConfirmed 1250 → 125000 cents; expense typed "colore" three
    // days after the purchase's economic date.
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "Colore",
      date: "2026-12-11",
      amount: 1250,
      expenses: [],
      purchases: [purchase({
        tickets: [{ id: "pt_1", supplierName: "Colore", totalConfirmed: 1250 }],
      })],
    });
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ kind: "purchase_ticket", id: "pt_1", purchaseId: "pur_1", amountCents: 125000 });
  });

  it("matches comercio with accents/case-insensitively and by containment (≥4 chars)", () => {
    const store = { storeId: "store_1", date: "2026-12-10", amount: 200, purchases: [], expenses: [expense({ id: "exp_old", description: "Gasolinería PéMex", amount: 200 })] };
    expect(possibleDuplicates({ ...store, description: "gasolineria pemex" })).toHaveLength(1);
    // Containment: "pemex" (5 chars) is literally inside the stored comercio.
    expect(possibleDuplicates({ ...store, description: "pemex" })).toHaveLength(1);
    expect(possibleDuplicates({ ...store, description: "GASOLINERIA PEMEX" })).toHaveLength(1);
    // Too short to contain-match alone; unrelated words never match.
    expect(possibleDuplicates({ ...store, description: "abarrotes" })).toHaveLength(0);
  });

  it("never suggests without a comercio — amount+date alone are not evidence", () => {
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      date: "2026-12-10",
      amount: 87.5,
      expenses: [expense({ id: "exp_old", description: "Oxxo" })],
      purchases: [],
    });
    expect(duplicates).toHaveLength(0);
  });

  it("excludes the record being edited and other stores", () => {
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "oxxo",
      date: "2026-12-10",
      amount: 87.5,
      expenses: [
        expense({ id: "exp_self", description: "Oxxo" }),
        expense({ id: "exp_other_store", storeId: "store_2", description: "Oxxo" }),
      ],
      purchases: [purchase({ id: "pur_other_store", storeId: "store_2", tickets: [{ id: "pt_x", supplierName: "Oxxo", totalConfirmed: 87.5 }] })],
      excludeExpenseId: "exp_self",
    });
    expect(duplicates).toHaveLength(0);
  });

  it("never matches an empty captured comercio against anything", () => {
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "",
      date: "2026-12-10",
      amount: 87.5,
      expenses: [expense({ description: undefined })],
      purchases: [],
    });
    expect(duplicates).toHaveLength(0);
  });

  it("carries the recognition label with comercio and date for the confirmation dialog", () => {
    const duplicates = possibleDuplicates({
      storeId: "store_1",
      description: "oxxo",
      date: "2026-12-11",
      amount: 87.5,
      expenses: [expense({ id: "exp_old", description: "Oxxo" })],
      purchases: [],
    });
    expect(duplicates[0].label).toContain("Oxxo");
    expect(duplicates[0].label).toContain("2026-12-10");
  });
});
