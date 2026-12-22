import { describe, expect, it } from "vitest";
import type { Order, OrderDelivery, OrderItem } from "../types";
import { committedForProduct } from "./inventory";
import {
  cancelDeliveryConfirmationRequired,
  cancelDeliveryDiscrepancy,
  cancelDeliveryExceptionNote,
  cancelDeliveryReconciliationNote,
  cancelDeliveryRows,
  linkedDeliveryReconciliation,
  orderHasDeliveryDiscrepancy,
  resolveCancelDeliveryConfirmation,
  type CancelDeliveryIntent,
} from "./cancelDeliveryConfirmation";

// #886: the operator's delivery confirmation at cancellation. Expected values
// below are computed BY HAND from the business rule — never from the code
// under test: confirm 0 by default, only the delta above the recorded
// evidence becomes a delivery event, a confirmation below the recorded
// evidence keeps that evidence intact and surfaces a visible exception.

const STORE = "store-1";
const ORDER_ID = "ord-1";

let seq = 0;
function item(partial: Partial<OrderItem> & { quantity: number; productName: string }): OrderItem {
  seq += 1;
  return {
    lineId: `line-${seq}`,
    priceSource: "manual",
    unitPrice: 100,
    subtotal: partial.quantity * 100,
    ...partial,
  };
}

function delivery(partial: Partial<OrderDelivery> & { lines: OrderDelivery["lines"] }): OrderDelivery {
  return {
    id: `dev-${(seq += 1)}`,
    orderId: ORDER_ID,
    storeId: STORE,
    deliveredAt: "2026-12-10",
    recordedAt: "2026-12-10T15:00:00.000Z",
    by: "uid-opener",
    ...partial,
  };
}

function order(partial: Partial<Order> & { items: OrderItem[] }): Order {
  return {
    id: ORDER_ID,
    storeId: STORE,
    customerId: "customer-1",
    deposit: 0,
    orderStatus: "confirmed",
    paymentStatus: "unpaid",
    schemaVersion: 2,
    createdAt: "2026-12-01T15:00:00.000Z",
    updatedAt: "2026-12-01T15:00:00.000Z",
    ...partial,
  };
}

const RESOLVE_BASE = {
  by: "uid-cancelling",
  confirmationId: "mut-7-cancel-delivery",
  recordedAt: "2026-12-17T18:00:00.000Z",
  deliveredAt: "2026-12-17",
};

