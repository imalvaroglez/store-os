// #524 cortes/cobros: TRUSTED point-of-sale operations. Firestore rules deny
// every client write to pointEntries/pointOperations (the Admin SDK bypasses
// rules), so THESE callables are the only way to register a corte, its cobro
// or its anulación. Each callable: authenticates the caller, resolves
// membership, re-derives the WHOLE plan from fresh data inside ONE
// transaction (never trusting client figures — the same math the app's
// preview shows, kept in lockstep by pointCutMathPort.test), and writes the
// entry consumptions + append-only evidence atomically. Idempotent per
// intentId: a retry after success writes nothing.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { planCortePort, summarizeCutAllocations } from "./pointCutMath.mjs";
import { ANNUL_FIXED_WRITES, CORRECTION_FIXED_WRITES, MAX_TRANSACTION_WRITES } from "./firestoreBudget.mjs";
import { markPointOperationIntentRefused } from "./pointOperationIntents.mjs";
import { runSettledTransaction } from "./transactionRetry.mjs";

// Mirrors firestore.rules isAllowlistedSuperAdmin (see applyCredit.mjs).
const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NO_WRITE_CODES = new Set(["failed-precondition", "invalid-argument", "permission-denied", "not-found", "unauthenticated", "aborted"]);
const COUNTER_REQUIRES_SUPPORT = "No se realizó la operación. El contador de piezas no coincide con los movimientos registrados; requiere revisión de soporte.";

async function requireOperator(tx, db, storeId, auth) {
  const uid = auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
  const email = String(auth?.token?.email ?? "").toLowerCase();
  // #610: a platform email only counts when the token proves it VERIFIED —
  // the same condition firestore.rules demands from super_admin. An
  // unverified account claiming the address falls through to membership.
  if (PLATFORM_ADMIN_EMAILS.has(email) && auth?.token?.email_verified === true) return;
  // Keep authorization in the same transaction as the movement. A concurrent
  // membership revocation then conflicts and retries against the new record.
  const snap = await tx.get(db.collection("adminStores").doc(storeId));
  const members = snap.get("memberUids") ?? [];
  const owner = snap.get("ownerUid");
  if (!members.includes(uid) && owner !== uid) {
    throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
  }
}

function isRealDate(text) {
  if (typeof text !== "string" || !DATE_RE.test(text)) return false;
  const [y, m, d] = text.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** #670: shared with pointConfiguration.mjs, which reuses the same settlement
 * truth to decide whether a point still has money out or credit in favor. */
export function cutSettlementTotals(netCents, operations, cutIds) {
  if (!Number.isSafeInteger(netCents) || netCents < 0) {
    throw new HttpsError("failed-precondition", "El neto del corte no tiene evidencia completa.");
  }
  const sum = (events, predicate) => {
    let cents = 0;
    for (const event of events.filter(predicate)) {
      const amount = event.amountCents;
      if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(cents + amount)) return null;
      cents += amount;
    }
    return cents;
  };
  const receivedCents = sum(operations, (event) => event.kind === "cobro" && cutIds.has(event.corteId));
  const refundedCents = sum(operations, (event) => event.kind === "devolucion" && cutIds.has(event.corteId));
  const creditAppliedCents = sum(operations, (event) => event.kind === "aplicacion_saldo" && cutIds.has(event.creditFromCorteId));
  const creditReceivedCents = sum(operations, (event) => event.kind === "aplicacion_saldo" && cutIds.has(event.creditToCorteId));
  if ([receivedCents, refundedCents, creditAppliedCents, creditReceivedCents].some((value) => value === null)) {
    throw new HttpsError("failed-precondition", "La evidencia de cobros, devoluciones o aplicaciones del corte está incompleta.");
  }
  const fundedCents = receivedCents + creditReceivedCents;
  const consumedCreditCents = refundedCents + creditAppliedCents;
  if (!Number.isSafeInteger(fundedCents) || !Number.isSafeInteger(consumedCreditCents)) {
    throw new HttpsError("failed-precondition", "El saldo acumulado excede el rango monetario permitido.");
  }
  const grossCreditCents = Math.max(0, fundedCents - netCents);
  if (consumedCreditCents > grossCreditCents) {
    throw new HttpsError("failed-precondition", "La corrección dejaría sin respaldo una devolución o aplicación ya confirmada.");
  }
  return {
    receivedCents,
    refundedCents,
    creditAppliedCents,
    creditReceivedCents,
    dueCents: Math.max(0, netCents - fundedCents),
    creditAvailableCents: grossCreditCents - consumedCreditCents,
  };
}

function assertCutSettlementStatus(cut, settlement) {
  if (cut.status === "cobrado" && settlement.dueCents !== 0) {
    throw new HttpsError("failed-precondition", "El estado del corte no coincide con la evidencia de cobro; requiere revisión antes de continuar.");
  }
}

function cutFinancialDelta(previous, next) {
  const delta = (key) => Number.isSafeInteger(previous?.[key]) && Number.isSafeInteger(next?.[key])
    ? next[key] - previous[key]
    : null;
  const values = {
    grossSaleCents: delta("grossSaleCents"),
    soldCostCents: delta("soldCostCents"),
    commissionCents: delta("commissionCents"),
    writeOffCostCents: delta("writeOffCostCents"),
  };
  return { ...values, complete: Object.values(values).every(Number.isSafeInteger) };
}

function verifiedCutChain(corteId, cut, operationsById) {
  const ids = new Set([corteId]);
  let current = cut;
  while (current.replacesCorteId) {
    const parent = operationsById.get(current.replacesCorteId);
    if (!parent || parent.replacedByCorteId !== current.id || ids.has(parent.id)) {
      throw new HttpsError("failed-precondition", "La cadena de correcciones del corte no tiene evidencia completa.");
    }
    ids.add(parent.id);
    current = parent;
  }
  return ids;
}

function isoNow() {
  return new Date().toISOString();
}


// #670: the point's shared revision stamp — called at the START of the
// transaction's write phase (all reads already done; Firestore requires
// reads before writes). See readPoint for why every operation writes it — EXACTLY once per operation (#670 return: never per item).
function stampPointRevision(tx, db, pointId) {
  tx.update(db.collection("points").doc(pointId), { operationRevision: FieldValue.increment(1) });
}

async function readPoint(tx, db, storeId, pointId) {
  const snap = await tx.get(db.collection("points").doc(pointId));
  if (!snap.exists || (snap.get("storeId") ?? "") !== storeId) {
    throw new HttpsError("not-found", "No se encontró el punto de venta de esta tienda.");
  }
  if (snap.get("active") === false) {
    throw new HttpsError("failed-precondition", "El punto de venta está desactivado.");
  }
  return snap;
}

/** #598: the selection travels as the allocations the operator reviewed. A
 * malformed expectation is refused as an argument, never compared as if it
 * were one. */
function validExpectedGroups(groups) {
  return Array.isArray(groups) && groups.every((group) =>
    Number.isSafeInteger(group?.lineIndex) && Array.isArray(group?.allocations) &&
    group.allocations.every((allocation) =>
      typeof allocation?.entryId === "string" && Number.isSafeInteger(allocation.quantity) && allocation.quantity > 0));
}

function cutIntentPayload({ effectiveDate, commissionRate, commissionRateDecimal, observations, lines, writeOffs, expectedSaleAllocations, expectedWriteOffAllocations }) {
  const lineKey = (line) => [line.productId, line.variantId ?? "", line.markedPriceCents, line.soldQty];
  const writeOffKey = (line) => [line.productId, line.variantId ?? "", line.qty, line.reason];
  const allocationGroupsKey = (groups) => groups.map((group) => [
    group.lineIndex, group.allocations.map(({ entryId, quantity }) => [entryId, quantity]),
  ]);
  return JSON.stringify({
    effectiveDate,
    commissionRate,
    commissionRateDecimal: commissionRateDecimal ?? "",
    observations: observations?.trim() ?? "",
    lines: lines.map(lineKey),
    writeOffs: writeOffs.map(writeOffKey),
    expectedSaleAllocations: allocationGroupsKey(expectedSaleAllocations),
    expectedWriteOffAllocations: allocationGroupsKey(expectedWriteOffAllocations),
  });
}

