// @vitest-environment jsdom
// #655 — recoverable capture draft. Contract (issue #655 AC): "Doble envío
// de una misma intención no duplica; borrador y navegación recuperables."
// localStorage use is the AGENTS.md-approved authenticated-user draft slot:
// store-scoped, never money math from stored values (raw strings only), and
// never persisted for an EDIT of an existing expense (that record is its own
// evidence).
import { describe, it, expect, beforeEach } from "vitest";
import { saveExpenseDraft, loadExpenseDraft, clearExpenseDraft, expenseDraftHasContent, type ExpenseDraft } from "./expenseDraft";

const draft: ExpenseDraft = {
  amountText: "41.38",
  date: "2026-12-17",
  description: "gasolina del viaje",
  category: "operation",
  quantityText: "",
  simplified: false,
  paymentMethod: "cash",
};

beforeEach(() => localStorage.clear());

describe("expenseDraft", () => {
  it("round-trips the raw capture strings per store", () => {
    saveExpenseDraft("store_1", draft);
    expect(loadExpenseDraft("store_1")).toEqual(draft);
  });

  it("keeps stores isolated — one store's draft never leaks into another", () => {
    saveExpenseDraft("store_1", draft);
    expect(loadExpenseDraft("store_2")).toBeNull();
  });

  it("clear removes only that store's draft", () => {
    saveExpenseDraft("store_1", draft);
    clearExpenseDraft("store_1");
    expect(loadExpenseDraft("store_1")).toBeNull();
  });

  it("a corrupted payload reads as no draft (never throws, never invents)", () => {
    localStorage.setItem("store-os:draft:expense:store_1", "{not json");
    expect(loadExpenseDraft("store_1")).toBeNull();
  });

  it("an out-of-contract payload (missing fields) reads as no draft", () => {
    localStorage.setItem("store-os:draft:expense:store_1", JSON.stringify({ amountText: "5" }));
    expect(loadExpenseDraft("store_1")).toBeNull();
  });

  it("hasContent distinguishes a real in-progress capture from an untouched form", () => {
    expect(expenseDraftHasContent({ ...draft, amountText: "", description: "" })).toBe(false);
    expect(expenseDraftHasContent({ ...draft })).toBe(true);
    expect(expenseDraftHasContent({ ...draft, amountText: "", description: "g" })).toBe(true);
  });
});
