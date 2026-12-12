// #670 — the lifecycle half of a point's configuration: DEACTIVATION and its
// preflight. A point stops selling only when every commercial balance of its
// own history is zero — available merchandise, assigned exhibitors, unpaid
// cut receivables, credit in favor and pending reconciliation adjustments
// (#601). Nothing is recomputed or rewritten: the callable only READS the
// evidence the trusted operations left and flips `active`, so the point keeps
// its id, configuration and whole history. Reactivation (which must
// revalidate active-name uniqueness) lives in pointIdentity.mjs with the
// rename/create coordination. The suggested commission (#599) and the price
// level are prospective configuration writes that #670 keeps on the points
// doc itself under the Firestore rules; they never touch evidence.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { cutSettlementTotals } from "./pointCut.mjs";

// Mirrors firestore.rules isAllowlistedSuperAdmin (see pointIdentity.mjs).
const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);

function isDocumentId(id) {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && !id.includes("/");
}

/** The five reasons a point cannot stop selling yet, each naming its source
 * record so the operator can go look at it. `collect` is either tx.get (the
 * deactivating transaction, so every read conflicts with a concurrent
 * commercial write) or a plain read helper (the status preflight). */
async function collectBlockers(collect, db, storeId, pointId) {
  const block = (read) => (snap) => snap.docs.filter((doc) => (doc.get("storeId") ?? "") === storeId && read(doc));

  const entries = await collect(db.collection("pointEntries").where("pointId", "==", pointId));
  const merchandise = entries.docs
    .filter((doc) => (doc.get("storeId") ?? "") === storeId)
    .map((doc) => ({
      entryId: doc.id,
      remainingUnits: (Number(doc.get("quantity")) || 0) - (Number(doc.get("consumedQty")) || 0),
      productName: typeof doc.get("productName") === "string" ? doc.get("productName") : undefined,
    }))
    .filter((entry) => entry.remainingUnits > 0);

  const exhibitorPieces = block((doc) => doc.get("withdrawnAt") === undefined)(
    await collect(db.collection("pointExhibitors").where("pointId", "==", pointId)),
  ).map((doc) => ({
    pieceId: doc.id,
    name: typeof doc.get("name") === "string" ? doc.get("name") : undefined,
  }));

  const operations = (await collect(db.collection("pointOperations").where("pointId", "==", pointId)))
    .docs.filter((doc) => (doc.get("storeId") ?? "") === storeId);

  const pendingAdjustments = operations
    .filter((doc) => doc.get("financialAdjustment")?.status === "pending")
    .map((doc) => ({
      operationId: doc.id,
      sourcePeriod: typeof doc.get("financialAdjustment")?.sourcePeriod === "string"
        ? doc.get("financialAdjustment").sourcePeriod : undefined,
    }));

  // Receivable and credit come from the SAME settlement truth the cut
  // dialogs show: chain tips (a replaced corte is not owed anymore) settled
  // by their cobros, devoluciones and credit applications.
  const cortesById = new Map(operations
    .filter((doc) => doc.get("kind") === "corte")
    .map((doc) => [doc.id, doc]));
  const events = operations
    .filter((doc) => ["cobro", "devolucion", "aplicacion_saldo"].includes(doc.get("kind")))
    .map((doc) => ({
      kind: doc.get("kind"),
      amountCents: doc.get("amountCents"),
      corteId: doc.get("corteId"),
      creditFromCorteId: doc.get("creditFromCorteId"),
      creditToCorteId: doc.get("creditToCorteId"),
    }));
  const receivable = [];
  const credit = [];
  for (const corte of cortesById.values()) {
    if (corte.get("replacedByCorteId") || corte.get("status") === "anulado") continue;
    const chain = new Set([corte.id]);
    let current = corte;
    while (current.get("replacesCorteId")) {
      const parent = cortesById.get(current.get("replacesCorteId"));
      if (!parent || chain.has(parent.id)) {
        throw new HttpsError("failed-precondition", "La cadena de correcciones del corte no tiene evidencia completa.");
      }
      chain.add(parent.id);
      current = parent;
    }
    // Unknown is never zero: a cut whose net is not evidenced cannot be
    // settled away by deactivation — it blocks, named, until it is reviewed.
    const netCents = corte.get("totals")?.netCents;
    const settlement = cutSettlementTotals(netCents, events, chain);
    if (settlement.dueCents > 0) {
      receivable.push({ corteId: corte.id, dueCents: settlement.dueCents });
    }
    if (settlement.creditAvailableCents > 0) {
      credit.push({ corteId: corte.id, creditCents: settlement.creditAvailableCents });
    }
  }

  return { merchandise, exhibitorPieces, receivable, credit, pendingAdjustments };
}