function savedCutIntentPayload(saved) {
  const payload = saved.get("intentPayload") ?? cutIntentPayload({
    effectiveDate: saved.get("effectiveDate"),
    commissionRate: saved.get("commissionRate"),
    commissionRateDecimal: saved.get("commissionRateDecimal"),
    observations: saved.get("observations") ?? "",
    lines: saved.get("lines") ?? [],
    writeOffs: saved.get("writeOffs") ?? [],
    expectedSaleAllocations: saved.get("saleAllocations") ?? [],
    expectedWriteOffAllocations: saved.get("writeOffAllocations") ?? [],
  });
  return normalizeCutIntentPayload(payload);
}

// Old cuts persisted the same intent before commissionRateDecimal existed.
// Normalize that one absent field so an identical retry stays idempotent.
function normalizeCutIntentPayload(payload) {
  const value = JSON.parse(payload);
  if (Object.hasOwn(value, "commissionRateDecimal")) return payload;
  const { effectiveDate, commissionRate, ...rest } = value;
  return JSON.stringify({ effectiveDate, commissionRate, commissionRateDecimal: "", ...rest });
}

function validateLines(lines, writeOffs) {
  for (const line of lines ?? []) {
    if (typeof line?.productId !== "string" || !line.productId) {
      throw new HttpsError("invalid-argument", "Cada línea de venta necesita su producto.");
    }
    // #461: the talla is optional but, when present, must be an id — the
    // plan consumes entries of THAT exact combination only.
    if (line.variantSizeId !== undefined && typeof line.variantSizeId !== "string") {
      throw new HttpsError("invalid-argument", "La talla de la línea de venta no es válida.");
    }
    if (!Number.isSafeInteger(line.markedPriceCents) || line.markedPriceCents <= 0) {
      throw new HttpsError("invalid-argument", "Cada línea de venta necesita el precio marcado de las piezas vendidas.");
    }
    if (!Number.isSafeInteger(line.soldQty) || line.soldQty <= 0) {
      throw new HttpsError("invalid-argument", "La cantidad vendida debe ser entera y mayor a cero.");
    }
  }
  for (const writeOff of writeOffs ?? []) {
    if (typeof writeOff?.productId !== "string" || !writeOff.productId) {
      throw new HttpsError("invalid-argument", "Cada baja necesita su producto.");
    }
    if (writeOff.variantSizeId !== undefined && typeof writeOff.variantSizeId !== "string") {
      throw new HttpsError("invalid-argument", "La talla de la baja no es válida.");
    }
    if (!Number.isSafeInteger(writeOff.qty) || writeOff.qty <= 0) {
      throw new HttpsError("invalid-argument", "Cada baja necesita una cantidad mayor a cero.");
    }
    if (typeof writeOff.reason !== "string" || !writeOff.reason.trim()) {
      throw new HttpsError("invalid-argument", "Cada baja necesita su motivo.");
    }
  }
}

async function validateCutProducts(tx, db, storeId, lines, writeOffs) {
  const requested = [...lines, ...writeOffs];
  const ids = [...new Set(requested.map((line) => line.productId))];
  const snaps = await Promise.all(ids.map((id) => tx.get(db.collection("products").doc(id))));
  const products = new Map(ids.map((id, index) => [id, snaps[index]]));
  for (const line of requested) {
    const product = products.get(line.productId);
    if (!product?.exists || product.get("storeId") !== storeId) {
      throw new HttpsError("failed-precondition", "El producto del corte ya no pertenece a esta tienda.");
    }
    if (product.get("status") === "archived") {
      throw new HttpsError("failed-precondition", "El producto está archivado y ya no se puede usar en este corte.");
    }
    const variants = Array.isArray(product.get("variants")) ? product.get("variants") : [];
    if (variants.length > 0 && !line.variantId) {
      throw new HttpsError("failed-precondition", "La línea necesita el color elegido del diseño.");
    }
    if (line.variantId && !variants.some((variant) => variant?.id === line.variantId)) {
      throw new HttpsError("failed-precondition", "La variante elegida ya no existe en el diseño del producto.");
    }
    if (line.variantSizeId) {
      const variant = variants.find((candidate) => candidate?.id === line.variantId);
      const size = Array.isArray(variant?.sizes)
        ? variant.sizes.find((candidate) => candidate?.id === line.variantSizeId)
        : undefined;
      if (!size) {
        throw new HttpsError(
          "failed-precondition",
          `La talla ${line.variantSize ?? line.variantSizeId} ya no existe en el color ${variant?.color ?? ""}; revisa el diseño antes de registrar el corte.`
        );
      }
    }
  }
}

/**
 * Register a point's corte (visit): sold quantities + write-offs + the
 * confirmed commission rate, on an EFFECTIVE date (the month that collects
 * the sale, even when the payment lands later).
 * data: { storeId, pointId, intentId, effectiveDate, commissionRate,
 *         commissionRateDecimal?,
 *         lines: [{productId, variantId?, markedPriceCents, soldQty}],
 *         writeOffs: [{productId, variantId?, qty, reason}] }
 */
// #524 QA dictamen (mayor): the store's AUTHORIZED monthly closes — read
// INSIDE each transaction so a close that lands mid-flight is honored.
export async function sealedPeriods(tx, db, storeId, maxPeriods = undefined) {
  let query = db.collection("closes").where("storeId", "==", storeId);
  if (Number.isSafeInteger(maxPeriods) && maxPeriods >= 0) query = query.limit(maxPeriods + 1);
  const snap = await tx.get(query);
  if (Number.isSafeInteger(maxPeriods) && maxPeriods >= 0 && snap.size > maxPeriods) {
    throw new HttpsError("resource-exhausted", "El historial de cierres excede el límite de revisión segura.");
  }
  return new Set(snap.docs.map((doc) => (doc.get("period") ?? doc.get("month"))).filter(Boolean));
}

export function assertOpenPeriod(sealed, isoDate, message) {
  const period = String(isoDate ?? "").slice(0, 7);
  if (!isRealDate(isoDate)) throw new HttpsError("failed-precondition", "La fecha efectiva de este movimiento requiere revisión.");
  if (sealed.has(period)) {
    throw new HttpsError("failed-precondition", `Ese mes ya está cerrado y autorizado; no se puede ${message}.`);
  }
}

export function bumpPointCloseRevision(tx, db, storeId, date) {
  const period = date.slice(0, 7);
  const ref = db.collection("adminStores").doc(storeId).collection("pointCloseRevisions").doc(period);
  tx.set(ref, { revision: FieldValue.increment(1) }, { merge: true });
}

/** #599: the corte's commission — the historic stored number, or the exact
 * decimal text the client sends alongside it (it must read the same as the
 * number). Zero is valid. Returns what the exact math consumes. */
function requireCutCommission(rate, decimal) {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new HttpsError("invalid-argument", "La comisión debe estar entre 0% y 100%.");
  }
  if (decimal !== undefined && (typeof decimal !== "string" ||
    !/^(?:0(?:\.\d{1,26})?|1(?:\.0{1,26})?)$/.test(decimal) || Number(decimal) !== rate)) {
    throw new HttpsError("invalid-argument", "Revisa el porcentaje de comisión.");
  }
  return decimal ?? rate;
}

