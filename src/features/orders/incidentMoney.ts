// #203 correction (review round 2): the authoritative money reconciliation
// for an incident, BEFORE any UI shows a number. Three kept-apart concepts:
//  1. Sale adjustment — the piece (or the price difference) leaves the sale.
//  2. Reconciled value — the money the clienta is owed for this incident,
//     capped by what she actually covered and reduced by credit already
//     consumed elsewhere and refunds already committed.
//  3. Refund obligation — the CASH part (reconciled minus credit restitution)
//     when the clienta chose a pending refund; with accepted credit it is
//     zero and the value flows back through #189 (restitution + surplus).
// The UI may only ESTIMATE with this; the transaction recomputes it against
// the fresh document and stores the authoritative amounts.
import type { Order, OrderIncident } from "../../types";
import { docReceivedCents, incidentSaleAdjustmentCents, orderAmountCents } from "../../lib/orderMoney";
import { orderItems } from "../../lib/orders";

function orderTotalCentsOf(order: Order): number {
  return orderItems(order).reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
}

function creditAppliedOf(order: Order): number {
  return typeof order.creditAppliedCents === "number" && Number.isSafeInteger(order.creditAppliedCents) && order.creditAppliedCents > 0 ? order.creditAppliedCents : 0;
}

function creditConsumedOf(order: Order): number {
  return typeof order.creditConsumedCents === "number" && Number.isSafeInteger(order.creditConsumedCents) && order.creditConsumedCents > 0 ? order.creditConsumedCents : 0;
}

/** Σ refunds already committed by OTHER incidents on this order (new model +
 * legacy synthetic-transition fields), exact cents. Mirrors the trusted
 * callable's incidentsRefundCommittedCents (functions/src/creditMath.mjs):
 * a sibling's UNCONFIRMED credit reservation is money already spoken for
 * (#742 Testing r6 B1 — omitting it inflated the restitution cap). */
function otherRefundsCommittedCents(order: Order, incident: OrderIncident): number {
  return (order.incidents ?? [])
    .filter((existing) => existing.id !== incident.id && existing.resolution)
    .reduce((sum, existing) => {
      const resolution = existing.resolution!;
      const unconfirmedCreditReservationCents = typeof resolution.creditPendingCents === "number"
        && !(existing.events ?? []).some((saved) => saved.kind === "confirmed")
        ? Math.max(0, resolution.creditPendingCents)
        : 0;
      if (typeof resolution.refundOwedCents === "number") {
        return sum + Math.max(0, resolution.refundOwedCents) + unconfirmedCreditReservationCents;
      }
      if (unconfirmedCreditReservationCents > 0) return sum + unconfirmedCreditReservationCents;
      // Legacy transition: unit price × quantity (pre-reconcile writes).
      return sum + Math.max(0, (resolution.refundUnitPriceCents ?? 0)) * Math.max(1, Math.round(existing.quantity || 1));
    }, 0);
}

function otherSaleAdjustmentsCents(order: Order, incident: OrderIncident): number {
  // The SHARED kind-dispatch (orderMoney) — siblings can never diverge from
  // the read model (r3 F1-R).
  return (order.incidents ?? [])
    .filter((existing) => existing.id !== incident.id && existing.resolution)
    .reduce((sum, existing) => sum + incidentSaleAdjustmentCents(existing), 0);
}

export type IncidentMoney = {
  /** How this incident changes the sale (negative: the clienta's favor). */
  saleAdjustmentCents: number;
  /** The value the clienta is owed for this incident (capped, reconciled). */
  reconciledCents: number;
  /** Part recovered by RESTITUTING applied credit to its origins (no cash). */
  restitutionCents: number;
  /** The cash obligation when the clienta chose a pending refund. */
  refundOwedCents: (destination: "refund_pending" | "credit_accepted") => number;
};

