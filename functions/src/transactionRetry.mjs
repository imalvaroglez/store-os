// #601: a Firestore transaction that loses a race or hits transient contention
// must never surface to the operator as "internal". In the emulator (and under
// heavy contention in production) the SDK's own in-transaction retry can be
// rejected with "Transaction is invalid or closed" (code 3) or an aborted
// contention code, killing the callable mid-flight. Each attempt here is a
// FRESH transaction after a jittered pause; point-cut intents are idempotent
// per intentId (a retry after success writes nothing), so re-running the whole
// body preserves every invariant. Mirrors the settled-write pattern of
// pointIdentity.mjs.
import { HttpsError } from "firebase-functions/v2/https";

// Five outer attempts (the SDK already retries inside each transaction) keep
// the worst-case latency bounded for the operator while settling the races
// observed in the emulator within one or two rounds.
const TX_ATTEMPTS = 5;
// Status codes of a lost race or a transient failure of the transaction.
const CONTENTION_CODES = new Set([10, 6, 409, 1, 2, 4, 13, 14, 16, 8]);
const LOST_RACE_CODES = new Set([10, 6, 409]);

function isLostRace(error) {
  return typeof error?.code === "number" && (LOST_RACE_CODES.has(error.code) ||
    (error.code === 3 && /transaction/i.test(String(error.message))));
}

function isContention(error) {
  return typeof error?.code === "number" && (CONTENTION_CODES.has(error.code) || isLostRace(error));
}

export async function runSettledTransaction(run, busyMessage) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isContention(error)) throw error;
      if (attempt >= TX_ATTEMPTS) {
        if (!isLostRace(error)) throw error;
        throw new HttpsError("aborted", busyMessage);
      }
      // The jitter keeps racing writers from retrying in lockstep.
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 150)));
    }
  }
}
