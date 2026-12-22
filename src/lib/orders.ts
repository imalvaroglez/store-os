import { agreedCommissionCents, orderTotalCents } from "../../functions/src/creditMath.mjs";
import type { CancelDeliveryConfirmation, CancelDeliveryConfirmationLine, DeliveryReconciliation, DeliveryReconciliationLine, InstallmentFrequency, Order, OrderCommercialDateEdit, OrderCreditLedgerEntry, OrderDelivery, OrderDeliveryLine, OrderIncident, OrderIncidentEvent, OrderItem, OrderSaleExpense, OrderStatus, PaymentStatus, PriceTierDef } from "../types";
import { CURRENT_ORDER_SCHEMA_VERSION } from "../types";
import { incidentsRefundCommittedCents, incidentsSaleAdjustmentCents } from "./orderMoney";
import { formatMoney } from "./money";
import { docReceivedCents, orderAmountCents } from "./orderMoney";
import { LEGACY_TIER_IDS } from "./pricing";

const ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  "asked", "quoted", "confirmed", "preparing", "ready", "delivered", "cancelled",
]);

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function tierId(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return LEGACY_TIER_IDS[value] ?? value;
}

/** Returns the indexes of malformed persisted order lines without normalizing them. */
export function invalidOrderQuantityIndexes(order: { items?: unknown; productName?: unknown; productId?: unknown; quantity?: unknown }): number[] {
  if (Array.isArray(order.items) && order.items.length > 0) {
    return order.items.flatMap((raw, index) => {
      const quantity = raw && typeof raw === "object" ? (raw as Record<string, unknown>).quantity : undefined;
      return typeof quantity === "number" && Number.isSafeInteger(quantity) && quantity > 0 ? [] : [index];
    });
  }

  // Legacy single-product orders are migrated into items[] below this guard.
  // Validate their raw quantity first so migration cannot turn 0/empty/fractional
  // input into a seemingly valid one-piece order.
  const hasLegacyLine = (typeof order.productName === "string" && order.productName.trim().length > 0)
    || (typeof order.productId === "string" && order.productId.length > 0);
  if (!hasLegacyLine) return [];
  const quantity = order.quantity;
  return typeof quantity === "number" && Number.isSafeInteger(quantity) && quantity > 0 ? [] : [0];
}

export function isThirdPartyCollection(item: OrderItem) {
  return item.thirdPartyCollection === true && !item.productId && !item.convertedFromProductId
    && !item.variantId && !item.variantSizeId && item.cost == null;
}

export function validateThirdPartyCollections(previous: Order | undefined, next: Order) {
  const items = orderItems(next);
  const charges = items.filter(item => item.thirdPartyCollection);
  if (charges.some(item => !isThirdPartyCollection(item) || !item.lineId || item.unitPrice <= 0
    || items.filter(row => row.lineId === item.lineId).length !== 1)) {
    throw new Error("Revisa los cobros por cuenta de terceros del pedido.");
  }
  if (!previous || (!previous.paymentsReceivedCents && !previous.deposit && !previous.deliveries?.length
    && !previous.incidents?.length && !["delivered", "cancelled"].includes(previous.orderStatus))) return;
  const original = orderItems(previous).filter(item => item.thirdPartyCollection);
  if (original.length !== charges.length || original.some(item => !charges.some(row =>
    row.lineId === item.lineId && row.quantity === item.quantity && row.unitPrice === item.unitPrice
    && row.productName === item.productName))) {
    throw new Error("El pedido ya tiene movimientos. Conserva los cobros por cuenta de terceros originales.");
  }
}

