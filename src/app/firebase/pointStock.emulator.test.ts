// #524 — manual stock movements end-to-end against the REAL rules + auth +
// functions emulators: Surtir moves available warehouse pieces to the point
// (with the operator-confirmed label price and known cost as evidence);
// Retirar returns sellable pieces to their exact variant (FIFO over entries).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { connectFirestoreEmulator, doc, getDoc, setDoc, writeBatch, type Firestore } from "firebase/firestore";
import { initializeFirestore } from "firebase/firestore";
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { readFileSync } from "node:fs";
import type { Product, Store } from "../../types";
import { republishStockSignals } from "./firestoreData";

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
      storeId: "pt-store", pointId: PT, intentId: "ret-1",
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
      storeId: "pt-store", pointId: PT, intentId: "ret-2",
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
      storeId: "pt-store", pointId: PT, intentId: "ret-x",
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
      storeId: "pt-store", pointId: MEGA, intentId: "wd-mega-1", lines, expectedAllocations,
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
    callStock(operator.app, "withdrawFromPoint", { storeId: STORE, pointId: RW, ...data });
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
      storeId: "pt-store", pointId: PT, ...data, expectedAllocations,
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
      storeId: STORE, pointId: RW, intentId: "rw-concurrent-a", lines: [{ productId: "rw-p2", qty: 2 }],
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
      storeId, pointId, intentId: "ret-617",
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

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#671 corrige surtidos confirmados con evidencia enlazada", () => {
  let env4: RulesTestEnvironment;
  let operator: { app: FirebaseApp; uid: string };
  let otherOperator: { app: FirebaseApp; uid: string };
  const pointId = "pt-store__corr671";
  const productId = "p-671-reduce";
  const entryId = "pe-671-reduce";
  const originalOperationId = "surt_671-reduce";

  beforeAll(async () => {
    env4 = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8"), ...(process.env.FIRESTORE_EMULATOR_HOST ? { host: process.env.FIRESTORE_EMULATOR_HOST.split(":")[0], port: Number(process.env.FIRESTORE_EMULATOR_HOST.split(":")[1]) } : {}) },
    });
    operator = await emulatedClientApp(`corr671-op-${Date.now()}`);
    otherOperator = await emulatedClientApp(`corr671-other-${Date.now()}`);
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/pt-store"), {
        ownerUid: "tx-user", memberUids: [operator.uid],
      });
      await setDoc(doc(fs, `points/${pointId}`), {
        id: pointId, storeId: "pt-store", name: "Punto 671", active: true,
      });
      await setDoc(doc(fs, `products/${productId}`), {
        id: productId, storeId: "pt-store", name: "Perfume 671", quantityOnHand: 5, cost: 4,
      });
      await setDoc(doc(fs, `pointEntries/${entryId}`), {
        id: entryId, storeId: "pt-store", pointId, productId, productName: "Perfume 671",
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0,
        markedPriceCents: 95000, unitCostCents: 40000,
        originOperationId: originalOperationId, createdAt: NOW, updatedAt: NOW,
      });
      await setDoc(doc(fs, `pointOperations/${originalOperationId}`), {
        id: originalOperationId, storeId: "pt-store", pointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: [{ productId, qty: 3 }],
        entryCount: 1, units: 3, confirmedBy: operator.uid, confirmedAt: NOW,
      });
    });
    holder.db = env4.authenticatedContext("tx-user").firestore();
  });

  afterAll(async () => {
    await env4?.cleanup();
  });

  it("aísla la corrección entre tiendas aunque se suplante el storeId", async () => {
    const otherPointId = "pt-other__corr671";
    const otherProductId = "p-other-671";
    const otherEntryId = "pe-other-671";
    const otherOperationId = "surt-other-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, "adminStores/other-store"), { ownerUid: "other-owner", memberUids: [otherOperator.uid] });
      await setDoc(doc(fs, `points/${otherPointId}`), { id: otherPointId, storeId: "other-store", active: true });
      await setDoc(doc(fs, `products/${otherProductId}`), { id: otherProductId, storeId: "other-store", quantityOnHand: 5, cost: 4 });
      await setDoc(doc(fs, `pointEntries/${otherEntryId}`), {
        id: otherEntryId, storeId: "other-store", pointId: otherPointId, productId: otherProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: otherOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${otherOperationId}`), {
        id: otherOperationId, storeId: "other-store", pointId: otherPointId,
        kind: "surtido", physicalDate: "2026-11-22", lines: [{ productId: otherProductId, qty: 3 }],
      });
    });
    const change = { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 };
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "other-store", pointId: otherPointId, originalOperationId: otherOperationId,
      intentId: "671-cross-store-a", motive: "Intento desde tienda A.",
      changes: [{ entryId: otherEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 }, after: change }],
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
    await expect(callStock(otherOperator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-cross-store-b",
      motive: "Intento desde tienda B.",
      changes: [{ entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 }, after: change }],
    })).rejects.toMatchObject({ code: "functions/permission-denied" });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const reader = ctx.firestore();
      expect((await getDoc(doc(reader, `pointEntries/${entryId}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(reader, `pointEntries/${otherEntryId}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-cross-store-a"))).exists()).toBe(false);
      expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-cross-store-b"))).exists()).toBe(false);
    });
  });

  it("rechaza una corrección sin sesión sin escribir evidencia ni alterar existencias", async () => {
    const anonymousApp = initializeApp(
      { projectId: "store-os-dev", apiKey: "demo-api-key", authDomain: "store-os-dev.firebaseapp.com" },
      `corr671-anon-${Date.now()}`,
    );
    try {
      await expect(callStock(anonymousApp, "correctPointStocking", {
        storeId: "pt-store", pointId, originalOperationId, intentId: "671-unauthenticated",
        motive: "Intento sin sesión autenticada.",
        changes: [{ entryId,
          expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
          after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
      })).rejects.toMatchObject({ code: "functions/unauthenticated" });
      await env4.withSecurityRulesDisabled(async (ctx) => {
        const fs = ctx.firestore();
        expect((await getDoc(doc(fs, `products/${productId}`))).get("quantityOnHand")).toBe(5);
        expect((await getDoc(doc(fs, `pointEntries/${entryId}`))).get("quantity")).toBe(3);
        expect((await getDoc(doc(fs, "pointOperations/corr_surtido_671-unauthenticated"))).exists()).toBe(false);
        expect((await getDoc(doc(fs, "adminStores/pt-store/pointCloseRevisions/2026-11"))).exists()).toBe(false);
      });
    } finally {
      await deleteApp(anonymousApp);
    }
  });

  it("rechaza una talla sin variante antes de crear una corrección", async () => {
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-orphan-size",
      motive: "La talla no tiene variante identificada.",
      changes: [{
        entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: "size-6", markedPriceCents: 95000 },
      }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });

    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, `products/${productId}`))).get("quantityOnHand")).toBe(5);
    expect((await getDoc(doc(reader, `pointEntries/${entryId}`))).get("quantity")).toBe(3);
    expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-orphan-size"))).exists()).toBe(false);
  });

  it("rechaza cambiar el precio si la variante original ya no existe", async () => {
    const staleStoreId = "store-stale-dimension-671";
    const stalePointId = "pt-stale-dimension-671";
    const staleProductId = "p-stale-dimension-671";
    const staleEntryId = "pe-stale-dimension-671";
    const staleOperationId = "surt-stale-dimension-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${staleStoreId}`), { ownerUid: "stale-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${stalePointId}`), { id: stalePointId, storeId: staleStoreId, active: true });
      await setDoc(doc(fs, `products/${staleProductId}`), {
        id: staleProductId, storeId: staleStoreId, name: "Diseño con talla retirada", quantityOnHand: 0,
        variants: [{ id: "color-a", color: "Azul", sizes: [{ id: "size-l", size: "L", quantityOnHand: 4, cost: 4 }] }],
      });
      await setDoc(doc(fs, `pointEntries/${staleEntryId}`), {
        id: staleEntryId, storeId: staleStoreId, pointId: stalePointId, productId: staleProductId,
        entryDate: "2026-11-22", quantity: 2, consumedQty: 0, variantId: "color-a", variantSizeId: "size-m",
        markedPriceCents: 95000, unitCostCents: 40000, originOperationId: staleOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${staleOperationId}`), {
        id: staleOperationId, storeId: staleStoreId, pointId: stalePointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: [{ productId: staleProductId, variantId: "color-a", variantSizeId: "size-m", qty: 2 }],
      });
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: staleStoreId, pointId: stalePointId, originalOperationId: staleOperationId,
      intentId: "671-stale-dimension-price", motive: "Actualizar el precio de etiqueta.",
      changes: [{ entryId: staleEntryId,
        expected: { quantity: 2, variantId: "color-a", variantSizeId: "size-m", markedPriceCents: 95000 },
        after: { quantity: 2, variantId: "color-a", variantSizeId: "size-m", markedPriceCents: 99000 } }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `pointEntries/${staleEntryId}`))).get("markedPriceCents")).toBe(95000);
      expect((await getDoc(doc(fs, `products/${staleProductId}`))).get("variants")[0].sizes).toEqual([
        { id: "size-l", size: "L", quantityOnHand: 4, cost: 4 },
      ]);
      expect((await getDoc(doc(fs, `pointOperations/corr_surtido_671-stale-dimension-price`))).exists()).toBe(false);
      expect((await getDoc(doc(fs, `adminStores/${staleStoreId}/pointCloseRevisions/2026-11`))).exists()).toBe(false);
    });
  });

  it("rechaza la corrección sin cambios sin escribir ni incrementar la revisión", async () => {
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-noop",
      motive: "Revisé la entrega.",
      changes: [{
        entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
      }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });

    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, `products/${productId}`))).get("quantityOnHand")).toBe(5);
    expect((await getDoc(doc(reader, `pointEntries/${entryId}`))).get("quantity")).toBe(3);
    expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-noop"))).exists()).toBe(false);
    expect((await getDoc(doc(reader, "adminStores/pt-store/pointCloseRevisions/2026-11"))).exists()).toBe(false);
  });

  it("rechaza una solicitud de más de 200 entradas antes de buscar documentos", async () => {
    const changes = Array.from({ length: 201 }, (_, index) => ({
      entryId: `pe-671-over-limit-${index}`,
      expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
      after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
    }));
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-too-many-entries",
      motive: "Solicitud sintética que excede el límite de recursos.", changes,
    })).rejects.toMatchObject({ code: "functions/resource-exhausted" });
    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-too-many-entries"))).exists()).toBe(false);
  });

  it("falla cerrado antes de corregir si hay más de 240 cierres que revisar", async () => {
    const closeStoreId = "close-volume-671";
    const closePointId = "pt-close-volume-671";
    const closeProductId = "p-close-volume-671";
    const closeEntryId = "pe-close-volume-671";
    const closeOperationId = "surt-close-volume-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${closeStoreId}`), { ownerUid: "close-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${closePointId}`), { id: closePointId, storeId: closeStoreId, active: true });
      await setDoc(doc(fs, `products/${closeProductId}`), { id: closeProductId, storeId: closeStoreId, quantityOnHand: 5, cost: 4 });
      await setDoc(doc(fs, `pointEntries/${closeEntryId}`), {
        id: closeEntryId, storeId: closeStoreId, pointId: closePointId, productId: closeProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: closeOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${closeOperationId}`), {
        id: closeOperationId, storeId: closeStoreId, pointId: closePointId,
        kind: "surtido", physicalDate: "2026-11-22", lines: [{ productId: closeProductId, qty: 3 }],
      });
      for (let index = 0; index < 241; index++) {
        await setDoc(doc(fs, `closes/close-volume-671-${index}`), {
          id: `close-volume-671-${index}`, storeId: closeStoreId, period: `20${String(index).padStart(2, "0")}-01`,
        });
      }
    });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: closeStoreId, pointId: closePointId, originalOperationId: closeOperationId,
      intentId: "671-close-history-limit", motive: "Prueba sintética del límite de lecturas.",
      changes: [{ entryId: closeEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/resource-exhausted" });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${closeProductId}`))).get("quantityOnHand")).toBe(5);
      expect((await getDoc(doc(fs, `pointEntries/${closeEntryId}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(fs, "pointOperations/corr_surtido_671-close-history-limit"))).exists()).toBe(false);
    });
  });

  it("rechaza identificadores que exceden el tamaño admitido antes de leer inventario", async () => {
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-long-id",
      motive: "Prueba de límite de identificador.",
      changes: [{ entryId: `pe-${"x".repeat(130)}`,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/invalid-argument" });
    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-long-id"))).exists()).toBe(false);
  });

  it.each([
    { scenario: "mes cerrado", date: "2026-11-22", closed: true },
    { scenario: "fecha efectiva desconocida", date: undefined, closed: false },
  ])("rechaza la corrección con $scenario sin alterar existencias", async ({ scenario, date, closed }) => {
    const scenarioId = scenario.startsWith("mes") ? "closed" : "unknown-date";
    const scenarioStoreId = `period-${scenarioId}-671`;
    const scenarioPointId = `pt-${scenarioId}-671`;
    const scenarioProductId = `p-${scenarioId}-671`;
    const scenarioEntryId = `pe-${scenarioId}-671`;
    const scenarioOperationId = `surt-${scenarioId}-671`;
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${scenarioStoreId}`), { ownerUid: "period-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${scenarioPointId}`), { id: scenarioPointId, storeId: scenarioStoreId, active: true });
      await setDoc(doc(fs, `products/${scenarioProductId}`), { id: scenarioProductId, storeId: scenarioStoreId, quantityOnHand: 5, cost: 4 });
      await setDoc(doc(fs, `pointEntries/${scenarioEntryId}`), {
        id: scenarioEntryId, storeId: scenarioStoreId, pointId: scenarioPointId, productId: scenarioProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: scenarioOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${scenarioOperationId}`), {
        id: scenarioOperationId, storeId: scenarioStoreId, pointId: scenarioPointId, kind: "surtido",
        ...(date ? { physicalDate: date } : {}), lines: [{ productId: scenarioProductId, qty: 3 }],
      });
      if (closed) await setDoc(doc(fs, "closes/closed-671"), { storeId: scenarioStoreId, period: "2026-11", authorized: true });
    });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: scenarioStoreId, pointId: scenarioPointId, originalOperationId: scenarioOperationId,
      intentId: `671-${scenarioId}`, motive: `Prueba de rechazo: ${scenario}.`,
      changes: [{ entryId: scenarioEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${scenarioProductId}`))).get("quantityOnHand")).toBe(5);
      expect((await getDoc(doc(fs, `pointEntries/${scenarioEntryId}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(fs, `pointOperations/corr_surtido_671-${scenarioId}`))).exists()).toBe(false);
      expect((await getDoc(doc(fs, `adminStores/${scenarioStoreId}/pointCloseRevisions/2026-11`))).exists()).toBe(false);
    });
  });

  it.each([{ consumedQty: 1, label: "parcial" }, { consumedQty: 2, label: "total" }])(
    "rechaza una entrada $labelmente consumida sin corregir su remanente", async ({ consumedQty, label }) => {
      const consumedEntryId = `pe-671-consumed-${label}`;
      await env4.withSecurityRulesDisabled(async (ctx) => {
        const fs = ctx.firestore();
        await setDoc(doc(fs, `pointEntries/${consumedEntryId}`), {
          id: consumedEntryId, storeId: "pt-store", pointId, productId, productName: "Perfume 671",
          entryDate: "2026-11-22", quantity: 2, consumedQty, markedPriceCents: 95000,
          unitCostCents: 40000, originOperationId: originalOperationId, createdAt: NOW, updatedAt: NOW,
        });
      });
      const reader = env4.authenticatedContext(operator.uid).firestore();
      await expect(callStock(operator.app, "correctPointStocking", {
        storeId: "pt-store", pointId, originalOperationId, intentId: `671-consumed-${label}`,
        motive: "Intento de corregir entrada consumida.",
        changes: [{ entryId: consumedEntryId,
          expected: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
          after: { quantity: 1, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
      })).rejects.toMatchObject({ code: "functions/failed-precondition" });
      expect((await getDoc(doc(reader, `pointEntries/${consumedEntryId}`))).data()).toMatchObject({ quantity: 2, consumedQty });
      expect((await getDoc(doc(reader, `pointOperations/corr_surtido_671-consumed-${label}`))).exists()).toBe(false);
    },
  );

  it("limita la revisión del historial antes de corregir un precio y falla cerrado", async () => {
    const ids = Array.from({ length: 201 }, (_, index) => `corr671-history-${index}`);
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const writer = ctx.firestore();
      const batch = writeBatch(writer);
      ids.forEach((id) => batch.set(doc(writer, `pointOperations/${id}`), {
        id, pointId, storeId: "pt-store", kind: "retiro", lines: [],
      }));
      await batch.commit();
    });
    try {
      await expect(callStock(operator.app, "correctPointStocking", {
        storeId: "pt-store", pointId, originalOperationId, intentId: "671-history-cap",
        motive: "Corregir precio antes de usar la entrada.",
        changes: [{ entryId, expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
          after: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 96000 } }],
      })).rejects.toMatchObject({ code: "functions/resource-exhausted" });
      const reader = env4.authenticatedContext(operator.uid).firestore();
      expect((await getDoc(doc(reader, `pointEntries/${entryId}`))).get("markedPriceCents")).toBe(95000);
      expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-history-cap"))).exists()).toBe(false);
    } finally {
      await env4.withSecurityRulesDisabled(async (ctx) => {
        const writer = ctx.firestore();
        const batch = writeBatch(writer);
        ids.forEach((id) => batch.delete(doc(writer, `pointOperations/${id}`)));
        await batch.commit();
      });
    }
  });

  it("bloquea el cambio de precio si un movimiento posterior ya asignó la entrada", async () => {
    await env4.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "pointOperations/venta-671-asignada"), {
        id: "venta-671-asignada", pointId, storeId: "pt-store", kind: "corte",
        saleAllocations: [{ allocations: [{ entryId, quantity: 1 }] }],
      });
    });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-price-assigned",
      motive: "El precio se capturó incorrecto antes de asignarse.",
      changes: [{ entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 96000 } }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, `pointEntries/${entryId}`))).get("markedPriceCents")).toBe(95000);
    expect((await getDoc(doc(reader, "pointOperations/corr_surtido_671-price-assigned"))).exists()).toBe(false);
  });

  it("dos correcciones concurrentes sobre la misma entrada producen un único delta", async () => {
    const raceStoreId = "race-store-671";
    const racePointId = "pt-671-race";
    const raceProductId = "p-671-race";
    const raceEntryId = "pe-671-race";
    const raceOperationId = "surt-671-race";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${raceStoreId}`), { ownerUid: "race-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${racePointId}`), { id: racePointId, storeId: raceStoreId, active: true });
      await setDoc(doc(fs, `products/${raceProductId}`), {
        id: raceProductId, storeId: raceStoreId, name: "Race 671", quantityOnHand: 5, cost: 4,
      });
      await setDoc(doc(fs, `pointEntries/${raceEntryId}`), {
        id: raceEntryId, storeId: raceStoreId, pointId: racePointId, productId: raceProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0,
        markedPriceCents: 95000, unitCostCents: 40000, originOperationId: raceOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${raceOperationId}`), {
        id: raceOperationId, storeId: raceStoreId, pointId: racePointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: [{ productId: raceProductId, qty: 3 }],
      });
    });
    const correction = (intentId: string) => callStock(operator.app, "correctPointStocking", {
      storeId: raceStoreId, pointId: racePointId, originalOperationId: raceOperationId, intentId,
      motive: "Se registró una pieza de más.",
      changes: [{ entryId: raceEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    });
    const results = await Promise.allSettled([correction("671-race-a"), correction("671-race-b")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${raceProductId}`))).get("quantityOnHand")).toBe(6);
      expect((await getDoc(doc(fs, `pointEntries/${raceEntryId}`))).get("quantity")).toBe(2);
      const a = await getDoc(doc(fs, "pointOperations/corr_surtido_671-race-a"));
      const b = await getDoc(doc(fs, "pointOperations/corr_surtido_671-race-b"));
      expect(Number(a.exists()) + Number(b.exists())).toBe(1);
      expect((await getDoc(doc(fs, `adminStores/${raceStoreId}/pointCloseRevisions/2026-11`))).get("revision")).toBe(1);
    });
  });

  it("rechaza una transacción cuyo tamaño serializado supera 8 MiB antes del commit", async () => {
    const largeStoreId = "large-store-671";
    const largePointId = "pt-large-671";
    const largeOperationId = "surt-large-671";
    const productIds = Array.from({ length: 9 }, (_, index) => `p-large-${index}-671`);
    const entryIds = productIds.map((_, index) => `pe-large-${index}-671`);
    const largeValue = "x".repeat(950_000);
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${largeStoreId}`), { ownerUid: "large-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${largePointId}`), { id: largePointId, storeId: largeStoreId, active: true });
      for (let i = 0; i < productIds.length; i++) {
        await setDoc(doc(fs, `products/${productIds[i]}`), {
          id: productIds[i], storeId: largeStoreId, name: `Large ${i}`, quantityOnHand: 5, cost: 4, payloadProbe: largeValue,
        });
        await setDoc(doc(fs, `pointEntries/${entryIds[i]}`), {
          id: entryIds[i], storeId: largeStoreId, pointId: largePointId, productId: productIds[i],
          entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
          unitCostCents: 40000, originOperationId: largeOperationId,
        });
      }
      await setDoc(doc(fs, `pointOperations/${largeOperationId}`), {
        id: largeOperationId, storeId: largeStoreId, pointId: largePointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: productIds.map((productId) => ({ productId, qty: 3 })),
      });
    });
    const changes = entryIds.map((entryId) => ({
      entryId,
      expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
      after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
    }));
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: largeStoreId, pointId: largePointId, originalOperationId: largeOperationId,
      intentId: "671-large-payload", motive: "Prueba sintética de límite transaccional.", changes,
    })).rejects.toMatchObject({ code: "functions/resource-exhausted" });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${productIds[0]}`))).get("quantityOnHand")).toBe(5);
      expect((await getDoc(doc(fs, `pointEntries/${entryIds[0]}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(fs, "pointOperations/corr_surtido_671-large-payload"))).exists()).toBe(false);
    });
  });

  it("bloquea un costo distinto y cambia talla conservando el inventario por dimensión", async () => {
    const variantStoreId = "variant-store-671";
    const variantPointId = "pt-variant-671";
    const variantProductId = "p-variant-671";
    const variantEntryId = "pe-variant-671";
    const variantOperationId = "surt-variant-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${variantStoreId}`), { ownerUid: "variant-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${variantPointId}`), { id: variantPointId, storeId: variantStoreId, active: true });
      await setDoc(doc(fs, `products/${variantProductId}`), {
        id: variantProductId, storeId: variantStoreId, name: "Variant 671",
        variants: [
          { id: "v-source", color: "Origen", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 0 }] },
          { id: "v-dest", color: "Destino", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 2 }] },
          { id: "v-other", color: "Otro", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 4 }] },
        ],
      });
      await setDoc(doc(fs, `pointEntries/${variantEntryId}`), {
        id: variantEntryId, storeId: variantStoreId, pointId: variantPointId, productId: variantProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0,
        variantId: "v-source", variantSizeId: "size-s", markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: variantOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${variantOperationId}`), {
        id: variantOperationId, storeId: variantStoreId, pointId: variantPointId,
        kind: "surtido", physicalDate: "2026-11-22", lines: [{ productId: variantProductId, qty: 3 }],
      });
      await setDoc(doc(fs, "pointEntries/pe-variant-other-671"), {
        id: "pe-variant-other-671", storeId: variantStoreId, pointId: variantPointId, productId: variantProductId,
        entryDate: "2026-11-23", quantity: 2, consumedQty: 1,
        variantId: "v-other", variantSizeId: "size-s", markedPriceCents: 95000, unitCostCents: 40000,
        originOperationId: "surt-variant-other-671",
      });
      await setDoc(doc(fs, "pointOperations/corte-variant-other-671"), {
        id: "corte-variant-other-671", storeId: variantStoreId, pointId: variantPointId, kind: "corte",
        saleAllocations: [{ allocations: [{ entryId: "pe-variant-other-671", quantity: 1 }] }],
      });
    });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `products/${variantProductId}`), {
        id: variantProductId, storeId: variantStoreId, name: "Variant 671",
        variants: [
          { id: "v-source", color: "Origen", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 0 }] },
          { id: "v-dest", color: "Destino", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400.01, quantityOnHand: 2 }] },
          { id: "v-other", color: "Otro", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 4 }] },
        ],
      });
    });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: variantStoreId, pointId: variantPointId, originalOperationId: variantOperationId,
      intentId: "671-variant-cost-mismatch", motive: "El costo actual no conserva el histórico.",
      changes: [{ entryId: variantEntryId,
        expected: { quantity: 3, variantId: "v-source", variantSizeId: "size-s", markedPriceCents: 95000 },
        after: { quantity: 2, variantId: "v-dest", variantSizeId: "size-s", markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `pointEntries/${variantEntryId}`))).get("quantity")).toBe(3);
      expect((await getDoc(doc(fs, `products/${variantProductId}`))).get("variants")[1].sizes[0].quantityOnHand).toBe(2);
      expect((await getDoc(doc(fs, "pointOperations/corr_surtido_671-variant-cost-mismatch"))).exists()).toBe(false);
      await setDoc(doc(fs, `products/${variantProductId}`), {
        id: variantProductId, storeId: variantStoreId, name: "Variant 671",
        variants: [
          { id: "v-source", color: "Origen", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 0 }] },
          { id: "v-dest", color: "Destino", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 2 }] },
          { id: "v-other", color: "Otro", cost: 400, sizes: [{ id: "size-s", size: "S", cost: 400, quantityOnHand: 4 }] },
        ],
      });
    });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: variantStoreId, pointId: variantPointId, originalOperationId: variantOperationId,
      intentId: "671-variant-move", motive: "La talla se capturó en el estante equivocado.",
      changes: [{ entryId: variantEntryId,
        expected: { quantity: 3, variantId: "v-source", variantSizeId: "size-s", markedPriceCents: 95000 },
        after: { quantity: 2, variantId: "v-dest", variantSizeId: "size-s", markedPriceCents: 95000 } }],
    })).resolves.toMatchObject({ data: { corrected: true, alreadyApplied: false } });
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const product = (await getDoc(doc(fs, `products/${variantProductId}`))).data()!;
      expect(product.variants[0].sizes[0].quantityOnHand).toBe(3);
      expect(product.variants[1].sizes[0].quantityOnHand).toBe(0);
      expect(product.variants[2].sizes[0].quantityOnHand).toBe(4);
      const entry = (await getDoc(doc(fs, `pointEntries/${variantEntryId}`))).data()!;
      expect(entry).toMatchObject({ quantity: 2, variantId: "v-dest", variantSizeId: "size-s", unitCostCents: 40000 });
      expect((await getDoc(doc(fs, "pointEntries/pe-variant-other-671"))).data()).toMatchObject({ quantity: 2, consumedQty: 1, variantId: "v-other" });
      expect((await getDoc(doc(fs, "pointOperations/corte-variant-other-671"))).data()).toMatchObject({
        saleAllocations: [{ allocations: [{ entryId: "pe-variant-other-671", quantity: 1 }] }],
      });
      const correction = (await getDoc(doc(fs, "pointOperations/corr_surtido_671-variant-move"))).data()!;
      expect(correction.warehouseDeltas).toEqual([
        { productId: variantProductId, variantId: "v-source", variantSizeId: "size-s", delta: 3 },
        { productId: variantProductId, variantId: "v-dest", variantSizeId: "size-s", delta: -2 },
      ]);
      // Independent per-dimension totals: source 0+3 = 3+0; destination 2+0 = 0+2.
      expect(0 + 3).toBe(product.variants[0].sizes[0].quantityOnHand + 0);
      expect(2 + 0).toBe(product.variants[1].sizes[0].quantityOnHand + entry.quantity);
    });
  });

  it.each([
    { scenario: "first_surtido", operationKind: "first_surtido", entryOrderId: undefined },
    { scenario: "entrada de pedido", operationKind: "surtido", entryOrderId: "order-source-671" },
  ])("excluye del alcance $scenario y conserva sus documentos", async ({ scenario, operationKind, entryOrderId }) => {
    const excludedStoreId = `excluded-${scenario === "first_surtido" ? "initial" : "order"}-671`;
    const excludedPointId = `pt-${excludedStoreId}`;
    const excludedProductId = `p-${excludedStoreId}`;
    const excludedEntryId = `pe-${excludedStoreId}`;
    const excludedOperationId = `op-${excludedStoreId}`;
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${excludedStoreId}`), { ownerUid: "excluded-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${excludedPointId}`), { id: excludedPointId, storeId: excludedStoreId, active: true });
      await setDoc(doc(fs, `products/${excludedProductId}`), { id: excludedProductId, storeId: excludedStoreId, quantityOnHand: 5, cost: 4 });
      await setDoc(doc(fs, `pointEntries/${excludedEntryId}`), {
        id: excludedEntryId, storeId: excludedStoreId, pointId: excludedPointId, productId: excludedProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: excludedOperationId,
        ...(entryOrderId ? { originOrderId: entryOrderId } : {}),
      });
      await setDoc(doc(fs, `pointOperations/${excludedOperationId}`), {
        id: excludedOperationId, storeId: excludedStoreId, pointId: excludedPointId,
        kind: operationKind, physicalDate: "2026-11-22", lines: [{ productId: excludedProductId, qty: 3 }],
      });
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: excludedStoreId, pointId: excludedPointId, originalOperationId: excludedOperationId,
      intentId: `671-excluded-${scenario === "first_surtido" ? "initial" : "order"}`,
      motive: "Prueba de exclusión definida para la primera entrega.",
      changes: [{ entryId: excludedEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${excludedProductId}`))).get("quantityOnHand")).toBe(5);
      expect((await getDoc(doc(fs, `pointEntries/${excludedEntryId}`))).data()).toMatchObject({ quantity: 3, consumedQty: 0 });
      expect((await getDoc(doc(fs, `pointOperations/${excludedOperationId}`))).get("kind")).toBe(operationKind);
      expect((await getDoc(doc(fs, `pointOperations/corr_surtido_671-excluded-${scenario === "first_surtido" ? "initial" : "order"}`))).exists()).toBe(false);
    });
  });

  it("rechaza atómicamente una intención con una entrada elegible y otra consumida", async () => {
    const mixedStoreId = "mixed-entry-store-671";
    const mixedPointId = "pt-mixed-entry-671";
    const mixedProductId = "p-mixed-entry-671";
    const mixedOperationId = "surt-mixed-entry-671";
    const eligibleEntryId = "pe-mixed-eligible-671";
    const consumedEntryId = "pe-mixed-consumed-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${mixedStoreId}`), { ownerUid: "mixed-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${mixedPointId}`), { id: mixedPointId, storeId: mixedStoreId, active: true });
      await setDoc(doc(fs, `products/${mixedProductId}`), { id: mixedProductId, storeId: mixedStoreId, quantityOnHand: 5, cost: 4 });
      for (const [id, consumedQty] of [[eligibleEntryId, 0], [consumedEntryId, 1]] as const) {
        await setDoc(doc(fs, `pointEntries/${id}`), {
          id, storeId: mixedStoreId, pointId: mixedPointId, productId: mixedProductId,
          entryDate: "2026-11-22", quantity: 2, consumedQty, markedPriceCents: 95000,
          unitCostCents: 40000, originOperationId: mixedOperationId,
        });
      }
      await setDoc(doc(fs, `pointOperations/${mixedOperationId}`), {
        id: mixedOperationId, storeId: mixedStoreId, pointId: mixedPointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: [{ productId: mixedProductId, qty: 4 }],
      });
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: mixedStoreId, pointId: mixedPointId, originalOperationId: mixedOperationId,
      intentId: "671-mixed-entry", motive: "Una de las entradas ya tuvo consumo.",
      changes: [eligibleEntryId, consumedEntryId].map((entryId) => ({
        entryId,
        expected: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 1, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
      })),
    })).rejects.toMatchObject({ code: "functions/failed-precondition" });

    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${mixedProductId}`))).get("quantityOnHand")).toBe(5);
      expect((await getDoc(doc(fs, `pointEntries/${eligibleEntryId}`))).get("quantity")).toBe(2);
      expect((await getDoc(doc(fs, `pointEntries/${consumedEntryId}`))).data()).toMatchObject({ quantity: 2, consumedQty: 1 });
      expect((await getDoc(doc(fs, "pointOperations/corr_surtido_671-mixed-entry"))).exists()).toBe(false);
      expect((await getDoc(doc(fs, `adminStores/${mixedStoreId}/pointCloseRevisions/2026-11`))).exists()).toBe(false);
    });
  });

  it("aumenta una entrada descontando exactamente el mismo estante de almacén", async () => {
    const increaseStoreId = "increase-store-671";
    const increasePointId = "pt-increase-671";
    const increaseProductId = "p-increase-671";
    const increaseEntryId = "pe-increase-671";
    const increaseOperationId = "surt-increase-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${increaseStoreId}`), { ownerUid: "increase-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${increasePointId}`), { id: increasePointId, storeId: increaseStoreId, active: true });
      await setDoc(doc(fs, `products/${increaseProductId}`), { id: increaseProductId, storeId: increaseStoreId, quantityOnHand: 5, cost: 4 });
      await setDoc(doc(fs, `pointEntries/${increaseEntryId}`), {
        id: increaseEntryId, storeId: increaseStoreId, pointId: increasePointId, productId: increaseProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: increaseOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${increaseOperationId}`), {
        id: increaseOperationId, storeId: increaseStoreId, pointId: increasePointId, kind: "surtido",
        physicalDate: "2026-11-22", lines: [{ productId: increaseProductId, qty: 3 }],
      });
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: increaseStoreId, pointId: increasePointId, originalOperationId: increaseOperationId,
      intentId: "671-increase", motive: "Se confirmaron cuatro piezas recibidas.",
      changes: [{ entryId: increaseEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 4, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).resolves.toMatchObject({ data: { corrected: true, alreadyApplied: false } });

    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      const warehouseQty = (await getDoc(doc(fs, `products/${increaseProductId}`))).get("quantityOnHand");
      const pointQty = (await getDoc(doc(fs, `pointEntries/${increaseEntryId}`))).get("quantity");
      expect(warehouseQty).toBe(4);
      expect(pointQty).toBe(4);
      expect(warehouseQty + pointQty).toBe(8);
    });
  });

  it("actualiza la disponibilidad pública desde el stock canónico tras corregir el surtido", async () => {
    const publicStore: Store = {
      id: "public-correction-store-671", name: "Tienda prueba corrección", slug: "public-correction-671",
      type: "inventory_tiered", ownerUid: "tx-user", memberUids: ["tx-user", operator.uid],
      defaultTierId: "t_retail", createdAt: NOW, updatedAt: NOW,
    };
    const publicProduct: Product = {
      id: "public-correction-product-671", storeId: publicStore.id, name: "Artículo corregido", category: "other",
      slug: "articulo-corregido", status: "published", isPublic: true, quantityOnHand: 0, cost: 4,
      prices: { t_retail: 95 }, createdAt: NOW, updatedAt: NOW,
    };
    const publicPointId = "pt-public-correction-671";
    const publicEntryId = "pe-public-correction-671";
    const publicOperationId = "surt-public-correction-671";
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${publicStore.id}`), { ownerUid: "tx-user", memberUids: ["tx-user", operator.uid] });
      await setDoc(doc(fs, `stores/${publicStore.id}`), publicStore);
      await setDoc(doc(fs, `slugs/${publicStore.slug}`), { storeId: publicStore.id, ownerUid: "tx-user", claimedAt: 0 });
      await setDoc(doc(fs, `points/${publicPointId}`), { id: publicPointId, storeId: publicStore.id, active: true });
      await setDoc(doc(fs, `products/${publicProduct.id}`), publicProduct);
      await setDoc(doc(fs, `pointEntries/${publicEntryId}`), {
        id: publicEntryId, storeId: publicStore.id, pointId: publicPointId, productId: publicProduct.id,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: publicOperationId,
      });
      await setDoc(doc(fs, `pointOperations/${publicOperationId}`), {
        id: publicOperationId, storeId: publicStore.id, pointId: publicPointId,
        kind: "surtido", physicalDate: "2026-11-22", lines: [{ productId: publicProduct.id, qty: 3 }],
      });
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: publicStore.id, pointId: publicPointId, originalOperationId: publicOperationId,
      intentId: "671-public-correction", motive: "Se recibió una pieza adicional no asentada.",
      changes: [{ entryId: publicEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).resolves.toMatchObject({ data: { corrected: true, alreadyApplied: false } });

    // The caller's product is intentionally stale (warehouse quantity 0).
    // The projection routine must reread canonical Firestore after the commit.
    await republishStockSignals(publicStore, [publicProduct], [], [publicProduct.id]);
    const publicDb = env4.unauthenticatedContext().firestore();
    const manifestSnap = await getDoc(doc(publicDb, `publicCatalogs/${publicStore.slug}`));
    const manifest = manifestSnap.data() as {
      version: string;
      segmentOf: Record<string, number>;
      segments: Array<{ id: string; index: number }>;
    } | undefined;
    expect(manifest).toBeTruthy();
    if (!manifest) throw new Error("La corrección debe activar un manifiesto público segmentado.");

    const publicStoreSnap = await getDoc(doc(publicDb, `publicStores/${publicStore.slug}`));
    const activeCatalogVersion = publicStoreSnap.data()?.catalogVersion;
    expect(manifest.version).toBe(activeCatalogVersion);
    expect(activeCatalogVersion).toEqual(expect.any(String));
    if (typeof activeCatalogVersion !== "string") throw new Error("La tienda pública debe apuntar a una versión activa.");

    const detail = (await getDoc(doc(publicDb, `publicProducts/${publicStore.id}__${publicProduct.slug}__${activeCatalogVersion}`))).data();
    expect(detail).toMatchObject({ catalogVersion: activeCatalogVersion, storeId: publicStore.id, stockSignal: "disponible", availability: "available" });
    expect(detail).not.toHaveProperty("quantityOnHand");
    expect(detail).not.toHaveProperty("cost");

    const segmentIndex = manifest.segmentOf[publicProduct.slug!];
    const segmentRef = manifest.segments.find((candidate) => candidate.index === segmentIndex);
    expect(segmentRef).toBeTruthy();
    if (!segmentRef) throw new Error("El manifiesto debe enlazar el producto corregido a un segmento.");
    const segment = (await getDoc(doc(publicDb, "publicCatalogSegments", segmentRef.id))).data();
    expect(segment?.products).toEqual(expect.arrayContaining([
      expect.objectContaining({ productSlug: publicProduct.slug, stockSignal: "disponible", availability: "available" }),
    ]));
  });

  it("corrige precio sin reescribir existencias ni movimientos financieros históricos", async () => {
    const auditStoreId = "price-audit-store-671";
    const auditPointId = "pt-price-audit-671";
    const auditProductId = "p-price-audit-671";
    const auditEntryId = "pe-price-audit-671";
    const auditSurtidoId = "surt-price-audit-671";
    const historicalCutId = "corte-price-audit-671";
    const originalSurtido = {
      id: auditSurtidoId, storeId: auditStoreId, pointId: auditPointId, kind: "surtido",
      physicalDate: "2026-11-22", units: 3, lines: [{ productId: auditProductId, qty: 3, unitCostCents: 40000 }],
    };
    const historicalCut = {
      id: historicalCutId, storeId: auditStoreId, pointId: auditPointId, kind: "corte",
      status: "confirmado", effectiveDate: "2026-11-23", lines: [{ productId: auditProductId, soldQty: 1, markedPriceCents: 95000 }],
      saleAllocations: [{ allocations: [{ entryId: "pe-other-671", quantity: 1 }] }],
      grossCents: 95000, commissionCents: 19000, collectedCents: 76000, cashCents: 76000,
    };
    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      await setDoc(doc(fs, `adminStores/${auditStoreId}`), { ownerUid: "price-owner", memberUids: [operator.uid] });
      await setDoc(doc(fs, `points/${auditPointId}`), { id: auditPointId, storeId: auditStoreId, active: true });
      await setDoc(doc(fs, `products/${auditProductId}`), {
        id: auditProductId, storeId: auditStoreId, quantityOnHand: 5, cost: 4, updatedAt: "2026-11-22T12:00:00.000Z",
      });
      await setDoc(doc(fs, `pointEntries/${auditEntryId}`), {
        id: auditEntryId, storeId: auditStoreId, pointId: auditPointId, productId: auditProductId,
        entryDate: "2026-11-22", quantity: 3, consumedQty: 0, markedPriceCents: 95000,
        unitCostCents: 40000, originOperationId: auditSurtidoId,
      });
      await setDoc(doc(fs, `pointOperations/${auditSurtidoId}`), originalSurtido);
      await setDoc(doc(fs, `pointOperations/${historicalCutId}`), historicalCut);
    });

    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: auditStoreId, pointId: auditPointId, originalOperationId: auditSurtidoId,
      intentId: "671-price-audit", motive: "La etiqueta se capturó con un importe incorrecto.",
      changes: [{ entryId: auditEntryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 96000 } }],
    })).resolves.toMatchObject({ data: { corrected: true, alreadyApplied: false } });

    await env4.withSecurityRulesDisabled(async (ctx) => {
      const fs = ctx.firestore();
      expect((await getDoc(doc(fs, `products/${auditProductId}`))).data()).toEqual({
        id: auditProductId, storeId: auditStoreId, quantityOnHand: 5, cost: 4, updatedAt: "2026-11-22T12:00:00.000Z",
      });
      expect((await getDoc(doc(fs, `pointEntries/${auditEntryId}`))).data()).toMatchObject({
        quantity: 3, markedPriceCents: 96000, unitCostCents: 40000, consumedQty: 0,
      });
      expect((await getDoc(doc(fs, `pointOperations/${auditSurtidoId}`))).data()).toEqual(originalSurtido);
      expect((await getDoc(doc(fs, `pointOperations/${historicalCutId}`))).data()).toEqual(historicalCut);
      const correction = (await getDoc(doc(fs, "pointOperations/corr_surtido_671-price-audit"))).data()!;
      expect(correction.changes[0]).toMatchObject({
        before: { quantity: 3, markedPriceCents: 95000, unitCostCents: 40000 },
        after: { quantity: 3, markedPriceCents: 96000, unitCostCents: 40000 },
      });
    });
  });

  it("reduce una entrada y devuelve exactamente las piezas al mismo estante sin perder costo ni evidencia original", async () => {
    const result = await callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-reduce-1",
      motive: "Se confirmó una pieza adicional por error.",
      changes: [{
        entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
      }],
    });

    expect(result.data).toMatchObject({ corrected: true, alreadyApplied: false });
    const reader = env4.authenticatedContext(operator.uid).firestore();
    expect((await getDoc(doc(reader, `products/${productId}`))).get("quantityOnHand")).toBe(6);
    const entry = (await getDoc(doc(reader, `pointEntries/${entryId}`))).data()!;
    expect(entry).toMatchObject({ quantity: 2, consumedQty: 0, unitCostCents: 40000, originOperationId: originalOperationId });
    expect((await getDoc(doc(reader, `pointOperations/${originalOperationId}`))).data()).toMatchObject({
      kind: "surtido", physicalDate: "2026-11-22", units: 3,
    });
    const correction = (await getDoc(doc(reader, "pointOperations/corr_surtido_671-reduce-1"))).data()!;
    expect(correction).toMatchObject({
      kind: "correccion_surtido", originalOperationId, pointId, effectiveDate: "2026-11-22",
      motive: "Se confirmó una pieza adicional por error.", confirmedBy: operator.uid,
      changes: [{ entryId, before: { quantity: 3 }, after: { quantity: 2 } }],
    });
    expect(typeof correction.registeredAt).toBe("string");
    expect((await getDoc(doc(reader, "adminStores/pt-store/pointCloseRevisions/2026-11"))).get("revision")).toBe(1);
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-reduce-1",
      motive: "Se confirmó una pieza adicional por error.",
      changes: [{ entryId, expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).resolves.toMatchObject({ data: { corrected: false, alreadyApplied: true } });
    await expect(callStock(operator.app, "correctPointStocking", {
      storeId: "pt-store", pointId, originalOperationId, intentId: "671-reduce-1",
      motive: "Contenido distinto con el mismo identificador.",
      changes: [{ entryId, expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    })).rejects.toMatchObject({ code: "functions/already-exists" });
    expect((await getDoc(doc(reader, `products/${productId}`))).get("quantityOnHand")).toBe(6);
    // Independent oracle: warehouse 6 + point 2 = original total 5 + 3 = 8.
    expect(6 + entry.quantity).toBe(8);
  });
});
