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
    // qa-20261217-01 F3: the release is IDEMPOTENT in this lifecycle — a
    // retry after success returns the same witness without moving stock, and
    // a concurrent triple releases exactly once (the shelf never goes past
    // the physically held piece and the witness stays byte-stable).
    const releaseCall = () => httpsCallable(functionsInstance(), "refundCancelledOrder")({
      action: "releaseReservation", storeId: STORE, orderId, revision: cancelled.revision,
      confirmed: [{ productId, quantity: 1, before: 8 }],
    });
    const retried = await releaseCall();
    expect(retried.data).toMatchObject({ reason: "cancelled_pending_in_store", lines: [{ productId, quantity: 1, before: 8, after: 9 }] });
    const triple = await Promise.all([releaseCall(), releaseCall(), releaseCall()]);
    for (const result of triple) {
      expect((result.data as { lines: Array<{ quantity: number; before: number; after: number }> }).lines)
        .toEqual([{ productId, quantity: 1, before: 8, after: 9 }]);
    }
    expect(await shelf(productId)).toBe(9);
    const stable = await readOrder(orderId);
    expect(stable.reservationRelease?.lines).toEqual([{ productId, quantity: 1, before: 8, after: 9 }]);
    expect(stable.paymentsReceivedCents).toBe(10000);
  }, 30000);

  it("escenario 8 · lote multi-pedido sobre un anaquel compartido: orden inverso, intercalado con una venta, exacto por dimensión", async () => {
    // Regresión 18:34Z (#883): varios pedidos comparten la misma dimensión;
    // cada liberación aplica su delta sobre la LECTURA FRESCA y ningún
    // after de un pedido sobrescribe el movimiento de otro. Oráculo a mano:
    // anaquel 10 − 3 (O1) − 2 (O2) − 4 (O3) = 1; cancelar O3 (confirm 1)
    // +3 → 4; venta nueva O4 −2 → 2; cancelar O1 (confirm 0) +3 → 5;
    // cancelar O2 (confirm 2) +0 → 5. Conservación física:
    // 5 en anaquel + 3 entregadas (O3:1, O2:2) + 2 apartadas (O4) = 10.
    const productId = `${baseId}-shared`;
    await seedProduct(productId, { quantityOnHand: 10 });
    const hold = (qty: number) => [{ lineId: "l1", productId, productName: "Anillo", quantity: qty, unitPrice: 100, subtotal: 100 * qty }];
    const o1 = await createOrder(`${baseId}-shared-o1`, hold(3));
    const o2 = await createOrder(`${baseId}-shared-o2`, hold(2));
    const o3 = await createOrder(`${baseId}-shared-o3`, hold(4));
    expect(await shelf(productId)).toBe(1);
    const cancel = (order: Order, confirmQty: number, tag: string) => saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...order, orderStatus: "cancelled" },
      order.revision ?? 0,
      `cancel-${tag}`,
      { cancelDeliveryConfirmation: cancelIntent(
        confirmQty > 0 ? [{ productId, quantity: confirmQty }] : [],
        false,
      ) },
    );
    // 1) El pedido creado al final se cancela primero, confirmando 1 de 4.
    const { order: cancelledO3 } = await cancel(o3, 1, "shared-o3");
    expect(await shelf(productId)).toBe(4);
    expect(committedForProduct([cancelledO3], STORE, productId)).toBe(0);
    expect((await getDoc(doc(owner.db, "orders", `${baseId}-shared-o3`))).data()?.deliveries
      ?.map((event: { lines: Array<{ productId: string; quantity: number }> }) => event.lines[0]))
      .toEqual([{ productId, quantity: 1 }]);
    // 2) Intercalado: una venta ajena aparta 2 piezas ENTRE liberaciones.
    const o4 = await createOrder(`${baseId}-shared-o4`, hold(2));
    expect(await shelf(productId)).toBe(2);
    // 3) El pedido creado primero se cancela de último menos uno, confirm 0.
    await cancel(o1, 0, "shared-o1");
    expect(await shelf(productId)).toBe(5);
    // 4) Confirm total (2 de 2): nada vuelve, todo queda como entregado.
    const { order: cancelledO2 } = await cancel(o2, 2, "shared-o2");
    expect(await shelf(productId)).toBe(5);
    expect(committedForProduct([cancelledO2], STORE, productId)).toBe(0);
    // Conservación física exacta por dimensión: 5 + 3 + 2 = 10.
    expect(await shelf(productId)).toBe(5);
    expect(committedForProduct([o4], STORE, productId)).toBe(2);
    const o3Data = (await getDoc(doc(owner.db, "orders", `${baseId}-shared-o3`))).data();
    const o1Data = (await getDoc(doc(owner.db, "orders", `${baseId}-shared-o1`))).data();
    const o2Data = (await getDoc(doc(owner.db, "orders", `${baseId}-shared-o2`))).data();
    expect(o3Data?.deliveries?.map((l: { lines: Array<{ quantity: number }> }) => l.lines[0].quantity)).toEqual([1]);
    expect(o1Data?.deliveries).toBeUndefined();
    expect(o2Data?.deliveries?.map((l: { lines: Array<{ quantity: number }> }) => l.lines[0].quantity)).toEqual([2]);
    expect(o2Data?.cancelDeliveryConfirmations?.[0]?.lines).toEqual([
      { productId, confirmed: 2, recorded: 0, pending: 2 },
    ]);
  }, 60000);

  it("escenario 9 · lote concurrente sobre el mismo anaquel: suma correcta sobre lectura fresca, sin perder movimientos ajenos", async () => {
    // Dos cancels EN PARALELO sobre la misma dimensión (producto plano y
    // color compartido): cada transacción relee el anaquel fresco y aplica
    // SU delta relativo; el resultado final es la suma exacta, nunca el
    // after sobrescrito de un solo pedido.
    const plainId = `${baseId}-conc-plain`, variantId = `${baseId}-conc-var`;
    await seedProduct(plainId, { quantityOnHand: 10 });
    await seedProduct(variantId, { variants: [{ id: "var-a", color: "Rojo", quantityOnHand: 6 }] });
    const pa = await createOrder(`${baseId}-conc-pa`, [{ lineId: "l1", productId: plainId, productName: "Anillo", quantity: 3, unitPrice: 100, subtotal: 300 }]);
    const pb = await createOrder(`${baseId}-conc-pb`, [{ lineId: "l1", productId: plainId, productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 }]);
    const va = await createOrder(`${baseId}-conc-va`, [{ lineId: "l1", productId: variantId, variantId: "var-a", variantColor: "Rojo", productName: "Top", quantity: 3, unitPrice: 100, subtotal: 300 }]);
    const vb = await createOrder(`${baseId}-conc-vb`, [{ lineId: "l1", productId: variantId, variantId: "var-a", variantColor: "Rojo", productName: "Top", quantity: 2, unitPrice: 100, subtotal: 200 }]);
    // Anaquel fresco tras los cuatro apartados: plano 10−3−2=5, color 6−3−2=1.
    expect(await shelf(plainId)).toBe(5);
    expect((await getDoc(doc(owner.db, "products", variantId))).get("variants"))
      .toEqual([expect.objectContaining({ id: "var-a", quantityOnHand: 1 })]);
    const cancelAny = (order: Order, tag: string) => saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...order, orderStatus: "cancelled" },
      order.revision ?? 0,
      `cancel-${tag}`,
      { cancelDeliveryConfirmation: cancelIntent([], false) },
    );
    const [ra, rb] = await Promise.allSettled([cancelAny(pa, "conc-pa"), cancelAny(pb, "conc-pb")]);
    expect(ra.status).toBe("fulfilled");
    expect(rb.status).toBe("fulfilled");
    // 5 + 3 + 2 = 10: las dos liberaciones se SUMAN sobre lo fresco.
    expect(await shelf(plainId)).toBe(10);
    const [rva, rvb] = await Promise.allSettled([cancelAny(va, "conc-va"), cancelAny(vb, "conc-vb")]);
    expect(rva.status).toBe("fulfilled");
    expect(rvb.status).toBe("fulfilled");
    // 1 + 3 + 2 = 6 en el color exacto: ningún after de un pedido pisó al otro.
    expect((await getDoc(doc(owner.db, "products", variantId))).get("variants"))
      .toEqual([expect.objectContaining({ id: "var-a", quantityOnHand: 6 })]);
    // Cada pedido conserva SU evidencia de confirmación (registramos todo).
    for (const [orderId, pending] of [
      [`${baseId}-conc-pa`, 3], [`${baseId}-conc-pb`, 2],
      [`${baseId}-conc-va`, 3], [`${baseId}-conc-vb`, 2],
    ] as const) {
      const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
      expect(data?.cancelDeliveryConfirmations?.[0]?.lines).toEqual([
        expect.objectContaining({ productId: orderId.endsWith("-va") || orderId.endsWith("-vb") ? variantId : plainId, confirmed: 0, recorded: 0, pending }),
      ]);
    }
  }, 60000);

  it("M2 · editar renglones y cancelar con confirmación de entrega deja el déficit real registrado (#930)", async () => {
    // qa-20261217-01 M2, actualizado por #930: el combo edición+cancelación
    // ya no aborta. La edición a 10 crea déficit real (anaquel −5) y la
    // cancelación CONFIRMA entrega de las 10 piezas: lo entregado no se
    // devuelve al anaquel, así que el −5 queda como «Faltan 5» registrado,
    // con la evidencia de cancelación intacta para su conciliación.
    const orderId = `${baseId}-m2`, productId = `${orderId}-aro`;
    await seedProduct(productId, { quantityOnHand: 5 });
    const created = await createOrder(orderId, [{ lineId: "l1", productId, productName: "Aro", quantity: 4, unitPrice: 100, subtotal: 400 }]);
    expect(await shelf(productId)).toBe(1);
    const result = await saveOrderWithStockTx(
      { ...user, uid: owner.uid } as any,
      { ...created, orderStatus: "cancelled", items: [{ lineId: "l1", productId, productName: "Aro", quantity: 10, unitPrice: 100, subtotal: 1000 }] },
      created.revision ?? 0,
      `cancel-${orderId}`,
      { cancelDeliveryConfirmation: cancelIntent([{ productId, quantity: 10 }], false) },
    );
    expect(result.order.orderStatus).toBe("cancelled");
    expect(await shelf(productId)).toBe(-5);
    const data = (await getDoc(doc(owner.db, "orders", orderId))).data();
    expect(data?.orderStatus).toBe("cancelled");
    expect(data?.deliveries).toBeDefined();
    expect(data?.cancelDeliveryConfirmations?.[0]?.lines).toEqual([
      expect.objectContaining({ productId, confirmed: 10, recorded: 0, pending: 10 }),
    ]);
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
