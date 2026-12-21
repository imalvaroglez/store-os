import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import {
  docReceivedCents,
  incidentsRefundCommittedCents,
  incidentsSaleAdjustmentCents,
  orderTotalCents,
} from "./creditMath.mjs";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);
const INCIDENT_RESOLUTIONS = new Set(["replacement_equivalent", "replacement_with_difference", "wait_restock", "refund"]);
const CONVERTED_ORDER_MESSAGE = "Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.";

function isPlatformAdmin(auth) {
  const email = String(auth?.token?.email ?? "").trim().toLowerCase();
  return auth?.token?.email_verified === true && PLATFORM_ADMIN_EMAILS.has(email);
}

function cents(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function committedForIncident(incident) {
  if ((incident.events ?? []).some((event) => event?.kind === "closed_no_change")) return 0;
  const resolution = incident.resolution;
  if (!resolution) return 0;
  if (Number.isSafeInteger(resolution.refundOwedCents)) return Math.max(0, resolution.refundOwedCents);
  if (resolution.kind !== "refund") return 0;
  const unit = cents(resolution.refundUnitPriceCents);
  const quantity = typeof incident.quantity === "number" && Number.isFinite(incident.quantity)
    ? Math.max(1, Math.round(incident.quantity)) : 1;
  return unit * quantity;
}

function commitmentsFor(order, incidents) {
  const saved = order.incidentRefundCommitments;
  if (saved && typeof saved === "object" && !Array.isArray(saved)) return { ...saved };
  return Object.fromEntries(incidents.map((incident) => [incident.id, committedForIncident(incident)]));
}

function scalarCommitment(order, commitments) {
  if (Object.hasOwn(order, "incidentRefundCommittedCents")) {
    const value = order.incidentRefundCommittedCents;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new HttpsError("failed-precondition", "El compromiso de devolución por incidencias no tiene una precisión válida.");
    }
    return value;
  }
  return Object.values(commitments).reduce((sum, value) => sum + cents(value), 0);
}

function incidentEventRows(order) {
  if (Array.isArray(order.incidentEvents)) return order.incidentEvents;
  return (Array.isArray(order.incidents) ? order.incidents : []).flatMap((incident) =>
    (Array.isArray(incident.events) ? incident.events : []).map((event) => ({ incidentId: incident.id, event })),
  );
}

function incidentsWithEvents(order) {
  const eventsByIncident = new Map();
  for (const row of incidentEventRows(order)) {
    if (typeof row?.incidentId !== "string" || !row.event) continue;
    const events = eventsByIncident.get(row.incidentId) ?? [];
    events.push(row.event);
    eventsByIncident.set(row.incidentId, events);
  }
  return (Array.isArray(order.incidents) ? order.incidents : []).map((incident) => ({
    ...incident,
    events: Array.isArray(order.incidentEvents)
      ? eventsByIncident.get(incident.id) ?? []
      : Array.isArray(incident.events) ? incident.events : [],
  }));
}

function incidentTermsOnly(incidents) {
  return incidents.map(({ events: _events, ...terms }) => terms);
}

function reconciledRefundCents(order, incidents, incident, resolution, replacement) {
  const quantity = Math.max(1, Math.round(incident.quantity || 1));
  const pieceCents = cents(incident.originalUnitPriceCents) * quantity;
  const storedResolution = { ...resolution, saleAdjustmentUnitCents: incident.originalUnitPriceCents };
  const proposedIncident = { ...incident, resolution: storedResolution, ...(replacement ? { replacement } : {}) };
  const others = incidents.filter((saved) => saved.id !== incident.id);
  const saleAdjustment = incidentsSaleAdjustmentCents([...others, proposedIncident]) - incidentsSaleAdjustmentCents(others);
  const effectiveTotalAfter = Math.max(0, orderTotalCents(order) + incidentsSaleAdjustmentCents(others) + saleAdjustment);
  const creditApplied = cents(order.creditAppliedCents);
  const creditConsumed = cents(order.creditConsumedCents);
  const covered = docReceivedCents(order) + creditApplied;
  const otherRefunds = incidentsRefundCommittedCents(others);
  const available = covered - effectiveTotalAfter - creditConsumed - otherRefunds;
  const cap = resolution.kind === "refund"
    ? pieceCents
    : resolution.kind === "replacement_with_difference" ? Math.max(0, -saleAdjustment) : 0;
  const reconciled = Math.max(0, Math.min(cap, available));
  const cash = reconciled - Math.min(creditApplied, reconciled);
  // #742: the residual is the SAME figure for both destinations — refund_pending
  // books it as cash-to-hand, credit_accepted as her saldo a favor. The caller
  // decides which; the reservation during agree→confirm must cover either.
  return cash;
}