export const registerPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, intentId, effectiveDate, commissionRate, commissionRateDecimal, observations, expectedSaleAllocations, expectedWriteOffAllocations } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    const writeOffs = Array.isArray(req.data?.writeOffs) ? req.data.writeOffs : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (!isRealDate(effectiveDate)) throw new HttpsError("invalid-argument", "La fecha efectiva del corte no es una fecha real.");
    const effectiveRate = requireCutCommission(commissionRate, commissionRateDecimal);
    if (lines.length === 0 && writeOffs.length === 0) {
      throw new HttpsError("invalid-argument", "El corte no tiene ventas ni bajas.");
    }
    if (observations !== undefined && (typeof observations !== "string" || observations.length > 500)) {
      throw new HttpsError("invalid-argument", "Las observaciones admiten hasta 500 caracteres.");
    }
    validateLines(lines, writeOffs);
    if (!validExpectedGroups(expectedSaleAllocations) || !validExpectedGroups(expectedWriteOffAllocations)) {
      throw new HttpsError("invalid-argument", "Revisa las entradas seleccionadas.");
    }
    const intentPayload = cutIntentPayload({
      effectiveDate, commissionRate, commissionRateDecimal, observations, lines, writeOffs, expectedSaleAllocations, expectedWriteOffAllocations,
    });

    const db = getFirestore();
    const opId = `corte_${intentId}`;
    try {
      return await db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // Idempotency first: this exact intent already landed → nothing to do.
      const opRef = db.collection("pointOperations").doc(opId);
      const saved = await tx.get(opRef);
      if (saved.exists) {
        checkIntent(saved, storeId, pointId);
        if (savedCutIntentPayload(saved) !== intentPayload) {
          const units = (saved.get("lines") ?? []).reduce((sum, line) => sum + line.soldQty, 0) +
            (saved.get("writeOffs") ?? []).reduce((sum, writeOff) => sum + writeOff.qty, 0);
          return {
            registered: false,
            alreadyRegistered: false,
            intentMismatch: true,
            existingOperation: { id: opId, units },
          };
        }
        return { registered: false, alreadyRegistered: true, corteId: opId, totals: saved.get("totals") };
      }
      // #524 QA r2/M1: idempotency runs BEFORE the sealed-month guard — a
      // retry of the SAME intent after the month got sealed answers
      // idempotently, never with the sealed rejection.
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, effectiveDate, "registrar un corte de un mes cerrado");
      await readPoint(tx, db, storeId, pointId);

      // Fresh evidence — the plan is re-derived server-side, never trusted.
      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs
        .filter((docSnap) => docSnap.get("storeId") === storeId)
        .map((docSnap) => ({ ...docSnap.data(), id: docSnap.id }));
      await validateCutProducts(tx, db, storeId, lines, writeOffs);
      const plan = planCortePort(entries, lines, writeOffs, effectiveRate, effectiveDate);
      if (plan.errors.length > 0) {
        throw new HttpsError("failed-precondition", plan.errors.join(" "));
      }

      for (const [expectedGroups, groups] of [
        [expectedSaleAllocations, plan.saleAllocations], [expectedWriteOffAllocations, plan.writeOffAllocations],
      ]) {
        const allocationKeys = (groups) => groups.map((group) => [
          group.lineIndex, group.allocations.map(({ entryId, quantity }) => [entryId, quantity]),
        ]);
        if (JSON.stringify(allocationKeys(expectedGroups)) !== JSON.stringify(allocationKeys(groups))) {
          throw new HttpsError("failed-precondition", "Cambió el inventario del corte. Vuelve a la selección y revisa las piezas antes de confirmar.");
        }
      }

      const at = isoNow();
      const by = req.auth.uid;
      stampPointRevision(tx, db, pointId); // ONE per corte (#670)
      // Sales before write-offs is already the plan's order; each allocation
      // lands on ITS entry (the FIFO evidence #524 demands).
      const consumption = new Map();
      for (const group of [...plan.saleAllocations, ...plan.writeOffAllocations]) {
        for (const allocation of group.allocations) {
          consumption.set(allocation.entryId, (consumption.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      for (const [entryId, quantity] of consumption) {
        const entryDoc = entriesSnap.docs.find((docSnap) => docSnap.id === entryId);
        tx.update(entryDoc.ref, {
          consumedQty: FieldValue.increment(quantity),
          updatedAt: at,
        });
      }
      const totals = plan.totals;
      tx.set(opRef, {
        id: opId,
        storeId,
        pointId,
        kind: "corte",
        intentionId: intentId,
        effectiveDate,
        ...(observations?.trim() ? { observations: observations.trim() } : {}),
        commissionRate,
        ...(commissionRateDecimal === undefined ? {} : { commissionRateDecimal }),
        lines,
        writeOffs,
        intentPayload,
        saleAllocations: plan.saleAllocations,
        writeOffAllocations: plan.writeOffAllocations,
        totals,
        // A zero net needs no collection trip; anything else waits for its
        // first confirmed receipt, whose amount/date/method are preserved.
        status: totals.netCents === 0 ? "sin_cobro" : "pendiente_de_cobro",
        amountReceivedCents: 0,
        creditReceivedCents: 0,
        remainingDueCents: totals.netCents,
        creditAvailableCents: 0,
        confirmedBy: by,
        confirmedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, effectiveDate);
        return { registered: true, corteId: opId, totals };
      });
    } catch (error) {
      if (NO_WRITE_CODES.has(error?.code)) {
        await markPointOperationIntentRefused({ uid: req.auth?.uid, storeId, pointId, kind: "cut", intentId });
      }
      throw error;
    }
  }
);

/**
 * Register the corte's cobro: the FULL net (the issue fixes the proposal),
 * on the REAL date the money arrived, with its method.
 * data: { storeId, pointId, corteId, intentId, method: "cash"|"transfer", date }
 */
export const registerPointCutPayment = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, amountCents: requestedAmountCents, method, date } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (method !== "cash" && method !== "transfer") throw new HttpsError("invalid-argument", "El medio de cobro no es válido.");
    if (!isRealDate(date)) throw new HttpsError("invalid-argument", "La fecha real del cobro no es una fecha real.");
    if (requestedAmountCents !== undefined && (!Number.isSafeInteger(requestedAmountCents) || requestedAmountCents <= 0)) {
      throw new HttpsError("invalid-argument", "El importe del cobro debe ser un número entero de centavos mayor a cero.");
    }

    const db = getFirestore();
    const paymentOpId = `cobro_${intentId}`;
    const paymentPayload = paymentIntentPayload(corteId, method, date, requestedAmountCents);
    // #601: a payment racing a correction/anullment of the same cut loses the
    // transaction and retries as a FRESH read-write pass; intents are
    // idempotent, so a retry after success writes nothing.
    return runSettledTransaction(
      () => db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const paymentRef = db.collection("pointOperations").doc(paymentOpId);
      const savedPayment = await tx.get(paymentRef);
      if (savedPayment.exists) {
        checkIntent(savedPayment, storeId, pointId, corteId);
        assertSamePayload(savedPayment, paymentPayload);
        return {
          registered: false,
          alreadyRegistered: true,
          amountCents: savedPayment.get("amountCents"),
          remainingDueCents: savedPayment.get("remainingDueCents"),
        };
      }
      // #524 QA r2/M1: idempotency first; the sealed guard follows.
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, date, "registrar un cobro de un mes cerrado");
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      const status = corteSnap.get("status");
      if (status === "cobrado") {
        throw new HttpsError("failed-precondition", "Este corte ya tiene su cobro registrado.");
      }
      if (status !== "pendiente_de_cobro") {
        throw new HttpsError("failed-precondition", "Este corte no espera cobro (sin cobro o anulado).");
      }
      const netCents = corteSnap.get("totals")?.netCents;
      if (!Number.isSafeInteger(netCents) || netCents <= 0) {
        throw new HttpsError("failed-precondition", "El corte no tiene un neto por cobrar.");
      }
      let receivedCents = corteSnap.get("amountReceivedCents");
      if (receivedCents === undefined) {
        // Legacy cuts predate the transactionally maintained accumulator.
        // Read immutable receipts once and populate the accumulator on commit.
        const receipts = await tx.get(db.collection("pointOperations").where("corteId", "==", corteId));
        receivedCents = 0;
        for (const receipt of receipts.docs.filter((doc) => doc.get("kind") === "cobro")) {
          const priorAmount = receipt.get("amountCents");
          if (!Number.isSafeInteger(priorAmount) || priorAmount <= 0 || !Number.isSafeInteger(receivedCents + priorAmount)) {
            throw new HttpsError("failed-precondition", "Los cobros del corte tienen evidencia incompleta; no se registró otro importe.");
          }
          receivedCents += priorAmount;
        }
      } else if (!Number.isSafeInteger(receivedCents) || receivedCents < 0) {
        throw new HttpsError("failed-precondition", "El saldo acumulado del corte no tiene evidencia completa; no se registró otro importe.");
      }
      if (receivedCents >= netCents) {
        throw new HttpsError("failed-precondition", "Este corte ya no tiene saldo por cobrar.");
      }
      const creditReceivedCents = corteSnap.get("creditReceivedCents") ?? 0;
      if (!Number.isSafeInteger(creditReceivedCents) || creditReceivedCents < 0 ||
          !Number.isSafeInteger(receivedCents + creditReceivedCents)) {
        throw new HttpsError("failed-precondition", "El saldo acumulado del corte no tiene evidencia completa; no se registró otro importe.");
      }
      const remainingDueCents = netCents - receivedCents - creditReceivedCents;
      if (remainingDueCents <= 0) {
        throw new HttpsError("failed-precondition", "Este corte ya no tiene saldo por cobrar.");
      }
      const amountCents = requestedAmountCents ?? remainingDueCents;
      if (amountCents > remainingDueCents) {
        throw new HttpsError("failed-precondition", "El cobro excede el saldo pendiente del corte.");
      }

      const at = isoNow();
      const by = req.auth.uid;
      tx.set(paymentRef, {
        id: paymentOpId,
        storeId,
        pointId,
        kind: "cobro",
        intentionId: intentId,
        corteId,
        amountCents,
        remainingDueCents: remainingDueCents - amountCents,
        method,
        date,
        intentPayload: paymentPayload,
        confirmedBy: by,
        confirmedAt: at,
      });
      const complete = amountCents === remainingDueCents;
      tx.update(corteRef, {
        status: complete ? "cobrado" : "pendiente_de_cobro",
        ...(complete ? { paymentOperationId: paymentOpId } : { lastPaymentOperationId: paymentOpId }),
        amountReceivedCents: receivedCents + amountCents,
        remainingDueCents: remainingDueCents - amountCents,
        updatedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, date);
      return { registered: true, amountCents, remainingDueCents: remainingDueCents - amountCents, date, method };
    }),
      "Otro movimiento de este corte está en curso. Espera un momento y vuelve a intentar."
    );
  }
);

