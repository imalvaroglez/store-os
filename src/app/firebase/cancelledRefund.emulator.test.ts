import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, initializeFirestore, setDoc, updateDoc, writeBatch, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { OrderPayment } from "../../types";
import { incidentsRefundCommittedCents } from "../../lib/orderMoney";

const holder = vi.hoisted(() => ({ db: null as any, app: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));
import type { Order } from "../../types";
import { committedForProduct } from "../../lib/inventory";
import { registerOrderPaymentTx, saveOrderWithStockTx, applyIncidentEventTx, materializeInheritedDepositTx, openIncidentTx, registerOrderPayment } from "./firestoreData";
import { functionsInstance } from "./functions";

let env: RulesTestEnvironment;
type EmulatedClient = { app: FirebaseApp; uid: string; email: string; db: Firestore };
let owner: EmulatedClient;
let member: EmulatedClient;
const baseOrderId = `cancelled-refund-order-${Date.now()}`;

async function emulatedClientApp(name: string) {
  const app = initializeApp({
    projectId: "store-os-dev",
    apiKey: "demo-api-key",
    authDomain: "store-os-dev.firebaseapp.com",
  }, name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const email = `${name}@example.test`;
  const created = await createUserWithEmailAndPassword(auth, email, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, host, Number(port));
  return { app, uid: created.user.uid, email, db };
}

function todayInMexico() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function callRefund(params: Record<string, unknown>) {
  return httpsCallable(functionsInstance(), "refundCancelledOrder")(params);
}

function refund(id: string, amount: number, uid = owner.uid): OrderPayment {
  return {
    id,
    orderId: baseOrderId,
    storeId: "refund-store",
    date: todayInMexico(),
    method: "transfer",
    kind: "adjustment",
    amount: -amount,
    note: "Devolución confirmada con la clienta",
    createdAt: new Date().toISOString(),
    createdBy: uid,
  };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("devoluciones de pedidos cancelados (callable)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    owner = await emulatedClientApp(`cancelled-refund-owner-${Date.now()}`);
    member = await emulatedClientApp(`cancelled-refund-member-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "adminStores/refund-store"), {
        ownerUid: owner.uid,
        memberUids: [owner.uid, member.uid],
      });
      await setDoc(doc(db, `orders/${baseOrderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 1000,
        incidents: [{
          id: "incident-refund-25",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 2500, refundUnitPriceCents: 2500 },
          events: [{ id: "refund-done", kind: "confirmed", detail: { refundExecutedCents: 2500 } }],
        }],
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
      await setDoc(doc(db, `orders/${baseOrderId}/payments/received`), {
        id: "received",
        orderId: baseOrderId,
        storeId: "refund-store",
        date: "2026-11-01",
        method: "cash",
        kind: "payment",
        amount: 100,
        amountCents: 10000,
        createdAt: "2026-11-01T10:00:00.000Z",
        createdBy: owner.uid,
      });
    });
    holder.app = owner.app;
    holder.db = owner.db;
    // Connect the app's shared Functions instance to the configured emulator
    // before any direct callable assertion; this suite never targets cloud.
    functionsInstance();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  it("#859 reconciles a historical size by ID, excluding deliveries and rejecting ambiguous evidence", async () => {
    const storeId = "refund-store", orderId = baseOrderId + "-legacy", productId = orderId + "-ring";
    const dimension = { productId, variantId: "silver", variantSizeId: "s" };
    const ref = doc(owner.db, "orders", orderId);
    const product = doc(owner.db, "products", productId);
    const at = new Date().toISOString();
    const seed = async (delivered: number, overrides = {}) => env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore();
      await setDoc(doc(db, "products", productId), { storeId, variants: [{ id: "silver", sizes: [
        { id: "s", quantityOnHand: 7, cost: 32 }, { id: "m", quantityOnHand: 4 },
      ] }] });
      await setDoc(doc(db, "orders", orderId), {
        storeId, revision: 3, orderStatus: "cancelled", installmentsReservedAt: at, deposit: 0,
        items: [{ ...dimension, quantity: 2 }], paymentsReceivedCents: 0, lastPaymentId: "refund",
        deliveries: [{ storeId, orderId, lines: [{ ...dimension, quantity: delivered }] }], ...overrides,
      });
      await setDoc(doc(db, "orders", orderId, "payments", "refund"), {
        orderId, storeId, kind: "adjustment", amountCents: -10000,
      });
    });
    const release = (before = 7) => callRefund({ action: "releaseReservation", storeId, orderId, revision: 3,
      confirmed: [{ ...dimension, before, quantity: 1 }] });
    for (const extra of [{ creditConsumedCents: 1 }, { creditAppliedCents: 1 }, { incidents: [{ id: "return" }] }]) {
      await seed(1, extra);
      await expect(release()).rejects.toMatchObject({ code: "functions/failed-precondition" });
    }
    await seed(2);
    await expect(release()).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await seed(1);
    await expect(release(6)).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await release();
    await release();
    expect((await getDoc(product)).get("variants")[0].sizes).toMatchObject([
      { id: "s", quantityOnHand: 8, cost: 32 }, { id: "m", quantityOnHand: 4 },
    ]);
    expect((await getDoc(ref)).get("reservationRelease")).toMatchObject({
      by: owner.uid, lines: [{ ...dimension, quantity: 1, before: 7, after: 8 }],
    });
  }, 30000);

  it("#883 la cancelación con dinero retiene hasta el testigo; el callable libera una vez y el dinero no cambia", async () => {
    const storeId = "refund-store", orderId = baseOrderId + "-hold", productId = orderId + "-ring";
    const product = doc(owner.db, "products", productId);
    const ref = doc(owner.db, "orders", orderId);
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), "products", productId), { storeId, quantityOnHand: 9 });
    });
    const check = async (available: number, held: number) => {
      const order = { ...(await getDoc(ref)).data(), id: orderId } as Order;
      expect([(await getDoc(product)).get("quantityOnHand"), committedForProduct([order], storeId, productId)]).toEqual([available, held]);
      return order;
    };
    const at = new Date().toISOString();
    const user = { uid: owner.uid, role: "member" } as const;
    const created = await saveOrderWithStockTx(user as any, {
      id: orderId, storeId, customerId: "c", deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
      createdAt: at, updatedAt: at,
      installments: { count: 2, frequency: "monthly", firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid },
      items: [{ lineId: "ring", productId, productName: "Anillo", quantity: 1, unitPrice: 200, subtotal: 200 }],
    }, null, "create");
    await check(8, 1);
    await registerOrderPaymentTx({ ...refund("abono", 100), orderId, kind: "payment", amount: 100 });
    const paid = await check(8, 1);
    expect(paid.installmentsReservedAt).toBeTruthy();
    // #883 witness-first: cancelling KEEPS the hold — only the trusted
    // callable (auto-invoked by the app after the save) releases, exactly once.
    await saveOrderWithStockTx(user as any, { ...created.order, orderStatus: "cancelled" }, paid.revision!, "cancel");
    const cancelled = await check(8, 1);
    expect(cancelled.installmentsReservedAt).toBe(paid.installmentsReservedAt);
    expect(cancelled.paymentsReceivedCents).toBe(10000);
    await expect(updateDoc(ref, { reservationRelease: { by: owner.uid } })).rejects.toThrow();
    const release = () => callRefund({ action: "releaseReservation", storeId, orderId, revision: cancelled.revision,
      confirmed: [{ productId, quantity: 1, before: 8 }] });
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    try {
      await expect(release()).rejects.toMatchObject({ code: "functions/permission-denied" });
    } finally {
      await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    }
    await Promise.all([release(), release()]);
    const done = await check(9, 0);
    expect(done.reservationRelease).toMatchObject({ by: owner.uid, reason: "cancelled_pending_in_store" });
    expect(done.paymentsReceivedCents).toBe(10000);
    // The money refund path is unaffected by the physical release.
    await callRefund({ storeId, orderId, paymentId: "refund", amountCents: 10000, method: "cash", date: todayInMexico(), note: "Cancelación total" });
    expect((await check(9, 0)).paymentsReceivedCents).toBe(0);
    // The release is terminal: rules deny reopening a released order, so no
    // cancel→release→reopen→release double-count cycle exists.
    await expect(saveOrderWithStockTx(user as any, { ...done, orderStatus: "asked" } as Order, done.revision!, "save"))
      .rejects.toThrow();
    await expect(updateDoc(ref, { reservationRelease: null })).rejects.toThrow();
  }, 30000);

  it("#930 cancelación con dinero y déficit real: el callable libera y el anaquel converge al stock físico", async () => {
    const storeId = "refund-store", orderId = baseOrderId + "-deficit", productId = orderId + "-ring";
    const product = doc(owner.db, "products", productId);
    const ref = doc(owner.db, "orders", orderId);
    const at = new Date().toISOString();
    const user = { uid: owner.uid, role: "member" } as const;
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), "products", productId), { storeId, quantityOnHand: 0 });
    });
    // Pedido de 3 con anaquel 0: la política #930 guarda el déficit real.
    const created = await saveOrderWithStockTx(user as any, {
      id: orderId, storeId, customerId: "c", deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
      createdAt: at, updatedAt: at,
      installments: { count: 2, frequency: "monthly", firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid },
      items: [{ lineId: "ring", productId, productName: "Anillo", quantity: 3, unitPrice: 200, subtotal: 600 }],
    }, null, "create");
    expect((await getDoc(product)).get("quantityOnHand")).toBe(-3);
    await registerOrderPaymentTx({ ...refund("abono", 200), orderId, kind: "payment", amount: 200 });
    const paid = await saveOrderWithStockTx(user as any, { ...created.order, orderStatus: "cancelled" }, created.order.revision!, "cancel");
    // La cancelación respaldada retiene hasta el testigo: el déficit −3 queda.
    expect((await getDoc(product)).get("quantityOnHand")).toBe(-3);
    expect(paid.order.installmentsReservedAt).toBeTruthy();
    // Liberación directa con el déficit aún en pie (before = −3): la guarda
    // vieja (before >= 0) la habría rechazado; converge al stock físico 0.
    const revision = (await getDoc(ref)).get("revision");
    const releaseDeficit = () => callRefund({ action: "releaseReservation", storeId, orderId, revision,
      confirmed: [{ productId, quantity: 3, before: -3 }] });
    const released = await releaseDeficit();
    expect(released.data).toMatchObject({ reason: "cancelled_pending_in_store", lines: [{ productId, quantity: 3, before: -3, after: 0 }] });
    expect((await getDoc(product)).get("quantityOnHand")).toBe(0);
    expect((await getDoc(ref)).get("paymentsReceivedCents")).toBe(20000);
    // Idempotente: segunda llamada no mueve existencias.
    await releaseDeficit();
    expect((await getDoc(product)).get("quantityOnHand")).toBe(0);
  }, 30000);

  it("#930 cancelación respaldada con déficit cubierto por recepción: liberar devuelve las piezas al anaquel", async () => {
    const storeId = "refund-store", orderId = baseOrderId + "-deficit2", productId = orderId + "-ring";
    const product = doc(owner.db, "products", productId);
    const ref = doc(owner.db, "orders", orderId);
    const at = new Date().toISOString();
    const user = { uid: owner.uid, role: "member" } as const;
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), "products", productId), { storeId, quantityOnHand: 0 });
    });
    const created = await saveOrderWithStockTx(user as any, {
      id: orderId, storeId, customerId: "c", deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
      createdAt: at, updatedAt: at,
      installments: { count: 2, frequency: "monthly", firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid },
      items: [{ lineId: "ring", productId, productName: "Anillo", quantity: 3, unitPrice: 200, subtotal: 600 }],
    }, null, "create");
    await registerOrderPaymentTx({ ...refund("abono", 200), orderId, kind: "payment", amount: 200 });
    await saveOrderWithStockTx(user as any, { ...created.order, orderStatus: "cancelled" }, created.order.revision!, "cancel");
    // La recepción cubre el déficit: anaquel vuelve a 0; la liberación
    // devuelve las 3 piezas retenidas → 3 (= stock físico).
    await env.withSecurityRulesDisabled(async ctx => {
      await updateDoc(doc(ctx.firestore(), "products", productId), { quantityOnHand: 0 });
    });
    const revision = (await getDoc(ref)).get("revision");
    const done = await callRefund({ action: "releaseReservation", storeId, orderId, revision,
      confirmed: [{ productId, quantity: 3, before: 0 }] });
    expect(done.data).toMatchObject({ lines: [{ productId, quantity: 3, before: 0, after: 3 }] });
    expect((await getDoc(product)).get("quantityOnHand")).toBe(3);
  }, 30000);

  it("#883 libera la reserva histórica con dinero aún recibido, sin tocar los cobros", async () => {
    const storeId = "refund-store", orderId = baseOrderId + "-hist", productId = orderId + "-ring";
    const ref = doc(owner.db, "orders", orderId);
    const product = doc(owner.db, "products", productId);
    const at = new Date().toISOString();
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore();
      await setDoc(doc(db, "products", productId), { storeId, quantityOnHand: 7 });
      await setDoc(doc(db, "orders", orderId), {
        storeId, revision: 3, orderStatus: "cancelled", installmentsReservedAt: at, deposit: 0,
        items: [{ productId, quantity: 2 }], paymentsReceivedCents: 5000, lastPaymentId: "abono",
      });
      await setDoc(doc(db, "orders", orderId, "payments", "abono"), {
        orderId, storeId, kind: "payment", amountCents: 5000,
      });
    });
    const release = () => callRefund({ action: "releaseReservation", storeId, orderId, revision: 3,
      confirmed: [{ productId, quantity: 2, before: 7 }] });
    const done = await release();
    expect(done.data).toMatchObject({ reason: "cancelled_pending_in_store", lines: [{ productId, quantity: 2, before: 7, after: 9 }] });
    expect((await getDoc(product)).get("quantityOnHand")).toBe(9);
    expect((await getDoc(ref)).get("paymentsReceivedCents")).toBe(5000);
    // Idempotent: a second call returns the same witness without moving stock.
    await release();
    expect((await getDoc(product)).get("quantityOnHand")).toBe(9);
  }, 30000);
  it("blocks an owner SDK batch that bypasses the incident and consumed-credit ceiling", async () => {
    const payment = refund("raw-owner-refund", 100);
    const orderRef = doc(owner.db, `orders/${baseOrderId}`);
    const batch = writeBatch(owner.db);
    batch.set(doc(owner.db, `orders/${baseOrderId}/payments/raw-owner-refund`), {
      ...payment, amountCents: -10000,
    });
    batch.update(orderRef, {
      paymentsReceivedCents: 0,
      lastPaymentId: payment.id,
      paymentsRevision: 1,
    });
    await expect(batch.commit()).rejects.toThrow();
    expect((await getDoc(orderRef)).data()?.paymentsReceivedCents).toBe(10000);
  });

  it("#923 refunds real receipts only, never the retained commission", async () => {
    const orderId = "refund-partner";
    const storeId = "refund-store";
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore();
      await setDoc(doc(db, "orders", orderId), {
        storeId, orderStatus: "cancelled", deposit: 0, paymentsReceivedCents: 8000, paymentsRevision: 1,
        items: [{ lineId: "p", productName: "Pieza", quantity: 1, unitPrice: 100, subtotal: 100 }],
        partner: { grossCents: 10000, percentMicros: 20000000, commissionCents: 2000 },
      });
      await setDoc(doc(db, "orders", orderId, "payments", "cash"), {
        storeId, orderId, id: "cash", kind: "payment", method: "cash", date: "2026-11-01",
        amountCents: 8000, amount: 80, createdBy: owner.uid, createdAt: "2026-11-01T18:00:00Z",
      });
    });
    const refund = { storeId, orderId, paymentId: "partner-back", method: "cash",
      amountCents: 8000, date: todayInMexico(), note: "Devolución completa del efectivo recibido" };
    await expect(callRefund({ ...refund, amountCents: 8001 })).rejects.toThrow();
    await callRefund(refund);
    await callRefund(refund);
    expect((await getDoc(doc(holder.db, "orders", orderId))).get("paymentsReceivedCents")).toBe(0);
    expect((await getDoc(doc(holder.db, "orders", orderId, "payments", refund.paymentId))).get("amountCents")).toBe(-8000);
  });

  it("rejects a cancelled order already converted to a point without changing money or receipts", async () => {
    const orderId = `cancelled-converted-refund-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const paymentRef = doc(owner.db, `orders/${orderId}/payments/refund-after-conversion`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        convertedToPointId: "refund-store__point-1",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 4,
        incidents: [],
      });
    });

    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "refund-after-conversion",
      amountCents: 5000,
      method: "transfer",
      date: todayInMexico(),
      note: "Intento de devolución después de conversión",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    expect((await getDoc(orderRef)).data()).toMatchObject({
      orderStatus: "cancelled",
      convertedToPointId: "refund-store__point-1",
      paymentsReceivedCents: 10000,
      paymentsRevision: 4,
    });
    expect((await getDoc(orderRef)).data()?.lastPaymentId).toBeUndefined();
    expect((await getDoc(paymentRef)).exists()).toBe(false);
  });

  it("materializa el anticipo histórico parcial antes de permitir devolverlo", async () => {
    const orderId = `legacy-cancelled-refund-${Date.now()}`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 500,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    const materialized = await materializeInheritedDepositTx({
      orderId,
      storeId: "refund-store",
      input: { method: "cash", date: "2026-11-01" },
      by: owner.uid,
    });
    expect(materialized.order).toMatchObject({ paymentsReceivedCents: 50000, inheritedDepositMaterialized: true });

    const payment = { ...refund("legacy-refund", 500), orderId };
    const result = await registerOrderPayment(payment);
    expect(result.order.paymentsReceivedCents).toBe(0);
    expect(result.payments.map(({ id }) => id)).toEqual(expect.arrayContaining(["inherited_deposit", "legacy-refund"]));
    expect((await getDoc(doc(owner.db, `orders/${orderId}`))).data()).toMatchObject({
      paymentsReceivedCents: 0,
      inheritedDepositMaterialized: true,
    });
  });

  it("materializa el anticipo pendiente sobre un acumulador que ya tenía cobros", async () => {
    const orderId = `legacy-cancelled-refund-with-payments-${Date.now()}`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 500,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsReceivedCents: 10000,
        lastPaymentId: "existing-charge",
        paymentsRevision: 1,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
      await setDoc(doc(db, `orders/${orderId}/payments/existing-charge`), {
        id: "existing-charge",
        orderId,
        storeId: "refund-store",
        date: "2026-11-01",
        method: "cash",
        kind: "payment",
        amount: 100,
        amountCents: 10000,
        createdAt: "2026-11-01T10:00:00.000Z",
        createdBy: owner.uid,
      });
    });

    const materialized = await materializeInheritedDepositTx({
      orderId,
      storeId: "refund-store",
      input: { method: "cash", date: "2026-11-01" },
      by: owner.uid,
    });
    expect(materialized.order).toMatchObject({ paymentsReceivedCents: 60000, inheritedDepositMaterialized: true });

    const payment = { ...refund("legacy-refund-with-payments", 600), orderId };
    const result = await registerOrderPayment(payment);
    expect(result.order.paymentsReceivedCents).toBe(0);
    expect(result.payments.map(({ id }) => id)).toEqual(expect.arrayContaining([
      "existing-charge", "inherited_deposit", "legacy-refund-with-payments",
    ]));
  });

  it("rechaza el ID reservado del anticipo como identificador de devolución", async () => {
    const orderId = `legacy-cancelled-reserved-payment-id-${Date.now()}`;
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        deposit: 50,
        items: [{ lineId: "legacy-line", productName: "Caja", quantity: 1, unitPrice: 810, subtotal: 810 }],
        paymentsReceivedCents: 5000,
        lastPaymentId: "existing-charge",
        paymentsRevision: 1,
      });
    });

    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "inherited_deposit",
      amountCents: 100,
      method: "transfer",
      date: todayInMexico(),
      note: "Intento con ID reservado",
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });

    const order = await getDoc(doc(owner.db, `orders/${orderId}`));
    expect(order.data()).toMatchObject({ paymentsReceivedCents: 5000, lastPaymentId: "existing-charge" });
    expect(order.data()?.inheritedDepositMaterialized).toBeUndefined();
    expect((await getDoc(doc(owner.db, `orders/${orderId}/payments/inherited_deposit`))).exists()).toBe(false);
  });

  it("checks the fresh $65 ceiling, owner permission, idempotency, and the accumulator", async () => {
    holder.app = owner.app;
    holder.db = owner.db;
    await expect(registerOrderPayment(refund("excess-refund", 66))).rejects.toThrow(/hasta \$65\.00/);
    expect((await getDoc(doc(owner.db, `orders/${baseOrderId}`))).data()?.paymentsReceivedCents).toBe(10000);

    const intent = refund("owner-refund-65", 65);
    const saved = await registerOrderPayment(intent);
    expect(saved.payments.map(({ id }) => id)).toContain("owner-refund-65");
    expect(saved.order.paymentsReceivedCents).toBe(3500);
    const retry = await registerOrderPayment(intent);
    expect(retry.payments.filter(({ id }) => id === "owner-refund-65")).toHaveLength(1);
    expect((await getDoc(doc(owner.db, `orders/${baseOrderId}`))).data()).toMatchObject({
      paymentsReceivedCents: 3500,
      lastPaymentId: "owner-refund-65",
      paymentsRevision: 1,
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    const memberAttempt = refund("member-refund", 1, member.uid);
    const memberResult = callRefund({
      storeId: memberAttempt.storeId,
      orderId: memberAttempt.orderId,
      paymentId: memberAttempt.id,
      amountCents: 100,
      method: memberAttempt.method,
      date: memberAttempt.date,
      note: memberAttempt.note,
    });
    try {
      await memberResult;
      throw new Error("La devolución de una integrante no debía aceptarse.");
    } catch (error) {
      const callError = error as { code?: string; message?: string };
      expect(callError.code, callError.message).toBe("functions/permission-denied");
    }
  });

  it("keeps the server-owned incident reserve after SDK edits to incidents", async () => {
    const orderId = `incident-reserve-tamper-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const receiptRef = doc(owner.db, `orders/${orderId}/payments/over-refund`);
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidentRefundCommittedCents: 5000,
        incidents: [{
          id: "incident-reserve-50",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 5000, refundUnitPriceCents: 5000 },
          events: [{ id: "refund-reserved", kind: "confirmed", detail: { refundExecutedCents: 0 } }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    const originalIncidents = (await getDoc(orderRef)).data()?.incidents;
    const tamperedIncidents = [{
      id: "incident-reserve-50",
      quantity: 1,
      resolution: { kind: "refund", refundOwedCents: 0, refundUnitPriceCents: 0 },
      events: [{ id: "refund-reserved", kind: "confirmed", detail: { refundExecutedCents: 0 } }],
    }];
    await expect(updateDoc(orderRef, { incidents: tamperedIncidents })).rejects.toThrow();
    await expect(updateDoc(orderRef, { incidents: [] })).rejects.toThrow();
    let reserveWriteAllowed = false;
    try {
      await updateDoc(orderRef, { incidentRefundCommittedCents: 0 });
      reserveWriteAllowed = true;
    } catch {
      // Only trusted Functions may change the reserve.
    }
    let ledgerWriteAllowed = false;
    try {
      await updateDoc(orderRef, { incidentRefundCommitments: {} });
      ledgerWriteAllowed = true;
    } catch {
      // The per-incident ledger is protected with the aggregate reserve.
    }

    let refundAccepted = false;
    try {
      await callRefund({
        storeId: "refund-store",
        orderId,
        paymentId: "over-refund",
        amountCents: 10000,
        method: "cash",
        date: todayInMexico(),
        note: "Intento que excede la reserva de la incidencia",
      });
      refundAccepted = true;
    } catch {
      // The full amount must remain unavailable while the $50 reserve exists.
    }

    expect({ reserveWriteAllowed, ledgerWriteAllowed, refundAccepted }).toEqual({
      reserveWriteAllowed: false,
      ledgerWriteAllowed: false,
      refundAccepted: false,
    });
    const savedOrder = (await getDoc(orderRef)).data();
    expect(savedOrder).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
      incidentRefundCommittedCents: 5000,
      incidents: originalIncidents,
    });
    expect(incidentsRefundCommittedCents(savedOrder?.incidents)).toBe(savedOrder?.incidentRefundCommittedCents);
    expect((await getDoc(receiptRef)).exists()).toBe(false);

    const atomicOrderId = `${orderId}-atomic`;
    const atomicOrderRef = doc(owner.db, `orders/${atomicOrderId}`);
    const atomicReceiptRef = doc(owner.db, `orders/${atomicOrderId}/payments/atomic-over-refund`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${atomicOrderId}`), {
        storeId: "refund-store", orderStatus: "cancelled", items: [], deposit: 0,
        inheritedDepositMaterialized: true, paymentsReceivedCents: 10000,
        creditConsumedCents: 0, paymentsRevision: 0, incidentRefundCommittedCents: 5000,
        incidents: [{ id: "atomic-incident", resolution: { kind: "refund", refundOwedCents: 5000 }, events: [] }],
      });
    });
    const maliciousBatch = writeBatch(owner.db);
    maliciousBatch.update(atomicOrderRef, { incidents: [], paymentsReceivedCents: 0, paymentsRevision: 1, lastPaymentId: "atomic-over-refund" });
    maliciousBatch.set(atomicReceiptRef, {
      id: "atomic-over-refund", orderId: atomicOrderId, storeId: "refund-store", createdBy: owner.uid,
      kind: "adjustment", amount: -100, amountCents: -10000, method: "cash", date: todayInMexico(),
      createdAt: new Date().toISOString(), note: "Intento atómico de liberar el compromiso",
    });
    await expect(maliciousBatch.commit()).rejects.toThrow();
    expect((await getDoc(atomicOrderRef)).data()).toMatchObject({
      paymentsReceivedCents: 10000, paymentsRevision: 0, incidentRefundCommittedCents: 5000,
      incidents: [{ id: "atomic-incident" }],
    });
    expect((await getDoc(atomicReceiptRef)).exists()).toBe(false);
  });

  it("freezes legacy cancelled incident evidence until a trusted refund snapshots the reserve", async () => {
    const orderId = `legacy-incident-reserve-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const fullRefundRef = doc(owner.db, `orders/${orderId}/payments/legacy-over-refund`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidents: [{
          id: "legacy-reserve-50",
          quantity: 1,
          resolution: { kind: "refund", refundOwedCents: 5000, refundUnitPriceCents: 5000 },
          events: [{ id: "legacy-reserve-agreed", kind: "confirmed" }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(orderRef, { incidents: [] })).rejects.toThrow();
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    const overRefund = callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-over-refund", amountCents: 10000,
      method: "cash", date: todayInMexico(), note: "Intento mayor al compromiso heredado",
    });
    await expect(overRefund).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({ paymentsReceivedCents: 10000, paymentsRevision: 0 });
    expect((await getDoc(fullRefundRef)).exists()).toBe(false);

    await callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-refund-50", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Devolución dentro del saldo libre",
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 5000,
      paymentsRevision: 1,
      incidentRefundCommittedCents: 5000,
      incidentRefundCommitments: { "legacy-reserve-50": 5000 },
    });

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(orderRef, { incidents: [] })).rejects.toThrow();
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await expect(callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-refund-again", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Intento de liberar la reserva restante",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({ paymentsReceivedCents: 5000, paymentsRevision: 1, incidentRefundCommittedCents: 5000 });
    expect((await getDoc(doc(owner.db, `orders/${orderId}/payments/legacy-refund-again`))).exists()).toBe(false);

    const activeLegacyId = `${orderId}-active`;
    const activeLegacyRef = doc(owner.db, `orders/${activeLegacyId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${activeLegacyId}`), {
        storeId: "refund-store", orderStatus: "confirmed", items: [], deposit: 0,
        paymentsReceivedCents: 10000, creditConsumedCents: 0, paymentsRevision: 0,
        incidents: [{ id: "active-legacy-reserve", resolution: { kind: "refund", refundOwedCents: 5000 }, events: [] }],
      });
    });
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(activeLegacyRef, { incidents: [] })).rejects.toThrow();
    expect((await getDoc(activeLegacyRef)).data()?.incidents).toHaveLength(1);
  });

  it("rechaza la devolución de un pedido cancelado convertido a punto de venta (#791)", async () => {
    const orderId = `converted-cancelled-refund-${Date.now()}`;
    const receiptRef = doc(owner.db, `orders/${orderId}/payments/converted-refund`);
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        convertedToPointId: "point-of-sale",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "converted-refund",
      amountCents: 5000,
      method: "cash",
      date: todayInMexico(),
      note: "Devolución sobre un pedido convertido",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    expect((await getDoc(doc(owner.db, `orders/${orderId}`))).data()).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
      convertedToPointId: "point-of-sale",
    });
    expect((await getDoc(receiptRef)).exists()).toBe(false);
  });

  it("records an incident reserve through the trusted transaction before cancellation", async () => {
    const orderId = `trusted-incident-reserve-${Date.now()}`;
    const incidentId = `incident-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const receiptRef = doc(owner.db, `orders/${orderId}/payments/over-refund`);
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "confirmed",
        items: [{ lineId: "reserve-line", productName: "Collar QA", quantity: 1, unitPrice: 100, subtotal: 100 }],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await openIncidentTx({
      orderId,
      storeId: "refund-store",
      incident: {
        id: incidentId,
        productName: "Collar QA",
        quantity: 1,
        reason: "Pieza dañada",
        originalUnitPriceCents: 5000,
        events: [{ id: `${incidentId}-open`, at: new Date().toISOString(), by: owner.uid, kind: "opened" }],
      },
    });
    await applyIncidentEventTx({
      orderId,
      storeId: "refund-store",
      incidentId,
      event: { id: `${incidentId}-agreed`, at: new Date().toISOString(), by: owner.uid, kind: "resolution_agreed" },
      resolution: { kind: "refund", destination: "refund_pending" },
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      incidentRefundCommittedCents: 5000,
      incidentRefundCommitments: { [incidentId]: 5000 },
    });

    await updateDoc(orderRef, { orderStatus: "cancelled" });
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    await expect(updateDoc(orderRef, { incidents: [] })).rejects.toThrow();

    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    await expect(callRefund({
      storeId: "refund-store",
      orderId,
      paymentId: "over-refund",
      amountCents: 10000,
      method: "cash",
      date: todayInMexico(),
      note: "Intento que excede la reserva confiable",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
      incidentRefundCommittedCents: 5000,
      incidents: [{ id: incidentId }],
    });
    expect((await getDoc(receiptRef)).exists()).toBe(false);
  });

  // #742: a refund agreed AS CREDIT (destination credit_accepted) is not
  // refundOwedCents (#189) — but during the agree→confirm window the store
  // still owes her that money as future credit. Cancelling the order in the
  // window must respect the reservation: cash out AND credit would double-pay.
  it("#742: cancelar en la ventana acuerdo→confirmación de crédito aceptado respeta la reserva", async () => {
    const orderId = `credit-window-${Date.now()}`;
    const incidentId = `credit-window-incident-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "confirmed",
        items: [{ lineId: "credit-window-line", productName: "Aro QA", quantity: 1, unitPrice: 100, subtotal: 100 }],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await openIncidentTx({
      orderId,
      storeId: "refund-store",
      incident: {
        id: incidentId,
        productName: "Aro QA",
        quantity: 1,
        reason: "Pieza dañada",
        originalUnitPriceCents: 5000,
        events: [{ id: `${incidentId}-open`, at: new Date().toISOString(), by: owner.uid, kind: "opened" }],
      },
    });
    await applyIncidentEventTx({
      orderId,
      storeId: "refund-store",
      incidentId,
      event: { id: `${incidentId}-agreed`, at: new Date().toISOString(), by: owner.uid, kind: "resolution_agreed" },
      resolution: { kind: "refund", destination: "credit_accepted" },
    });
    const agreed = (await getDoc(orderRef)).data()!;
    expect(agreed.incidentRefundCommittedCents).toBe(5000);
    expect(agreed.incidents[0].resolution).toMatchObject({ refundOwedCents: 0, creditPendingCents: 5000 });

    await updateDoc(orderRef, { orderStatus: "cancelled" });

    // Above the reduced ceiling (10000 received − 5000 reserved): rejected.
    await expect(callRefund({
      storeId: "refund-store", orderId, paymentId: "credit-window-over", amountCents: 6000,
      method: "cash", date: todayInMexico(), note: "Excede la reserva de crédito acordado",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({ paymentsReceivedCents: 10000, incidentRefundCommittedCents: 5000 });

    // Within the ceiling: the free half goes out, the reservation stays put.
    await callRefund({
      storeId: "refund-store", orderId, paymentId: "credit-window-half", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Devolución del saldo libre",
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 5000,
      incidentRefundCommittedCents: 5000,
      incidentRefundCommitments: { [incidentId]: 5000 },
    });

    // Confirmation ends the window: the trusted release empties the
    // reservation (the saldo a favor is now real) and the remaining cash
    // becomes refundable again — no double hold.
    // #689 contract: the production confirm commits the event to the
    // canonical incidentEvents rows — exactly one appended row, incidents
    // untouched (the rules gate a client confirm that way, and the release
    // callable reads the merged rows through incidentsWithEvents).
    const confirmed = (await getDoc(orderRef)).data()!;
    const confirmEvent = { id: `${incidentId}-confirmed`, at: new Date().toISOString(), by: owner.uid, kind: "confirmed" };
    await updateDoc(orderRef, {
      incidentEvents: [...(confirmed.incidentEvents ?? []), { incidentId, event: confirmEvent }],
    });
    const released = await httpsCallable(functionsInstance(), "releaseIncidentCreditReservation")({
      storeId: "refund-store", orderId, incidentId,
    });
    expect(released.data).toMatchObject({ releasedCents: 5000, alreadyReleased: false });
    expect((await getDoc(orderRef)).data()).toMatchObject({ incidentRefundCommittedCents: 0 });

    // Idempotent: re-releasing the same confirmation frees nothing more.
    const again = await httpsCallable(functionsInstance(), "releaseIncidentCreditReservation")({
      storeId: "refund-store", orderId, incidentId,
    });
    expect(again.data).toMatchObject({ releasedCents: 0, alreadyReleased: true });

    await callRefund({
      storeId: "refund-store", orderId, paymentId: "credit-window-rest", amountCents: 5000,
      method: "cash", date: todayInMexico(), note: "Resto ya sin reserva",
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 0,
      incidentRefundCommittedCents: 0,
    });

    // Legacy shape — a hand-migrated order WITHOUT the stored commitment
    // scalar: the ceiling must DERIVE the reservation from the resolution
    // (same discipline as the legacy refundOwedCents reserve above).
    const legacyId = `credit-window-legacy-${Date.now()}`;
    const legacyRef = doc(owner.db, `orders/${legacyId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${legacyId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidents: [{
          id: "credit-window-legacy-incident",
          quantity: 1,
          resolution: { kind: "refund", destination: "credit_accepted", refundOwedCents: 0, creditPendingCents: 7000 },
          events: [{ id: "legacy-agreed", kind: "resolution_agreed" }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });
    await expect(callRefund({
      storeId: "refund-store", orderId: legacyId, paymentId: "credit-window-legacy-over", amountCents: 4000,
      method: "cash", date: todayInMexico(), note: "Excede la reserva derivada",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(legacyRef)).data()).toMatchObject({ paymentsReceivedCents: 10000 });
    // A refund within the DERIVED ceiling lands, and the callable back-fills
    // the stored commitment from that same figure for the next check.
    await callRefund({
      storeId: "refund-store", orderId: legacyId, paymentId: "credit-window-legacy-ok", amountCents: 3000,
      method: "cash", date: todayInMexico(), note: "Saldo libre derivado",
    });
    expect((await getDoc(legacyRef)).data()).toMatchObject({
      paymentsReceivedCents: 7000,
      incidentRefundCommittedCents: 7000,
      incidentRefundCommitments: { "credit-window-legacy-incident": 7000 },
    });
  });

  it("preserva el compromiso autoritativo legado aunque difiera del precio unitario", async () => {
    const orderId = `legacy-refund-authoritative-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    const paymentRef = doc(owner.db, `orders/${orderId}/payments/legacy-over-refund`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        orderStatus: "cancelled",
        items: [],
        deposit: 0,
        inheritedDepositMaterialized: true,
        paymentsReceivedCents: 10000,
        creditConsumedCents: 0,
        paymentsRevision: 0,
        incidents: [{
          id: "legacy-authoritative-refund",
          quantity: 1,
          resolution: {
            kind: "refund",
            destination: "refund_pending",
            refundOwedCents: 7000,
            refundUnitPriceCents: 5000,
          },
          events: [{ id: "legacy-refund-agreed", kind: "resolution_agreed" }],
        }],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
    });

    await expect(callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-over-refund", amountCents: 4000,
      method: "cash", date: todayInMexico(), note: "Supera el efectivo libre tras la reserva heredada",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    const afterRejectedRefund = (await getDoc(orderRef)).data();
    expect(afterRejectedRefund).toMatchObject({
      paymentsReceivedCents: 10000,
      paymentsRevision: 0,
    });
    expect(afterRejectedRefund).not.toHaveProperty("incidentRefundCommittedCents");
    expect((await getDoc(paymentRef)).exists()).toBe(false);

    await callRefund({
      storeId: "refund-store", orderId, paymentId: "legacy-within-ceiling", amountCents: 3000,
      method: "cash", date: todayInMexico(), note: "Usa únicamente el efectivo libre",
    });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      paymentsReceivedCents: 7000,
      paymentsRevision: 1,
      incidentRefundCommittedCents: 7000,
      incidentRefundCommitments: { "legacy-authoritative-refund": 7000 },
    });
  });

  it("libera como máximo la reserva persistida cuando el saldo pendiente es mayor", async () => {
    const orderId = `partial-credit-release-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        incidentRefundCommittedCents: 3000,
        incidentRefundCommitments: { "partial-credit-incident": 3000 },
        incidents: [{
          id: "partial-credit-incident",
          resolution: { kind: "refund", destination: "credit_accepted", creditPendingCents: 5000 },
          events: [{ id: "partial-credit-confirmed", kind: "confirmed" }],
        }],
      });
    });
    const released = await httpsCallable(functionsInstance(), "releaseIncidentCreditReservation")({
      storeId: "refund-store", orderId, incidentId: "partial-credit-incident",
    });

    expect(released.data).toMatchObject({ releasedCents: 3000, alreadyReleased: false });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      incidentRefundCommittedCents: 0,
      incidentRefundCommitments: { "partial-credit-incident": 0 },
    });
  });

  it("rechaza liberar la reserva antes de confirmar la resolución y no modifica el saldo", async () => {
    const orderId = `unconfirmed-credit-release-${Date.now()}`;
    const orderRef = doc(owner.db, `orders/${orderId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orders/${orderId}`), {
        storeId: "refund-store",
        incidentRefundCommittedCents: 3000,
        incidentRefundCommitments: { "unconfirmed-credit-incident": 3000 },
        incidents: [{
          id: "unconfirmed-credit-incident",
          resolution: { kind: "refund", destination: "credit_accepted", creditPendingCents: 3000 },
          events: [{ id: "unconfirmed-credit-agreed", kind: "resolution_agreed" }],
        }],
      });
    });

    await expect(httpsCallable(functionsInstance(), "releaseIncidentCreditReservation")({
      storeId: "refund-store", orderId, incidentId: "unconfirmed-credit-incident",
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect((await getDoc(orderRef)).data()).toMatchObject({
      incidentRefundCommittedCents: 3000,
      incidentRefundCommitments: { "unconfirmed-credit-incident": 3000 },
    });
  });
});