function validateEvent(event) {
  if (!event || typeof event.id !== "string" || !event.id || event.id.includes("/")) {
    throw new HttpsError("invalid-argument", "El evento de incidencia no es válido.");
  }
  if (event.kind !== "resolution_agreed" && event.kind !== "closed_no_change") {
    throw new HttpsError("invalid-argument", "Este evento no modifica un compromiso de devolución.");
  }
  if (typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) {
    throw new HttpsError("invalid-argument", "La fecha del evento no es válida.");
  }
}

/**
 * The Admin transaction owns the financial incident transitions. Client SDK
 * writes can still append ordinary history, but cannot create or release the
 * reserve used by refundCancelledOrder.
 */
/**
 * #715/#461 reagree, mirrored from src/features/orders/incidents.ts
 * (agreedSolutionStuckReason): may an already-agreed (unconfirmed) solution
 * be agreed AGAIN? Only when it can no longer be handed over as agreed.
 * Kept in sync by incidents.emulator.test.ts (revisión 23-nov suite).
 */
function agreedSolutionStuckReason(incident, products) {
  const agreed = incident.resolution;
  if (!agreed || agreed.kind === "refund") return true; // nothing to hand over → reagree allowed is moot; treat non-stuck below
  const target = agreed.kind === "wait_restock"
    ? { productId: incident.productId, variantId: incident.variantId, variantColor: incident.variantColor, variantSizeId: incident.variantSizeId }
    : incident.replacement;
  if (!target?.productId) return true;
  const color = target.variantColor ?? "elegido";
  const product = products.find((candidate) => candidate.id === target.productId);
  if (!product) return true;
  const variants = Array.isArray(product.variants) ? product.variants : undefined;
  if (target.variantId && !variants?.length) return true;
  const variant = target.variantId ? variants?.find((candidate) => candidate.id === target.variantId) : undefined;
  if (target.variantId && !variant) return true;
  const sizes = variant && Array.isArray(variant.sizes) ? variant.sizes : [];
  if (variant && sizes.length > 0 && !target.variantSizeId) return true;
  if (variant && target.variantSizeId && !sizes.some((size) => size.id === target.variantSizeId)) return true;
  if (agreed.kind === "wait_restock") return false;
  const outOfStock = (onHand) => typeof onHand === "number" && onHand < 1;
  if (variant && target.variantSizeId) {
    const size = sizes.find((candidate) => candidate.id === target.variantSizeId);
    return Boolean(size && outOfStock(size.quantityOnHand));
  }
  if (variant) return sizes.length === 0 && outOfStock(variant.quantityOnHand);
  return outOfStock(product.quantityOnHand);
}

