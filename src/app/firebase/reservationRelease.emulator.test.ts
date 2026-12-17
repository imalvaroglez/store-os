import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, initializeFirestore, query, setDoc, where, type Firestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { Order, Product, Store } from "../../types";
import { committedForProduct } from "../../lib/inventory";
import { registerDeliveryTx, registerOrderPaymentTx, saveOrderWithStockTx } from "./firestoreData";
import { functionsInstance } from "./functions";

const holder = vi.hoisted(() => ({ db: null as any, app: null as any, auth: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db, auth: holder.auth }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;
type EmulatedClient = { app: FirebaseApp; uid: string; email: string; db: Firestore };
let owner: EmulatedClient;
let member: EmulatedClient;

const storeId = "release-store";
const store: Store = {
  id: storeId, name: "Tienda liberación", slug: storeId, type: "inventory_tiered",
  createdAt: "", updatedAt: "", defaultTierId: "t_retail",
};

function todayInMexico() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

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

function callRefund(params: Record<string, unknown>) {
  return httpsCallable(functionsInstance(), "refundCancelledOrder")(params);
}

function previewShape(data: unknown): {
  action: string; storeId: string; orderId: string;
  eligible?: boolean; wouldWrite?: boolean; revision?: number | null;
  pending?: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number }>;
  plan?: Array<{ productId: string; variantId?: string; variantSizeId?: string; quantity: number; before: number; after: number }>;
  blockers?: string[];
  alreadyReleased?: boolean;
  reservationRelease?: Order["reservationRelease"];
} {
  return data as never;
}

function releaseLines(plan: ReturnType<typeof previewShape>["plan"]) {
  // Callers assert the expected plan BEFORE handing it to the release; an
  // absent plan degrades to an empty confirmed array that the callable fails
  // closed on (confirmed.length > 0).
  return (plan ?? []).map(({ productId, variantId, variantSizeId, quantity, before }) => ({
    productId, ...(variantId ? { variantId } : {}), ...(variantSizeId ? { variantSizeId } : {}), quantity, before,
  }));
}

/** Seed the published product shelf the release paths run against. */
async function seedProduct(productId: string, quantityOnHand: number, overrides: Partial<Product> = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "products", productId), {
      id: productId, storeId, name: "Pieza de prueba", category: "other", slug: `pieza-${productId}`,
      status: "published", isPublic: true, quantityOnHand, cost: 20, prices: { t_retail: 80 },
      createdAt: "", updatedAt: "", ...overrides,
    } as Product);
  });
}

/** Seed the store planes (control plane + public projection inputs) once. */
async function seedStorePlanes() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "adminStores", storeId), { ownerUid: owner.uid, memberUids: [owner.uid, member.uid] });
    await setDoc(doc(db, "stores", storeId), store);
    await setDoc(doc(db, "slugs", store.slug), { storeId, ownerUid: owner.uid, claimedAt: 0 });
    await setDoc(doc(db, "publicCatalogs", store.slug), { storeId, storeSlug: store.slug, products: [] });
  });
}

/**
 * Full real lifecycle of a money-backed cancellation: the reservation happens
 * at creation, the first confirmed abono stamps `installmentsReservedAt`
 * (money-backed stock is never released by cancellation alone), and the
 * witness-first cancel KEEPS the hold — only the trusted callable releases.
 */
async function seedMoneyCancelledOrder(orderId: string, productId: string, quantity: number) {
  const at = new Date().toISOString();
  const user = { uid: owner.uid, role: "member" } as never;
  const created = await saveOrderWithStockTx(user, {
    id: orderId, storeId, customerId: "c", deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
    createdAt: at, updatedAt: at,
    installments: { count: 2, frequency: "monthly", firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid },
    items: [{ lineId: `line-${orderId}`, productId, productName: "Pieza de prueba", quantity, unitPrice: 200, subtotal: 200 * quantity }],
  }, null, "create");
  const paid = await registerOrderPaymentTx({
    id: `abono-${orderId}`, orderId, storeId, date: todayInMexico(), method: "cash",
    kind: "payment", amount: 100, note: "Primer abono", createdAt: new Date().toISOString(), createdBy: owner.uid,
  } as never);
  expect(paid.order.installmentsReservedAt).toBeTruthy();
  await saveOrderWithStockTx(user, { ...paid.order, orderStatus: "cancelled" }, paid.order.revision!, "cancel");
  // The canonical doc is the truth (the tx return can omit the bumped revision).
  const cancelled = { ...((await getDoc(doc(owner.db, "orders", orderId))).data() ?? {}), id: orderId } as Order;
  return { created, paid, cancelled };
}

