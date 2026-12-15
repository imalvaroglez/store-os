import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";

const shareOrder = [
  { key: "ferCents", share: 0.5 },
  { key: "oliviaCents", share: 0.3 },
  { key: "investorCents", share: 0.2 },
];

function expectedSplit(totalCents) {
  const floors = shareOrder.map(({ share }) => Math.floor(totalCents * share));
  let remainder = totalCents - floors.reduce((sum, value) => sum + value, 0);
  const order = shareOrder.map(({ key, share }, index) => ({ key, index, fraction: totalCents * share - floors[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  const result = { ferCents: 0, oliviaCents: 0, investorCents: 0 };
  for (const row of order) {
    if (!remainder) break;
    result[row.key] += 1;
    remainder -= 1;
  }
  shareOrder.forEach(({ key }, index) => { result[key] += floors[index]; });
  return result;
}

function sameSplit(actual, expected) {
  return actual && shareOrder.every(({ key }) => Number.isSafeInteger(actual[key]) && actual[key] === expected[key]);
}

/** M2 (#653 devolución 13-dic): canonical election comparison for replays —
 * same set of (shareKey, counterpartyId, amountCents) triples regardless of
 * order, with no extra or missing entries. */
function sameCompensations(saved, incoming) {
  const keyOf = (election) => `${election.shareKey}|${election.counterpartyId}|${election.amountCents}`;
  const savedKeys = saved.map(keyOf).sort().join(";");
  const incomingKeys = incoming.map(keyOf).sort().join(";");
  return savedKeys === incomingKeys;
}

function latestByPeriod(closes) {
  const latest = new Map();
  for (const close of closes) {
    const previous = latest.get(close.period);
    if (!previous || close.version > previous.version) latest.set(close.period, close);
  }
  return [...latest.values()];
}


// #653 — confirmed RECEIVABLE balance per counterparty, the same doctrine as
// src/lib/ownerReceivables.ts (class-stable buckets; id = identity; a
// reimbursement reversal adds back only within the original's remainder).
// Compensation may never exceed what the confirmed evidence says is
// collectable — an unknown or unreadable ledger blocks the compensation.
const RECEIVABLE_CHARGES = new Set(["personal_charge_covered", "personal_withdrawal"]);

export function confirmedReceivableBalances(events) {
  const byId = new Map(events.map((event) => [event.id, event]));
  const buckets = new Map();
  const bump = (counterpartyId) => {
    const current = buckets.get(counterpartyId) ?? { charged: 0, reduced: 0 };
    buckets.set(counterpartyId, current);
    return current;
  };
  const reversedOf = new Map();
  for (const event of events) {
    const party = event.counterpartyId;
    if (!party) continue;
    if (RECEIVABLE_CHARGES.has(event.kind)) {
      bump(party).charged += event.amountCents;
    } else if (event.kind === "reimbursement") {
      bump(party).reduced += event.amountCents;
    } else if (event.kind === "distribution_compensation") {
      bump(party).reduced += event.amountCents;
    } else if (event.kind === "reimbursement_reversal") {
      const target = byId.get(event.reverses);
      if (!target || target.kind !== "reimbursement" || target.counterpartyId !== party) continue;
      const used = reversedOf.get(target.id) ?? 0;
      const bounded = Math.min(event.amountCents, target.amountCents - used);
      if (bounded > 0) {
        reversedOf.set(target.id, used + bounded);
        bump(party).reduced -= bounded;
      }
    }
  }
  const balances = new Map();
  for (const [party, bucket] of buckets) {
    balances.set(party, Math.max(0, bucket.charged - bucket.reduced));
  }
  return balances;
}

// CDMX is UTC-6 year-round (same convention as the rules): the compensation's
// OWN effective date is the authorization date in the store's time zone.
export function cdmxDateString(now = new Date()) {
  return new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// #653 — one election must satisfy: an AUTHORIZED counterparty of the store,
// the elected amount ≤ that share, and ≤ the counterparty's confirmed
// receivable balance (mismo titular/tienda; several elections share one
// balance). Anything beyond the evidence is rejected, never clamped: no
// result is adjusted toward an expected figure.
function validateCompensations({ storeSnap, split, compensations, ledgerSnap, distributionId }) {
  void distributionId;
  const store = storeSnap.data() ?? {};
  const authorized = new Set([
    store.ownerUid,
    ...(store.memberUids ?? []),
    ...(store.ownerLedgerCounterpartyIds ?? []),
  ].filter(Boolean));
  const balances = confirmedReceivableBalances(ledgerSnap.docs.map((snapshot) => snapshot.data()));
  // #653 (devolución Testing 13-dic, B1): mismo titular de extremo a extremo.
  // The store records which authorized counterparty HOLDS each share; an
  // election naming any other party — or a share with NO recorded holder — is
  // rejected outright (unknown holder is not "anyone", fail closed).
  const holders = store.distributionHolders ?? {};
  const used = new Map();
  for (const election of compensations) {
    if (!authorized.has(election.counterpartyId)) {
      throw new HttpsError("invalid-argument", "La contraparte no está autorizada en esta tienda.");
    }
    const holder = holders[election.shareKey];
    if (typeof holder !== "string" || !holder || holder !== election.counterpartyId) {
      throw new HttpsError(
        "invalid-argument",
        "Solo el mismo titular: la contraparte no es la titular registrada de esta participación.",
      );
    }
    if (election.amountCents > split[election.shareKey]) {
      throw new HttpsError("invalid-argument", "La compensación supera la participación autorizada.");
    }
    const balance = balances.get(election.counterpartyId) ?? 0;
    const already = used.get(election.counterpartyId) ?? 0;
    if (already + election.amountCents > balance) {
      throw new HttpsError("failed-precondition", "La compensación supera el saldo por cobrar confirmado.");
    }
    used.set(election.counterpartyId, already + election.amountCents);
  }
}

export const authorizeProfitDistribution = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const input = req.data ?? {};
    const { storeId, period, closeId, intentId, authorizedAmountCents } = input;
    if (typeof storeId !== "string" || !storeId || storeId.includes("/") ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(period ?? "") || typeof closeId !== "string" || !closeId || closeId.includes("/") ||
      typeof intentId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(intentId) ||
      !Number.isSafeInteger(authorizedAmountCents) || authorizedAmountCents <= 0) {
      throw new HttpsError("invalid-argument", "Revisa el periodo, la evidencia y el importe.");
    }
    const split = expectedSplit(authorizedAmountCents);
    if (!sameSplit(input.split, split)) {
      throw new HttpsError("invalid-argument", "El reparto no coincide con los porcentajes autorizados.");
    }

    // #653 — explicit compensation elections (optional): each one reduces the
    // participant's own share against their CONFIRMED receivable balance.
    const compensations = Array.isArray(input.compensations) ? input.compensations : [];
    if (compensations.some((election) =>
      !election || typeof election.counterpartyId !== "string" || !election.counterpartyId || election.counterpartyId.includes("/") ||
      !["ferCents", "oliviaCents", "investorCents"].includes(election.shareKey) ||
      !Number.isSafeInteger(election.amountCents) || election.amountCents <= 0)) {
      throw new HttpsError("invalid-argument", "Revisa las compensaciones elegidas.");
    }
    const seenElections = new Set();
    for (const election of compensations) {
      // M1 (devolución 13-dic): one election per SHARE, not per
      // share×counterparty — two elections could otherwise split one share
      // across parties and obscure the same-holder guarantee.
      if (seenElections.has(election.shareKey)) {
        throw new HttpsError("invalid-argument", "Cada compensación se elige una sola vez por participación.");
      }
      seenElections.add(election.shareKey);
    }

    const db = getFirestore();
    const storeRef = db.collection("adminStores").doc(storeId);
    const closeRef = db.collection("closes").doc(closeId);
    const distributionRef = db.collection("profitDistributions").doc(`${storeId}__${period}__${intentId}`);
    const closesQuery = db.collection("closes").where("storeId", "==", storeId);
    const distributionsQuery = db.collection("profitDistributions").where("storeId", "==", storeId).where("period", "==", period);

    return db.runTransaction(async (tx) => {
      const [storeSnap, closeSnap, closesSnap, distributionsSnap, existingSnap] = await Promise.all([
        tx.get(storeRef), tx.get(closeRef), tx.get(closesQuery), tx.get(distributionsQuery), tx.get(distributionRef),
      ]);
      if (!storeSnap.exists || storeSnap.get("ownerUid") !== req.auth.uid) {
        throw new HttpsError("permission-denied", "Solo la dueña de esta tienda puede autorizar el reparto.");
      }
      if (!closeSnap.exists || closeSnap.get("storeId") !== storeId || closeSnap.get("period") !== period || closeSnap.get("state") !== "closed") {
        throw new HttpsError("failed-precondition", "El cierre oficial de este periodo ya no está disponible.");
      }
      if (existingSnap.exists) {
        const saved = existingSnap.data();
        if (saved.authorizedAmountCents !== authorizedAmountCents || saved.closeId !== closeId ||
          saved.authorizedByUid !== req.auth.uid || !sameSplit(saved.split, split) ||
          // M2 (devolución 13-dic): the compensations ARE part of the intent's
          // identity — a replay carrying different elections must not pass as
          // the same authorization (it would silently mismatch the ledger
          // events already written under the deterministic ids).
          !sameCompensations(Array.isArray(saved.compensations) ? saved.compensations : [], compensations)) {
          throw new HttpsError("already-exists", "Este intento ya se usó con otro importe o compensación.");
        }
        // #653: a replayed intent replays its compensations too. The
        // distribution and its non-monetary events were written in ONE
        // transaction, so a doc that exists with identical content means the
        // compensations already exist under their deterministic ids —
        // re-validating them against the post-compensation balance would
        // double-count. The replay is idempotent, nothing else is written.
        return { id: distributionRef.id };
      }

      const latest = latestByPeriod(closesSnap.docs.map((snapshot) => snapshot.data()));
      const currentClose = latest.find((candidate) => candidate.period === period);
      if (!currentClose || currentClose.id !== closeId) {
        throw new HttpsError("failed-precondition", "El cierre cambió. Vuelve a revisar el periodo.");
      }
      const priorCloses = latest.filter((candidate) => candidate.period < period);
      if (priorCloses.some((candidate) => !Number.isSafeInteger(candidate.totals?.operatingResultCents))) {
        throw new HttpsError("failed-precondition", "El resultado de un cierre previo no se puede verificar.");
      }
      const losses = priorCloses
        .reduce((sum, candidate) => sum + Math.max(0, -candidate.totals.operatingResultCents), 0);
      const result = currentClose.totals?.operatingResultCents;
      if (!Number.isSafeInteger(result) || !Number.isSafeInteger(losses)) {
        throw new HttpsError("failed-precondition", "El resultado del cierre no se puede verificar.");
      }
      const baseCents = Math.max(0, result - Math.min(Math.max(0, losses), Math.max(0, result)));
      const alreadyAuthorized = distributionsSnap.docs.reduce((sum, snapshot) => sum + (snapshot.get("authorizedAmountCents") ?? 0), 0);
      if (!Number.isSafeInteger(alreadyAuthorized) || !Number.isSafeInteger(alreadyAuthorized + authorizedAmountCents) ||
        alreadyAuthorized + authorizedAmountCents > baseCents) {
        throw new HttpsError("failed-precondition", "El importe supera la utilidad pendiente de este cierre.");
      }

      // #653 — revalidate every election against the CURRENT confirmed
      // balances inside the same transaction, then write the distribution and
      // its non-monetary compensation events atomically.
      const ledgerSnap = compensations.length > 0
        ? await tx.get(db.collection("ownerLedgerEvents").where("storeId", "==", storeId))
        : null;
      if (ledgerSnap) {
        validateCompensations({ storeSnap, split, compensations, ledgerSnap, distributionId: distributionRef.id });
      }

      const now = new Date().toISOString();
      tx.create(distributionRef, {
        id: distributionRef.id, intentId, storeId, period, closeId, authorizedAmountCents, split,
        status: "authorized", authorizedByUid: req.auth.uid, authorizedAt: now, createdBy: req.auth.uid, createdAt: now,
        compensations,
      });
      const economicDate = cdmxDateString();
      for (const election of compensations) {
        const eventId = `${storeId}__${distributionRef.id}__${election.shareKey}`;
        tx.create(db.collection("ownerLedgerEvents").doc(eventId), {
          id: eventId,
          storeId,
          kind: "distribution_compensation",
          counterpartyId: election.counterpartyId,
          amountCents: election.amountCents,
          economicDate,
          concept: `Compensación reparto ${period}`,
          originRef: distributionRef.id,
          shareKey: election.shareKey,
          createdAt: now,
          createdBy: req.auth.uid,
        });
      }
      return { id: distributionRef.id };
    });
  }
);