export const applyOrderIncidentFinancialEvent = onCall(
  {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
  async (req) => {
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const { storeId, orderId, incidentId } = req.data ?? {};
    const requestEvent = req.data?.event;
    let event = requestEvent;
    let superseding = false;
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId
      || typeof incidentId !== "string" || !incidentId || incidentId.includes("/")) {
      throw new HttpsError("invalid-argument", "Faltan los datos del pedido o de la incidencia.");
    }
    validateEvent(event);

    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);
    const storeRef = db.collection("adminStores").doc(storeId);
    return db.runTransaction(async (tx) => {
      const [orderSnap, storeSnap] = await Promise.all([tx.get(orderRef), tx.get(storeRef)]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if (order.storeId !== storeId) throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      if (typeof order.convertedToPointId === "string" && order.convertedToPointId) {
        throw new HttpsError("failed-precondition", CONVERTED_ORDER_MESSAGE);
      }
      if (!isPlatformAdmin(req.auth) && storeSnap.get("ownerUid") !== req.auth.uid
        && !(storeSnap.get("memberUids") ?? []).includes(req.auth.uid)) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }

      if (order.partner) throw new HttpsError("failed-precondition", "Las devoluciones de partner requieren confirmar el ajuste de comisión.");
      const incidents = incidentsWithEvents(order);
      const storedEvents = incidentEventRows(order);
      const index = incidents.findIndex((incident) => incident.id === incidentId);
      if (index < 0) throw new HttpsError("not-found", "No se encontró la incidencia.");
      if (incidents.some((incident) => (incident.events ?? []).some((saved) => saved.id === event.id))) {
        return { changed: false };
      }
      const incident = incidents[index];
      if ((incident.events ?? []).some((saved) => saved.kind === "closed_no_change")) {
        throw new HttpsError("failed-precondition", "La incidencia ya está cerrada sin cambio y no admite más acciones.");
      }

      const nextIncidents = [...incidents];
      const commitments = commitmentsFor(order, incidents);
      let totalCommitted = scalarCommitment(order, commitments);
      if (event.kind === "resolution_agreed") {
        const opened = (incident.events ?? []).some((saved) => saved.kind === "opened");
        const confirmed = (incident.events ?? []).some((saved) => saved.kind === "confirmed");
        if (incident.resolution && confirmed) {
          throw new HttpsError("failed-precondition", "Esta incidencia ya tiene una resolución acordada o no se ha abierto.");
        }
        let supersedeEvent = event;
        if (incident.resolution && opened && !confirmed) {
          // Review 23-nov (#461) + #715: a solution that can no longer be
          // handed over may be agreed again; the superseded terms ride the
          // new event (the history keeps what was agreed before). The stuck
          // check reads the FRESH product docs inside this same transaction.
          const agreedKind = incident.resolution.kind;
          const targetIds = [...new Set([
            agreedKind === "wait_restock" ? incident.productId : incident.replacement?.productId,
            incident.replacement?.productId,
          ].filter(Boolean))];
          const products = [];
          for (const id of targetIds) {
            const snap = await tx.get(db.collection("products").doc(id));
            if (snap.exists) products.push({ ...snap.data(), id: snap.id });
          }
          if (!agreedSolutionStuckReason(incident, products)) {
            throw new HttpsError("failed-precondition", "Esta incidencia ya tiene una resolución acordada.");
          }
          const superseded = incident.replacement;
          supersedeEvent = {
            ...event,
            detail: {
              ...(event.detail ?? {}),
              supersededResolution: agreedKind,
              ...(superseded
                ? {
                    supersededReplacementPriceCents: superseded.unitPriceCents,
                    supersededReplacementChargeDifference: superseded.chargeDifference ? 1 : 0,
                    ...(superseded.productId ? { supersededReplacementProductId: superseded.productId } : {}),
                    ...(superseded.variantId ? { supersededReplacementColorId: superseded.variantId } : {}),
                    ...(superseded.variantSizeId ? { supersededReplacementSizeId: superseded.variantSizeId } : {}),
                  }
                : {}),
            },
          };
        }
        event = supersedeEvent;
        superseding = true;
        if (!opened) {
          throw new HttpsError("failed-precondition", "Esta incidencia no se ha abierto.");
        }
        const resolution = req.data?.resolution;
        const replacement = req.data?.replacement;
        if (!resolution || !INCIDENT_RESOLUTIONS.has(resolution.kind)) {
          throw new HttpsError("invalid-argument", "Elige una resolución válida para la incidencia.");
        }
        if ((resolution.kind === "replacement_equivalent" || resolution.kind === "replacement_with_difference")
          && (!replacement || typeof replacement.productId !== "string" || !replacement.productId)) {
          throw new HttpsError("failed-precondition", "Elige la pieza que entregas como reemplazo.");
        }
        const needsDestination = resolution.kind === "refund"
          || (resolution.kind === "replacement_with_difference" && replacement?.chargeDifference
            && replacement.unitPriceCents < incident.originalUnitPriceCents);
        if (needsDestination && resolution.destination !== "refund_pending" && resolution.destination !== "credit_accepted") {
          throw new HttpsError("failed-precondition", "Elige con la clienta el destino del importe: reembolso pendiente o crédito para sus pedidos.");
        }
        const savedResolution = { ...resolution, saleAdjustmentUnitCents: incident.originalUnitPriceCents };
        if (needsDestination) {
          const residual = reconciledRefundCents(order, incidents, incident, savedResolution, replacement);
          if (savedResolution.destination === "credit_accepted") {
            // #742: agreed-as-credit — refundOwedCents stays 0 (#189: not
            // cash-to-hand) and the residual reserves as pending credit until
            // the confirmation releases it.
            savedResolution.refundOwedCents = 0;
            savedResolution.creditPendingCents = residual;
          } else {
            savedResolution.refundOwedCents = residual;
            // Omit (never assign undefined — the Admin SDK rejects it).
            delete savedResolution.creditPendingCents;
          }
        }
        const oldCommitted = cents(commitments[incidentId]);
        const newCommitted = cents(savedResolution.refundOwedCents) + cents(savedResolution.creditPendingCents);
        totalCommitted = totalCommitted - oldCommitted + newCommitted;
        if (!Number.isSafeInteger(totalCommitted) || totalCommitted < 0) {
          throw new HttpsError("failed-precondition", "El compromiso de devolución excede la precisión admitida.");
        }
        commitments[incidentId] = newCommitted;
        const { replacement: staleReplacement, ...incidentWithoutReplacement } = incident;
        nextIncidents[index] = {
          ...(superseding ? incidentWithoutReplacement : incident),
          resolution: savedResolution,
          ...(replacement ? { replacement } : {}),
          events: [...(incident.events ?? []), { ...event, by: req.auth.uid }],
        };
      } else {
        if ((incident.events ?? []).some((saved) => saved.kind === "confirmed")) {
          throw new HttpsError("failed-precondition", "Esta incidencia ya tiene hechos ejecutados (recepción de la pieza, reemplazo o reembolso). No se puede cerrar sin cambio.");
        }
        if (typeof event.detail?.reason !== "string" || !event.detail.reason.trim()) {
          throw new HttpsError("invalid-argument", "Escribe el motivo del cierre: la clienta desistió del cambio antes de que ocurriera algo.");
        }
        totalCommitted -= cents(commitments[incidentId]);
        if (!Number.isSafeInteger(totalCommitted) || totalCommitted < 0) {
          throw new HttpsError("failed-precondition", "El compromiso de devolución no permite cerrar la incidencia.");
        }
        commitments[incidentId] = 0;
        nextIncidents[index] = { ...incident, events: [...(incident.events ?? []), { ...event, by: req.auth.uid }] };
      }

      const savedEvent = { ...event, by: req.auth.uid };
      const incidentEvents = [...storedEvents, { incidentId, event: savedEvent }];
      tx.update(orderRef, {
        incidents: incidentTermsOnly(nextIncidents),
        incidentEvents,
        incidentRefundCommitments: commitments,
        incidentRefundCommittedCents: totalCommitted,
        updatedAt: new Date().toISOString(),
      });
      return { changed: true, incidentRefundCommittedCents: totalCommitted };
    });
  },
);

