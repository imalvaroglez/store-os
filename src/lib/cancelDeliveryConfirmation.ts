import type {
  CancelDeliveryConfirmation,
  CancelDeliveryConfirmationLine,
  DeliveryReconciliation,
  Order,
  OrderDelivery,
  OrderDeliveryLine,
  OrderStatus,
} from "../types";
import { pendingDeliveryLines, stockDimensionKey } from "./inventory";
import { effectiveOrderStatus, orderItems } from "./orders";
import { formatMoney } from "./money";

export type { CancelDeliveryConfirmation, CancelDeliveryConfirmationLine, DeliveryReconciliation };

// #886 — the operator's delivery confirmation at cancellation (PO mandate:
// "si un pedido se cancela se pide confirmación de piezas entregadas
// asumiendo por defecto que ninguna se entregó y de esa manera registramos
// todo"). Pure derivations ONLY — the save transaction and the UI share them
// so the preview, the appended evidence and the exception can never disagree.
//
// The financial rule this module encodes:
// - Default 0 per dimension. The confirmation NEVER preselects recorded
//   deliveries as truth.
// - Only the delta ABOVE the recorded evidence becomes a new append-only
//   delivery event: those units stay consumed exactly once (the reservation
//   already took them at confirmation; they are never returned), and the
//   still-pending units release through the existing reservation deltas or
//   the trusted #883 callable. Zero-change default: confirm 0 with no prior
//   deliveries appends nothing and cancels exactly like before.
// - A confirmation BELOW the recorded evidence never rewrites that evidence
//   downward (a false delivery is recovered through a linked, authorized
//   correction — never silently). The gap stays consumed and surfaces as a
//   visible exception record on the order.
// - Discrepancy = a dimension with RECORDED evidence whose confirmation
//   differs from it. New evidence over a zero record needs no contradiction
//   ack (the typed quantity is already the operator's explicit statement);
//   contradicting EXISTING evidence demands the explicit two-step ack.

export type CancelDeliveryDimensionRow = {
  /** Canonical stock-dimension key (product:variant:size by ID). */
  key: string;
  productId: string;
  /** The display name the operator reads (the order line's own snapshot). */
  productName: string;
  variantId?: string;
  variantSizeId?: string;
  variantColor?: string;
  variantSize?: string;
  /** Pieces still pending delivery (items − recorded, never negative). */
  pending: number;
  /** Delivery evidence already recorded for this dimension. */
  recorded: number;
  /** Upper bound the operator may confirm: recorded + pending. */
  max: number;
};

export type CancelDeliveryIntent = {
  /** Confirmed delivered pieces per stock dimension. Absent = 0. */
  lines: Array<Pick<OrderDeliveryLine, "productId" | "variantId" | "variantSizeId"> & { quantity: number }>;
  /** Explicit acknowledgment that the confirmation contradicts recorded evidence. */
  discrepancyAcknowledged: boolean;
};

/** Σ delivery-evidence pieces per stock dimension, counting only THIS order's
 * events (same filter pendingDeliveryLines uses, so recorded + pending always
 * reconcile to the items). */
export function recordedDeliveryByDimension(order: Order): Map<string, number> {
  const recorded = new Map<string, number>();
  for (const event of order.deliveries ?? []) {
    if (event.orderId !== order.id || event.storeId !== order.storeId) continue;
    for (const line of event.lines ?? []) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0 || !line.productId) continue;
      const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
      recorded.set(key, (recorded.get(key) ?? 0) + line.quantity);
    }
  }
  return recorded;
}

/** One dialog row per stock dimension with pieces out of the shelf: pending
 * (to release on cancel) or recorded evidence (to reconcile against). Rows
 * follow the order's own line order; display names come from the items.
 * #886 (qa-20261217-01 M4): a dimension that survives ONLY as historical
 * delivery evidence (no order line) resolves its display name through
 * `resolveProductName` (the product doc) and falls back to the raw ID when
 * the product is unknown — never invents a name. */