function creditActionPayload(kind, sourceCorteId, amountCents, date, method, targetCorteId, motive) {
  return JSON.stringify({ kind, sourceCorteId, amountCents, date, method: method ?? "", targetCorteId: targetCorteId ?? "", motive: motive?.trim() ?? "" });
}

/** Return confirmed surplus from a point cut; the event is cash dated and immutable. */
export const refundPointCutCredit = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, amountCents, date, method, motive } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof pointId !== "string" || !pointId ||
        typeof corteId !== "string" || !corteId || typeof intentId !== "string" || !intentId) {
      throw new HttpsError("invalid-argument", "Faltan los datos del corte o del intento de devolución.");
    }
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new HttpsError("invalid-argument", "El importe devuelto debe ser un número entero de centavos mayor a cero.");
    if (!isRealDate(date) || (method !== "cash" && method !== "transfer")) throw new HttpsError("invalid-argument", "La fecha o el medio real de devolución no es válido.");
    if (typeof motive !== "string" || !motive.trim()) throw new HttpsError("invalid-argument", "La devolución necesita su motivo.");

    const db = getFirestore();
    const operationId = `devol_${intentId}`;
    const payload = creditActionPayload("devolucion", corteId, amountCents, date, method, undefined, motive);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const ref = db.collection("pointOperations").doc(operationId);
      const saved = await tx.get(ref);
      if (saved.exists) {
        checkIntent(saved, storeId, pointId, corteId);
        assertSamePayload(saved, payload);
        return { registered: false, alreadyRegistered: true, amountCents: saved.get("amountCents") };
      }
      await readPoint(tx, db, storeId, pointId);
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, date, "registrar una devolución de un mes cerrado");
      const opsSnap = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const operations = opsSnap.docs.filter((doc) => doc.get("storeId") === storeId).map((doc) => ({ ...doc.data(), id: doc.id }));
      const cuts = new Map(operations.filter((op) => op.kind === "corte").map((op) => [op.id, op]));
      const source = cuts.get(corteId);
      if (!source || source.pointId !== pointId || source.storeId !== storeId) throw new HttpsError("not-found", "No se encontró el corte de origen.");
      if (source.replacedByCorteId || source.status === "anulado") throw new HttpsError("failed-precondition", "La devolución debe referirse al corte vigente de la cadena.");
      const chainIds = verifiedCutChain(corteId, source, cuts);
      const settlement = cutSettlementTotals(source.totals?.netCents, operations, chainIds);
      assertCutSettlementStatus(source, settlement);
      if (amountCents > settlement.creditAvailableCents) throw new HttpsError("failed-precondition", "La devolución excede el saldo a favor disponible.");
      const nextCreditCents = settlement.creditAvailableCents - amountCents;
      const at = isoNow();
      tx.set(ref, {
        id: operationId, storeId, pointId, kind: "devolucion", intentionId: intentId, corteId,
        amountCents, date, method, motive: motive.trim(), intentPayload: payload, confirmedBy: req.auth.uid, confirmedAt: at,
      });
      tx.update(db.collection("pointOperations").doc(corteId), { creditAvailableCents: nextCreditCents, updatedAt: at });
      bumpPointCloseRevision(tx, db, storeId, date);
      return { registered: true, amountCents, remainingCreditCents: nextCreditCents, date, method };
    });
  }
);

/** Move available credit between distinct cuts at the same store and point. No cash event is created. */
export const applyPointCutCredit = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, sourceCorteId, targetCorteId, intentId, amountCents, date } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof pointId !== "string" || !pointId ||
        typeof sourceCorteId !== "string" || !sourceCorteId || typeof targetCorteId !== "string" || !targetCorteId ||
        typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Faltan los datos de origen, destino o intento.");
    if (sourceCorteId === targetCorteId) throw new HttpsError("invalid-argument", "El origen y el destino deben ser cortes distintos.");
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new HttpsError("invalid-argument", "El importe aplicado debe ser un número entero de centavos mayor a cero.");
    if (!isRealDate(date)) throw new HttpsError("invalid-argument", "La fecha real de aplicación no es válida.");

    const db = getFirestore();
    const operationId = `aplica_${intentId}`;
    const payload = creditActionPayload("aplicacion_saldo", sourceCorteId, amountCents, date, undefined, targetCorteId);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const ref = db.collection("pointOperations").doc(operationId);
      const saved = await tx.get(ref);
      if (saved.exists) {
        checkIntent(saved, storeId, pointId, sourceCorteId);
        assertSamePayload(saved, payload);
        return { applied: false, alreadyApplied: true, amountCents: saved.get("amountCents") };
      }
      await readPoint(tx, db, storeId, pointId);
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, date, "aplicar un saldo en un mes cerrado");
      const opsSnap = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const operations = opsSnap.docs.filter((doc) => doc.get("storeId") === storeId).map((doc) => ({ ...doc.data(), id: doc.id }));
      const cuts = new Map(operations.filter((op) => op.kind === "corte").map((op) => [op.id, op]));
      const source = cuts.get(sourceCorteId);
      const target = cuts.get(targetCorteId);
      if (!source || !target || source.storeId !== storeId || target.storeId !== storeId || source.pointId !== pointId || target.pointId !== pointId) {
        throw new HttpsError("not-found", "No se encontraron ambos cortes del mismo punto y tienda.");
      }
      if (source.replacedByCorteId || target.replacedByCorteId || source.status === "anulado" || target.status === "anulado") {
        throw new HttpsError("failed-precondition", "El origen y el destino deben ser cortes vigentes.");
      }
      const sourceChain = verifiedCutChain(sourceCorteId, source, cuts);
      const targetChain = verifiedCutChain(targetCorteId, target, cuts);
      if ([...sourceChain].some((id) => targetChain.has(id))) throw new HttpsError("invalid-argument", "El origen y el destino pertenecen a la misma cadena de corrección.");
      const sourceSettlement = cutSettlementTotals(source.totals?.netCents, operations, sourceChain);
      const targetSettlement = cutSettlementTotals(target.totals?.netCents, operations, targetChain);
      assertCutSettlementStatus(source, sourceSettlement);
      assertCutSettlementStatus(target, targetSettlement);
      if (amountCents > sourceSettlement.creditAvailableCents) throw new HttpsError("failed-precondition", "La aplicación excede el saldo a favor disponible.");
      if (amountCents > targetSettlement.dueCents) throw new HttpsError("failed-precondition", "La aplicación excede el saldo por cobrar del destino.");
      const at = isoNow();
      tx.set(ref, {
        id: operationId, storeId, pointId, kind: "aplicacion_saldo", intentionId: intentId,
        corteId: sourceCorteId, creditFromCorteId: sourceCorteId, creditToCorteId: targetCorteId,
        amountCents, date, intentPayload: payload, confirmedBy: req.auth.uid, confirmedAt: at,
      });
      tx.update(db.collection("pointOperations").doc(sourceCorteId), {
        creditAvailableCents: sourceSettlement.creditAvailableCents - amountCents, updatedAt: at,
      });
      const targetDueCents = targetSettlement.dueCents - amountCents;
      tx.update(db.collection("pointOperations").doc(targetCorteId), {
        creditReceivedCents: targetSettlement.creditReceivedCents + amountCents,
        remainingDueCents: targetDueCents,
        ...(targetDueCents === 0 && target.totals.netCents > 0 ? { status: "cobrado" } : {}),
        updatedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, date);
      return { applied: true, amountCents, sourceCreditCents: sourceSettlement.creditAvailableCents - amountCents, targetDueCents, date };
    });
  }
);