/** Seed a cancelled money-backed order document directly (no lifecycle), for
 * fail-closed shapes the real flow cannot produce. */
async function seedRawCancelledOrder(orderId: string, items: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "orders", orderId), {
      storeId, revision: 3, orderStatus: "cancelled", installmentsReservedAt: at, deposit: 0,
      items, paymentsReceivedCents: 0, createdAt: at, updatedAt: at, ...overrides,
    });
  });
}

/** Deep snapshot of every document the release path can touch — the zero-write
 * oracle for the read-only preview (order incl. revision, payments, product
 * shelves, and the collection inventories). */
async function snapshotAll(orderId: string, productId: string) {
  const orderSnap = await getDoc(doc(owner.db, "orders", orderId));
  const payments = await getDocs(collection(owner.db, "orders", orderId, "payments"));
  const productSnap = await getDoc(doc(owner.db, "products", productId));
  const ordersAll = await getDocs(query(collection(owner.db, "orders"), where("storeId", "==", storeId)));
  return {
    order: orderSnap.exists() ? orderSnap.data() : null,
    paymentIds: payments.docs.map((d) => d.id).sort(),
    paymentDocs: payments.docs.map((d) => d.data()),
    product: productSnap.exists() ? productSnap.data() : null,
    orderIds: ordersAll.docs.map((d) => d.id).sort(),
  };
}

/** Independent oracle: available (quantityOnHand) / committed / physical
 * identity físico = disponible + comprometido, with hand-computed literals.
 * `orderIds` lists the orders whose commitments count (the shared-shelf case
 * sums across orders; the single-order walk passes one id). */
async function checkOracle(orderIds: string[], productId: string, available: number, committed: number, physical: number) {
  const orders = [];
  for (const orderId of orderIds) {
    orders.push({ ...((await getDoc(doc(owner.db, "orders", orderId))).data() ?? {}), id: orderId } as Order);
  }
  const onHand = (await getDoc(doc(owner.db, "products", productId))).data()?.quantityOnHand;
  expect([onHand, committedForProduct(orders, storeId, productId)]).toEqual([available, committed]);
  expect(available + committed).toBe(physical);
  return orders;
}