/** One compatibility boundary for legacy one-product orders and early items[]. */
export function orderItems(order: Partial<Order> & Record<string, unknown>): OrderItem[] {
  if (Array.isArray(order.items) && order.items.length > 0) {
    return order.items.map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const quantity = Math.max(1, Math.round(finite(item.quantity, 1)));
      const unitPrice = Math.max(0, finite(item.unitPrice ?? item.price));
      const category = item.categorySnapshot as { id?: unknown; name?: unknown } | undefined;
      return {
        ...(item.thirdPartyCollection === true ? { thirdPartyCollection: true as const } : {}),
        ...(typeof item.lineId === "string" && item.lineId ? { lineId: item.lineId } : {}),
        ...(item.priceSource === "automatic" || item.priceSource === "manual" ? { priceSource: item.priceSource } : {}),
        ...(typeof category?.id === "string" && category.id && typeof category.name === "string" && category.name ? { categorySnapshot: { id: category.id, name: category.name } } : {}),
        ...(typeof item.productId === "string" && item.productId ? { productId: item.productId } : {}),
        ...(typeof item.convertedFromProductId === "string" && item.convertedFromProductId ? { convertedFromProductId: item.convertedFromProductId } : {}),
        // #124: the exact color survives every read model (snapshots keep
        // tickets/history readable even if the variety later changes).
        ...(typeof item.variantId === "string" && item.variantId ? { variantId: item.variantId } : {}),
        ...(typeof item.variantColor === "string" && item.variantColor ? { variantColor: item.variantColor } : {}),
        ...(typeof item.variantSku === "string" && item.variantSku ? { variantSku: item.variantSku } : {}),
        // #461: the exact color×size combination survives every read model,
        // exactly like the color fields above.
        ...(typeof item.variantSizeId === "string" && item.variantSizeId ? { variantSizeId: item.variantSizeId } : {}),
        ...(typeof item.variantSize === "string" && item.variantSize ? { variantSize: item.variantSize } : {}),
        ...(typeof item.variantSizeSku === "string" && item.variantSizeSku ? { variantSizeSku: item.variantSizeSku } : {}),
        productName: String(item.productName ?? item.name ?? "Producto").trim() || "Producto",
        quantity,
        ...(tierId(item.priceTier) ? { priceTier: tierId(item.priceTier) } : {}),
        unitPrice,
        subtotal: orderAmountCents(unitPrice, quantity) / 100,
        ...(typeof item.cost === "number" && Number.isFinite(item.cost) ? { cost: item.cost } : {}),
      };
    });
  }

  const name = typeof order.productName === "string" ? order.productName.trim() : "";
  if (!name && typeof order.productId !== "string") return [];
  const quantity = Math.max(1, Math.round(finite(order.quantity, 1)));
  const unitPrice = Math.max(0, finite(order.price));
  return [{
    ...(typeof order.productId === "string" && order.productId ? { productId: order.productId } : {}),
    productName: name || "Producto",
    quantity,
    ...(tierId(order.priceTier) ? { priceTier: tierId(order.priceTier) } : {}),
    unitPrice,
    subtotal: orderAmountCents(unitPrice, quantity) / 100,
    ...(typeof order.cost === "number" && Number.isFinite(order.cost) ? { cost: order.cost } : {}),
  }];
}

/**
 * #914: the exact line pairs whose SALE PRICE changes between the saved order
 * and the candidate — the inputs of each signed priceCorrections entry (the
 * editor's motive prompt and the saving transaction share this one source).
 * Lines match by their stable `lineId` (migrateOrder stamps a deterministic
 * one on legacy docs, so every comparable line carries one); a line without
 * identity never claims a change (unknown is not a correction).
 */
export function changedPriceLines(
  previous: Partial<Order> & Record<string, unknown> | undefined,
  next: Partial<Order> & Record<string, unknown>
): Array<{ before: OrderItem; after: OrderItem }> {
  if (!previous) return [];
  const saved = new Map(
    orderItems(previous).filter((line) => line.lineId).map((line) => [line.lineId as string, line])
  );
  const changes: Array<{ before: OrderItem; after: OrderItem }> = [];
  for (const item of orderItems(next)) {
    if (item.lineId == null) continue;
    const before = saved.get(item.lineId);
    if (before != null && before.unitPrice !== item.unitPrice) changes.push({ before, after: item });
  }
  return changes;
}

/**
 * #915: the exact line pairs whose ACQUISITION COST changes between the saved
 * order and the candidate — the inputs of each signed costCorrections entry
 * (the editor's motive prompt and the saving transaction share this one
 * source). Same line identity discipline as changedPriceLines: lines match by
 * their stable `lineId`; a line without identity never claims a change.
 */
export function changedCostLines(
  previous: Partial<Order> & Record<string, unknown> | undefined,
  next: Partial<Order> & Record<string, unknown>
): Array<{ before: OrderItem; after: OrderItem }> {
  if (!previous) return [];
  const saved = new Map(
    orderItems(previous).filter((line) => line.lineId).map((line) => [line.lineId as string, line])
  );
  const changes: Array<{ before: OrderItem; after: OrderItem }> = [];
  for (const item of orderItems(next)) {
    if (item.lineId == null) continue;
    const before = saved.get(item.lineId);
    if (before != null && (before.cost ?? 0) !== (item.cost ?? 0)) changes.push({ before, after: item });
  }
  return changes;
}

export type OrderTotals = {
  estimatedTotal: number;
  /** Real money received on THIS order (credit is never "received" here). */
  paid: number;
  /** #189: what the clienta still owes, NET of saldo a favor applied to this order. */
  balance: number;
  /** #189: saldo a favor applied to this order from sister orders, pesos. */
  appliedCredit: number;
  /** #189: unconsumed surplus this order still holds for the clienta, pesos. */
  availableCredit: number;
  pieces: number;
};

