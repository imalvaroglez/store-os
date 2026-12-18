import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";
import type { Product, Purchase, PurchaseLine, Store } from "../../types";
import { CANONICAL_TIERS } from "../../lib/pricing";
import { slugify, suggestSkuBase, uniqueProductSlug, uniqueProductSku } from "../../lib/catalog";
import { publicProductId } from "./firestoreData";

// #356 — alta de fichas desde Compras, end to end on the real Firestore
// (emulator): a purchase line captured BY NAME must yield a ficha born with a
// public route (slug), a public clave (sku) and a tracked zero shelf — the
// 1.15.1/#361 initialization contract — and the reception must land each
// line's exact stock and money on ITS ficha (the ACE22 ambiguity pattern).
// The UI payload construction is pinned at the component level
// (PurchaseForm.test.tsx); this suite pins what actually PERSISTS: batch
// semantics, security rules, projection and per-line inventory math that no
// mocked suite ever exercised. Every expected figure below is hand-computed.

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("./config", () => ({ getFirebase: () => ({ db: holder.db }) }));
import {
  createDraftProductsForPurchaseTx,
  receivePurchaseTx,
  saveProductPreservingConcurrentTx,
  savePurchaseTx,
  upsertPublicProduct,
} from "./firestoreData";

let env: RulesTestEnvironment;

const NOW = "2026-11-13T10:00:00.000Z";
const SKU_PREFIX = "OLIV";
const OWNER_UID = "ppc-owner";

