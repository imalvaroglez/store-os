import { agreedCommissionCents } from "../../functions/src/creditMath.mjs";
import type { Order, OrderIncident, OrderPayment } from "../types";
import { incidentSaleAdjustmentCents, orderAmountCents } from "./orderMoney";
import { moneyToCents } from "./money";
import { creditFieldCents, effectiveOrderStatus, orderItems } from "./orders";

export type SettlementProof =
  | { kind: "consignment"; orderCents: number }
  | { kind: "settled"; date: string; orderCents: number; legacyCents: number }
  | { kind: "prior"; latestPeriod: string; orderCents: number; legacyCents: number }
  | {
    kind: "legacy_receipt"; date: string; amountCents: number; method: "cash" | "transfer" | "unknown"; sourceRef?: string;
    orderCents: number; legacyCents: number;
    /** A documented charge that did NOT settle the order: the exact part of the registered value it left
     * unpaid (charge + remainder == order value). That remainder is not money and not a sale — the order
     * stays an advance with an open balance until it is really settled. */
    unsettledCents?: number;
  };

export type SettlementResult = {
  grossCents: number;
  recognizedAt?: string;
  paidThroughCents: number;
  advanceCents: number;
  receivableCents: number;
  refundExposureCents: number;
  unverified: boolean;
  verificationReason?: string;
  postSettlementIncidents: OrderIncident[];
  legacyReceipt?: Extract<SettlementProof, { kind: "legacy_receipt" }>;
  unresolvedLegacyCents: number;
};

export const validPeriod = (date: unknown): date is string =>
  typeof date === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(date);

function validDay(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const asDate = new Date(value + "T00:00:00Z");
  return Number.isFinite(asDate.valueOf()) && asDate.toISOString().slice(0, 10) === value;
}

const mexicoDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
});
function dayOf(timestamp: string): string | undefined {
  if (validDay(timestamp)) return timestamp;
  if (typeof timestamp !== "string" || !timestamp.includes("T")) return undefined;
  const instant = new Date(timestamp);
  return Number.isFinite(instant.valueOf()) ? mexicoDate.format(instant) : undefined;
}

type Change = { cash: number; credit: number; price: number };

