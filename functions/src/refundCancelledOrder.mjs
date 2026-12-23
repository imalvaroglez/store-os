import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set([
  "admin@store.os",
  "imalvaroglez@gmail.com",
]);
const MAX_AMOUNT_CENTS = 900000000000000;
const INHERITED_DEPOSIT_PAYMENT_ID = "inherited_deposit";

const validId = (id) => typeof id === "string" && !!id && !id.includes("/");

function incidentsWithEventLedger(order) {
  const source = Array.isArray(order.incidents) ? order.incidents : [];
  if (!Array.isArray(order.incidentEvents)) return source;
  const byIncident = new Map();
  for (const row of order.incidentEvents) {
    if (typeof row?.incidentId !== "string" || !row.event) continue;
    const events = byIncident.get(row.incidentId) ?? [];
    events.push(row.event);
    byIncident.set(row.incidentId, events);
  }
  return source.map((incident) => ({ ...incident, events: byIncident.get(incident.id) ?? [] }));
}

function isPlatformAdmin(auth) {
  const email = normalizePlatformEmail(auth?.token?.email);
  return auth?.token?.email_verified === true && PLATFORM_ADMIN_EMAILS.has(email);
}

// Keep in sync with normalizeEmail in the app and canonicalEmail in Firestore rules.
function normalizePlatformEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  const separator = email.lastIndexOf("@");
  if (separator < 0) return email;
  const local = email.slice(0, separator);
  const domain = email.slice(separator + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return email;
  return `${local.replaceAll(".", "")}@gmail.com`;
}

function committedIncidentRefundCents(incidents) {
  if (!Array.isArray(incidents)) return 0;
  let total = 0;
  for (const incident of incidents) {
    if ((incident?.events ?? []).some((event) => event?.kind === "closed_no_change")) continue;
    const resolution = incident?.resolution;
    if (!resolution) continue;
    let amount = 0;
    const hasUnconfirmedCreditReservation = typeof resolution.creditPendingCents === "number"
      && !(incident?.events ?? []).some((event) => event?.kind === "confirmed");
    if (typeof resolution.refundOwedCents === "number") {
      if (!Number.isSafeInteger(resolution.refundOwedCents)) {
        throw new HttpsError("failed-precondition", "Los importes de incidencias no permiten validar esta devolución.");
      }
      amount = Math.max(0, resolution.refundOwedCents);
    } else if (resolution.kind === "refund" && !hasUnconfirmedCreditReservation) {
      const unit = typeof resolution.refundUnitPriceCents === "number"
        && Number.isSafeInteger(resolution.refundUnitPriceCents)
        && resolution.refundUnitPriceCents > 0
        ? resolution.refundUnitPriceCents
        : 0;
      const rawQuantity = typeof incident.quantity === "number" && Number.isFinite(incident.quantity)
        ? incident.quantity
        : 1;
      amount = unit * Math.max(1, Math.round(rawQuantity || 1));
    }
    // #742: an agreed-but-unconfirmed accepted credit reserves the window —
    // cancelling must respect it or she would hold cash AND credit.
    if (hasUnconfirmedCreditReservation) {
      if (!Number.isSafeInteger(resolution.creditPendingCents)) {
        throw new HttpsError("failed-precondition", "Los importes de incidencias no permiten validar esta devolución.");
      }
      amount += Math.max(0, resolution.creditPendingCents);
    }
    total += amount;
    if (!Number.isSafeInteger(total)) {
      throw new HttpsError("failed-precondition", "Los importes de incidencias exceden la precisión admitida.");
    }
  }
  return total;
}

function incidentCommitments(incidents) {
  if (!Array.isArray(incidents)) return {};
  return Object.fromEntries(incidents.map((incident) => [
    incident?.id,
    committedIncidentRefundCents([incident]),
  ]).filter(([id]) => typeof id === "string" && id.length > 0));
}

function todayInMexico() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function validEffectiveDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
    && value <= todayInMexico();
}

