// #886 incremento 2 — la corrección vinculada hacia abajo: una
// reconciliación autorizada cierra la discrepancia de una confirmación de
// entrega al cancelar mediante un ajuste financiero trazable. La evidencia
// original NUNCA se reescribe (barrera append-only), el trail
// `deliveryReconciliations` y su acumulador de dinero son SOLO del callable
// de confianza (bloqueo total al SDK cliente en firestore.rules — una
// entrada falsa OCULTARÍA la excepción «Entrega por reconciliar»), firmado
// por la dueña, idempotente por id y con UNA reconciliación por
// confirmación. Reglas + callable, con las sintéticas estilo
// incidents.emulator.test.ts; CI corre esta suite contra el emulador.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, initializeFirestore, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { CancelDeliveryConfirmation, DeliveryReconciliation } from "../../types";

const holder = vi.hoisted(() => ({ db: null as any, app: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ app: holder.app, db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));
import { saveOrderWithStockTx } from "./firestoreData";

let env: RulesTestEnvironment;
type EmulatedClient = { app: FirebaseApp; uid: string; email: string; db: Firestore };
let owner: EmulatedClient;
let member: EmulatedClient;

const STORE = "drc886-store";

const confirmation = (overrides: Record<string, unknown> = {}): CancelDeliveryConfirmation =>
  ({
    id: "drc886-mut-1-cancel-delivery",
    at: "2026-12-20T18:00:00.000Z",
    by: "seed-owner",
    discrepancyAcknowledged: true,
    lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
    ...overrides,
  }) as CancelDeliveryConfirmation;

const reconciliation = (overrides: Record<string, unknown> = {}): DeliveryReconciliation =>
  ({
    id: "drc886-recon-1",
    confirmationId: "drc886-mut-1-cancel-delivery",
    lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
    amountCents: 9500,
    note: "La clienta confirmó recibir solo una de las dos piezas",
    at: "2026-12-21T20:00:00.000Z",
    by: "seed-owner",
    ...overrides,
  }) as DeliveryReconciliation;

const item = (lineId: string, productId: string) =>
  ({ lineId, productId, productName: "Anillo", quantity: 2, unitPrice: 100, subtotal: 200 });

const orderDoc = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, storeId: STORE, customerId: "c1", items: [item("L1", "drc886-p1")], deposit: 0,
     orderStatus: "cancelled", paymentStatus: "unpaid", revision: 2,
     cancelDeliveryConfirmations: [confirmation()],
     createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T12:00:00.000Z", ...extra });

async function emulatedClientApp(name: string): Promise<EmulatedClient> {
  // The auth emulator occasionally drops the very first fetch when many
  // suites share a long CI run; retry the client bootstrap before failing.
  for (let attempt = 1; ; attempt++) {
    try {
      return await emulatedClientAppOnce(name);
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function emulatedClientAppOnce(name: string): Promise<EmulatedClient> {
  const app = initializeApp({
    projectId: "store-os-dev",
    apiKey: "demo-api-key",
    authDomain: "store-os-dev.firebaseapp.com",
  }, name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const email = `${name}-${Date.now()}@example.test`;
  const created = await createUserWithEmailAndPassword(auth, email, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, host, Number(port));
  return { app, uid: created.user.uid, email, db };
}

// Each emulated client carries its own Functions transport so the callable
// actually runs under THAT user's auth token (functionsInstance() is bound
// to the holder app = the owner; the member-denial test needs its own).
const clientFns = new WeakMap<EmulatedClient, ReturnType<typeof getFunctions>>();
function callReconciliation(client: EmulatedClient, params: Record<string, unknown>) {
  let fns = clientFns.get(client);
  if (!fns) {
    fns = getFunctions(client.app, "us-east1");
    const [host, port] = (process.env.FIREBASE_FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
    connectFunctionsEmulator(fns, host, Number(port));
    clientFns.set(client, fns);
  }
  return httpsCallable(fns, "applyOrderDeliveryReconciliation")(params);
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "store-os-dev",
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
  owner = await emulatedClientApp(`drc886-owner-${Date.now()}`);
  member = await emulatedClientApp(`drc886-member-${Date.now()}`);
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `users/${owner.uid}`), { role: "member" });
    await setDoc(doc(db, `users/${member.uid}`), { role: "member" });
    await setDoc(doc(db, `adminStores/${STORE}`), { ownerUid: owner.uid, memberUids: [owner.uid, member.uid] });
    await setDoc(doc(db, "orders/drc886-o1"), orderDoc("drc886-o1"));
    await setDoc(doc(db, "orders/drc886-o2"), orderDoc("drc886-o2", {
      deliveryReconciliations: [reconciliation()],
      deliveryReconciliationAdjustmentCents: 9500,
      // A fresh confirmation still pending reconciliation, for validation
      // tests that must reach the line/dimension guards.
      cancelDeliveryConfirmations: [confirmation(), { ...confirmation(), id: "drc886-mut-2-cancel-delivery" }],
    }));
  });
  holder.app = owner.app;
  holder.db = member.db;
});

afterAll(async () => {
  await env?.cleanup();
  await deleteApp(owner?.app).catch(() => undefined);
  await deleteApp(member?.app).catch(() => undefined);
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("compuerta de deliveryReconciliations en reglas (#886 inc.2)", () => {
  it("denies creating an order that arrives with a fabricated reconciliation trail", async () => {
    await expect(
      setDoc(doc(holder.db, "orders/drc886-forged"), orderDoc("drc886-forged", {
        deliveryReconciliations: [reconciliation()],
      }))
    ).rejects.toThrow(/permission/i);
  });

  it("denies a client append of a reconciliation (only the trusted callable writes)", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/drc886-o1"), { deliveryReconciliations: [reconciliation()] })
    ).rejects.toThrow(/permission/i);
  });

  it("denies moving the Admin-owned money accumulator", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/drc886-o1"), { deliveryReconciliationAdjustmentCents: 9500 })
    ).rejects.toThrow(/permission/i);
  });

  it("denies erasing the trail or the accumulator", async () => {
    await expect(
      updateDoc(doc(holder.db, "orders/drc886-o2"), { deliveryReconciliations: [] })
    ).rejects.toThrow(/permission/i);
    await expect(
      updateDoc(doc(holder.db, "orders/drc886-o2"), { deliveryReconciliationAdjustmentCents: 0 })
    ).rejects.toThrow(/permission/i);
  });

  it("allows an ordinary edit that carries the evidence VERBATIM", async () => {
    await updateDoc(doc(holder.db, "orders/drc886-o2"), { notes: "edición ordinaria" });
    const data = (await getDoc(doc(holder.db, "orders/drc886-o2"))).data();
    expect(data?.deliveryReconciliations).toEqual([JSON.parse(JSON.stringify(reconciliation()))]);
    expect(data?.deliveryReconciliationAdjustmentCents).toBe(9500);
  });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("callable applyOrderDeliveryReconciliation (#886 inc.2)", () => {
  it("the owner reconciles a discrepant confirmation once, idempotently", async () => {
    const result = await callReconciliation(owner, {
      storeId: STORE,
      orderId: "drc886-o1",
      confirmationId: confirmation().id,
      reconciliation: {
        id: "drc886-recon-call-1",
        lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
        amountCents: 9500,
        note: "La clienta confirmó recibir solo una de las dos piezas",
      },
    });
    expect((result.data as { changed: boolean }).changed).toBe(true);
    const data = (await getDoc(doc(owner.db, "orders/drc886-o1"))).data();
    expect(data?.deliveryReconciliations).toHaveLength(1);
    expect(data?.deliveryReconciliations?.[0]).toMatchObject({
      confirmationId: confirmation().id,
      amountCents: 9500,
      by: owner.uid,
      lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
    });
    expect(data?.deliveryReconciliationAdjustmentCents).toBe(9500);
    // The ORIGINAL evidence is untouched.
    expect(data?.cancelDeliveryConfirmations).toHaveLength(1);
    expect(data?.cancelDeliveryConfirmations?.[0]).toEqual(JSON.parse(JSON.stringify(confirmation())));
    // Retry with the same id: acknowledged, nothing appended.
    const retry = await callReconciliation(owner, {
      storeId: STORE,
      orderId: "drc886-o1",
      confirmationId: confirmation().id,
      reconciliation: {
        id: "drc886-recon-call-1",
        lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
        amountCents: 9500,
        note: "La clienta confirmó recibir solo una de las dos piezas",
      },
    });
    expect((retry.data as { changed: boolean }).changed).toBe(false);
    const after = (await getDoc(doc(owner.db, "orders/drc886-o1"))).data();
    expect(after?.deliveryReconciliations).toHaveLength(1);
    expect(after?.deliveryReconciliationAdjustmentCents).toBe(9500);
    // A SECOND reconciliation for the same confirmation is denied.
    await expect(callReconciliation(owner, {
      storeId: STORE,
      orderId: "drc886-o1",
      confirmationId: confirmation().id,
      reconciliation: {
        id: "drc886-recon-call-2",
        lines: [{ productId: "drc886-p1", confirmed: 2, recorded: 2, pending: 0 }],
        amountCents: 0,
        note: "intento duplicado",
      },
    })).rejects.toThrow(/ya tiene una reconciliación/i);
  });

  it("denies a line that references a dimension absent from the confirmation", async () => {
    await expect(callReconciliation(owner, {
      storeId: STORE,
      orderId: "drc886-o2",
      confirmationId: "drc886-mut-2-cancel-delivery",
      reconciliation: {
        id: "drc886-recon-call-3",
        lines: [{ productId: "drc886-pX", confirmed: 1, recorded: 2, pending: 0 }],
        amountCents: 0,
        note: "dimensión ajena",
      },
    })).rejects.toThrow(/dimensión/i);
  });

  it("denies a confirmationId that is not on the order", async () => {
    await expect(callReconciliation(owner, {
      storeId: STORE,
      orderId: "drc886-o2",
      confirmationId: "no-such-confirmation",
      reconciliation: {
        id: "drc886-recon-call-4",
        lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
        amountCents: 0,
        note: "confirmación ajena",
      },
    })).rejects.toThrow(/No se encontró la confirmación/i);
  });

  it("denies a member (only the owner or platform-admin reconciles)", async () => {
    await expect(callReconciliation(member, {
      storeId: STORE,
      orderId: "drc886-o2",
      confirmationId: confirmation().id,
      reconciliation: {
        id: "drc886-recon-call-5",
        lines: [{ productId: "drc886-p1", confirmed: 1, recorded: 2, pending: 0 }],
        amountCents: 0,
        note: "miembro intenta reconciliar",
      },
    })).rejects.toThrow(/dueña/i);
  });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("el guardado legítimo conserva el trail al editar", () => {
  it("saveOrderWithStockTx carries deliveryReconciliations verbatim", async () => {
    const snap = await getDoc(doc(owner.db, "orders/drc886-o2"));
    const saved = await saveOrderWithStockTx(
      { uid: owner.uid } as any,
      { ...(snap.data() as any), id: "drc886-o2", notes: "nota" },
      2,
      `drc886-edit-${Date.now()}`,
    );
    expect(saved.order.deliveryReconciliations).toHaveLength(1);
    expect(saved.order.deliveryReconciliationAdjustmentCents).toBe(9500);
  });
});