describe("cancelDeliveryRows (#886)", () => {
  it("one row per pending stock dimension, default 0 to confirm, max = pending + recorded", () => {
    const target = order({
      items: [
        item({ productId: "prod-a", productName: "Anillo", quantity: 2 }),
        item({ productId: "prod-a", variantId: "var-red", variantColor: "Rojo", productName: "Anillo", quantity: 3 }),
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", variantColor: "Azul", variantSize: "S", productName: "Anillo", quantity: 4 }),
      ],
    });
    expect(cancelDeliveryRows(target)).toEqual([
      { key: "prod-a", productId: "prod-a", productName: "Anillo", pending: 2, recorded: 0, max: 2 },
      { key: "prod-a:var-red", productId: "prod-a", productName: "Anillo", variantId: "var-red", variantColor: "Rojo", pending: 3, recorded: 0, max: 3 },
      { key: "prod-a:var-blue:size-s", productId: "prod-a", productName: "Anillo", variantId: "var-blue", variantSizeId: "size-s", variantColor: "Azul", variantSize: "S", pending: 4, recorded: 0, max: 4 },
    ]);
  });

  it("recorded deliveries count per dimension and raise the max, never another order's events", () => {
    const target = order({
      items: [
        item({ productId: "prod-a", productName: "Anillo", quantity: 2 }),
        item({ productId: "prod-b", productName: "Collar", quantity: 1 }),
      ],
      deliveries: [
        delivery({ lines: [{ productId: "prod-a", quantity: 1 }] }),
        // A foreign order's event on the same store must not inflate this one.
        delivery({ orderId: "ord-other", lines: [{ productId: "prod-a", quantity: 2 }] }),
        // Historical excess: evidence beyond the order's own items keeps its row.
        delivery({ lines: [{ productId: "prod-b", quantity: 3 }] }),
      ],
    });
    expect(cancelDeliveryRows(target)).toEqual([
      { key: "prod-a", productId: "prod-a", productName: "Anillo", pending: 1, recorded: 1, max: 2 },
      { key: "prod-b", productId: "prod-b", productName: "Collar", pending: 0, recorded: 3, max: 3 },
    ]);
  });

  it("splits sibling tallas of one color by ID (never merges dimensions)", () => {
    const target = order({
      items: [
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", productName: "Diseño", quantity: 1 }),
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-m", productName: "Diseño", quantity: 2 }),
      ],
      deliveries: [delivery({ lines: [{ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", quantity: 1 }] })],
    });
    expect(cancelDeliveryRows(target)).toEqual([
      { key: "prod-a:var-blue:size-s", productId: "prod-a", productName: "Diseño", variantId: "var-blue", variantSizeId: "size-s", pending: 0, recorded: 1, max: 1 },
      { key: "prod-a:var-blue:size-m", productId: "prod-a", productName: "Diseño", variantId: "var-blue", variantSizeId: "size-m", pending: 2, recorded: 0, max: 2 },
    ]);
  });

  it("M4: a historical-only dimension resolves its display name from the product doc, ID unchanged as fallback", () => {
    // qa-20261217-01 M4: a dimension surviving ONLY as delivery evidence
    // (its line left the order, variant changed, product joined another
    // ficha) must show the operator a NAME, not a raw productId.
    const target = order({
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 1 })],
      deliveries: [
        delivery({ lines: [{ productId: "prod-historic", variantId: "var-old", quantity: 2 }] }),
      ],
    });
    const withCatalog = cancelDeliveryRows(target, (productId) =>
      productId === "prod-historic" ? "Dije antiguo" : undefined);
    expect(withCatalog).toEqual([
      { key: "prod-a", productId: "prod-a", productName: "Anillo", pending: 1, recorded: 0, max: 1 },
      { key: "prod-historic:var-old", productId: "prod-historic", productName: "Dije antiguo", variantId: "var-old", pending: 0, recorded: 2, max: 2 },
    ]);
    // Unknown product (deleted ficha): the honest fallback stays the ID.
    const withoutCatalog = cancelDeliveryRows(target, () => undefined);
    expect(withoutCatalog[1].productName).toBe("prod-historic");
    // No resolver at all: unchanged behavior.
    expect(cancelDeliveryRows(target)[1].productName).toBe("prod-historic");
  });
});

describe("cancelDeliveryConfirmationRequired (#886)", () => {
  const holds = order({ items: [item({ productId: "prod-a", productName: "Anillo", quantity: 1 })] });
  const plain = order({ items: [item({ productName: "Ajuste libre", quantity: 1 })] });

  it("asks when cancelling an order that still holds pieces", () => {
    expect(cancelDeliveryConfirmationRequired(holds, "cancelled")).toBe(true);
  });

  it("does not ask for delivered or non-cancel transitions", () => {
    expect(cancelDeliveryConfirmationRequired(holds, "delivered")).toBe(false);
    expect(cancelDeliveryConfirmationRequired(holds, "asked")).toBe(false);
  });

  it("does not ask twice on an already cancelled order", () => {
    expect(cancelDeliveryConfirmationRequired({ ...holds, orderStatus: "cancelled" }, "cancelled")).toBe(false);
  });

  it("asks a fully recorded order too (the confirmation may contradict the evidence)", () => {
    const fullyDelivered = order({
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 1 })],
      deliveries: [delivery({ lines: [{ productId: "prod-a", quantity: 1 }] })],
    });
    expect(cancelDeliveryConfirmationRequired(fullyDelivered, "cancelled")).toBe(true);
  });

  it("never asks a plain order without stock dimensions or evidence", () => {
    expect(cancelDeliveryConfirmationRequired(plain, "cancelled")).toBe(false);
  });
});

