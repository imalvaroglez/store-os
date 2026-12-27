// #524 — cortes/cobros/anulación end-to-end against the REAL rules + auth +
// functions emulators. The rules deny every client write to pointEntries/
// pointOperations, so these suites drive the trusted callables exactly as
// production would. The happy path is the issue's own worked example.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import { planCortePort } from "../../../functions/src/pointCutMath.mjs";
import { monthlyClose } from "../../lib/monthlyClose";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db }),
  isFirebaseConfigured: () => true,
  FIREBASE_EMULATOR_ENABLED: true,
}));

let env: RulesTestEnvironment;

async function emulatedClientApp(name: string): Promise<{ app: FirebaseApp; uid: string }> {
  const app = initializeApp(
    { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
    name
  );
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099"}`, { disableWarnings: true });
  const created = await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.test`, "password123");
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  const [fsHost, fsPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":");
  connectFirestoreEmulator(db, fsHost, Number(fsPort));
  return { app, uid: created.user.uid };
}

const NOW = "2026-11-21T12:00:00.000Z";
const PT = "pt-store__mostrador";

async function callCut(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, name)(data);
}

async function callCutLegacy(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  if (name !== "registerPointCut" && name !== "withdrawFromPoint") return callCut(app, name, data);

  let entries: Array<{
    id: string; entryDate: string; createdAt?: string; productId: string; variantId?: string;
    quantity: number; consumedQty: number; markedPriceCents: number; unitCostCents?: number;
  } & Record<string, any>> = [];
  let savedOperation: Record<string, any> | undefined;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const firestore = ctx.firestore();
    const snapshot = await firestore.collection("pointEntries").where("pointId", "==", data.pointId).get();
    entries = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() })) as typeof entries;
    const prefix = name === "registerPointCut" ? "corte_" : "reti_";
    const saved = await firestore.collection("pointOperations").doc(`${prefix}${data.intentId}`).get();
    if (saved.exists) savedOperation = saved.data();
  });

  if (name === "registerPointCut") {
    const plan = planCortePort(
      entries,
      Array.isArray(data.lines) ? data.lines : [],
      Array.isArray(data.writeOffs) ? data.writeOffs : [],
      typeof data.commissionRate === "number" ? data.commissionRate : 0,
      typeof data.effectiveDate === "string" ? data.effectiveDate : undefined,
    );
    return callCut(app, name, {
      ...data,
      expectedSaleAllocations: data.expectedSaleAllocations ?? savedOperation?.saleAllocations ?? plan.saleAllocations,
      expectedWriteOffAllocations: data.expectedWriteOffAllocations ?? savedOperation?.writeOffAllocations ?? plan.writeOffAllocations,
    });
  }

  const state = new Map(entries.map((entry) => [entry.id, Math.max(0, entry.quantity - entry.consumedQty)]));
  const allocations: Array<{ entryId: string; quantity: number }> = [];
  const lines = Array.isArray(data.lines) ? data.lines as Array<Record<string, any>> : [];
  for (const line of lines) {
    let need = line.qty;
    for (const entry of [...entries].sort((a, b) => `${a.entryDate}|${a.createdAt ?? ""}|${a.id}`.localeCompare(`${b.entryDate}|${b.createdAt ?? ""}|${b.id}`))) {
      if (need <= 0) break;
      if (entry.productId !== line.productId || (entry.variantId ?? "") !== (line.variantId ?? "")) continue;
      const take = Math.min(state.get(entry.id) ?? 0, need);
      if (take <= 0) continue;
      state.set(entry.id, state.get(entry.id)! - take);
      allocations.push({ entryId: entry.id, quantity: take });
      need -= take;
    }
  }
  return callCut(app, name, {
    ...data,
    expectedAllocations: data.expectedAllocations ?? savedOperation?.entryAllocations ?? allocations,
  });
}

function resData(res: { data: unknown }) {
  return res.data as Record<string, unknown>;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 cortes, cobro y anulación (callables)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`cut-op-${Date.now()}`);
    outsider = await emulatedClientApp(`cut-out-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, "products/p1"), { id: "p1", storeId: "pt-store", name: "Reloj", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "products/p3"), { id: "p3", storeId: "pt-store", name: "Brazalete", variants: [], quantityOnHand: 2, cost: 50 });
      await setDoc(doc(fs, "points/" + PT), {
        id: PT, storeId: "pt-store", name: "Mostrador centro", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      // The issue's example: 10 pieces at $100 (cost $50), single entry.
      await setDoc(doc(fs, "pointEntries/pe-cut-1"), {
        id: "pe-cut-1", storeId: "pt-store", pointId: PT, productId: "p1",
        productName: "Reloj", entryDate: "2026-11-01", quantity: 10, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
      });
    });
    holder.db = env.authenticatedContext("tx-user").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("el ejemplo de la issue: vender 5 de 10 y perder 1 con comisión 20%", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-1", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Pieza perdida en mostrador" }],
    });
    expect(res.data).toMatchObject({
      registered: true,
      corteId: "corte_cut-1",
      totals: {
        grossSaleCents: 50000, commissionCents: 10000, netCents: 40000,
        soldCostCents: 25000, writeOffCostCents: 5000, resultCents: 10000,
        remainingUnits: 4, pendingCostUnits: 0, writeOffPendingUnits: 0,
      },
    });
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // 5 vendidas + 1 baja sobre la misma entrada
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-1"))).data()!;
    expect(op).toMatchObject({ kind: "corte", status: "pendiente_de_cobro", effectiveDate: "2026-11-21", commissionRate: 0.2 });
    expect(op.confirmedBy).toBe(operator.uid);

    const november = monthlyClose({
      storeId: "pt-store", month: { year: 2026, month: 11 }, orders: [], paymentsByOrder: {}, expenses: [],
      pointOperations: [op as any], points: [{ id: PT, name: "Mostrador centro" }],
    });
    // Independent literal-cent oracle over the callable's persisted ledger: the
    // $100 sale, $50 cost and $10 commission + $5 write-off reconcile to $10.
    expect([november.salesCents, november.costCents, november.expensesCents, november.operatingResultCents])
      .toEqual([50000, 25000, 15000, 10000]);
    expect(november.details.sales.reduce((sum, row) => sum + row.amountCents, 0)).toBe(50000);
    expect(november.details.costs.reduce((sum, row) => sum - row.amountCents, 0)).toBe(25000);
    expect(november.details.expenses.reduce((sum, row) => sum - row.amountCents, 0)).toBe(15000);
  });

  it("reintentar el MISMO intento no duplica consumos ni evidencia", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-1", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
      writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Pieza perdida en mostrador" }],
    });
    expect(res.data).toMatchObject({ registered: false, alreadyRegistered: true });
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6);
  });

  it("surtido real, venta, corte y cobro llegan al cierre sin doble conteo (#761)", async () => {
    const stocked = await callCut(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "life-stock", physicalDate: "2026-11-18",
      lines: [{ productId: "p3", qty: 2, markedPriceCents: 10000, unitCostCents: 5000 }],
    });
    expect(stocked.data).toMatchObject({ stocked: true, entryCount: 1, units: 2 });
    const cut = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "life-cut", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p3", markedPriceCents: 10000, soldQty: 1 }],
    });
    expect(resData(cut)).toMatchObject({ registered: true, totals: { grossSaleCents: 10000, commissionCents: 2000, netCents: 8000, soldCostCents: 5000 } });
    await callCut(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_life-cut", intentId: "life-payment",
      method: "cash", date: "2026-11-23",
    });
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_life-cut"))).data()!;
    const cobro = (await getDoc(doc(holder.db, "pointOperations/cobro_life-payment"))).data()!;
    const close = monthlyClose({
      storeId: "pt-store", month: { year: 2026, month: 11 }, orders: [], paymentsByOrder: {}, expenses: [],
      pointOperations: [corte as any, cobro as any], points: [{ id: PT, name: "Mostrador centro" }],
    });
    expect([close.salesCents, close.costCents, close.expensesCents, close.collectionsCents, close.operatingResultCents])
      .toEqual([10000, 5000, 2000, 8000, 3000]);
    expect(close.details.sales).toHaveLength(1);
    expect(close.details.costs).toHaveLength(1);
    expect(close.details.collections).toHaveLength(1);
  });

  it("stock insuficiente se rechaza con la línea y no consume nada", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-2", effectiveDate: "2026-11-21",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }],
    })).rejects.toThrow(/faltan/i);
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // sin cambios
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-2"))).exists()).toBe(false);
  });

  it("cobro: importe completo propuesto, fecha real y medio; el corte queda cobrado e idempotente", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-1",
      method: "cash", date: "2026-12-03",
    });
    expect(res.data).toMatchObject({ registered: true, amountCents: 40000, date: "2026-12-03", method: "cash" });
    const cobro = (await getDoc(doc(holder.db, "pointOperations/cobro_pay-1"))).data()!;
    expect(cobro).toMatchObject({ kind: "cobro", corteId: "corte_cut-1", amountCents: 40000 });
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-1"))).data()!;
    expect(corte.status).toBe("cobrado");

    const retry = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-1",
      method: "cash", date: "2026-12-03",
    });
    expect(retry.data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-1", intentId: "pay-2",
      method: "transfer", date: "2026-12-04",
    })).rejects.toThrow(/ya tiene su cobro/i);
  });

  it.each([
    ["registerPointCut", { intentId: "cut-1", effectiveDate: "2026-11-21", commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }] }],
    ["registerPointCutPayment", { intentId: "pay-1", corteId: "corte_cut-1", method: "cash", date: "2026-12-03" }],
  ])("%s acota los reintentos a la tienda y al punto originales", async (operation, fields) => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/pt-other"), { ownerUid: outsider.uid, memberUids: [outsider.uid] });
      await setDoc(doc(fs, "points/pt-other__mostrador"), {
        id: "pt-other__mostrador", storeId: "pt-other", name: "Otro punto", active: true,
      });
    });
    await expect(callCutLegacy(outsider.app, operation, {
      ...fields, storeId: "pt-other", pointId: "pt-other__mostrador",
    })).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("anular un corte cobrado conserva el recibo, repone la entrada y deja saldo a favor", async () => {
    const storeId = "pt601-annul-paid";
    const pointId = `${storeId}__mostrador`;
    const productId = `${storeId}-product`;
    const entryId = `${storeId}-entry`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${storeId}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, `points/${pointId}`), { id: pointId, storeId, name: "Mostrador", active: true });
      await setDoc(doc(fs, `products/${productId}`), { id: productId, storeId, name: "Reloj", isPublic: false, quantityOnHand: 0 });
      await setDoc(doc(fs, `pointEntries/${entryId}`), {
        id: entryId, storeId, pointId, productId, productName: "Reloj", entryDate: "2026-12-01",
        quantity: 1, consumedQty: 0, markedPriceCents: 10_000, unitCostCents: 5_000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await sellPoint();
    await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId, pointId, corteId: "corte_601_paid_annul_cut", intentId: "601_paid_annul_receipt", method: "cash", date: "2026-12-11",
    });
    const annulled = await callCutLegacy(operator.app, "annulPointCut", {
      storeId, pointId, corteId: "corte_601_paid_annul_cut", intentId: "601_paid_annul", motive: "Error de captura",
    });
    expect(annulled.data).toMatchObject({ registered: true });
    expect((await getDoc(doc(holder.db, `pointOperations/corte_601_paid_annul_cut`))).data()).toMatchObject({ status: "anulado", creditAvailableCents: 8_000 });
    expect((await getDoc(doc(holder.db, `pointOperations/cobro_601_paid_annul_receipt`))).data()).toMatchObject({ amountCents: 8_000 });
    expect((await getDoc(doc(holder.db, `pointEntries/${entryId}`))).data()?.consumedQty).toBe(0);

    async function sellPoint() {
      return callCutLegacy(operator.app, "registerPointCut", {
        storeId, pointId, intentId: "601_paid_annul_cut", effectiveDate: "2026-12-10", commissionRate: 0.2,
        lines: [{ productId, markedPriceCents: 10_000, soldQty: 1 }], writeOffs: [],
      });
    }
  });

  it("rechaza anular un corte marcado cobrado si no hay evidencia de cobro", async () => {
    const storeId = "pt601-paid-without-receipt";
    const pointId = `${storeId}__mostrador`;
    const productId = `${storeId}-product`;
    const entryId = `${storeId}-entry`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${storeId}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, `points/${pointId}`), { id: pointId, storeId, name: "Mostrador", active: true });
      await setDoc(doc(fs, `products/${productId}`), { id: productId, storeId, name: "Reloj", isPublic: false, quantityOnHand: 0 });
      await setDoc(doc(fs, `pointEntries/${entryId}`), {
        id: entryId, storeId, pointId, productId, productName: "Reloj", entryDate: "2026-12-01",
        quantity: 1, consumedQty: 0, markedPriceCents: 10_000, unitCostCents: 5_000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId, pointId, intentId: "601_paid_missing_cut", effectiveDate: "2026-12-10", commissionRate: 0.2,
      lines: [{ productId, markedPriceCents: 10_000, soldQty: 1 }], writeOffs: [],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "pointOperations/corte_601_paid_missing_cut"), { status: "cobrado" });
    });
    const entryBefore = (await getDoc(doc(holder.db, `pointEntries/${entryId}`))).data();

    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId, pointId, corteId: "corte_601_paid_missing_cut", intentId: "601_paid_missing_annul", motive: "Revisión",
    })).rejects.toThrow(/evidencia.*cobro|cobro.*incompleta/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_601_paid_missing_cut"))).data()?.status).toBe("cobrado");
    expect((await getDoc(doc(holder.db, "pointOperations/anul_601_paid_missing_annul"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, `pointEntries/${entryId}`))).data()).toEqual(entryBefore);
  });

  it("rechaza corregir un corte marcado cobrado si no hay evidencia de cobro", async () => {
    const storeId = "pt601-correct-paid-without-receipt";
    const pointId = `${storeId}__mostrador`;
    const productId = `${storeId}-product`;
    const entryId = `${storeId}-entry`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${storeId}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, `points/${pointId}`), { id: pointId, storeId, name: "Mostrador", active: true });
      await setDoc(doc(fs, `products/${productId}`), { id: productId, storeId, name: "Reloj", isPublic: false, quantityOnHand: 0 });
      await setDoc(doc(fs, `pointEntries/${entryId}`), {
        id: entryId, storeId, pointId, productId, productName: "Reloj", entryDate: "2026-12-01",
        quantity: 2, consumedQty: 0, markedPriceCents: 10_000, unitCostCents: 5_000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId, pointId, intentId: "601_correct_paid_missing_cut", effectiveDate: "2026-12-10", commissionRate: 0.2,
      lines: [{ productId, markedPriceCents: 10_000, soldQty: 1 }], writeOffs: [],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "pointOperations/corte_601_correct_paid_missing_cut"), { status: "cobrado" });
    });
    const entryBefore = (await getDoc(doc(holder.db, `pointEntries/${entryId}`))).data();

    await expect(callCutLegacy(operator.app, "correctPointCut", {
      storeId, pointId, corteId: "corte_601_correct_paid_missing_cut", intentId: "601_correct_paid_missing", motive: "Revisión",
      lines: [{ productId, markedPriceCents: 10_000, soldQty: 1 }], writeOffs: [],
    })).rejects.toThrow(/evidencia.*cobro|cobro.*incompleta/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_601_correct_paid_missing_cut"))).data()?.status).toBe("cobrado");
    expect((await getDoc(doc(holder.db, "pointOperations/corte_corr_601_correct_paid_missing"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, `pointEntries/${entryId}`))).data()).toEqual(entryBefore);
  });

  it("anulación del último corte sin cobrar repone las MISMAS entradas", async () => {
    // Un corte fresco sobre lo restante (4 piezas): vender 2.
    const cut = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-3", effectiveDate: "2026-11-25",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }],
    });
    expect(cut.data).toMatchObject({ registered: true });
    let entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(8); // 6 + 2

    const annul = await callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-3", intentId: "annul-2", motive: "Se capturó dos veces",
    });
    expect(annul.data).toMatchObject({ registered: true });
    entry = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!;
    expect(entry.consumedQty).toBe(6); // repuestas exactas
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-3"))).data()!;
    expect(corte.status).toBe("anulado");
    const anul = (await getDoc(doc(holder.db, "pointOperations/anul_annul-2"))).data()!;
    expect(anul).toMatchObject({ kind: "anulacion", corteId: "corte_cut-3", motive: "Se capturó dos veces" });

    // Anular de nuevo (o con movimiento posterior) se rechaza.
    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-3", intentId: "annul-3", motive: "Otra vez",
    })).rejects.toThrow(/anulado/i);
  });

  it("un corte neto CERO queda «sin cobro» (no exige viaje de cobranza)", async () => {
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-zero", effectiveDate: "2026-11-26",
      commissionRate: 1, // comisión del 100% sólo para forzar neto cero en prueba
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    expect(res.data).toMatchObject({ registered: true, totals: { netCents: 0 } });
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-zero"))).data()!;
    expect(op.status).toBe("sin_cobro");
  });

  it("rechaza una línea de venta con cantidad cero sin crear operación ni alterar inventario", async () => {
    const consumedBefore = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty;
    await expect(callCut(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-zero-quantity", effectiveDate: "2026-11-26",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 0 }],
      expectedSaleAllocations: [], expectedWriteOffAllocations: [],
    })).rejects.toThrow(/mayor a cero/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-zero-quantity"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty).toBe(consumedBefore);
  });

  it.each([
    ["precio cero", { markedPriceCents: 0, soldQty: 1 }, /precio marcado/i],
    ["cantidad fraccional", { markedPriceCents: 10000, soldQty: 1.5 }, /entera/i],
  ])("rechaza %s sin crear operación ni alterar inventario", async (_label, line, error) => {
    const consumedBefore = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty;
    const intentId = `cut-invalid-${String(line.markedPriceCents)}-${String(line.soldQty).replace(".", "-")}`;
    await expect(callCut(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId, effectiveDate: "2026-11-26",
      commissionRate: 0.2, lines: [{ productId: "p1", ...line }],
      expectedSaleAllocations: [], expectedWriteOffAllocations: [],
    })).rejects.toThrow(error);

    expect((await getDoc(doc(holder.db, `pointOperations/corte_${intentId}`))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty).toBe(consumedBefore);
  });

  it("rechaza el precio que cambió a cero después de revisar, sin escribir ni consumir", async () => {
    const entryId = "pe-cut-price-changed-to-zero";
    const entryRef = doc(holder.db, `pointEntries/${entryId}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `pointEntries/${entryId}`), {
        id: entryId, storeId: "pt-store", pointId: PT, productId: "p1",
        productName: "Reloj", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), `pointEntries/${entryId}`), { markedPriceCents: 0 });
    });

    await expect(callCut(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-price-changed-to-zero", effectiveDate: "2026-11-26",
      commissionRate: 0.2,
      // The operator reviewed this valid price and exact allocation. Before
      // confirmation the entry's price was corrected to zero.
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId, quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/Cambió el inventario del corte/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-price-changed-to-zero"))).exists()).toBe(false);
    expect((await getDoc(entryRef)).data()!.consumedQty).toBe(0);
  });

  it("una operadora ajena a la tienda no puede registrar cortes", async () => {
    await expect(callCutLegacy(outsider.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-x", effectiveDate: "2026-11-21",
      commissionRate: 0.2, lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow();
  });

  // #601: physical correction is allowed after a close; sealed financial
  // totals stay immutable and the difference is booked later in an open month.
  it("#601 anula un corte de mes sellado, repone existencia y deja ajuste financiero pendiente", async () => {
    const before = (await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty;
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-sealed", effectiveDate: "2026-11-20",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-2026-11"), {
        id: "close-2026-11", storeId: "pt-store", period: "2026-11",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const closeBefore = (await getDoc(doc(holder.db, "closes/close-2026-11"))).data();
    await expect(callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-sealed", intentId: "annul-sealed", motive: "Prueba del guard",
    })).resolves.toMatchObject({ data: { registered: true, financialAdjustmentPending: true } });
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-sealed"))).data()!;
    expect(op.status).toBe("anulado");
    expect((await getDoc(doc(holder.db, "pointOperations/anul_annul-sealed"))).data()).toMatchObject({
      kind: "anulacion", financialAdjustment: { sourcePeriod: "2026-11", status: "pending" },
    });
    expect((await getDoc(doc(holder.db, "pointEntries/pe-cut-1"))).data()!.consumedQty).toBe(before);
    expect((await getDoc(doc(holder.db, "closes/close-2026-11"))).data()).toEqual(closeBefore);
  });


  // M1 (dictamen r2): idempotency runs BEFORE the sealed-month guard — a
  // retry of the SAME intent after the month got sealed returns the
  // idempotent result, not a rejection.
  it("M1: reintentar el MISMO corte tras sellarse su mes responde idempotente, no rechazo", async () => {
    // A fresh OPEN month (2026-11 is sealed by the test above).
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1", effectiveDate: "2027-02-10",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-m1-2027-02"), {
        id: "close-m1-2027-02", storeId: "pt-store", period: "2027-02",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const retry = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1", effectiveDate: "2027-02-10",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    expect(resData(retry)).toMatchObject({ registered: false, alreadyRegistered: true });
  });

  it("#594: un corte anterior a su entrega no consume la entrada futura", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-future-entry", effectiveDate: "2026-10-15",
      commissionRate: 0,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow(/faltan 1/i);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-future-entry"))).exists()).toBe(false);
  });

  it("#614: rechaza las piezas posteriores a la fecha sin consumo parcial ni baja del total actual", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p-date"), { id: "p-date", storeId: "pt-store", name: "Pieza con fecha", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-date-eligible"), {
        id: "pe-date-eligible", storeId: "pt-store", pointId: PT, productId: "p-date", productName: "Pieza con fecha",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 5000,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-date-future"), {
        id: "pe-date-future", storeId: "pt-store", pointId: PT, productId: "p-date", productName: "Pieza con fecha",
        entryDate: "2027-01-05", quantity: 5, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 5000,
        createdAt: NOW, updatedAt: NOW,
      });
    });

    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-614-short-date", effectiveDate: "2026-12-31",
      commissionRate: 0.2, lines: [{ productId: "p-date", markedPriceCents: 10000, soldQty: 4 }],
    })).rejects.toThrow(/faltan 2/i);

    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-614-short-date"))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-date-eligible"))).data()!.consumedQty).toBe(0);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-date-future"))).data()!.consumedQty).toBe(0);
  });

  it("M1: reintentar el MISMO cobro tras sellarse su mes responde idempotente, no rechazo", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "pointEntries/pe-m1-oct"), {
        id: "pe-m1-oct", storeId: "pt-store", pointId: PT, productId: "p-oct",
        productName: "Pieza de octubre", entryDate: "2026-10-01", quantity: 1, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 5000, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: NOW,
      });
      await setDoc(doc(ctx.firestore(), "products/p-oct"), {
        id: "p-oct", storeId: "pt-store", name: "Pieza de octubre", variants: [], quantityOnHand: 0,
      });
    });
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m1b", effectiveDate: "2026-10-15",
      commissionRate: 0,
      lines: [{ productId: "p-oct", markedPriceCents: 10000, soldQty: 1 }],
    });
    // The payment lands while October is still open...
    await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-m1b", intentId: "pay-m1b", date: "2026-10-16", method: "cash",
    });
    // ...then October gets authorized — the retry of the SAME intent must
    // answer idempotently, not with the sealed-month rejection.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-m1-2026-10"), {
        id: "close-m1-2026-10", storeId: "pt-store", period: "2026-10",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const retry = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-m1b", intentId: "pay-m1b", date: "2026-10-16", method: "cash",
    });
    expect(resData(retry)).toMatchObject({ registered: false });
  });

  // M2 (dictamen r2): positive control — a cut FROM a sealed month collected
  // with a payment date in an OPEN month is accepted (the close fixed the
  // month's money; collecting later is the normal flow).
  it("M2: cobro de un corte de mes sellado con fecha en mes ABIERTO se acepta", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "pointEntries/pe-cut-m2"), {
        id: "pe-cut-m2", storeId: "pt-store", pointId: PT, productId: "p1", productName: "Reloj",
        entryDate: "2027-03-01", quantity: 1, consumedQty: 0, markedPriceCents: 10000,
        unitCostCents: 5000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-m2-sealed", effectiveDate: "2027-03-10",
      commissionRate: 0.2, lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/close-m2-2027-03"), {
        id: "close-m2-2027-03", storeId: "pt-store", period: "2027-03",
        status: "authorized", createdAt: NOW, updatedAt: NOW,
      });
    });
    const pay = await callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-m2-sealed", intentId: "pay-sealed-open", date: "2027-04-03", method: "cash",
    });
    expect(resData(pay)).toMatchObject({ registered: true });
    const corte = (await getDoc(doc(holder.db, "pointOperations/corte_cut-m2-sealed"))).data()!;
    expect(corte.status).toBe("cobrado");
  });

  it("registerPointCut con effectiveDate de un mes sellado se rechaza en el servidor", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: PT, intentId: "cut-backdate", effectiveDate: "2026-11-05",
      commissionRate: 0.2,
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }],
    })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-backdate"))).exists()).toBe(false);
  });

  it("registerPointCutPayment con fecha de un mes sellado se rechaza en el servidor", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT, corteId: "corte_cut-sealed", intentId: "pay-sealed",
      date: "2026-11-15", method: "cash",
    })).rejects.toThrow(/mes cerrado|sellado|cerrado/i);
    expect((await getDoc(doc(holder.db, "pointOperations/cobro_pay-sealed"))).exists()).toBe(false);
  });

  // --- #461: tallas del mismo color en el corte. La venta y la baja de una
  // combinación tocan SÓLO sus entradas; la anulación repone exactamente.
  it("#461 el corte vende cada talla por separado y la baja consume su propia talla", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p1"), {
        id: "p1", storeId: "pt-store", name: "Anillo Sol", quantityOnHand: 0,
        variants: [{
          id: "v-dorado", color: "Dorado", quantityOnHand: 0,
          sizes: [
            { id: "s6", size: "6", quantityOnHand: 0 },
            { id: "s5", size: "5", quantityOnHand: 0 },
          ],
        }],
      });
      await setDoc(doc(fs, "points/pt-store__vitrida"), {
        id: "pt-store__vitrida", storeId: "pt-store", name: "Vitrina tallas", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-t6"), {
        id: "pe-t6", storeId: "pt-store", pointId: "pt-store__vitrida", productId: "p1", productName: "Anillo Sol",
        variantId: "v-dorado", variantColor: "Dorado", variantSizeId: "s6", variantSize: "6",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 50000, unitCostCents: 25000,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-t5"), {
        id: "pe-t5", storeId: "pt-store", pointId: "pt-store__vitrida", productId: "p1", productName: "Anillo Sol",
        variantId: "v-dorado", variantColor: "Dorado", variantSizeId: "s5", variantSize: "5",
        entryDate: "2026-11-01", quantity: 4, consumedQty: 0, markedPriceCents: 50000, unitCostCents: 25000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: "pt-store__vitrida", intentId: "cut-size-1", effectiveDate: "2026-12-01",
      commissionRate: 0.2,
      lines: [
        { productId: "p1", variantId: "v-dorado", variantSizeId: "s6", markedPriceCents: 50000, soldQty: 2 },
        { productId: "p1", variantId: "v-dorado", variantSizeId: "s5", markedPriceCents: 50000, soldQty: 1 },
      ],
      writeOffs: [{ productId: "p1", variantId: "v-dorado", variantSizeId: "s5", markedPriceCents: 50000, qty: 1, reason: "Rayada en mostrador" }],
    });
    expect(res.data).toMatchObject({ registered: true });
    const t6 = (await getDoc(doc(holder.db, "pointEntries/pe-t6"))).data()!;
    expect(t6.consumedQty).toBe(2);
    const t5 = (await getDoc(doc(holder.db, "pointEntries/pe-t5"))).data()!;
    expect(t5.consumedQty).toBe(2); // venta 1 + baja 1, SOLO de la talla 5
    const op = (await getDoc(doc(holder.db, "pointOperations/corte_cut-size-1"))).data()!;
    expect(op.lines[0]).toMatchObject({ variantSizeId: "s6", soldQty: 2 });
    // Venta bruta 3 × $500 = $1500; comisión 20% = $300; neto $1200.
    expect(op.totals).toMatchObject({ grossSaleCents: 150000, commissionCents: 30000, netCents: 120000 });
  });

  it("#461 vender más tallas 6 de las que hay se rechaza nombrando la talla, sin consumos", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: "pt-store__vitrida", intentId: "cut-size-2", effectiveDate: "2026-12-02",
      commissionRate: 0.2,
      lines: [{ productId: "p1", variantId: "v-dorado", variantSizeId: "s6", markedPriceCents: 50000, soldQty: 1 }],
    })).rejects.toThrow(/talla 6|faltan/i);
    const t6 = (await getDoc(doc(holder.db, "pointEntries/pe-t6"))).data()!;
    expect(t6.consumedQty).toBe(2); // sin cambios
    const t5 = (await getDoc(doc(holder.db, "pointEntries/pe-t5"))).data()!;
    expect(t5.consumedQty).toBe(2);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-size-2"))).exists()).toBe(false);
  });

  it("#461 una talla borrada del diseño bloquea el corte sin consumir inventario", async () => {
    await expect(callCutLegacy(operator.app, "registerPointCut", {
      storeId: "pt-store", pointId: "pt-store__vitrida", intentId: "cut-size-deleted", effectiveDate: "2026-12-02",
      commissionRate: 0.2,
      lines: [{ productId: "p1", variantId: "v-dorado", variantSizeId: "s7", variantSize: "7", markedPriceCents: 50000, soldQty: 1 }],
    })).rejects.toThrow(/talla 7 ya no existe/i);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-t6"))).data()!.consumedQty).toBe(2);
    expect((await getDoc(doc(holder.db, "pointEntries/pe-t5"))).data()!.consumedQty).toBe(2);
    expect((await getDoc(doc(holder.db, "pointOperations/corte_cut-size-deleted"))).exists()).toBe(false);
  });

  it("#461 la anulación repone las piezas en las entradas de CADA talla", async () => {
    const annul = await callCutLegacy(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: "pt-store__vitrida", corteId: "corte_cut-size-1", intentId: "annul-size-1",
      motive: "Se capturó la talla equivocada",
    });
    expect(annul.data).toMatchObject({ registered: true });
    const t6 = (await getDoc(doc(holder.db, "pointEntries/pe-t6"))).data()!;
    expect(t6.consumedQty).toBe(0);
    const t5 = (await getDoc(doc(holder.db, "pointEntries/pe-t5"))).data()!;
    expect(t5.consumedQty).toBe(0);
  });

  // ── #594: cortes históricos ──────────────────────────────────────────────
  // An unpaid cut of an open month can be reduced or annulled even when later
  // cuts or withdrawals exist: its recorded lots are kept and only the excess
  // goes back. Every case lives in its own store so the sealed months above
  // never leak in.
  describe("#594 cortes históricos", () => {
    const PRICE = 10000;
    const COST = 5000;

    async function seedPoint(
      storeId: string,
      entries: Array<{ id: string; entryDate: string; quantity: number }>
    ) {
      const pointId = `${storeId}__mostrador`;
      const productId = `p_${storeId}`;
      await env.withSecurityRulesDisabled(async (ctx) => {
        const fs = ctx.firestore();
        await setDoc(doc(fs, `adminStores/${storeId}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
        await setDoc(doc(fs, `points/${pointId}`), {
          id: pointId, storeId, name: "Mostrador centro", active: true,
          priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
        });
        // The warehouse side of the product a withdrawal returns pieces to.
        await setDoc(doc(fs, `products/${productId}`), {
          id: productId, storeId, name: "Reloj", category: "other", isPublic: false,
          quantityOnHand: 0, cost: COST / 100, createdAt: NOW, updatedAt: NOW,
        });
        for (const entry of entries) {
          await setDoc(doc(fs, `pointEntries/${entry.id}`), {
            id: entry.id, storeId, pointId, productId, productName: "Reloj", entryDate: entry.entryDate,
            quantity: entry.quantity, consumedQty: 0,
            markedPriceCents: PRICE, unitCostCents: COST, createdAt: NOW, updatedAt: NOW,
          });
        }
      });
      return { storeId, pointId, productId };
    }

    function sell(point: { storeId: string; pointId: string; productId: string }, intentId: string, effectiveDate: string, soldQty: number, commissionRate = 0.2) {
      return callCutLegacy(operator.app, "registerPointCut", {
        storeId: point.storeId, pointId: point.pointId, intentId, effectiveDate, commissionRate,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty }], writeOffs: [],
      });
    }

    it("#601 conserva cobros parciales en sus fechas y solo marca cobrado al completar el neto", async () => {
      const point = await seedPoint("pt601-partial-payment", [{ id: "pe601-partial-payment", entryDate: "2026-12-01", quantity: 2 }]);
      await sell(point, "601_partial_cut", "2026-12-10", 1);
      const first = await callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_partial_cut", intentId: "601_partial_1",
        amountCents: 3_000, method: "cash", date: "2026-12-11",
      });
      expect(resData(first)).toMatchObject({ registered: true, amountCents: 3_000, date: "2026-12-11", method: "cash", remainingDueCents: 5_000 });
      expect(await opOf("corte_601_partial_cut")).toMatchObject({ status: "pendiente_de_cobro" });
      const afterFirst = await pointState(point);
      await expect(callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_partial_cut", intentId: "601_partial_overpay",
        amountCents: 5_001, method: "cash", date: "2026-12-11",
      })).rejects.toMatchObject({ code: "functions/failed-precondition" });
      expect(await pointState(point)).toEqual(afterFirst);

      const retry = await callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_partial_cut", intentId: "601_partial_1",
        amountCents: 3_000, method: "cash", date: "2026-12-11",
      });
      expect(resData(retry)).toMatchObject({ registered: false, alreadyRegistered: true, amountCents: 3_000, remainingDueCents: 5_000 });
      expect(await pointState(point)).toEqual(afterFirst);

      const second = await callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_partial_cut", intentId: "601_partial_2",
        amountCents: 5_000, method: "transfer", date: "2026-12-12",
      });
      expect(resData(second)).toMatchObject({ registered: true, amountCents: 5_000, date: "2026-12-12", method: "transfer", remainingDueCents: 0 });
      expect(await opOf("corte_601_partial_cut")).toMatchObject({ status: "cobrado" });
      expect(await opOf("cobro_601_partial_1")).toMatchObject({ amountCents: 3_000, date: "2026-12-11", method: "cash" });
      expect(await opOf("cobro_601_partial_2")).toMatchObject({ amountCents: 5_000, date: "2026-12-12", method: "transfer" });
      const close = monthlyClose({
        storeId: point.storeId, month: { year: 2026, month: 12 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: [await opOf("corte_601_partial_cut"), await opOf("cobro_601_partial_1"), await opOf("cobro_601_partial_2")] as any,
        points: [{ id: point.pointId, name: "Mostrador centro" }],
      });
      expect(close.collectionsCents).toBe(8_000);
      expect(close.details.collections.map((row) => row.date).sort()).toEqual(["2026-12-11", "2026-12-12"]);
    });

    it("#601 serializa dos cobros parciales concurrentes contra el saldo vigente", async () => {
      const point = await seedPoint("pt601-partial-race", [{ id: "pe601-partial-race", entryDate: "2026-12-01", quantity: 2 }]);
      await sell(point, "601_race_cut", "2026-12-10", 1);
      const payment = (intentId: string) => callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_race_cut", intentId,
        amountCents: 5_000, method: "cash", date: "2026-12-11",
      });
      const results = await Promise.allSettled([payment("601_race_a"), payment("601_race_b")]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const payments = (await pointState(point)).operations.filter((op) => op.kind === "cobro");
      expect(payments).toHaveLength(1);
      expect(payments[0].amountCents).toBe(5_000);
      expect(await opOf("corte_601_race_cut")).toMatchObject({ status: "pendiente_de_cobro", amountReceivedCents: 5_000, remainingDueCents: 3_000 });
    });

    // Devolución Testing 12-dic (F3, criterio #601.11): cobro por el saldo
    // restante y corrección del MISMO corte compiten; ninguna vía puede
    // terminar en "internal" — la que pierde la carrera se reintenta o se
    // rechaza en español, y el estado final concilia exacto en cualquier
    // intercalado: una sola corrección, un recibo de $20 y $80 recibidos
    // contra el nuevo neto de $160.
    it("#601 compite cobro y corrección del mismo corte sin error interno y concilia en cualquier orden", async () => {
      const point = await seedPoint("pt601-race-correct", [{ id: "pe601-race-correct", entryDate: "2026-12-01", quantity: 2 }]);
      await sell(point, "601_racecorr_cut", "2026-12-10", 1);
      await callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_racecorr_cut", intentId: "601_race_first",
        amountCents: 6_000, method: "cash", date: "2026-12-11",
      });
      const [pay, corr] = await Promise.allSettled([
        callCut(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_racecorr_cut", intentId: "601_race_second",
          amountCents: 2_000, method: "cash", date: "2026-12-12",
        }),
        callCut(operator.app, "correctPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_racecorr_cut", intentId: "601_race_fix",
          motive: "Pieza faltante confirmada",
          lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
        }),
      ]);
      const replacement = "corte_corr_601_race_fix";
      if (corr.status !== "fulfilled") throw new Error(`la corrección murió: ${JSON.stringify(corr.reason)}`);
      expect(resData(corr.value)).toMatchObject({ corrected: true, corteId: replacement });
      expect(await opOf("corte_601_racecorr_cut")).toMatchObject({ status: "anulado", replacedByCorteId: replacement });
      expect(await opOf("cobro_601_race_first")).toMatchObject({ amountCents: 6_000, method: "cash" });

      if (pay.status === "fulfilled") {
        // The $20 receipt landed on the original cut before its replacement:
        // the correction carried it forward to the new net.
        expect(resData(pay.value)).toMatchObject({ registered: true, amountCents: 2_000 });
        expect(await opOf(replacement)).toMatchObject({
          status: "pendiente_de_cobro", amountReceivedCents: 8_000, remainingDueCents: 8_000, totals: { netCents: 16_000 },
        });
      } else {
        // The replacement committed first: the $20 capture aimed at the
        // original cut is refused in Spanish (never an internal error) and
        // the same intent completes the identical balance on the replacement.
        expect(pay.reason).toMatchObject({ code: "functions/failed-precondition" });
        const retried = await callCut(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: replacement, intentId: "601_race_second_b",
          amountCents: 2_000, method: "cash", date: "2026-12-12",
        });
        expect(resData(retried)).toMatchObject({ registered: true, amountCents: 2_000 });
        expect(await opOf(replacement)).toMatchObject({
          status: "pendiente_de_cobro", amountReceivedCents: 8_000, remainingDueCents: 8_000, totals: { netCents: 16_000 },
        });
      }

      const state = await pointState(point);
      expect(state.operations.filter((op) => op.kind === "correccion")).toHaveLength(1);
      expect(state.operations.filter((op) => op.kind === "cobro" && op.amountCents === 2_000)).toHaveLength(1);
    });

    it("#601 corrige un corte cobrado conservando su recibo y cobra solo la diferencia", async () => {
      const point = await seedPoint("pt601-paid-correction", [{ id: "pe601-paid-correction", entryDate: "2026-12-01", quantity: 2 }]);
      await sell(point, "601_paid_cut", "2026-12-10", 1);
      await callCutLegacy(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_paid_cut", intentId: "601_paid_receipt",
        method: "cash", date: "2026-12-11",
      });
      const correction = await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_paid_cut", intentId: "601_paid_correction",
        motive: "Precio registrado incorrectamente",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      });
      expect(correction.data).toMatchObject({ corrected: true, corteId: "corte_corr_601_paid_correction" });
      expect(await opOf("corte_601_paid_cut")).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_601_paid_correction" });
      expect(await opOf("cobro_601_paid_receipt")).toMatchObject({ amountCents: 8_000, date: "2026-12-11", method: "cash" });
      expect(await opOf("corte_corr_601_paid_correction")).toMatchObject({ status: "pendiente_de_cobro", amountReceivedCents: 8_000, remainingDueCents: 8_000 });
      const finalPayment = await callCut(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_corr_601_paid_correction", intentId: "601_paid_delta",
        amountCents: 8_000, method: "transfer", date: "2026-12-12",
      });
      expect(resData(finalPayment)).toMatchObject({ registered: true, amountCents: 8_000, remainingDueCents: 0 });
      const close = monthlyClose({
        storeId: point.storeId, month: { year: 2026, month: 12 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: [await opOf("corte_601_paid_cut"), await opOf("corte_corr_601_paid_correction"), await opOf("cobro_601_paid_receipt"), await opOf("cobro_601_paid_delta")] as any,
        points: [{ id: point.pointId, name: "Mostrador centro" }],
      });
      expect(close.collectionsCents).toBe(16_000);
      expect(close.details.collections.map((row) => row.date).sort()).toEqual(["2026-12-11", "2026-12-12"]);
    });

    it("#601 aplica crédito y devuelve un remanente sin inventar caja", async () => {
      const point = await seedPoint("pt601-credit-refund", [{ id: "pe601-credit-refund", entryDate: "2026-12-01", quantity: 3 }]);
      await sell(point, "601_credit_source", "2026-12-10", 1, 0);
      await sell(point, "601_credit_target", "2026-12-10", 1, 0.3);
      await callCutLegacy(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_credit_source", intentId: "601_credit_receipt",
        method: "cash", date: "2026-12-11",
      });
      await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_credit_source", intentId: "601_credit_reprice",
        motive: "Ajuste confirmado de comisión", commissionRate: 0.2,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });
      const source = "corte_corr_601_credit_reprice";
      const target = "corte_601_credit_target";
      const base = { storeId: point.storeId, pointId: point.pointId, date: "2026-12-12" };
      const apply = (intentId: string, amountCents: number, from = source, to = target) => callCut(operator.app, "applyPointCutCredit", {
        ...base, sourceCorteId: from, targetCorteId: to, intentId, amountCents,
      });
      const before = await pointState(point);
      await expect(apply("601_credit_self", 500, source, source)).rejects.toMatchObject({ code: "functions/invalid-argument" });
      await expect(apply("601_credit_exceeds", 2_001)).rejects.toMatchObject({ code: "functions/failed-precondition" });
      await expect(apply("601_due_exceeds", 7_001)).rejects.toMatchObject({ code: "functions/failed-precondition" });
      expect(await pointState(point)).toEqual(before);

      const firstApply = await callCut(operator.app, "applyPointCutCredit", {
        ...base, sourceCorteId: source, targetCorteId: target, intentId: "601_credit_apply", amountCents: 500,
      });
      expect(resData(firstApply)).toMatchObject({ applied: true, amountCents: 500, sourceCreditCents: 1_500, targetDueCents: 6_500 });
      expect(resData(await callCut(operator.app, "applyPointCutCredit", {
        ...base, sourceCorteId: source, targetCorteId: target, intentId: "601_credit_apply", amountCents: 500,
      }))).toMatchObject({ applied: false, alreadyApplied: true, amountCents: 500 });
      const refund = (intentId: string, amountCents: number) => callCut(operator.app, "refundPointCutCredit", {
        ...base, corteId: source, intentId, amountCents, date: base.date, method: "transfer", motive: "Devolución solicitada por Olivia",
      });
      const refunded = await refund("601_credit_refund", 300);
      expect(resData(refunded)).toMatchObject({ registered: true, amountCents: 300, remainingCreditCents: 1_200 });
      expect(resData(await refund("601_credit_refund", 300))).toMatchObject({ registered: false, alreadyRegistered: true });
      expect(await opOf(source)).toMatchObject({ creditAvailableCents: 1_200, amountReceivedCents: 10_000 });
      expect(await opOf(target)).toMatchObject({ creditReceivedCents: 500, remainingDueCents: 6_500, status: "pendiente_de_cobro" });

      const close = monthlyClose({
        storeId: point.storeId, month: { year: 2026, month: 12 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: [await opOf("corte_601_credit_source"), await opOf(source), await opOf(target), await opOf("cobro_601_credit_receipt"), await opOf("aplica_601_credit_apply"), await opOf("devol_601_credit_refund")] as any,
        points: [{ id: point.pointId, name: "Mostrador centro" }],
      });
      expect(close.collectionsCents).toBe(9_700);
      expect(close.collectionsByMedium).toMatchObject({ cashCents: 10_000, transferCents: -300 });
      expect(close.details.collections.find((row) => row.sourceId === "aplica_601_credit_apply")).toBeUndefined();
      expect(close.details.collections.find((row) => row.sourceId === "devol_601_credit_refund")?.amountCents).toBe(-300);

      // Criterio 10: after $5 applied and $3 refunded, those $8 stay settled.
      // Repricing the active cut from $80 to $90 leaves exactly $2 available.
      const repriced = await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: source, intentId: "601_credit_post_reconcile",
        motive: "Corrección posterior a aplicación y devolución", commissionRate: 0.1,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });
      expect(resData(repriced)).toMatchObject({ corrected: true, corteId: "corte_corr_601_credit_post_reconcile" });
      expect(await opOf("corte_corr_601_credit_post_reconcile")).toMatchObject({
        totals: { netCents: 9_000 }, amountReceivedCents: 10_000, creditAvailableCents: 200,
      });

      // A $93 net would leave only $7 against $8 already applied/refunded.
      // Reject before writing; never claw back the confirmed $8.
      const underfundedBefore = await pointState(point);
      await expect(callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_corr_601_credit_post_reconcile", intentId: "601_credit_post_reconcile_underfunded",
        motive: "Caso de saldo insuficiente", commissionRate: 0.07,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      })).rejects.toMatchObject({ code: "functions/failed-precondition" });
      expect(await pointState(point)).toEqual(underfundedBefore);
    });

    it("#601 serializa devoluciones y aplicaciones concurrentes contra el mismo crédito", async () => {
      const point = await seedPoint("pt601-credit-race", [{ id: "pe601-credit-race", entryDate: "2026-12-01", quantity: 4 }]);
      await sell(point, "601_race_source", "2026-12-10", 1, 0);
      await sell(point, "601_race_target_a", "2026-12-10", 1, 0);
      await sell(point, "601_race_target_b", "2026-12-10", 1, 0);
      await callCutLegacy(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_race_source", intentId: "601_race_receipt",
        method: "cash", date: "2026-12-11",
      });
      await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_race_source", intentId: "601_race_reprice",
        motive: "Saldo confirmado", commissionRate: 0.2,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });

      const source = "corte_corr_601_race_reprice";
      const date = "2026-12-12";
      const apply = (intentId: string, target: string, amountCents: number) => callCut(operator.app, "applyPointCutCredit", {
        storeId: point.storeId, pointId: point.pointId, sourceCorteId: source, targetCorteId: target,
        intentId, amountCents, date,
      });
      const refund = callCut(operator.app, "refundPointCutCredit", {
        storeId: point.storeId, pointId: point.pointId, corteId: source, intentId: "601_race_refund",
        amountCents: 1_500, date, method: "transfer", motive: "Devolución parcial confirmada",
      });
      const results = await Promise.allSettled([
        apply("601_race_apply_a", "corte_601_race_target_a", 1_500),
        refund,
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const afterRace = await pointState(point);
      expect(afterRace.operations.filter((operation) => operation.kind === "aplicacion_saldo" || operation.kind === "devolucion")).toHaveLength(1);
      expect(await opOf(source)).toMatchObject({ creditAvailableCents: 500 });

      const competingApplications = await Promise.allSettled([
        apply("601_race_apply_b", "corte_601_race_target_a", 500),
        apply("601_race_apply_c", "corte_601_race_target_b", 500),
      ]);
      expect(competingApplications.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(competingApplications.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(await opOf(source)).toMatchObject({ creditAvailableCents: 0 });
      const completed = await pointState(point);
      expect(completed.operations.filter((operation) => operation.kind === "aplicacion_saldo" || operation.kind === "devolucion")).toHaveLength(2);
    });

    const entryOf = async (id: string) =>
      (await getDoc(doc(holder.db, `pointEntries/${id}`))).data() as { quantity: number; consumedQty: number };
    const opOf = async (id: string) => {
      const snap = await getDoc(doc(holder.db, `pointOperations/${id}`));
      expect(snap.exists(), `pointOperations/${id} must exist`).toBe(true);
      return snap.data()!;
    };
    const opExists = async (id: string) => (await getDoc(doc(holder.db, `pointOperations/${id}`))).exists();
    const leftOf = async (entryId: string) => {
      const entry = await entryOf(entryId);
      return entry.quantity - entry.consumedQty;
    };
    const revisionOf = async (storeId: string, period: string) =>
      (await getDoc(doc(holder.db, `adminStores/${storeId}/pointCloseRevisions/${period}`))).data()?.revision;
    const withAdmin = (path: string, data: Record<string, unknown>) =>
      env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), path), data, { merge: true }));
    /** Everything the point holds, operations and entries, read with the test's
     * admin SDK, to prove that a refusal wrote nothing. */
    async function pointState(point: { storeId: string; pointId: string }) {
      const state: { operations: Array<Record<string, unknown>>; entries: Array<Record<string, unknown>> } = { operations: [], entries: [] };
      await env.withSecurityRulesDisabled(async (ctx) => {
        const read = async (name: string) => {
          const snapshots = await ctx.firestore().collection(name).where("pointId", "==", point.pointId).get();
          return snapshots.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })).sort((a, b) => a.id.localeCompare(b.id));
        };
        state.operations = await read("pointOperations");
        state.entries = await read("pointEntries");
      });
      return state;
    }

    /** The point's real sequence: pieces available before the first cut and
     * after each cut in effective-date order. */
    async function sequence(entryId: string, corteIds: string[]): Promise<number[]> {
      const sold = new Map<string, number>();
      for (const id of corteIds) {
        const corte = await opOf(id);
        const units = (corte.saleAllocations as Array<{ allocations: Array<{ entryId: string; quantity: number }> }>)
          .flatMap((group) => group.allocations)
          .filter((allocation) => allocation.entryId === entryId)
          .reduce((sum, allocation) => sum + allocation.quantity, 0);
        sold.set(corte.effectiveDate, (sold.get(corte.effectiveDate) ?? 0) + units);
      }
      const available = (await entryOf(entryId)).quantity;
      return [...sold.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .reduce((acc, [, units]) => [...acc, acc[acc.length - 1] - units], [available]);
    }

    it("reduce 2 → 1 the first of three cuts: two left, sequence 5 → 4 → 3 → 2, later cuts untouched", async () => {
      const point = await seedPoint("pt594a", [{ id: "pe594a", entryDate: "2026-12-01", quantity: 5 }]);
      for (const [index, soldQty] of [2, 1, 1].entries()) {
        expect(resData(await sell(point, `a${index}`, `2026-12-1${index}`, soldQty))).toMatchObject({ registered: true });
      }
      const [first, second, third] = ["corte_a0", "corte_a1", "corte_a2"];
      // The mistaken history: 5 → 3 → 2 → 1.
      expect(await sequence("pe594a", [first, second, third])).toEqual([5, 3, 2, 1]);
      const laterBefore = await Promise.all([second, third].map(opOf));

      const request = {
        storeId: point.storeId, pointId: point.pointId, corteId: first, intentId: "a_reduce", motive: "Era una pieza, no dos",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", request))).toMatchObject({
        corrected: true, corteId: "corte_corr_a_reduce",
        totals: { grossSaleCents: 10000, commissionCents: 2000, netCents: 8000, soldCostCents: 5000, remainingUnits: 2 },
      });

      expect(await leftOf("pe594a")).toBe(2);
      // Recomposed with the cut as it should have been captured: 5 → 4 → 3 → 2.
      expect(await sequence("pe594a", ["corte_corr_a_reduce", second, third])).toEqual([5, 4, 3, 2]);
      // The replacement keeps ONE of the two pieces the original recorded.
      const replacement = await opOf("corte_corr_a_reduce");
      expect(replacement.saleAllocations).toEqual([{ lineIndex: 0, allocations: [{ entryId: "pe594a", quantity: 1 }] }]);
      expect(replacement).toMatchObject({
        kind: "corte", status: "pendiente_de_cobro", replacesCorteId: first, effectiveDate: "2026-12-10", commissionRate: 0.2,
      });
      expect(await opOf(first)).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_a_reduce" });
      expect(await opOf("corr_a_reduce")).toMatchObject({
        kind: "correccion", corteId: first, newCorteId: "corte_corr_a_reduce", motive: "Era una pieza, no dos", confirmedBy: operator.uid,
      });
      // The other two cuts keep their fields, allocations and amounts.
      expect(await Promise.all([second, third].map(opOf))).toEqual(laterBefore);
      // The correction is a change to the period's point money: its revision moves.
      expect(await revisionOf(point.storeId, "2026-12")).toBe(4);
    });

    it("annul the first of three cuts (separate fixture): three left, later cuts untouched", async () => {
      const point = await seedPoint("pt594b", [{ id: "pe594b", entryDate: "2026-12-01", quantity: 5 }]);
      for (const [index, soldQty] of [2, 1, 1].entries()) {
        expect(resData(await sell(point, `b${index}`, `2026-12-1${index}`, soldQty))).toMatchObject({ registered: true });
      }
      const [first, second, third] = ["corte_b0", "corte_b1", "corte_b2"];
      expect(await leftOf("pe594b")).toBe(1);
      const laterBefore = await Promise.all([second, third].map(opOf));

      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: first, intentId: "b_annul", motive: "Se capturó dos veces",
      }))).toMatchObject({ registered: true });

      expect(await leftOf("pe594b")).toBe(3);
      expect(await sequence("pe594b", [second, third])).toEqual([5, 4, 3]);
      expect(await opOf(first)).toMatchObject({ status: "anulado", annulmentOperationId: "anul_b_annul" });
      expect(await opOf("anul_b_annul")).toMatchObject({
        kind: "anulacion", corteId: first, motive: "Se capturó dos veces", confirmedBy: operator.uid,
      });
      expect(await Promise.all([second, third].map(opOf))).toEqual(laterBefore);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(4);
    });

    it("keeps the original lots and releases only the excess: later cuts and the withdrawal keep their allocations", async () => {
      const point = await seedPoint("pt594c", [
        { id: "pe594c_1", entryDate: "2026-12-01", quantity: 3 },
        { id: "pe594c_2", entryDate: "2026-12-05", quantity: 3 },
        { id: "pe594c_3", entryDate: "2026-12-20", quantity: 4 },
      ]);
      const lots = ["pe594c_1", "pe594c_2", "pe594c_3"];
      const laterIds = ["corte_c1", "corte_c2", "reti_c_withdraw"];
      expect(resData(await sell(point, "c0", "2026-12-10", 4))).toMatchObject({ registered: true }); // lot 1 ×3 + lot 2 ×1
      expect(resData(await sell(point, "c1", "2026-12-15", 1))).toMatchObject({ registered: true }); // lot 2 ×1
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "c_withdraw", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 1 }],
      }))).toMatchObject({ withdrawn: true }); // lot 2 ×1 (FIFO)
      expect(resData(await sell(point, "c2", "2026-12-22", 1))).toMatchObject({ registered: true }); // lot 3 ×1
      expect(await Promise.all(lots.map(leftOf))).toEqual([0, 0, 3]);
      const laterBefore = await Promise.all(laterIds.map(opOf));

      // 4 → 2: lot 1 keeps two of its three pieces; lot 2 and the tail of lot 1 go back.
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_c0", intentId: "c_reduce", motive: "Eran 2, no 4",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      }))).toMatchObject({ corrected: true });
      expect((await opOf("corte_corr_c_reduce")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594c_1", quantity: 2 }] },
      ]);
      // Only the excess (4 − 2 = 2 pieces) went back; lot 3 never took part.
      expect(await Promise.all(lots.map(leftOf))).toEqual([1, 1, 3]);
      expect(await Promise.all(laterIds.map(opOf))).toEqual(laterBefore);

      // Annulling the reduced cut hands its two pieces back; the withdrawal
      // that came after the original keeps every allocation it recorded.
      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_corr_c_reduce", intentId: "c_annul", motive: "No fue venta",
      }))).toMatchObject({ registered: true });
      expect(await Promise.all(lots.map(leftOf))).toEqual([3, 1, 3]);
      expect(await Promise.all(laterIds.map(opOf))).toEqual(laterBefore);
    });

    it("annulling a cut that a later withdrawal closed over: its pieces come back and the withdrawal is untouched", async () => {
      const point = await seedPoint("pt594d", [{ id: "pe594d", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "d0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "d_withdraw", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 3 }],
      }))).toMatchObject({ withdrawn: true });
      expect(await leftOf("pe594d")).toBe(0);
      const withdrawalBefore = await opOf("reti_d_withdraw");

      expect(resData(await callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_d0", intentId: "d_annul", motive: "Se capturó dos veces",
      }))).toMatchObject({ registered: true });

      expect(await leftOf("pe594d")).toBe(2);
      expect(await opOf("reti_d_withdraw")).toEqual(withdrawalBefore);
    });

    it("an old client can grow a cut when the dated entry still backs later movements", async () => {
      const point = await seedPoint("pt594e", [{ id: "pe594e", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "e0", "2026-12-10", 2);
      await sell(point, "e1", "2026-12-12", 1);
      const laterBefore = await opOf("corte_e1");

      expect(resData(await callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_e0", intentId: "e_grow", motive: "Cliente antiguo",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
      }))).toMatchObject({ corrected: true, corteId: "corte_corr_e_grow" });

      expect(await opOf("corte_e0")).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_e_grow" });
      expect(await opOf("corte_e1")).toEqual(laterBefore);
      expect((await opOf("corte_corr_e_grow")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594e", quantity: 4 }] },
      ]);
      expect(await leftOf("pe594e")).toBe(0);
    });

    it("an old client's recapture only uses entries available on the cut's date", async () => {
      const point = await seedPoint("pt594f", [
        { id: "pe594f_1", entryDate: "2026-12-01", quantity: 2 },
        { id: "pe594f_2", entryDate: "2026-12-20", quantity: 5 },
      ]);
      const lots = ["pe594f_1", "pe594f_2"];
      expect(resData(await sell(point, "f0", "2026-12-10", 2))).toMatchObject({ registered: true });

      // Four pieces exist only if the lot delivered AFTER the cut's date counts.
      await expect(callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_f0", intentId: "f_grow", motive: "Cliente antiguo",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
      })).rejects.toThrow(/faltan 2/i);
      expect(await Promise.all(lots.map(leftOf))).toEqual([0, 5]);
      expect(await opExists("corr_f_grow")).toBe(false);

      // Within what the cut's date offers, the recapture lands on that lot alone.
      const later = await seedPoint("pt594g", [
        { id: "pe594g_1", entryDate: "2026-12-01", quantity: 3 },
        { id: "pe594g_2", entryDate: "2026-12-20", quantity: 5 },
      ]);
      await sell(later, "g0", "2026-12-10", 1);
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", {
        storeId: later.storeId, pointId: later.pointId, corteId: "corte_g0", intentId: "g_grow", motive: "Cliente antiguo",
        lines: [{ productId: later.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      }))).toMatchObject({ corrected: true });
      expect((await opOf("corte_corr_g_grow")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594g_1", quantity: 2 }] },
      ]);
      expect(await leftOf("pe594g_2")).toBe(5);
    });

    it("inconsistent evidence blocks every write", async () => {
      const point = await seedPoint("pt594h", [{ id: "pe594h", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "h0", "2026-12-10", 2);
      const original = await opOf("corte_h0");
      const correct = (intentId: string) => callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_h0", intentId, motive: "Revisión",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });
      const annul = (intentId: string) => callCutLegacy(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_h0", intentId, motive: "Revisión",
      });
      const patchCut = (patch: Record<string, unknown>) => withAdmin("pointOperations/corte_h0", patch);

      // A recorded piece points at an entry that is not in the point.
      await patchCut({ saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe594h_missing", quantity: 2 }] }] });
      await expect(correct("h_a")).rejects.toThrow(/No se pudo comprobar la entrada/);
      await expect(annul("h_a")).rejects.toThrow(/No se pudo comprobar la entrada/);
      await patchCut({ saleAllocations: original.saleAllocations });

      // The entry holds less consumption than the cut recorded.
      await withAdmin("pointEntries/pe594h", { consumedQty: 1 });
      await expect(correct("h_b")).rejects.toThrow(/requiere revisión/);
      await expect(annul("h_b")).rejects.toThrow(/requiere revisión/);
      await withAdmin("pointEntries/pe594h", { consumedQty: 2 });

      // The lines and the allocations tell different stories.
      await patchCut({ lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 3 }] });
      await expect(correct("h_c")).rejects.toThrow(/no coincide con las piezas registradas/);
      await expect(annul("h_c")).rejects.toThrow(/no coincide con las piezas registradas/);
      await patchCut({ lines: original.lines });

      // A payment exists although the cut still says pendiente.
      await withAdmin("pointOperations/cobro_h_stray", {
        id: "cobro_h_stray", storeId: point.storeId, pointId: point.pointId, kind: "cobro", corteId: "corte_h0",
        amountCents: 16000, method: "cash", date: "2026-12-11", confirmedBy: "tx-user", confirmedAt: NOW,
      });
      // A valid receipt is now reconciled by a paid-cut annulment into visible
      // available credit while the original collection remains immutable.
      expect(resData(await annul("h_d"))).toMatchObject({ registered: true });
      expect(await opOf("corte_h0")).toMatchObject({ status: "anulado", creditAvailableCents: 16_000 });
      expect(await opOf("cobro_h_stray")).toMatchObject({ amountCents: 16_000 });

      // Earlier malformed evidence is still rejected without writes; this
      // valid receipt is retained and the annulment restores the exact entry.
      expect(await opOf("corte_h0")).toMatchObject({ totals: original.totals, saleAllocations: original.saleAllocations });
      expect(await leftOf("pe594h")).toBe(5);
      for (const id of ["corr_h_a", "anul_h_a", "corr_h_b", "anul_h_b", "corr_h_c", "anul_h_c"]) {
        expect(await opExists(id)).toBe(false);
      }
    });

    it("a payment racing the annulment: the annulment always lands and the pieces reconcile", async () => {
      const point = await seedPoint("pt594i", [{ id: "pe594i", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "i0", "2026-12-10", 2);
      const [paid, annulled] = await Promise.allSettled([
        callCutLegacy(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_i0", intentId: "i_pay", method: "cash", date: "2026-12-11",
        }),
        callCutLegacy(operator.app, "annulPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_i0", intentId: "i_annul", motive: "Carrera",
        }),
      ]);
      // When the payment commits first, the annulment still lands legitimately
      // on a cobrado cut (dueCents === 0) and reconciles the receipt into
      // available credit — the same outcome the stray-payment test above
      // validates. Both fulfilled is a legal interleaving, not a violation.
      // The annulment always lands: it refuses only an already-anulado cut,
      // and a cobrado cut with dueCents === 0 is a legal annulment target.
      if (annulled.status !== "fulfilled") throw new Error(JSON.stringify(annulled.reason));
      expect(resData(annulled.value)).toMatchObject({ registered: true });
      const corte = await opOf("corte_i0");
      expect(corte).toMatchObject({ status: "anulado", annulmentOperationId: "anul_i_annul" });
      expect(await leftOf("pe594i")).toBe(5);
      if (paid.status === "fulfilled") {
        expect(resData(paid.value)).toMatchObject({ registered: true });
        expect(await opOf("cobro_i_pay")).toMatchObject({ amountCents: 16_000 });
      } else {
        expect(await opExists("cobro_i_pay")).toBe(false);
      }
    });

    it("a payment racing the correction: the correction always lands and the pieces reconcile", async () => {
      // A refusal the operator can act on — never an internal error.
      const payRefusal = (reason: unknown) =>
        /failed-precondition|not-found|aborted/.test(String((reason as { code?: unknown })?.code ?? ""));
      const point = await seedPoint("pt594j", [{ id: "pe594j", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "j0", "2026-12-10", 2);
      const [paid, corrected] = await Promise.allSettled([
        callCutLegacy(operator.app, "registerPointCutPayment", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_j0", intentId: "j_pay", method: "cash", date: "2026-12-11",
        }),
        callCutLegacy(operator.app, "correctPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_j0", intentId: "j_reduce", motive: "Carrera",
          lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
        }),
      ]);
      // #601: with server-side contention retries the correction can no
      // longer die as "internal" — it re-reads and lands either way, carrying
      // the receipt forward when the payment committed first.
      expect(corrected.status).toBe("fulfilled");
      if (corrected.status !== "fulfilled") throw new Error(JSON.stringify(corrected.reason));
      expect(resData(corrected.value)).toMatchObject({ corrected: true, corteId: "corte_corr_j_reduce" });
      const corte = await opOf("corte_j0");
      expect(corte).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_j_reduce" });
      const replacement = await opOf("corte_corr_j_reduce");
      if (paid.status === "fulfilled") {
        expect(resData(paid.value)).toMatchObject({ registered: true });
        expect(await opOf("cobro_j_pay")).toMatchObject({ amountCents: 16_000 });
        expect(replacement).toMatchObject({ amountReceivedCents: 16_000, remainingDueCents: 0, status: "cobrado" });
        expect(await leftOf("pe594j")).toBe(4);
      } else {
        expect(payRefusal(paid.reason)).toBe(true);
        expect(await opExists("cobro_j_pay")).toBe(false);
        expect(replacement).toMatchObject({ amountReceivedCents: 0, status: "pendiente_de_cobro" });
        expect(await leftOf("pe594j")).toBe(4);
      }
    });

    it("a withdrawal racing the reduction: both land and the entry reconciles", async () => {
      const point = await seedPoint("pt594k", [{ id: "pe594k", entryDate: "2026-12-01", quantity: 10 }]);
      await sell(point, "k0", "2026-12-10", 3);
      const correct = () => callCutLegacy(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_k0", intentId: "k_reduce", motive: "Carrera",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 2 }], writeOffs: [],
      });
      // #618: under load the emulator can kill the racing transaction —
      // "Transaction is invalid or closed" or a bare INTERNAL [500] —
      // read-then-write contention over the same entry; the production SDK
      // retries with backoff. Retry THAT signature only (up to twice, like
      // the SDK): any business refusal still fails the test, and the
      // business outcome must hold — both land, the entry reconciles.
      const emulatorContention = (reason: unknown) => {
        const code = String((reason as { code?: unknown })?.code ?? "");
        const message = String((reason as { message?: unknown })?.message ?? "");
        return /INTERNAL|invalid or closed/i.test(`${code} ${message}`);
      };
      let [withdrawn, firstCorrection] = await Promise.allSettled([
        callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "k_withdraw", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 4 }],
        }),
        correct(),
      ]);
      expect(withdrawn.status).toBe("fulfilled");
      let corrected = firstCorrection;
      for (let attempt = 0; attempt < 2 && corrected.status === "rejected" && emulatorContention(corrected.reason); attempt++) {
        corrected = await correct().then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );
      }
      if (corrected.status === "rejected") throw corrected.reason;
      if (withdrawn.status === "rejected") {
        // The correction can win before the withdrawal commits. That makes
        // the reviewed FIFO allocation stale; re-review the same capture
        // against the now-current point instead of accepting a hidden replan.
        withdrawn = await callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "k_withdraw", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 4 }],
        }).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );
      }
      if (withdrawn.status === "rejected") throw withdrawn.reason;
      expect(corrected.status).toBe("fulfilled");
      // Whichever landed first: the reduced cut (2) + the withdrawal (4).
      expect((await entryOf("pe594k")).consumedQty).toBe(6);
      expect((await opOf("reti_k_withdraw")).entryAllocations).toEqual([{ entryId: "pe594k", quantity: 4 }]);
      expect((await opOf("corte_corr_k_reduce")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594k", quantity: 2 }] },
      ]);
    });

    it("a withdrawal racing the annulment that frees its pieces: reconciled either way", async () => {
      const point = await seedPoint("pt594l", [{ id: "pe594l", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "l0", "2026-12-10", 3);
      const [withdrawn, annulled] = await Promise.allSettled([
        callCutLegacy(operator.app, "withdrawFromPoint", {
          storeId: point.storeId, pointId: point.pointId, intentId: "l_withdraw", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 4 }],
        }),
        callCutLegacy(operator.app, "annulPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_l0", intentId: "l_annul", motive: "Carrera",
        }),
      ]);
      expect(annulled.status).toBe("fulfilled");
      if (withdrawn.status === "fulfilled") {
        // The annulment landed first: four of the five freed pieces left the point.
        expect(await leftOf("pe594l")).toBe(1);
      } else {
        // The withdrawal saw only the two pieces left of the cut and refused.
        expect(await leftOf("pe594l")).toBe(5);
        expect(await opExists("reti_l_withdraw")).toBe(false);
      }
      expect(await opOf("corte_l0")).toMatchObject({ status: "anulado", annulmentOperationId: "anul_l_annul" });
    });

    it("a retry applies once, never moves the revision twice, and belongs to its store, point and cut", async () => {
      // Fixtures `a` (reduced) and `b` (annulled) from the cases above.
      const reduce = {
        storeId: "pt594a", pointId: "pt594a__mostrador", corteId: "corte_a0", intentId: "a_reduce", motive: "Era una pieza, no dos",
        lines: [{ productId: "p_pt594a", markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };
      expect(resData(await callCutLegacy(operator.app, "correctPointCut", reduce))).toEqual({
        corrected: false, alreadyApplied: true, corteId: "corte_corr_a_reduce",
      });
      expect(await leftOf("pe594a")).toBe(2);
      expect(await revisionOf("pt594a", "2026-12")).toBe(4);

      const annul = { storeId: "pt594b", pointId: "pt594b__mostrador", corteId: "corte_b0", intentId: "b_annul", motive: "Se capturó dos veces" };
      expect(resData(await callCutLegacy(operator.app, "annulPointCut", annul))).toEqual({ registered: false, alreadyRegistered: true });
      expect(await leftOf("pe594b")).toBe(3);
      expect(await revisionOf("pt594b", "2026-12")).toBe(4);

      // The same intention asked from another store, or over another cut, is a
      // different movement: refused, never answered as an already-applied retry.
      for (const [app, payload] of [
        [outsider.app, { ...reduce, storeId: "pt-other", pointId: "pt-other__mostrador" }],
        [operator.app, { ...reduce, corteId: "corte_a1" }],
      ] as const) {
        await expect(callCutLegacy(app, "correctPointCut", payload)).rejects.toMatchObject({ code: "functions/already-exists" });
      }
      for (const [app, payload] of [
        [outsider.app, { ...annul, storeId: "pt-other", pointId: "pt-other__mostrador" }],
        [operator.app, { ...annul, corteId: "corte_b1" }],
      ] as const) {
        await expect(callCutLegacy(app, "annulPointCut", payload)).rejects.toMatchObject({ code: "functions/already-exists" });
      }
      expect(await revisionOf("pt594a", "2026-12")).toBe(4);
      expect(await revisionOf("pt594b", "2026-12")).toBe(4);
    });

    // ── #594 code review: a replacement stands where the ORIGINAL stood ──────
    // The later-movement guard reads a cut's place in the point's sequence. A
    // replacement is confirmed later than the cut it corrects, but its place
    // is still the original's: the root of the replacesCorteId chain, never
    // the time of the correction.
    const recapture = (
      point: { storeId: string; pointId: string; productId: string },
      corteId: string, intentId: string, soldQty: number, motive: string
    ) => callCutLegacy(operator.app, "correctPointCut", {
      storeId: point.storeId, pointId: point.pointId, corteId, intentId, motive,
      lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty }], writeOffs: [],
    });
    const annul = (
      point: { storeId: string; pointId: string; productId: string }, corteId: string, intentId: string
    ) => callCutLegacy(operator.app, "annulPointCut", {
      storeId: point.storeId, pointId: point.pointId, corteId, intentId, motive: "Se capturó dos veces",
    });

    it("a replacement keeps the original's place while growing within historical availability", async () => {
      const point = await seedPoint("pt594m", [{ id: "pe594m", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "m0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "m1", "2026-12-12", 1))).toMatchObject({ registered: true });
      expect(await leftOf("pe594m")).toBe(2);

      // The increase fits the dated entry while preserving the later cut's unit.
      expect(resData(await recapture(point, "corte_m0", "m_direct", 3, "Eran tres"))).toMatchObject({
        corrected: true, corteId: "corte_corr_m_direct",
      });
      expect(await leftOf("pe594m")).toBe(1);
      expect(await opOf("corte_m1")).toMatchObject({ status: "pendiente_de_cobro" });

      // A later replacement can also reduce and grow against remaining stock.
      expect(resData(await recapture(point, "corte_corr_m_direct", "m_reduce", 2, "Era una pieza más"))).toMatchObject({
        corrected: true, corteId: "corte_corr_m_reduce",
      });
      expect(await leftOf("pe594m")).toBe(2);
      expect(await opOf("corte_corr_m_reduce")).toMatchObject({ replacesCorteId: "corte_corr_m_direct" });
      expect(resData(await recapture(point, "corte_corr_m_reduce", "m_grow", 3, "Eran tres"))).toMatchObject({
        corrected: true, corteId: "corte_corr_m_grow",
      });
      expect(await leftOf("pe594m")).toBe(1);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(5);
      expect(await opOf("corte_m1")).toMatchObject({ status: "pendiente_de_cobro" });
    });

    it("preserves the exact historic commission on correction and rejects explicit null atomically", async () => {
      const point = await seedPoint("pt604_rate", [{ id: "pe604_rate", entryDate: "2026-12-01", quantity: 2 }]);
      await withAdmin("pointEntries/pe604_rate", { markedPriceCents: 25, unitCostCents: 0 });
      expect(resData(await callCutLegacy(operator.app, "registerPointCut", {
        storeId: point.storeId, pointId: point.pointId, intentId: "604_rate_origin", effectiveDate: "2026-12-10",
        commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999",
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      }))).toMatchObject({ registered: true });
      await withAdmin("pointOperations/corte_604_rate_origin", { commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999" });

      const before = await pointState(point);
      await expect(callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_604_rate_origin", intentId: "604_rate_null", motive: "Revisar tasa",
        commissionRate: null,
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      })).rejects.toMatchObject({ code: "functions/invalid-argument" });
      expect(await pointState(point)).toEqual(before);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(1);

      expect(resData(await callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_604_rate_origin", intentId: "604_rate_omitted", motive: "Conservar tasa histórica",
        lines: [{ productId: point.productId, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
      }))).toMatchObject({ corrected: true, totals: { grossSaleCents: 25, commissionCents: 14, netCents: 11 } });
      expect(await opOf("corte_corr_604_rate_omitted")).toMatchObject({ commissionRate: 0.58, commissionRateDecimal: "0.57999999999999999" });
    });

    it("a three-deep chain can grow within the original date's availability", async () => {
      const point = await seedPoint("pt594n", [{ id: "pe594n", entryDate: "2026-12-01", quantity: 6 }]);
      expect(resData(await sell(point, "n0", "2026-12-10", 3))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "n1", "2026-12-12", 1))).toMatchObject({ registered: true });
      expect(await leftOf("pe594n")).toBe(2);
      expect(resData(await recapture(point, "corte_n0", "n_r1", 2, "Eran dos"))).toMatchObject({ corrected: true, corteId: "corte_corr_n_r1" });
      expect(resData(await recapture(point, "corte_corr_n_r1", "n_r2", 1, "Era una"))).toMatchObject({ corrected: true, corteId: "corte_corr_n_r2" });
      expect(await leftOf("pe594n")).toBe(4);
      expect(await opOf("corte_corr_n_r1")).toMatchObject({ status: "anulado", replacesCorteId: "corte_n0" });
      expect(await opOf("corte_corr_n_r2")).toMatchObject({ status: "pendiente_de_cobro", replacesCorteId: "corte_corr_n_r1" });
      // Four historical units plus the later cut fit the six-unit entry.
      expect(resData(await recapture(point, "corte_corr_n_r2", "n_grow", 4, "Eran cuatro"))).toMatchObject({
        corrected: true, corteId: "corte_corr_n_grow",
      });
      expect(await leftOf("pe594n")).toBe(1);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(5);
      expect(await opOf("corte_n1")).toMatchObject({ status: "pendiente_de_cobro" });
    });

    it("the chain's own steps are not later movements: with nothing after the original, a replacement still grows", async () => {
      const point = await seedPoint("pt594o", [{ id: "pe594o", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "o0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await recapture(point, "corte_o0", "o_r1", 1, "Era una pieza"))).toMatchObject({ corrected: true });
      // The motive was wrong: a second correction leaves the capture as it is.
      expect(resData(await recapture(point, "corte_corr_o_r1", "o_r2", 1, "La otra se regresó al almacén"))).toMatchObject({
        corrected: true, corteId: "corte_corr_o_r2",
      });
      expect(await leftOf("pe594o")).toBe(4);

      // No movement came after the original: the replacement can still take more.
      expect(resData(await recapture(point, "corte_corr_o_r2", "o_grow", 4, "Sí eran cuatro"))).toMatchObject({
        corrected: true, corteId: "corte_corr_o_grow",
        totals: { grossSaleCents: 40000, commissionCents: 8000, netCents: 32000 },
      });
      expect((await opOf("corte_corr_o_grow")).saleAllocations).toEqual([
        { lineIndex: 0, allocations: [{ entryId: "pe594o", quantity: 4 }] },
      ]);
      expect(await leftOf("pe594o")).toBe(1);
    });

    // ── #594 code review: the entries must still back every OTHER live movement ──
    // Restoring a cut hands pieces back. When an entry's counter does not
    // match what the point's movements hold, those pieces may be backing
    // another cut or withdrawal: the release is refused before any write.
    const PIECES_HELD_BY_OTHERS = {
      code: "functions/failed-precondition",
      message: expect.stringMatching(/no se realizó.*revisión de soporte/i),
    };

    it("releasing pieces another cut still holds is refused: counter, cut and evidence stay as they are", async () => {
      const point = await seedPoint("pt594p", [{ id: "pe594p", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "p0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "p1", "2026-12-11", 1))).toMatchObject({ registered: true });
      expect((await entryOf("pe594p")).consumedQty).toBe(3);
      // The counter drifts (only the test's admin SDK can corrupt it): one
      // consumed piece is no longer counted although both cuts still hold three.
      await withAdmin("pointEntries/pe594p", { consumedQty: 2 });
      const before = await pointState(point);

      await expect(annul(point, "corte_p0", "p_annul")).rejects.toMatchObject(PIECES_HELD_BY_OTHERS);
      await expect(recapture(point, "corte_p0", "p_fix", 1, "Era una pieza")).rejects.toMatchObject(PIECES_HELD_BY_OTHERS);

      // Nothing moved: the counter still says two, the first cut still waits
      // for its cobro and no anulación exists.
      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe594p")).consumedQty).toBe(2);
      expect(await opOf("corte_p0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);
    });

    it("releasing pieces a withdrawal still holds is refused the same way", async () => {
      const point = await seedPoint("pt594q", [{ id: "pe594q", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "q0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await callCutLegacy(operator.app, "withdrawFromPoint", {
        storeId: point.storeId, pointId: point.pointId, intentId: "q_w", physicalDate: "2026-12-10", lines: [{ productId: point.productId, qty: 1 }],
      }))).toMatchObject({ withdrawn: true });
      expect((await entryOf("pe594q")).consumedQty).toBe(3);
      expect((await opOf("reti_q_w")).entryAllocations).toEqual([{ entryId: "pe594q", quantity: 1 }]);
      await withAdmin("pointEntries/pe594q", { consumedQty: 2 });
      const before = await pointState(point);

      await expect(annul(point, "corte_q0", "q_annul")).rejects.toMatchObject(PIECES_HELD_BY_OTHERS);

      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe594q")).consumedQty).toBe(2);
      expect(await opOf("corte_q0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await opExists("anul_q_annul")).toBe(false);
    });

    it("consistent control: voiding the first cut is accepted and leaves the other cut's piece consumed", async () => {
      const point = await seedPoint("pt594r", [{ id: "pe594r", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "r0", "2026-12-10", 2))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "r1", "2026-12-11", 1))).toMatchObject({ registered: true });
      // What the movements hold: three consumed pieces.
      await withAdmin("pointEntries/pe594r", { consumedQty: 3 });

      expect(resData(await annul(point, "corte_r0", "r_annul"))).toMatchObject({ registered: true });
      expect((await entryOf("pe594r")).consumedQty).toBe(1);
      expect(await opOf("corte_r0")).toMatchObject({ status: "anulado", annulmentOperationId: "anul_r_annul" });
      expect(await opOf("anul_r_annul")).toMatchObject({ kind: "anulacion", corteId: "corte_r0" });
      expect((await opOf("corte_r1")).status).toBe("pendiente_de_cobro");
    });

    it("consumption without an allocation record never refuses a release (a lower bound, not an exact match)", async () => {
      const point = await seedPoint("pt594s", [{ id: "pe594s", entryDate: "2026-12-01", quantity: 5 }]);
      expect(resData(await sell(point, "s0", "2026-12-10", 2))).toMatchObject({ registered: true });
      // A cut recorded before allocations existed: it holds a piece that no
      // evidence can trace back to its entry.
      await withAdmin("pointOperations/corte_s_legacy", {
        id: "corte_s_legacy", storeId: point.storeId, pointId: point.pointId, kind: "corte",
        status: "pendiente_de_cobro", effectiveDate: "2026-12-11", commissionRate: 0.2,
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }],
        confirmedBy: "tx-user", confirmedAt: "2026-12-11T12:00:00.000Z",
      });
      await withAdmin("pointEntries/pe594s", { consumedQty: 3 });

      expect(resData(await annul(point, "corte_s0", "s_annul"))).toMatchObject({ registered: true });
      expect((await entryOf("pe594s")).consumedQty).toBe(1);
    });
    it("#619: inconsistent consumed count refuses annulment with support guidance and no writes", async () => {
      const point = await seedPoint("pt619a", [{ id: "pe619a", entryDate: "2026-12-01", quantity: 10 }]);
      expect(resData(await sell(point, "619a0", "2026-12-10", 4))).toMatchObject({ registered: true });
      expect(resData(await sell(point, "619a1", "2026-12-11", 3))).toMatchObject({ registered: true });
      expect((await entryOf("pe619a")).consumedQty).toBe(7);

      // Synthetic discrepancy: both cuts still allocate seven pieces, but the
      // stored counter says six. The operator must not be asked to repair it.
      await withAdmin("pointEntries/pe619a", { consumedQty: 6 });
      const before = await pointState(point);

      await expect(annul(point, "corte_619a0", "619a_annul")).rejects.toMatchObject({
        code: "functions/failed-precondition",
        message: expect.stringMatching(/No se realizó.*revisión de soporte/i),
      });

      expect(await pointState(point)).toEqual(before);
      expect((await entryOf("pe619a")).consumedQty).toBe(6);
      expect(await opOf("corte_619a0")).toMatchObject({ status: "pendiente_de_cobro" });
      expect(await opExists("anul_619a_annul")).toBe(false);
    });

    it("#601: correcting a cut from an authorized month records the financial delta as pending", async () => {
      const point = await seedPoint("pt619-closed", [{ id: "pe619-closed", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_closed_cut", "2026-12-10", 2);
      const close = { id: "close-619-2026-12", storeId: point.storeId, period: "2026-12", status: "authorized", netProfitCents: 12_000, createdAt: NOW, updatedAt: NOW };
      await withAdmin("closes/close-619-2026-12", close);

      const correction = await callCut(operator.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_closed_cut", intentId: "619_closed_correct", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      });

      expect(correction.data).toMatchObject({ corrected: true, financialAdjustmentPending: true, adjustmentId: "corr_619_closed_correct" });
      expect(await getDoc(doc(holder.db, "closes/close-619-2026-12")).then((snapshot) => snapshot.data())).toEqual(close);
      expect(await opOf("corte_619_closed_cut")).toMatchObject({ status: "anulado", replacedByCorteId: "corte_corr_619_closed_correct" });
      expect(await opOf("corte_corr_619_closed_correct")).toMatchObject({ status: "pendiente_de_cobro", remainingDueCents: 8_000 });
      expect(await opOf("corr_619_closed_correct")).toMatchObject({
        kind: "correccion", corteId: "corte_619_closed_cut", newCorteId: "corte_corr_619_closed_correct",
        financialAdjustment: {
          sourcePeriod: "2026-12", status: "pending", fromCorteId: "corte_619_closed_cut", toCorteId: "corte_corr_619_closed_correct",
          delta: { grossSaleCents: -10_000, soldCostCents: -5_000, commissionCents: -2_000, writeOffCostCents: 0, complete: true },
        },
      });
      expect(await leftOf("pe619-closed")).toBe(4);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);

      const beforeApply = await pointState(point);
      const pendingClose = monthlyClose({
        storeId: point.storeId, month: { year: 2027, month: 1 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: beforeApply.operations as any, points: [{ id: point.pointId, name: "Mostrador" }],
      });
      expect(pendingClose.coverage.pendingPointAdjustments).toEqual([
        { correctionId: "corr_619_closed_correct", sourcePeriod: "2026-12", pointId: point.pointId },
      ]);
      // #968: complete es cómputo confiable — el ajuste pendiente es un
      // aviso consultable (closeAuthorization), no rebaja la confianza.
      expect(pendingClose.coverage.complete).toBe(true);
      const applied = await callCut(operator.app, "applyPendingPointCutAdjustment", {
        storeId: point.storeId, pointId: point.pointId, sourceOperationId: "corr_619_closed_correct", intentId: "619_closed_apply", date: "2027-01-05",
      });
      expect(applied.data).toMatchObject({ applied: true, adjustmentId: "ajuste_financiero_619_closed_apply", date: "2027-01-05" });
      expect(resData(await callCut(operator.app, "applyPendingPointCutAdjustment", {
        storeId: point.storeId, pointId: point.pointId, sourceOperationId: "corr_619_closed_correct", intentId: "619_closed_apply", date: "2027-01-05",
      }))).toMatchObject({ applied: false, alreadyApplied: true, adjustmentId: "ajuste_financiero_619_closed_apply" });
      expect(await opOf("corr_619_closed_correct")).toMatchObject({
        financialAdjustment: { status: "applied", appliedDate: "2027-01-05", operationId: "ajuste_financiero_619_closed_apply" },
      });
      expect(await opOf("ajuste_financiero_619_closed_apply")).toMatchObject({
        kind: "ajuste_financiero", sourceOperationId: "corr_619_closed_correct", date: "2027-01-05", sourcePeriod: "2026-12",
        delta: { grossSaleCents: -10_000, soldCostCents: -5_000, commissionCents: -2_000, writeOffCostCents: 0, complete: true },
      });
      expect(await leftOf("pe619-closed")).toBe(4);
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);
      expect(await revisionOf(point.storeId, "2027-01")).toBe(1);
      const appliedState = await pointState(point);
      const january = monthlyClose({
        storeId: point.storeId, month: { year: 2027, month: 1 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: appliedState.operations as any, points: [{ id: point.pointId, name: "Mostrador" }],
      });
      expect(january.salesCents).toBe(-10_000);
      expect(january.costCents).toBe(-5_000);
      expect(january.expensesCents).toBe(-2_000);
      expect(january.operatingResultCents).toBe(-3_000);
      expect(january.details.sales).toHaveLength(1);
      expect(january.details.costs).toHaveLength(1);
      expect(january.details.expenses).toHaveLength(1);
      expect(appliedState.entries).toEqual(beforeApply.entries);
    });

    it("#601: annulment in an authorized month restores stock and applies its financial delta later", async () => {
      const point = await seedPoint("pt601-closed-annul", [{ id: "pe601-closed-annul", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "601_closed_annul_cut", "2026-12-10", 2);
      await callCutLegacy(operator.app, "registerPointCutPayment", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_closed_annul_cut", intentId: "601_closed_annul_receipt",
        method: "cash", date: "2026-12-11",
      });
      const close = { id: "close-601-annul-2026-12", storeId: point.storeId, period: "2026-12", status: "authorized", netProfitCents: 6_000, createdAt: NOW, updatedAt: NOW };
      await withAdmin("closes/close-601-annul-2026-12", close);

      const annulled = await callCut(operator.app, "annulPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_601_closed_annul_cut", intentId: "601_closed_annul", motive: "Corte duplicado",
      });
      expect(annulled.data).toMatchObject({ registered: true, financialAdjustmentPending: true, adjustmentId: "anul_601_closed_annul" });
      expect(await opOf("corte_601_closed_annul_cut")).toMatchObject({ status: "anulado", creditAvailableCents: 16_000 });
      expect(await opOf("anul_601_closed_annul")).toMatchObject({
        kind: "anulacion", financialAdjustment: {
          sourcePeriod: "2026-12", status: "pending", fromCorteId: "corte_601_closed_annul_cut",
          delta: { grossSaleCents: -20_000, soldCostCents: -10_000, commissionCents: -4_000, writeOffCostCents: 0, complete: true },
        },
      });
      expect(await leftOf("pe601-closed-annul")).toBe(5);
      expect(await getDoc(doc(holder.db, "closes/close-601-annul-2026-12")).then((snapshot) => snapshot.data())).toEqual(close);

      const beforeApply = await pointState(point);
      const applied = await callCut(operator.app, "applyPendingPointCutAdjustment", {
        storeId: point.storeId, pointId: point.pointId, sourceOperationId: "anul_601_closed_annul", intentId: "601_closed_annul_apply", date: "2027-01-06",
      });
      expect(applied.data).toMatchObject({ applied: true, adjustmentId: "ajuste_financiero_601_closed_annul_apply" });
      expect(resData(await callCut(operator.app, "applyPendingPointCutAdjustment", {
        storeId: point.storeId, pointId: point.pointId, sourceOperationId: "anul_601_closed_annul", intentId: "601_closed_annul_apply", date: "2027-01-06",
      }))).toMatchObject({ applied: false, alreadyApplied: true, adjustmentId: "ajuste_financiero_601_closed_annul_apply" });
      expect(await opOf("ajuste_financiero_601_closed_annul_apply")).toMatchObject({
        kind: "ajuste_financiero", sourceOperationId: "anul_601_closed_annul", date: "2027-01-06",
        delta: { grossSaleCents: -20_000, soldCostCents: -10_000, commissionCents: -4_000, writeOffCostCents: 0, complete: true },
      });
      const stateAfterApply = await pointState(point);
      const january = monthlyClose({
        storeId: point.storeId, month: { year: 2027, month: 1 }, orders: [], paymentsByOrder: {}, expenses: [],
        pointOperations: stateAfterApply.operations as any, points: [{ id: point.pointId, name: "Mostrador" }],
      });
      expect(january.salesCents).toBe(-20_000);
      expect(january.costCents).toBe(-10_000);
      expect(january.expensesCents).toBe(-4_000);
      expect(january.operatingResultCents).toBe(-6_000);
      expect(january.collectionsCents).toBe(0);
      expect(stateAfterApply.entries).toEqual(beforeApply.entries);
    });

    it("#619: a fresh intent from a non-member cannot target another store", async () => {
      const point = await seedPoint("pt619-private", [{ id: "pe619-private", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_private_cut", "2026-12-10", 2);
      const before = await pointState(point);

      await expect(callCut(outsider.app, "correctPointCut", {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_private_cut", intentId: "619_fresh_cross_store", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      })).rejects.toMatchObject({ code: "functions/permission-denied" });

      expect(await pointState(point)).toEqual(before);
      expect(await opExists("corte_corr_619_fresh_cross_store")).toBe(false);
    });

    it("#619: concurrent duplicate correction sends apply once", async () => {
      const point = await seedPoint("pt619-double", [{ id: "pe619-double", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_double_cut", "2026-12-10", 2);
      const request = {
        storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_double_cut", intentId: "619_double_correct", motive: "Ajuste",
        lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 1 }], writeOffs: [],
      };

      const results = await Promise.all([callCut(operator.app, "correctPointCut", request), callCut(operator.app, "correctPointCut", request)]);

      expect(results.map((result) => resData(result).corrected).sort()).toEqual([false, true]);
      expect(results.filter((result) => resData(result).alreadyApplied === true)).toHaveLength(1);
      expect(await opExists("corte_corr_619_double_correct")).toBe(true);
      expect(await entryOf("pe619-double")).toMatchObject({ quantity: 5, consumedQty: 1 });
      expect(await revisionOf(point.storeId, "2026-12")).toBe(2);
    });

    it("#619: concurrent correction and sale never consume more than the entry quantity", async () => {
      const point = await seedPoint("pt619-race", [{ id: "pe619-race", entryDate: "2026-12-01", quantity: 5 }]);
      await sell(point, "619_race_source", "2026-12-10", 2);
      const before = await pointState(point);

      const [correction, sale] = await Promise.allSettled([
        callCut(operator.app, "correctPointCut", {
          storeId: point.storeId, pointId: point.pointId, corteId: "corte_619_race_source", intentId: "619_race_correct", motive: "Ajuste",
          lines: [{ productId: point.productId, markedPriceCents: PRICE, soldQty: 4 }], writeOffs: [],
        }),
        sell(point, "619_race_concurrent_sale", "2026-12-11", 2),
      ]);

      expect([correction.status, sale.status].filter((status) => status === "fulfilled")).toHaveLength(1);
      expect(await entryOf("pe619-race")).toMatchObject({ quantity: 5 });
      const entry = await entryOf("pe619-race");
      expect(entry.consumedQty).toBeLessThanOrEqual(entry.quantity);
      expect(await pointState(point)).not.toEqual(before);
      if (correction.status === "rejected") expect(await opExists("corte_corr_619_race_correct")).toBe(false);
      if (sale.status === "rejected") expect(await opExists("corte_619_race_concurrent_sale")).toBe(false);
    });


  });
});

// #617 — the idempotent answer must match store, point AND payload: a
// repeated intent carrying a DIFFERENT load is refused, never answered as
// "already applied" (which would silently bless a different movement).

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#617 la repetición de una intención comprueba la carga", () => {
  let env2: RulesTestEnvironment;
  let operator: { app: FirebaseApp; uid: string };
  const PT2 = "pt-store__seis17";
  const NOW2 = "2026-12-01T12:00:00.000Z";

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`idem-op-${Date.now()}`);
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user617"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user617", memberUids: ["tx-user617", operator.uid] });
      await setDoc(doc(fs, "products/p1"), { id: "p1", storeId: "pt-store", name: "Reloj", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "points/" + PT2), {
        id: PT2, storeId: "pt-store", name: "Mostrador 617", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW2, updatedAt: NOW2,
      });
      await setDoc(doc(fs, "pointEntries/pe-617"), {
        id: "pe-617", storeId: "pt-store", pointId: PT2, productId: "p1", productName: "Reloj",
        entryDate: "2026-11-01", quantity: 10, consumedQty: 0, markedPriceCents: 10000,
        unitCostCents: 5000, createdAt: NOW2, updatedAt: NOW2,
      });
    });
  });
  afterAll(async () => { await env2?.cleanup(); });

  const cut = (intentId: string, soldQty: number) => callCut(operator.app, "registerPointCut", {
    storeId: "pt-store", pointId: PT2, intentId, effectiveDate: "2026-12-05", commissionRate: 0.2,
    lines: [{ productId: "p1", markedPriceCents: 10000, soldQty }],
    expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-617", quantity: soldQty }] }],
    expectedWriteOffAllocations: [],
  });

  it("cobro: la misma carga responde idempotente; otra carga con el mismo intento se rechaza", async () => {
    await cut("cut-617-pay", 5);
    const pay = (method: string, date: string) => callCut(operator.app, "registerPointCutPayment", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-pay", intentId: "pay-617", method, date,
    });
    expect((await pay("cash", "2026-12-06")).data).toMatchObject({ registered: true });
    expect((await pay("cash", "2026-12-06")).data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(pay("transfer", "2026-12-07")).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("anulación: el mismo motivo responde idempotente; otro motivo con el mismo intento se rechaza", async () => {
    await cut("cut-617-ann", 2);
    const annul = (motive: string) => callCut(operator.app, "annulPointCut", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-ann", intentId: "ann-617", motive,
    });
    expect((await annul("Me equivoqué")).data).toMatchObject({ registered: true });
    expect((await annul("Me equivoqué")).data).toMatchObject({ registered: false, alreadyRegistered: true });
    await expect(annul("Otro motivo")).rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("corrección: la misma captura responde idempotente; otra captura con el mismo intento se rechaza", async () => {
    await cut("cut-617-cor", 3);
    const correct = (soldQty: number) => callCut(operator.app, "correctPointCut", {
      storeId: "pt-store", pointId: PT2, corteId: "corte_cut-617-cor", intentId: "cor-617", motive: "Eran menos",
      lines: [{ productId: "p1", markedPriceCents: 10000, soldQty }],
    });
    expect((await correct(2)).data).toMatchObject({ corrected: true });
    expect((await correct(2)).data).toMatchObject({ corrected: false, alreadyApplied: true });
    await expect(correct(1)).rejects.toMatchObject({ code: "functions/already-exists" });
  });
});

// #598 — the server half of «vender desde el inventario»: the operator's
// selection travels as the allocations she reviewed, and the callable
// revalidates them against the fresh plan INSIDE the transaction (a concurrent
// move refuses the cut instead of selling other pieces). Own store and point,
// so nothing here depends on the order of the suite above.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#598 revalidación de asignaciones y observaciones (registerPointCut)", () => {
  let env2: RulesTestEnvironment;
  let reader: Firestore;
  let operator: { app: FirebaseApp; uid: string };
  let concurrentOperator: { app: FirebaseApp; uid: string };
  const STORE = "rx-store";
  const RX = "rx-store__vitrina";
  const base = { storeId: STORE, pointId: RX, effectiveDate: "2026-11-21", commissionRate: 0.2 };
  // Lots: «Collar» arrived twice at two prices, «Aretes» once.
  const LOTS = ["pe-rx-a", "pe-rx-b", "pe-rx-c"];
  const consumed = async () =>
    Promise.all(LOTS.map((id) => getDoc(doc(reader, `pointEntries/${id}`)).then((snap) => snap.data()!.consumedQty)));
  const corteDoc = async (id: string) => getDoc(doc(reader, `pointOperations/${id}`)).then((snap) => snap.data());
  const sale = { productId: "p1", markedPriceCents: 10000, soldQty: 1 };

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`rx-op-${Date.now()}`);
    concurrentOperator = await emulatedClientApp(`rx-op-concurrent-${Date.now()}`);
    // The test environment's client carries its own Firestore types.
    reader = env2.authenticatedContext("rx-user").firestore() as unknown as Firestore;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/rx-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "rx-user", memberUids: ["rx-user", operator.uid, concurrentOperator.uid] });
      await setDoc(doc(fs, "products/p1"), { storeId: STORE, name: "Collar", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "products/p2"), { storeId: STORE, name: "Aretes", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, `points/${RX}`), {
        id: RX, storeId: STORE, name: "Vitrina", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      const lot = (id: string, productId: string, productName: string, entryDate: string, markedPriceCents: number) =>
        setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RX, productId, productName, entryDate,
          quantity: 4, consumedQty: 0, markedPriceCents, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
        });
      await lot("pe-rx-a", "p1", "Collar", "2026-11-01", 10000);
      await lot("pe-rx-b", "p1", "Collar", "2026-11-05", 12000);
      await lot("pe-rx-c", "p2", "Aretes", "2026-11-02", 10000);
    });
  });
  afterAll(async () => {
    await env2?.cleanup();
  });

  it("venta: las asignaciones que coinciden con lo revisado registran y consumen de esa entrega", async () => {
    const expected = [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 3 }] }];
    const res = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-sale-ok", lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 3 }],
      expectedSaleAllocations: expected, expectedWriteOffAllocations: [],
    });
    expect(resData(res)).toMatchObject({ registered: true, corteId: "corte_rx-sale-ok" });
    expect(await consumed()).toEqual([3, 0, 0]);
    const corte = (await corteDoc("corte_rx-sale-ok"))!;
    expect(corte.saleAllocations).toEqual(expected);
    expect(corte.writeOffAllocations).toEqual([]);
  });

  it("venta: una vista previa desactualizada (otra entrega u otra cantidad) se rechaza y no cambia nada", async () => {
    const stale = [
      // The $120 lot, not the $100 one the line sells at.
      [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-b", quantity: 1 }] }],
      // Another quantity than the one reviewed.
      [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 2 }] }],
    ];
    for (const [index, expected] of stale.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-sale-stale-${index}`, lines: [sale], expectedSaleAllocations: expected,
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/Cambió el inventario del corte/);
      expect(await corteDoc(`corte_rx-sale-stale-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0, 0]);
  });

  it("rechaza vender una variante que ya no existe en la ficha del producto", async () => {
    const intentId = `rx-removed-variant-${Date.now()}`;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-variant"), {
        storeId: STORE, name: "Anillo", variants: [{ id: "v-rx", color: "Plata" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-variant"), {
        id: "pe-rx-variant", storeId: STORE, pointId: RX, productId: "rx-variant", variantId: "v-rx",
        productName: "Anillo", variantColor: "Plata", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
      // This represents the operator removing the variant after the point was stocked.
      await setDoc(doc(fs, "products/rx-variant"), { storeId: STORE, name: "Anillo", variants: [], quantityOnHand: 0 });
    });
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId, lines: [{ ...sale, productId: "rx-variant", variantId: "v-rx" }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/variante|diseño|color/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-variant")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc(`corte_${intentId}`)).toBeUndefined();
  });

  it("revalida colores y estado del producto en ventas y correcciones", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-required-variant"), {
        storeId: STORE, name: "Anillo", variants: [{ id: "v-required", color: "Oro" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-required-variant"), {
        id: "pe-rx-required-variant", storeId: STORE, pointId: RX, productId: "rx-required-variant",
        variantId: "v-required", productName: "Anillo", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rx-archived"), {
        storeId: STORE, name: "Bufanda", status: "archived", variants: [], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-archived"), {
        id: "pe-rx-archived", storeId: STORE, pointId: RX, productId: "rx-archived",
        productName: "Bufanda", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rx-correct-variant"), {
        storeId: STORE, name: "Collar", variants: [{ id: "v-correct", color: "Plata" }], quantityOnHand: 0,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-correct-variant"), {
        id: "pe-rx-correct-variant", storeId: STORE, pointId: RX, productId: "rx-correct-variant",
        variantId: "v-correct", productName: "Collar", entryDate: "2026-11-01", quantity: 2, consumedQty: 0,
        markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
    });

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-needs-variant", lines: [{ productId: "rx-required-variant", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-required-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/color elegido/i);
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-archived-cut", lines: [{ productId: "rx-archived", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-archived", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    })).rejects.toThrow(/archivado/i);

    const originalId = "corte_rx-correct-variant-origin";
    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-correct-variant-origin",
      lines: [{ productId: "rx-correct-variant", variantId: "v-correct", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-correct-variant", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    });
    await expect(callCut(operator.app, "correctPointCut", {
      storeId: STORE, pointId: RX, corteId: originalId, intentId: "rx-correct-variant-missing",
      motive: "Ajuste de prueba", lines: [{ productId: "rx-correct-variant", markedPriceCents: 10000, soldQty: 1 }],
      writeOffs: [],
    })).rejects.toThrow(/color elegido/i);
    expect((await corteDoc(originalId))?.status).toBe("pendiente_de_cobro");
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-correct-variant")).then((snap) => snap.data()!.consumedQty)).toBe(1);
  });

  it("usa el id real del documento y excluye entradas de otra tienda", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-docid"), { storeId: STORE, name: "Aretes", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-docid"), {
        id: "stale-data-id", storeId: STORE, pointId: RX, productId: "rx-docid", productName: "Aretes",
        entryDate: "2026-11-02", quantity: 2, consumedQty: 0, markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rx-other-store"), {
        id: "pe-rx-other-store", storeId: "another-store", pointId: RX, productId: "rx-docid", productName: "Aretes",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 10000, createdAt: NOW, updatedAt: NOW,
      });
    });

    const result = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-docid-cut", lines: [{ productId: "rx-docid", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-docid", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    });
    expect(resData(result)).toMatchObject({ registered: true });
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await fs.collection("pointEntries").doc("pe-rx-docid").get()).get("consumedQty")).toBe(1);
      expect((await fs.collection("pointEntries").doc("pe-rx-other-store").get()).get("consumedQty")).toBe(0);
    });
  });

  it("asignaciones esperadas mal formadas: rechazo de argumentos y sin cambios", async () => {
    const malformed = [{}, null, 5, "x", [null], [{ lineIndex: 0 }], [[]], [{ lineIndex: 0, allocations: [{}] }]];
    for (const [index, expected] of malformed.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-sale-bad-${index}`, lines: [sale], expectedSaleAllocations: expected,
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/Revisa las entradas seleccionadas/);
      expect(await corteDoc(`corte_rx-sale-bad-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0, 0]);
  });

  it("bajas: la asignación que coincide registra; una desactualizada se rechaza sin cambiar nada", async () => {
    // A baja takes the oldest pieces whatever their price: one is left of the
    // first delivery, so two come one from each delivery.
    const loss = { productId: "p1", markedPriceCents: 10000, qty: 2, reason: "Rota en vitrina" };
    const res = await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-loss-ok", lines: [], writeOffs: [loss],
      expectedSaleAllocations: [],
      expectedWriteOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 1 }, { entryId: "pe-rx-b", quantity: 1 }] }],
    });
    expect(resData(res)).toMatchObject({ registered: true });
    expect(await consumed()).toEqual([4, 1, 0]);

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-loss-stale", lines: [], writeOffs: [loss],
      expectedSaleAllocations: [],
      expectedWriteOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-a", quantity: 2 }] }],
    })).rejects.toThrow(/Cambió el inventario del corte/);
    expect(await corteDoc("corte_rx-loss-stale")).toBeUndefined();
    expect(await consumed()).toEqual([4, 1, 0]);
  });

  it("observaciones: se guardan recortadas; más de 500 caracteres o un tipo distinto se rechazan; sólo espacios no se guardan", async () => {
    const lines = [{ productId: "p2", markedPriceCents: 10000, soldQty: 1 }];
    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-ok", lines, observations: "  Cliente recogió en la tarde  ",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect((await corteDoc("corte_rx-obs-ok"))!.observations).toBe("Cliente recogió en la tarde");

    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-500", lines, observations: "a".repeat(500),
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect((await corteDoc("corte_rx-obs-500"))!.observations).toHaveLength(500);

    const rejected = ["a".repeat(501), 25, ["una"], { text: "x" }];
    for (const [index, observations] of rejected.entries()) {
      await expect(callCut(operator.app, "registerPointCut", {
        ...base, intentId: `rx-obs-bad-${index}`, lines, observations,
        expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }],
        expectedWriteOffAllocations: [],
      })).rejects.toThrow(/hasta 500 caracteres/);
      expect(await corteDoc(`corte_rx-obs-bad-${index}`)).toBeUndefined();
    }

    await callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-obs-blank", lines, observations: "   ",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }], expectedWriteOffAllocations: [],
    });
    expect(await corteDoc("corte_rx-obs-blank")).not.toHaveProperty("observations");
    // Three cuts of one «Aretes» each.
    expect(await consumed()).toEqual([4, 1, 3]);
  });

  it("rechaza venta de cantidad cero antes de escribir operación o inventario", async () => {
    const consumedBefore = await consumed();
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-zero-quantity", lines: [{ productId: "p2", markedPriceCents: 10000, soldQty: 0 }],
      expectedSaleAllocations: [], expectedWriteOffAllocations: [],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    expect(await corteDoc("corte_rx-zero-quantity")).toBeUndefined();
    expect(await consumed()).toEqual(consumedBefore);
  });

  it("recupera una intención persistida por callable tras una nueva llamada y niega mutación directa del cliente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-durable-product"), { storeId: STORE, name: "Collar de recuperación", variants: [], quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-durable"), {
        id: "pe-rx-durable", storeId: STORE, pointId: RX, productId: "rx-durable-product", productName: "Collar de recuperación",
        entryDate: "2026-11-01", quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const payload = {
      ...base, intentId: "rx-durable-cut",
      lines: [{ productId: "rx-durable-product", markedPriceCents: 10000, soldQty: 1 }],
      writeOffs: [], expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-durable", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    };
    await expect(setDoc(doc(reader, "pointOperationIntents/direct-write"), {
      storeId: STORE, pointId: RX, ownerUid: "rx-user", kind: "cut", intentId: "spoof", payload,
    })).rejects.toThrow();
    await expect(setDoc(doc(reader, "pointEntries/pe-rx-a"), { consumedQty: 1 })).rejects.toThrow();
    await expect(setDoc(doc(reader, "pointOperations/direct-write"), { storeId: STORE })).rejects.toThrow();

    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "cut", payload,
    })).resolves.toMatchObject({ data: { saved: true } });
    const afterReload = await callCut(operator.app, "managePointOperationIntent", {
      action: "load", storeId: STORE, pointId: RX, kind: "cut",
    });
    expect(afterReload.data).toMatchObject({ intent: { intentId: payload.intentId, payload } });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: payload.intentId,
    })).resolves.toMatchObject({ data: { cleared: false } });

    await expect(callCut(operator.app, "registerPointCut", payload)).resolves.toMatchObject({ data: { registered: true } });

    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: payload.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "load", storeId: STORE, pointId: RX, kind: "cut",
    })).resolves.toMatchObject({ data: { intent: null } });

    const refusedPayload = {
      ...payload, intentId: "rx-durable-refused",
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-b", quantity: 1 }] }],
    };
    await callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "cut", payload: refusedPayload,
    });
    await expect(callCut(operator.app, "registerPointCut", refusedPayload)).rejects.toMatchObject({
      code: "functions/failed-precondition",
    });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "cut", intentId: refusedPayload.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });

    const refusedWithdraw = {
      storeId: STORE, pointId: RX, intentId: "rx-durable-withdraw-refused", physicalDate: "2026-11-18",
      lines: [{ productId: "rx-durable-product", qty: 1 }], expectedAllocations: [{ entryId: "pe-rx-missing", quantity: 1 }],
    };
    await callCut(operator.app, "managePointOperationIntent", {
      action: "save", storeId: STORE, pointId: RX, kind: "withdraw", payload: refusedWithdraw,
    });
    await expect(callCut(operator.app, "withdrawFromPoint", refusedWithdraw)).rejects.toMatchObject({
      code: "functions/failed-precondition",
    });
    await expect(callCut(operator.app, "managePointOperationIntent", {
      action: "clear", storeId: STORE, pointId: RX, kind: "withdraw", intentId: refusedWithdraw.intentId,
    })).resolves.toMatchObject({ data: { cleared: true } });
  });

  it("si otra sesión agota la entrega revisada, omitir asignaciones no consume la siguiente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p3"), { storeId: STORE, name: "Anillo", sku: "RX3", prices: { t_retail: 100 }, quantityOnHand: 0 });
      for (const [id, entryDate] of [["pe-rx-d", "2026-11-01"], ["pe-rx-e", "2026-11-05"]]) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RX, productId: "rx-p3", productName: "Anillo", entryDate,
          quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    const sale = [{ productId: "rx-p3", markedPriceCents: 10000, soldQty: 2 }];
    const reviewed = [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-d", quantity: 2 }] }];
    await callCut(concurrentOperator.app, "registerPointCut", {
      ...base, intentId: "rx-concurrent-a", lines: sale,
      expectedSaleAllocations: reviewed, expectedWriteOffAllocations: [],
    });

    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-omitted-sale", lines: sale, expectedWriteOffAllocations: [],
    })).rejects.toThrow(/asignaciones|entradas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-d")).then((snap) => snap.data()!.consumedQty)).toBe(2);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-e")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc("corte_rx-omitted-sale")).toBeUndefined();
  });

  it("omitir las asignaciones de una baja se rechaza sin consumir ni registrar", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p4"), { storeId: STORE, name: "Arete", sku: "RX4", prices: { t_retail: 100 }, quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-f"), {
        id: "pe-rx-f", storeId: STORE, pointId: RX, productId: "rx-p4", productName: "Arete", entryDate: "2026-11-01",
        quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(callCut(operator.app, "registerPointCut", {
      ...base, intentId: "rx-omitted-writeoff", lines: [], writeOffs: [{ productId: "rx-p4", qty: 1, reason: "Rota" }],
      expectedSaleAllocations: [],
    })).rejects.toThrow(/asignaciones|entradas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-f")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect(await corteDoc("corte_rx-omitted-writeoff")).toBeUndefined();
  });

  it("una intención de corte existente rechaza una captura con cantidades distintas", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rx-p5"), { storeId: STORE, name: "Pulsera", sku: "RX5", prices: { t_retail: 100 }, quantityOnHand: 0 });
      await setDoc(doc(fs, "pointEntries/pe-rx-g"), {
        id: "pe-rx-g", storeId: STORE, pointId: RX, productId: "rx-p5", productName: "Pulsera", entryDate: "2026-11-01",
        quantity: 4, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 4000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const request = (qty: number) => ({
      ...base, intentId: "rx-payload-cut", lines: [{ productId: "rx-p5", markedPriceCents: 10000, soldQty: qty }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-g", quantity: qty }] }],
      expectedWriteOffAllocations: [],
    });
    await callCut(operator.app, "registerPointCut", request(1));
    await expect(callCut(operator.app, "registerPointCut", request(2))).resolves.toMatchObject({
      data: { registered: false, alreadyRegistered: false, intentMismatch: true, existingOperation: { id: "corte_rx-payload-cut", units: 1 } },
    });
    expect(await getDoc(doc(reader, "pointEntries/pe-rx-g")).then((snap) => snap.data()!.consumedQty)).toBe(1);
    expect((await corteDoc("corte_rx-payload-cut"))!.lines).toEqual(request(1).lines);
  });

  it("el reintento de la misma intención responde ya registrado sin volver a consumir", async () => {
    const request = {
      ...base, intentId: "rx-legacy", lines: [{ productId: "p2", markedPriceCents: 10000, soldQty: 1 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-rx-c", quantity: 1 }] }],
      expectedWriteOffAllocations: [],
    };
    await callCut(operator.app, "registerPointCut", request);
    const res = await callCut(operator.app, "registerPointCut", {
      ...request,
    });
    expect(resData(res)).toMatchObject({ registered: false, alreadyRegistered: true });
    expect(await consumed()).toEqual([4, 1, 4]);
  });
});
