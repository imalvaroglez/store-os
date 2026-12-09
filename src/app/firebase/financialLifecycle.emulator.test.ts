import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, setDoc } from "firebase/firestore";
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