export function cancelDeliveryRows(
  order: Order,
  resolveProductName?: (productId: string) => string | undefined,
): CancelDeliveryDimensionRow[] {
  const pending = new Map(pendingDeliveryLines(order).map((line) => {
    const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
    return [key, line];
  }));
  const recorded = recordedDeliveryByDimension(order);
  // Item-order keys plus display names (color/talla) for the operator.
  const orderedKeys: string[] = [];
  const display = new Map<string, { productName: string; variantColor?: string; variantSize?: string }>();
  for (const item of orderItems(order)) {
    if (!item.productId) continue;
    const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
    if (!orderedKeys.includes(key)) orderedKeys.push(key);
    if (!display.has(key)) {
      display.set(key, {
        productName: item.productName,
        ...(item.variantColor ? { variantColor: item.variantColor } : {}),
        ...(item.variantSize ? { variantSize: item.variantSize } : {}),
      });
    }
  }
  // Historical excess (evidence above the order's own items) keeps its row —
  // the confirmation must be able to acknowledge it, never normalize it.
  const eventLines = (order.deliveries ?? []).flatMap((event) => event.lines ?? []);
  for (const [key, count] of recorded) {
    if (count > 0 && !orderedKeys.includes(key)) orderedKeys.push(key);
  }
  const rows: CancelDeliveryDimensionRow[] = [];
  for (const key of orderedKeys) {
    const pendingLine = pending.get(key);
    const recordedCount = recorded.get(key) ?? 0;
    if (!pendingLine && recordedCount <= 0) continue;
    const identity = pendingLine ?? eventLines.find(
      (line) => line.productId && stockDimensionKey(line.productId, line.variantId, line.variantSizeId) === key
    );
    if (!identity) continue;
    const names = display.get(key);
    rows.push({
      key,
      productId: identity.productId,
      ...(names?.productName
        ? { productName: names.productName }
        // Historical-only dimension (M4): the product doc's name when
        // available; the raw ID remains the honest fallback.
        : { productName: resolveProductName?.(identity.productId) ?? identity.productId }),
      ...(identity.variantId ? { variantId: identity.variantId } : {}),
      ...(identity.variantSizeId ? { variantSizeId: identity.variantSizeId } : {}),
      ...(names?.variantColor ? { variantColor: names.variantColor } : {}),
      ...(names?.variantSize ? { variantSize: names.variantSize } : {}),
      pending: pendingLine?.quantity ?? 0,
      recorded: recordedCount,
      max: (pendingLine?.quantity ?? 0) + recordedCount,
    });
  }
  return rows;
}

/** Does saving to `nextStatus` need the delivery confirmation? Only the
 * transition INTO cancellation of an order holding pieces or carrying
 * delivery evidence asks — plain orders, other transitions and background
 * cancels of evidence-free orders keep today's single-save behavior (the #883
 * regression: automatic release paths stay untouched). */
export function cancelDeliveryConfirmationRequired(order: Order, nextStatus: OrderStatus): boolean {
  if (nextStatus !== "cancelled" || effectiveOrderStatus(order) === "cancelled") return false;
  if (pendingDeliveryLines(order).length > 0) return true;
  return recordedDeliveryByDimension(order).size > 0;
}

export type ResolvedCancelDeliveryConfirmation = {
  /** The appended delivery event for the confirmed delta — null when the
   * confirmation adds nothing above the recorded evidence. */
  event: OrderDelivery | null;
  /** The confirmation record to append on the order (always, even all-zero —
   * "registramos todo"). Null only when the intent was rejected. */
  record: CancelDeliveryConfirmation | null;
  /** Spanish (Mexico) operator-facing reason, or null when valid. */
  error: string | null;
};

/**
 * Resolve the operator's confirmation against the FRESH order (its items and
 * deliveries are the base — the caller passes the canonical doc, never the
 * session's possibly stale copy). Computes:
 * - the delta event (only dimensions confirming ABOVE their recorded evidence),
 * - the always-appended confirmation record (who/when/what/base/ack),
 * - fail-closed validation: integers ≥ 0, per-dimension max = recorded +
 *   pending, known dimensions only, and the explicit ack whenever the
 *   confirmation contradicts EXISTING evidence.
 */
export function resolveCancelDeliveryConfirmation(params: {
  order: Order;
  intent: CancelDeliveryIntent;
  by: string;
  confirmationId: string;
  recordedAt: string;
  /** Effective delivery date (YYYY-MM-DD, store time zone) for the delta event. */
  deliveredAt: string;
}): ResolvedCancelDeliveryConfirmation {
  const { order, intent, by, confirmationId, recordedAt, deliveredAt } = params;
  const rows = cancelDeliveryRows(order);
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const confirmed = new Map<string, number>();
  for (const line of intent.lines) {
    if (!line.productId) {
      return { event: null, record: null, error: "Esa pieza no pertenece al pedido." };
    }
    const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
    const row = byKey.get(key);
    if (!row) {
      return { event: null, record: null, error: "Esa pieza no pertenece al pedido." };
    }
    if (!Number.isInteger(line.quantity) || line.quantity < 0) {
      return { event: null, record: null, error: "Las cantidades confirmadas deben ser piezas enteras mayores o iguales a cero." };
    }
    confirmed.set(key, (confirmed.get(key) ?? 0) + line.quantity);
  }
  const recordLines: CancelDeliveryConfirmationLine[] = [];
  const eventLines: OrderDeliveryLine[] = [];
  let discrepancy = false;
  for (const row of rows) {
    const value = confirmed.get(row.key) ?? 0;
    if (value > row.max) {
      return {
        event: null,
        record: null,
        error: `No puedes confirmar más de ${row.max} ${row.max === 1 ? "pieza entregada" : "piezas entregadas"} (${row.pending} pendientes + ${row.recorded} registradas).`,
      };
    }
    if (row.recorded > 0 && value !== row.recorded) discrepancy = true;
    recordLines.push({
      productId: row.productId,
      ...(row.variantId ? { variantId: row.variantId } : {}),
      ...(row.variantSizeId ? { variantSizeId: row.variantSizeId } : {}),
      confirmed: value,
      recorded: row.recorded,
      pending: row.pending,
    });
    // Only the delta ABOVE the recorded evidence is new delivery evidence; a
    // lower confirmation never rewrites the recorded events downward.
    const delta = value - row.recorded;
    if (delta > 0) {
      eventLines.push({
        productId: row.productId,
        ...(row.variantId ? { variantId: row.variantId } : {}),
        ...(row.variantSizeId ? { variantSizeId: row.variantSizeId } : {}),
        quantity: delta,
      });
    }
  }
  for (const key of confirmed.keys()) {
    if (!byKey.has(key)) {
      return { event: null, record: null, error: "Esa pieza no pertenece al pedido." };
    }
  }
  if (discrepancy && !intent.discrepancyAcknowledged) {
    return {
      event: null,
      record: null,
      error: "Tu confirmación no coincide con las entregas ya registradas: confírmala una vez más para dejar la discrepancia por escrito.",
    };
  }
  const record: CancelDeliveryConfirmation = {
    id: confirmationId,
    at: recordedAt,
    by,
    discrepancyAcknowledged: discrepancy,
    lines: recordLines,
  };
  const event: OrderDelivery | null = eventLines.length > 0
    ? {
        id: confirmationId,
        orderId: order.id,
        storeId: order.storeId,
        deliveredAt,
        recordedAt,
        by,
        lines: eventLines,
      }
    : null;
  return { event, record, error: null };
}

