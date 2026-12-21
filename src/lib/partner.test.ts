import { expect, it } from "vitest";
import type { Order } from "../types";
import { migrateOrder, orderCountsTowardToPay, orderTotals, paymentStatusForOrder } from "./orders";
import { customerBalanceSummary, pendingCents, creditAvailableCents, planCreditApplications } from "../features/orders/customerCredit";
import * as server from "../../functions/src/creditMath.mjs";
import { paymentSummary } from "../features/orders/payments";
import { effectiveOrderTotalCents } from "../features/orders/installments";
import { orderProfitBreakdown } from "./saleProfit";
import { orderTicketText, orderTicketData } from "../features/orders/orderTicket";
import { orderConversionImpediments } from "./pointOfSale";
import { partnerEditError, partnerPercentText, parsePartnerPercent, orderSegment } from "./partner";

const sale: Order = {
  id: "o", customerId: "c", storeId: "s", createdAt: "2026-11-01", updatedAt: "2026-11-01",
  deposit: 0, orderStatus: "delivered", paymentStatus: "partial", paymentsReceivedCents: 3000,
  items: [{ productName: "Pieza", cost: 50, quantity: 1, unitPrice: 100, subtotal: 100 }],
  partner: { percentMicros: 20000000, grossCents: 10000, commissionCents: 2000 },
};

it("preserves the agreed rate on reload and uses net debt in every money path", () => {
  const order = migrateOrder(sale);
  expect(order.partner).toEqual(sale.partner);
  expect(orderTotals(order)).toMatchObject({ estimatedTotal: 100, balance: 50, paid: 30 });
  expect(paymentSummary(order, [])).toMatchObject({ totalCents: 8000, receivedCents: 3000, balanceCents: 5000 });
  expect(effectiveOrderTotalCents(order)).toBe(8000);
  for (const pending of [pendingCents, server.pendingCents]) expect(pending(order)).toBe(5000);
  expect(paymentStatusForOrder({ ...order, paymentsReceivedCents: 8000 })).toBe("paid");
  expect(paymentStatusForOrder({ ...order, creditAppliedCents: 5000 })).toBe("paid");
  for (const available of [creditAvailableCents, server.creditAvailableCents]) {
    expect(available({ ...order, paymentsReceivedCents: 8500 })).toBe(500);
  }
});
it("keeps profit internal, with cost and commission separate", () => {
  expect(orderProfitBreakdown(sale, [])).toMatchObject({ revenueCents: 10000, acquisitionCents: 5000, profitCents: 3000 });
  const ticket = orderTicketText(sale, "Tienda");
  expect(ticket).toContain("Comisión");
  expect(ticket).toContain("$80");
  expect(ticket).not.toMatch(/costo|ganancia|margen/i);
});
it("rejects fabricated commission and damaged snapshots on either side", () => {
  for (const patch of [{ grossCents: 10001 }, { commissionCents: 2001 }, { percentMicros: NaN }, { percentMicros: Infinity }]) {
    const broken = { ...sale, partner: { ...sale.partner!, ...patch } };
    expect(() => orderTotals(broken)).toThrow();
    expect(() => server.pendingCents(broken)).toThrow();
  }
});

it("rounds once on eligible gross and distinguishes zero from unknown", () => {
  const items = [{ unitPrice: 0.25, quantity: 1 }, { unitPrice: 2, quantity: 1, thirdPartyCollection: true }];
  expect(server.partnerAgreement(items, 58000000)).toEqual({ percentMicros: 58000000, commissionCents: 15, grossCents: 25, thirdPartyCents: 200 });
  expect(server.partnerAgreement(items, 0).commissionCents).toBe(0);
  expect(server.partnerAgreement(items, 100000000).commissionCents).toBe(25);
  expect(server.partnerAgreement(sale.items!, 25500000).commissionCents).toBe(2550);
  expect(server.partnerAgreement(sale.items!, 25000000).commissionCents).toBe(2500);
  for (const bad of [-1, 100000001, 0.1, NaN, Infinity]) expect(() => server.partnerAgreement(items, bad)).toThrow();
});

it("keeps draft partner quotes out of collection, credit and point conversion", () => {
  const quote = { ...sale, orderStatus: "quoted" as const, paymentsReceivedCents: undefined };
  const source = { ...sale, id: "credit", paymentsReceivedCents: 8500 };
  expect(orderCountsTowardToPay(quote)).toBe(false);
  expect(customerBalanceSummary([quote], "s", "c").pendingCents).toBe(0);
  expect(planCreditApplications([source, quote])).toEqual([]);
  expect(orderConversionImpediments({ ...quote, orderStatus: "confirmed" }, []).reasons.join()).toMatch(/partner/i);
  const revised = { ...quote, partner: { ...sale.partner!, percentMicros: 0, commissionCents: 0 } };
  expect(partnerEditError(quote, revised)).toBeUndefined();
  expect(partnerEditError(sale, revised)).toMatch(/partner/i);
  expect(partnerEditError(sale, { ...sale, customerId: "other" })).toMatch(/partner/i);
  expect(partnerEditError(sale, { ...sale, items: [{ ...sale.items[0], cost: 0 }] })).toMatch(/partner/i);
  expect(orderSegment(sale)).toBe("partner");
  expect(orderSegment({ ...sale, partner: undefined })).toBe("regular");
});

it("roundtrips six places without truncation, and keeps receipt evidence and pending cost explicit", () => {
  for (const text of ["0", "0.000001", "20", "33.333333", "100"]) {
    expect(partnerPercentText(parsePartnerPercent(text))).toBe(text);
  }
  expect(orderTicketData(sale, "Tienda")).toMatchObject({ partner: { commission: "$20", net: "$80" },
    total: "$100", cobrado: "$30", saldo: "$50" });
  expect(orderProfitBreakdown({ ...sale, items: [{ ...sale.items[0], cost: undefined }] }, []).profitCents).toBeNull();
});

it("never turns a corrupted partner payment or credit into zero", () => {
  for (const patch of [{ creditAppliedCents: NaN }, { paymentsReceivedCents: Infinity },
    { creditConsumedCents: -1 }, { deposit: 1 }, { items: [] }]) {
    expect(() => migrateOrder({ ...sale, ...patch })).toThrow();
    expect(() => server.pendingCents({ ...sale, ...patch })).toThrow();
  }
});

it("never requests payment on a cancelled partner ticket", () => {
  const cancelled = { ...sale, orderStatus: "cancelled" as const };
  expect(orderTicketText(cancelled, "Tienda")).not.toMatch(/neto a cobrar|\*saldo\*/i);
  expect(orderTicketData(cancelled, "Tienda").saldo).toBeUndefined();
  expect(orderTicketData(cancelled, "Tienda").partner).toMatchObject({ cancelled: true });
});

it("keeps third-party receipts out of commission and rejects disguised inventory", () => {
  const item = { lineId: "ship", productName: "Envío", quantity: 1, unitPrice: 10, subtotal: 10, thirdPartyCollection: true as const };
  const mixed = { ...sale, partner: { ...sale.partner!, thirdPartyCents: 1000 }, items: [...sale.items, item] };
  expect(orderTotals(mixed)).toMatchObject({ estimatedTotal: 110, paid: 30, balance: 60 });
  expect(server.pendingCents(mixed)).toBe(6000);
  expect(() => server.pendingCents({ ...mixed, items: [...sale.items, { ...item, productId: "sku" }] })).toThrow();
});