describe("resolveCancelDeliveryConfirmation (#886)", () => {
  const fourPieces = order({ items: [item({ productId: "prod-a", productName: "Anillo", quantity: 4 })] });

  it("default zero with no prior deliveries: no event, a plain confirmation record (usual route)", () => {
    const result = resolveCancelDeliveryConfirmation({ ...RESOLVE_BASE, order: fourPieces, intent: { lines: [], discrepancyAcknowledged: false } });
    expect(result.error).toBeNull();
    expect(result.event).toBeNull();
    expect(result.record).toEqual({
      id: "mut-7-cancel-delivery",
      at: "2026-12-17T18:00:00.000Z",
      by: "uid-cancelling",
      discrepancyAcknowledged: false,
      lines: [{ productId: "prod-a", confirmed: 0, recorded: 0, pending: 4 }],
    });
  });

  it("partial confirmation (2 of 4): the delta 2 becomes ONE delivery event, consumed exactly once", () => {
    const result = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: fourPieces,
      intent: { lines: [{ productId: "prod-a", quantity: 2 }], discrepancyAcknowledged: false },
    });
    expect(result.error).toBeNull();
    expect(result.event).toEqual({
      id: "mut-7-cancel-delivery",
      orderId: ORDER_ID,
      storeId: STORE,
      deliveredAt: "2026-12-17",
      recordedAt: "2026-12-17T18:00:00.000Z",
      by: "uid-cancelling",
      lines: [{ productId: "prod-a", quantity: 2 }],
    });
    expect(result.record).toEqual({
      id: "mut-7-cancel-delivery",
      at: "2026-12-17T18:00:00.000Z",
      by: "uid-cancelling",
      discrepancyAcknowledged: false,
      lines: [{ productId: "prod-a", confirmed: 2, recorded: 0, pending: 4 }],
    });
  });

  it("confirmation above the recorded evidence (1 registrada + confirma 2): only the delta 1 is appended", () => {
    const recorded = order({
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 4 })],
      deliveries: [delivery({ lines: [{ productId: "prod-a", quantity: 1 }] })],
    });
    const intent: CancelDeliveryIntent = { lines: [{ productId: "prod-a", quantity: 2 }], discrepancyAcknowledged: true };
    const withoutAck = resolveCancelDeliveryConfirmation({ ...RESOLVE_BASE, order: recorded, intent: { ...intent, discrepancyAcknowledged: false } });
    expect(withoutAck.error).toBeTruthy();
    expect(withoutAck.event).toBeNull();
    expect(withoutAck.record).toBeNull();

    const result = resolveCancelDeliveryConfirmation({ ...RESOLVE_BASE, order: recorded, intent });
    expect(result.error).toBeNull();
    expect(result.event?.lines).toEqual([{ productId: "prod-a", quantity: 1 }]);
    expect(result.record).toEqual({
      id: "mut-7-cancel-delivery",
      at: "2026-12-17T18:00:00.000Z",
      by: "uid-cancelling",
      discrepancyAcknowledged: true,
      lines: [{ productId: "prod-a", confirmed: 2, recorded: 1, pending: 3 }],
    });
    expect(cancelDeliveryDiscrepancy(result.record!)).toEqual([
      { productId: "prod-a", confirmed: 2, recorded: 1, pending: 3 },
    ]);
  });

  it("confirmation below the recorded evidence: no event, evidence intact, visible exception (never a silent rewrite)", () => {
    const recorded = order({
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 4 })],
      deliveries: [delivery({ lines: [{ productId: "prod-a", quantity: 2 }] })],
    });
    const result = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: recorded,
      intent: { lines: [{ productId: "prod-a", quantity: 1 }], discrepancyAcknowledged: true },
    });
    expect(result.error).toBeNull();
    // NO delivery event: the recorded evidence of 2 stays intact; the
    // cancellation keeps those 2 units consumed and surfaces the exception.
    expect(result.event).toBeNull();
    expect(result.record).toEqual({
      id: "mut-7-cancel-delivery",
      at: "2026-12-17T18:00:00.000Z",
      by: "uid-cancelling",
      discrepancyAcknowledged: true,
      lines: [{ productId: "prod-a", confirmed: 1, recorded: 2, pending: 2 }],
    });
    expect(cancelDeliveryExceptionNote(result.record!)).toContain("1");
    expect(cancelDeliveryExceptionNote(result.record!)).toContain("2");
  });

  it("rejects confirmations above the max, non-integers, negatives and unknown dimensions", () => {
    const over = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: fourPieces,
      intent: { lines: [{ productId: "prod-a", quantity: 5 }], discrepancyAcknowledged: false },
    });
    expect(over.error).toContain("4");
    expect(over.event).toBeNull();

    for (const quantity of [1.5, -1]) {
      const bad = resolveCancelDeliveryConfirmation({
        ...RESOLVE_BASE,
        order: fourPieces,
        intent: { lines: [{ productId: "prod-a", quantity }], discrepancyAcknowledged: false },
      });
      expect(bad.error).toBeTruthy();
      expect(bad.event).toBeNull();
    }

    const unknown = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: fourPieces,
      intent: { lines: [{ productId: "prod-other", quantity: 1 }], discrepancyAcknowledged: false },
    });
    expect(unknown.error).toBeTruthy();
    expect(unknown.event).toBeNull();
  });

  it("keeps variant/size identity strictly by ID — a sibling talla is never touched", () => {
    const sized = order({
      items: [
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", productName: "Diseño", quantity: 2 }),
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-m", productName: "Diseño", quantity: 2 }),
      ],
    });
    const result = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: sized,
      intent: { lines: [{ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", quantity: 2 }], discrepancyAcknowledged: false },
    });
    expect(result.error).toBeNull();
    expect(result.event?.lines).toEqual([{ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", quantity: 2 }]);
    expect(result.record?.lines).toEqual([
      { productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", confirmed: 2, recorded: 0, pending: 2 },
      { productId: "prod-a", variantId: "var-blue", variantSizeId: "size-m", confirmed: 0, recorded: 0, pending: 2 },
    ]);
  });

  it("an over-max intent cannot borrow a sibling talla's or another product's budget", () => {
    const sized = order({
      items: [
        item({ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", productName: "Diseño", quantity: 1 }),
        item({ productId: "prod-b", productName: "Collar", quantity: 3 }),
      ],
    });
    const result = resolveCancelDeliveryConfirmation({
      ...RESOLVE_BASE,
      order: sized,
      intent: { lines: [{ productId: "prod-a", variantId: "var-blue", variantSizeId: "size-s", quantity: 2 }], discrepancyAcknowledged: false },
    });
    expect(result.error).toBeTruthy();
    expect(result.event).toBeNull();
    expect(result.record).toBeNull();
  });
});

describe("stock oracle shared with the reservation model (#886 literals)", () => {
  it("a cancelled plain order consumes exactly the confirmed pieces and releases the rest", () => {
    // Cancel of a 4-piece plain order confirming 2 delivered: the cancelled
    // order holds ONLY its delivered 2 (committed counts open/money-backed
    // orders, so a released plain cancellation reads 0) — the physical shelf
    // nets +2 (the release), the delivered 2 stay consumed (never returned).
    const cancelled = order({
      orderStatus: "cancelled",
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 4 })],
      deliveries: [delivery({ lines: [{ productId: "prod-a", quantity: 2 }] })],
    });
    expect(committedForProduct([cancelled], STORE, "prod-a")).toBe(0);
  });

  it("a money-backed cancelled order keeps its pending pieces held until the trusted release", () => {
    const moneyCancelled = order({
      orderStatus: "cancelled",
      installmentsReservedAt: "2026-12-02T15:00:00.000Z",
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 4 })],
      deliveries: [delivery({ lines: [{ productId: "prod-a", quantity: 2 }] })],
    });
    // The confirmed 2 stay consumed; the still-pending 2 remain held (the
    // row reads cancelled) until the #883 callable releases them exactly once.
    expect(committedForProduct([moneyCancelled], STORE, "prod-a")).toBe(2);
  });
});