/** Safe cents read of an optional credit accumulator (corrupt → 0, never NaN). */
export function creditFieldCents(order: Partial<Order> & Record<string, unknown>, field: "creditAppliedCents" | "creditConsumedCents"): number {
  const value = order[field];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function orderDebtCents(order: Partial<Order> & Record<string, unknown>): number {
  return orderTotalCents(order);
}

/** Totals always use the frozen line snapshots, never the current catalog. */
export function orderTotals(order: Partial<Order> & Record<string, unknown>): OrderTotals {
  const items = orderItems(order);
  const totalCents = items.reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
  if (!Number.isSafeInteger(totalCents)) throw new RangeError("Order total exceeds safe precision");
  const estimatedTotal = totalCents / 100;
  const pieces = items.reduce((sum, item) => sum + item.quantity, 0);
  const paidCents = typeof order.paymentsReceivedCents === "number"
    ? docReceivedCents(order) : orderAmountCents(Math.max(0, finite(order.deposit)));
  const paid = paidCents / 100;
  // #189: `balance` is NET of the credit applied to this order (the PO read:
  // "Pendiente por pagar"); `paid` stays real money so sales/cobros months
  // never move. `availableCredit` subtracts what sister orders consumed.
  // #203: incidents adjust the EFFECTIVE total (upgrades charged, refunds
  // taken out at historical price) and pending refunds block credit.
  const appliedCents = creditFieldCents(order, "creditAppliedCents");
  const adjustmentCents = incidentsSaleAdjustmentCents(order.incidents);
  const effectiveCents = Math.max(0, (order.partner === undefined ? totalCents : orderDebtCents(order)) + adjustmentCents);
  const surplusCents = Math.max(0, paidCents - effectiveCents);
  const availableCents = Math.max(0, surplusCents - creditFieldCents(order, "creditConsumedCents") - incidentsRefundCommittedCents(order.incidents));
  return {
    estimatedTotal,
    paid,
    balance: Math.max(0, effectiveCents - paidCents - appliedCents) / 100,
    appliedCredit: appliedCents / 100,
    availableCredit: availableCents / 100,
    pieces,
  };
}

/**
 * #362: the shared core of the one-tap legacy collect (Home + order card).
 * The deposit rises by the NET pending amount — saldo a favor applied from a
 * sister order is the clienta's money already received there (#189), and an
 * incident-adjusted total (#203) is what she really owes. Never the gross
 * historical total: collecting it would destroy the clienta's credit.
 */
export function legacyCollectDeposit(order: Partial<Order> & Record<string, unknown>): number {
  const current = typeof order.deposit === "number" && Number.isFinite(order.deposit) && order.deposit > 0
    ? order.deposit
    : 0;
  return current + orderTotals(order).balance;
}

export function paymentStatusForOrder(order: Partial<Order> & Record<string, unknown>): PaymentStatus {
  // #189/#203 coherence: the badge, the card and the editor must agree on
  // "quedan deberes de cobro". A saldo a favor that covers the remainder, or a
  // posventa refund that settles the sale, leave the canonical balance at
  // zero — the order IS settled for collection purposes, even though less
  // real money moved than the original total. Real-money progress stays
  // visible through the Cobros sheet and the accumulators.
  const { balance, paid } = orderTotals(order);
  // A $0 sale owes nothing: it is paid by definition.
  if (balance <= 0) return "paid";
  return paid > 0 ? "partial" : "unpaid";
}

export function orderReference(id: string): string {
  return id.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toUpperCase() || id.slice(-6).toUpperCase();
}

/** #772: fallback folio prefix when the store has no skuPrefix set. */
export const DEFAULT_ORDER_FOLIO_PREFIX = "SO";

/** #772: UPPERCASE A-Z0-9, 1–8 chars, no accents — same shape the SKU prefix
 * normalizer produces, kept local so orders.ts stays dependency-free. */
export function normalizeOrderFolioPrefix(raw: string | undefined): string {
  return (raw ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 8);
}

export type OrderFolioSource = Pick<Order, "id"> & Partial<Pick<Order, "folioPrefix" | "folioSeq">>;

/**
 * #772: the ONE canonical folio the operator reads. New orders carry a
 * store-scoped sequential folio (`PREFIX-000001`); legacy orders keep the
 * derived reference suffix — same function, so every screen coincides.
 * The document id remains the only navigation identity.
 */
export function orderFolioLabel(order: OrderFolioSource): string {
  const prefix = typeof order.folioPrefix === "string" ? order.folioPrefix : "";
  if (prefix && typeof order.folioSeq === "number" && Number.isSafeInteger(order.folioSeq) && order.folioSeq > 0) {
    return `${prefix}-${String(order.folioSeq).padStart(6, "0")}`;
  }
  return orderReference(order.id);
}

/** #772: folio for an id-only reference when the order collection is in
 * scope; falls back to the derived suffix (never blocks a read). */
export function orderFolioLabelById(orders: readonly Order[] | undefined, id: string): string {
  const found = orders?.find((order) => order.id === id);
  return found ? orderFolioLabel(found) : orderReference(id);
}

export function orderStatusIsOpen(status: OrderStatus | undefined): boolean {
  return status === "asked" || status === "quoted" || status === "confirmed" || status === "preparing" || status === "ready";
}

export type OrderBucket = "pending" | "active" | "completed" | "cancelled" | "other";

export function orderBucket(order: Partial<Order> & Record<string, unknown>): OrderBucket {
  // #524: a converted order's pieces live at a point of sale — its money
  // story continues in cortes/cobros there. It is HISTORY here: it must not
  // count toward "Falta cobrar" or active buckets anywhere (Home, Pedidos,
  // clienta cards) — one truth for the whole app.
  if (order.convertedToPointId) return "other";
  const status = effectiveOrderStatus(order);
  if (status === "cancelled") return "cancelled";
  if (status === "asked" || status === "quoted") return "pending";
  if (status === "delivered") return orderTotals(order).balance > 0 ? "active" : "completed";
  if (status === "confirmed" || status === "preparing" || status === "ready") return "active";
  return "other";
}

/** One predicate for "Falta cobrar": every unresolved sale (pending or active)
 * counts, so Home and the customer card can never disagree. #524: an order
 * converted into a point's first surtido left the money story on the POINT
 * (cortes/cobros), so it must leave this list even while still "confirmed". */
export function orderCountsTowardToPay(order: Partial<Order> & Record<string, unknown>): boolean {
  if (order.convertedToPointId) return false;
  const bucket = orderBucket(order);
  return (bucket === "pending" && !order.partner) || bucket === "active";
}

function migratedStatus(raw: unknown): OrderStatus {
  if (typeof raw === "string" && ORDER_STATUSES.has(raw as OrderStatus)) return raw as OrderStatus;
  if (raw === "to_buy" || raw === "bought") return "preparing";
  if (raw === "arrived") return "ready";
  if (raw === "paid") return "delivered";
  return "asked";
}

const FREQUENCIES: ReadonlySet<string> = new Set(["weekly", "biweekly", "monthly"]);

/**
 * #165: pass the installment agreement through migration VERBATIM when it is
 * well-formed; drop it when corrupt (never invent or repair money agreements).
 */
function migratedInstallments(raw: unknown): Order["installments"] {
  if (!raw || typeof raw !== "object") return undefined;
  const plan = raw as Record<string, unknown>;
  const count = plan.count;
  const frequency = plan.frequency;
  const firstDueDate = plan.firstDueDate;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return undefined;
  if (typeof frequency !== "string" || !FREQUENCIES.has(frequency)) return undefined;
  if (typeof firstDueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(firstDueDate)) return undefined;
  return {
    count,
    frequency: frequency as InstallmentFrequency,
    firstDueDate,
    ...(typeof plan.agreedAt === "string" ? { agreedAt: plan.agreedAt } : {}),
    ...(typeof plan.agreedBy === "string" ? { agreedBy: plan.agreedBy } : {}),
  };
}

function migratedInstallmentHistory(raw: unknown): Order["installmentsHistory"] {
  if (!Array.isArray(raw)) return undefined;
  const history = raw
    .map((entry) => {
      const plan = migratedInstallments(entry);
      const replacedAt = (entry as Record<string, unknown> | null)?.replacedAt;
      return plan && typeof replacedAt === "string" ? { ...plan, replacedAt } : null;
    })
    .filter((entry): entry is NonNullable<Order["installmentsHistory"]>[number] => entry != null);
  return history.length > 0 ? history : undefined;
}

export function effectiveOrderStatus(order: Partial<Order> & Record<string, unknown>): OrderStatus {
  return migratedStatus(order.orderStatus ?? order.status);
}

/** Idempotent legacy order migration. The returned object contains no flat fields. */
/** #189: a persisted ledger entry is carried verbatim only when well-formed. */
function isWellFormedCreditEntry(entry: unknown): entry is OrderCreditLedgerEntry {
  const e = entry as Record<string, unknown>;
  return typeof e?.id === "string" && !!e.id
    && (e.kind === "application" || e.kind === "release")
    && typeof e.fromOrderId === "string" && !!e.fromOrderId
    && typeof e.amountCents === "number" && Number.isSafeInteger(e.amountCents) && e.amountCents > 0
    && typeof e.at === "string" && typeof e.by === "string";
}

/** #184: a direct sale charge is carried verbatim only when well-formed. */
function isWellFormedSaleExpense(entry: unknown): entry is OrderSaleExpense {
  const charge = entry as Record<string, unknown>;
  return typeof charge?.id === "string" && !!charge.id
    && typeof charge.amountCents === "number" && Number.isSafeInteger(charge.amountCents) && charge.amountCents > 0
    && typeof charge.expenseId === "string" && !!charge.expenseId
    && typeof charge.at === "string" && typeof charge.by === "string";
}

// #773 — commercial date (audited edit of the order's declared local date).

/** A real local calendar date in the store's convention: YYYY-MM-DD that
 * round-trips through Date (rejects 2026-02-31, 2026-13-01, garbage). */
export function isValidCommercialDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (y < 2020 || y > 2035) return false; // same horizon as deliveries (#333).
  const utc = new Date(Date.UTC(y, m - 1, d));
  return utc.getUTCFullYear() === y && utc.getUTCMonth() === m - 1 && utc.getUTCDate() === d;
}

