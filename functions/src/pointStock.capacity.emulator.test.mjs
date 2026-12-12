import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { createCorrectPointStockingHandler } from "./pointStock.mjs";
import { firestoreCommitFootprintBytes, firestoreCommitRequestBytes, stockCorrectionFootprintTooLarge, MAX_STOCK_CORRECTION_FOOTPRINT_BYTES } from "./firestoreBudget.mjs";

test("transaction footprint estimator matches the checked-in indexes for touched collections", async () => {
  const indexesPath = fileURLToPath(new URL("../../firestore.indexes.json", import.meta.url));
  const config = JSON.parse(await readFile(indexesPath, "utf8"));
  const touched = new Set(["products", "pointEntries", "pointOperations", "adminStores", "pointCloseRevisions"]);
  assert.deepEqual(config.fieldOverrides, [], "automatic indexes must remain at Firestore defaults for these collections");
  assert.deepEqual(config.indexes.filter((index) => touched.has(index.collectionGroup)), [],
    "a manual index on a touched collection needs an explicit footprint estimator update");
});

test("transaction footprint uses documented document and automatic-index sizes", async (context) => {
  const app = initializeApp({ projectId: "store-os-dev" }, `footprint-formula-${Date.now()}`);
  const db = getFirestore(app);
  context.after(() => app.delete());
  const write = {
    kind: "update",
    ref: db.doc("products/a"),
    beforeData: { name: "A", count: 1 },
    data: { name: "A", count: 1 },
  };
  const wireBytes = firestoreCommitRequestBytes(db, [write]);
  const footprintBytes = firestoreCommitFootprintBytes(db, [write]);
  // Each document image is 80 bytes; its name ASC/DESC entries are 132 bytes
  // total and count ASC/DESC entries are 146 bytes total.
  assert.equal(footprintBytes - wireBytes, 2 * (80 + 132 + 146));
});

test("transaction footprint includes the documented 32-byte overhead for each map value", async (context) => {
  const app = initializeApp({ projectId: "store-os-dev" }, `footprint-map-${Date.now()}`);
  const db = getFirestore(app);
  context.after(() => app.delete());
  const write = {
    kind: "update",
    ref: db.doc("products/a"),
    beforeData: { profile: { active: true } },
    data: { profile: { active: true } },
  };
  const wireBytes = firestoreCommitRequestBytes(db, [write]);
  const footprintBytes = firestoreCommitFootprintBytes(db, [write]);

  // Per image: doc 107 B + `profile` index asc/desc 214 B + nested boolean
  // index asc/desc 150 B. The before and after images are both accounted.
  assert.equal(footprintBytes - wireBytes, 2 * (107 + 214 + 150));
});

test("oversized correction is refused before transaction writes are staged", async (context) => {
  const app = initializeApp({ projectId: "store-os-dev" }, `preflight-size-${Date.now()}`);
  const db = getFirestore(app);
  context.after(() => app.delete());
  const storeId = "preflight-store";
  const pointId = "preflight-point";
  const originalOperationId = "preflight-original";
  const changes = Array.from({ length: 10 }, (_, index) => ({
    entryId: `preflight-entry-${index}`,
    expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
    after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
  }));
  const snapshots = new Map([
    [`adminStores/${storeId}`, { memberUids: ["operator"] }],
    [`points/${pointId}`, { storeId, active: true }],
    [`pointOperations/${originalOperationId}`, { kind: "surtido", storeId, pointId, physicalDate: "2026-11-22" }],
  ]);
  for (let index = 0; index < changes.length; index += 1) {
    const entryId = changes[index].entryId;
    const productId = `preflight-product-${index}`;
    snapshots.set(`pointEntries/${entryId}`, { storeId, pointId, originOperationId: originalOperationId,
      productId, quantity: 3, markedPriceCents: 95000, consumedQty: 0 });
    snapshots.set(`products/${productId}`, { storeId, quantityOnHand: 5, snapshot: "x".repeat(900_000) });
  }
  const fakeSnap = (path, data) => ({
    id: path.split("/").at(-1), exists: data !== undefined, ref: db.doc(path),
    get: (field) => data?.[field], data: () => data && { ...data },
  });
  let stagedWrites = 0;
  const handler = createCorrectPointStockingHandler({
    getDatabase: () => db,
    runTransaction: async (_database, updateFunction) => {
      const tx = {
        get: async (target) => {
          if (typeof target.path !== "string") return { docs: [], size: 0 };
          const data = snapshots.get(target.path);
          return fakeSnap(target.path, data);
        },
      };
      for (const method of ["create", "set", "update", "delete"]) {
        tx[method] = () => { stagedWrites += 1; };
      }
      return updateFunction(tx);
    },
  });

  await assert.rejects(handler({
    auth: { uid: "operator", token: {} },
    data: { storeId, pointId, originalOperationId, intentId: "preflight-intent",
      motive: "Rechazo de tamaño previo a escrituras.", changes },
  }), (error) => error.code === "resource-exhausted");
  assert.equal(stagedWrites, 0, "oversized correction must fail before the transaction stages any write");
});

