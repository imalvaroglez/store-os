import { commissionCentsOf } from "./commission.mjs";

// #380 prototype: the credit math PORT used by the trusted applyCredit /
// releaseCredit callables. Kept in lockstep with the app's TypeScript source
// of truth (src/features/orders/customerCredit.ts + src/lib/orderMoney.ts)
// by an equivalence test in the app suite (creditMathPort.test.ts) — the
// port must produce identical cents for every fixture; if they diverge, the
// test fails and the function must not ship.
//
// All arithmetic is exact cents (BigInt rounding like orderAmountCents).

/** Round a non-negative decimal amount times an integer quantity to cents. */
export function orderAmountCents(amount, quantity = 1) {
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(quantity) || quantity < 0) {
    throw new RangeError("Invalid order amount");
  }
  const [coefficient, exponentText] = amount.toString().toLowerCase().split("e");
  const exponent = Number(exponentText ?? 0);
  const [whole, fraction = ""] = coefficient.split(".");
  const value = BigInt(whole + fraction) * BigInt(quantity);
  const scale = fraction.length - exponent - 2;
  let cents;
  if (scale <= 0) {
    cents = value * 10n ** BigInt(-scale);
  } else {
    const divisor = 10n ** BigInt(scale);
    const quotient = value / divisor;
    cents = quotient + ((value % divisor) * 2n >= divisor ? 1n : 0n);
  }
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Order amount exceeds safe precision");
  return Number(cents);
}

/** orderItems: items array, else legacy flat fields. */
function orderItems(order) {
  if (Array.isArray(order.items) && order.items.length > 0) {
    return order.items.map((raw) => {
      const item = raw ?? {};
      const quantity = Math.max(1, Math.round(numberOr(item.quantity, 1)));
      const unitPrice = Math.max(0, numberOr(item.unitPrice ?? item.price, 0));
      return { productName: String(item.productName ?? item.name ?? "Producto"), quantity, unitPrice };
    });
  }
  const name = typeof order.productName === "string" ? order.productName.trim() : "";
  if (!name && typeof order.productId !== "string") return [];
  const quantity = Math.max(1, Math.round(numberOr(order.quantity, 1)));
  const unitPrice = Math.max(0, numberOr(order.price, 0));
  return [{ productName: name || "Producto", quantity, unitPrice }];
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function incidentsWithEventLedger(order) {
  const incidents = Array.isArray(order.incidents) ? order.incidents : [];
  if (!Array.isArray(order.incidentEvents)) return incidents;
  const eventsByIncident = new Map();
  for (const row of order.incidentEvents) {
    if (typeof row?.incidentId !== "string" || !row.event) continue;
    const events = eventsByIncident.get(row.incidentId) ?? [];
    events.push(row.event);
    eventsByIncident.set(row.incidentId, events);
  }
  return incidents.map((incident) => ({ ...incident, events: eventsByIncident.get(incident.id) ?? [] }));
}

// #923 Shared by the app and callables. Store the percentage as integer
// millionths of a percent, so conversion to the #599 decimal never uses floats.
export function partnerCommission(grossCents, percentMicros) {
  if (!Number.isSafeInteger(percentMicros) || percentMicros < 0 || percentMicros > 100000000) {
    throw new RangeError("Porcentaje de comisión no válido.");
  }
  const digits = String(percentMicros).padStart(9, "0");
  return commissionCentsOf(grossCents, digits[0] + "." + digits.slice(1));
}

export function partnerAgreement(items, percentMicros) {
  let grossCents = 0;
  let thirdPartyCents = 0;
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new RangeError("Cantidad no válida.");
    const cents = orderAmountCents(item.unitPrice, item.quantity);
    if (item.thirdPartyCollection === true) {
      if (item.productId || item.convertedFromProductId || item.variantId || item.variantSizeId || item.cost != null || !cents) {
        throw new RangeError("Cobro por cuenta de tercero no válido.");
      }
      thirdPartyCents += cents;
    } else {
      grossCents += cents;
    }
  }
  if (!Number.isSafeInteger(grossCents + thirdPartyCents)) throw new RangeError("Total fuera de rango.");
  return { percentMicros, grossCents, commissionCents: partnerCommission(grossCents, percentMicros),
    ...(thirdPartyCents ? { thirdPartyCents } : {}) };
}

export function agreedCommissionCents(order) {
  if (order.partner === undefined) return 0;
  const snapshot = order.partner;
  if (!snapshot || !Array.isArray(order.items) || !order.items.length) throw new RangeError("Falta el acuerdo del partner.");
  for (const value of [order.creditAppliedCents, order.creditConsumedCents, order.paymentsReceivedCents]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new RangeError("Saldo del partner no válido.");
  }
  if (order.deposit !== undefined && order.deposit !== 0) throw new RangeError("Anticipo del partner sin recibo.");
  const expected = partnerAgreement(order.items, snapshot.percentMicros);
  if (expected.grossCents !== snapshot.grossCents || expected.thirdPartyCents !== snapshot.thirdPartyCents
    || expected.commissionCents !== snapshot.commissionCents) {
    throw new RangeError("La comisión del partner no coincide con el pedido.");
  }
  return expected.commissionCents;
}