/** A ledger entry is carried verbatim only when well-formed (the migration
 * never repairs or invents audit evidence). */
function isWellFormedCommercialDateEdit(entry: unknown): entry is OrderCommercialDateEdit {
  const edit = entry as Partial<OrderCommercialDateEdit> & Record<string, unknown>;
  return (edit.from === null || isValidCommercialDate(edit.from))
    && isValidCommercialDate(edit.to)
    && typeof edit.reason === "string" && !!edit.reason.trim()
    && typeof edit.by === "string" && !!edit.by
    && typeof edit.at === "string" && !!edit.at;
}

export type CommercialDateEditInput = {
  /** New commercial date (YYYY-MM-DD, required — clearing is not an edit). */
  to: string;
  /** Mandatory operator motive, preserved verbatim in the ledger. */
  reason: string;
  by: string;
  at?: string;
};

/** #773: apply ONE audited commercial-date edit. Pure: validates the input
 * (real calendar date, different from the current value, non-empty motive)
 * and returns the order with the new date and exactly one appended ledger
 * entry (`from` = previous value or null when previously absent). Throws
 * `Error` on any invalid input — the caller surfaces it, never a silent no-op. */
export function applyCommercialDateEdit(order: Order, input: CommercialDateEditInput): Order {
  const reason = input.reason.trim();
  if (!isValidCommercialDate(input.to)) throw new Error("La fecha comercial debe ser una fecha válida YYYY-MM-DD.");
  if (reason.length < 3) throw new Error("El motivo de la corrección es obligatorio.");
  const from = order.commercialDate ?? null;
  if (input.to === from) throw new Error("La fecha comercial es igual a la registrada.");
  const entry: OrderCommercialDateEdit = {
    from,
    to: input.to,
    reason,
    by: input.by,
    at: input.at ?? new Date().toISOString(),
  };
  return {
    ...order,
    commercialDate: input.to,
    commercialDateEdits: [...(order.commercialDateEdits ?? []), entry],
  };
}

