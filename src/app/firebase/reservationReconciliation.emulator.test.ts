// #883 lado servidor — reconciliación idempotente de liberaciones de reserva
// de pedidos cancelados que la vía client-side (best-effort desde el estado
// local) no completó. Una acción "reconcile" del callable EXISTENTE
// refundCancelledOrder: mismos permisos, la misma matemática canónica
// (collectPendingDimensions/resolveShelfRow) y el MISMO testigo único
// reservationRelease. El `before` se lee fresco dentro de la transacción del
// servidor; una dimensión ambigua se SALTA y se reporta como excepción sin
// tocar existencias. CI corre esta suite contra el emulador (runner
// `functions`: Auth emulado + callable real).
// Diseño: UNA TIENDA POR ESCENARIO. La reconciliación escanea la tienda
// completa en cada llamada, así que compartir una tienda entre escenarios
// cruzaría candidatos de un test con las corridas de otro (causa raíz de los
// fallos de CI 51239422697); con tiendas aisladas cada corrida es exacta.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, initializeFirestore, setDoc, type Firestore } from "firebase/firestore";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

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

const RUN = `recon883-${Date.now()}`;
const p = (n: string) => `${RUN}-${n}`;
const o = (n: string) => `${RUN}-${n}`;
const scenario = (n: string) => `${RUN}-store-${n}`;

const item = (lineId: string, productId: string, quantity = 1) =>
  ({ lineId, productId, productName: "Anillo", quantity, unitPrice: 200, subtotal: 200 * quantity });

const deliveryEvent = (orderId: string, storeId: string, productId: string, quantity = 1) =>
  ({ id: `${orderId}-ent1`, orderId, storeId, date: "2026-12-20", lines: [item(`${orderId}-ent1-l1`, productId, quantity)] });

/** Cancelled money-backed order WITHOUT the release witness — exactly the
 * historical shape the server-side reconciliation exists to complete. */
const candidateOrder = (id: string, storeId: string, items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  ({
    id, storeId, customerId: "c1", items, deposit: 0,
    orderStatus: "cancelled", paymentStatus: "unpaid", revision: 3,
    installmentsReservedAt: "2026-12-15T10:00:00.000Z",
    paymentsReceivedCents: 0,
    createdAt: "2026-12-15T10:00:00.000Z", updatedAt: "2026-12-16T10:00:00.000Z",
    ...extra,
  });

async function emulatedClientApp(name: string): Promise<EmulatedClient> {
  // El emulador de Auth a veces suelta el primer fetch en tandas largas de
  // CI; reintenta el bootstrap antes de fallar (patrón deliveryReconciliation).
  for (let attempt = 1; ; attempt++) {
    try {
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
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

type ReconcileLine = { productId: string; variantId?: string; variantSizeId?: string; quantity: number; before: number; after: number };
type ReconcileResult = {
  action: "reconcile"; storeId: string; scanned: number;
  released: Array<{ orderId: string; lines: ReconcileLine[] }>;
  skipped: Array<{ orderId: string; reason: string }>;
  exceptions: Array<{ orderId: string; reasons: string[] }>;
};

const clientFns = new WeakMap<EmulatedClient, ReturnType<typeof getFunctions>>();
function callReconcile(client: EmulatedClient, storeId: string) {
  let fns = clientFns.get(client);
  if (!fns) {
    fns = getFunctions(client.app, "us-east1");
    const [host, port] = (process.env.FIREBASE_FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
    connectFunctionsEmulator(fns, host, Number(port));
    clientFns.set(client, fns);
  }
  return httpsCallable(fns, "refundCancelledOrder")({ storeId, action: "reconcile" })
    .then((r) => r.data as ReconcileResult);
}

const findReleased = (r: ReconcileResult, orderId: string) => r.released.find((row) => row.orderId === orderId);
const findSkipped = (r: ReconcileResult, orderId: string) => r.skipped.find((row) => row.orderId === orderId);
const findException = (r: ReconcileResult, orderId: string) => r.exceptions.find((row) => row.orderId === orderId);

/** Planos de una tienda-escenario: control plane + consulta de candidatas. */
async function seedScenarioStore(storeId: string) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `adminStores/${storeId}`), { ownerUid: owner.uid, memberUids: [owner.uid, member.uid] });
    await setDoc(doc(db, `stores/${storeId}`), {
      id: storeId, name: `Tienda ${storeId}`, slug: storeId, type: "inventory_tiered",
      createdAt: "", updatedAt: "",
    });
  });
}