describe("entrega por reconciliar → reconciliación vinculada (#886 inc.2)", () => {
  // Hand-derived from the business rule: a discrepancy record is a LIVE
  // exception until an authorized reconciliation linked by confirmationId
  // closes it; the original evidence is never rewritten, the reconciliation
  // carries its own visible evidence (real quantities, signed adjustment,
  // motive, author).
  const discrepant = {
    id: "mut-1-cancel-delivery",
    at: "2026-12-20T18:00:00.000Z",
    by: "uid-opener",
    discrepancyAcknowledged: true,
    lines: [{ productId: "prod-a", confirmed: 1, recorded: 2, pending: 0 }],
  };

  const reconciliation = {
    id: "reconciliation-1",
    confirmationId: "mut-1-cancel-delivery",
    lines: [{ productId: "prod-a", confirmed: 1, recorded: 2, pending: 0 }],
    amountCents: 9500,
    note: "La clienta confirmó recibir solo una de las dos piezas",
    at: "2026-12-21T20:00:00.000Z",
    by: "uid-owner",
  };

  it("orderHasDeliveryDiscrepancy stays true while no reconciliation exists", () => {
    const target = order({
      orderStatus: "cancelled",
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 2 })],
      cancelDeliveryConfirmations: [discrepant],
    });
    expect(orderHasDeliveryDiscrepancy(target)).toBe(true);
  });

  it("a linked reconciliation closes the visible exception", () => {
    const target = order({
      orderStatus: "cancelled",
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 2 })],
      cancelDeliveryConfirmations: [discrepant],
      deliveryReconciliations: [reconciliation],
    });
    expect(orderHasDeliveryDiscrepancy(target)).toBe(false);
  });

  it("a reconciliation linked to ANOTHER confirmation hides nothing", () => {
    const target = order({
      orderStatus: "cancelled",
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 2 })],
      cancelDeliveryConfirmations: [discrepant],
      deliveryReconciliations: [{ ...reconciliation, confirmationId: "other-confirmation" }],
    });
    expect(orderHasDeliveryDiscrepancy(target)).toBe(true);
  });

  it("linkedDeliveryReconciliation resolves by confirmationId and reads null when absent", () => {
    const target = order({
      items: [item({ productId: "prod-a", productName: "Anillo", quantity: 2 })],
      cancelDeliveryConfirmations: [discrepant],
      deliveryReconciliations: [reconciliation],
    });
    expect(linkedDeliveryReconciliation(target, "mut-1-cancel-delivery")).toEqual(reconciliation);
    expect(linkedDeliveryReconciliation(target, "no-link")).toBeNull();
  });

  it("cancelDeliveryReconciliationNote states real quantities, adjustment and motive", () => {
    const note = cancelDeliveryReconciliationNote(reconciliation);
    expect(note).toContain("entregadas realmente 1");
    expect(note).toContain("la clienta debe $95");
    expect(note).toContain("La clienta confirmó recibir solo una de las dos piezas");
  });

  it("a negative adjustment reads as money back to the clienta", () => {
    const note = cancelDeliveryReconciliationNote({ ...reconciliation, amountCents: -2500 });
    expect(note).toContain("se debe devolver $25");
  });
});