/** Σ release entries already tagged for a confirm event (`rel_<eventId>_`). */
export function restitutionReleasedCents(
  ledger: { id: string; kind: string; amountCents: number }[] | undefined,
  confirmEventId: string
): number {
  return (ledger ?? [])
    .filter((entry) => entry.kind === "release" && entry.id.startsWith(`rel_${confirmEventId}`))
    .reduce((sum: number, entry) => sum + (Number.isSafeInteger(entry.amountCents) ? entry.amountCents : 0), 0);
}

/**
 * #380 QA r2/r3: how much of a CONFIRMED incident's credit restitution is
 * still pending — the audible, retryable figure the incident card shows.
 * The obligation is the FROZEN figure the confirm transaction stamped into
 * the event (QA r3 MAYOR-1: recomputing from mutated credit fields made a
 * retry after a partial release report success with the clienta short);
 * only hand-seeded legacy docs fall back to a fresh reconcile. Pending is
 * the frozen obligation minus what already landed tagged for this event.
 */
export function pendingRestitutionCents(order: Order, incident: OrderIncident): number {
  const confirmEvent = (incident.events ?? []).find((event) => event.kind === "confirmed");
  if (!confirmEvent) return 0;
  const frozen = confirmEvent.detail?.restitutionCents;
  // A frozen 0 is a FROZEN zero — only docs without the stamp fall back.
  const capCents = typeof frozen === "number" && Number.isSafeInteger(frozen) && frozen >= 0
    ? frozen
    : reconcileIncidentMoney(order, incident).restitutionCents;
  if (capCents <= 0) return 0;
  return Math.max(0, capCents - restitutionReleasedCents(order.creditLedger, confirmEvent.id));
}

/**
 * The reconciliation. Adjustment by operation (r2-criterio 2): a return takes
 * the whole piece out of the sale; a cheaper replacement takes only the price
 * difference out. Reconciled value (r2-criterio 1) counts money the clienta
 * actually covered — direct cobros AND applied credit — over the effective
 * sale after this adjustment, minus credit already consumed by sister orders
 * and refunds already committed; the credit part is restituted (never paid
 * twice), only the cash part becomes a refund obligation.
 */
export function reconcileIncidentMoney(order: Order, incident: OrderIncident): IncidentMoney {
  const quantity = Math.max(1, Math.round(incident.quantity || 1));
  const pieceCents = Math.max(0, incident.originalUnitPriceCents) * quantity;
  const resolution = incident.resolution;
  const kind = resolution?.kind;

  // 1. Sale adjustment, by operation.
  let saleAdjustmentCents = 0;
  if (kind === "refund") {
    saleAdjustmentCents = -pieceCents;
  } else if (kind === "replacement_with_difference" && incident.replacement?.chargeDifference) {
    saleAdjustmentCents = (incident.replacement.unitPriceCents - Math.max(0, incident.originalUnitPriceCents)) * quantity;
  }

  // 2. Effective sale after this and every other incident's adjustment.
  const effectiveTotalAfter = Math.max(0, orderTotalCentsOf(order) + otherSaleAdjustmentsCents(order, incident) + saleAdjustmentCents);

  // 3. Reconciled value: what she actually covered minus what she still owes.
  const coveredCents = docReceivedCents(order) + creditAppliedOf(order);
  const excedente = coveredCents - effectiveTotalAfter - creditConsumedOf(order) - otherRefundsCommittedCents(order, incident);
  const cap = kind === "refund" ? pieceCents : kind === "replacement_with_difference" ? Math.max(0, -saleAdjustmentCents) : 0;
  const reconciledCents = Math.max(0, Math.min(cap, excedente));

  // 4. Credit restitution first (undo the compensation; the origin recovers),
  //    cash remainder becomes the refund obligation when she chose refund.
  const restitutionCents = Math.min(creditAppliedOf(order), reconciledCents);
  const cashCents = reconciledCents - restitutionCents;
  return {
    saleAdjustmentCents,
    reconciledCents,
    restitutionCents,
    refundOwedCents: (destination) => (destination === "refund_pending" ? cashCents : 0),
  };
}