// inventory_tiered store: the only type that initializes a tracked shelf.
const STORE: Store = {
  id: "ppc-store",
  slug: "ppc",
  name: "Alta Compras",
  type: "inventory_tiered",
  skuPrefix: SKU_PREFIX,
  priceTiers: CANONICAL_TIERS.map((tier) => ({ ...tier })),
  defaultTierId: "t_retail",
  ownerUid: OWNER_UID,
  memberUids: [OWNER_UID],
  createdAt: NOW,
  updatedAt: NOW,
};

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#356 alta de fichas desde Compras", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
    holder.db = env.authenticatedContext("ppc-owner").firestore();
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "users", OWNER_UID), { role: "member" });
      await setDoc(doc(db, "adminStores", STORE.id), { ownerUid: OWNER_UID, memberUids: [OWNER_UID], createdAt: NOW, updatedAt: NOW });
      await setDoc(doc(db, "stores", STORE.id), STORE);
      // The route reservation the real app claims before projecting (the
      // public* rules demand the store's OWN reservation: ownsStoreSlug).
      await setDoc(doc(db, "slugs", STORE.slug), { storeId: STORE.id, ownerUid: OWNER_UID, claimedAt: 0 });
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });

  /**
   * The ficha the purchase flow builds, field by field:
   * name/cost come from the line (PurchaseForm.openMiniForm), sku from
   * uniqueProductSku(suggestSkuBase(name, store.skuPrefix)), slug from
   * uniqueProductSlug(slugify(name)) added by the onDone handler (1.15.1),
   * and quantityOnHand 0 because the store tracks inventory (#361 parity).
   */
  function fichaFromLine(
    line: { name: string; unitCost: number },
    suffix: string,
    existing: Product[],
    prices?: Record<string, number>
  ): Product {
    const id = `ppc-prod-${suffix}`;
    const base: Product = {
      id,
      storeId: STORE.id,
      name: line.name,
      category: "other",
      isPublic: false,
      status: "draft",
      createdAt: NOW,
      updatedAt: NOW,
    };
    return {
      ...base,
      cost: line.unitCost,
      sku: uniqueProductSku(existing, STORE.id, id, suggestSkuBase(line.name, STORE.skuPrefix ?? "")),
      slug: uniqueProductSlug(existing, STORE.id, id, slugify(line.name)),
      // #356: a tracked zero shelf — never the blank ficha the Nov audit found.
      quantityOnHand: 0,
      ...(prices ? { prices } : {}),
    };
  }

  function purchaseFixture(id: string, lines: PurchaseLine[], confirmedTotal: number): Purchase {
    return {
      id,
      storeId: STORE.id,
      date: "2026-11-13",
      lines,
      subtotal: lines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0),
      totalConfirmed: confirmedTotal,
      status: "ready",
      origin: "manual",
      tickets: [{ id: "t1", totalConfirmed: confirmedTotal }],
      costingMethod: "latest_purchase",
      createdAt: NOW,
      updatedAt: NOW,
    };
  }

  it("el alta individual nace con clave/ruta públicas y existencia cero; la recepción aterriza su dinero en la ficha", async () => {
    // Renglón capturado por nombre (sin ficha vinculada): 3 piezas a $120.50.
    const line: PurchaseLine = { lineId: "l1", ticketId: "t1", productId: "", name: "Aretes Coral", quantity: 3, unitCost: 120.5, matchStatus: "unmatched" };
    const ficha = fichaFromLine(line, "coral", [], { t_retail: 250 });

    // The mini form's onDone → upsertProduct → saveProductPreservingConcurrentTx
    // (first save: no baseline, no fresh doc).
    await saveProductPreservingConcurrentTx(undefined, ficha);
    const created = (await getDoc(doc(holder.db, "products", ficha.id))).data()!;
    // The 1.15.1 contract, persisted: public route + public clave + tracked zero
    // shelf (a NUMBER, not undefined — the blank-inventory defect is forbidden).
    expect(created.slug).toBe("aretes-coral");
    expect(created.sku).toBe("OLIV-ARETES-CORAL");
    expect(created.quantityOnHand).toBe(0);
    expect(created.status).toBe("draft");

    // The purchase links the ficha and is received: 3 × 120.50 = 361.50
    // (36 150 cents of merchandise; no ticket adjustments, no expenses).
    const purchase = purchaseFixture("ppc-pur-1", [
      { ...line, productId: ficha.id, matchStatus: "new_product" as const },
    ], 361.5);
    await savePurchaseTx(purchase, null);
    await receivePurchaseTx("ppc-pur-1");

    // Stock: 0 (birth) + 3 purchased = 3. Cost: 36 150 ¢ / 3 / 100 = $120.50.
    const received = (await getDoc(doc(holder.db, "products", ficha.id))).data()!;
    expect(received.quantityOnHand).toBe(3);
    expect(received.cost).toBe(120.5);
    const purchaseDoc = (await getDoc(doc(holder.db, "purchases", "ppc-pur-1"))).data()!;
    expect(purchaseDoc.status).toBe("received");
    expect(purchaseDoc.costAllocations).toEqual([
      { lineId: "l1", merchandiseCents: 36150, supplierAdjustmentCents: 0, sourcingExpenseCents: 0, saleExpenseCents: 0, totalCents: 36150 },
    ]);

    // A DRAFT ficha never publishes by itself: the route is reserved (slug on
    // the doc) but the public page must not exist yet.
    expect((await getDoc(doc(holder.db, "publicProducts", publicProductId(STORE.id, "aretes-coral")))).exists()).toBe(false);
  });

  it("publicar la ficha nacida en Compras abre su página en la ruta propia, con su existencia real visible", async () => {
    // Full journey first: birth from the purchase line + reception (+3 @ 120.50).
    const line: PurchaseLine = { lineId: "l1", ticketId: "t1", productId: "", name: "Aretes Coral", quantity: 3, unitCost: 120.5, matchStatus: "unmatched" };
    const ficha = fichaFromLine(line, "coral", [], { t_retail: 250 });
    await saveProductPreservingConcurrentTx(undefined, ficha);
    await savePurchaseTx(purchaseFixture("ppc-pur-2", [{ ...line, productId: ficha.id, matchStatus: "new_product" as const }], 361.5), null);
    await receivePurchaseTx("ppc-pur-2");

    // The operator publishes from the catalog editor (status + isPublic) and
    // upsertProduct projects the public side in the background — the exact
    // two calls upsertProduct makes, in the same order.
    const baseline = { ...ficha, quantityOnHand: 3 } as Product;
    const published = await saveProductPreservingConcurrentTx(baseline, {
      ...baseline,
      status: "published",
      isPublic: true,
      updatedAt: NOW,
    });
    expect(published.quantityOnHand).toBe(3); // publishing must not touch the shelf
    await upsertPublicProduct(published, STORE.slug, [published], [], STORE);

    // #353 regression: the detail doc exists at the slug-based id — no 404.
    const detailId = publicProductId(STORE.id, "aretes-coral");
    const detail = (await getDoc(doc(holder.db, "publicProducts", detailId))).data()!;
    expect(detail.productSlug).toBe("aretes-coral");
    expect(detail.name).toBe("Aretes Coral");
    expect(detail.sku).toBe("OLIV-ARETES-CORAL"); // the public clave
    expect(detail.price).toBe(250); // t_retail, hand-computed from the ficha
    expect(detail.prices).toEqual({ t_retail: 250 });
    expect(detail.stockSignal).toBe("disponible"); // 3 pieces on the shelf
    expect(detail.availability).toBe("available");
    // The catalog summary lists the ficha under its own route too.
    const catalog = (await getDoc(doc(holder.db, "publicCatalogs", STORE.slug))).data()!;
    const summaries = catalog.products as Array<{ productSlug?: string; name?: string }>;
    expect(summaries.map((summary) => summary.productSlug)).toEqual(["aretes-coral"]);
    expect(summaries[0].name).toBe("Aretes Coral");
  });

  it("el alta EN LOTE nace con clave/ruta y existencia cero, y cada renglón ambiguo aterriza en SU ficha", async () => {
    // The ACE22 pattern: two lines captured with the SAME name. Each must get
    // its own ficha (accumulated-batch uniqueness) and its own money.
    const lineA: PurchaseLine = { lineId: "l1", ticketId: "t1", productId: "", name: "Aretes Nuddo Gold", quantity: 2, unitCost: 80, matchStatus: "unmatched" };
    const lineB: PurchaseLine = { lineId: "l2", ticketId: "t1", productId: "", name: "Aretes Nuddo Gold", quantity: 1, unitCost: 90, matchStatus: "unmatched" };

    // bulkCreateProducts' construction: the sku/slug generator sees the
    // accumulated batch, so same-name lines can never collide inside one lot.
    const batchProducts: Product[] = [];
    const linkedLines: PurchaseLine[] = [];
    for (const [line, suffix] of [[lineA, "nuddo-a"], [lineB, "nuddo-b"]] as const) {
      const ficha = fichaFromLine(line, suffix, [...batchProducts]);
      batchProducts.push(ficha);
      linkedLines.push({ ...line, productId: ficha.id, matchStatus: "new_product" as const });
    }
    // Distinct identities inside one batch, both with the birth initialization.
    expect(batchProducts[0].slug).toBe("aretes-nuddo-gold");
    expect(batchProducts[0].sku).toBe("OLIV-ARETES-NUDDO-GOLD");
    expect(batchProducts[1].slug).toBe("aretes-nuddo-gold-2");
    expect(batchProducts[1].sku).toBe("OLIV-ARETES-NUDDO-GOLD-02");
    expect(batchProducts.every((ficha) => ficha.quantityOnHand === 0)).toBe(true);

    // ONE real writeBatch: products + purchase, under the security rules.
    // 2 × 80 + 1 × 90 = $250 confirmed.
    await createDraftProductsForPurchaseTx(batchProducts, purchaseFixture("ppc-pur-3", linkedLines, 250));

    for (const ficha of batchProducts) {
      const persisted = (await getDoc(doc(holder.db, "products", ficha.id))).data()!;
      expect(persisted.slug).toBe(ficha.slug);
      expect(persisted.sku).toBe(ficha.sku);
      expect(persisted.quantityOnHand).toBe(0); // tracked zero shelf, never blank
    }
    const purchaseDoc = (await getDoc(doc(holder.db, "purchases", "ppc-pur-3"))).data()!;
    expect(purchaseDoc.lines.map((line: PurchaseLine) => line.productId)).toEqual([batchProducts[0].id, batchProducts[1].id]);
    // Drafts stay private: no public detail for either ficha.
    expect((await getDoc(doc(holder.db, "publicProducts", publicProductId(STORE.id, "aretes-nuddo-gold")))).exists()).toBe(false);
    expect((await getDoc(doc(holder.db, "publicProducts", publicProductId(STORE.id, "aretes-nuddo-gold-2")))).exists()).toBe(false);

    // Reception: line A = 2 × 80 → 16 000 ¢ → stock 2, cost $80.00;
    // line B = 1 × 90 → 9 000 ¢ → stock 1, cost $90.00. The ambiguity must
    // never cross-contaminate: each ficha keeps ITS line's figures.
    await receivePurchaseTx("ppc-pur-3");
    const receivedA = (await getDoc(doc(holder.db, "products", batchProducts[0].id))).data()!;
    const receivedB = (await getDoc(doc(holder.db, "products", batchProducts[1].id))).data()!;
    expect(receivedA.quantityOnHand).toBe(2);
    expect(receivedA.cost).toBe(80);
    expect(receivedB.quantityOnHand).toBe(1);
    expect(receivedB.cost).toBe(90);
  });
});