/** #203: an incident is carried verbatim only when well-formed. */
function isWellFormedIncident(entry: unknown): entry is OrderIncident {
  const incident = entry as Record<string, unknown>;
  return typeof incident?.id === "string" && !!incident.id
    && typeof incident.productName === "string" && !!incident.productName
    && typeof incident.quantity === "number" && Number.isSafeInteger(incident.quantity) && incident.quantity > 0
    && typeof incident.reason === "string" && !!incident.reason
    && typeof incident.originalUnitPriceCents === "number" && Number.isSafeInteger(incident.originalUnitPriceCents)
    && Array.isArray(incident.events);
}

/** #333: a well-formed delivery event — the migration carries the ledger
 * verbatim only when every entry is intact (append-only evidence, like
 * incidents); anything else means the doc predates the ledger. */
function isWellFormedDelivery(entry: unknown): entry is OrderDelivery {
  const delivery = entry as Partial<OrderDelivery> & Record<string, unknown>;
  return typeof delivery.id === "string" && !!delivery.id
    && typeof delivery.orderId === "string" && typeof delivery.storeId === "string"
    && typeof delivery.deliveredAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(delivery.deliveredAt)
    && typeof delivery.recordedAt === "string" && typeof delivery.by === "string"
    && Array.isArray(delivery.lines)
    && delivery.lines.every((line) => {
      const candidate = line as Partial<OrderDeliveryLine>;
      return typeof candidate.productId === "string" && !!candidate.productId
        && Number.isInteger(candidate.quantity) && (candidate.quantity as number) > 0;
    });
}