/** The record's contradicted dimensions — the visible exception content. */
export function cancelDeliveryDiscrepancy(record: CancelDeliveryConfirmation): CancelDeliveryConfirmationLine[] {
  return record.lines.filter((line) => line.recorded > 0 && line.confirmed !== line.recorded);
}

/** Spanish (Mexico) exception note for a confirmation record, or null when it
 * records no discrepancy. Surfaced on the order until a linked, authorized
 * correction reconciles the evidence — never resolved silently. */
export function cancelDeliveryExceptionNote(record: CancelDeliveryConfirmation): string | null {
  const gaps = cancelDeliveryDiscrepancy(record);
  if (gaps.length === 0) return null;
  const parts = gaps.map((line) => {
    const label = `pieza${line.variantId ? ` ${line.variantId}` : ""}${line.variantSizeId ? ` talla ${line.variantSizeId}` : ""}`;
    return `${label}: registradas ${line.recorded}, confirmadas ${line.confirmed}`;
  });
  return `Al cancelar, la confirmación de entregas no coincidió con el registro (${parts.join("; ")}). La evidencia registrada se conserva; reconciliar requiere una corrección vinculada autorizada.`;
}

/** True when the record contradicts its recorded base AND no linked,
 * authorized reconciliation has closed it — the card badge's one derivation
 * (same function the form banner reads). #886 inc.2: a confirmation with a
 * linked reconciliation is closed evidence, never a live exception; the
 * reconciliation itself carries the visible correction. */
export function orderHasDeliveryDiscrepancy(
  order: Pick<Order, "cancelDeliveryConfirmations" | "deliveryReconciliations">,
): boolean {
  const reconciled = new Set((order.deliveryReconciliations ?? []).map((entry) => entry.confirmationId));
  return (order.cancelDeliveryConfirmations ?? [])
    .some((record) => !reconciled.has(record.id) && cancelDeliveryDiscrepancy(record).length > 0);
}

/** The reconciliation linked to one confirmation record, or null. */
export function linkedDeliveryReconciliation(
  order: Pick<Order, "deliveryReconciliations">,
  confirmationId: string,
): DeliveryReconciliation | null {
  return (order.deliveryReconciliations ?? []).find((entry) => entry.confirmationId === confirmationId) ?? null;
}

/** Spanish (Mexico) evidence note for an authorized reconciliation — what
 * the exception block shows once the discrepancy is closed: real final
 * quantities, signed adjustment, motive, author. */
export function cancelDeliveryReconciliationNote(reconciliation: DeliveryReconciliation): string {
  const parts = reconciliation.lines.map((line) => {
    const label = `pieza${line.variantId ? ` ${line.variantId}` : ""}${line.variantSizeId ? ` talla ${line.variantSizeId}` : ""}`;
    return `${label}: entregadas realmente ${line.confirmed}`;
  });
  const adjustment = reconciliation.amountCents === 0
    ? "sin ajuste financiero"
    : reconciliation.amountCents > 0
      ? `la clienta debe ${formatMoney(reconciliation.amountCents / 100)}`
      : `se debe devolver ${formatMoney(-reconciliation.amountCents / 100)}`;
  return `Entrega reconciliada (${parts.join("; ")}). Ajuste: ${adjustment}. Motivo: ${reconciliation.note}`;
}

/** True when the record contradicts its recorded base — its old single
 * derivation, now scoped to ONE record (the live-exception helpers above
 * combine it with the reconciliation trail). */
export function recordHasDeliveryDiscrepancy(record: CancelDeliveryConfirmation): boolean {
  return cancelDeliveryDiscrepancy(record).length > 0;
}