function validateRequest(data) {
  const { storeId, orderId, paymentId, method, date, note } = data ?? {};
  const amountCents = data?.amountCents;
  if (typeof storeId !== "string" || !storeId) throw new HttpsError("invalid-argument", "Falta la tienda.");
  if (typeof orderId !== "string" || !orderId) throw new HttpsError("invalid-argument", "Falta el pedido.");
  if (typeof paymentId !== "string" || !paymentId || paymentId.includes("/") || paymentId === INHERITED_DEPOSIT_PAYMENT_ID) {
    throw new HttpsError("invalid-argument", "El identificador de devolución no es válido.");
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
    throw new HttpsError("invalid-argument", "El importe de la devolución no es válido.");
  }
  if (method !== "cash" && method !== "transfer") {
    throw new HttpsError("invalid-argument", "Selecciona un método de devolución.");
  }
  if (!validEffectiveDate(date)) throw new HttpsError("invalid-argument", "La fecha de devolución no es válida.");
  if (typeof note !== "string" || !note.trim()) throw new HttpsError("invalid-argument", "Escribe el motivo de la devolución.");
  return { storeId, orderId, paymentId, amountCents, method, date, note: note.trim() };
}

/**
 * Register a refund on a cancelled order through a trusted transaction.
 * Firestore rules cannot safely calculate incident commitments or credit
 * already consumed by other orders, so all client writes for this shape are
 * denied and the complete ceiling is checked here against fresh documents.
 */