/** #886: a well-formed cancellation delivery confirmation — carried verbatim
 * only when intact (append-only evidence, like the deliveries above). */
function isWellFormedCancelDeliveryConfirmation(entry: unknown): entry is CancelDeliveryConfirmation {
  const record = entry as Partial<CancelDeliveryConfirmation> & Record<string, unknown>;
  return typeof record.id === "string" && !!record.id
    && typeof record.at === "string" && !!record.at
    && typeof record.by === "string" && !!record.by
    && typeof record.discrepancyAcknowledged === "boolean"
    && Array.isArray(record.lines)
    && record.lines.every((line) => {
      const candidate = line as Partial<CancelDeliveryConfirmationLine>;
      return typeof candidate.productId === "string" && !!candidate.productId
        && Number.isInteger(candidate.confirmed) && (candidate.confirmed as number) >= 0
        && Number.isInteger(candidate.recorded) && (candidate.recorded as number) >= 0
        && Number.isInteger(candidate.pending) && (candidate.pending as number) >= 0;
    });
}

/** #886 inc.2: a well-formed delivery reconciliation — carried verbatim only
 * when intact (append-only evidence, owned by the trusted callable). */
function isWellFormedDeliveryReconciliation(entry: unknown): entry is DeliveryReconciliation {
  const record = entry as Partial<DeliveryReconciliation> & Record<string, unknown>;
  return typeof record.id === "string" && !!record.id
    && typeof record.confirmationId === "string" && !!record.confirmationId
    && typeof record.at === "string" && !!record.at
    && typeof record.by === "string" && !!record.by
    && typeof record.note === "string" && !!record.note
    && typeof record.amountCents === "number" && Number.isSafeInteger(record.amountCents)
    && Array.isArray(record.lines) && record.lines.length > 0
    && record.lines.every((line) => {
      const candidate = line as Partial<DeliveryReconciliationLine>;
      return typeof candidate.productId === "string" && !!candidate.productId
        && Number.isInteger(candidate.confirmed) && (candidate.confirmed as number) >= 0
        && Number.isInteger(candidate.recorded) && (candidate.recorded as number) >= 0
        && Number.isInteger(candidate.pending) && (candidate.pending as number) >= 0;
    });
}

