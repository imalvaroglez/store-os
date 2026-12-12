import { readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Product, Store } from "../../types";

type Meter = { active: boolean; reads: number; queryRequests: number; queryDocuments: number; writes: number; deletes: number };
const meter = vi.hoisted<Meter>(() => ({ active: false, reads: 0, queryRequests: 0, queryDocuments: 0, writes: 0, deletes: 0 }));
const runtime = vi.hoisted(() => ({ db: null as any, auth: { currentUser: { uid: "volume-owner" } } }));

vi.mock("firebase/firestore", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("firebase/firestore")>();
  const writeKind = (method: string) => method === "delete" ? "deletes" : "writes";

  return {
    ...sdk,
    getDoc: async (...args: any[]) => {
      const snapshot = await (sdk.getDoc as any)(...args);
      if (meter.active) meter.reads += 1;
      return snapshot;
    },
    getDocs: async (...args: any[]) => {
      const snapshot = await (sdk.getDocs as any)(...args);
      if (meter.active) {
        meter.queryRequests += 1;
        meter.queryDocuments += snapshot.size;
        meter.reads += Math.max(1, snapshot.size);
      }
      return snapshot;
    },
    setDoc: async (...args: any[]) => {
      const result = await (sdk.setDoc as any)(...args);
      if (meter.active) meter.writes += 1;
      return result;
    },
    updateDoc: async (...args: any[]) => {
      const result = await (sdk.updateDoc as any)(...args);
      if (meter.active) meter.writes += 1;
      return result;
    },
    deleteDoc: async (...args: any[]) => {
      const result = await (sdk.deleteDoc as any)(...args);
      if (meter.active) meter.deletes += 1;
      return result;
    },
    writeBatch: (...args: any[]) => {
      const batch = (sdk.writeBatch as any)(...args);
      const pending = { writes: 0, deletes: 0 };
      const proxy = new Proxy(batch, {
        get(target, property) {
          if (property === "set" || property === "update" || property === "delete") {
            return (...writeArgs: any[]) => {
              pending[writeKind(String(property))] += 1;
              target[property](...writeArgs);
              return proxy;
            };
          }
          if (property === "commit") {
            return async () => {
              const result = await target.commit();
              if (meter.active) {
                meter.writes += pending.writes;
                meter.deletes += pending.deletes;
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return proxy;
    },
    runTransaction: async (...args: any[]) => {
      const [db, updateFunction, options] = args;
      let committed = { writes: 0, deletes: 0 };
      const result = await (sdk.runTransaction as any)(db, async (transaction: any) => {
        const attempt = { writes: 0, deletes: 0 };
        const proxy = new Proxy(transaction, {
          get(target, property) {
            if (property === "get") {
              return async (ref: any) => {
                const snapshot = await target.get(ref);
                if (meter.active) meter.reads += Math.max(1, snapshot.docs?.length ?? 1);
                return snapshot;
              };
            }
            if (property === "set" || property === "update" || property === "delete") {
              return (ref: any, ...writeArgs: any[]) => {
                attempt[writeKind(String(property))] += 1;
                return target[property](ref, ...writeArgs);
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const updateResult = await updateFunction(proxy);
        committed = attempt;
        return updateResult;
      }, options);
      if (meter.active) {
        meter.writes += committed.writes;
        meter.deletes += committed.deletes;
      }
      return result;
    },
  };
});

vi.mock("./config", () => ({ getFirebase: () => runtime }));

import { collection, doc, getDocs, query, setDoc, updateDoc, where, writeBatch } from "firebase/firestore";
import { loadPublicCatalog } from "./publicCatalog";
import { projectPublicForStore, rebuildPublicCatalog } from "./firestoreData";

const enabled = process.env.STORE_OS_CATALOG_VOLUME === "1" && !!process.env.FIRESTORE_EMULATOR_HOST;
const volumes = [300, 600, 1000, 2000] as const;
const mixes = ["compact", "variant-heavy"] as const;
let env: RulesTestEnvironment;

function resetMeter() {
  meter.reads = 0;
  meter.queryRequests = 0;
  meter.queryDocuments = 0;
  meter.writes = 0;
  meter.deletes = 0;
}

function utf8(value: string): number { return new TextEncoder().encode(value).byteLength; }
function documentBytes(path: string, data: unknown): number {
  return utf8(JSON.stringify({ path, data }));
}

describe("#547 byte accounting", () => {
  it("counts the actual UTF-8 serialized document payload including Unicode", () => {
    expect(documentBytes("publicCatalogs/año", { name: "Diseño artesanal" })).toBe(
      Buffer.byteLength('{"path":"publicCatalogs/año","data":{"name":"Diseño artesanal"}}', "utf8"),
    );
  });
});

function syntheticProduct(storeId: string, index: number, mix: typeof mixes[number]): Product {
  const base: Product = {
    id: `product-${index}`,
    storeId,
    name: `${mix === "compact" ? "Pieza" : "Diseño artesanal"} ${String(index).padStart(4, "0")}`,
    sku: `SKU-${String(index).padStart(5, "0")}`,
    category: "jewelry",
    categoryIds: ["category-jewelry"],
    slug: `pieza-${index}`,
    status: "published",
    isPublic: true,
    price: 120,
    cost: 27.63,
    quantityOnHand: 12,
    prices: { t_retail: 120, t_wholesale: 90, t_volume: 60 },
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
  };
  if (mix === "compact") return base;
  return {
    ...base,
    publicDescription: "Descripción sintética de catálogo con información pública representativa. ".repeat(3),
    images: Array.from({ length: 5 }, (_, imageIndex) => ({
      id: `image-${imageIndex}`,
      url: `https://storage.example.invalid/${storeId}/${index}/${imageIndex}?token=${"x".repeat(180)}`,
      storagePath: `products/${storeId}/${index}/${imageIndex}.jpg`,
      alt: `Imagen ${imageIndex} de pieza ${index}`,
      width: 1200,
      height: 1200,
      order: imageIndex,
      isPrimary: imageIndex === 0,
    })),
    variants: Array.from({ length: 3 }, (_, colorIndex) => ({
      id: `color-${colorIndex}`,
      color: ["Dorado", "Plateado", "Rosa"][colorIndex],
      skuSuffix: `C${colorIndex}`,
      cost: 27.63,
      quantityOnHand: 4,
      prices: { t_retail: 120 + colorIndex, t_wholesale: 90 + colorIndex },
      createdAt: "2026-12-01T12:00:00.000Z",
      updatedAt: "2026-12-01T12:00:00.000Z",
      photos: [],
      sizes: Array.from({ length: 4 }, (_, sizeIndex) => ({
        id: `size-${sizeIndex}`,
        size: `T${sizeIndex}`,
        skuSuffix: `S${sizeIndex}`,
        cost: 27.63,
        quantityOnHand: 1,
        createdAt: "2026-12-01T12:00:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
      })),
    })),
  };
}

async function seedProducts(store: Store, products: Product[]) {
  const admin = env.authenticatedContext("volume-owner").firestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "adminStores", store.id), { ownerUid: "volume-owner", memberUids: ["volume-owner"] });
    await setDoc(doc(db, "stores", store.id), store);
    await setDoc(doc(db, "slugs", store.slug), { storeId: store.id, ownerUid: "volume-owner", claimedAt: 0 });
    for (let start = 0; start < products.length; start += 400) {
      const batch = writeBatch(db);
      for (const product of products.slice(start, start + 400)) batch.set(doc(db, "products", product.id), product);
      await batch.commit();
    }
  });
  runtime.db = admin;
}

async function projectedStorageBytes(storeId: string, slug: string): Promise<{ final: number; documentCount: number }> {
  const wasActive = meter.active;
  meter.active = false;
  try {
    const db = env.authenticatedContext("volume-owner").firestore();
    const [segments, details, manifest, publicStore] = await Promise.all([
      getDocs(query(collection(db, "publicCatalogSegments"), where("storeId", "==", storeId))),
      getDocs(query(collection(db, "publicProducts"), where("storeSlug", "==", slug))),
      getDocs(query(collection(db, "publicCatalogs"), where("storeSlug", "==", slug))),
      getDocs(query(collection(db, "publicStores"), where("storeId", "==", storeId))),
    ]);
    const docs = [
      ...segments.docs.map((snap) => [snap.ref.path, snap.data()] as const),
      ...details.docs.map((snap) => [snap.ref.path, snap.data()] as const),
      ...manifest.docs.map((snap) => [snap.ref.path, snap.data()] as const),
      ...publicStore.docs.map((snap) => [snap.ref.path, snap.data()] as const),
    ];
    return { final: docs.reduce((sum, [path, data]) => sum + documentBytes(path, data), 0), documentCount: docs.length };
  } finally {
    meter.active = wasActive;
  }
}

describe.skipIf(!enabled)("#547 volumen de catálogo (opt-in; emulator only)", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      firestore: { rules: readFileSync("firestore.rules", "utf8") },
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("records observed full/incremental publication and 100 public opens for the accepted volumes", async () => {
    const report: Array<Record<string, unknown>> = [];
    for (const mix of mixes) {
      for (const count of volumes) {
        await env.clearFirestore();
        const store: Store = {
          id: `volume-${mix}-${count}`,
          slug: `volume-${mix}-${count}`,
          name: `Volumen ${mix} ${count}`,
          type: "inventory_tiered",
          defaultTierId: "t_retail",
          createdAt: "2026-12-01T12:00:00.000Z",
          updatedAt: "2026-12-01T12:00:00.000Z",
        };
        const products = Array.from({ length: count }, (_, index) => syntheticProduct(store.id, index, mix));
        await seedProducts(store, products);

        // Keep both supported generations present before measuring a complete
        // republish. This observes candidate peak storage and retirement of
        // the older rollback generation, not only a zero-to-first-publish path.
        await projectPublicForStore(store, products, [], { versionId: `baseline-a-${mix}-${count}` });
        await projectPublicForStore(store, products, [], { versionId: `baseline-b-${mix}-${count}` });

        resetMeter();
        meter.active = true;
        const fullStart = performance.now();
        let peakStorageBytes = 0;
        await projectPublicForStore(store, products, [], {
          versionId: `full-${mix}-${count}`,
          injectFaults: {
            afterVerify: async () => {
              const staged = await projectedStorageBytes(store.id, store.slug);
              peakStorageBytes = staged.final;
            },
          },
        });
        const fullDurationMs = performance.now() - fullStart;
        const full = { reads: meter.reads, queryRequests: meter.queryRequests, queryDocuments: meter.queryDocuments, writes: meter.writes, deletes: meter.deletes };
        const fullFinal = await projectedStorageBytes(store.id, store.slug);

        const edited = { ...products[0], prices: { ...products[0].prices, t_retail: 121 }, updatedAt: "2026-12-02T12:00:00.000Z" };
        await env.withSecurityRulesDisabled(async (context) => {
          await updateDoc(doc(context.firestore(), "products", edited.id), { prices: edited.prices, updatedAt: edited.updatedAt });
        });
        products[0] = edited;
        resetMeter();
        const incrementalStart = performance.now();
        await rebuildPublicCatalog(store.slug, store.id, products, store, [edited.id], []);
        const incrementalDurationMs = performance.now() - incrementalStart;
        const incremental = { reads: meter.reads, queryRequests: meter.queryRequests, queryDocuments: meter.queryDocuments, writes: meter.writes, deletes: meter.deletes };
        const final = await projectedStorageBytes(store.id, store.slug);

        meter.active = false;
        const originalFetch = globalThis.fetch;
        const transfer = { requests: 0, storeRequests: 0, manifestRequests: 0, segmentRequests: 0, responseBodyBytes: 0, durationMs: 0 };
        globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
          const response = await originalFetch(...args);
          const bytes = await response.clone().arrayBuffer();
          transfer.requests += 1;
          const url = String(args[0]);
          if (url.includes("/publicStores/")) transfer.storeRequests += 1;
          else if (url.includes("/publicCatalogSegments/")) transfer.segmentRequests += 1;
          else if (url.includes("/publicCatalogs/")) transfer.manifestRequests += 1;
          transfer.responseBodyBytes += bytes.byteLength;
          return response;
        };
        const opensStart = performance.now();
        try {
          for (let open = 0; open < 100; open += 1) {
            const result = await loadPublicCatalog(store.slug);
            expect(result.catalog.products).toHaveLength(count);
          }
        } finally {
          transfer.durationMs = performance.now() - opensStart;
          globalThis.fetch = originalFetch;
        }
        report.push({
          mix,
          products: count,
          full,
          incremental,
          storage: {
            peakEmulatorSerializedJsonBytes: peakStorageBytes,
            finalEmulatorSerializedJsonBytes: final.final,
            finalDocumentCount: final.documentCount,
            fullPhaseDocumentCount: fullFinal.documentCount,
            byteMethod: "UTF-8 JSON serialization of actual emulator snapshot paths and data; not physical Firestore storage/index overhead",
          },
          opens100: {
            ...transfer,
            observedApplicationDocumentGets: transfer.requests,
            ruleManifestReadsDerivedFromObservedSegmentGets: transfer.segmentRequests,
            observedEmulatorDocumentGetsPlusDerivedManifestReads: transfer.requests + transfer.segmentRequests,
            byteMethod: "response body bytes observed from local Firestore Emulator; not production network egress",
          },
          fullDurationMs,
          incrementalDurationMs,
          operationCountsMethod: "Firestore client SDK document gets, query result documents, commits, and deletes observed by test instrumentation; Firestore Security Rules dependent reads are excluded unless explicitly derived",
        });
      }
    }
    const reportPath = process.env.CATALOG_VOLUME_REPORT_PATH;
    if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`CATALOG_VOLUME_OBSERVED ${JSON.stringify(report)}`);
    expect(report).toHaveLength(mixes.length * volumes.length);
  }, 900_000);
});