/** Book a closed-period cut correction once in a later open period; stock is untouched. */
export const applyPendingPointCutAdjustment = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, sourceOperationId, intentId, date } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof pointId !== "string" || !pointId ||
        typeof sourceOperationId !== "string" || !sourceOperationId || typeof intentId !== "string" || !intentId) {
      throw new HttpsError("invalid-argument", "Faltan los datos de la corrección o del intento de aplicación.");
    }
    if (!isRealDate(date)) throw new HttpsError("invalid-argument", "La fecha real de aplicación no es válida.");

    const db = getFirestore();
    const operationId = `ajuste_financiero_${intentId}`;
    const payload = JSON.stringify({ sourceOperationId, date });
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      const ref = db.collection("pointOperations").doc(operationId);
      const saved = await tx.get(ref);
      if (saved.exists) {
        checkIntent(saved, storeId, pointId, sourceOperationId);
        assertSamePayload(saved, payload);
        return { applied: false, alreadyApplied: true, adjustmentId: operationId, date: saved.get("date") };
      }
      await readPoint(tx, db, storeId, pointId);
      const sealed = await sealedPeriods(tx, db, storeId);
      assertOpenPeriod(sealed, date, "aplicar un ajuste financiero en un mes cerrado");
      const sourceRef = db.collection("pointOperations").doc(sourceOperationId);
      const source = await tx.get(sourceRef);
      if (!source.exists || !["correccion", "anulacion"].includes(source.get("kind")) || source.get("storeId") !== storeId || source.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el movimiento pendiente de esta tienda y punto.");
      }
      const pending = source.get("financialAdjustment");
      if (!pending || pending.status !== "pending") throw new HttpsError("failed-precondition", "El movimiento no tiene un ajuste financiero pendiente.");
      if (!pending.delta?.complete || !["grossSaleCents", "soldCostCents", "commissionCents", "writeOffCostCents"]
        .every((key) => Number.isSafeInteger(pending.delta[key]))) {
        throw new HttpsError("failed-precondition", "El ajuste tiene costos sin evidencia completa y no puede aplicarse todavía.");
      }
      const at = isoNow();
      tx.set(ref, {
        id: operationId, storeId, pointId, kind: "ajuste_financiero", intentionId: intentId,
        sourceOperationId, corteId: sourceOperationId, fromCorteId: pending.fromCorteId,
        ...(pending.toCorteId ? { newCorteId: pending.toCorteId } : {}),
        sourcePeriod: pending.sourcePeriod, date, delta: pending.delta,
        intentPayload: payload, confirmedBy: req.auth.uid, confirmedAt: at,
      });
      tx.update(sourceRef, {
        financialAdjustment: { ...pending, status: "applied", appliedDate: date, operationId, appliedBy: req.auth.uid, appliedAt: at },
        updatedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, date);
      return { applied: true, adjustmentId: operationId, date };
    });
  }
);

/**
 * Invariant (#594): once a cut's pieces return, every entry it touched must
 * still back the point's OTHER live movements — the consumption left on the
 * entry (`consumedQty − restored`) has to cover their recorded allocations.
 * Live movements are the cuts that are not annulled (sales + write-offs) and
 * the withdrawals; a withdrawal has no cancel or revert path, so every
 * recorded one is live. A LOWER bound, never an exact match: consumption with
 * no allocation record (older movements) must never refuse a release.
 * #672 B-B: a corrected withdrawal is no longer fully live — its correction's
 * reversions released those pieces back to the entry, so they count
 * NEGATIVELY (mirror of pointStock.mjs's traced balance). Without this, a
 * corrected withdrawal would keep blocking cut corrections/annulments on its
 * entries forever, breaking the withdraw → correct → cut → annul lifecycle.
 */
function heldByOtherMovements(entryId, otherMovements) {
  let held = 0;
  for (const op of otherMovements) {
    if (op.kind === "correccion-retiro") {
      for (const reversion of op.reversions ?? []) {
        if (reversion?.entryId === entryId && Number.isSafeInteger(reversion.quantity)) {
          held -= reversion.quantity;
        }
      }
      continue;
    }
    const allocations = op.kind === "retiro"
      ? op.entryAllocations
      : op.kind === "corte" && op.status !== "anulado"
        ? [...(op.saleAllocations ?? []), ...(op.writeOffAllocations ?? [])].flatMap((group) => group.allocations ?? [])
        : [];
    for (const allocation of allocations ?? []) {
      if (allocation?.entryId === entryId) held += allocation.quantity;
    }
  }
  return held;
}

const PIECES_HELD_BY_OTHERS = "Otras ventas o retiros del punto todavía necesitan las piezas de este corte. Revisa las existencias del punto antes de anularlo o corregirlo.";

/** `otherMovements`: every other operation of this store on the cut's point. */
function readCutAllocations(corte, entries, storeId, pointId, otherMovements) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const restored = new Map();
  const invalid = () => new HttpsError("failed-precondition", "El historial de entradas de este corte no coincide con las piezas registradas.");

  function source(lines, groups, quantityOf, requiresPrice) {
    if (!Array.isArray(lines) || !Array.isArray(groups)) throw invalid();
    const byLine = new Map();
    for (const group of groups) {
      const line = lines[group.lineIndex];
      if (!line || byLine.has(group.lineIndex) || !Array.isArray(group.allocations)) throw invalid();
      let units = 0;
      for (const allocation of group.allocations) {
        const { entryId, quantity } = allocation;
        const entry = byId.get(entryId);
        if (!entry || entry.storeId !== storeId || entry.pointId !== pointId ||
          entry.productId !== line.productId || (entry.variantId ?? "") !== (line.variantId ?? "") ||
          (entry.variantSizeId ?? "") !== (line.variantSizeId ?? "") ||
          (requiresPrice && entry.markedPriceCents !== line.markedPriceCents) ||
          !Number.isSafeInteger(quantity) || quantity < 1) {
          throw new HttpsError("failed-precondition", `No se pudo comprobar la entrada ${entryId} de este corte.`);
        }
        units += quantity;
        restored.set(entryId, (restored.get(entryId) ?? 0) + quantity);
      }
      byLine.set(group.lineIndex, units);
    }
    for (const [index, line] of lines.entries()) {
      if ((byLine.get(index) ?? 0) !== quantityOf(line)) throw invalid();
    }
    return groups;
  }

  const sale = source(corte.lines ?? [], corte.saleAllocations ?? [], (line) => line.soldQty, true);
  const losses = source(corte.writeOffs ?? [], corte.writeOffAllocations ?? [], (line) => line.qty, false);
  if (restored.size === 0) throw invalid();
  for (const [entryId, quantity] of restored) {
    const entry = byId.get(entryId);
    if (!Number.isSafeInteger(entry.consumedQty) || !Number.isSafeInteger(entry.quantity) ||
      entry.consumedQty < quantity || entry.consumedQty > entry.quantity) {
      throw new HttpsError("failed-precondition", COUNTER_REQUIRES_SUPPORT);
    }
    if (entry.consumedQty - quantity < heldByOtherMovements(entryId, otherMovements)) {
      throw new HttpsError("failed-precondition", COUNTER_REQUIRES_SUPPORT);
    }
  }
  return { restored, sale, losses };
}

