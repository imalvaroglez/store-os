import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { protos } = require("@google-cloud/firestore-api");

// #605 (H2): Firestore commits at most 500 document writes per transaction.
// Mirrors src/lib/pointOfSale.ts (the app's TypeScript source of truth);
// firestoreBudget.port.test.ts fails if these figures drift from it. The
// corte budget lives inside the plan port (pointCutMath.mjs) so client
// preview and server refusal read the same rule.

export const MAX_TRANSACTION_WRITES = 500;
/** Corte creation: per-entry updates + corte doc + close revision + the
 * point's shared revision stamp (#670), reserving room for a later
 * anulación or corrección — pieces of a corte that exists must always be
 * able to come back. Every operation stamps EXACTLY once. */
export const CUT_FIXED_WRITES = 6;
/** A retiro: one update per distinct product doc, one per consumed entry,
 * the operation document, and the point's shared revision stamp (#670). */
export const WITHDRAW_FIXED_WRITES = 2;
/** A surtido writes each distinct warehouse product, each point entry, the
 * operation, and the shared revision stamp (#670). */
export const STOCK_FIXED_WRITES = 2;
/** A surtido correction writes the correction operation, the affected close
 * revision, and the point's shared revision stamp (#670). */
export const STOCK_CORRECTION_FIXED_WRITES = 3;
/** Anulación: per-entry restores + the annulment doc + the corte status
 * update + the close revision + the shared revision stamp (#670). */
export const ANNUL_FIXED_WRITES = 5;
/** Corrección: per-entry net delta + the replacement corte + the correction
 * doc + the original's status update + the close revision + the shared
 * revision stamp (#670). */
export const CORRECTION_FIXED_WRITES = 6;
export const MAX_STOCK_CORRECTION_FOOTPRINT_BYTES = 8 * 1024 * 1024;

/** Serialize the exact Write protos produced by the installed Firestore SDK.
 * The 64-byte transaction ID is a conservative placeholder; this performs no
 * network operation and includes the database name and every encoded write. */
export function firestoreCommitRequestBytes(db, writes) {
  const batch = db.batch();
  for (const write of writes) {
    if (write.kind === "update") batch.update(write.ref, write.data);
    else if (write.kind === "create") batch.create(write.ref, write.data);
    else if (write.kind === "merge") batch.set(write.ref, write.data, { merge: true });
    else throw new TypeError(`Unsupported Firestore write kind: ${write.kind}`);
  }
  const request = {
    database: batch._firestore.formattedName,
    writes: batch._ops.map(({ op }) => op()),
    transaction: Buffer.alloc(64),
  };
  return protos.google.firestore.v1.CommitRequest.encode(request).finish().byteLength;
}

const utf8StringSize = (value) => Buffer.byteLength(value, "utf8") + 1;
const INDEXED_VALUE_MAX_BYTES = 1500;

function documentNameBytes(path) {
  return path.split("/").reduce((total, segment) => total + utf8StringSize(segment), 16);
}

function fieldValueBytes(value) {
  if (value === null) return 1;
  if (typeof value === "string") return utf8StringSize(value);
  if (typeof value === "boolean") return 1;
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (value instanceof Date || (value && typeof value.toDate === "function")) return 8;
  if (Array.isArray(value)) return value.reduce((total, item) => total + fieldValueBytes(item), 0);
  if (value && typeof value === "object") {
    return Object.entries(value).reduce((total, [key, item]) =>
      total + utf8StringSize(key) + fieldValueBytes(item), 32);
  }
  return 0;
}

function documentBytes(path, data) {
  if (!data) return 0;
  return documentNameBytes(path) + 32 + Object.entries(data).reduce((total, [key, value]) =>
    total + utf8StringSize(key) + fieldValueBytes(value), 0);
}

/** Estimate automatic index bytes using Firestore's documented collection
 * scope entry formula. Maps are indexed whole and recursively; arrays have
 * whole-value ascending/descending entries and one array-contains entry per
 * element. Both before and after images are counted to cover index deletion
 * and insertion. This deliberately counts unchanged fields too. */
function automaticIndexBytes(path, data) {
  if (!data) return 0;
  const segments = path.split("/");
  const documentNameSize = documentNameBytes(path);
  const parentNameSize = segments.length > 2 ? documentNameBytes(segments.slice(0, -2).join("/")) : 0;
  let total = 0;
  const entryBytes = (fieldPath, value) =>
    documentNameSize + parentNameSize + utf8StringSize(fieldPath) +
    Math.min(INDEXED_VALUE_MAX_BYTES, fieldValueBytes(value)) + 32;
  const visit = (fieldPath, value) => {
    if (Array.isArray(value)) {
      total += 2 * entryBytes(fieldPath, value);
      for (const item of value) total += entryBytes(fieldPath, item);
      return;
    }
    if (value && typeof value === "object" && !(value instanceof Date) && typeof value.toDate !== "function") {
      total += 2 * entryBytes(fieldPath, value);
      for (const [key, nested] of Object.entries(value)) visit(`${fieldPath}.${key}`, nested);
      return;
    }
    total += 2 * entryBytes(fieldPath, value);
  };
  for (const [key, value] of Object.entries(data)) visit(key, value);
  return total;
}

/** Conservative local estimate of a Commit's total footprint: actual SDK
 * protobuf bytes plus old/new stored documents and old/new automatic index
 * entries. This assumes the checked-in default index settings; the capacity
 * suite fails if a touched collection gains an override or composite index.
 * The 8 MiB guard leaves room below Firestore's 10 MiB ceiling. */
export function firestoreCommitFootprintBytes(db, writes) {
  const wireBytes = firestoreCommitRequestBytes(db, writes);
  return writes.reduce((total, write) => {
    const afterData = write.afterData ?? write.data;
    const oldBytes = documentBytes(write.ref.path, write.beforeData);
    const newBytes = documentBytes(write.ref.path, afterData);
    const oldIndexes = automaticIndexBytes(write.ref.path, write.beforeData);
    const newIndexes = automaticIndexBytes(write.ref.path, afterData);
    return total + oldBytes + newBytes + oldIndexes + newIndexes;
  }, wireBytes);
}

export function stockCorrectionFootprintTooLarge(footprintBytes) {
  return footprintBytes > MAX_STOCK_CORRECTION_FOOTPRINT_BYTES;
}

/** Can this retiro commit in ONE transaction? `distinctProducts` are the
 * product docs its lines restore; `touchedEntries` the entry docs its FIFO
 * consumption updates. */
export function withdrawTooLarge(distinctProducts, touchedEntries) {
  return distinctProducts + touchedEntries + WITHDRAW_FIXED_WRITES > MAX_TRANSACTION_WRITES;
}

/** Can this surtido commit in ONE transaction? */
export function stockTooLarge(distinctProducts, newEntries) {
  return distinctProducts + newEntries + STOCK_FIXED_WRITES > MAX_TRANSACTION_WRITES;
}

/** Can this surtido correction commit in ONE transaction? */
export function stockCorrectionTooLarge(distinctProducts, changedEntries) {
  return distinctProducts + changedEntries + STOCK_CORRECTION_FIXED_WRITES > MAX_TRANSACTION_WRITES;
}
