import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, initializeFirestore, setDoc, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { Order } from "../../types";
import { committedForProduct } from "../../lib/inventory";
import { registerDeliveryTx, registerOrderPaymentTx, saveOrderWithStockTx } from "./firestoreData";
import { functionsInstance } from "./functions";

// #886: the delivery confirmation at cancellation, against the REAL stock
// transaction, rules and trusted release callable. Every expected figure is a
// hand-computed literal (físicas / disponibles / comprometidas), never the
// algorithm under test:
//   1. 9/8/1 plain, confirm 0   → 9/9/0, no movement, no delivery event.
//   2. 4/0/4 plain, confirm 2   → 2/2/0, ONE event, consumed exactly once.
//   3. recorded 1 + confirm 2   → delta 1 only, 2 events, ack recorded.
//   4. recorded 2 + confirm 1   → evidence intact, 2 stay consumed, exception.
//   5. concurrent cancels       → one winner, revision-guarded, no duplicates.
//   6. sibling variants by ID; foreign commitments untouched.
//   7. #883 money-backed: hold survives the save, callable releases once.

const holder = vi.hoisted(() => ({ db: null as any, app: null as any, auth: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db, auth: holder.auth }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;
type EmulatedClient = { app: FirebaseApp; uid: string; email: string; db: Firestore };
let owner: EmulatedClient;
const STORE = "cancel-confirm-store";
const baseId = `cancel-confirm-${Date.now()}`;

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

const user = { uid: "", role: "member" };

async function seedProduct(productId: string, data: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "products", productId), { storeId: STORE, ...data });
  });
}

async function createOrder(orderId: string, items: Order["items"], installments = false) {
  const at = new Date().toISOString();
  const created = await saveOrderWithStockTx(
    { ...user, uid: owner.uid } as any,
    {
      id: orderId, storeId: STORE, customerId: "c", deposit: 0, orderStatus: "asked",
      paymentStatus: "unpaid", schemaVersion: 2, createdAt: at, updatedAt: at,
      ...(installments ? { installments: { count: 2, frequency: "monthly" as const, firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid } } : {}),
      items,
    },
    null,
    `create-${orderId}`,
  );
  return created.order;
}

async function readOrder(orderId: string): Promise<Order> {
  const snap = await getDoc(doc(owner.db, "orders", orderId));
  return { ...(snap.data() ?? {}), id: orderId } as Order;
}

async function shelf(productId: string): Promise<number> {
  return (await getDoc(doc(owner.db, "products", productId))).get("quantityOnHand") as number;
}