export function migrateOrder(rawOrder: unknown, now = new Date().toISOString()): Order {
  const raw = (rawOrder ?? {}) as Partial<Order> & Record<string, unknown>;
  const id = String(raw.id ?? "");
  const rawIncidents = Array.isArray(raw.incidents) ? raw.incidents : [];
  const incidentsById = new Map<string, OrderIncidentEvent[]>();
  if (Array.isArray(raw.incidentEvents)) {
    for (const record of raw.incidentEvents as Array<{ incidentId?: unknown; event?: unknown }>) {
      if (typeof record?.incidentId !== "string" || !record.event || typeof record.event !== "object") continue;
      const events = incidentsById.get(record.incidentId) ?? [];
      events.push(record.event as OrderIncidentEvent);
      incidentsById.set(record.incidentId, events);
    }
  }
  const incidentsWithEvents = rawIncidents.map((value) => {
    const incident = value as OrderIncident;
    return {
      ...incident,
      events: Array.isArray(raw.incidentEvents)
        ? incidentsById.get(incident.id) ?? []
        : Array.isArray(incident.events) ? incident.events : [],
    };
  });
  // Stable line identity for grouping/allocations: keep an existing lineId, else
  // derive deterministically from order id + position (fixed on first migration).
  const items = orderItems(raw).map((item, index) => ({
    ...item,
    lineId: item.lineId ?? `${id}_L${index}`,
  }));
  const orderStatus = migratedStatus(raw.orderStatus ?? raw.status);
  const itemsTotal = items.reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0) / 100;
  if (raw.partner !== undefined) agreedCommissionCents(raw);
  const base = {
    id,
    ...(raw.partner !== undefined ? { partner: raw.partner as Order["partner"] } : {}),
    ...(typeof raw.revision === "number" ? { revision: raw.revision } : {}),
    ...(typeof raw.lastMutationId === "string" ? { lastMutationId: raw.lastMutationId } : {}),
    storeId: String(raw.storeId ?? ""),
    customerId: String(raw.customerId ?? ""),
    ...(typeof raw.customerName === "string" && raw.customerName ? { customerName: raw.customerName } : {}),
    // #524: the point-of-sale conversion link is order evidence — losing it
    // on migration resurrected converted orders as collectible after reload.
    ...(typeof raw.convertedToPointId === "string" && raw.convertedToPointId ? { convertedToPointId: raw.convertedToPointId } : {}),
    // #772: the folio identity is stamped once at creation — carried
    // verbatim when well-formed, never repaired or invented here.
    ...(typeof raw.folioPrefix === "string" && raw.folioPrefix ? { folioPrefix: raw.folioPrefix } : {}),
    ...(typeof raw.folioSeq === "number" && Number.isSafeInteger(raw.folioSeq) && raw.folioSeq > 0 ? { folioSeq: raw.folioSeq } : {}),
    items,
    // v1 advanced to status='paid' without ever raising deposit; a migrated
    // collected sale must not show a phantom balance ("Falta cobrar").
    deposit: raw.partner === undefined && (raw.orderStatus ?? raw.status) === "paid"
      ? Math.max(0, finite(raw.deposit), itemsTotal)
      : Math.max(0, finite(raw.deposit)),
    orderStatus,
    paymentStatus: "unpaid" as PaymentStatus,
    ...(typeof raw.promisedDate === "string" && raw.promisedDate ? { promisedDate: raw.promisedDate } : {}),
    ...(typeof raw.notes === "string" && raw.notes ? { notes: raw.notes } : {}),
    ...(migratedInstallments(raw.installments) ? { installments: migratedInstallments(raw.installments) } : {}),
    ...(raw.reservationRelease ? { reservationRelease: raw.reservationRelease as Order["reservationRelease"] } : {}),
    ...(typeof raw.installmentsReservedAt === "string" && raw.installmentsReservedAt
      ? { installmentsReservedAt: raw.installmentsReservedAt }
      : {}),
    ...(migratedInstallmentHistory(raw.installmentsHistory) ? { installmentsHistory: migratedInstallmentHistory(raw.installmentsHistory) } : {}),
    // #168 doc-level money truth: passed verbatim when well-formed, dropped
    // when corrupt — money fields are never repaired or invented here.
    ...(typeof raw.paymentsReceivedCents === "number" && Number.isFinite(raw.paymentsReceivedCents)
      ? { paymentsReceivedCents: raw.paymentsReceivedCents }
      : {}),
    ...(typeof raw.paymentsRevision === "number" && Number.isSafeInteger(raw.paymentsRevision) && raw.paymentsRevision >= 0
      ? { paymentsRevision: raw.paymentsRevision } : {}),
    ...(typeof raw.lastPaymentId === "string" ? { lastPaymentId: raw.lastPaymentId } : {}),
    ...(raw.inheritedDepositMaterialized === true ? { inheritedDepositMaterialized: true } : {}),
    // #189 credit accumulators + evidence: same verbatim-when-well-formed
    // discipline as the #168 money fields — never repaired, never invented.
    ...(typeof raw.creditAppliedCents === "number" && Number.isSafeInteger(raw.creditAppliedCents) && raw.creditAppliedCents >= 0
      ? { creditAppliedCents: raw.creditAppliedCents } : {}),
    ...(typeof raw.creditConsumedCents === "number" && Number.isSafeInteger(raw.creditConsumedCents) && raw.creditConsumedCents >= 0
      ? { creditConsumedCents: raw.creditConsumedCents } : {}),
    ...(Array.isArray(raw.creditLedger) && raw.creditLedger.length > 0
      ? { creditLedger: raw.creditLedger.filter(isWellFormedCreditEntry) } : {}),
    // #203: incidents are append-only evidence on the order — carried
    // verbatim when the array is well-formed, never rebuilt or dropped.
    ...(incidentsWithEvents.length > 0
      ? { incidents: incidentsWithEvents.filter(isWellFormedIncident) } : {}),
    ...(Array.isArray(raw.incidentEvents)
      ? { incidentEvents: raw.incidentEvents as Order["incidentEvents"] } : {}),
    // #333: the delivery ledger and the saldo-gate authorization are
    // evidence — carried verbatim, never rebuilt or dropped (UX review P1:
    // a legacy paymentStatus used to erase them on every cloud load).
    ...(Array.isArray(raw.deliveries) && raw.deliveries.some(isWellFormedDelivery)
      ? { deliveries: raw.deliveries.filter(isWellFormedDelivery) } : {}),
    // #886: the cancellation delivery confirmations are evidence — carried
    // verbatim when well-formed, never rebuilt or dropped.
    ...(Array.isArray(raw.cancelDeliveryConfirmations)
      && raw.cancelDeliveryConfirmations.some(isWellFormedCancelDeliveryConfirmation)
      ? { cancelDeliveryConfirmations: raw.cancelDeliveryConfirmations.filter(isWellFormedCancelDeliveryConfirmation) } : {}),
    // #886 inc.2: the authorized reconciliations and their Admin-owned
    // money accumulator are evidence — carried verbatim when well-formed,
    // never rebuilt or dropped (the trusted callable is the only writer).
    ...(Array.isArray(raw.deliveryReconciliations)
      && raw.deliveryReconciliations.some(isWellFormedDeliveryReconciliation)
      ? { deliveryReconciliations: raw.deliveryReconciliations.filter(isWellFormedDeliveryReconciliation) } : {}),
    ...(typeof raw.deliveryReconciliationAdjustmentCents === "number"
      && Number.isSafeInteger(raw.deliveryReconciliationAdjustmentCents)
      ? { deliveryReconciliationAdjustmentCents: raw.deliveryReconciliationAdjustmentCents } : {}),
    ...(typeof raw.deliveredWithBalanceCents === "number" ? { deliveredWithBalanceCents: raw.deliveredWithBalanceCents } : {}),
    ...(typeof raw.deliveredWithBalanceConfirmedAt === "string" ? { deliveredWithBalanceConfirmedAt: raw.deliveredWithBalanceConfirmedAt } : {}),
    ...(typeof raw.deliveredWithBalanceConfirmedBy === "string" ? { deliveredWithBalanceConfirmedBy: raw.deliveredWithBalanceConfirmedBy } : {}),
    // #184: direct sale-side charges are append-only evidence on the order —
    // carried verbatim, never rebuilt or dropped.
    ...(Array.isArray(raw.saleExpenses) && raw.saleExpenses.length > 0
      ? { saleExpenses: raw.saleExpenses.filter(isWellFormedSaleExpense) } : {}),
    // #914: the signed price-corrections trail is append-only evidence —
    // carried verbatim, never rebuilt or dropped.
    ...(Array.isArray(raw.priceCorrections) && raw.priceCorrections.length > 0
      ? { priceCorrections: raw.priceCorrections as Order["priceCorrections"] } : {}),
    // #915: the signed cost-corrections trail is append-only evidence —
    // carried verbatim, never rebuilt or dropped.
    ...(Array.isArray(raw.costCorrections) && raw.costCorrections.length > 0
      ? { costCorrections: raw.costCorrections as Order["costCorrections"] } : {}),
    // #773: the declared commercial date and its audit trail are evidence —
    // carried verbatim when well-formed, never repaired or invented.
    ...(isValidCommercialDate(raw.commercialDate) ? { commercialDate: raw.commercialDate } : {}),
    ...(Array.isArray(raw.commercialDateEdits) && raw.commercialDateEdits.some(isWellFormedCommercialDateEdit)
      ? { commercialDateEdits: raw.commercialDateEdits.filter(isWellFormedCommercialDateEdit) } : {}),
    schemaVersion: CURRENT_ORDER_SCHEMA_VERSION,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  } satisfies Omit<Order, "paymentStatus"> & { paymentStatus: PaymentStatus };
  const paymentStatus = paymentStatusForOrder(base);
  return { ...base, paymentStatus };
}