test("injected Firestore capacity rejection before transaction commit leaves zero stock deltas", {
  skip: !process.env.FIRESTORE_EMULATOR_HOST,
  timeout: 20000,
}, async (context) => {
  const app = initializeApp({ projectId: "store-os-dev" });
  const db = getFirestore();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const storeId = `capacity-store-${suffix}`;
  const pointId = `capacity-point-${suffix}`;
  const productId = `capacity-product-${suffix}`;
  const entryId = `capacity-entry-${suffix}`;
  const originalOperationId = `capacity-original-${suffix}`;
  const correctionId = `corr_surtido_capacity-intent-${suffix}`;
  const revisionId = "2026-11";
  const refs = [
    db.doc(`adminStores/${storeId}`),
    db.doc(`points/${pointId}`),
    db.doc(`products/${productId}`),
    db.doc(`pointEntries/${entryId}`),
    db.doc(`pointOperations/${originalOperationId}`),
    db.doc(`pointOperations/${correctionId}`),
    db.doc(`adminStores/${storeId}/pointCloseRevisions/${revisionId}`),
  ];
  context.after(async () => {
    await Promise.all(refs.map((ref) => ref.delete()));
    await app.delete();
  });
  await Promise.all([
    refs[0].set({ ownerUid: "capacity-operator", memberUids: ["capacity-operator"] }),
    refs[1].set({ id: pointId, storeId, active: true }),
    refs[2].set({ id: productId, storeId, quantityOnHand: 5, cost: 4 }),
    refs[3].set({ id: entryId, storeId, pointId, productId, entryDate: "2026-11-22", quantity: 3,
      consumedQty: 0, markedPriceCents: 95000, unitCostCents: 40000, originOperationId: originalOperationId }),
    refs[4].set({ id: originalOperationId, storeId, pointId, kind: "surtido", physicalDate: "2026-11-22",
      lines: [{ productId, qty: 3 }] }),
  ]);

  let stagedWrites = 0;
  const handler = createCorrectPointStockingHandler({
    getDatabase: () => db,
    runTransaction: (database, updateFunction) => database.runTransaction(async (transaction) => {
      const trackedTransaction = new Proxy(transaction, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (["create", "delete", "set", "update"].includes(String(property))) {
            return (...args) => {
              stagedWrites += 1;
              return value.apply(target, args);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await updateFunction(trackedTransaction);
      assert.ok(stagedWrites >= 4, "the callable staged product, entry, correction and close-revision writes");
      const capacityError = new Error("Injected Firestore transaction request capacity rejection");
      capacityError.code = 8; // google.rpc.Code.RESOURCE_EXHAUSTED
      throw capacityError;
    }, { maxAttempts: 1 }),
  });

  await assert.rejects(handler({
    auth: { uid: "capacity-operator", token: {} },
    data: {
      storeId, pointId, originalOperationId, intentId: `capacity-intent-${suffix}`,
      motive: "Prueba sintética de rechazo de capacidad antes del commit.",
      changes: [{ entryId,
        expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
        after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 } }],
    },
  }), (error) => {
    assert.equal(error.code, 8, "the injected failure is RESOURCE_EXHAUSTED");
    return true;
  });
  assert.ok(stagedWrites >= 4);
  assert.equal((await refs[2].get()).get("quantityOnHand"), 5);
  assert.equal((await refs[3].get()).get("quantity"), 3);
  assert.equal((await refs[4].get()).get("lines")[0].qty, 3);
  assert.equal((await refs[5].get()).exists, false);
  assert.equal((await refs[6].get()).exists, false);
});

test("commit byte guard measures protobuf request with all correction writes", async (context) => {
  const app = initializeApp({ projectId: "store-os-dev" }, `commit-size-${Date.now()}`);
  const db = getFirestore(app);
  context.after(() => app.delete());

  const writes = [];
  for (let index = 0; index < 10; index += 1) {
    writes.push({
      kind: "update",
      ref: db.doc(`products/size-${index}`),
      beforeData: { snapshot: "x".repeat(900_000), quantityOnHand: index - 1 },
      data: { snapshot: "x".repeat(900_000), quantityOnHand: index, updatedAt: "2026-12-11T00:00:00.000Z" },
    });
    writes.push({
      kind: "update",
      ref: db.doc(`pointEntries/size-${index}`),
      beforeData: { variantId: "variant", updatedAt: "2026-12-10T00:00:00.000Z" },
      afterData: { updatedAt: "2026-12-11T00:00:00.000Z" },
      data: { variantId: FieldValue.delete(), updatedAt: "2026-12-11T00:00:00.000Z" },
    });
  }
  writes.push({ kind: "create", ref: db.doc("pointOperations/correction"), data: { changes: [{ entryId: "size-0" }] } });
  writes.push({ kind: "merge", ref: db.doc("adminStores/store/pointCloseRevisions/2026-12"), beforeData: { revision: 1 }, afterData: { revision: 2 }, data: { revision: FieldValue.increment(1) } });

  const requestBytes = firestoreCommitRequestBytes(db, writes);
  const footprintBytes = firestoreCommitFootprintBytes(db, writes);
  assert.ok(footprintBytes > requestBytes, "document and index mutations add to the encoded wire request");
  assert.ok(footprintBytes > MAX_STOCK_CORRECTION_FOOTPRINT_BYTES, `estimated commit footprint should exceed 8 MiB, got ${footprintBytes}`);
  assert.equal(stockCorrectionFootprintTooLarge(footprintBytes), true);
  assert.equal(stockCorrectionFootprintTooLarge(MAX_STOCK_CORRECTION_FOOTPRINT_BYTES), false);
});

test("slash-bearing document IDs are rejected before opening a Firestore transaction", async () => {
  const safeChange = {
    entryId: "entry-1",
    expected: { quantity: 3, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
    after: { quantity: 2, variantId: null, variantSizeId: null, markedPriceCents: 95000 },
  };
  const validData = {
    storeId: "store-1", pointId: "point-1", originalOperationId: "surt-1", intentId: "intent-1",
    motive: "Corrección autorizada.", changes: [safeChange],
  };
  for (const field of ["storeId", "pointId", "originalOperationId", "intentId"]) {
    let databaseRequested = false;
    const handler = createCorrectPointStockingHandler({
      getDatabase: () => { databaseRequested = true; throw new Error("database should not be opened"); },
      runTransaction: () => { throw new Error("transaction should not start"); },
    });
    await assert.rejects(
      handler({ data: { ...validData, [field]: "nested/collection/document" }, auth: { uid: "operator" } }),
      (error) => error.code === "invalid-argument",
      `${field} must reject path separators`,
    );
    assert.equal(databaseRequested, false, `${field} must fail before obtaining Firestore`);
  }

  let databaseRequested = false;
  const handler = createCorrectPointStockingHandler({
    getDatabase: () => { databaseRequested = true; throw new Error("database should not be opened"); },
    runTransaction: () => { throw new Error("transaction should not start"); },
  });
  await assert.rejects(
    handler({ data: { ...validData, changes: [{ ...safeChange, entryId: "nested/collection/document" }] }, auth: { uid: "operator" } }),
    (error) => error.code === "invalid-argument",
    "entryId must reject path separators",
  );
  assert.equal(databaseRequested, false, "entryId must fail before obtaining Firestore");
});