export const refundCancelledOrder = onCall(
  {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
  async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const platformEmail = normalizePlatformEmail(req.auth?.token?.email);
    const claimsPlatformAdmin = PLATFORM_ADMIN_EMAILS.has(platformEmail);
    if (claimsPlatformAdmin && req.auth?.token?.email_verified !== true) {
      throw new HttpsError("permission-denied", "Verifica el correo de la plataforma.");
    }
    if (req.data?.action === "releaseReservation") {
      return releaseReservation(req.data, uid, isPlatformAdmin(req.auth));
    }
    if (req.data?.action === "previewReservation") {
      return previewReservation(req.data, uid, isPlatformAdmin(req.auth));
    }
    if (req.data?.action === "reconcile") {
      return reconcileReservations(req.data, uid, isPlatformAdmin(req.auth));
    }
    const input = validateRequest(req.data);
    const platformAdmin = isPlatformAdmin(req.auth);
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(input.orderId);
    const paymentRef = orderRef.collection("payments").doc(input.paymentId);
    const storeRef = db.collection("adminStores").doc(input.storeId);

    return db.runTransaction(async (tx) => {
      const [orderSnap, paymentSnap, storeSnap] = await Promise.all([
        tx.get(orderRef),
        tx.get(paymentRef),
        platformAdmin ? Promise.resolve(null) : tx.get(storeRef),
      ]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      const incidents = incidentsWithEventLedger(order);
      if ((order.storeId ?? "") !== input.storeId) {
        throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      }
      if (!platformAdmin && storeSnap?.get("ownerUid") !== uid) {
        throw new HttpsError("permission-denied", "Solo la dueña de la tienda puede registrar la devolución de un pedido cancelado.");
      }
      if ((order.orderStatus ?? order.status ?? "") !== "cancelled") {
        throw new HttpsError("failed-precondition", "Este pedido ya no está cancelado. Vuelve a abrir los cobros antes de registrar la devolución.");
      }
      // #791: defense in depth — a converted order's money lives at its point
      // of sale; the sister incident callables already reject this shape.
      if (typeof order.convertedToPointId === "string" && order.convertedToPointId) {
        throw new HttpsError(
          "failed-precondition",
          "Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.",
        );
      }

      if (paymentSnap.exists) {
        const saved = paymentSnap.data();
        if (saved.createdBy !== uid || saved.amountCents !== -input.amountCents
          || saved.method !== input.method || saved.date !== input.date
          || (saved.note ?? "") !== input.note) {
          throw new HttpsError("already-exists", "Este intento ya tiene otros datos guardados. Revisa los cobros antes de continuar.");
        }
        if (!Object.hasOwn(order, "incidentRefundCommittedCents")) {
          const commitments = incidentCommitments(incidents);
          tx.update(orderRef, {
            incidentRefundCommitments: commitments,
            incidentRefundCommittedCents: committedIncidentRefundCents(incidents),
          });
        }
        return { paymentId: input.paymentId, alreadyRegistered: true };
      }

      const receivedCents = order.paymentsReceivedCents;
      const consumedCents = order.creditConsumedCents ?? 0;
      if (!Number.isSafeInteger(receivedCents) || receivedCents < 0
        || !Number.isSafeInteger(consumedCents) || consumedCents < 0) {
        throw new HttpsError("failed-precondition", "Los cobros del pedido no tienen una precisión válida. Revisa el pedido antes de continuar.");
      }
      const committedCents = Object.hasOwn(order, "incidentRefundCommittedCents")
        ? order.incidentRefundCommittedCents
        : committedIncidentRefundCents(incidents);
      if (!Number.isSafeInteger(committedCents) || committedCents < 0) {
        throw new HttpsError("failed-precondition", "El compromiso de devolución por incidencias no tiene una precisión válida.");
      }
      const availableCents = Math.max(0, receivedCents - committedCents - consumedCents);
      if (input.amountCents > availableCents) {
        throw new HttpsError(
          "failed-precondition",
          `La devolución excede el importe disponible. Puedes restar hasta $${(availableCents / 100).toFixed(2)}.`,
        );
      }

      const previousRevision = order.paymentsRevision ?? 0;
      if (!Number.isSafeInteger(previousRevision) || previousRevision < 0
        || !Number.isSafeInteger(previousRevision + 1)) {
        throw new HttpsError("failed-precondition", "La versión de cobros del pedido no es válida.");
      }
      const createdAt = new Date().toISOString();
      tx.set(paymentRef, {
        id: input.paymentId,
        orderId: input.orderId,
        storeId: input.storeId,
        date: input.date,
        method: input.method,
        kind: "adjustment",
        amount: -input.amountCents / 100,
        amountCents: -input.amountCents,
        note: input.note,
        createdAt,
        createdBy: uid,
      });
      tx.update(orderRef, {
        paymentsReceivedCents: FieldValue.increment(-input.amountCents),
        lastPaymentId: input.paymentId,
        paymentsRevision: FieldValue.increment(1),
        updatedAt: createdAt,
        ...(!Object.hasOwn(order, "incidentRefundCommittedCents") ? {
          incidentRefundCommitments: incidentCommitments(incidents),
          incidentRefundCommittedCents: committedCents,
        } : {}),
      });
      return { paymentId: input.paymentId, alreadyRegistered: false };
    });
  },
);

// Separate, explicit intent on the existing authenticated cancellation endpoint.
// Never inferred from a refund. The order is the single-use idempotency key.
// #883 (PO 2026-12-16): the physical release no longer waits for the money
// refund — the pending refund is a ledger obligation, not an inventory hold.
// Deliveries are never touched: only the still-PENDING units return; a
// registered delivery that never physically happened is recovered through a
// separate, explicitly authorized operation, not by this action.
async function releaseReservation(data, uid, admin) {
  const { storeId, orderId, revision, confirmed } = data;
  function check(ok) {
    if (!ok) throw new HttpsError("failed-precondition", "No se pudo verificar la reserva. Actualiza el pedido y revisa cobros, entregas y existencias.");
  }
  check(validId(storeId) && validId(orderId) && Array.isArray(confirmed) && confirmed.length > 0 && confirmed.length <= 100);
  const db = getFirestore();
  const ref = db.collection("orders").doc(orderId);
  return db.runTransaction(async tx => {
    if (!admin && (await tx.get(db.collection("adminStores").doc(storeId))).get("ownerUid") !== uid) {
      throw new HttpsError("permission-denied", "Solo la dueña puede liberar la reserva.");
    }
    const order = (await tx.get(ref)).data();
    check(order?.storeId === storeId && order.orderStatus === "cancelled" && !order.convertedToPointId);
    if (order.reservationRelease) return order.reservationRelease;
    check(typeof order.installmentsReservedAt === "string" && order.installmentsReservedAt
      && Number.isSafeInteger(revision) && revision > 0 && revision === order.revision
      && Number.isSafeInteger(revision + 1)
      && (order.creditAppliedCents ?? 0) === 0 && (order.creditConsumedCents ?? 0) === 0
      && (order.incidentRefundCommittedCents ?? 0) === 0 && !order.incidents?.length
      && !order.incidentEvents?.length && Array.isArray(order.items));
    // #883: money preconditions (zero receipts, materialized deposit, refund
    // receipt) are no longer required to release the pieces — only the
    // credit/incident entanglements above still block, as reviewable exceptions.

    // #887: pending accumulation and the shelf walk are the shared canonical
    // helpers below — the read-only preview runs the SAME math, so the two
    // paths can never drift apart.
    const pending = collectPendingDimensions(order, storeId, orderId, check);
    check(confirmed.length === pending.size);
    for (const { productId, variantId, variantSizeId, quantity, before } of confirmed) {
      const key = JSON.stringify([productId, variantId, variantSizeId]);
      // #930: before puede ser negativo (déficit real: la reserva held
      // incluye piezas que nunca existieron). Liberar hace += quantity y la
      // aritmética del anaquel converge al stock físico: con recepción
      // previa la cancelación devuelve las piezas cubiertas; sin ella, el
      // anaquel termina en el valor físico (nunca fabrica existencias).
      check(pending.has(key) && pending.get(key) === quantity && Number.isSafeInteger(before)
        && Number.isSafeInteger(before + quantity));
      pending.delete(key);
    }
    return applyReleaseDelta(tx, db, storeId, ref, order, uid, confirmed, check);
  });
}

// Phase of writing shared by the operator release and the #883 server-side
// reconciliation: per-dimension shelf delta (fresh in-transaction reads,
// caller-presented `before` re-verified) plus the single-use
// reservationRelease witness. One implementation — the two paths can never
// drift. Any failed `check` throws before the first write, so the
// transaction aborts with zero side effects.
async function applyReleaseDelta(tx, db, storeId, ref, order, uid, entries, check, products = new Map()) {
  const lines = [];
  const at = new Date().toISOString();
  for (const { productId, variantId, variantSizeId, quantity, before } of entries) {
    if (!products.has(productId)) {
      const product = (await tx.get(db.collection("products").doc(productId))).data();
      check(product?.storeId === storeId && product.status !== "archived" && !product.mergedInto);
      products.set(productId, product);
    }
    const product = products.get(productId);
    const shelf = resolveShelfRow(product, variantId, variantSizeId, check);
    check(shelf.quantityOnHand === before);
    shelf.quantityOnHand += quantity;
    shelf.updatedAt = at;
    lines.push({ productId, ...(variantId && { variantId }), ...(variantSizeId && { variantSizeId }),
      quantity, before, after: shelf.quantityOnHand });
  }
  for (const [id, product] of products) {
    tx.update(db.collection("products").doc(id), { updatedAt: at, ...(product.variants?.length
      ? { variants: product.variants } : { quantityOnHand: product.quantityOnHand }) });
  }
  const reservationRelease = {
    by: uid, at, reason: "cancelled_pending_in_store", revision: order.revision, lines,
    // #883: the release no longer requires a refund receipt; keep the link
    // only when the last payment still exists as evidence.
    ...(validId(order.lastPaymentId) ? { paymentId: order.lastPaymentId } : {}),
  };
  tx.update(ref, { reservationRelease, revision: order.revision + 1, updatedAt: at });
  return reservationRelease;
}

// #887: the pending-dimension accumulation shared by the release and its
// read-only preview — ONE canonical implementation so the preview can never
// drift from what release would release (reuse canonical contracts; never
// duplicate business math in diagnostics). Shared dimensions accumulate on the
// [productId, variantId, variantSizeId] key; every unknown or ambiguous shape
// surfaces through `check(ok, reason)` — release ignores the reason and keeps
// its single operator message, the preview reports it verbatim.
function collectPendingDimensions(order, storeId, orderId, check) {
  const pending = new Map();
  function add(line, sign) {
    const { productId, variantId, variantSizeId, quantity } = line ?? {};
    check(validId(productId) && (variantId === undefined || validId(variantId))
      && (variantSizeId === undefined || (variantId && validId(variantSizeId)))
      && Number.isSafeInteger(quantity) && quantity > 0,
      `renglón de reserva inválido (${JSON.stringify(line ?? null)})`);
    const key = JSON.stringify([productId, variantId, variantSizeId]);
    const count = (pending.get(key) ?? 0) + sign * quantity;
    check(Number.isSafeInteger(count) && count >= 0,
      `las piezas pendientes de ${JSON.stringify(key)} no cuadran con entregas y renglones`);
    if (count) pending.set(key, count);
    else pending.delete(key);
  }
  for (const item of order.items) add(item, 1);
  for (const event of order.deliveries ?? []) {
    check(event.orderId === orderId && event.storeId === storeId && Array.isArray(event.lines),
      `la entrega ${JSON.stringify(event?.id ?? null)} no corresponde a este pedido`);
    for (const line of event.lines) add(line, -1);
  }
  return pending;
}

// #887: the stock-dimension walk shared by both paths — resolves the exact
// shelf row (product / color / talla) of the ficha or fails closed.
function resolveShelfRow(product, variantId, variantSizeId, check) {
  let shelf = product;
  for (const [field, id] of [["variants", variantId], ["sizes", variantSizeId]]) {
    if (!id) check(!shelf[field]?.length, `el renglón no nombra ${field} que la ficha sí tiene`);
    else {
      const matches = shelf[field]?.filter(row => row.id === id);
      check(matches?.length === 1, `la dimensión ${field}/${id} no existe o está duplicada en la ficha`);
      shelf = matches[0];
    }
  }
  return shelf;
}

// #887 increment 1 — fixes the demonstrated "--dry wrote anyway" failure class:
// a truly non-mutating diagnostic, separated from execution. Same callable and
// the same permission preconditions as releaseReservation; the transaction
// ONLY tx.get-reads and returns exactly what a release would do — the
// per-dimension pending lines, the FRESH shelf `before`, the projected
// `after`, the order revision the caller must present, and any eligibility
// blockers. Zero writes: no witness, no shelf delta, no revision bump.
// Unknown or ambiguous state fails closed with a precise reason instead of a
// best-effort plan; known-but-ineligible state reports blockers, writes
// nothing, and never invents facts.
async function previewReservation(data, uid, admin) {
  const { storeId, orderId } = data ?? {};
  const precise = (ok, reason) => {
    if (ok) return;
    throw new HttpsError("failed-precondition", `No se pudo previsualizar la liberación: ${reason}.`);
  };
  precise(validId(storeId) && validId(orderId), "falta la tienda o el pedido, o su identificador no es válido");
  const db = getFirestore();
  const ref = db.collection("orders").doc(orderId);
  return db.runTransaction(async tx => {
    if (!admin && (await tx.get(db.collection("adminStores").doc(storeId))).get("ownerUid") !== uid) {
      throw new HttpsError("permission-denied", "Solo la dueña puede previsualizar la liberación de la reserva.");
    }
    const order = (await tx.get(ref)).data();
    precise(order && order.storeId === storeId, `el pedido ${orderId} no existe o pertenece a otra tienda`);
    if (order.reservationRelease) {
      // Release would return this witness unchanged — report it, write nothing.
      return {
        action: "previewReservation", storeId, orderId,
        alreadyReleased: true, revision: order.revision ?? 0,
        reservationRelease: order.reservationRelease,
      };
    }
    // Unknown shapes fail closed BEFORE anything else: the same accumulation
    // the release runs, with the precise reason attached.
    const pending = collectPendingDimensions(order, storeId, orderId, precise);
    const pendingLines = [...pending.entries()].map(([key, quantity]) => {
      const [productId, variantId, variantSizeId] = JSON.parse(key);
      return { productId, ...(variantId && { variantId }), ...(variantSizeId && { variantSizeId }), quantity };
    });
    const blockers = [];
    if (order.orderStatus !== "cancelled") {
      blockers.push(`el pedido está en estado «${String(order.orderStatus ?? "desconocido")}», no cancelado`);
    }
    if (order.convertedToPointId) {
      blockers.push(`el pedido se convirtió en el surtido «${order.convertedToPointId}»; su mercancía se administra en Puntos de venta`);
    }
    if (typeof order.installmentsReservedAt !== "string" || !order.installmentsReservedAt) {
      blockers.push("la reserva no está respaldada por dinero (sin el testigo installmentsReservedAt); una cancelación sin dinero libera en la propia transacción de guardado");
    }
    if (!Number.isSafeInteger(order.revision) || order.revision <= 0) {
      blockers.push("la revisión del pedido no es válida");
    }
    if ((order.creditAppliedCents ?? 0) !== 0) {
      blockers.push(`el pedido tiene saldo a favor aplicado (${order.creditAppliedCents} centavos); resuélvelo antes de liberar`);
    }
    if ((order.creditConsumedCents ?? 0) !== 0) {
      blockers.push(`el pedido consumió saldo a favor de otra reserva (${order.creditConsumedCents} centavos)`);
    }
    if ((order.incidentRefundCommittedCents ?? 0) !== 0) {
      blockers.push(`el pedido tiene devoluciones por incidencia comprometidas (${order.incidentRefundCommittedCents} centavos)`);
    }
    if (order.incidents?.length) {
      blockers.push(`el pedido tiene ${order.incidents.length} incidencia(s) registrada(s)`);
    }
    if (order.incidentEvents?.length) {
      blockers.push(`el pedido tiene ${order.incidentEvents.length} evento(s) de incidencia`);
    }
    const blockedResult = {
      action: "previewReservation", storeId, orderId,
      eligible: false, wouldWrite: false,
      revision: Number.isSafeInteger(order.revision) ? order.revision : null,
      pending: pendingLines, blockers,
    };
    if (blockers.length > 0) return blockedResult;
    // Eligible: read every shelf FRESH inside this read-only transaction and
    // project the delta exactly as the release would write it. One product
    // read per transaction, shared dimensions resolved row by row.
    const products = new Map();
    const plan = [];
    for (const line of pendingLines) {
      if (!products.has(line.productId)) {
        const product = (await tx.get(db.collection("products").doc(line.productId))).data();
        precise(product && product.storeId === storeId, `la ficha ${line.productId} no existe o pertenece a otra tienda`);
        products.set(line.productId, product);
      }
      const product = products.get(line.productId);
      if (product.status === "archived") blockers.push(`la ficha ${line.productId} está archivada`);
      if (product.mergedInto) blockers.push(`la ficha ${line.productId} está fusionada en ${product.mergedInto}`);
      const shelf = resolveShelfRow(product, line.variantId, line.variantSizeId, precise);
      // #930: same math as the release — a deficit shelf (negative before) is
      // releasable, so the preview must not reject it either.
      precise(Number.isSafeInteger(shelf.quantityOnHand),
        `la existencia de ${line.productId} no es una cantidad válida (${String(shelf.quantityOnHand)})`);
      precise(Number.isSafeInteger(shelf.quantityOnHand + line.quantity),
        `la existencia proyectada de ${line.productId} excede la precisión admitida`);
      plan.push({ productId: line.productId, ...(line.variantId && { variantId: line.variantId }),
        ...(line.variantSizeId && { variantSizeId: line.variantSizeId }),
        quantity: line.quantity, before: shelf.quantityOnHand, after: shelf.quantityOnHand + line.quantity });
    }
    if (blockers.length > 0) return { ...blockedResult, blockers };
    return {
      action: "previewReservation", storeId, orderId,
      eligible: true, wouldWrite: true,
      revision: order.revision, pending: pendingLines, plan, blockers: [],
    };
  });
}

// #883 lado servidor — reconciliación idempotente de liberaciones de reserva
// que la vía client-side (best-effort desde el estado local del cliente,
// silenciosamente perdida offline o con estantes stale) nunca completó.
// Una sola acción del callable EXISTENTE: mismos permisos (dueña del store o
// admin de plataforma), la MISMA matemática canónica
// (collectPendingDimensions/resolveShelfRow) y el MISMO testigo único
// reservationRelease — nunca un camino de liberación nuevo ni campos nuevos.
// El `before` del lado servidor se lee SIEMPRE fresco dentro de la
// transacción por pedido (jamás se adivina desde el cliente). Una dimensión
// ambigua (ficha archivada/fusionada, anaquel inconsistente, revisión o
// credo/incidencia colgando) se SALTA y se reporta como excepción sin tocar
// existencias — nunca un incremento especulativo. Idempotente: si el testigo
// existe, el pedido no se toca. La exclusividad tx↔callable se conserva: la
// liberación del operador y esta reconciliación comparten transacción por
// pedido y testigo, así que una doble-liberación es imposible.
async function reconcileReservations(data, uid, admin) {
  const { storeId } = data ?? {};
  if (!validId(storeId)) throw new HttpsError("invalid-argument", "Falta la tienda o su identificador no es válido.");
  const db = getFirestore();
  if (!admin && (await db.collection("adminStores").doc(storeId).get()).get("ownerUid") !== uid) {
    throw new HttpsError("permission-denied", "Solo la dueña puede reconciliar las reservas de la tienda.");
  }
  // Lectura admin (el callable corre con privilegios de servicio): el
  // filtrado fino es en memoria, la consulta solo acota store + cancelado.
  const snapshot = await db.collection("orders")
    .where("storeId", "==", storeId)
    .where("orderStatus", "==", "cancelled")
    .get();
  const candidates = snapshot.docs.filter(snap => {
    const order = snap.data();
    return typeof order.installmentsReservedAt === "string" && !!order.installmentsReservedAt
      && !order.reservationRelease;
  });
  const released = [];
  const skipped = [];
  const exceptions = [];
  for (const snap of candidates) {
    const result = await reconcileOneOrder(db, storeId, snap.id, uid);
    if (result.reason) skipped.push({ orderId: snap.id, reason: result.reason });
    else if (result.exception) exceptions.push({ orderId: snap.id, reasons: result.exception });
    else released.push({ orderId: snap.id, lines: result.lines });
  }
  return { action: "reconcile", storeId, scanned: candidates.length, released, skipped, exceptions };
}

// One transaction per order: re-read fresh, bail with a reason if the order
// stopped being a candidate (idempotency + exclusivity with the operator
// release), collect every ambiguity as an exception instead of throwing, and
// only then apply the shared delta. Zero writes unless the whole order is
// provably clean.
async function reconcileOneOrder(db, storeId, orderId, uid) {
  const ref = db.collection("orders").doc(orderId);
  return db.runTransaction(async tx => {
    const order = (await tx.get(ref)).data();
    if (!order || order.storeId !== storeId || order.orderStatus !== "cancelled"
      || order.reservationRelease
      || typeof order.installmentsReservedAt !== "string" || !order.installmentsReservedAt) {
      return { reason: "el pedido ya no es candidato (estado cambiado o reserva ya liberada)" };
    }
    const reasons = [];
    const collect = (ok, reason) => { if (!ok) reasons.push(reason ?? "estado ambiguo"); };
    const pending = collectPendingDimensions(order, storeId, orderId, collect);
    if (pending.size === 0) return { reason: "sin piezas pendientes que liberar (entregas registradas cubren los renglones)" };
    // The same eligibility envelope as the operator release: credit and
    // incident entanglements stay reviewable exceptions, never auto-released.
    if (!Number.isSafeInteger(order.revision) || order.revision <= 0) reasons.push("la revisión del pedido no es válida");
    if ((order.creditAppliedCents ?? 0) !== 0) reasons.push(`el pedido tiene saldo a favor aplicado (${order.creditAppliedCents} centavos)`);
    if ((order.creditConsumedCents ?? 0) !== 0) reasons.push(`el pedido consumió saldo a favor de otra reserva (${order.creditConsumedCents} centavos)`);
    if ((order.incidentRefundCommittedCents ?? 0) !== 0) reasons.push(`el pedido tiene devoluciones por incidencia comprometidas (${order.incidentRefundCommittedCents} centavos)`);
    if (order.incidents?.length) reasons.push(`el pedido tiene ${order.incidents.length} incidencia(s) registrada(s)`);
    if (order.incidentEvents?.length) reasons.push(`el pedido tiene ${order.incidentEvents.length} evento(s) de incidencia`);
    if (order.convertedToPointId) reasons.push(`el pedido se convirtió en el surtido «${order.convertedToPointId}»`);
    if (reasons.length > 0) return { exception: reasons };
    // Fresh in-transaction shelf walk: every dimension must resolve exactly,
    // negative `before` allowed (#930) — anything else is an exception.
    const products = new Map();
    const entries = [];
    for (const [key, quantity] of pending) {
      const [productId, variantId, variantSizeId] = JSON.parse(key);
      if (!products.has(productId)) {
        const product = (await tx.get(db.collection("products").doc(productId))).data();
        collect(product && product.storeId === storeId, `la ficha ${productId} no existe o pertenece a otra tienda`);
        collect(product && product.status !== "archived", `la ficha ${productId} está archivada`);
        collect(product && !product.mergedInto, `la ficha ${productId} está fusionada${product?.mergedInto ? ` en ${product.mergedInto}` : ""}`);
        products.set(productId, product ?? {});
      }
      const product = products.get(productId);
      // Ficha ausente: la excepción ya quedó registrada; no hay anaquel que
      // caminar y el pedido entero se descarta más abajo.
      if (!product) continue;
      const shelf = resolveShelfRow(product, variantId, variantSizeId, collect);
      collect(Number.isSafeInteger(shelf?.quantityOnHand),
        `la existencia de ${productId} no es una cantidad válida (${String(shelf?.quantityOnHand)})`);
      collect(Number.isSafeInteger(shelf?.quantityOnHand + quantity),
        `la existencia proyectada de ${productId} excede la precisión admitida`);
      entries.push({ productId, ...(variantId && { variantId }), ...(variantSizeId && { variantSizeId }),
        quantity, before: shelf?.quantityOnHand });
    }
    if (reasons.length > 0) return { exception: reasons };
    // Fail-closed: the write phase must find EXACTLY the state this same
    // transaction just validated; any divergence aborts the whole order tx.
    const enforce = (ok, reason) => {
      if (!ok) throw new HttpsError("internal", `La reconciliación divergió de su propia validación: ${reason ?? "estado ambiguo"}.`);
    };
    const reservationRelease = await applyReleaseDelta(tx, db, storeId, ref, order, uid, entries, enforce, products);
    return { lines: reservationRelease.lines };
  });
}