/** Fresh canonical order document as an Order. */
async function freshOrder(orderId: string): Promise<Order> {
  return { ...((await getDoc(doc(owner.db, "orders", orderId))).data() ?? {}), id: orderId } as Order;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#887 liberación de reservas de pedidos cancelados (oráculo de inventario)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    owner = await emulatedClientApp(`release-owner-${Date.now()}`);
    member = await emulatedClientApp(`release-member-${Date.now()}`);
    await seedStorePlanes();
    holder.app = owner.app;
    holder.db = owner.db;
    holder.auth = getAuth(owner.app);
    // Connect the app's shared Functions instance to the configured emulator
    // before any direct callable assertion; this suite never targets cloud.
    functionsInstance();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  // ── D1: the read-only diagnostic (fixes the demonstrated "--dry wrote
  // anyway" failure class) ────────────────────────────────────────────────────

  it("previewReservation no escribe ningún documento, ni siquiera ante reintento", async () => {
    const suffix = Date.now();
    const orderId = `preview-no-write-${suffix}`;
    const productId = `preview-piece-${suffix}`;
    await seedProduct(productId, 7);
    const { cancelled } = await seedMoneyCancelledOrder(orderId, productId, 2);
    const before = await snapshotAll(orderId, productId);

    const first = previewShape((await callRefund({ action: "previewReservation", storeId, orderId })).data);
    const second = previewShape((await callRefund({ action: "previewReservation", storeId, orderId })).data);

    // Zero writes: order doc (incl. revision and no witness), payment
    // subcollection, product shelf and collection inventories all unchanged.
    expect(await snapshotAll(orderId, productId)).toEqual(before);
    // Deterministic: the diagnostic reads fresh state, carries no timestamps.
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      action: "previewReservation", storeId, orderId,
      eligible: true, wouldWrite: true, revision: cancelled.revision,
      pending: [{ productId, quantity: 2 }],
      // Hand-computed oracle: seeded 7, the reservation took 2 → the fresh
      // shelf reads 5 and the release projects 5 + 2 = 7.
      plan: [{ productId, quantity: 2, before: 5, after: 7 }],
    });
  }, 30000);

  it("la vista previa coincide exactamente con los efectos reales de la liberación", async () => {
    const suffix = Date.now();
    const orderId = `preview-matches-${suffix}`;
    const productId = `preview-match-piece-${suffix}`;
    await seedProduct(productId, 7);
    const { cancelled } = await seedMoneyCancelledOrder(orderId, productId, 2);

    const preview = previewShape((await callRefund({ action: "previewReservation", storeId, orderId })).data);
    expect(preview.eligible).toBe(true);
    expect(preview.revision).toBe(cancelled.revision);
    // Hand-computed oracle: seeded 7, reserved 2 → fresh shelf 5, projected 7.
    expect(preview.plan).toEqual([{ productId, quantity: 2, before: 5, after: 7 }]);

    // The preview IS the plan: its lines, handed to release verbatim, produce
    // exactly the projected delta and the witness records them unchanged.
    const result = await callRefund({
      action: "releaseReservation", storeId, orderId,
      revision: preview.revision, confirmed: releaseLines(preview.plan),
    });
    expect(result.data).toMatchObject({ lines: preview.plan });
    expect((await getDoc(doc(owner.db, "products", productId))).data()?.quantityOnHand).toBe(7);
    await checkOracle([orderId], productId, 7, 0, 7);

    // After release the preview reports the witness — release would no-op.
    const after = previewShape((await callRefund({ action: "previewReservation", storeId, orderId })).data);
    expect(after.alreadyReleased).toBe(true);
    expect(after.reservationRelease).toMatchObject({ revision: preview.revision, lines: preview.plan });
  }, 30000);

  it("preview falla cerrado: bloqueos sin escritura, ambigüedad con razón precisa y permiso de dueña", async () => {
    const suffix = Date.now();
    const productId = `preview-blocked-piece-${suffix}`;
    await seedProduct(productId, 5);

    // Known-but-ineligible state: credit entanglement must surface as an
    // explicit blocker (never a plan, never a write).
    const blockedId = `preview-blocked-${suffix}`;
    await seedRawCancelledOrder(blockedId, [{ productId, quantity: 1 }], { creditAppliedCents: 1 });
    const blockedSnapshot = await snapshotAll(blockedId, productId);
    const blocked = previewShape((await callRefund({ action: "previewReservation", storeId, orderId: blockedId })).data);
    expect(blocked).toMatchObject({ eligible: false, wouldWrite: false, revision: 3, pending: [{ productId, quantity: 1 }] });
    expect(blocked.plan).toBeUndefined();
    expect((blocked.blockers ?? []).join(" ")).toMatch(/saldo a favor/);
    // The release itself still refuses, and neither call wrote anything.
    await expect(callRefund({
      action: "releaseReservation", storeId, orderId: blockedId, revision: 3,
      confirmed: [{ productId, quantity: 1, before: 5 }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect(await snapshotAll(blockedId, productId)).toEqual(blockedSnapshot);

    // Known-but-ineligible state: an ACTIVE (not cancelled) money-backed order.
    const activeId = `preview-active-${suffix}`;
    const at = new Date().toISOString();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "orders", activeId), {
        storeId, revision: 2, orderStatus: "confirmed", installmentsReservedAt: at, deposit: 0,
        items: [{ productId, quantity: 1 }], paymentsReceivedCents: 0, createdAt: at, updatedAt: at,
      });
    });
    const active = previewShape((await callRefund({ action: "previewReservation", storeId, orderId: activeId })).data);
    expect(active.eligible).toBe(false);
    expect((active.blockers ?? []).join(" ")).toMatch(/cancelado/);

    // Unknown state: the referenced ficha does not exist — fail closed with
    // the precise reason instead of a best-effort plan.
    const ambiguousId = `preview-ambiguous-${suffix}`;
    await seedRawCancelledOrder(ambiguousId, [{ productId: `missing-${suffix}`, quantity: 1 }]);
    const ambiguousSnapshot = await snapshotAll(ambiguousId, productId);
    await expect(callRefund({ action: "previewReservation", storeId, orderId: ambiguousId }))
      .rejects.toMatchObject({ code: "functions/failed-precondition", message: expect.stringMatching(/previsualizar/) });
    expect(await snapshotAll(ambiguousId, productId)).toEqual(ambiguousSnapshot);

    // Same permission preconditions as the release: a store member cannot preview.
    await signOut(getAuth(owner.app));
    await signInWithEmailAndPassword(getAuth(owner.app), member.email, "password123");
    try {
      await expect(callRefund({ action: "previewReservation", storeId, orderId: blockedId }))
        .rejects.toMatchObject({ code: "functions/permission-denied" });
    } finally {
      await signInWithEmailAndPassword(getAuth(owner.app), owner.email, "password123");
    }
  }, 30000);

  // ── D2: the issue's synthetic oracle as a permanent invariant walk. Every
  // figure below is a hand-computed literal over disponible/comprometido/
  // físico, computed from the business rules — never from the code under
  // test. físico = disponible + comprometido holds at every step because the
  // ordinary tracked-and-vendible case satisfies it.
  it("oráculo del ciclo completo: 10/0/10 → 6/4/10 → 6/2/8 → 8/0/8", async () => {
    const suffix = `walk-${Date.now()}`;
    const orderId = `oracle-${suffix}`;
    const productId = `oracle-piece-${suffix}`;
    await seedProduct(productId, 10);
    const user = { uid: owner.uid, role: "member" } as never;
    const at = new Date().toISOString();

    // 10/0/10 — the seeded shelf, nothing committed.
    await checkOracle([orderId], productId, 10, 0, 10);

    // Reserve 4 at creation (the reservation happens on the order's own save).
    await saveOrderWithStockTx(user, {
      id: orderId, storeId, customerId: "c", deposit: 0, orderStatus: "asked", paymentStatus: "unpaid", schemaVersion: 2,
      createdAt: at, updatedAt: at,
      installments: { count: 2, frequency: "monthly", firstDueDate: todayInMexico(), agreedAt: at, agreedBy: owner.uid },
      items: [{ lineId: `line-${orderId}`, productId, productName: "Pieza de prueba", quantity: 4, unitPrice: 200, subtotal: 800 }],
    }, null, "create");
    await checkOracle([orderId], productId, 6, 4, 10);

    // Money-back the reservation: the first confirmed abono stamps
    // installmentsReservedAt. Money alone NEVER moves these quantities.
    const paid = await registerOrderPaymentTx({
      id: `abono-${orderId}`, orderId, storeId, date: todayInMexico(), method: "cash",
      kind: "payment", amount: 100, note: "Primer abono", createdAt: new Date().toISOString(), createdBy: owner.uid,
    } as never);
    expect(paid.order.installmentsReservedAt).toBeTruthy();
    await checkOracle([orderId], productId, 6, 4, 10);

    // Deliver 2 through the REAL delivery path (append-only evidence). The
    // event never touches stock: físico drops 10 → 8 because the delivered
    // pieces stop being committed (entrega real disminuye físico una vez —
    // through the committed→consumed transition, exactly once).
    await registerDeliveryTx({
      orderId,
      storeId,
      delivery: {
        id: `del-${orderId}`, orderId, storeId, deliveredAt: todayInMexico(),
        recordedAt: new Date().toISOString(), by: owner.uid,
        lines: [{ productId, quantity: 2 }],
      },
    });
    await checkOracle([orderId], productId, 6, 2, 8);

    // Cancel the remaining 2 — witness-first: the money-backed hold survives
    // the cancellation; only the trusted callable releases it.
    const beforeCancel = await freshOrder(orderId);
    await saveOrderWithStockTx(user, { ...beforeCancel, orderStatus: "cancelled" }, beforeCancel.revision!, "cancel");
    await checkOracle([orderId], productId, 6, 2, 8);

    // Preview first (D1), then release via the callable → 8/0/8.
    const preview = previewShape((await callRefund({ action: "previewReservation", storeId, orderId })).data);
    expect(preview.eligible).toBe(true);
    expect(preview.revision).toBe(beforeCancel.revision! + 1); // the delivery bumped it
    expect(preview.plan).toEqual([{ productId, quantity: 2, before: 6, after: 8 }]);
    const result = await callRefund({
      action: "releaseReservation", storeId, orderId,
      revision: preview.revision, confirmed: releaseLines(preview.plan),
    });
    expect(result.data).toMatchObject({ lines: preview.plan });
    await checkOracle([orderId], productId, 8, 0, 8);

    // Retry of the release is a no-op; the walk stays 8/0/8.
    await callRefund({
      action: "releaseReservation", storeId, orderId,
      revision: preview.revision, confirmed: releaseLines(preview.plan),
    });
    await checkOracle([orderId], productId, 8, 0, 8);

    // GAP (documented, NOT invented here): the final step of the issue's
    // oracle — recibir físicamente 1 de las entregadas en estado vendible
    // (9/0/9, and a second reception attempt stays 9/0/9) — has NO code path
    // yet: neither the client nor the functions return a DELIVERED piece to
    // the shelf. Physical return reception belongs to #886 (increment 2) /
    // this #887 gap; this regression must be extended when reception lands,
    // never simulated with a raw stock edit here.
    expect((await getDoc(doc(owner.db, "products", productId))).data()?.quantityOnHand).toBe(8);
  }, 30000);
});