/** Keep recorded allocations first and report any additional quantity to plan. */
function retainAllocations(originalLines, groups, replacementLines, keyFor, quantityFor) {
  const byKey = new Map();
  for (const group of groups) {
    const key = keyFor(originalLines[group.lineIndex]);
    const allocations = byKey.get(key) ?? [];
    allocations.push(...group.allocations.map((allocation) => ({ ...allocation })));
    byKey.set(key, allocations);
  }
  const retained = [];
  const additional = [];
  for (const [lineIndex, line] of replacementLines.entries()) {
    let remaining = quantityFor(line);
    const allocations = [];
    for (const original of byKey.get(keyFor(line)) ?? []) {
      if (remaining === 0) break;
      const quantity = Math.min(original.quantity, remaining);
      if (quantity === 0) continue;
      allocations.push({ entryId: original.entryId, quantity });
      original.quantity -= quantity;
      remaining -= quantity;
    }
    if (allocations.length > 0) retained.push({ lineIndex, allocations });
    if (remaining > 0) additional.push({ lineIndex, quantity: remaining });
  }
  return { retained, additional };
}

function combineAllocations(retained, planned, originalIndexes) {
  const byLine = new Map();
  const append = (lineIndex, additions) => {
    const quantities = new Map((byLine.get(lineIndex) ?? []).map(({ entryId, quantity }) => [entryId, quantity]));
    for (const { entryId, quantity } of additions) {
      quantities.set(entryId, (quantities.get(entryId) ?? 0) + quantity);
    }
    byLine.set(lineIndex, [...quantities.entries()].map(([entryId, quantity]) => ({ entryId, quantity })));
  };
  for (const group of retained) append(group.lineIndex, group.allocations);
  for (const group of planned) {
    const lineIndex = originalIndexes[group.lineIndex];
    append(lineIndex, group.allocations);
  }
  return [...byLine.entries()].sort(([left], [right]) => left - right)
    .map(([lineIndex, allocations]) => ({ lineIndex, allocations }));
}

function cutSaleKey(line) {
  return JSON.stringify([line.productId, line.variantId ?? "", line.markedPriceCents, ...(line.variantSizeId ? [line.variantSizeId] : [])]);
}

function cutLossKey(line) {
  return JSON.stringify([line.productId, line.variantId ?? "", line.reason.trim(), ...(line.variantSizeId ? [line.variantSizeId] : [])]);
}

// #617: the idempotent answer must match store, point AND payload — a
// repeated intent carrying a different load is refused (already-exists),
// never blessed as "already applied". Saved docs from before the payload
// was stored reconstruct it from their own fields.
function paymentIntentPayload(corteId, method, date, amountCents) {
  return JSON.stringify({ corteId, method, date, ...(amountCents === undefined ? {} : { amountCents }) });
}

function annulIntentPayload(corteId, motive) {
  return JSON.stringify({ corteId, motive: motive.trim() });
}

function correctionIntentPayload(corteId, lines, writeOffs, motive, observations, commissionRate, commissionRateDecimal) {
  const payload = {
    corteId,
    lines: lines.map((line) => [line.productId, line.variantId ?? "", line.markedPriceCents, line.soldQty, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
    writeOffs: writeOffs.map((line) => [line.productId, line.variantId ?? "", line.qty, line.reason, ...(line.variantSizeId ? [line.variantSizeId] : [])]),
    motive: motive.trim(),
  };
  const note = typeof observations === "string" ? observations.trim() : "";
  if (note) payload.observations = note;
  if (commissionRate !== undefined) {
    payload.commissionRate = commissionRate;
    payload.commissionRateDecimal = commissionRateDecimal ?? "";
  }
  return JSON.stringify(payload);
}

function assertSamePayload(saved, intentPayload, savedReplacement) {
  const stored = saved.get("intentPayload") ?? intentPayloadOfSaved(saved, savedReplacement);
  if (stored !== intentPayload) {
    throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
  }
}

function intentPayloadOfSaved(saved, savedReplacement) {
  const kind = saved.get("kind");
  if (kind === "cobro") return paymentIntentPayload(saved.get("corteId"), saved.get("method"), saved.get("date"), saved.get("amountCents"));
  if (kind === "anulacion") return annulIntentPayload(saved.get("corteId"), saved.get("motive"));
  if (kind === "correccion") {
    // Corrections predate stored intent payloads; their replacement corte is
    // the durable source for the corrected quantities and write-offs.
    const lines = saved.get("lines") ?? savedReplacement?.get("lines") ?? [];
    const writeOffs = saved.get("writeOffs") ?? savedReplacement?.get("writeOffs") ?? [];
    return correctionIntentPayload(saved.get("corteId"),
      lines.map((line) => ({ ...line, soldQty: line.soldQty ?? line.qty })),
      writeOffs.map((line) => ({ ...line })),
      saved.get("motive"), saved.get("observations"),
      saved.get("commissionRate"), saved.get("commissionRateDecimal"));
  }
  return "";
}

function checkIntent(snap, storeId, pointId, corteId) {
  if (snap.get("storeId") !== storeId || snap.get("pointId") !== pointId ||
      (corteId !== undefined && snap.get("corteId") !== corteId)) {
    throw new HttpsError("already-exists", "Esta intención corresponde a otro movimiento.");
  }
}

/** Annul a cut using its exact allocations; closed-period financial effects remain pending. */
export const annulPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, motive } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (typeof motive !== "string" || !motive.trim()) throw new HttpsError("invalid-argument", "La anulación necesita su motivo.");

    const db = getFirestore();
    const annulmentOpId = `anul_${intentId}`;
    const annulPayload = annulIntentPayload(corteId, motive);
    return db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // Keep the authorized close immutable; the transaction records a linked
      // financial adjustment for later booking in an open period.
      const sealed = await sealedPeriods(tx, db, storeId);
      const annulRef = db.collection("pointOperations").doc(annulmentOpId);
      const savedAnnul = await tx.get(annulRef);
      if (savedAnnul.exists) {
        checkIntent(savedAnnul, storeId, pointId, corteId);
        assertSamePayload(savedAnnul, annulPayload);
        return { registered: false, alreadyRegistered: true };
      }
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      if (corteSnap.get("status") === "anulado") {
        throw new HttpsError("failed-precondition", "Este corte ya está anulado.");
      }
      if (!isRealDate(corteSnap.get("effectiveDate"))) {
        throw new HttpsError("failed-precondition", "La fecha efectiva de este corte requiere revisión.");
      }
      const sourcePeriod = corteSnap.get("effectiveDate").slice(0, 7);
      const financialAdjustmentPending = sealed.has(sourcePeriod);
      const cut = corteSnap.data();
      const entryIds = [...new Set([...(cut.saleAllocations ?? []), ...(cut.writeOffAllocations ?? [])]
        .flatMap((group) => (group.allocations ?? []).map((allocation) => allocation.entryId)))];
      const entryDocs = entryIds.length ? await tx.getAll(...entryIds.map((id) => db.collection("pointEntries").doc(id))) : [];
      const entries = entryDocs.filter((doc) => doc.exists).map((doc) => ({ ...doc.data(), id: doc.id }));
      // The point's other movements: restoring this cut must leave the pieces
      // they hold covered by the entries (see heldByOtherMovements).
      const ops = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const operations = ops.docs.filter((doc) => doc.get("storeId") === storeId).map((doc) => ({ ...doc.data(), id: doc.id }));
      const cuts = new Map(operations.filter((op) => op.kind === "corte").map((op) => [op.id, op]));
      const chainIds = verifiedCutChain(corteId, cut, cuts);
      if (cut.replacedByCorteId) throw new HttpsError("failed-precondition", "La anulación debe referirse al corte vigente de la cadena.");
      const currentSettlement = cutSettlementTotals(cut.totals?.netCents, operations, chainIds);
      assertCutSettlementStatus(cut, currentSettlement);
      const settlement = cutSettlementTotals(0, operations, chainIds);
      const financialDelta = financialAdjustmentPending
        ? cutFinancialDelta(cut.totals, { grossSaleCents: 0, soldCostCents: 0, commissionCents: 0, writeOffCostCents: 0 })
        : null;
      const otherMovements = operations.filter((op) => op.id !== corteId);
      const { restored: consumption } = readCutAllocations(cut, entries, storeId, pointId, otherMovements);

      const at = isoNow();
      const by = req.auth.uid;
      stampPointRevision(tx, db, pointId); // ONE per anulación (#670)
      // #605 (H2): the restore is ONE transaction — per-entry updates plus
      // three fixed docs. Refuse in Spanish before staging any write
      // (creation caps keep this unreachable for new cortes; pre-cap data
      // still deserves a readable answer, never a mid-flight abort).
      if (consumption.size + ANNUL_FIXED_WRITES > MAX_TRANSACTION_WRITES) {
        throw new HttpsError("failed-precondition", "Este corte toca demasiadas entregas para anularlo en un solo paso; repórtalo para conciliarlo.");
      }
      for (const [entryId, quantity] of consumption) {
        tx.update(db.collection("pointEntries").doc(entryId), {
          consumedQty: FieldValue.increment(-quantity),
          updatedAt: at,
        });
      }
      tx.set(annulRef, {
        id: annulmentOpId,
        storeId,
        pointId,
        kind: "anulacion",
        intentionId: intentId,
        corteId,
        motive: motive.trim(),
        intentPayload: annulPayload,
        restoredAllocations: corteSnap.get("saleAllocations") ?? [],
        restoredWriteOffAllocations: corteSnap.get("writeOffAllocations") ?? [],
        creditAvailableCents: settlement.creditAvailableCents,
        ...(financialAdjustmentPending ? {
          financialAdjustment: {
            sourcePeriod,
            status: "pending",
            delta: financialDelta,
            fromCorteId: corteId,
          },
        } : {}),
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.update(corteRef, {
        status: "anulado", annulmentOperationId: annulRef.id,
        amountReceivedCents: settlement.receivedCents,
        creditReceivedCents: settlement.creditReceivedCents,
        remainingDueCents: 0,
        creditAvailableCents: settlement.creditAvailableCents,
        updatedAt: at,
      });
      bumpPointCloseRevision(tx, db, storeId, cut.effectiveDate);
      return { registered: true, ...(financialAdjustmentPending ? { financialAdjustmentPending: true, adjustmentId: annulRef.id } : {}) };
    });
  }
);

