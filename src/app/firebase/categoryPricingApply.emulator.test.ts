import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, query, setDoc, where } from "firebase/firestore";
import { readFileSync } from "node:fs";
import { rulesSignature } from "../../lib/pricingRules";

const holder = vi.hoisted(() => ({ db: null as any, uid: undefined as string | undefined }));
vi.mock("./config", () => ({
  getFirebase: () => ({ db: holder.db, auth: { currentUser: holder.uid ? { uid: holder.uid } : null } }),
}));
import { applyProductPrices, type ProductPriceRevision } from "./firestoreData";
import type { Product, ProductVariant } from "../../types";

let env: RulesTestEnvironment;
const STORE = "pricing-apply-store";
const CATEGORY = "pricing-apply-category";
const OWNER = "pricing-apply-owner";
const NOW = "2026-12-05T12:00:00.000Z";
const RULES = {
  t_retail: { kind: "bands", bands: [{ min: 0, price: 120 }], rounding: "none" },
};

function revision(product: Record<string, unknown>): ProductPriceRevision & { categoryId: string; categoryRulesSignature: string } {
  return {
    storeId: STORE,
    categoryId: CATEGORY,
    categoryRulesSignature: rulesSignature(RULES),
    categoryIds: product.categoryIds as string[],
    cost: product.cost as number,
    prices: product.prices as Record<string, number>,
    quantityOnHand: product.quantityOnHand as number,
    status: product.status as Product["status"],
    updatedAt: product.updatedAt as string,
    variants: product.variants as ProductVariant[] | undefined,
  };
}

async function seedProduct(id: string, overrides: Record<string, unknown> = {}) {
  const product = {
    storeId: STORE,
    categoryIds: [CATEGORY],
    name: id,
    cost: 20,
    prices: { t_retail: 100, t_girly: 90 },
    quantityOnHand: 3,
    status: "published",
    variants: [{ id: "gold", color: "Dorado", quantityOnHand: 3 }],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  await env.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore(), `products/${id}`), product));
  return product;
}

async function readProduct(id: string) {
  return (await getDoc(doc(holder.db, `products/${id}`))).data()!;
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#426 — aplicación de precios por categoría", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, `users/${OWNER}`), { role: "member" });
      await setDoc(doc(db, `adminStores/${STORE}`), { ownerUid: OWNER, memberUids: [OWNER] });
      await setDoc(doc(db, `stores/${STORE}`), {
        ownerUid: OWNER,
        memberUids: [OWNER],
        pricingRules: { byTier: {}, byCategory: { [CATEGORY]: RULES } },
      });
    });
    holder.db = env.authenticatedContext(OWNER).firestore();
    holder.uid = OWNER;
  });

  afterAll(async () => { await env?.cleanup(); });

  it("rechaza una revisión obsoleta sin tocar ningún dato del producto", async () => {
    const baseline = await seedProduct("stale", { name: "Aro original" });
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "products/stale"), {
        name: "Aro editado en otra sesión",
        cost: 24,
        quantityOnHand: 7,
        updatedAt: "2026-12-05T12:01:00.000Z",
      }, { merge: true });
    });

    const result = await applyProductPrices({ id: STORE }, [{
      id: "stale",
      prices: { t_retail: 120 },
      expected: revision(baseline),
    }], "2026-12-05T12:02:00.000Z", OWNER);

    expect(result).toMatchObject({ updatedIds: [], failedIds: ["stale"], unknownIds: [] });
    expect(await readProduct("stale")).toMatchObject({
      name: "Aro editado en otra sesión", cost: 24, quantityOnHand: 7,
      prices: { t_retail: 100, t_girly: 90 },
    });
  });

  it("aplica solo precios solicitados y conserva costo, existencia, variantes y otros niveles", async () => {
    const product = await seedProduct("valid");
    const result = await applyProductPrices({ id: STORE }, [{
      id: "valid", prices: { t_retail: 120 }, expected: revision(product),
    }], "2026-12-05T12:03:00.000Z", OWNER);

    expect(result).toMatchObject({ updatedIds: ["valid"], failedIds: [], unknownIds: [] });
    expect(await readProduct("valid")).toMatchObject({
      cost: 20, quantityOnHand: 3, variants: product.variants,
      prices: { t_retail: 120, t_girly: 90 },
    });
    const events = (await getDocs(query(collection(holder.db, "priceEvents"), where("storeId", "==", STORE)))).docs;
    expect(events.map((event) => event.data())).toContainEqual(expect.objectContaining({
      productId: "valid", tierId: "t_retail", previousCents: 10000, nextCents: 12000,
    }));
  });

  it("devuelve resultados parciales por producto sin revertir los válidos", async () => {
    const stale = await seedProduct("partial-stale");
    const valid = await seedProduct("partial-valid");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "products/partial-stale"), { cost: 22 }, { merge: true });
    });

    const result = await applyProductPrices({ id: STORE }, [
      { id: "partial-stale", prices: { t_retail: 120 }, expected: revision(stale) },
      { id: "partial-valid", prices: { t_retail: 120 }, expected: revision(valid) },
    ], "2026-12-05T12:04:00.000Z", OWNER);

    expect(result).toMatchObject({ updatedIds: ["partial-valid"], failedIds: ["partial-stale"], unknownIds: [] });
    expect((await readProduct("partial-stale")).prices.t_retail).toBe(100);
    expect((await readProduct("partial-valid")).prices.t_retail).toBe(120);
  });

  it("rechaza cambios en las reglas guardadas desde la revisión", async () => {
    const product = await seedProduct("rules-stale");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `stores/${STORE}`), {
        pricingRules: { byTier: {}, byCategory: { [CATEGORY]: { ...RULES, t_retail: { kind: "bands", bands: [{ min: 0, price: 130 }], rounding: "none" } } } },
      }, { merge: true });
    });

    const result = await applyProductPrices({ id: STORE }, [{
      id: "rules-stale", prices: { t_retail: 120 }, expected: revision(product),
    }], "2026-12-05T12:05:00.000Z", OWNER);

    expect(result).toMatchObject({ updatedIds: [], failedIds: ["rules-stale"], unknownIds: [] });
    expect((await readProduct("rules-stale")).prices.t_retail).toBe(100);
  });

  it("no sobrescribe una excepción por producto agregada después de la revisión", async () => {
    const product = await seedProduct("new-exception");
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `stores/${STORE}`), {
        pricingRules: {
          byProduct: {
            "new-exception": {
              t_retail: { kind: "fixed", amount: 15, rounding: "none" },
            },
          },
        },
      }, { merge: true });
    });

    const result = await applyProductPrices({ id: STORE }, [{
      id: "new-exception", prices: { t_retail: 120 }, expected: revision(product),
    }], "2026-12-05T12:06:00.000Z", OWNER);

    expect(result).toMatchObject({ updatedIds: [], failedIds: ["new-exception"], unknownIds: [] });
    expect((await readProduct("new-exception")).prices.t_retail).toBe(100);
  });
});
