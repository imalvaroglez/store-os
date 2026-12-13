import { describe, expect, it } from "vitest";

import type { Order } from "../types";
import { applyCommercialDateEdit, isValidCommercialDate, migrateOrder } from "./orders";

function baseOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [],
    deposit: 0,
    orderStatus: "confirmed",
    paymentStatus: "unpaid",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    schemaVersion: 2,
    ...overrides,
  } as Order;
}

describe("#773 isValidCommercialDate", () => {
  it("accepts real calendar dates", () => {
    expect(isValidCommercialDate("2026-12-24")).toBe(true);
    expect(isValidCommercialDate("2024-02-29")).toBe(true);
  });
  it("rejects malformed and impossible dates (unknown is never a value)", () => {
    expect(isValidCommercialDate("2026-02-30")).toBe(false);
    expect(isValidCommercialDate("2026-13-01")).toBe(false);
    expect(isValidCommercialDate("24/12/2026")).toBe(false);
    expect(isValidCommercialDate("")).toBe(false);
    expect(isValidCommercialDate(undefined)).toBe(false);
    expect(isValidCommercialDate(20261224)).toBe(false);
  });
});

describe("#773 applyCommercialDateEdit", () => {
  it("appends one audited entry and sets the new date", () => {
    const order = baseOrder({ commercialDate: "2026-12-01" });
    const edited = applyCommercialDateEdit(order, {
      to: "2026-12-02",
      reason: "El pedido se capturó un día después de la venta",
      by: "uid-1",
      at: "2026-12-03T00:00:00.000Z",
    });
    expect(edited.commercialDate).toBe("2026-12-02");
    expect(edited.commercialDateEdits).toEqual([
      { from: "2026-12-01", to: "2026-12-02", reason: "El pedido se capturó un día después de la venta", by: "uid-1", at: "2026-12-03T00:00:00.000Z" },
    ]);
    // The technical creation date is untouched.
    expect(edited.createdAt).toBe(order.createdAt);
  });

  it("records from=null when the date was previously absent", () => {
    const edited = applyCommercialDateEdit(baseOrder(), {
      to: "2026-11-30",
      reason: "Se declara la fecha comercial original",
      by: "uid-1",
    });
    expect(edited.commercialDateEdits?.[0]?.from).toBeNull();
  });

  it("accumulates entries append-only across successive edits", () => {
    let order = applyCommercialDateEdit(baseOrder(), { to: "2026-12-01", reason: "Primer motivo válido", by: "uid-1" });
    order = applyCommercialDateEdit(order, { to: "2026-12-05", reason: "Segundo motivo válido", by: "uid-2" });
    expect(order.commercialDateEdits).toHaveLength(2);
    expect(order.commercialDateEdits?.[1]?.from).toBe("2026-12-01");
  });

  it("rejects an invalid date, an unchanged date and an empty motive", () => {
    const order = baseOrder({ commercialDate: "2026-12-01" });
    expect(() => applyCommercialDateEdit(order, { to: "2026-02-30", reason: "motivo", by: "u" })).toThrow();
    expect(() => applyCommercialDateEdit(order, { to: "2026-12-01", reason: "motivo", by: "u" })).toThrow();
    expect(() => applyCommercialDateEdit(order, { to: "2026-12-02", reason: "   ", by: "u" })).toThrow();
  });
});

describe("#773 migrateOrder carries the commercial date evidence verbatim", () => {
  const raw = {
    id: "o1",
    storeId: "s1",
    customerId: "c1",
    items: [{ lineId: "o1_L0", productId: "p1", productName: "Pinza", quantity: 1, unitPrice: 10, subtotal: 10 }],
    deposit: 0,
    orderStatus: "confirmed",
    commercialDate: "2026-12-01",
    commercialDateEdits: [{ from: null, to: "2026-12-01", reason: "Declaración inicial tardía", by: "uid-1", at: "2026-12-02T00:00:00.000Z" }],
  };

  it("keeps well-formed date and ledger", () => {
    const migrated = migrateOrder(raw);
    expect(migrated.commercialDate).toBe("2026-12-01");
    expect(migrated.commercialDateEdits).toHaveLength(1);
  });

  it("drops corrupt evidence instead of repairing or inventing it", () => {
    const migrated = migrateOrder({ ...raw, commercialDate: "2026-02-31", commercialDateEdits: [{ from: "x" }] });
    expect(migrated.commercialDate).toBeUndefined();
    expect(migrated.commercialDateEdits).toBeUndefined();
  });

  it("leaves legacy orders without a commercial date absent (unknown ≠ zero)", () => {
    const migrated = migrateOrder(raw);
    const legacy = migrateOrder({ ...raw, commercialDate: undefined, commercialDateEdits: undefined });
    expect(legacy.commercialDate).toBeUndefined();
    expect(legacy.commercialDateEdits).toBeUndefined();
    expect(migrated.id).toBe("o1");
  });
});