/**
 * Where a cut stands in the point's sequence: its own confirmation time or,
 * for a replacement, the ORIGINAL's at the root of its `replacesCorteId`
 * chain. Resolved here from the operations the transaction already reads
 * instead of copying a field onto each replacement: nothing stored can drift
 * from the evidence, and replacements recorded before this rule keep their
 * place too. The chain's own ids come back so its steps never count as later
 * movements of one another.
 */
function cutChain(corteId, cut, operationsById) {
  const own = new Set([corteId]);
  let root = cut;
  while (typeof root.replacesCorteId === "string" && !own.has(root.replacesCorteId)) {
    const parent = operationsById.get(root.replacesCorteId);
    if (!parent) break;
    own.add(root.replacesCorteId);
    root = parent;
  }
  return { positionAt: root.confirmedAt ?? "", own };
}

/**
 * Correct a corte (#583): replace its capture in ONE atomic transaction —
 * the original turns «anulado» linked to its replacement, the entries go
 * back to exactly what the operator sees (restore + new plan applied as a
 * single net delta), and the motive + responsable ride on the correction
 * evidence. The effective date stays the ORIGINAL's, and so does its
 * commission unless the caller supplies a new one (#599: the historic rate
 * of a corte is editable — never the point's current suggestion); no other
 * monetary rule changes. Supports reducing an earlier cut while retaining its
 * lots. A paid cut retains its immutable receipts and reconciles the new
 * balance against the whole replacement chain. Its month must remain open.
 * Idempotent per intentId.
 * data: { storeId, pointId, corteId, intentId, motive, observations?,
 *         commissionRate?, commissionRateDecimal?,
 *         lines: [{productId, variantId?, markedPriceCents, soldQty}],
 *         writeOffs: [{productId, variantId?, qty, reason}] }
 */
