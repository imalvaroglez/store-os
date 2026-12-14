// #655 — the payment-method pending queue: a record without its method is a
// STATE, never a value. Oracles are the original fixture figures; the
// breakdown must reconcile to the cent.
import { describe, it, expect } from "vitest";
import { pendingMethodQueue, effectiveTicketMethod } from "./financialMethodQueue";
import type { LooseExpense, Purchase, PurchaseTicket } from "../types";

const NOW = "2026-12-14T00:00:00.000Z";

function ticket(id: string, overrides: Partial<PurchaseTicket> = {}): PurchaseTicket {
  return {
    id,
    totalConfirmed: 100,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as PurchaseTicket;
}

function purchase(id: string, storeId: string, overrides: Partial<Purchase> = {}): Purchase {
  return {
    id,
    storeId,
    date: "2026-12-01",
    lines: [],
    subtotal: 100,
    totalConfirmed: 100,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as Purchase;
}

function expense(id: string, storeId: string, overrides: Partial<LooseExpense> = {}): LooseExpense {
  return {
    id,
    storeId,
    amount: 50,
    date: "2026-12-02",
    category: "operation",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as LooseExpense;
}

describe("pendingMethodQueue", () => {
  const OLIVIA = "store_olivia";
  const SANTI = "store_santi";

  it("lists expense and ticket records without a method, oldest economic date first", () => {
    const queue = pendingMethodQueue({
      storeId: OLIVIA,
      purchases: [
        purchase("p1", OLIVIA, {
          date: "2026-12-05",
          name: "Compra de surtido",
          tickets: [ticket("t1", { totalConfirmed: 300 })],
        }),
        purchase("p2", OLIVIA, {
          date: "2026-12-03",
          tickets: [ticket("t2", { paymentMethod: "cash", totalConfirmed: 150 })],
        }),
      ],
      expenses: [
        expense("e1", OLIVIA, { amount: 50, date: "2026-12-02", description: "Gasolina" }),
        expense("e2", OLIVIA, { amount: 40, date: "2026-12-04", paymentMethod: "credit_card" }),
      ],
    });
    expect(queue.rows.map((row) => row.id)).toEqual(["e1", "t1"]);
    // Reconciles to the cent from the ORIGINAL figures: 50.00 + 300.00.
    expect(queue.totalCents).toBe(35000);
  });

  it("never counts a foreign store's records", () => {
    const queue = pendingMethodQueue({
      storeId: OLIVIA,
      purchases: [purchase("p1", SANTI, { tickets: [ticket("t1")] })],
      expenses: [expense("e1", SANTI)],
    });
    expect(queue.rows).toEqual([]);
    expect(queue.totalCents).toBe(0);
  });

  it("keeps a received purchase's ticket pending when the overlay does not cover it", () => {
    const received = purchase("p1", OLIVIA, {
      status: "received",
      tickets: [ticket("t1", { totalConfirmed: 200 }), ticket("t2", { totalConfirmed: 120 })],
      ticketPaymentMethods: { t1: "account" },
    });
    const queue = pendingMethodQueue({ storeId: OLIVIA, purchases: [received], expenses: [] });
    expect(queue.rows.map((row) => row.id)).toEqual(["t2"]);
    expect(queue.totalCents).toBe(12000);
  });

  it("treats each ticket independently: one classified sibling does not classify the rest", () => {
    const multi = purchase("p1", OLIVIA, {
      tickets: [
        ticket("t1", { paymentMethod: "cash", totalConfirmed: 250 }),
        ticket("t2", { totalConfirmed: 90 }),
      ],
    });
    const queue = pendingMethodQueue({ storeId: OLIVIA, purchases: [multi], expenses: [] });
    expect(queue.rows.map((row) => row.id)).toEqual(["t2"]);
    expect(queue.rows[0].linkPath).toBe("/productos/compras?abrir=p1");
  });

  it("pending means unknown — an absent method never becomes cash or zero", () => {
    const queue = pendingMethodQueue({
      storeId: OLIVIA,
      purchases: [],
      expenses: [expense("e1", OLIVIA, { amount: 50 })],
    });
    expect(queue.rows).toHaveLength(1);
    // The queue EXPOSES the pending state; it does not resolve it.
    expect(queue.rows[0].amount).toBe(50);
    expect(queue.totalCents).toBe(5000);
  });
});

describe("effectiveTicketMethod", () => {
  it("overlay wins over the ticket field", () => {
    const p = purchase("p1", "s", {
      tickets: [ticket("t1", { paymentMethod: "cash" })],
      ticketPaymentMethods: { t1: "credit_card" },
    });
    expect(effectiveTicketMethod(p, p.tickets![0])).toBe("credit_card");
  });
});
