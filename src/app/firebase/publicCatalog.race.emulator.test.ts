// #547 (Code review r8) — the two concurrent-publication races the returned
// candidate left open: (A) a sweep that deletes this attempt's segments
// between verification and activation must NOT flip the pointer to a
// manifest without segments; (B) the post-activation sweep must only retire
// versions older than the rollback window — never a concurrent publication's
// candidates.
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, where, writeBatch } from "firebase/firestore";
import type { Product, Store } from "../../types";
import { PublicCatalogConflictError } from "../../lib/publicCatalogSegments";

const runtime = vi.hoisted(() => ({ db: null as any, auth: { currentUser: { uid: "race-owner" } } }));
vi.mock("./config", () => ({ getFirebase: () => runtime, isFirebaseConfigured: () => true, FIREBASE_EMULATOR_ENABLED: true }));

import { projectPublicForStore } from "./firestoreData";

let env: RulesTestEnvironment;

const STORE: Store = {
  id: "race-store", slug: "race-store", name: "Carrera", type: "inventory_tiered",
  defaultTierId: "t_retail", createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
};

function syntheticProduct(index: number): Product {
  return {
    id: `p-${index}`, storeId: STORE.id, name: `Pieza ${index}`, sku: `S-${index}`, category: "jewelry",
    slug: `pieza-${index}`, status: "published", isPublic: true, price: 120, cost: 50, quantityOnHand: 3,
    prices: { t_retail: 120 }, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
  };
}

async function admin() {
  // race-owner is the store's owner/member (seeded below): the publication
  // runs as the operator. Rules-specific behavior is covered by
  // publicCatalogSegments.emulator.test.ts.
  return env.authenticatedContext("race-owner").firestore();
}

async function publish(versionId: string, products: Product[], injectFaults?: { afterVerify?: () => Promise<void> }) {
  await projectPublicForStore(STORE, products, [], { versionId, injectFaults });
}

async function seed() {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "adminStores", STORE.id), { ownerUid: "race-owner", memberUids: ["race-owner"] });
    await setDoc(doc(db, "stores", STORE.id), STORE);
    await setDoc(doc(db, "slugs", STORE.slug), { storeId: STORE.id, ownerUid: "race-owner", claimedAt: 0 });
    const batch = writeBatch(db);
    for (const item of [syntheticProduct(1), syntheticProduct(2)]) batch.set(doc(db, "products", item.id), item);
    await batch.commit();
  });
  runtime.db = await admin();
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("#547 carreras de publicación simultánea", () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: "store-os-dev",
      // rules-unit-testing does not honor FIRESTORE_EMULATOR_HOST by itself;
      // honor the dedicated port when the harness runs against one.
      firestore: {
        rules: readFileSync("firestore.rules", "utf8"),
        host: "127.0.0.1",
        port: Number((process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":")[1]),
      },
    });
  });
  afterAll(async () => { await env?.cleanup(); });

  it("A: si un barrido ajeno borra un segmento entre verificación y activación, el puntero NO cambia y la publicación falla cerrada", async () => {
    await seed();
    await publish("v1", [syntheticProduct(1), syntheticProduct(2)]);
    await publish("v2", [syntheticProduct(1), syntheticProduct(2)]);
    let before: unknown = null;
    await env.withSecurityRulesDisabled(async (context) => {
      before = (await getDoc(doc(context.firestore(), "publicCatalogs", STORE.slug))).get("version");
    });

    let failure: unknown;
    try {
      await publish("v3", [syntheticProduct(1), syntheticProduct(2)], {
        afterVerify: async () => {
          // A concurrent sweep deletes one of v3's staged segments mid-flight.
          let deleted = false;
          await env.withSecurityRulesDisabled(async (context) => {
            const staged = await getDocs(query(collection(context.firestore(), "publicCatalogSegments"), where("version", "==", "v3")));
            expect(staged.size).toBeGreaterThan(0);
            await deleteDoc(staged.docs[0].ref);
            deleted = true;
          });
          expect(deleted).toBe(true);
        },
      });
    } catch (error) { failure = error; }
    // Fail-closed: a missing staged segment surfaces either as the explicit
    // conflict or as the rules' PERMISSION_DENIED on the null resource —
    // either way the pointer must not move and the publication must fail.
    expect(failure).toBeInstanceOf(Error);
    const conflict = failure instanceof PublicCatalogConflictError
      || String(failure).includes("permission-denied");
    expect(conflict).toBe(true);

    let liveVersion: unknown = null;
    await env.withSecurityRulesDisabled(async (context) => {
      liveVersion = (await getDoc(doc(context.firestore(), "publicCatalogs", STORE.slug))).get("version");
    });
    expect(liveVersion).toBe(before); // the pointer never flips to a segment-less manifest
  });

  it("B: una publicación que pierde sus segmentos ante un barrido ajeno CONVERGE al reintentar la MISMA versión", async () => {
    await seed();
    await publish("v1", [syntheticProduct(1), syntheticProduct(2)]);
    await publish("v2", [syntheticProduct(1), syntheticProduct(2)]);
    let before: unknown = null;
    await env.withSecurityRulesDisabled(async (context) => {
      before = (await getDoc(doc(context.firestore(), "publicCatalogs", STORE.slug))).get("version");
    });
    const loseTheRace = () => ({
      afterVerify: async () => {
        await env.withSecurityRulesDisabled(async (context) => {
          const staged = await getDocs(query(collection(context.firestore(), "publicCatalogSegments"), where("version", "==", "v3")));
          if (staged.size > 0) await deleteDoc(staged.docs[0].ref);
        });
      },
    });
    let failure: unknown;
    try { await publish("v3", [syntheticProduct(1), syntheticProduct(2)], loseTheRace()); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error); // failed closed, pointer intact
    let midVersion: unknown = null;
    await env.withSecurityRulesDisabled(async (context) => {
      midVersion = (await getDoc(doc(context.firestore(), "publicCatalogs", STORE.slug))).get("version");
    });
    expect(midVersion).toBe(before);

    // Retry of the SAME version id rewrites the same deterministic ids and
    // converges: activation succeeds and only active (v3) + rollback (v2)
    // generations remain afterwards.
    await publish("v3", [syntheticProduct(1), syntheticProduct(2)]);
    let finalVersion: unknown = null;
    let segmentVersions: string[] = [];
    await env.withSecurityRulesDisabled(async (context) => {
      const fs = context.firestore();
      finalVersion = (await getDoc(doc(fs, "publicCatalogs", STORE.slug))).get("version");
      const segments = await getDocs(query(collection(fs, "publicCatalogSegments"), where("storeId", "==", STORE.id)));
      segmentVersions = segments.docs.map((snap) => String(snap.get("version"))).sort();
    });
    expect(finalVersion).toBe("v3");
    expect(segmentVersions.every((version) => version === "v3" || version === "v2")).toBe(true);
  });
});