export const correctPointCut = onCall(
  { region: "us-east1", maxInstances: 3, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    const { storeId, pointId, corteId, intentId, motive, observations } = req.data ?? {};
    const lines = Array.isArray(req.data?.lines) ? req.data.lines : [];
    const writeOffs = Array.isArray(req.data?.writeOffs) ? req.data.writeOffs : [];
    if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
    if (typeof pointId !== "string" || !pointId) throw new HttpsError("invalid-argument", "Falta el punto de venta.");
    if (typeof corteId !== "string" || !corteId) throw new HttpsError("invalid-argument", "Falta el corte.");
    if (typeof intentId !== "string" || !intentId) throw new HttpsError("invalid-argument", "Falta el identificador de intento.");
    if (typeof motive !== "string" || !motive.trim()) throw new HttpsError("invalid-argument", "La corrección necesita su motivo.");
    if (observations !== undefined && (typeof observations !== "string" || observations.length > 500)) {
      throw new HttpsError("invalid-argument", "Las observaciones admiten hasta 500 caracteres.");
    }
    if (req.data?.commissionRate === null) {
      throw new HttpsError("invalid-argument", "La comisión debe omitirse para conservar la tasa histórica o enviarse como número válido.");
    }
    if (lines.length === 0 && writeOffs.length === 0) {
      throw new HttpsError("invalid-argument", "El corte no tiene ventas ni bajas.");
    }
    validateLines(lines, writeOffs);

    const db = getFirestore();
    const corrOpId = `corr_${intentId}`;
    const newCorteId = `corte_corr_${intentId}`;
    const corrPayload = correctionIntentPayload(corteId, lines, writeOffs, motive, observations, req.data.commissionRate, req.data.commissionRateDecimal);
    // #601: a correction racing a payment of the same cut loses the
    // transaction and retries as a FRESH read-write pass; the correction
    // intent is idempotent, so a retry after success writes nothing.
    return runSettledTransaction(
      () => db.runTransaction(async (tx) => {
      await requireOperator(tx, db, storeId, req.auth);
      // Idempotency first: this exact intent already landed → nothing to do.
      const corrRef = db.collection("pointOperations").doc(corrOpId);
      const savedCorr = await tx.get(corrRef);
      if (savedCorr.exists) {
        checkIntent(savedCorr, storeId, pointId, corteId);
        let savedReplacement;
        if (savedCorr.get("intentPayload") === undefined) {
          const replacementId = savedCorr.get("newCorteId");
          if (typeof replacementId === "string" && replacementId) {
            savedReplacement = await tx.get(db.collection("pointOperations").doc(replacementId));
          }
        }
        assertSamePayload(savedCorr, corrPayload, savedReplacement);
        return { corrected: false, alreadyApplied: true, corteId: savedCorr.get("newCorteId") };
      }
      await readPoint(tx, db, storeId, pointId);

      const corteRef = db.collection("pointOperations").doc(corteId);
      const corteSnap = await tx.get(corteRef);
      if (!corteSnap.exists || corteSnap.get("kind") !== "corte" || corteSnap.get("storeId") !== storeId || corteSnap.get("pointId") !== pointId) {
        throw new HttpsError("not-found", "No se encontró el corte de este punto.");
      }
      if (corteSnap.get("status") === "anulado") {
        throw new HttpsError("failed-precondition", "Este corte ya está anulado.");
      }
      // Preserve authorized close figures. Physical corrections are allowed
      // after close, while their signed financial delta waits for an open
      // period and remains linked to this correction intent.
      const sealed = await sealedPeriods(tx, db, storeId);
      if (!isRealDate(corteSnap.get("effectiveDate"))) {
        throw new HttpsError("failed-precondition", "La fecha efectiva de este corte requiere revisión.");
      }
      const sourcePeriod = corteSnap.get("effectiveDate").slice(0, 7);
      const financialAdjustmentPending = sealed.has(sourcePeriod);
      const suppliedRate = req.data.commissionRate;
      const commissionRate = suppliedRate ?? corteSnap.get("commissionRate");
      const commissionRateDecimal = suppliedRate === undefined
        ? corteSnap.get("commissionRateDecimal")
        : req.data.commissionRateDecimal;
      const effectiveRate = requireCutCommission(commissionRate, commissionRateDecimal);

      const cut = corteSnap.data();
      const ops = await tx.get(db.collection("pointOperations").where("pointId", "==", pointId));
      const others = ops.docs.filter((doc) => doc.id !== corteId && doc.get("storeId") === storeId);
      const operationsById = new Map(others.map((doc) => [doc.id, { ...doc.data(), id: doc.id }]));
      operationsById.set(corteId, { ...cut, id: corteId });
      const chain = cutChain(corteId, cut, operationsById);
      const chainOperations = [...others].map((doc) => ({ ...doc.data(), id: doc.id }));
      const otherMovements = others.map((doc) => ({ ...doc.data(), id: doc.id }));

      const entriesSnap = await tx.get(db.collection("pointEntries").where("pointId", "==", pointId));
      const entries = entriesSnap.docs
        .filter((doc) => doc.get("storeId") === storeId)
        .map((doc) => ({ ...doc.data(), id: doc.id }));
      await validateCutProducts(tx, db, storeId, lines, writeOffs);
      const { restored, sale, losses } = readCutAllocations(cut, entries, storeId, pointId, otherMovements);
      const retainedSales = retainAllocations(cut.lines, sale, lines, cutSaleKey, (line) => line.soldQty);
      const retainedWriteOffs = retainAllocations(cut.writeOffs, losses, writeOffs, cutLossKey, (line) => line.qty);
      const adjusted = entries.map((entry) => ({
        ...entry,
        consumedQty: entry.consumedQty - (restored.get(entry.id) ?? 0),
      }));

      const extraSaleIndexes = retainedSales.additional.map(({ lineIndex }) => lineIndex);
      const extraWriteOffIndexes = retainedWriteOffs.additional.map(({ lineIndex }) => lineIndex);
      const extraLines = retainedSales.additional.map(({ lineIndex, quantity }) => ({ ...lines[lineIndex], soldQty: quantity }));
      const extraWriteOffs = retainedWriteOffs.additional.map(({ lineIndex, quantity }) => ({ ...writeOffs[lineIndex], qty: quantity }));
      const retainedByEntry = new Map();
      for (const group of [...retainedSales.retained, ...retainedWriteOffs.retained]) {
        for (const allocation of group.allocations) {
          retainedByEntry.set(allocation.entryId, (retainedByEntry.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      const availableForAdditional = adjusted.map((entry) => ({
        ...entry,
        consumedQty: entry.consumedQty + (retainedByEntry.get(entry.id) ?? 0),
      }));
      // The original quantities keep their exact recorded entry references.
      // Only the increase is allocated from stock currently available after
      // releasing this cut; subsequent operations remain consumed in `adjusted`.
      const extraPlan = planCortePort(availableForAdditional, extraLines, extraWriteOffs, effectiveRate, cut.effectiveDate);
      const plan = summarizeCutAllocations(
        entries,
        lines,
        combineAllocations(retainedSales.retained, extraPlan.saleAllocations, extraSaleIndexes),
        combineAllocations(retainedWriteOffs.retained, extraPlan.writeOffAllocations, extraWriteOffIndexes),
        effectiveRate,
        extraPlan.totals.remainingUnits,
        extraPlan.errors,
      );
      if (plan.errors.length > 0) {
        throw new HttpsError("failed-precondition", plan.errors.join(" "));
      }

      const at = isoNow();
      const by = req.auth.uid;
      stampPointRevision(tx, db, pointId); // ONE per corrección (#670)
      // Net consumption delta per entry: new plan minus restore — one write.
      const delta = new Map();
      for (const [entryId, quantity] of restored) delta.set(entryId, (delta.get(entryId) ?? 0) - quantity);
      for (const group of [...plan.saleAllocations, ...plan.writeOffAllocations]) {
        for (const allocation of group.allocations) {
          delta.set(allocation.entryId, (delta.get(allocation.entryId) ?? 0) + allocation.quantity);
        }
      }
      // #605 (H2): the whole correction is ONE transaction — per-entry net
      // delta plus four fixed docs. Refuse in Spanish before staging any
      // write; the engine's own abort would leave the operator blind.
      if (delta.size + CORRECTION_FIXED_WRITES > MAX_TRANSACTION_WRITES) {
        throw new HttpsError("failed-precondition", "Esta corrección toca demasiadas entregas distintas para un solo paso; reduce las piezas de esta corrección.");
      }
      for (const [entryId, quantity] of delta) {
        if (quantity === 0) continue;
        tx.update(db.collection("pointEntries").doc(entryId), {
          consumedQty: FieldValue.increment(quantity),
          updatedAt: at,
        });
      }
      // The replacement is a NORMAL corte (cobros treat it as such) linked to
      // its original; the correction op carries motive + restore evidence.
      const totals = plan.totals;
      const currentSettlement = cutSettlementTotals(cut.totals?.netCents, chainOperations, chain.own);
      assertCutSettlementStatus(cut, currentSettlement);
      const settlement = cutSettlementTotals(totals.netCents, chainOperations, chain.own);
      const financialDelta = financialAdjustmentPending ? cutFinancialDelta(cut.totals, totals) : null;
      const lastReceipt = [...chainOperations].reverse().find((event) => event.kind === "cobro" && chain.own.has(event.corteId));
      tx.set(db.collection("pointOperations").doc(newCorteId), {
        id: newCorteId,
        storeId,
        pointId,
        kind: "corte",
        intentionId: intentId,
        replacesCorteId: corteId,
        effectiveDate: corteSnap.get("effectiveDate"),
        commissionRate,
        ...(commissionRateDecimal === undefined ? {} : { commissionRateDecimal }),
        ...(typeof observations === "string" && observations.trim() ? { observations: observations.trim() } : {}),
        lines,
        writeOffs,
        saleAllocations: plan.saleAllocations,
        writeOffAllocations: plan.writeOffAllocations,
        totals,
        status: totals.netCents === 0 ? "sin_cobro" : settlement.dueCents === 0 ? "cobrado" : "pendiente_de_cobro",
        ...(lastReceipt ? { paymentOperationId: lastReceipt.id } : {}),
        amountReceivedCents: settlement.receivedCents,
        creditReceivedCents: settlement.creditReceivedCents,
        remainingDueCents: settlement.dueCents,
        creditAvailableCents: settlement.creditAvailableCents,
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.set(corrRef, {
        id: corrOpId,
        storeId,
        pointId,
        kind: "correccion",
        intentionId: intentId,
        corteId,
        newCorteId,
        motive: motive.trim(),
        ...(typeof observations === "string" && observations.trim() ? { observations: observations.trim() } : {}),
        ...(req.data.commissionRate === undefined ? {} : {
          commissionRate: req.data.commissionRate,
          ...(req.data.commissionRateDecimal === undefined ? {} : { commissionRateDecimal: req.data.commissionRateDecimal }),
        }),
        intentPayload: corrPayload,
        ...(financialAdjustmentPending ? {
          financialAdjustment: {
            sourcePeriod,
            status: "pending",
            delta: financialDelta,
            fromCorteId: corteId,
            toCorteId: newCorteId,
          },
        } : {}),
        restoredAllocations: corteSnap.get("saleAllocations") ?? [],
        restoredWriteOffAllocations: corteSnap.get("writeOffAllocations") ?? [],
        confirmedBy: by,
        confirmedAt: at,
      });
      tx.update(corteRef, { status: "anulado", replacedByCorteId: newCorteId, annulmentOperationId: corrOpId, updatedAt: at });
      bumpPointCloseRevision(tx, db, storeId, cut.effectiveDate);
      return {
        corrected: true,
        corteId: newCorteId,
        totals,
        ...(financialAdjustmentPending ? { financialAdjustmentPending: true, adjustmentId: corrOpId } : {}),
      };
    }),
      "Otro movimiento de este corte está en curso. Espera un momento y vuelve a intentar."
    );
  }
);