/**
 * Snapshot legacy incident obligations before a client appends history. Rules
 * freeze incident edits until this Admin transaction establishes the reserve.
 */
export const ensureOrderIncidentCommitmentSnapshot = onCall(
  {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
  async (req) => {
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const { storeId, orderId } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId) {
      throw new HttpsError("invalid-argument", "Faltan los datos del pedido.");
    }
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);
    const storeRef = db.collection("adminStores").doc(storeId);
    return db.runTransaction(async (tx) => {
      const [orderSnap, storeSnap] = await Promise.all([tx.get(orderRef), tx.get(storeRef)]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if (order.storeId !== storeId) throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      if (typeof order.convertedToPointId === "string" && order.convertedToPointId) {
        throw new HttpsError("failed-precondition", CONVERTED_ORDER_MESSAGE);
      }
      if (!isPlatformAdmin(req.auth) && storeSnap.get("ownerUid") !== req.auth.uid
        && !(storeSnap.get("memberUids") ?? []).includes(req.auth.uid)) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }
      const incidents = incidentsWithEvents(order);
      const commitments = commitmentsFor(order, incidents);
      const hasSnapshot = Object.hasOwn(order, "incidentRefundCommittedCents");
      const totalCommitted = scalarCommitment(order, commitments);
      const incidentEvents = incidentEventRows(order);
      const terms = incidentTermsOnly(incidents);
      const alreadyMigrated = Array.isArray(order.incidentEvents)
        && (Array.isArray(order.incidents) ? order.incidents : []).every((incident) => !Array.isArray(incident.events));
      if (alreadyMigrated && hasSnapshot) {
        return { incidentRefundCommittedCents: totalCommitted };
      }
      tx.update(orderRef, {
        incidents: terms,
        incidentEvents,
        ...(hasSnapshot ? {} : {
          incidentRefundCommitments: commitments,
          incidentRefundCommittedCents: totalCommitted,
        }),
        updatedAt: new Date().toISOString(),
      });
      return { incidentRefundCommittedCents: totalCommitted };
    });
  },
);