/** Frozen total owed before incidents, in exact cents. */
export function orderTotalCents(order) {
  const gross = orderItems(order).reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
  if (!Number.isSafeInteger(gross)) throw new RangeError("Order total exceeds safe precision");
  return gross - agreedCommissionCents(order);
}

function incidentCentsOf(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function incidentQuantity(incident) {
  return Math.max(1, Math.round(numberOr(incident.quantity, 1)));
}

/** #560: closed «Sin cambio» — the desisted resolution never happened
 * (mirror of src/lib/orderMoney.ts incidentClosedNoChange). */
function incidentClosedNoChange(incident) {
  return (incident.events ?? []).some((event) => event?.kind === "closed_no_change");
}

/** One incident's sale adjustment (mirror of src/lib/orderMoney.ts). */
function incidentSaleAdjustmentCents(incident) {
  if (incidentClosedNoChange(incident)) return 0;
  const resolution = incident.resolution;
  if (!resolution || resolution.kind === "wait_restock") return 0;
  const quantity = incidentQuantity(incident);
  if (typeof resolution.saleAdjustmentUnitCents === "number") {
    if (resolution.kind === "refund") {
      return -incidentCentsOf(resolution.saleAdjustmentUnitCents) * quantity;
    }
    const replacement = incident.replacement;
    if (!replacement || !replacement.chargeDifference) return 0;
    return (replacement.unitPriceCents - incidentCentsOf(resolution.saleAdjustmentUnitCents)) * quantity;
  }
  if (resolution.kind === "refund") {
    return -incidentCentsOf(resolution.refundUnitPriceCents) * quantity;
  }
  const replacement = incident.replacement;
  if (!replacement || !replacement.chargeDifference) return 0;
  return (replacement.unitPriceCents - incidentCentsOf(incident.originalUnitPriceCents)) * quantity;
}

export function incidentsSaleAdjustmentCents(incidents) {
  return (incidents ?? []).reduce((sum, incident) => sum + incidentSaleAdjustmentCents(incident), 0);
}

export function incidentsRefundCommittedCents(incidents) {
  return (incidents ?? []).reduce((sum, incident) => {
    // #560: closed with no change — the desisted commitment never blocks credit.
    if (incidentClosedNoChange(incident)) return sum;
    const resolution = incident.resolution;
    if (!resolution) return sum;
    let committed = 0;
    if (typeof resolution.refundOwedCents === "number") {
      committed += Math.max(0, resolution.refundOwedCents);
    } else if (resolution.kind === "refund") {
      committed += incidentCentsOf(resolution.refundUnitPriceCents) * incidentQuantity(incident);
    }
    // #742: agreed-as-credit reserves the agree→confirm window.
    if (typeof resolution.creditPendingCents === "number"
      && !(incident.events ?? []).some((saved) => saved.kind === "confirmed")) {
      committed += Math.max(0, resolution.creditPendingCents);
    }
    return sum + committed;
  }, 0);
}

/** #168: the money truth of the ORDER DOCUMENT. */
export function docReceivedCents(order) {
  const acc = numberOr(order.paymentsReceivedCents, 0);
  if (order.inheritedDepositMaterialized === true) return acc;
  const deposit = Math.max(0, numberOr(order.deposit, 0));
  try {
    return acc + orderAmountCents(deposit);
  } catch {
    return acc;
  }
}

function effectiveTotalCents(order) {
  return Math.max(0, orderTotalCents(order) + incidentsSaleAdjustmentCents(incidentsWithEventLedger(order)));
}

/** This order's surplus still available to compensate sister orders. */
export function creditAvailableCents(order) {
  const surplus = docReceivedCents(order) - effectiveTotalCents(order);
  if (surplus <= 0) return 0;
  const consumedCents = Math.max(0, numberOr(order.creditConsumedCents, 0));
  return Math.max(0, surplus - consumedCents - incidentsRefundCommittedCents(incidentsWithEventLedger(order)));
}

/** What the customer still owes, net of credit applied and posventa. */
export function pendingCents(order) {
  return Math.max(0, effectiveTotalCents(order) - docReceivedCents(order) - Math.max(0, numberOr(order.creditAppliedCents, 0)));
}

/** Per-origin outstanding net (applications − releases) from a ledger. */
export function netByOrigin(ledger) {
  const net = new Map();
  for (const saved of ledger ?? []) {
    if (saved.kind !== "application" && saved.kind !== "release") continue;
    if (!Number.isSafeInteger(saved.amountCents)) continue;
    const sign = saved.kind === "application" ? 1 : -1;
    net.set(saved.fromOrderId, (net.get(saved.fromOrderId) ?? 0) + sign * saved.amountCents);
  }
  return net;
}