export function orderSettlement(order: Order, payments: OrderPayment[], period: string, proof?: SettlementProof): SettlementResult {
  const result: SettlementResult = {
    grossCents: 0, paidThroughCents: 0, advanceCents: 0, receivableCents: 0, refundExposureCents: 0,
    unverified: false, postSettlementIncidents: [], unresolvedLegacyCents: 0,
  };
  if (order.convertedToPointId) return result;
  const items = orderItems(order);
  let value: number;
  let commission: number;
  try {
    commission = agreedCommissionCents(order);
    value = items.reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
  } catch {
    return { ...result, unverified: true, verificationReason: "Revisa los importes y la comisión del pedido." };
  }
  const status = effectiveOrderStatus(order);
  const legacy = !order.inheritedDepositMaterialized && !payments.some((row) => row.id === "inherited_deposit")
    ? orderAmountCents(order.deposit) : 0;
  const changes = new Map<string, Change>();
  const update = (date: string, field: keyof Change, cents: number) => {
    const row = changes.get(date) ?? { cash: 0, credit: 0, price: 0 };
    row[field] += cents;
    changes.set(date, row);
  };
  // Zero net has no dated payment crossing. Never invent a recognition date.
  let unverified = false;
  let receiptSum = 0;
  if (order.partner && value > 0 && value === commission && status === "delivered") {
    const dates = (order.deliveries ?? []).map(d => dayOf(d.deliveredAt));
    if (!dates.length || dates.includes(undefined) || dates.sort().pop()?.slice(0, 7) === period) {
      unverified = true;
      result.verificationReason = "Partner sin neto por cobrar. Falta definir la evidencia de liquidación.";
    }
  }
  const paymentIds = new Set<string>();
  for (const row of payments) {
    if (row.orderId !== order.id || row.storeId !== order.storeId || paymentIds.has(row.id)) {
      unverified = true;
      continue;
    }
    paymentIds.add(row.id);
    const cents = moneyToCents(row.amount);
    if (!Number.isSafeInteger(cents) || (row.amountCents !== undefined && row.amountCents !== cents) ||
      (row.kind === "payment" ? cents <= 0 : row.kind !== "adjustment" || cents === 0)) {
      unverified = true;
      continue;
    }
    receiptSum += cents;
    if (row.date && validDay(row.date)) update(row.date, "cash", cents);
    else unverified = true;
  }
  if (order.partner && (receiptSum !== (order.paymentsReceivedCents ?? 0) || !Number.isSafeInteger(receiptSum))) {
    unverified = true;
    result.verificationReason = "Los recibos del partner no coinciden con el total de cobros. Revisa los movimientos.";
  }
  let credit = 0;
  const creditIds = new Set<string>();
  for (const entry of order.creditLedger ?? []) {
    if (entry.kind !== "application" && entry.kind !== "release") continue;
    const date = dayOf(entry.at);
    if (!date || creditIds.has(entry.id) || !Number.isSafeInteger(entry.amountCents) || entry.amountCents <= 0) {
      unverified = true;
      continue;
    }
    creditIds.add(entry.id);
    const amount = entry.kind === "application" ? entry.amountCents : -entry.amountCents;
    credit += amount;
    update(date, "credit", amount);
  }
  if (credit !== creditFieldCents(order, "creditAppliedCents")) unverified = true;

  const incidents = (order.incidents ?? []).flatMap((incident) => {
    const event = incident.events.find((candidate) => candidate.kind === "confirmed");
    const at = event && dayOf(event.at);
    const cents = incidentSaleAdjustmentCents(incident);
    if (!at || !cents) return [];
    update(at, "price", cents);
    return [{ incident, at }];
  });

  const validProof = !order.partner && proof && proof.orderCents === value &&
    (proof.kind === "consignment" || proof.legacyCents === legacy);
  if (proof && !validProof) unverified = true;
  if (validProof && proof.kind === "consignment") {
    return { ...result, unverified: payments.length > 0 || legacy > 0 || credit > 0 };
  }

  let undated = legacy;
  let settlement: string | undefined;
  if (validProof && proof.kind === "prior" && validPeriod(proof.latestPeriod) && proof.latestPeriod < period
    && order.paymentStatus === "paid" && payments.length === 0 && legacy >= value && value > 0 && !incidents.length) {
    return result;
  }
  // A documented remainder must account for the registered value EXACTLY; anything else is not evidence.
  let documentedRemainder = true;
  if (proof?.kind === "legacy_receipt" && proof.unsettledCents !== undefined) {
    const { amountCents, unsettledCents } = proof;
    documentedRemainder = Number.isSafeInteger(unsettledCents) && unsettledCents > 0 && amountCents + unsettledCents === value;
  }
  if (validProof && proof.kind === "legacy_receipt" && (validDay(proof.date) || validPeriod(proof.date))
    && payments.length === 0 && Number.isSafeInteger(proof.amountCents) && proof.amountCents > 0 && proof.amountCents <= legacy
    && documentedRemainder && ["cash", "transfer", "unknown"].includes(proof.method)) {
    update(proof.date, "cash", proof.amountCents);
    result.legacyReceipt = proof;
    // A documented remainder explains the inherited deposit without presenting it as money received.
    undated -= proof.amountCents + (proof.unsettledCents ?? 0);
  }
  if (validProof && proof.kind === "settled" && (validDay(proof.date) || validPeriod(proof.date))
    && order.paymentStatus === "paid" && payments.length === 0 && legacy > 0 && legacy + credit >= value
    && !incidents.length && [...changes.keys()].every((date) => date.slice(0, 7) <= proof.date.slice(0, 7))) {
    // The commercial settlement is documented. An unknown cash date stays out of cash totals.
    settlement = proof.date;
  } else if (proof && proof.kind !== "consignment" && !result.legacyReceipt) {
    unverified = true;
  }

  let netCash = 0;
  let appliedCredit = 0;
  let effective = value - commission;
  let saleValue = settlement ? value : 0;
  let crossing: string | undefined;
  const timeline = [...changes.entries()].filter(([date]) => date.slice(0, 7) <= period).sort(([a], [b]) => a.localeCompare(b));
  for (const [index, [date, row]] of timeline.entries()) {
    netCash += row.cash;
    appliedCredit += row.credit;
    effective += row.price;
    const fullyPaid = effective > 0 && netCash + appliedCredit >= effective;
    if (!settlement && fullyPaid) crossing ??= date;
    if (!settlement && !fullyPaid) crossing = undefined;
    if (!settlement && crossing && timeline[index + 1]?.[0].slice(0, 7) !== date.slice(0, 7)) {
      settlement = crossing;
      saleValue = effective + commission;
    }
  }

  result.paidThroughCents = Math.max(0, netCash);
  result.unresolvedLegacyCents = undated;
  if (status === "cancelled") {
    result.refundExposureCents = result.paidThroughCents;
    result.unverified = unverified || undated > 0;
    return result;
  }
  if (settlement && settlement.slice(0, 7) > period) settlement = undefined;
  result.unverified = unverified || (!settlement && undated > 0);
  if (settlement && !unverified) {
    result.recognizedAt = settlement;
    if (settlement.slice(0, 7) === period) result.grossCents = saleValue;
    result.postSettlementIncidents = incidents.filter(({ at }) => at > settlement).map(({ incident }) => incident);
    return result;
  }
  const existed = !!dayOf(order.createdAt) && dayOf(order.createdAt)!.slice(0, 7) <= period;
  if (existed) {
    result.advanceCents = Math.min(result.paidThroughCents, Math.max(0, effective - appliedCredit));
    if (!result.unverified && status !== "asked" && status !== "quoted") {
      result.receivableCents = Math.max(0, effective - netCash - appliedCredit);
    }
  }
  return result;
}

export type CloseExpenseProof = {
  amountCents: number;
  recordedDate: string;
  kind: "equipment" | "pending" | "operating" | "packaging";
  effectiveDate?: string;
};

export type SettlementCloseEvidence = {
  startsIn: string;
  orders: Record<string, SettlementProof>;
  /** Immutable PO evidence by order. Payment by a customer alone does not
   * prove that a positive service charge is retained store revenue. */
  customerPaidShipping?: Record<string, {
    treatment?: "pass_through";
    storeId: string; lineId: string; description: string; quantity: number;
    amountCents: number; orderCents: number; sourceRef: string;
  }>;
  retainedCosts: Record<string, { productName: string; costCents: number; orderCents: number }>;
  expenses: Record<string, CloseExpenseProof>;
  pending?: Array<{ period: string; reference: string; reason: string; scope?: "collections" | "result" }>;
};