export function isMigratedOrder(raw: unknown): raw is Order {
  const order = raw as Partial<Order> & Record<string, unknown>;
  if (order.schemaVersion !== CURRENT_ORDER_SCHEMA_VERSION || !Array.isArray(order.items)) return false;
  if (!ORDER_STATUSES.has(order.orderStatus as OrderStatus)) return false;
  if (order.paymentStatus !== paymentStatusForOrder(order)) return false;
  if (order.items.some((rawItem) => {
    const item = rawItem as Partial<OrderItem>;
    if (typeof item.lineId !== "string" || !item.lineId) return true;
    const quantity = item.quantity;
    const unitPrice = item.unitPrice;
    if (typeof item.productName !== "string" || typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0) return true;
    if (typeof unitPrice !== "number" || !Number.isFinite(unitPrice) || unitPrice < 0) return true;
    return item.subtotal !== quantity * unitPrice && item.subtotal !== orderAmountCents(unitPrice, quantity) / 100;
  })) return false;
  return !("productId" in order || "productName" in order || "quantity" in order || "price" in order || "status" in order);
}

export function migrateOrders(orders: Order[], now = new Date().toISOString()): Order[] {
  return orders.map((order) => (isMigratedOrder(order) ? order : migrateOrder(order, now)));
}

export function tierWarning(item: Pick<OrderItem, "quantity" | "subtotal">, tier: PriceTierDef): string | null {
  if (tier.minPieces != null && item.quantity < tier.minPieces) {
    return `${tier.label} normalmente aplica desde ${tier.minPieces} piezas.`;
  }
  if (tier.minAmount != null && item.subtotal < tier.minAmount) {
    return `${tier.label} normalmente aplica desde ${formatMoney(tier.minAmount)}.`;
  }
  return null;
}
