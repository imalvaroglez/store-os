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
/** Anulación: per-entry restores + the annulment doc + the corte status
 * update + the close revision + the shared revision stamp (#670). */
export const ANNUL_FIXED_WRITES = 5;
/** Corrección: per-entry net delta + the replacement corte + the correction
 * doc + the original's status update + the close revision + the shared
 * revision stamp (#670). */
export const CORRECTION_FIXED_WRITES = 6;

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
