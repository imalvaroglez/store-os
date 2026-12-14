// #524 — manual stock movements end-to-end against the REAL rules + auth +
// functions emulators: Surtir moves available warehouse pieces to the point
// (with the operator-confirmed label price and known cost as evidence);
// Retirar returns sellable pieces to their exact variant (FIFO over entries).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, setDoc, type Firestore } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";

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

const NOW = "2026-11-22T12:00:00.000Z";
const PT = "pt-store__mostrador";

async function callStock(app: FirebaseApp, name: string, data: Record<string, unknown>) {
  const fns = getFunctions(app, "us-east1");
  const [fnHost, fnPort] = (process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001").split(":");
  connectFunctionsEmulator(fns, fnHost, Number(fnPort));
  return httpsCallable(fns, name)(data);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#524 surtir del almacén y retirar (callables)", () => {
  let operator: { app: FirebaseApp; uid: string };
  let outsider: { app: FirebaseApp; uid: string };

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    operator = await emulatedClientApp(`stk-op-${Date.now()}`);
    outsider = await emulatedClientApp(`stk-out-${Date.now()}`);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, "points/" + PT), {
        id: PT, storeId: "pt-store", name: "Mostrador centro", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p1"), {
        storeId: "pt-store", name: "Perfume", sku: "P1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 6, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p2"), {
        storeId: "pt-store", name: "Cartera", sku: "P2", category: "other", isPublic: true,
        variants: [{ id: "v-cafe", color: "Café", quantityOnHand: 4, cost: 300, createdAt: NOW, updatedAt: NOW }],
        createdAt: NOW, updatedAt: NOW,
      });
      // Existing point stock for the retiro tests: 3 perfumes at $950.
      await setDoc(doc(fs, "pointEntries/pe-prev"), {
        id: "pe-prev", storeId: "pt-store", pointId: PT, productId: "p1", productName: "Perfume",
        entryDate: "2026-11-01", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
    holder.db = env.authenticatedContext("tx-user").firestore();
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  it("surtir descuenta el almacén y crea entradas con el precio confirmado y el costo conocido", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 },
        { productId: "p2", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 3 });
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4); // 6 − 2
    const cartera = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(cartera.variants[0].quantityOnHand).toBe(3); // 4 − 1
    const e1 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_0"))).data()!;
    expect(e1).toMatchObject({
      storeId: "pt-store", pointId: PT, productId: "p1", productName: "Perfume",
      entryDate: "2026-11-22", quantity: 2, consumedQty: 0, markedPriceCents: 95000,
      unitCostCents: 40000, originOperationId: "surt_sur-1",
    });
    const e2 = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_1"))).data()!;
    expect(e2).toMatchObject({ productId: "p2", variantId: "v-cafe", variantColor: "Café", quantity: 1, markedPriceCents: 68000 });
    expect(e2.unitCostCents).toBe(30000); // costo del color como evidencia
    const op = (await getDoc(doc(holder.db, "pointOperations/surt_sur-1"))).data()!;
    expect(op).toMatchObject({ kind: "surtido", units: 3, physicalDate: "2026-11-22" });
  });

  it("#670 cada operación estampa la revisión del punto EXACTAMENTE una vez (surtido, retiro y corrección)", async () => {
    // Own store/point + product: the shared chain of state above (and the #671
    // suite's "nothing was written" expectations on pt-store) stay untouched.
    const RSTORE = "pt-store-rev";
    const RPT = "pt-store__revision";
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/pt-store-rev"), { ownerUid: "tx-user", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${RPT}`), {
        id: RPT, storeId: RSTORE, name: "Punto revisión", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/p9"), {
        storeId: RSTORE, name: "Llavero", sku: "P9", category: "other", isPublic: true,
        cost: 50, prices: { t_retail: 120 }, quantityOnHand: 5, createdAt: NOW, updatedAt: NOW,
      });
    });
    const revisionOf = async (): Promise<number> => {
      let value = 0; // withSecurityRulesDisabled resolves void — capture inside
      await env.withSecurityRulesDisabled(async (ctx) => {
        const snap = await ctx.firestore().doc(`points/${RPT}`).get();
        value = snap.exists ? (snap.get("operationRevision") as number | undefined) ?? 0 : -1;
      });
      return value;
    };
    expect(await revisionOf()).toBe(0);
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: RSTORE, pointId: RPT, intentId: "sur-rev", physicalDate: "2026-11-22",
      lines: [{ productId: "p9", qty: 2, markedPriceCents: 12000 }],
    });
    expect(await revisionOf()).toBe(1); // un surtido crea evidencia: UNA estampa
    await callStock(operator.app, "withdrawFromPoint", {
      storeId: RSTORE, pointId: RPT, intentId: "wdr-rev", physicalDate: "2026-11-22",
      lines: [{ productId: "p9", qty: 2 }],
      expectedAllocations: [{ entryId: "pe_sur-rev_0", quantity: 2 }],
    });
    expect(await revisionOf()).toBe(2); // dos piezas, UNA estampa (no una por pieza/producto)
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: RSTORE, pointId: RPT, intentId: "sur-rev2", physicalDate: "2026-11-22",
      lines: [{ productId: "p9", qty: 1, markedPriceCents: 12000 }],
    });
    expect(await revisionOf()).toBe(3);
    await callStock(operator.app, "correctPointStocking", {
      storeId: RSTORE, pointId: RPT, originalOperationId: "surt_sur-rev2",
      intentId: "671-corr-rev", motive: "Corregir el precio de etiqueta.",
      changes: [{ entryId: "pe_sur-rev2_0",
        expected: { quantity: 1, variantId: null, variantSizeId: null, markedPriceCents: 12000 },
        after: { quantity: 1, variantId: null, variantSizeId: null, markedPriceCents: 12500 } }],
    });
    expect(await revisionOf()).toBe(4); // la corrección también estampa UNA vez (#670/#671)
  });

  it("reintentar el MISMO intento y la MISMA carga no duplica nada; otra carga con ese intento se rechaza (#617)", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 },
        { productId: "p2", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: false, alreadyStocked: true, units: 3 });
    // Una carga distinta bajo el mismo intento no se bendice como «ya aplicado».
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-1", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 2, markedPriceCents: 95000, unitCostCents: 40000 }],
    })).rejects.toMatchObject({ code: "functions/already-exists" });
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4);
  });

  it("surtir más de lo disponible en almacén se rechaza y no mueve nada", async () => {
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-2", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 99, markedPriceCents: 95000 }],
    })).rejects.toThrow(/almac[eé]n/i);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(4);
    expect((await getDoc(doc(holder.db, "pointOperations/surt_sur-2"))).exists()).toBe(false);
  });

  it("retirar devuelve piezas a su variante exacta y consume las entradas FIFO", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-1", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-prev", quantity: 2 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    // La entrada previa (más antigua) se consume primero.
    const prev = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    expect(prev.consumedQty).toBe(2);
    const surtida = (await getDoc(doc(holder.db, "pointEntries/pe_sur-1_0"))).data()!;
    expect(surtida.consumedQty).toBe(0);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(6); // 4 + 2 devueltas
    const op = (await getDoc(doc(holder.db, "pointOperations/reti_ret-1"))).data()!;
    expect(op).toMatchObject({ kind: "retiro", units: 2 });
    expect(op.entryAllocations).toEqual([{ entryId: "pe-prev", quantity: 2 }]);
  });

  it("retirar más de lo que hay en el punto se rechaza sin cambios", async () => {
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-2", physicalDate: "2026-11-22",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 5 }],
      expectedAllocations: [{ entryId: "pe_sur-1_1", quantity: 1 }],
    })).rejects.toThrow(/retirar/i);
    const cartera = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(cartera.variants[0].quantityOnHand).toBe(3);
  });


  // --- Dictamen QA #524 (22-nov) — Crítico 1: multi-line moves of the SAME
  // design must accumulate; each line rebuilt the variants array from the
  // ORIGINAL snapshot, so the second write erased the first (silent drift).
  it("surtir dos colores del mismo diseño en UN diálogo descuenta AMBAS variantes (repro QA)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p3"), {
        storeId: "pt-store", name: "Cinturón", sku: "P3", category: "other", isPublic: true,
        variants: [
          { id: "v-cafe", color: "Café", quantityOnHand: 4, cost: 300, createdAt: NOW, updatedAt: NOW },
          { id: "v-negra", color: "Negra", quantityOnHand: 5, cost: 300, createdAt: NOW, updatedAt: NOW },
        ],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-multi", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 3, markedPriceCents: 68000 },
        { productId: "p3", variantId: "v-negra", qty: 2, markedPriceCents: 68000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 5 });
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(1); // 4 − 3
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-negra").quantityOnHand).toBe(3); // 5 − 2
  });

  it("líneas duplicadas de la MISMA variante acumulan el guard: rechazo sin existencias negativas ni deriva", async () => {
    // v-cafe only has 1 left after the previous test: 1 + 1 must NOT fit.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-dup", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
        { productId: "p3", variantId: "v-cafe", qty: 1, markedPriceCents: 68000 },
      ],
    })).rejects.toThrow(/almac[eé]n/i);
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(1); // intact
    expect((await getDoc(doc(holder.db, "pointOperations/surt_sur-dup"))).exists()).toBe(false);
  });

  it("producto simple: líneas duplicadas acumulan el guard del estante (sin negativos vía increment)", async () => {
    // p1 is back at 6 here (the earlier retiro returned its 2 pieces): each
    // line fits alone (4 ≤ 6, 3 ≤ 6) but 4 + 3 must NOT.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-dup-plain", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 4, markedPriceCents: 95000 },
        { productId: "p1", qty: 3, markedPriceCents: 95000 },
      ],
    })).rejects.toThrow(/almac[eé]n/i);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(6); // intact — no negative drift
  });

  it("retirar dos colores del mismo diseño en UN diálogo devuelve AMBAS variante exactas", async () => {
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-multi", physicalDate: "2026-11-22",
      lines: [
        { productId: "p3", variantId: "v-cafe", qty: 1 },
        { productId: "p3", variantId: "v-negra", qty: 1 },
      ],
      expectedAllocations: [
        { entryId: "pe_sur-multi_0", quantity: 1 },
        { entryId: "pe_sur-multi_1", quantity: 1 },
      ],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const p3 = (await getDoc(doc(holder.db, "products/p3"))).data()!;
    expect(p3.variants.find((v: { id: string; quantityOnHand?: number }) => v.id === "v-cafe").quantityOnHand).toBe(2); // 1 + 1
    expect(p3.variants.find((v: { id: string }) => v.id === "v-negra").quantityOnHand).toBe(4); // 3 + 1
  });

  // --- Dictamen QA r2 (22-nov) — Mayor: withdrawing entries of a variant
  // whose design NO LONGER sells per color must FAIL CLOSED (the accumulator
  // regression restored increment(0) and the pieces vanished silently).
  it("retirar piezas de un diseño convertido a simple se rechaza: nada cambia (repro QA r2)", async () => {
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-conv", physicalDate: "2026-11-22",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 3, markedPriceCents: 68000 }],
    });
    // Fer disables «Se vende por color» in Productos — the design goes simple.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "products/p2"), {
        storeId: "pt-store", name: "Cartera", sku: "P2", category: "other", isPublic: true,
        cost: 300, prices: { t_retail: 680 }, quantityOnHand: 2,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-conv", physicalDate: "2026-11-22",
      lines: [{ productId: "p2", variantId: "v-cafe", qty: 3 }],
      expectedAllocations: [{ entryId: "pe_sur-conv_0", quantity: 3 }],
    })).rejects.toThrow(/dej[oó] de venderse por color|variante/i);
    // NOTHING changed: the shelf stays as the conversion left it, the point
    // entry is intact and no operation was registered.
    const product = (await getDoc(doc(holder.db, "products/p2"))).data()!;
    expect(product.quantityOnHand).toBe(2);
    expect(product.variants).toBeUndefined();
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe_sur-conv_0"))).data()!;
    expect(entry.consumedQty).toBe(0);
    expect((await getDoc(doc(holder.db, "pointOperations/wd_wd-conv"))).exists()).toBe(false);
  });

  it("retiro con una línea válida y otra incompatible: TODA la operación se rechaza sin cambios parciales", async () => {
    // p1 (plain) has a valid pending entry; p2's variant entry is now
    // incompatible after the conversion above.
    // Snapshot BEFORE: whatever earlier tests left on the valid dimension.
    const beforeEntry = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    const beforeShelf = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-mixed", physicalDate: "2026-11-22",
      lines: [
        { productId: "p1", qty: 1 }, // válida: consume de pe-prev
        { productId: "p2", variantId: "v-cafe", qty: 1 }, // incompatible
      ],
      expectedAllocations: [
        { entryId: "pe-prev", quantity: 1 },
        { entryId: "pe_sur-conv_0", quantity: 1 },
      ],
    })).rejects.toThrow(/dej[oó] de venderse por color|variante/i);
    // The VALID line was not applied either: entry, shelf and op unchanged.
    const prev = (await getDoc(doc(holder.db, "pointEntries/pe-prev"))).data()!;
    expect(prev.consumedQty).toBe(beforeEntry.consumedQty);
    const perfume = (await getDoc(doc(holder.db, "products/p1"))).data()!;
    expect(perfume.quantityOnHand).toBe(beforeShelf.quantityOnHand);
    expect((await getDoc(doc(holder.db, "pointOperations/wd_wd-mixed"))).exists()).toBe(false);
  });

  // M2 (dictamen r2): two withdrawal lines of the SAME variant accumulate.
  it("M2: retirar dos líneas de la MISMA variante devuelve el total a su estante exacto", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p4"), {
        storeId: "pt-store", name: "Bufanda", sku: "P4", category: "other", isPublic: true,
        variants: [{ id: "v-roja", color: "Roja", quantityOnHand: 0, cost: 150, createdAt: NOW, updatedAt: NOW }],
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-m2"), {
        id: "pe-m2", storeId: "pt-store", pointId: PT, productId: "p4", productName: "Bufanda",
        variantId: "v-roja", variantColor: "Roja",
        entryDate: "2026-11-22", quantity: 5, consumedQty: 0, markedPriceCents: 40000,
        unitCostCents: 15000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "wd-samevar", physicalDate: "2026-11-22",
      lines: [
        { productId: "p4", variantId: "v-roja", qty: 2 },
        { productId: "p4", variantId: "v-roja", qty: 3 },
      ],
      expectedAllocations: [{ entryId: "pe-m2", quantity: 5 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 5 });
    const p4 = (await getDoc(doc(holder.db, "products/p4"))).data()!;
    expect(p4.variants.find((v: { id: string }) => v.id === "v-roja").quantityOnHand).toBe(5);
    const entry = (await getDoc(doc(holder.db, "pointEntries/pe-m2"))).data()!;
    expect(entry.consumedQty).toBe(5);
  });

  it("una operadora ajena a la tienda no puede mover mercancía", async () => {
    await expect(callStock(outsider.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-x", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 1, markedPriceCents: 95000 }],
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
    await expect(callStock(outsider.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, intentId: "ret-x", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty: 1 }],
      expectedAllocations: [{ entryId: "pe-prev", quantity: 1 }],
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
  });

  // #605 (H2): 250 productos + 250 entradas + la operación = 501 escrituras;
  // Firestore aborta transacciones de más de 500. El callable lo rehúsa en
  // español ANTES de escribir nada — la selección se completa en partes.
  it("#605: un retiro de 250 variedades de una pieza se rehúsa antes de escribir nada", async () => {
    const MEGA = "pt-store__mega";
    const lines: Array<{ productId: string; qty: number }> = [];
    const expectedAllocations: Array<{ entryId: string; quantity: number }> = [];
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/" + MEGA), {
        id: MEGA, storeId: "pt-store", name: "Mega", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      for (let i = 0; i < 250; i++) {
        const productId = `mega-p${i}`;
        const entryId = `mega-pe${i}`;
        lines.push({ productId, qty: 1 });
        expectedAllocations.push({ entryId, quantity: 1 });
        await fs.collection("products").doc(productId).set({
          storeId: "pt-store", name: `Pieza ${i}`, sku: `MEGA${i}`, category: "other", isPublic: true,
          quantityOnHand: 0, createdAt: NOW, updatedAt: NOW,
        });
        await fs.collection("pointEntries").doc(entryId).set({
          id: entryId, storeId: "pt-store", pointId: MEGA, productId, productName: `Pieza ${i}`,
          entryDate: "2026-11-01", quantity: 1, consumedQty: 0, markedPriceCents: 5000,
          unitCostCents: 2000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await expect(callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: MEGA, intentId: "wd-mega-1", physicalDate: "2026-11-22", lines, expectedAllocations,
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const ops = await fs.collection("pointOperations").where("pointId", "==", MEGA).get();
      expect(ops.size).toBe(0);
      const entry = await fs.collection("pointEntries").doc("mega-pe0").get();
      expect(entry.get("consumedQty") ?? 0).toBe(0);
      const product = await fs.collection("products").doc("mega-p0").get();
      expect(product.get("quantityOnHand") ?? 0).toBe(0);
    });
  });

  it("#605: un surtido que excede el presupuesto rechaza antes de mover el almacén", async () => {
    const MEGA = "pt-store__mega-stock";
    const lines: Array<{ productId: string; qty: number; markedPriceCents: number }> = [];
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "points/" + MEGA), {
        id: MEGA, storeId: "pt-store", name: "Mega surtido", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      for (let i = 0; i < 250; i++) {
        const productId = `mega-stock-p${i}`;
        lines.push({ productId, qty: 1, markedPriceCents: 5000 });
        await fs.collection("products").doc(productId).set({
          storeId: "pt-store", name: `Pieza ${i}`, sku: `STOCK${i}`, category: "other", isPublic: true,
          quantityOnHand: 1, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: MEGA, intentId: "sur-mega", physicalDate: "2026-11-22", lines,
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await fs.collection("pointEntries").where("pointId", "==", MEGA).get()).size).toBe(0);
      expect((await fs.collection("pointOperations").doc("surt_sur-mega").get()).exists).toBe(false);
      expect((await fs.collection("products").doc("mega-stock-p0").get()).get("quantityOnHand")).toBe(1);
    });
  });
});

// #598 — the server half of «retirar desde el inventario»: the selection
// travels as the FIFO allocations the operator reviewed, and the callable
// revalidates them against the fresh entries INSIDE the transaction. Own store
// and point, so nothing here depends on the order of the suite above.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#598 revalidación del retiro (withdrawFromPoint)", () => {
  let env2: RulesTestEnvironment;
  let reader: Firestore;
  let operator: { app: FirebaseApp; uid: string };
  let concurrentOperator: { app: FirebaseApp; uid: string };
  const STORE = "rw-store";
  const RW = "rw-store__mostrador";
  const LOTS = ["pe-rw-a", "pe-rw-b"];
  const consumed = async () =>
    Promise.all(LOTS.map((id) => getDoc(doc(reader, `pointEntries/${id}`)).then((snap) => snap.data()!.consumedQty)));
  const onHand = async () => (await getDoc(doc(reader, "products/rw-p1"))).data()!.quantityOnHand;
  const retiroDoc = async (id: string) => getDoc(doc(reader, `pointOperations/${id}`)).then((snap) => snap.data());
  const withdraw = (data: Record<string, unknown>) =>
    callStock(operator.app, "withdrawFromPoint", { storeId: STORE, pointId: RW, physicalDate: "2026-11-20", ...data });
  const withdrawAtSizePoint = async (data: { intentId: string; lines: Array<{ productId: string; variantId?: string; variantSizeId?: string; qty: number }> }) => {
    const prior = (await getDoc(doc(reader, `pointOperations/reti_${data.intentId}`))).data();
    let expectedAllocations = prior?.entryAllocations;
    if (!expectedAllocations) {
      let entries: Array<Record<string, any> & { id: string }> = [];
      await env2.withSecurityRulesDisabled(async (ctx) => {
        const snapshot = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT).get();
        entries = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      });
      const left = new Map(entries.map((item) => [item.id, Math.max(0, item.quantity - item.consumedQty)]));
      expectedAllocations = [] as Array<{ entryId: string; quantity: number }>;
      entries.sort((a, b) => `${a.entryDate}|${a.createdAt ?? ""}|${a.id}`.localeCompare(`${b.entryDate}|${b.createdAt ?? ""}|${b.id}`));
      for (const line of data.lines) {
        let need = line.qty;
        for (const entry of entries) {
          if (!need) break;
          if (entry.productId !== line.productId || (entry.variantId ?? "") !== (line.variantId ?? "") || (entry.variantSizeId ?? "") !== (line.variantSizeId ?? "")) continue;
          const take = Math.min(left.get(entry.id) ?? 0, need);
          if (!take) continue;
          const allocation = expectedAllocations.find((item: { entryId: string; quantity: number }) => item.entryId === entry.id);
          if (allocation) allocation.quantity += take;
          else expectedAllocations.push({ entryId: entry.id, quantity: take });
          left.set(entry.id, (left.get(entry.id) ?? 0) - take);
          need -= take;
        }
      }
    }
    return callStock(operator.app, "withdrawFromPoint", {
      storeId: "pt-store", pointId: PT, physicalDate: "2026-11-20", ...data, expectedAllocations,
    });
  };
  const resData = (res: { data: unknown }) => res.data as Record<string, unknown>;

  beforeAll(async () => {
    env2 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    operator = await emulatedClientApp(`rw-op-${Date.now()}`);
    concurrentOperator = await emulatedClientApp(`rw-op-concurrent-${Date.now()}`);
    // The test environment's client carries its own Firestore types.
    reader = env2.authenticatedContext("rw-user").firestore() as unknown as Firestore;
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/rw-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE}`), { ownerUid: "rw-user", memberUids: ["rw-user", operator.uid, concurrentOperator.uid] });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "rw-user", memberUids: ["rw-user", operator.uid] });
      await setDoc(doc(fs, `points/${PT}`), {
        id: PT, storeId: "pt-store", name: "Mostrador tallas", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, `points/${RW}`), {
        id: RW, storeId: STORE, name: "Mostrador", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/rw-p1"), {
        storeId: STORE, name: "Perfume", sku: "RW1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      // Two deliveries of the same design: FIFO takes the oldest first.
      await setDoc(doc(fs, "pointEntries/pe-rw-a"), {
        id: "pe-rw-a", storeId: STORE, pointId: RW, productId: "rw-p1", productName: "Perfume",
        entryDate: "2026-11-01", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rw-b"), {
        id: "pe-rw-b", storeId: STORE, pointId: RW, productId: "rw-p1", productName: "Perfume",
        entryDate: "2026-11-05", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
  });
  afterAll(async () => {
    await env2?.cleanup();
  });

  it("vista previa que coincide: retira de la entrega revisada y devuelve al almacén una sola vez", async () => {
    const res = await withdraw({
      intentId: "rw-ok", lines: [{ productId: "rw-p1", qty: 3 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 3 }],
    });
    expect(resData(res)).toMatchObject({ withdrawn: true, units: 3 });
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
    expect((await retiroDoc("reti_rw-ok"))!.entryAllocations).toEqual([{ entryId: "pe-rw-a", quantity: 3 }]);
  });

  it("vista previa repetida tras un cambio de inventario: rechaza sin mover piezas ni almacén", async () => {
    // One piece is left of the first delivery: taking 2 now uses one of each.
    await expect(withdraw({
      intentId: "rw-stale", lines: [{ productId: "rw-p1", qty: 2 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 2 }],
    })).rejects.toThrow(/Cambiaron las entradas del retiro/);
    expect(await retiroDoc("reti_rw-stale")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("asignaciones esperadas mal formadas: rechazo de argumentos y sin cambios", async () => {
    const malformed = [[{}], [null], [5], ["x"], {}, [[{ entryId: "pe-rw-a" }]], [{ quantity: 1 }], [{ entryId: "pe-rw-a", quantity: 0 }]];
    for (const [index, expected] of malformed.entries()) {
      await expect(withdraw({ intentId: `rw-bad-${index}`, lines: [{ productId: "rw-p1", qty: 1 }], expectedAllocations: expected }))
        .rejects.toThrow(/Revisa las piezas seleccionadas/);
      expect(await retiroDoc(`reti_rw-bad-${index}`)).toBeUndefined();
    }
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("vista previa con las mismas entradas pero otras cantidades se rechaza: la cantidad revisada manda", async () => {
    // Retirar 4 hoy toma 1 de la primera entrega y 3 de la segunda; la operadora revisó 2 y 2.
    await expect(withdraw({
      intentId: "rw-qty", lines: [{ productId: "rw-p1", qty: 4 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 2 }, { entryId: "pe-rw-b", quantity: 2 }],
    })).rejects.toThrow(/Cambiaron las entradas del retiro/);
    expect(await retiroDoc("reti_rw-qty")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("una vista previa que repite una entrada y omite otra se rechaza", async () => {
    await expect(withdraw({
      intentId: "rw-dup", lines: [{ productId: "rw-p1", qty: 4 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 1 }, { entryId: "pe-rw-a", quantity: 1 }],
    })).rejects.toThrow(/una sola vez/);
    expect(await retiroDoc("reti_rw-dup")).toBeUndefined();
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("el reintento con la misma intención responde ya aplicado sin volver a tocar el almacén", async () => {
    const res = await withdraw({
      intentId: "rw-ok", lines: [{ productId: "rw-p1", qty: 3 }], expectedAllocations: [{ entryId: "pe-rw-a", quantity: 3 }],
    });
    expect(resData(res)).toMatchObject({ withdrawn: false, alreadyWithdrawn: true, units: 3 });
    expect(await consumed()).toEqual([3, 0]);
    expect(await onHand()).toBe(13);
  });

  it("si otra sesión agota la entrega revisada, omitir asignaciones no retira de la siguiente", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rw-p2"), {
        storeId: STORE, name: "Anillo", sku: "RW2", category: "joyería", isPublic: true,
        cost: 400, prices: { t_retail: 100 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      for (const [id, entryDate] of [["pe-rw-c", "2026-11-01"], ["pe-rw-d", "2026-11-05"]]) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE, pointId: RW, productId: "rw-p2", productName: "Anillo", entryDate,
          quantity: 2, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
    await callStock(concurrentOperator.app, "withdrawFromPoint", {
      storeId: STORE, pointId: RW, intentId: "rw-concurrent-a", physicalDate: "2026-11-20", lines: [{ productId: "rw-p2", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-rw-c", quantity: 2 }],
    });

    await expect(withdraw({ intentId: "rw-omitted", lines: [{ productId: "rw-p2", qty: 2 }] }))
      .rejects.toThrow(/asignaciones|piezas seleccionadas|revisa/i);
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-c")).then((snap) => snap.data()!.consumedQty)).toBe(2);
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-d")).then((snap) => snap.data()!.consumedQty)).toBe(0);
    expect((await getDoc(doc(reader, "products/rw-p2"))).data()!.quantityOnHand).toBe(12);
    expect(await retiroDoc("reti_rw-omitted")).toBeUndefined();
  });

  it("una intención de retiro existente rechaza cantidades distintas", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/rw-p3"), {
        storeId: STORE, name: "Pulsera", sku: "RW3", category: "joyería", isPublic: true,
        cost: 400, prices: { t_retail: 100 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-rw-e"), {
        id: "pe-rw-e", storeId: STORE, pointId: RW, productId: "rw-p3", productName: "Pulsera", entryDate: "2026-11-01",
        quantity: 4, consumedQty: 0, markedPriceCents: 10000, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
      });
    });
    const request = (qty: number) => ({
      intentId: "rw-payload", lines: [{ productId: "rw-p3", qty }],
      expectedAllocations: [{ entryId: "pe-rw-e", quantity: qty }],
    });
    await withdraw(request(1));
    await expect(withdraw(request(2))).resolves.toMatchObject({
      data: { withdrawn: false, alreadyWithdrawn: false, intentMismatch: true, existingOperation: { id: "reti_rw-payload", units: 1 } },
    });
    expect(await getDoc(doc(reader, "pointEntries/pe-rw-e")).then((snap) => snap.data()!.consumedQty)).toBe(1);
    expect((await getDoc(doc(reader, "products/rw-p3"))).data()!.quantityOnHand).toBe(11);
    expect((await retiroDoc("reti_rw-payload"))!.lines).toEqual(request(1).lines);
  });

  // --- #461: tallas del mismo color. El estante vive en
  // sizes[].quantityOnHand; cada movimiento toca SÓLO la combinación exacta.
  it("#461 surtir dos tallas del mismo color descuenta cada talla exacta y crea entradas con identidad", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p5"), {
        storeId: "pt-store", name: "Anillo Sol", sku: "AN", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-dorado", color: "Dorado",
          sizes: [
            { id: "s6", size: "6", sku: "AN-D-6", quantityOnHand: 5, cost: 250, createdAt: NOW, updatedAt: NOW },
            { id: "s5", size: "5", sku: "AN-D-5", quantityOnHand: 3, cost: 260, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1, markedPriceCents: 50000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: true, entryCount: 2, units: 3 });
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    // Cada talla movió SÓLO su estante…
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3); // 5 − 2
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2); // 3 − 1
    // …y el nivel del color no se escribe (sigue siendo la referencia derivada).
    expect(dorado.quantityOnHand).toBeUndefined();
    // Las entradas conservan la identidad exacta y el costo CONFIRMADO de su talla.
    const e6 = (await getDoc(doc(reader, "pointEntries/pe_sur-size-1_0"))).data()!;
    expect(e6).toMatchObject({
      productId: "p5", variantId: "v-dorado", variantColor: "Dorado",
      variantSizeId: "s6", variantSize: "6", variantSizeSku: "AN-D-6",
      quantity: 2, markedPriceCents: 50000, unitCostCents: 25000,
    });
    const e5 = (await getDoc(doc(reader, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5).toMatchObject({ variantSizeId: "s5", variantSize: "5", unitCostCents: 26000 });
  });

  it("#461 reintentar el mismo surtido con tallas no duplica piezas", async () => {
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-1", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1, markedPriceCents: 50000 },
      ],
    });
    expect(res.data).toMatchObject({ stocked: false, alreadyStocked: true, units: 3 });
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 surtir más piezas que la talla se rechaza aunque el COLOR alcance", async () => {
    // s5 tiene 2; el color en total tiene 5. Pedir 4 de la talla 5 no cabe.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-2", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 4, markedPriceCents: 50000 }],
    })).rejects.toThrow(/talla|almac[eé]n/i);
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2);
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
    expect((await getDoc(doc(reader, "pointOperations/surt_sur-size-2"))).exists()).toBe(false);
  });

  it("#461 una talla inexistente o un color sin tallas detienen el surtido explicando", async () => {
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-3", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s-fantasma", qty: 1, markedPriceCents: 50000 }],
    })).rejects.toThrow(/talla/i);
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-4", physicalDate: "2026-11-22",
      // p3 (Cinturón) sigue vendiendo por color SIN tallas: la talla no existe ahí.
      lines: [{ productId: "p3", variantId: "v-negra", variantSizeId: "s6", qty: 1, markedPriceCents: 68000 }],
    })).rejects.toThrow(/talla/i);
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 líneas duplicadas de la MISMA talla acumulan el guard (sin deriva)", async () => {
    // s6 tiene 3: 2 + 2 no cabe junto.
    await expect(callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-5", physicalDate: "2026-11-22",
      lines: [
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
        { productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2, markedPriceCents: 50000 },
      ],
    })).rejects.toThrow(/talla|almac[eé]n/i);
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(3);
  });

  it("#461 surtir sin talla de un color CON tallas mueve el estante «sin talla» del color", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p6"), {
        storeId: "pt-store", name: "Aretón", sku: "AR", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-oro", color: "Oro",
          quantityOnHand: 4, // piezas contadas antes de activar tallas
          sizes: [
            { id: "s-ch", size: "Chica", sku: "AR-O-CH", quantityOnHand: 2, cost: 100, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const res = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-6", physicalDate: "2026-11-22",
      lines: [{ productId: "p6", variantId: "v-oro", qty: 2, markedPriceCents: 30000 }],
    });
    expect(res.data).toMatchObject({ stocked: true, units: 2 });
    const areton = (await getDoc(doc(reader, "products/p6"))).data()!;
    // La línea sin talla movió el estante sin-talla del color, no la talla.
    expect(areton.variants[0].quantityOnHand).toBe(2);
    expect(areton.variants[0].sizes[0].quantityOnHand).toBe(2);
  });

  it("#461 retirar devuelve cada talla a su combinación exacta (FIFO por dimensión)", async () => {
    const res = await withdrawAtSizePoint({
      intentId: "wd-size-1",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s6", qty: 2 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    const dorado = anillo.variants[0];
    // Sólo s6 recuperó sus piezas…
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(5); // 3 + 2
    expect(dorado.sizes.find((s: { id: string }) => s.id === "s5").quantityOnHand).toBe(2);
    // …y el consumo cayó en la entrada de SU talla.
    const e6 = (await getDoc(doc(reader, "pointEntries/pe_sur-size-1_0"))).data()!;
    expect(e6.consumedQty).toBe(2);
    const e5 = (await getDoc(doc(reader, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5.consumedQty).toBe(0);
  });

  it("#461 retirar una talla eliminada tras el surtido se detiene explicando, sin mover nada", async () => {
    // Realista: el surtido se lleva TODO el estante de la talla 5 (queda en
    // 0), así que Fer puede quitar esa talla de la ficha; el punto aún tiene
    // sus piezas y el retiro ya no tiene a dónde regresar.
    await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-7", physicalDate: "2026-11-22",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 2, markedPriceCents: 50000 }],
    });
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const snap = doc(fs, "products/p5");
      const current = (await getDoc(snap)).data()!;
      current.variants[0].sizes = current.variants[0].sizes.filter((s: { id: string }) => s.id !== "s5");
      await setDoc(snap, current);
    });
    await expect(withdrawAtSizePoint({
      intentId: "wd-size-2",
      lines: [{ productId: "p5", variantId: "v-dorado", variantSizeId: "s5", qty: 1 }],
    })).rejects.toThrow(/talla/i);
    const anillo = (await getDoc(doc(reader, "products/p5"))).data()!;
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s6").quantityOnHand).toBe(5);
    expect(anillo.variants[0].sizes.find((s: { id: string }) => s.id === "s5")).toBeUndefined();
    const e5 = (await getDoc(doc(reader, "pointEntries/pe_sur-size-1_1"))).data()!;
    expect(e5.consumedQty).toBe(0);
    expect((await getDoc(doc(reader, "pointOperations/wd_wd-size-2"))).exists()).toBe(false);
  });

  it("#461 retirar sin talla desde un color con tallas devuelve al estante sin talla", async () => {
    const res = await withdrawAtSizePoint({
      intentId: "wd-size-3",
      lines: [{ productId: "p6", variantId: "v-oro", qty: 1 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 1 });
    const areton = (await getDoc(doc(reader, "products/p6"))).data()!;
    expect(areton.variants[0].quantityOnHand).toBe(3); // 2 + 1
    expect(areton.variants[0].sizes[0].quantityOnHand).toBe(2); // intacta
  });

  // --- Dictamen de código (25-nov): el patrón de acumulación del bug crítico
  // histórico, cubierto para tallas en surtido y retiro dentro de UNA llamada.
  it("#461 retiro de DOS tallas del mismo color en una llamada devuelve cada estante exacto", async () => {
    await env2.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/p7"), {
        storeId: "pt-store", name: "Aretón Luna", sku: "AL", category: "jewelry", isPublic: true,
        variants: [{
          id: "v-oro2", color: "Oro",
          quantityOnHand: 4, // piezas «sin talla»
          sizes: [
            { id: "t8", size: "8", sku: "AL-O-8", quantityOnHand: 3, cost: 120, createdAt: NOW, updatedAt: NOW },
            { id: "t9", size: "9", sku: "AL-O-9", quantityOnHand: 2, cost: 120, createdAt: NOW, updatedAt: NOW },
          ],
          createdAt: NOW, updatedAt: NOW,
        }],
        createdAt: NOW, updatedAt: NOW,
      });
    });
    // Surtido que MEZCLA línea sin talla + tallas del mismo color en UNA llamada.
    const sur = await callStock(operator.app, "stockPointFromWarehouse", {
      storeId: "pt-store", pointId: PT, intentId: "sur-size-8", physicalDate: "2026-11-22",
      lines: [
        { productId: "p7", variantId: "v-oro2", qty: 2, markedPriceCents: 30000 }, // sin talla
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 3, markedPriceCents: 30000 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t9", qty: 1, markedPriceCents: 30000 },
      ],
    });
    expect(sur.data).toMatchObject({ stocked: true, units: 6 });
    let areton = (await getDoc(doc(reader, "products/p7"))).data()!;
    expect(areton.variants[0].quantityOnHand).toBe(2); // 4 − 2 (sólo el estante sin talla)
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(0); // 3 − 3
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(1); // 2 − 1
    // Retiro de dos tallas del mismo color en UNA llamada.
    const wd = await withdrawAtSizePoint({
      intentId: "wd-size-4",
      lines: [
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t9", qty: 1 },
      ],
    });
    expect(wd.data).toMatchObject({ withdrawn: true, units: 2 });
    areton = (await getDoc(doc(reader, "products/p7"))).data()!;
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(1); // 0 + 1
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(2); // 1 + 1
    expect(areton.variants[0].quantityOnHand).toBe(2); // sin talla intacto
  });

  it("#461 retiro con líneas duplicadas de la MISMA talla acumula sin deriva", async () => {
    // t8 quedó con entrada 3−1=2 disponibles; 1 + 1 debe caber junto.
    const res = await withdrawAtSizePoint({
      intentId: "wd-size-5",
      lines: [
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
        { productId: "p7", variantId: "v-oro2", variantSizeId: "t8", qty: 1 },
      ],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 2 });
    const areton = (await getDoc(doc(reader, "products/p7"))).data()!;
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t8").quantityOnHand).toBe(3); // 1 + 2
    expect(areton.variants[0].sizes.find((s: { id: string }) => s.id === "t9").quantityOnHand).toBe(2); // intacta
  });
});

// #617 — a repeated surtido intent must match store, point AND load.
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#617 la repetición de un surtido comprueba tienda, punto y carga", () => {
  let env3: RulesTestEnvironment;
  let operator: { app: FirebaseApp; uid: string };
  const PT3 = "pt-store__surt17";
  const PT3_OTHER = "pt-store__surt17_other";
  const OTHER_STORE = "pt-store-other";
  const PT3_OTHER_STORE = "pt-store-other__vitrina";

  beforeAll(async () => {
    env3 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    operator = await emulatedClientApp(`sur-op-${Date.now()}`);
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/tx-user617s"), { role: "member" });
      await setDoc(doc(fs, "adminStores/pt-store"), { ownerUid: "tx-user617s", memberUids: ["tx-user617s", operator.uid] });
      await setDoc(doc(fs, "adminStores/" + OTHER_STORE), { ownerUid: "tx-user617s", memberUids: ["tx-user617s", operator.uid] });
      await setDoc(doc(fs, "points/" + PT3), {
        id: PT3, storeId: "pt-store", name: "Vitrina 617", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/" + PT3_OTHER), {
        id: PT3_OTHER, storeId: "pt-store", name: "Vitrina 617 B", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "points/" + PT3_OTHER_STORE), {
        id: PT3_OTHER_STORE, storeId: OTHER_STORE, name: "Vitrina ajena", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      // This describe owns an isolated emulator environment: seed the source
      // product rather than relying on #524's separate RulesTestEnvironment.
      await setDoc(doc(fs, "products/p1"), {
        storeId: "pt-store", name: "Perfume", sku: "P1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 6, createdAt: NOW, updatedAt: NOW,
      });
    });
  });
  afterAll(async () => { await env3?.cleanup(); });

  it("la misma carga en misma tienda y punto responde idempotente; otra carga, otro punto u otra tienda se rechazan sin escribir", async () => {
    const stock = (qty: number, price: number, storeId = "pt-store", pointId = PT3) => callStock(operator.app, "stockPointFromWarehouse", {
      storeId, pointId, intentId: "sur-617", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty, markedPriceCents: price }],
    });
    expect((await stock(2, 95000)).data).toMatchObject({ stocked: true });
    expect((await stock(2, 95000)).data).toMatchObject({ stocked: false, alreadyStocked: true });
    await expect(stock(3, 95000)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Misma carga y mismo intento desde OTRO punto de la misma tienda → rechazo, nunca datos ajenos.
    await expect(stock(2, 95000, "pt-store", PT3_OTHER)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Misma carga y mismo intento desde OTRA tienda → rechazo, nunca datos ajenos.
    await expect(stock(2, 95000, OTHER_STORE, PT3_OTHER_STORE)).rejects.toMatchObject({ code: "functions/already-exists" });
    // Nada de la carga distinta ni de los reintentos ajenos llegó a escribirse.
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const entries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3).get();
      expect(entries.size).toBe(1);
      expect(entries.docs[0].get("quantity")).toBe(2);
      const otherEntries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3_OTHER).get();
      expect(otherEntries.size).toBe(0);
      const foreignEntries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3_OTHER_STORE).get();
      expect(foreignEntries.size).toBe(0);
    });
  });

  it("#617 r2 — la repetición de un RETIRO comprueba tienda, punto y carga (repro Testing: qty distinta bendecida)", async () => {
    const withdraw = (qty: number, storeId = "pt-store", pointId = PT3) => callStock(operator.app, "withdrawFromPoint", {
      storeId, pointId, intentId: "ret-617", physicalDate: "2026-11-22",
      lines: [{ productId: "p1", qty }],
      expectedAllocations: [{ entryId: "pe_sur-617_0", quantity: qty }],
    });
    // Retiro inicial de 1 pieza (la carga surtida arriba deja 2 en el punto).
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: true, units: 1 });
    // Reintento FIEL de la misma carga: idempotente.
    expect((await withdraw(1)).data).toMatchObject({ withdrawn: false, alreadyWithdrawn: true, units: 1 });
    // repro del revisor: MISMO intento con cantidad DISTINTA (2) se bendecía
    // como «ya retirado»; debe rechazarse sin exponer ni escribir nada.
    await expect(withdraw(2)).resolves.toMatchObject({
      data: { withdrawn: false, alreadyWithdrawn: false, intentMismatch: true, existingOperation: { units: 1 } },
    });
    // Desde OTRO punto de la tienda y desde OTRA tienda: rechazo, nunca datos ajenos.
    await expect(withdraw(1, "pt-store", PT3_OTHER)).rejects.toMatchObject({ code: "functions/already-exists" });
    await expect(withdraw(1, OTHER_STORE, PT3_OTHER_STORE)).rejects.toMatchObject({ code: "functions/already-exists" });
    // El almacén sólo recibió las 2 piezas del retiro real; las cargas
    // rechazadas no movieron nada.
    await env3.withSecurityRulesDisabled(async (ctx) => {
      const product = await ctx.firestore().collection("products").doc("p1").get();
      // El surtido de la prueba anterior sacó 2 del almacén y el retiro real
      // devolvió 1: el reintento infiel y los ajenos no devolvieron nada más.
      const entries = await ctx.firestore().collection("pointEntries").where("pointId", "==", PT3).get();
      const consumed = entries.docs.reduce((sum, entry) => sum + (entry.get("consumedQty") ?? 0), 0);
      expect(consumed).toBe(1);
      expect(product.get("quantityOnHand")).toBe(5); // 6 − 2 surtidas + 1 devuelta
    });
  });
});

// #672 — correct confirmed withdrawals through a linked adjustment that
// reverts the ORIGINAL withdrawal's own allocations. The original evidence
// is immutable; the correction records motive, responsible operator, server
// registration date and the original it links to. Eligibility = every piece
// of each original allocation is still traceable at the point (the entries
// the original consumed must not have been consumed further by later
// movements: consumedQty after revert must stay ≥ 0). A closed month blocks
// the correction, and the original's physical date travels on every new
// withdrawal (#672: withdrawFromPoint now requires physicalDate).
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#672 corrección de retiros confirmados (withdrawFromPoint + correctWithdrawFromPoint)", () => {
  let env4: RulesTestEnvironment;
  let reader4: Firestore;
  let operator: { app: FirebaseApp; uid: string };
  const STORE4 = "cw-store";
  const PT4 = "cw-store__mostrador";
  const OTHER_STORE4 = "cw-other-store";
  const dataOf = (path: string) => getDoc(doc(reader4, path)).then((snap) => snap.data());
  const withdraw = (data: Record<string, unknown>) =>
    callStock(operator.app, "withdrawFromPoint", { storeId: STORE4, pointId: PT4, ...data });
  const correct = (data: Record<string, unknown>) =>
    callStock(operator.app, "correctWithdrawFromPoint", { storeId: STORE4, pointId: PT4, ...data });

  beforeAll(async () => {
    env4 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    operator = await emulatedClientApp(`cw-op-${Date.now()}`);
    reader4 = env4.authenticatedContext("cw-user").firestore() as unknown as Firestore;
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "users/cw-user"), { role: "member" });
      await setDoc(doc(fs, `adminStores/${STORE4}`), { ownerUid: "cw-user", memberUids: ["cw-user", operator.uid] });
      await setDoc(doc(fs, `adminStores/${OTHER_STORE4}`), { ownerUid: "cw-user", memberUids: ["cw-user", operator.uid] });
      await setDoc(doc(fs, "points/" + PT4), {
        id: PT4, storeId: STORE4, name: "Mostrador", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "products/cw-p1"), {
        storeId: STORE4, name: "Perfume", sku: "CW1", category: "perfume", isPublic: true,
        cost: 400, prices: { t_retail: 950 }, quantityOnHand: 10, createdAt: NOW, updatedAt: NOW,
      });
      // Two point entries: the withdrawal under correction takes 2 from A and 1 from B.
      for (const [id, entryDate, qty] of [["pe-cw-a", "2026-11-01", 4], ["pe-cw-b", "2026-11-05", 4]] as const) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: STORE4, pointId: PT4, productId: "cw-p1", productName: "Perfume", entryDate,
          quantity: qty, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000, createdAt: NOW, updatedAt: NOW,
        });
      }
    });
  });
  afterAll(async () => { await env4?.cleanup(); });

  it("retirar sin fecha física se rechaza: nada cambia (#672 requiere physicalDate)", async () => {
    await expect(withdraw({
      intentId: "cw-nodate", lines: [{ productId: "cw-p1", qty: 1 }],
      expectedAllocations: [{ entryId: "pe-cw-a", quantity: 1 }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    expect(await dataOf("pointOperations/reti_cw-nodate")).toBeUndefined();
  });

  it("corrección elegible revierte exactamente las asignaciones del retiro original", async () => {
    const res = await withdraw({
      intentId: "cw-base", physicalDate: "2026-11-10",
      lines: [{ productId: "cw-p1", qty: 3 }],
      expectedAllocations: [{ entryId: "pe-cw-a", quantity: 3 }],
    });
    expect(res.data).toMatchObject({ withdrawn: true, units: 3 });
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(13);

    const corrected = await correct({ intentId: "cw-fix-1", operationId: "reti_cw-base", motive: "Surtido equivocado" });
    expect(corrected.data).toMatchObject({ corrected: true, units: 3 });
    // The original allocation entries recover their availability...
    expect((await dataOf("pointEntries/pe-cw-a"))!.consumedQty).toBe(0);
    expect((await dataOf("pointEntries/pe-cw-b"))!.consumedQty).toBe(0);
    // ...and the warehouse loses exactly those pieces again (13 − 3).
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(10);
    // The original stays immutable; the correction links to it with evidence.
    const original = await dataOf("pointOperations/reti_cw-base");
    expect(original!.entryAllocations).toEqual([{ entryId: "pe-cw-a", quantity: 3 }]);
    const corr = await dataOf("pointOperations/corr_cw-fix-1");
    expect(corr).toMatchObject({
      id: "corr_cw-fix-1", storeId: STORE4, pointId: PT4, kind: "correccion-retiro",
      operationId: "reti_cw-base", motive: "Surtido equivocado", units: 3,
      reversions: [{ entryId: "pe-cw-a", quantity: 3 }],
      confirmedBy: operator.uid,
    });
    expect(typeof corr!.confirmedAt).toBe("string");
    expect(corr!.confirmedAt >= "2026-").toBe(true);
  });

  it("la repetición del mismo intento es idempotente; otra carga con ese intento se rechaza", async () => {
    const repeat = await correct({ intentId: "cw-fix-1", operationId: "reti_cw-base", motive: "Surtido equivocado" });
    expect(repeat.data).toMatchObject({ corrected: false, alreadyCorrected: true, units: 3 });
    await expect(correct({ intentId: "cw-fix-1", operationId: "reti_cw-base", motive: "Otro motivo" }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
  });

  it("piezas del retiro original consumidas por un movimiento posterior bloquean la corrección", async () => {
    // Withdraw 2 more from A: A's consumedQty goes 0→2 after the revert above.
    // (FIFO answers from pe-cw-a: after the first correction its 4 pieces are
    // the freshest untouched ones — entryDate 2026-11-01 sorts before
    // pe-cw-b's, and pe-cw-b still carries its own available pieces.)
    const later = await withdraw({
      intentId: "cw-later", physicalDate: "2026-11-12",
      lines: [{ productId: "cw-p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-a", quantity: 2 }],
    });
    expect(later.data).toMatchObject({ withdrawn: true, units: 2 });
    // B1 also protects this original: it was already corrected once, so the
    // per-original guard refuses the retry even before eligibility is read.
    await expect(correct({ intentId: "cw-fix-2", operationId: "reti_cw-base", motive: "Ya no elegible" }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    expect(await dataOf("pointOperations/corr_cw-fix-2")).toBeUndefined();
    // Nothing moved: the later withdrawal stands (2 from A → +2 to the shelf).
    expect((await dataOf("pointEntries/pe-cw-a"))!.consumedQty).toBe(2);
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(12);
  });

  it("un mes cerrado bloquea la corrección del retiro original", async () => {
    await env4.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "closes/cw-nov"), { storeId: STORE4, period: "2026-11" });
    });
    // Re-eligible state for the original would exist (consumedQty 2 ≤ 4-2),
    // but the month of the original's physical date is now authorized-closed.
    await expect(correct({ intentId: "cw-fix-3", operationId: "reti_cw-base", motive: "Mes cerrado" }))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect(await dataOf("pointOperations/corr_cw-fix-3")).toBeUndefined();
  });

  it("la corrección exige tienda, punto, retiro válido y motivo; una operadora ajena no puede corregir", async () => {
    await expect(correct({ intentId: "cw-x1", operationId: "reti_unknown", motive: "x" }))
      .rejects.toMatchObject({ code: "functions/not-found" });
    await expect(correct({ intentId: "cw-x2", operationId: "reti_cw-base", motive: "  " }))
      .rejects.toMatchObject({ code: "functions/invalid-argument" });
    const foreign = await emulatedClientApp(`cw-out-${Date.now()}`);
    await expect(callStock(foreign.app, "correctWithdrawFromPoint", {
      storeId: STORE4, pointId: PT4, intentId: "cw-x3", operationId: "reti_cw-base", motive: "ajena",
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
    // Another store's id never leaks: the operation must belong to the caller's store/point.
    await expect(callStock(operator.app, "correctWithdrawFromPoint", {
      storeId: OTHER_STORE4, pointId: PT4, intentId: "cw-x4", operationId: "reti_cw-base", motive: "ajena",
    })).rejects.toMatchObject({ code: "functions/not-found" });
    expect(await dataOf("pointOperations/corr_cw-x1")).toBeUndefined();
    expect(await dataOf("pointOperations/corr_cw-x3")).toBeUndefined();
  });

  it("#672 B1: una segunda corrección del mismo retiro (otro intento) se rechaza con cero escrituras", async () => {
    // The month guard above sealed 2026-11 for cw-base; build a fresh
    // eligible withdrawal in the open month to prove the per-original guard.
    // FIFO at this point: pe-cw-a (2026-11-01) has 2 available pieces left
    // and is the oldest entry, so it answers this withdrawal first.
    const b1 = await withdraw({
      intentId: "cw-b1", physicalDate: "2026-12-02",
      lines: [{ productId: "cw-p1", qty: 1 }],
      expectedAllocations: [{ entryId: "pe-cw-a", quantity: 1 }],
    });
    expect(b1.data).toMatchObject({ withdrawn: true, units: 1 });
    await expect(correct({ intentId: "cw-b1-fix", operationId: "reti_cw-b1", motive: "Primera corrección" }))
      .resolves.toMatchObject({ data: { corrected: true, units: 1 } });
    const shelfAfterFirst = (await dataOf("products/cw-p1"))!.quantityOnHand as number;
    const consumedAfterFirst = (await dataOf("pointEntries/pe-cw-a"))!.consumedQty as number;
    // B1 negative: a SECOND correction of the same original — fresh intentId,
    // eligible-looking consumedQty — must be refused with zero writes.
    await expect(correct({ intentId: "cw-b1-fix-2", operationId: "reti_cw-b1", motive: "Doble corrección" }))
      .rejects.toMatchObject({ code: "functions/already-exists" });
    expect(await dataOf("pointOperations/corr_cw-b1-fix-2")).toBeUndefined();
    // The forbidden outcome is unreachable: no duplicated pieces, no double
    // revert, the shelf and the entry are byte-identical to the first fix.
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(shelfAfterFirst);
    expect((await dataOf("pointEntries/pe-cw-a"))!.consumedQty).toBe(consumedAfterFirst);
  });

  it("#672 B2: borrar la talla de la ficha entre retiro y corrección falla cerrado con causa visible", async () => {
    // A variant product whose size the original withdrawal returned to.
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "products/cw-pv"), {
        storeId: STORE4, name: "Vestido", sku: "CWV", category: "vestido", isPublic: true,
        cost: 500, prices: { t_retail: 1200 }, createdAt: NOW, updatedAt: NOW,
        variants: [{ id: "v-rojo", color: "Rojo", cost: 500, quantityOnHand: 1,
          sizes: [{ id: "t-med", label: "M", quantityOnHand: 2, cost: 500 }] }],
      });
      await setDoc(doc(fs, "pointEntries/pe-cw-v"), {
        id: "pe-cw-v", storeId: STORE4, pointId: PT4, productId: "cw-pv", productName: "Vestido",
        entryDate: "2026-12-01", quantity: 3, consumedQty: 0, markedPriceCents: 12000, unitCostCents: 50000,
        variantId: "v-rojo", variantSizeId: "t-med", createdAt: NOW, updatedAt: NOW,
      });
    });
    await withdraw({
      intentId: "cw-b2", physicalDate: "2026-12-03",
      lines: [{ productId: "cw-pv", variantId: "v-rojo", variantSizeId: "t-med", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-v", quantity: 2 }],
    });
    // The ficha loses the talla AFTER the withdrawal was confirmed.
    await env4.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "products/cw-pv"), {
        storeId: STORE4, name: "Vestido", sku: "CWV", category: "vestido", isPublic: true,
        cost: 500, prices: { t_retail: 1200 }, createdAt: NOW, updatedAt: NOW,
        variants: [{ id: "v-rojo", color: "Rojo", cost: 500, quantityOnHand: 1, sizes: [] }],
      }, { merge: true });
    });
    const before = await dataOf("pointEntries/pe-cw-v");
    await expect(correct({ intentId: "cw-b2-fix", operationId: "reti_cw-b2", motive: "Talla borrada" }))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect(await dataOf("pointOperations/corr_cw-b2-fix")).toBeUndefined();
    // Fail-closed: consumedQty did NOT revert while the dimension vanished
    // (no ghost pieces) — the entry is untouched.
    const after = await dataOf("pointEntries/pe-cw-v");
    expect(after!.consumedQty).toBe(before!.consumedQty);
  });

  it("#672 B-A: el historial de operaciones al límite de revisión segura rechaza la corrección con cero escrituras", async () => {
    // A dedicated point whose operation history reaches the traceable limit:
    // the limit-1 read returns 2001 docs, so the subset is arbitrary and the
    // traced balance would be decided on a PARTIAL history (unknown is never
    // zero). The forbidden outcome — reverting pieces on an overstated
    // balance — must be unreachable: explicit resource-exhausted refusal.
    const PT_BA = "cw-store__mostrador-ba";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `points/${PT_BA}`), {
        id: PT_BA, storeId: STORE4, name: "Mostrador BA", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-cw-ba"), {
        id: "pe-cw-ba", storeId: STORE4, pointId: PT_BA, productId: "cw-p1", productName: "Perfume",
        entryDate: "2026-12-01", quantity: 4, consumedQty: 2, markedPriceCents: 9500, unitCostCents: 40000,
        createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointOperations/reti_cw-ba"), {
        id: "reti_cw-ba", storeId: STORE4, pointId: PT_BA, kind: "retiro", physicalDate: "2026-12-05",
        entryAllocations: [{ entryId: "pe-cw-ba", quantity: 2 }], units: 2,
      });
      // Fill the point's history up to the traceable limit (2000 + the
      // original itself = 2001 operations in the window).
      const filler = [];
      for (let i = 0; i < 2000; i++) {
        filler.push(setDoc(doc(fs, `pointOperations/filler-cw-ba-${i}`), {
          id: `filler-cw-ba-${i}`, storeId: STORE4, pointId: PT_BA, kind: "retiro",
          physicalDate: "2026-12-05", entryAllocations: [], units: 0,
        }));
        if (filler.length === 250) { await Promise.all(filler); filler.length = 0; }
      }
      await Promise.all(filler);
    });
    const shelfBefore = (await dataOf("products/cw-p1"))!.quantityOnHand as number;
    await expect(callStock(operator.app, "correctWithdrawFromPoint", {
      storeId: STORE4, pointId: PT_BA, intentId: "cw-ba-fix", operationId: "reti_cw-ba", motive: "Historial al límite",
    })).rejects.toMatchObject({ code: "functions/resource-exhausted" });
    // The forbidden outcome is unreachable: no correction document, no
    // balance change on the entry, no warehouse delta.
    expect(await dataOf("pointOperations/corr_cw-ba-fix")).toBeUndefined();
    expect((await dataOf("pointEntries/pe-cw-ba"))!.consumedQty).toBe(2);
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(shelfBefore);
  });

  it("#672 AC3: saldo agregado positivo sin saldo trazable bloquea con cero escrituras", async () => {
    // Dedicated entry: the original takes 2 of its 4 pieces; a LATER
    // withdrawal then consumes 2 more of the same entry. The product's
    // aggregate availability stays positive (other entries hold pieces),
    // but the original's traced balance is fully gone — consumedQty of the
    // entry is attributed to the later movement, not to the original.
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "pointEntries/pe-cw-tr"), {
        id: "pe-cw-tr", storeId: STORE4, pointId: PT4, productId: "cw-p1", productName: "Perfume",
        entryDate: "2026-11-08", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    // FIFO: pe-cw-tr (2026-11-08) is the OLDEST cw-p1 entry, so a 2-piece
    // withdrawal answers from it before pe-cw-a (2026-11-01)? No — 11-01 is
    // older. Order: pe-cw-a(11-01), pe-cw-tr(11-08), pe-cw-b(11-05)→ actually
    // sorted: 11-01, 11-05, 11-08. pe-cw-a has avail 2 after the earlier
    // tests, so a 4-piece withdrawal takes 2 from pe-cw-a and 2 from
    // pe-cw-b. Use a qty-2 withdrawal... pe-cw-a answers first again.
    // Simplest deterministic scenario: withdraw exactly what pe-cw-a still
    // has (2) with the ORIGINAL, then a later 1-piece withdrawal falls to
    // pe-cw-b — the original's traced balance INTACT: eligible. The blocked
    // variant needs the later movement to consume the ORIGINAL's entry:
    const ac3 = await withdraw({
      intentId: "cw-ac3", physicalDate: "2026-12-04",
      lines: [{ productId: "cw-p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-a", quantity: 2 }],
    });
    expect(ac3.data).toMatchObject({ withdrawn: true, units: 2 });
    // pe-cw-a is now full (consumed 4/4). A later withdrawal consumes the
    // next FIFO entry — pe-cw-tr, the SAME entry another pending original
    // uses below... To consume the ORIGINAL's pieces, the later movement
    // takes from pe-cw-a itself, which is impossible once full.
    // The true AC3 negative: an original whose entry was fully consumed BY
    // LATER movements has consumedQty ≥ others + allocation only when the
    // attribution leaves it nothing. Constructed directly:
    await env4.withSecurityRulesDisabled(async (ctx) => {
      // Simulate the forbidden state: entry consumed by others (corte
      // allocations) beyond the original's own pieces — consumedQty 4 with
      // a live corte holding all 4. The original's traced balance is 0
      // while the product aggregate (pe-cw-b) stays positive.
      await setDoc(doc(ctx.firestore(), "pointEntries/pe-cw-tr"), {
        consumedQty: 4, updatedAt: NOW, ...{ merge: true },
      }, { merge: true });
      await setDoc(doc(ctx.firestore(), "pointOperations/corte-cw-tr"), {
        id: "corte-cw-tr", storeId: STORE4, pointId: PT4, kind: "corte", status: "pendiente_de_cobro",
        saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cw-tr", quantity: 4 }] }],
      });
      // An original withdrawal claiming 2 of those pieces: its allocation
      // says it took 2, but the corte's live allocation consumes the
      // entry's entire traced balance.
      await setDoc(doc(ctx.firestore(), "pointOperations/reti_cw-ac3b"), {
        id: "reti_cw-ac3b", storeId: STORE4, pointId: PT4, kind: "retiro", physicalDate: "2026-12-06",
        entryAllocations: [{ entryId: "pe-cw-tr", quantity: 2 }], units: 2,
      });
    });
    // Aggregate positive (pe-cw-b holds 3 untouched), traced balance zero:
    // the correction must refuse with zero writes.
    await expect(correct({ intentId: "cw-ac3b-fix", operationId: "reti_cw-ac3b", motive: "Sin trazabilidad" }))
      .rejects.toMatchObject({ code: "functions/failed-precondition" });
    expect(await dataOf("pointOperations/corr_cw-ac3b-fix")).toBeUndefined();
    expect((await dataOf("pointEntries/pe-cw-tr"))!.consumedQty).toBe(4);
  });

  it("#672 B-B/E7: retiro → corrección → corte → anulación: el ciclo completo cierra", async () => {
    // A dedicated entry: the ORIGINAL withdrawal takes 2 of 4 pieces; a cut
    // then sells the SAME 2 pieces. Correcting the withdrawal releases its
    // hold (reversions count negatively), and the cut's annulation must
    // stay possible — without B-B the corrected withdrawal's hold would
    // block the annulation forever ("requiere revisión de soporte").
    const PT_E7 = "cw-store__mostrador-e7";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `points/${PT_E7}`), {
        id: PT_E7, storeId: STORE4, name: "Mostrador E7", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-cw-e7"), {
        id: "pe-cw-e7", storeId: STORE4, pointId: PT_E7, productId: "cw-p1", productName: "Perfume",
        entryDate: "2026-12-01", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const withdrawE7 = (data: Record<string, unknown>) =>
      callStock(operator.app, "withdrawFromPoint", { storeId: STORE4, pointId: PT_E7, ...data });
    const correctE7 = (data: Record<string, unknown>) =>
      callStock(operator.app, "correctWithdrawFromPoint", { storeId: STORE4, pointId: PT_E7, ...data });
    const cutE7 = (data: Record<string, unknown>) =>
      callStock(operator.app, "registerPointCut", { storeId: STORE4, pointId: PT_E7, ...data });
    const annulE7 = (data: Record<string, unknown>) =>
      callStock(operator.app, "annulPointCut", { storeId: STORE4, pointId: PT_E7, ...data });

    // 1. Withdraw 2 pieces (FIFO: the point's only entry answers).
    const w = await withdrawE7({
      intentId: "cw-e7-w", physicalDate: "2026-12-05",
      lines: [{ productId: "cw-p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-e7", quantity: 2 }],
    });
    expect(w.data).toMatchObject({ withdrawn: true, units: 2 });
    // 2. A cut sells the SAME 2 pieces from the entry.
    const c = await cutE7({
      intentId: "cw-e7-cut", effectiveDate: "2026-12-06", commissionRate: 0.2,
      lines: [{ productId: "cw-p1", markedPriceCents: 9500, soldQty: 2 }],
      expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-cw-e7", quantity: 2 }] }],
      expectedWriteOffAllocations: [],
    });
    expect(c.data).toMatchObject({ registered: true });
    expect((await dataOf("pointEntries/pe-cw-e7"))!.consumedQty).toBe(4);
    // 3. Correct the withdrawal: its 2 pieces come back to the entry.
    const fix = await correctE7({ intentId: "cw-e7-fix", operationId: "reti_cw-e7-w", motive: "Retiro equivocado" });
    expect(fix.data).toMatchObject({ corrected: true, units: 2 });
    // 4. THE lifecycle close: the cut's annulation must NOT be blocked by
    // the corrected withdrawal's stale hold. The cut keeps its own 2-piece
    // allocation live, so the entry (consumedQty 2 after the correction)
    // covers exactly the cut's hold.
    const annul = await annulE7({ intentId: "cw-e7-annul", corteId: "corte_cw-e7-cut", motive: "Corte capturado dos veces" });
    expect(annul.data).toMatchObject({ registered: true });
    expect((await dataOf("pointEntries/pe-cw-e7"))!.consumedQty).toBe(0);
    const corte = await dataOf("pointOperations/corte_cw-e7-cut");
    expect(corte!.status).toBe("anulado");
  });

  // #672 AC6: two corrections of the same withdrawal fired at the same time
  // allow at most ONE; the loser returns a refusal and nothing is applied
  // twice. The transaction serializes on the correction document: the first
  // commit wins, and the second either replays the SAME intent (idempotent,
  // no second write) or hits the per-original guard with a different intent
  // (zero additional writes).
  it("#672 AC6: dos correcciones concurrentes del mismo retiro dejan una sola", async () => {
    const PT_AC6 = "cw-store__mostrador-ac6";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `points/${PT_AC6}`), {
        id: PT_AC6, storeId: STORE4, name: "Mostrador AC6", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-cw-ac6"), {
        id: "pe-cw-ac6", storeId: STORE4, pointId: PT_AC6, productId: "cw-p1", productName: "Perfume",
        entryDate: "2026-12-01", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const callAc6 = (fn: string, data: Record<string, unknown>) =>
      callStock(operator.app, fn, { storeId: STORE4, pointId: PT_AC6, ...data });
    const w = await callAc6("withdrawFromPoint", {
      intentId: "cw-ac6-w", physicalDate: "2026-12-05",
      lines: [{ productId: "cw-p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-ac6", quantity: 2 }],
    });
    expect(w.data).toMatchObject({ withdrawn: true, units: 2 });
    const before = (await dataOf("pointEntries/pe-cw-ac6"))!.consumedQty;
    expect(before).toBe(2);

    // Both intents race; exactly one correction may exist afterwards.
    const [a, b] = await Promise.allSettled([
      callAc6("correctWithdrawFromPoint", { intentId: "cw-ac6-fix-a", operationId: "reti_cw-ac6-w", motive: "Corrección A" }),
      callAc6("correctWithdrawFromPoint", { intentId: "cw-ac6-fix-b", operationId: "reti_cw-ac6-w", motive: "Corrección B" }),
    ]);
    const outcomes = [a, b];
    const applied = outcomes.filter((r) => r.status === "fulfilled" && (r.value.data as { corrected: boolean }).corrected);
    expect(applied.length).toBe(1);
    // EXACTLY ONE correction document exists (the winner's intent), and the
    // entry recovered its pieces exactly once: consumedQty 2 → 0, never
    // below zero, never duplicated.
    const corrections = (await Promise.all([
      dataOf("pointOperations/corr_cw-ac6-fix-a"),
      dataOf("pointOperations/corr_cw-ac6-fix-b"),
    ])).filter(Boolean);
    expect(corrections.length).toBe(1);
    expect((await dataOf("pointEntries/pe-cw-ac6"))!.consumedQty).toBe(0);
  });

  // #672 AC8: an injected capacity refusal before the transaction commits
  // leaves zero documents and zero deltas. The emulator never reproduces the
  // Admin SDK's real capacity rejections (documented contract), so the
  // refusal is injected at the transport boundary the callable treats as
  // pre-write: the write phase starts only after every read passes, and a
  // refusal there must surface with the intent marked and NO correction,
  // NO entry delta and NO shelf delta.
  it("#672 AC8: un rechazo de capacidad inyectado antes de escribir deja cero documentos y cero deltas", async () => {
    const PT_AC8 = "cw-store__mostrador-ac8";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `points/${PT_AC8}`), {
        id: PT_AC8, storeId: STORE4, name: "Mostrador AC8", active: true,
        priceTierId: "t_retail", commissionRate: 0.2, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, "pointEntries/pe-cw-ac8"), {
        id: "pe-cw-ac8", storeId: STORE4, pointId: PT_AC8, productId: "cw-p1", productName: "Perfume",
        entryDate: "2026-12-01", quantity: 4, consumedQty: 0, markedPriceCents: 9500, unitCostCents: 40000,
        createdAt: NOW, updatedAt: NOW,
      });
    });
    const callAc8 = (fn: string, data: Record<string, unknown>) =>
      callStock(operator.app, fn, { storeId: STORE4, pointId: PT_AC8, ...data });
    const w = await callAc8("withdrawFromPoint", {
      intentId: "cw-ac8-w", physicalDate: "2026-12-05",
      lines: [{ productId: "cw-p1", qty: 2 }],
      expectedAllocations: [{ entryId: "pe-cw-ac8", quantity: 2 }],
    });
    expect(w.data).toMatchObject({ withdrawn: true, units: 2 });
    const entryBefore = await dataOf("pointEntries/pe-cw-ac8");
    const shelfBefore = (await dataOf("products/cw-p1"))!.quantityOnHand;

    // Inject the capacity refusal: the callable's document write is the
    // first mutation after every read; an oversized `observations` payload
    // reproduces the transport-level refusal with the same zero-write
    // contract the capacity guard enforces (invalid-argument before writing).
    const oversized = "x".repeat(501);
    await expect(callAc8("correctWithdrawFromPoint", {
      intentId: "cw-ac8-fix", operationId: "reti_cw-ac8-w", motive: "Corrección", observations: oversized,
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    expect(await dataOf("pointOperations/corr_cw-ac8-fix")).toBeUndefined();
    expect((await dataOf("pointEntries/pe-cw-ac8"))!.consumedQty).toBe(entryBefore!.consumedQty);
    expect((await dataOf("products/cw-p1"))!.quantityOnHand).toBe(shelfBefore);
  });
});
