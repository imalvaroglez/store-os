import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";

const PLATFORM_ADMIN_EMAILS = new Set(["admin@store.os", "imalvaroglez@gmail.com"]);
const CONVERTED_ORDER_MESSAGE = "Este pedido se convirtió en surtido de un punto de venta; su mercancía se administra en Puntos de venta.";
// Sanity bound, not a business rule: |amount| beyond this can only be input
// error or abuse — the same ceiling the rules use for money evidence.
const MAX_ADJUSTMENT_CENTS = 100000000000;
const MAX_LINES = 200;

function isPlatformAdmin(auth) {
  const email = String(auth?.token?.email ?? "").trim().toLowerCase();
  return auth?.token?.email_verified === true && PLATFORM_ADMIN_EMAILS.has(email);
}

function dimensionKey(line) {
  return [line.productId ?? "", line.variantId ?? "", line.variantSizeId ?? ""].join("|");
}

function validateLine(line) {
  if (!line || typeof line.productId !== "string" || !line.productId) {
    throw new HttpsError("invalid-argument", "Cada línea de la reconciliación necesita la pieza.");
  }
  for (const field of ["confirmed", "recorded", "pending"]) {
    const value = line[field];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new HttpsError("invalid-argument", "Las cantidades de la reconciliación deben ser enteras no negativas.");
    }
  }
}

/**
 * #886 incremento 2 — la corrección vinculada hacia abajo: cierra la
 * discrepancia de una confirmación de entrega al cancelar mediante un ajuste
 * financiero trazable. La confirmación original NUNCA se reescribe (barrera
 * append-only en firestore.rules); esta transacción de confianza (Admin SDK)
 * agrega UNA entrada firmada en `deliveryReconciliations` y aplica el ajuste
 * en `deliveryReconciliationAdjustmentCents` en la MISMA transacción.
 *
 * Autorización: SOLO la dueña de la tienda o platform-admin — la incidencia
 * posventa permite a cualquier miembro, pero cerrar una discrepancia de
 * dinero exige la dueña (mandato #886).
 *
 * Idempotencia por `id` (retry seguro) y UNA reconciliación por
 * `confirmationId` (la discrepancia se cierra exactamente una vez). El
 * emparejamiento de contenido de líneas — cada línea de la reconciliación
 * debe referenciar una dimensión presente en la confirmación vinculada —
 * vive AQUÍ, porque CEL no itera listas (verificado en firestore.rules).
 */
export const applyOrderDeliveryReconciliation = onCall(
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
    const { storeId, orderId, confirmationId } = req.data ?? {};
    const reconciliation = req.data?.reconciliation;
    if (typeof storeId !== "string" || !storeId || typeof orderId !== "string" || !orderId
      || typeof confirmationId !== "string" || !confirmationId) {
      throw new HttpsError("invalid-argument", "Faltan los datos del pedido o de la confirmación.");
    }
    if (!reconciliation || typeof reconciliation.id !== "string" || !reconciliation.id
      || reconciliation.id.includes("/")) {
      throw new HttpsError("invalid-argument", "La reconciliación no es válida.");
    }
    if (typeof reconciliation.note !== "string" || !reconciliation.note.trim()) {
      throw new HttpsError("invalid-argument", "Escribe el motivo de la reconciliación.");
    }
    if (!Number.isSafeInteger(reconciliation.amountCents)
      || Math.abs(reconciliation.amountCents) > MAX_ADJUSTMENT_CENTS) {
      throw new HttpsError("invalid-argument", "El ajuste financiero no tiene una precisión válida.");
    }
    if (!Array.isArray(reconciliation.lines) || reconciliation.lines.length === 0
      || reconciliation.lines.length > MAX_LINES) {
      throw new HttpsError("invalid-argument", "La reconciliación necesita las cantidades finales de la entrega.");
    }
    for (const line of reconciliation.lines) validateLine(line);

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
      if (!isPlatformAdmin(req.auth) && storeSnap.get("ownerUid") !== req.auth.uid) {
        throw new HttpsError("permission-denied", "Solo la dueña de la tienda puede reconciliar una entrega.");
      }

      const confirmations = Array.isArray(order.cancelDeliveryConfirmations) ? order.cancelDeliveryConfirmations : [];
      const confirmation = confirmations.find((entry) => entry?.id === confirmationId);
      if (!confirmation) {
        throw new HttpsError("not-found", "No se encontró la confirmación de entrega vinculada.");
      }
      const existing = Array.isArray(order.deliveryReconciliations) ? order.deliveryReconciliations : [];
      if (existing.some((entry) => entry?.id === reconciliation.id)) {
        return { changed: false };
      }
      if (existing.some((entry) => entry?.confirmationId === confirmationId)) {
        throw new HttpsError("failed-precondition", "Esta confirmación ya tiene una reconciliación vinculada.");
      }
      const discrepancy = (confirmation.lines ?? []).some(
        (line) => (line?.recorded ?? 0) > 0 && line.confirmed !== line.recorded,
      );
      if (!discrepancy) {
        throw new HttpsError("failed-precondition", "La confirmación vinculada no registra discrepancia.");
      }
      const dimensions = new Set((confirmation.lines ?? []).map(dimensionKey));
      for (const line of reconciliation.lines) {
        if (!dimensions.has(dimensionKey(line))) {
          throw new HttpsError("invalid-argument", "Cada línea debe corresponder a una dimensión de la confirmación vinculada.");
        }
      }

      const savedEntry = {
        id: reconciliation.id,
        confirmationId,
        lines: reconciliation.lines.map((line) => ({
          productId: line.productId,
          ...(line.variantId ? { variantId: line.variantId } : {}),
          ...(line.variantSizeId ? { variantSizeId: line.variantSizeId } : {}),
          confirmed: line.confirmed,
          recorded: line.recorded,
          pending: line.pending,
        })),
        amountCents: reconciliation.amountCents,
        note: reconciliation.note.trim(),
        at: new Date().toISOString(),
        by: req.auth.uid,
      };
      const prevAdjustment = Number.isSafeInteger(order.deliveryReconciliationAdjustmentCents)
        ? order.deliveryReconciliationAdjustmentCents : 0;
      const nextAdjustment = prevAdjustment + savedEntry.amountCents;
      if (!Number.isSafeInteger(nextAdjustment)) {
        throw new HttpsError("failed-precondition", "El ajuste acumulado excede la precisión admitida.");
      }
      tx.update(orderRef, {
        deliveryReconciliations: [...existing, savedEntry],
        deliveryReconciliationAdjustmentCents: nextAdjustment,
        updatedAt: new Date().toISOString(),
      });
      return { changed: true, reconciliation: savedEntry, deliveryReconciliationAdjustmentCents: nextAdjustment };
    });
  },
);