function assertNoBlockers({ merchandise, exhibitorPieces, receivable, credit, pendingAdjustments }) {
  const blockers = [
    ...merchandise.map((entry) => ({ kind: "merchandise", ...entry })),
    ...exhibitorPieces.map((piece) => ({ kind: "exhibitors", ...piece })),
    ...receivable.map((due) => ({ kind: "receivable", ...due })),
    ...credit.map((inFavor) => ({ kind: "credit", ...inFavor })),
    ...pendingAdjustments.map((adjustment) => ({ kind: "pendingAdjustment", ...adjustment })),
  ];
  if (blockers.length) {
    throw new HttpsError("failed-precondition", "El punto aún no se puede desactivar.", { blockers });
  }
}

export const configurePoint = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Inicia sesión.");

    const { action, storeId, pointId } = req.data ?? {};
    if (!isDocumentId(storeId) || !isDocumentId(pointId) || !["status", "deactivate"].includes(action)) {
      throw new HttpsError("invalid-argument", "Revisa la tienda, el punto y la acción de configuración.");
    }

    const db = getFirestore();
    const store = db.collection("adminStores").doc(storeId);
    const point = db.collection("points").doc(pointId);
    const email = String(req.auth.token.email ?? "").toLowerCase();
    // #610: platform emails only count with a VERIFIED token (same as
    // firestore.rules); an unverified claimant falls to plain membership.
    const platformAdmin = PLATFORM_ADMIN_EMAILS.has(email) && req.auth.token.email_verified === true;

    async function readMembership(tx) {
      // #670: the point↔store pairing is checked FIRST — a caller naming a
      // store they do not belong to learns nothing about it (not-found), and
      // only then does membership gate the store's own points.
      const current = await tx.get(point);
      if (!current.exists || (current.get("storeId") ?? "") !== storeId) {
        throw new HttpsError("not-found", "No se encontró el punto de venta de esta tienda.");
      }
      const membership = await tx.get(store);
      if (!membership.exists || (!platformAdmin &&
        membership.get("ownerUid") !== req.auth.uid &&
        !(membership.get("memberUids") ?? []).includes(req.auth.uid))) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }
      return current;
    }

    if (action === "status") {
      // Read-only preflight: what, exactly, still prevents deactivation.
      const plain = { get: (q) => q.get() };
      const current = await readMembership(plain);
      if (current.get("active") === false) return { active: false, blockers: [] };
      const collected = await collectBlockers(plain.get, db, storeId, pointId);
      return {
        active: true,
        blockers: [
          ...collected.merchandise.map((entry) => ({ kind: "merchandise", ...entry })),
          ...collected.exhibitorPieces.map((piece) => ({ kind: "exhibitors", ...piece })),
          ...collected.receivable.map((due) => ({ kind: "receivable", ...due })),
          ...collected.credit.map((inFavor) => ({ kind: "credit", ...inFavor })),
          ...collected.pendingAdjustments.map((adjustment) => ({ kind: "pendingAdjustment", ...adjustment })),
        ],
      };
    }

    // deactivate: every balance is re-read INSIDE the transaction, and the
    // point doc itself is read and written, so a concurrent commercial
    // operation (which stamps the point's shared revision) aborts this
    // transaction — or this commit aborts that operation, which then
    // revalidates `active` and refuses. Neither order can leave an inactive
    // point holding merchandise, exhibitors or money.
    return db.runTransaction(async (tx) => {
      const current = await readMembership(tx);
      if (current.get("active") === false) {
        throw new HttpsError("failed-precondition", "El punto de venta ya está desactivado.");
      }
      assertNoBlockers(await collectBlockers((q) => tx.get(q), db, storeId, pointId));
      const at = new Date().toISOString();
      tx.update(point, {
        active: false, updatedAt: at, deactivatedAt: at, deactivatedBy: req.auth.uid,
        operationRevision: (Number(current.get("operationRevision")) || 0) + 1,
      });
      return { deactivated: true, pointId, deactivatedAt: at };
    });
  },
);