function cancelIntent(lines: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number }>, discrepancyAcknowledged: boolean) {
  return { lines, discrepancyAcknowledged };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("confirmación de entregas al cancelar (#886)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    owner = await emulatedClientApp(`cancel-confirm-owner-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `adminStores/${STORE}`), { ownerUid: owner.uid, memberUids: [owner.uid] });
    });
    holder.app = owner.app;
    holder.db = owner.db;
    holder.auth = getAuth(owner.app);
    user.uid = owner.uid;
    functionsInstance();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  it("escenario 1 · 9/8/1 plain, confirm 0: 9/9/0 without any compensatory movement", async () => {
    const orderId = `${baseId}-plain`, productId = `${orderId}-ring`;
    await seedProduct(productId, { quantityOnHand: 9 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Anillo", quantity: 1, unitPrice: 100, subtotal: 100 }]);
    expect([await shelf(productId), committedForProduct([await readOrder(orderId)], STORE, productId)]).toEqual([8, 1]);
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      created.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([], false) },
    );
    // The single piece returns to the shelf; nothing else moved.
    expect([await shelf(productId), committedForProduct([cancelled], STORE, productId)]).toEqual([9, 0]);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.deliveries).toBeUndefined();
    expect(data?.cancelDeliveryConfirmations).toHaveLength(1);
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      by: owner.uid,
      discrepancyAcknowledged: false,
      lines: [{ productId, confirmed: 0, recorded: 0, pending: 1 }],
    });
    expect(data?.reservationRelease).toBeUndefined();
  }, 30000);

  it("escenario 2 · parcial 2 de 4: las 2 confirmadas se consumen una sola vez y el resto se libera", async () => {
    const orderId = `${baseId}-partial`, productId = `${orderId}-collar`;
    await seedProduct(productId, { quantityOnHand: 4 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Collar", quantity: 4, unitPrice: 100, subtotal: 400 }]);
    expect(await shelf(productId)).toBe(0);
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      created.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 2 }], false) },
    );
    // 4 físicas − 4 apartadas + 2 liberadas = 2 físicas (las entregadas se
    // fueron con la clienta: jamás vuelven, ni una segunda resta).
    expect([await shelf(productId), committedForProduct([cancelled], STORE, productId)]).toEqual([2, 0]);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.deliveries).toHaveLength(1);
    expect(data?.deliveries?.[0]?.lines).toEqual([{ productId, quantity: 2 }]);
    expect(data?.deliveries?.[0]?.by).toBe(owner.uid);
    expect(data?.deliveries?.[0]?.deliveredAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      discrepancyAcknowledged: false,
      lines: [{ productId, confirmed: 2, recorded: 0, pending: 4 }],
    });
  }, 30000);

  it("escenario 3 · registrada 1 + confirma 2: solo el delta 1 se agrega, sin doble conteo", async () => {
    const orderId = `${baseId}-up`, productId = `${orderId}-aro`;
    await seedProduct(productId, { quantityOnHand: 4 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Aro", quantity: 4, unitPrice: 100, subtotal: 400 }]);
    await registerDeliveryTx({
      orderId,
      storeId: STORE,
      delivery: {
        id: `dev-${orderId}`, orderId, storeId: STORE, deliveredAt: todayInMexico(),
        recordedAt: new Date().toISOString(), by: owner.uid, lines: [{ productId, quantity: 1 }],
      },
    });
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      2, // create (1) + delivery bump (2)
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 2 }], true) },
    );
    // Held before 4, held after (recorded 2) → release 2: 0 + 2 = 2 físicas.
    expect([await shelf(productId), committedForProduct([cancelled], STORE, productId)]).toEqual([2, 0]);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.deliveries).toHaveLength(2); // the recorded 1 + the delta 1 — never a rewrite
    expect(data?.deliveries?.[0]?.lines).toEqual([{ productId, quantity: 1 }]);
    expect(data?.deliveries?.[1]?.lines).toEqual([{ productId, quantity: 1 }]);
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      discrepancyAcknowledged: true,
      lines: [{ productId, confirmed: 2, recorded: 1, pending: 3 }],
    });
  }, 30000);

  it("escenario 4 · confirma menos de lo registrado: la evidencia se conserva, excepción visible, sin reescritura", async () => {
    const orderId = `${baseId}-down`, productId = `${orderId}-dije`;
    await seedProduct(productId, { quantityOnHand: 4 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Dije", quantity: 4, unitPrice: 100, subtotal: 400 }]);
    await registerDeliveryTx({
      orderId,
      storeId: STORE,
      delivery: {
        id: `dev-${orderId}`, orderId, storeId: STORE, deliveredAt: todayInMexico(),
        recordedAt: new Date().toISOString(), by: owner.uid, lines: [{ productId, quantity: 2 }],
      },
    });
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      2,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 1 }], true) },
    );
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    // The recorded evidence of 2 stays intact: NO new event, NO downward rewrite.
    expect(data?.deliveries).toHaveLength(1);
    expect(data?.deliveries?.[0]?.lines).toEqual([{ productId, quantity: 2 }]);
    expect(data?.cancelDeliveryConfirmations?.[0]).toMatchObject({
      discrepancyAcknowledged: true,
      lines: [{ productId, confirmed: 1, recorded: 2, pending: 2 }],
    });
    // The 2 recorded units stay consumed (release = items 4 − recorded 2): the
    // shelf reads 2, NOT 3 — her word never silently rewrites the evidence.
    expect([await shelf(productId), committedForProduct([cancelled], STORE, productId)]).toEqual([2, 0]);
  }, 30000);

  it("escenario 5 · doble envío concurrente: una sola ganadora, guarda de revisión, sin movimientos duplicados", async () => {
    const orderId = `${baseId}-race`, productId = `${orderId}-pulsera`;
    await seedProduct(productId, { quantityOnHand: 6 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Pulsera", quantity: 3, unitPrice: 100, subtotal: 300 }]);
    expect(await shelf(productId)).toBe(3);
    const attempt = (mutationId: string) => saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      created.revision ?? 0,
      mutationId,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 1 }], false) },
    );
    const results = await Promise.allSettled([attempt(`race-a-${orderId}`), attempt(`race-b-${orderId}`)]);
    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    // Confirm 1 of 3: release 2 → 3 + 2 = 5 físicas, ONE delivery event.
    expect(await shelf(productId)).toBe(5);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.deliveries).toHaveLength(1);
    expect(data?.deliveries?.[0]?.lines).toEqual([{ productId, quantity: 1 }]);
    expect(data?.cancelDeliveryConfirmations).toHaveLength(1);
    // The winner's own retry (same mutation id) is a no-op: no second event.
    const winnerOrder = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof saveOrderWithStockTx>>>).value.order;
    await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...winnerOrder, orderStatus: "cancelled" },
      winnerOrder.revision ?? 0,
      `race-a-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 1 }], false) },
    );
    expect(await shelf(productId)).toBe(5);
    expect((await getDoc(doc(owner.db, "orders", orderId))).data()?.deliveries).toHaveLength(1);
  }, 30000);

  it("escenario 6 · identidad por ID de color/talla: los compromisos ajenos no se tocan", async () => {
    const orderId = `${baseId}-sibling`, otherId = `${baseId}-foreign`, productId = `${orderId}-top`;
    await seedProduct(productId, { variants: [
      { id: "var-a", color: "Rojo", quantityOnHand: 5 },
      { id: "var-b", color: "Azul", quantityOnHand: 5 },
    ] });
    const mine = await createOrder(orderId, [
      { lineId: "l1", productId, variantId: "var-a", variantColor: "Rojo", productName: "Top", quantity: 2, unitPrice: 100, subtotal: 200 },
      { lineId: "l2", productId, variantId: "var-b", variantColor: "Azul", productName: "Top", quantity: 1, unitPrice: 100, subtotal: 100 },
    ]);
    const foreign = await createOrder(otherId, [
      { lineId: "l1", productId, variantId: "var-a", variantColor: "Rojo", productName: "Top", quantity: 1, unitPrice: 100, subtotal: 100 },
    ]);
    // Shelves after both reservations: var-a 5−2−1=2, var-b 5−1=4.
    expect((await getDoc(doc(owner.db, "products", productId))).get("variants")).toEqual([
      expect.objectContaining({ id: "var-a", quantityOnHand: 2 }),
      expect.objectContaining({ id: "var-b", quantityOnHand: 4 }),
    ]);
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...mine, orderStatus: "cancelled" },
      mine.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([
        { productId, variantId: "var-a", quantity: 2 },
        { productId, variantId: "var-b", quantity: 0 },
      ], false) },
    );
    // var-a: confirmed 2 consumed (no release); var-b: released 1 → 4 + 1 = 5.
    expect((await getDoc(doc(owner.db, "products", productId))).get("variants")).toEqual([
      expect.objectContaining({ id: "var-a", quantityOnHand: 2 }),
      expect.objectContaining({ id: "var-b", quantityOnHand: 5 }),
    ]);
    // The foreign order's var-a piece stays committed — untouched.
    expect(committedForProduct([cancelled, foreign], STORE, productId)).toBe(1);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.deliveries?.[0]?.lines).toEqual([{ productId, variantId: "var-a", quantity: 2 }]);
    expect(data?.cancelDeliveryConfirmations?.[0]?.lines).toEqual([
      { productId, variantId: "var-a", confirmed: 2, recorded: 0, pending: 2 },
      { productId, variantId: "var-b", confirmed: 0, recorded: 0, pending: 1 },
    ]);
  }, 30000);

  it("escenario 7 · #883: la cancelación con dinero retiene el apartado; el confirmar 0 no cambia el contrato", async () => {
    const orderId = `${baseId}-money`, productId = `${orderId}-collar`;
    await seedProduct(productId, { quantityOnHand: 9 });
    await createOrder(orderId, [{ lineId: "l1", productId, productName: "Collar", quantity: 1, unitPrice: 200, subtotal: 200 }], true);
    await registerOrderPaymentTx({
      id: `abono-${orderId}`, orderId, storeId: STORE, date: todayInMexico(), method: "cash",
      kind: "payment", amount: 100, amountCents: 10000, createdAt: new Date().toISOString(), createdBy: owner.uid,
    });
    const paid = await readOrder(orderId);
    expect(paid.installmentsReservedAt).toBeTruthy();
    // The dialog path (confirm 0) keeps the SAME hold: only the trusted
    // callable releases, exactly as a plain cancel does (no intent at all).
    const { order: cancelled } = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...paid, orderStatus: "cancelled" },
      paid.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([], false) },
    );
    expect(await shelf(productId)).toBe(8); // the save keeps the hold
    expect(committedForProduct([cancelled], STORE, productId)).toBe(1);
    const released = await httpsCallable(functionsInstance(), "refundCancelledOrder")({
      action: "releaseReservation", storeId: STORE, orderId, revision: cancelled.revision,
      confirmed: [{ productId, quantity: 1, before: 8 }],
    });
    expect((released.data as { lines: Array<{ quantity: number; before: number; after: number }> }).lines)
      .toEqual([{ productId, quantity: 1, before: 8, after: 9 }]);
    const after = await readOrder(orderId);
    expect(await shelf(productId)).toBe(9);
    expect(after.paymentsReceivedCents).toBe(10000); // money untouched
    expect(after.cancelDeliveryConfirmations?.[0]).toMatchObject({
      lines: [{ productId, confirmed: 0, recorded: 0, pending: 1 }],
    });
  }, 30000);

  it("rechaza una confirmación mayor a lo salido del anaquel sin escribir nada", async () => {
    const orderId = `${baseId}-over`, productId = `${orderId}-anillo`;
    await seedProduct(productId, { quantityOnHand: 4 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Anillo", quantity: 4, unitPrice: 100, subtotal: 400 }]);
    await expect(saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled" },
      created.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 5 }], false) },
    )).rejects.toThrow(/4/);
    // Nothing changed: stock, status, no evidence.
    expect(await shelf(productId)).toBe(0);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.orderStatus).toBe("asked");
    expect(data?.deliveries).toBeUndefined();
    expect(data?.cancelDeliveryConfirmations).toBeUndefined();
  }, 30000);
});