async function seedProduct(storeId: string, productId: string, quantityOnHand: number, overrides: Record<string, unknown> = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "products", productId), {
      id: productId, storeId, name: "Anillo de prueba", category: "other", slug: `anillo-${productId}`,
      status: "published", isPublic: true, quantityOnHand,
      cost: 20, prices: { t_retail: 200 }, createdAt: "", updatedAt: "",
      ...overrides,
    });
  });
}

async function seedOrder(orderId: string, storeId: string, items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "orders", orderId), candidateOrder(orderId, storeId, items, extra));
  });
}

async function shelfQuantity(productId: string): Promise<number> {
  const snap = await getDoc(doc(owner.db, "products", productId));
  return snap.data()?.quantityOnHand as number;
}
async function witnessOf(orderId: string) {
  return (await getDoc(doc(owner.db, "orders", orderId))).data()?.reservationRelease ?? null;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(`#883 reconciliación server-side de reservas (${RUN})`, () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    owner = await emulatedClientApp(`${RUN}-owner`);
    member = await emulatedClientApp(`${RUN}-member`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `users/${owner.uid}`), { role: "member" });
      await setDoc(doc(db, `users/${member.uid}`), { role: "member" });
    });
    holder.app = owner.app;
    holder.db = owner.db;
    holder.auth = getAuth(owner.app);
  });

  afterAll(async () => {
    await env?.cleanup();
    await deleteApp(owner?.app).catch(() => undefined);
    await deleteApp(member?.app).catch(() => undefined);
  });

  it("miembro (no dueña) recibe permission-denied", async () => {
    const storeId = scenario("denied");
    await seedScenarioStore(storeId);
    await expect(callReconcile(member, storeId)).rejects.toThrow(/permission-denied|Solo la dueña/);
  });

  it("libera pendientes: sin dinero (delta directo) y con dinero recibido", async () => {
    const storeId = scenario("directo");
    await seedScenarioStore(storeId);
    // 1) cancelado sin dinero (histórico sin testigo) → delta directo.
    // 2) cancelado CON dinero recibido → el dinero ya no bloquea la pieza.
    await seedOrder(o("o1"), storeId, [item("l1", p("p1"), 2)]);
    await seedProduct(storeId, p("p1"), 5);
    await seedOrder(o("o2"), storeId, [item("l1", p("p2"), 1)], { paymentsReceivedCents: 15000 });
    await seedProduct(storeId, p("p2"), 10);

    const result = await callReconcile(owner, storeId);
    expect(result.storeId).toBe(storeId);
    expect(findReleased(result, o("o1"))?.lines).toEqual([{ productId: p("p1"), quantity: 2, before: 5, after: 7 }]);
    expect(findReleased(result, o("o2"))?.lines).toEqual([{ productId: p("p2"), quantity: 1, before: 10, after: 11 }]);
    expect(await shelfQuantity(p("p1"))).toBe(7);
    expect(await shelfQuantity(p("p2"))).toBe(11);
    const witness = await witnessOf(o("o1"));
    expect(witness?.reason).toBe("cancelled_pending_in_store");
    expect(witness?.by).toBe(owner.uid);
    expect(witness?.revision).toBe(3);
    // El testigo vive en el pedido con la revisión incrementada.
    const order = (await getDoc(doc(owner.db, "orders", o("o1")))).data();
    expect(order?.revision).toBe(4);
  });

  it("parcial: 2 pedidas / 1 entregada libera exactamente 1", async () => {
    const storeId = scenario("parcial");
    await seedScenarioStore(storeId);
    await seedProduct(storeId, p("p3"), 3);
    await seedOrder(o("o3"), storeId, [item("l1", p("p3"), 2)], {
      deliveries: [deliveryEvent(o("o3"), storeId, p("p3"), 1)],
    });

    const result = await callReconcile(owner, storeId);
    expect(findReleased(result, o("o3"))?.lines).toEqual([{ productId: p("p3"), quantity: 1, before: 3, after: 4 }]);
    expect(await shelfQuantity(p("p3"))).toBe(4);
  });

  it("entrega completa: skip sin tocar existencias ni escribir testigo", async () => {
    const storeId = scenario("completa");
    await seedScenarioStore(storeId);
    await seedProduct(storeId, p("p4"), 7);
    await seedOrder(o("o4"), storeId, [item("l1", p("p4"), 1)], {
      deliveries: [deliveryEvent(o("o4"), storeId, p("p4"), 1)],
    });

    const result = await callReconcile(owner, storeId);
    expect(findSkipped(result, o("o4"))?.reason).toMatch(/sin piezas pendientes/);
    expect(result.released).toHaveLength(0);
    expect(await shelfQuantity(p("p4"))).toBe(7);
    expect(await witnessOf(o("o4"))).toBeNull();
  });

  it("dimensión ambigua (ficha archivada): excepción sin tocar stock", async () => {
    const storeId = scenario("ambigua");
    await seedScenarioStore(storeId);
    await seedProduct(storeId, p("p5"), 4, { status: "archived" });
    await seedOrder(o("o5"), storeId, [item("l1", p("p5"), 1)]);

    const result = await callReconcile(owner, storeId);
    const exception = findException(result, o("o5"));
    expect(exception?.reasons.join(" ")).toMatch(/archivada/);
    expect(result.released).toHaveLength(0);
    expect(await shelfQuantity(p("p5"))).toBe(4);
    expect(await witnessOf(o("o5"))).toBeNull();
  });

  it("idempotente: segunda corrida no repite liberaciones ni deltas", async () => {
    const storeId = scenario("idem");
    await seedScenarioStore(storeId);
    await seedProduct(storeId, p("p6"), 9);
    await seedOrder(o("o6"), storeId, [item("l1", p("p6"), 2)]);

    const first = await callReconcile(owner, storeId);
    expect(findReleased(first, o("o6"))?.lines).toEqual([{ productId: p("p6"), quantity: 2, before: 9, after: 11 }]);
    expect(await shelfQuantity(p("p6"))).toBe(11);

    const second = await callReconcile(owner, storeId);
    // Con testigo, el pedido ni siquiera es candidato: cero cambios.
    expect(second.scanned).toBe(0);
    expect(second.released).toHaveLength(0);
    expect(second.skipped).toHaveLength(0);
    expect(second.exceptions).toHaveLength(0);
    expect(await shelfQuantity(p("p6"))).toBe(11);
    expect((await getDoc(doc(owner.db, "orders", o("o6")))).data()?.revision).toBe(4);
  });

  it("concurrente: Promise.all libera el pedido UNA sola vez", async () => {
    // Tienda-escenario dedicada: la ÚNICA candidata es o8, así que ambas
    // corridas concurrentes solo pueden disputarse ese pedido.
    const storeId = scenario("conc");
    await seedScenarioStore(storeId);
    await seedProduct(storeId, p("p8"), 6);
    await seedOrder(o("o8"), storeId, [item("l1", p("p8"), 1)]);
    // Confirma que la candidata ya es visible por consulta antes de correr.
    expect((await getDoc(doc(owner.db, "orders", o("o8")))).exists()).toBe(true);

    const [a, b] = await Promise.all([callReconcile(owner, storeId), callReconcile(owner, storeId)]);
    for (const result of [a, b]) {
      expect(result.storeId).toBe(storeId);
    }
    // Invariante válido para cualquier interleaving: si el snapshot de la
    // consulta del perdedor se tomó DESPUÉS de que el ganador confirmó el
    // testigo, legítimamente escanea 0 candidatas. La ganadora de la tx la
    // vio necesariamente.
    expect([a, b].map((r) => r.scanned).reduce((s, n) => s + n, 0)).toBeGreaterThanOrEqual(1);
    const releasedForOrder = [...a.released, ...b.released].filter((row) => row.orderId === o("o8"));
    expect(releasedForOrder).toHaveLength(1);
    expect(releasedForOrder[0].lines).toEqual([{ productId: p("p8"), quantity: 1, before: 6, after: 7 }]);
    // El perdedor, si alcanzó a ver la candidata, la reporta como skip
    // (nunca doble delta); si su consulta ya no la vio, no reporta nada.
    expect([...a.skipped, ...b.skipped].filter((row) => row.orderId === o("o8")).length).toBeLessThanOrEqual(1);
    expect([...a.exceptions, ...b.exceptions]).toHaveLength(0);
    expect(await shelfQuantity(p("p8"))).toBe(7);
    expect(await witnessOf(o("o8"))).not.toBeNull();
    // Una sola mutación de revisión: el testigo quedó con la revisión original
    // (3) y el pedido avanzó exactamente una vez (a 4), sin doble delta.
    const order = (await getDoc(doc(owner.db, "orders", o("o8")))).data();
    expect(order?.revision).toBe(4);
    expect((order?.reservationRelease as { revision?: number } | undefined)?.revision).toBe(3);
  });
});
