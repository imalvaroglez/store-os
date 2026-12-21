import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { orderTotals } from "../../lib/orders";
import { updateDoc, deleteField, collection, doc, getDoc, getDocs, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { LooseExpense, Order, OrderPayment, OrderDelivery } from "../../types";
import { monthlyClose } from "../../lib/monthlyClose";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db, auth: { currentUser: { uid: "life-owner" } } }),
}));
import { consumeSupplyTx, fetchOrderPayments, receivePurchaseTx, registerDeliveryTx, registerOrderPaymentTx, saveOrderWithStockTx } from "./firestoreData";

let env: RulesTestEnvironment;
const STORE = "life-cycle-store";
const ORDER = "life-order-001";

const payment = (id: string, amount: number, date: string, method: "cash" | "transfer"): OrderPayment => ({
  id, orderId: ORDER, storeId: STORE, amount, date, method, kind: "payment",
  createdAt: `${date}T12:00:00.000Z`, createdBy: "life-owner",
});

const closeFor = (order: Order, payments: OrderPayment[], month: number) => monthlyClose({
  storeId: STORE,
  month: { year: month === 1 ? 2027 : 2026, month },
  orders: [order],
  paymentsByOrder: { [order.id]: payments },
  expenses: [],
  settlementEvidence: { startsIn: "2026-11", orders: {}, retainedCosts: {}, expenses: {} },
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("synthetic financial lifecycle oracle #761", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "users/life-owner"), { role: "member" });
      await setDoc(doc(db, `adminStores/${STORE}`), { ownerUid: "life-owner", memberUids: ["life-owner"] });
      await setDoc(doc(db, `orders/${ORDER}`), {
        id: ORDER, storeId: STORE, customerId: "life-customer",
        items: [{ lineId: "line-1", productId: "life-product", name: "Pieza sintética", quantity: 1, unitPrice: 1000, cost: 400 }],
        deposit: 100, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 1,
        createdAt: "2026-11-05T12:00:00.000Z", updatedAt: "2026-11-05T12:00:00.000Z",
      });
    });
    holder.db = env.authenticatedContext("life-owner").firestore();
  });
  afterAll(async () => { await env?.cleanup(); });

  it("#923 reserves once, preserves the agreement, delivers and settles on real receipts", async () => {
    const productId = "life-partner-product";
    const orderId = "life-partner-order";
    const customerId = "life-partner";
    const db = holder.db;
    const product = doc(db, "products", productId);
    const customer = doc(db, "customers", customerId);
    const ref = doc(db, "orders", orderId);
    const user = { uid: "life-owner" } as never;
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), "products", productId), { storeId: STORE, quantityOnHand: 3, cost: 50 });
    });
    await setDoc(customer, { storeId: STORE, segment: "partner", partnerPercentMicros: 20000000 });
    const sale: Order = { id: orderId, storeId: STORE, customerId, orderStatus: "confirmed",
      paymentStatus: "unpaid", deposit: 0, createdAt: "2026-11-02", updatedAt: "2026-11-02",
      items: [{ lineId: "line", productId, productName: "Pieza", quantity: 1, cost: 50, unitPrice: 100, subtotal: 100 }],
      partner: { grossCents: 10000, percentMicros: 20000000, commissionCents: 2000 } };
    await Promise.all([1, 2].map(() => saveOrderWithStockTx(user, sale, null, "partner-create")));
    expect((await getDoc(product)).get("quantityOnHand")).toBe(2);
    await updateDoc(customer, { partnerPercentMicros: 25000000 });
    await updateDoc(customer, { segment: "regular", partnerPercentMicros: deleteField() });
    const first = { ...payment("partner-first", 30, "2026-11-02", "cash"), orderId };
    await Promise.all([registerOrderPaymentTx(first), registerOrderPaymentTx(first)]);
    const delivery = { id: "partner-delivery", orderId, storeId: STORE, by: "life-owner",
      deliveredAt: "2026-11-03", recordedAt: "2026-11-03T14:00:00.000Z", lines: [{ productId, quantity: 1 }] };
    const delivered = await registerDeliveryTx({ storeId: STORE, orderId, delivery, confirmDeliveredWithBalance: true });
    expect(delivered.deliveredWithBalanceCents).toBe(5000);
    expect(orderTotals(delivered)).toMatchObject({ paid: 30, balance: 50 });
    const final = { ...payment("partner-last", 50, "2026-12-02", "transfer"), orderId };
    await Promise.all([registerOrderPaymentTx(final), registerOrderPaymentTx(final)]);
    const { order, payments } = await fetchOrderPayments(orderId);
    expect(payments).toHaveLength(2);
    expect(order.partner).toEqual(sale.partner);
    expect(orderTotals(order)).toMatchObject({ paid: 80, balance: 0, availableCredit: 0 });
    expect(order.paymentStatus).toBe("paid");
    expect(closeFor(order, payments, 11)).toMatchObject({ salesCents: 0, expensesCents: 0, collectionsCents: 3000 });
    expect(closeFor(order, payments, 12)).toMatchObject({ salesCents: 10000, expensesCents: 2000, costCents: 5000,
      collectionsCents: 5000, operatingResultCents: 3000, coverage: { complete: true } });
    expect((await getDoc(product)).get("quantityOnHand")).toBe(2);
    await expect(updateDoc(ref, { partner: deleteField() })).rejects.toThrow();
    await expect(updateDoc(ref, { customerId: "someone" })).rejects.toThrow();
    await expect(updateDoc(ref, { orderStatus: "quoted" })).rejects.toThrow();
    await expect(updateDoc(ref, { items: [] })).rejects.toThrow();
    await expect(saveOrderWithStockTx(user, { ...order, partner: { ...sale.partner!, percentMicros: 25000000, commissionCents: 2500 } },
      order.revision!, "repriced")).rejects.toThrow(/partner/i);
    expect((await getDoc(ref)).get("partner")).toEqual(sale.partner);
  });

  it("#923 rejects damaged evidence, missing agreements, unauthorized rates and cross-store writes", async () => {
    const db = holder.db;
    const customerId = "life-partner-rules";
    const customer = doc(db, "customers", customerId);
    const profile = { storeId: STORE, segment: "partner", partnerPercentMicros: 0 };
    await setDoc(customer, profile);
    await expect(updateDoc(customer, { partnerPercentMicros: 100000001 })).rejects.toThrow();
    await expect(updateDoc(customer, { partnerPercentMicros: deleteField() })).rejects.toThrow();
    await expect(setDoc(doc(env.authenticatedContext("outsider").firestore(), "customers", customerId), profile)).rejects.toThrow();
    const quote = { storeId: STORE, customerId, orderStatus: "quoted", deposit: 0, items: [{ quantity: 1, unitPrice: 0.25 }] };
    const ref = doc(db, "orders", "partner-rules");
    const partner = { grossCents: 25, percentMicros: 58000000, commissionCents: 15 };
    await expect(setDoc(ref, quote)).rejects.toThrow();
    await expect(setDoc(ref, { ...quote, partner: { ...partner, commissionCents: 14 } })).rejects.toThrow();
    await expect(setDoc(ref, { ...quote, partner, deposit: 1 })).rejects.toThrow();
    await expect(setDoc(ref, { ...quote, partner, storeId: "another" })).rejects.toThrow();
    await expect(setDoc(ref, { ...quote, partner, customerId: "absent" })).rejects.toThrow();
    await expect(setDoc(ref, { ...quote, partner, items: [] })).rejects.toThrow();
    await setDoc(ref, { ...quote, partner });
    await expect(updateDoc(ref, { orderStatus: "paid" })).rejects.toThrow();
    await expect(updateDoc(ref, { customerId: "regular", partner: deleteField(), deposit: 5 })).rejects.toThrow();
    await updateDoc(ref, { partner: { ...partner, percentMicros: 0, commissionCents: 0 } });
    await updateDoc(ref, { orderStatus: "confirmed" });
    await expect(updateDoc(ref, { partner })).rejects.toThrow();
    await expect(updateDoc(ref, { incidents: [{ resolution: { kind: "refund" } }] })).rejects.toThrow();
  });

  it.each([false, true])("#923 cancels with delivered=%s and only restores undelivered stock", async delivered => {
    const user = { uid: "life-owner" } as never;
    const id = "partner-cancel-" + delivered;
    const db = holder.db;
    const ref = doc(db, "products", id);
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), "products", id), { storeId: STORE, quantityOnHand: 2 });
    });
    await setDoc(doc(db, "customers", id), { storeId: STORE, segment: "partner", partnerPercentMicros: 20000000 });
    const saved = await saveOrderWithStockTx(user, {
      id, customerId: id, storeId: STORE, createdAt: "2026-12-01", updatedAt: "2026-12-01", orderStatus: "confirmed",
      paymentStatus: "unpaid", deposit: 0,
      items: [{ lineId: "piece", productId: id, productName: "Pieza", unitPrice: 100, cost: 50, quantity: 1, subtotal: 100 }],
      partner: { percentMicros: 20000000, grossCents: 10000, commissionCents: 2000 },
    }, null, "reserve-" + id);
    expect((await getDoc(ref)).get("quantityOnHand")).toBe(1);
    await registerOrderPaymentTx({ ...payment(id, 30, "2026-12-02", "cash"), orderId: id });
    const lines = [{ productId: id, quantity: 1 }];
    if (delivered) await registerDeliveryTx({ orderId: id, storeId: STORE, confirmDeliveredWithBalance: true,
      delivery: { id: "delivery-" + id, orderId: id, storeId: STORE, lines, deliveredAt: "2026-12-02",
        by: "life-owner", recordedAt: "2026-12-02T19:00:00Z" } });
    const { order } = await fetchOrderPayments(id);
    const cancel = () => saveOrderWithStockTx(user, { ...order, orderStatus: "cancelled" }, order.revision!, "cancel-" + id,
      { cancelDeliveryConfirmation: { lines: delivered ? lines : [], discrepancyAcknowledged: false } });
    await Promise.all([cancel(), cancel()]);
    expect((await getDoc(ref)).get("quantityOnHand")).toBe(delivered ? 1 : 2);
    const persisted = await fetchOrderPayments(id);
    expect(persisted.order.partner).toEqual(saved.order.partner);
    expect(closeFor(persisted.order, persisted.payments, 12)).toMatchObject({ salesCents: 0, expensesCents: 0,
      collectionsCents: 3000, settlement: { refundExposureCents: 3000 } });
    await expect(registerOrderPaymentTx({ ...payment("new-" + id, 1, "2026-12-03", "cash"), orderId: id })).rejects.toThrow();
  });

  it("recognizes one sale only in the month of full settlement, independent of delivery month", async () => {
    const inheritedAndAdvance = payment("life-advance", 100, "2026-11-06", "cash");
    await registerOrderPaymentTx(inheritedAndAdvance, { method: "cash", date: "2026-11-06" });
    await registerOrderPaymentTx(inheritedAndAdvance, { method: "cash", date: "2026-11-06" });
    const delivery: OrderDelivery = {
      id: "life-delivery", orderId: ORDER, storeId: STORE,
      deliveredAt: "2026-12-03", recordedAt: "2026-12-03T14:00:00.000Z", by: "life-owner",
      lines: [{ productId: "life-product", quantity: 1 }],
    };
    await registerDeliveryTx({
      orderId: ORDER,
      storeId: STORE,
      delivery,
      confirmDeliveredWithBalance: true,
    });
    await registerDeliveryTx({ orderId: ORDER, storeId: STORE, delivery, confirmDeliveredWithBalance: true });
    const finalPayment = payment("life-settlement", 800, "2027-01-04", "transfer");
    await registerOrderPaymentTx(finalPayment);
    await registerOrderPaymentTx(finalPayment);

    const persisted = await fetchOrderPayments(ORDER);
    const paymentsSnap = await getDocs(collection(holder.db, "orders", ORDER, "payments"));
    expect(paymentsSnap.size).toBe(3); // inherited deposit + two real receipts

    const november = closeFor(persisted.order, persisted.payments, 11);
    const december = closeFor(persisted.order, persisted.payments, 12);
    const january = closeFor(persisted.order, persisted.payments, 1);

    // Independent literal-cent control table:
    // Nov: $200 collected, $200 advance, $800 receivable, no sale/cost.
    // Dec: delivery only; no sale/cost/collection in this period.
    // Jan: $800 collection settles $1,000 sale; $400 historical cost; $600 result.
    expect([november.salesCents, november.costCents, november.collectionsCents]).toEqual([0, 0, 20000]);
    expect([november.settlement?.advanceCents, november.settlement?.receivablesCents]).toEqual([20000, 80000]);
    expect([november.collectionsByMedium.cashCents, november.collectionsByMedium.transferCents]).toEqual([20000, 0]);
    expect([december.salesCents, december.costCents, december.collectionsCents]).toEqual([0, 0, 0]);
    expect([january.salesCents, january.costCents, january.collectionsCents, january.operatingResultCents]).toEqual([100000, 40000, 80000, 60000]);
    expect([january.collectionsByMedium.cashCents, january.collectionsByMedium.transferCents]).toEqual([0, 80000]);
    expect(january.details.sales.reduce((sum, row) => sum + row.amountCents, 0)).toBe(100000);
    expect(january.details.costs.reduce((sum, row) => sum + row.amountCents, 0)).toBe(-40000);
    expect(january.details.collections.reduce((sum, row) => sum + row.amountCents, 0)).toBe(80000);
    expect(january.details.sales.filter((row) => row.orderId === ORDER)).toHaveLength(1);
  });

  it("carries received purchase cost into inventory, a sold order, and the close once", async () => {
    const productId = "life-purchased-product";
    const orderId = "life-purchase-sale";
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `products/${productId}`), {
        id: productId, storeId: STORE, name: "Costo de compra", category: "other",
        quantityOnHand: 0, cost: 0, prices: { t_retail: 180 }, createdAt: "2026-11-01T00:00:00.000Z",
      });
      await setDoc(doc(db, "purchases/life-purchase"), {
        storeId: STORE, status: "ready", costingMethod: "latest_purchase",
        tickets: [{ id: "life-ticket", totalConfirmed: 200 }],
        lines: [{ lineId: "life-purchase-line", ticketId: "life-ticket", productId, name: "Costo de compra", quantity: 2, unitCost: 100 }],
        subtotal: 200, totalConfirmed: 200,
      });
    });

    const received = await receivePurchaseTx("life-purchase");
    const receivedProduct = received.stockUpdates.get(productId)!;
    expect([receivedProduct.quantityOnHand, receivedProduct.cost]).toEqual([2, 100]);

    const order = {
      id: orderId, storeId: STORE, customerId: "life-customer",
      items: [{ lineId: "life-sale-line", productId, name: "Costo de compra", quantity: 1, unitPrice: 180, cost: receivedProduct.cost }],
      deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid", revision: 0,
      createdAt: "2027-01-02T12:00:00.000Z", updatedAt: "2027-01-02T12:00:00.000Z",
    } as unknown as Order;
    await saveOrderWithStockTx({ uid: "life-owner" } as never, order, null, "life-purchase-sale-save");
    await registerOrderPaymentTx({
      ...payment("life-purchase-sale-payment", 180, "2027-01-03", "transfer"), orderId,
    });
    await registerDeliveryTx({
      orderId, storeId: STORE,
      delivery: { id: "life-purchase-sale-delivery", orderId, storeId: STORE, deliveredAt: "2027-01-03", recordedAt: "2027-01-03T14:00:00.000Z", by: "life-owner", lines: [{ productId, quantity: 1 }] },
    });
    const persisted = await fetchOrderPayments(orderId);
    const january = closeFor(persisted.order, persisted.payments, 1);

    // Independent control: $180 sale − $100 received historical unit cost = $80.
    expect([january.salesCents, january.costCents, january.operatingResultCents]).toEqual([18000, 10000, 8000]);
    expect(january.details.sales.filter((row) => row.orderId === orderId)).toHaveLength(1);
    expect(january.details.costs.filter((row) => row.orderId === orderId).reduce((sum, row) => sum - row.amountCents, 0)).toBe(10000);
  });

  it("consumes a supply onto an order without charging the purchase twice in the close", async () => {
    const orderId = "life-supply-order";
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `orders/${orderId}`), {
        id: orderId, storeId: STORE, customerId: "life-customer",
        items: [{ lineId: "supply-sale-line", productName: "Pedido con empaque", quantity: 1, unitPrice: 100, cost: 40 }],
        deposit: 0, orderStatus: "confirmed", paymentStatus: "unpaid",
        createdAt: "2026-11-05T12:00:00.000Z", updatedAt: "2026-11-05T12:00:00.000Z",
      });
      await setDoc(doc(db, "expenses/life-supply"), {
        id: "life-supply", storeId: STORE, amount: 15, date: "2026-11-01", category: "supplies",
        description: "Bolsas sintéticas", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
        supply: { quantityInitial: 100, consumptions: [] },
      });
    });
    await consumeSupplyTx({
      expenseId: "life-supply", storeId: STORE,
      consumption: { id: "life-supply-use", at: "2026-11-20T12:00:00.000Z", by: "life-owner", quantity: 3, orderId },
    });

    const order = (await getDoc(doc(holder.db, `orders/${orderId}`))).data() as Order;
    const expense = (await getDoc(doc(holder.db, "expenses/life-supply"))).data() as LooseExpense;
    const close = monthlyClose({ storeId: STORE, month: { year: 2026, month: 11 }, orders: [order], paymentsByOrder: {}, expenses: [expense] });

    // Independent control: $15.00 acquired = one $1,500 expense row.
    // Three of 100 bags allocate $0.45 to the order; that allocation is not a second expense.
    expect(order.saleExpenses?.[0]?.amountCents).toBe(45);
    expect(close.expensesCents).toBe(1500);
    expect(close.details.expenses).toHaveLength(1);
    expect(close.operatingResultCents).toBe(-1500);
  });

  it("reconciles partial, settled-undelivered, cancelled/refunded, converted, and historically regularized orders once", async () => {
    const partial: Order = {
      id: "matrix-partial", storeId: STORE, customerId: "life-customer",
      items: [{ lineId: "partial-line", productName: "Parcial", quantity: 1, unitPrice: 100, subtotal: 100, cost: 40 }],
      deposit: 0, orderStatus: "delivered", paymentStatus: "unpaid",
      deliveries: [{ id: "partial-delivery", orderId: "matrix-partial", storeId: STORE,
        deliveredAt: "2026-12-04", recordedAt: "2026-12-04T12:00:00.000Z", by: "life-owner",
        lines: [{ productId: "partial-product", quantity: 1 }] }],
      createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-04T12:00:00.000Z",
    };
    const settledUndelivered: Order = {
      ...partial, id: "matrix-undelivered", orderStatus: "confirmed", paymentStatus: "unpaid",
      items: [{ lineId: "undelivered-line", productName: "Liquidado sin entregar", quantity: 1, unitPrice: 200, subtotal: 200, cost: 80 }],
      deliveries: undefined,
    };
    const cancelled: Order = {
      ...partial, id: "matrix-cancelled", orderStatus: "cancelled", paymentStatus: "unpaid",
      items: [{ lineId: "cancelled-line", productName: "Cancelado", quantity: 1, unitPrice: 50, subtotal: 50, cost: 20 }],
      deliveries: undefined,
    };
    const converted: Order = {
      ...partial, id: "matrix-converted", orderStatus: "delivered", paymentStatus: "paid",
      convertedToPointId: "life-point", deliveries: undefined,
      items: [{ lineId: "converted-line", productName: "Convertido a punto", quantity: 1, unitPrice: 70, subtotal: 70, cost: 30 }],
    };
    const regularized: Order = {
      ...partial, id: "matrix-prior", orderStatus: "delivered", paymentStatus: "paid", deliveries: undefined,
      deposit: 60,
      items: [{ lineId: "prior-line", productName: "Regularizado antes", quantity: 1, unitPrice: 60, subtotal: 60, cost: 25 }],
    };
    const receiptFor = (orderId: string, id: string, amount: number, date: string, kind: "payment" | "adjustment" = "payment"): OrderPayment => ({
      id, orderId, storeId: STORE, amount, amountCents: amount * 100, date,
      method: "transfer", kind, ...(kind === "adjustment" ? { note: "Devolución sintética" } : {}),
      createdAt: `${date}T12:00:00.000Z`, createdBy: "life-owner",
    });
    const orders = [partial, settledUndelivered, cancelled, converted, regularized];
    const proof = {
      startsIn: "2026-11", orders: {
        [regularized.id]: { kind: "prior" as const, latestPeriod: "2026-11", orderCents: 6000, legacyCents: 6000 },
      }, retainedCosts: {}, expenses: {},
    };
    const paymentsByOrder = {
      [partial.id]: [receiptFor(partial.id, "partial-half", 50, "2026-12-02")],
      [settledUndelivered.id]: [receiptFor(settledUndelivered.id, "undelivered-paid", 200, "2026-12-03")],
      [cancelled.id]: [receiptFor(cancelled.id, "cancelled-paid", 50, "2026-12-01"), receiptFor(cancelled.id, "cancelled-refund", -50, "2026-12-02", "adjustment")],
      [converted.id]: [receiptFor(converted.id, "converted-paid", 70, "2026-12-03")],
      [regularized.id]: [],
    };
    const close = monthlyClose({
      storeId: STORE, month: { year: 2026, month: 12 }, orders, paymentsByOrder, expenses: [], settlementEvidence: proof,
    });

    // Independent control table in cents: only the fully paid undelivered order is a new sale ($200).
    // The partial order remains a $50 advance/$50 receivable despite delivery; cancellation nets $0 cash;
    // converted stock and the prior-period regularization cannot create another order sale or collection.
    expect([close.salesCents, close.costCents, close.collectionsCents, close.operatingResultCents]).toEqual([20000, 8000, 25000, 12000]);
    expect([close.settlement?.advanceCents, close.settlement?.receivablesCents]).toEqual([5000, 5000]);
    expect(close.details.sales.map((row) => row.orderId)).toEqual([settledUndelivered.id]);
    expect(close.details.costs.reduce((sum, row) => sum - row.amountCents, 0)).toBe(8000);
    expect(close.details.collections.reduce((sum, row) => sum + row.amountCents, 0)).toBe(25000);
    expect(close.coverage.complete).toBe(true);
  });
});