/**
 * #742: release an accepted-credit incident's reservation once it is
 * CONFIRMED. The confirmation itself is a client transaction (rules deny
 * client writes to the commitment fields — they are money), so the release
 * moves through this trusted, idempotent path exactly like #380's credit
 * restitution: the confirm commits first, this runs right after, and a retry
 * after a partial failure only releases the missing remainder.
 */
export const releaseIncidentCreditReservation = onCall(
  {
    region: "us-east1",
    maxInstances: 3,
    retry: false,
    memory: "256MiB",
    timeoutSeconds: 30,
    minInstances: 0,
  },
  async (req) => {
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Inicia sesión.");
    const platformAdmin = isPlatformAdmin(req.auth);
    const { storeId, orderId, incidentId } = req.data ?? {};
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId
      || typeof incidentId !== "string" || !incidentId) {
      throw new HttpsError("invalid-argument", "Faltan los datos de la incidencia.");
    }
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);
    const storeRef = db.collection("adminStores").doc(storeId);
    return db.runTransaction(async (tx) => {
      const [orderSnap, storeSnap] = await Promise.all([
        tx.get(orderRef),
        platformAdmin ? Promise.resolve(null) : tx.get(storeRef),
      ]);
      if (!orderSnap.exists) throw new HttpsError("not-found", "No se encontró el pedido.");
      const order = orderSnap.data();
      if ((order.storeId ?? "") !== storeId) {
        throw new HttpsError("permission-denied", "El pedido pertenece a otra tienda.");
      }
      if (!platformAdmin && storeSnap.get("ownerUid") !== req.auth.uid
        && !(storeSnap.get("memberUids") ?? []).includes(req.auth.uid)) {
        throw new HttpsError("permission-denied", "No tienes acceso a esta tienda.");
      }
      // #689 contract: the confirm event lives in order.incidentEvents rows
      // (the client commits the event there); incidentsWithEvents merges the
      // rows into the incident so the confirmation check reads the same
      // canonical record the agree path does — the legacy embedded
      // incident.events alone can no longer prove a confirmation.
      const incidents = incidentsWithEvents(order);
      const incident = incidents.find((saved) => saved.id === incidentId);
      if (!incident) throw new HttpsError("not-found", "No se encontró la incidencia.");
      if (!(incident.events ?? []).some((saved) => saved.kind === "confirmed")) {
        throw new HttpsError("failed-precondition", "Confirma la resolución antes de liberar la reserva de crédito.");
      }
      const pending = cents(incident.resolution?.creditPendingCents);
      const commitments = { ...(order.incidentRefundCommitments ?? {}) };
      const reserved = cents(commitments[incidentId]);
      const release = Math.min(pending, reserved);
      if (release <= 0) return { releasedCents: 0, alreadyReleased: true };
      commitments[incidentId] = reserved - release;
      const total = cents(order.incidentRefundCommittedCents);
      tx.update(orderRef, {
        incidentRefundCommitments: commitments,
        incidentRefundCommittedCents: Math.max(0, total - release),
        updatedAt: new Date().toISOString(),
      });
      return { releasedCents: release, alreadyReleased: false };
    });
  },
);
