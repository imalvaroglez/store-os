import { partnerPercentText } from "./partner";
import { agreedCommissionCents } from "../../functions/src/creditMath.mjs";
import { pointCutEvidence } from "./pointCutEvidence";
import type { LooseExpense, Order, OrderPayment, OrderPaymentMethod, PointOperation, PurchasePaymentMethod } from "../types";
import { orderAmountCents } from "./orderMoney";
import { moneyToCents } from "./money";
import { effectiveOrderStatus, orderFolioLabel, isThirdPartyCollection, orderItems } from "./orders";
import { LOOSE_EXPENSE_CATEGORY_LABEL } from "../types";
import { incidentSaleAdjustmentCents } from "./orderMoney";
import { stockDimensionKey } from "./inventory";
import { deliveryValuationItem } from "./deliveries";
import { effectiveTicketMethod } from "./financialMethodQueue";
import { orderSettlement, type SettlementCloseEvidence } from "./orderSettlement";

// #129 — etapa lista: vista previa de cierre mensual (SOLO LECTURA).
// Una sola fuente de cálculo, por mes calendario de CDMX, en centavos:
// - Ventas y costo histórico se reconocen por ENTREGAS verificables (#333:
//   cada evento con su fecha efectiva y sus piezas por línea). Ni la fecha de
//   captura, ni la promesa, ni el cobro, ni la última edición producen venta.
// - Cobros en su FECHA REAL (el registro por id y fecha; uno heredado sin
//   fecha queda «Fecha por confirmar», fuera del total mensual).
// - Gastos reconocidos UNA sola vez por su fecha; las asignaciones a pedidos
//   o compras son reparto del mismo importe, nunca un segundo gasto.
// El resultado por periodo es la entrada de la propuesta de reparto (#128).

export type CloseMonth = { year: number; month: number };

type CutField = "soldCostCents" | "writeOffCostCents" | "grossSaleCents" | "commissionCents";
// Stored derived totals whose contradiction with verified bases is itself a gap.
type CutContradiction = "netCents" | "resultCents";

export type MonthlyCloseCoverage = {
  /** Entregados legados sin evidencia de fecha: NO entran a las ventas. */
  deliveredWithoutDate: Array<{ orderId: string; reference: string }>;
  /** Líneas vendidas sin costo conocido: la venta cuenta, el costo no se inventa. */
  linesWithoutCost: Array<{ unclassified?: boolean; lineId?: string; orderId: string; reference: string; productName: string; quantity: number }>;
  thirdPartyCollections?: Array<{ orderId: string; lineId: string; reference: string; productName: string; amountCents: number }>;
  customerPaidShipping?: Array<{ excludedFromSales?: boolean; orderId: string; lineId: string; reference: string; productName: string; amountCents: number }>;
  /** Cobros sin fecha verificable («Fecha por confirmar»), fuera del total. */
  unconfirmedCollections: Array<{ orderId: string; reference: string; paymentId: string; amountCents: number; convertedOrder?: boolean }>;
  /** #129 r2: delivered pieces whose line left the order (evidence kept) and
   *  data too corrupt to interpret — BOTH visible, never silent. */
  deliveredWithoutLine: Array<{ orderId: string; reference: string; quantity: number }>;
  unreadableData: Array<{ shippingChargeCents?: number; unresolvedLegacyCents?: number; orderId: string; reference: string; reason: string }>;
  /** Expenses with an invalid stored date stay outside the period and block
   *  authorization until their source record can be reviewed. */
  unreadableExpenses: Array<{ expenseId: string; reason: string }>;
  /** Keep the cut identity for the authorization gate and the review queue. */
  pointCortesWithoutCost: Array<{
    corteId: string; pointId?: string; pointName?: string; pendingUnits: number;
    field?: CutField | CutContradiction;
    /** A zero count on these exceptions carries no piece estimate. */
    issue?: "effectiveDate" | "pendingUnits" | "amount";
  }>;
  /** Closed-period cut corrections awaiting one explicit booking in an open month. */
  pendingPointAdjustments: Array<{ correctionId: string; sourcePeriod: string; pointId: string }>;
  /** #630: lines that adopted the catalog cost as a TRANSITION base — the
   * merchandise was registered before the historical-cost policy existed and
   * no capture is ever coming. Informational (visible procedence), never a
   * pending: the PO-approved exception to #457 rule 4. */
  linesWithInheritedCost: Array<{ orderId: string; reference: string; productName: string; quantity: number; unitCost: number; productId?: string; variantId?: string }>;
  /** #655: purchase tickets without a payment method — an outlay whose
   * classification is still pending; informational for the close (the debt is
   * real regardless of method), never a figure invented as cash or zero. */
  purchaseTicketsWithoutMethod: Array<{ purchaseId: string; ticketId: string; label: string; amount: number }>;
  /** #968 (PO 27-dic): true = las cinco cifras son aritmética segura y
   *  concilian al centavo con la fuente (cómputo confiable). Los vacíos de
   *  evidencia siguen visibles arriba y FUERA de los totales; nunca bloquean
   *  el cierre. Un fallo técnico de lectura se gating en closeStatus. */
  complete: boolean;
};

/** #456: one traceable money row — the drilldown's unit. Signed semantics:
 * sales/collections positive, costs/expenses negative, so `sum(details) ==
 * ±figure` reconciles to the exact cent. */
export type CloseContribution = {
  /** Effective date, or YYYY-MM for a documented historical adjustment. */
  date: string;
  kind: "sale" | "cost" | "expense" | "collection";
  reference: string;
  orderId?: string;
  /** Ordinary live cuts carry both keys independently of the display reference. */
  pointId?: string;
  corteId?: string;
  /** Exact source identity for a collection; not displayed in the close UI. */
  sourceId?: string;
  /** Per-source medium so compensating changes still invalidate a cotejo. */
  collectionMethod?: "cash" | "transfer" | "unknown";
  /** #456 r2: the human behind the row (orders carry a clienta; gastos no). */
  customerName?: string;
  /** Product/concept legible (venta/costo/gasto) o método del cobro. */
  concept: string;
  productName?: string;
  amountCents: number;
  evidence: "verified" | "pending" | "inherited";
  /** #980: origin identity of a loose expense — drilldown to the exact record. */
  expenseId?: string;
  /** #980: canonical folio shown SECONDARY when the concept leads the row. */
  folio?: string;
  /** #980: the origin document's date when recognition differs (#456 r3). */
  sourceDate?: string;
  /** #980: commercial deductions vs cash outlays — presentation split only,
   * the signed sum never changes. */
  expenseClass?: "commission" | "writeOff" | "operating";
  /** #980: the category label the sealed era hashed as `concept` — lets
   * snapshotFingerprint reproduce the pre-#980 row byte-for-byte while the
   * display concept leads with the human description. */
  expenseCategoryLabel?: string;
};

/** The row concept of an order the settlement evidence proves completely paid. */
export const SETTLED_SALE_CONCEPT = "Pedido completamente liquidado";

export type CollectionGroupKey = "anticipos_del_mes" | "liquidaciones_del_mes" | "pagos_de_ventas_previas" | "sin_clasificar" | "reembolsos_posventa" | "cobros_de_puntos";

export const COLLECTION_GROUP_LABELS: Record<CollectionGroupKey, string> = {
  anticipos_del_mes: "Anticipos del mes",
  liquidaciones_del_mes: "Liquidaciones del mes",
  pagos_de_ventas_previas: "Pagos de ventas previas",
  sin_clasificar: "Origen pendiente de clasificar",
  reembolsos_posventa: "Reembolso de posventa (salida)",
  cobros_de_puntos: "Cobros de puntos físicos",
};

export type CollectionGroup = { group: CollectionGroupKey; label: string; totalCents: number; count: number };

export type CloseDetails = {
  sales: CloseContribution[];
  costs: CloseContribution[];
  expenses: CloseContribution[];
  collections: CloseContribution[];
  /** Money that STAYS OUT of every monthly total, with its explicit cause. */
  excludedCollections: Array<{ reference: string; orderId: string; sourceId?: string; amountCents: number; cause: string }>;
};

export type MonthlyClose = {
  month: CloseMonth;
  monthLabel: string;
  settlement?: {
    advanceCents: number; receivablesCents: number; refundExposureCents: number;
    equipmentCents: number; packagingPurchasesCents: number; pendingExpensesCents: number;
    reconciliationNotes?: Array<{ reference: string; reason: string }>;
  };
  salesCents: number;
  /** #455 r3 (UX): the NET effect of confirmed posventa adjustments this
   * month (refunds/replacements deltas) — the number the dashboard surfaces
   * so net sales never look unexplained against the operadora's notebook. */
  posventaAdjustmentCents: number;
  costCents: number;
  grossMarginCents: number;
  expensesCents: number;
  operatingResultCents: number;
  collectionsCents: number;
  coverage: MonthlyCloseCoverage;
  /** #456: traceable rows per figure (same loops as the totals — no second
   * source of truth; sums reconcile exactly). */
  details: CloseDetails;
  /** Collections grouped by origin — groups reconcile to collectionsCents. */
  collectionGroups: CollectionGroup[];
  /** True when pieces were sold with UNKNOWN cost: the operating result is a
   * partial estimate, never presented as final. */
  costCoverage: { partialByMissingCost: boolean };
  /** #631: the period's dated collections split by MEDIUM — what Fer
   * reconciles against her observed statement totals. Undated ones stay out
   * (visible in coverage), never guessed into a medium. */
  collectionsByMedium: { cashCents: number; transferCents: number; undatedCents: number; adjustmentsCents: number };
  /** #524: sales split by channel — delivered orders vs physical points —
   * reconciling to salesCents exactly. */
  salesByChannel: Array<{ channel: "pedidos" | "puntos_fisicos"; label: string; totalCents: number }>;
  /** #629 (PO 30-nov): the SEPARATE estimated impact of legacy delivered
   * orders whose promised date falls in this month — a reference («promesa»),
   * never a fabricated OrderDelivery and never part of the verified totals. */
  estimatedLegacyDeliveries: {
    rows: Array<{
      orderId: string;
      reference: string;
      promisedDate: string;
      salesCents: number | null;
      costCents: number | null;
    }>;
    salesCents: number | null;
    costCents: number | null;
  };
};

/** Immutable accounting evidence. The period can be known without an effective day. */
export type HistoricalFinancialAdjustment = {
  id: string;
  storeId: string;
  periodKey: string;
  orderId: string;
  salesCents: number;
  costCents: number;
  createdAt: string;
  createdBy: string;
  evidenceRef: string;
} & (
  | { kind: "historical_delivery" }
  | { kind: "stock_transfer"; baselineSalesCents: number; baselineCostCents: number }
);

/** Immutable owner confirmation that supplies a verified effective date for
 * one pre-existing undated receipt. It never changes the receipt amount or
 * method; corrections are newer linked revisions. */
export type UndatedPaymentDateConfirmation = {
  id: string;
  storeId: string;
  kind: "payment_date_confirmation";
  orderId: string;
  paymentId: string;
  amountCents: number;
  method: OrderPaymentMethod;
  date: string;
  evidenceRef: string;
  revision: number;
  supersedes: string | null;
  createdAt: string;
  createdBy: string;
};

export const paymentDateConfirmationDocId = (storeId: string, orderId: string, paymentId: string, revision: number) =>
  `${storeId}__${orderId}__${paymentId}__r${revision}`;

export type CloseInputs = {
  storeId: string;
  month: CloseMonth;
  orders: Order[];
  historicalAdjustments?: HistoricalFinancialAdjustment[];
  paymentDateConfirmations?: UndatedPaymentDateConfirmation[];
  settlementEvidence?: SettlementCloseEvidence;
  /** Payment records per order id (subcollections, loaded on demand). */
  paymentsByOrder: Record<string, OrderPayment[] | undefined>;
  expenses: LooseExpense[];
  /** #456 r2: clienta names for the traceable rows (optional — Sin clienta). */
  customers?: Array<{ id: string; name: string }>;
  /** #524: point-of-sale evidence (cortes/cobros) and point names. */
  pointOperations?: PointOperation[];
  points?: Array<{ id: string; name: string }>;
  /** #630: the store's catalog — ONLY to resolve the transition cost base of
   * merchandise registered before the historical-cost policy (createdAt +
   * current cost). Never a price source, never a substitution for a captured
   * historical cost. */
  products?: Array<TransitionCostProduct>;
  /** #630 r2 (hallazgo Testing): bases ALREADY ADOPTED for this store — a
   * frozen (product, variant) → cost map. When present for a line's
   * dimension it GOVERNS: editing the catalog afterwards never rewrites the
   * utility of an already-recognized sale. */
  adoptedCostBases?: Array<{ productId: string; variantId?: string; unitCost: number }>;
  /** #655: supplier purchases — ONLY to surface tickets still lacking a
   * payment method (pending state, informational). Never a price or cost
   * source for the close itself. */
  purchases?: Array<{ id?: string; storeId: string; date: string; name?: string; paymentMethod?: PurchasePaymentMethod; tickets?: Array<{ id: string; supplierName?: string; folio?: string; totalConfirmed: number; paymentMethod?: PurchasePaymentMethod }>; ticketPaymentMethods?: Record<string, PurchasePaymentMethod> }>;
};

/** What #630 needs from a product to adopt a transition cost base. */
export type TransitionCostProduct = {
  id: string;
  storeId: string;
  createdAt?: string;
  cost?: number;
  variants?: Array<{ id: string; cost?: number }>;
};

/** #630 — the strict historical-cost policy (#457 rule 4) shipped with
 * 1.21.0 on 2026-11-18 (tag ec6e9e6e): from then on, a sold piece without
 * captured cost stays a pending incidence — never an automatic catalog
 * substitution. Merchandise REGISTERED before that date predates per-capture
 * cost evidence entirely: its existing catalog cost is accepted as the
 * transition base (PO decision, 30-nov-2026). The product's own createdAt is
 * the registration signal — the sale/delivery date says nothing about when
 * the stock entered the system. */
const HISTORICAL_COST_POLICY_SINCE = "2026-11-18";

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/**
 * Calendar month (YYYY-MM) in America/Mexico_City. A date-only string
 * (YYYY-MM-DD — the effective LOCAL dates deliveries and cobros carry, per
 * #333/#123) IS its own CDMX date: reading it as UTC midnight would shift day
 * 1 to the previous month. Only full instants resolve through the zone.
 */
export function cdmxMonthKey(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso.slice(0, 7);
  // en-CA yields YYYY-MM-DD; slicing keeps it stable across engines.
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date(iso));
  return date.slice(0, 7);
}

/** Full DATE (YYYY-MM-DD) in America/Mexico_City for a date-only string or an
 * instant — the same resolution rule as cdmxMonthKey, keeping a row's date
 * consistent with the month it was bucketed into (#458 r5). */
export function cdmxDateOf(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

/** Today's DATE (YYYY-MM-DD) in America/Mexico_City — never the UTC slice
 * (the UTC day rolls 6h before CDMX midnight; #458 r2 review MAYOR-1). */
export function cdmxToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Key of the queried month (YYYY-MM). */
export function monthKeyOf(month: CloseMonth): string {
  return `${month.year}-${String(month.month).padStart(2, "0")}`;
}

function orderReference(order: Order): string {
  return `#${orderFolioLabel(order)}`;
}

/** #630: the transition base of a delivered line with no captured cost — the
 * catalog cost of the EXACT product/variant, only when the merchandise was
 * registered before the historical-cost policy. Undefined = nothing to adopt
 * (the pending stands, per #457 rule 4). */
function transitionCostBaseOf(
  products: TransitionCostProduct[] | undefined,
  adopted: Array<{ productId: string; variantId?: string; unitCost: number }> | undefined,
  storeId: string,
  productId: string | undefined,
  variantId: string | undefined
): number | undefined {
  if (!products || !productId) return undefined;
  const product = products.find((candidate) => candidate.id === productId && candidate.storeId === storeId);
  if (!product?.createdAt || product.createdAt.slice(0, 10) >= HISTORICAL_COST_POLICY_SINCE) return undefined;
  // #630 r2: the ADOPTED base is frozen evidence — it governs over the live
  // catalog so a later catalog edit never rewrites a recognized sale's cost.
  const frozen = (adopted ?? []).find((base) =>
    base.productId === productId && (base.variantId ?? undefined) === (variantId ?? undefined)
  );
  if (frozen && typeof frozen.unitCost === "number" && Number.isFinite(frozen.unitCost) && frozen.unitCost >= 0) {
    return frozen.unitCost;
  }
  const variants = product.variants ?? [];
  if (variants.length > 0) {
    const variant = variantId ? variants.find((candidate) => candidate.id === variantId) : undefined;
    const cost = variant?.cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  }
  const cost = product.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** Read-only monthly close preview. Pure — never writes, never closes. */
export function monthlyClose(inputs: CloseInputs): MonthlyClose {
  const { storeId, month, orders, paymentsByOrder, expenses } = inputs;
  const customerNameOf = (customerId: string | undefined) =>
    inputs.customers?.find((c) => c.id === customerId)?.name ?? "Sin clienta";
  const monthKey = monthKeyOf(month);
  const settlementEvidence = inputs.settlementEvidence && monthKey >= inputs.settlementEvidence.startsIn
    ? inputs.settlementEvidence : undefined;
  const settlement = settlementEvidence ? {
    advanceCents: 0, receivablesCents: 0, refundExposureCents: 0, equipmentCents: 0, packagingPurchasesCents: 0, pendingExpensesCents: 0,
  } : undefined;
  const coverage: MonthlyCloseCoverage = {
    deliveredWithoutDate: [],
    linesWithoutCost: [],
    unconfirmedCollections: [],
    deliveredWithoutLine: [],
    unreadableData: [],
    unreadableExpenses: [],
    pointCortesWithoutCost: [],
    pendingPointAdjustments: [],
    linesWithInheritedCost: [],
    purchaseTicketsWithoutMethod: [],
    complete: true,
  };

  let salesCents = 0;
  let costCents = 0;
  let collectionsCents = 0;
  let posventaAdjustmentCents = 0;
  // #631: dated collections per medium, for the guided reconciliation.
  let cashCollectionsCents = 0;
  let transferCollectionsCents = 0;
  let undatedCollectionsCents = 0;
  let adjustmentsWithoutMediumCents = 0;
  const details: CloseDetails = { sales: [], costs: [], expenses: [], collections: [], excludedCollections: [] };
  const groupTotals = new Map<CollectionGroupKey, { totalCents: number; count: number }>();

  const recordUnconfirmedDeposit = (order: Order, residual = orderAmountCents(Math.max(0, order.deposit || 0))) => {
    const materializedDeposit =
      (paymentsByOrder[order.id] ?? []).some((payment) => payment.id === "inherited_deposit") ||
      order.inheritedDepositMaterialized === true;
    if (residual > 0 && !materializedDeposit) {
      const convertedOrder = Boolean(order.convertedToPointId);
      const cause = convertedOrder
        ? "anticipo heredado pendiente de conciliación en pedido convertido"
        : "anticipo sin recibo (sin fecha verificable)";
      undatedCollectionsCents += residual;
      coverage.unconfirmedCollections.push({
        orderId: order.id,
        reference: orderReference(order),
        paymentId: "anticipo_sin_recibo",
        amountCents: residual,
        ...(convertedOrder ? { convertedOrder: true } : {}),
      });
      details.excludedCollections.push({
        reference: orderReference(order),
        orderId: order.id,
        sourceId: "anticipo_sin_recibo",
        amountCents: residual,
        cause,
      });
    }
  };

  for (const confirmation of inputs.paymentDateConfirmations ?? []) {
    if (confirmation.storeId === storeId && !orders.some((order) => order.storeId === storeId && order.id === confirmation.orderId)) {
      coverage.unreadableData.push({ orderId: confirmation.orderId, reference: confirmation.orderId, reason: `Confirmación de fecha de cobro sin pedido de origen (${confirmation.paymentId}).` });
    }
  }

  let expensesCents = 0;
  // A retained commission affects result, never cash or the expense ledger.
  function recognizePartnerCommission(order: Order, date: string) {
    if (!order.partner) return;
    const amount = agreedCommissionCents(order);
    expensesCents += amount;
    details.expenses.push({ date, orderId: order.id, reference: orderReference(order),
      customerName: customerNameOf(order.customerId), kind: "expense", evidence: "verified",
      concept: `Comisión retenida · Partner (${partnerPercentText(order.partner.percentMicros)}%)`,
      amountCents: -amount, expenseClass: "commission" });
  }
  for (const order of orders) {
    if (order.storeId !== storeId) continue;
    const items = orderItems(order);
    const datedPayments = paymentsByOrder[order.id] ?? [];
    const orderConfirmations = (inputs.paymentDateConfirmations ?? []).filter((entry) => entry.orderId === order.id);
    const confirmationByPayment = new Map<string, UndatedPaymentDateConfirmation>();
    const invalidConfirmationIds = new Set<string>();
    for (const confirmation of orderConfirmations) {
      const payment = datedPayments.find((entry) => entry.id === confirmation.paymentId);
      const expectedId = paymentDateConfirmationDocId(storeId, order.id, confirmation.paymentId, confirmation.revision);
      const valid = !confirmationByPayment.has(confirmation.paymentId)
        && confirmation.storeId === storeId
        && confirmation.id === expectedId
        && Number.isSafeInteger(confirmation.amountCents)
        && isDateOnlyString(confirmation.date) && confirmation.date <= cdmxToday()
        && !!confirmation.evidenceRef?.trim()
        && Number.isSafeInteger(confirmation.revision) && confirmation.revision > 0
        && confirmation.supersedes === (confirmation.revision === 1
          ? null : paymentDateConfirmationDocId(storeId, order.id, confirmation.paymentId, confirmation.revision - 1))
        && !!confirmation.createdBy?.trim() && Number.isFinite(Date.parse(confirmation.createdAt))
        && !!payment && payment.kind === "payment" && !payment.date
        && payment.method === confirmation.method && signedCents(payment.amount) === confirmation.amountCents;
      if (valid) confirmationByPayment.set(confirmation.paymentId, confirmation);
      else invalidConfirmationIds.add(confirmation.paymentId);
    }
    const effectivePayments = datedPayments.map((payment) => {
      if (invalidConfirmationIds.has(payment.id)) return payment;
      const confirmation = confirmationByPayment.get(payment.id);
      return confirmation ? { ...payment, date: confirmation.date } : payment;
    });
    for (const paymentId of invalidConfirmationIds) {
      coverage.unreadableData.push({ orderId: order.id, reference: orderReference(order), reason: `Confirmación de fecha de cobro no válida (${paymentId}).` });
    }
    const orderRecognition = settlementEvidence && orderSettlement(order, effectivePayments, monthKey, settlementEvidence.orders[order.id]);
    const receiptProof = orderRecognition?.legacyReceipt;
    const effectiveReceipts = receiptProof ? [...effectivePayments, {
      id: `documented_legacy:${order.id}`, orderId: order.id, storeId, amount: receiptProof.amountCents / 100,
      date: receiptProof.date, kind: "payment" as const, method: receiptProof.method,
    }] : effectivePayments;
    if (settlement && orderRecognition) {
      settlement.advanceCents += orderRecognition.advanceCents;
      settlement.receivablesCents += orderRecognition.receivableCents;
      settlement.refundExposureCents += orderRecognition.refundExposureCents;
      if (orderRecognition.unverified) {
        coverage.unreadableData.push({ orderId: order.id, reference: orderReference(order), reason: orderRecognition.verificationReason ?? "Liquidación histórica pendiente de acreditar", ...(orderRecognition.unresolvedLegacyCents > 0 ? { unresolvedLegacyCents: orderRecognition.unresolvedLegacyCents } : {}) });
      }
      if (orderRecognition.recognizedAt && orderRecognition.grossCents > 0) {
        const date = orderRecognition.recognizedAt;
        const reference = orderReference(order);
        const common = { date, orderId: order.id, reference, customerName: customerNameOf(order.customerId) };
        // Settlement uses the full debt. Only the revenue projection is net of
        // evidenced third-party amounts; the receipt ledger stays untouched.
        let recognizedSales = orderRecognition.grossCents;
        recognizePartnerCommission(order, date);
        // A completed return before settlement never contributes merchandise cost twice.
        const returned = new Map<string, number>();
        for (const incident of order.incidents ?? []) {
          if (incident.resolution?.kind !== "refund" || incidentSaleAdjustmentCents(incident) >= 0
            || orderRecognition.postSettlementIncidents.includes(incident) || !incident.events.some((event) => event.kind === "confirmed")) continue;
          const key = incident.lineId;
          if (key) returned.set(key, (returned.get(key) ?? 0) + incident.quantity);
        }
        const shipping = settlementEvidence?.customerPaidShipping?.[order.id];
        for (const item of items) {
          const quantity = Math.max(0, item.quantity - (item.lineId ? returned.get(item.lineId) ?? 0 : 0));
          if (quantity === 0) continue;
          const productName = item.productName;
          if (item.thirdPartyCollection) {
            const amountCents = orderAmountCents(item.unitPrice, quantity);
            if (!isThirdPartyCollection(item) || !item.lineId || items.filter(row => row.lineId === item.lineId).length !== 1
              || !Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > recognizedSales
              || order.incidents?.some(event => !event.lineId || event.lineId === item.lineId)) {
              coverage.unreadableData.push({ orderId: order.id, reference, reason: "Revisa el cobro por cuenta de tercero en el pedido" });
              continue;
            }
            recognizedSales -= amountCents;
            (coverage.thirdPartyCollections ??= []).push({ orderId: order.id, lineId: item.lineId, reference, productName, amountCents });
            continue;
          }
          // Identity and frozen facts must all agree. Never infer a service
          // from a description, missing product, missing cost or payment alone.
          if (shipping && shipping.storeId === storeId && item.lineId && shipping.lineId === item.lineId
            && !item.productId && !item.convertedFromProductId && !item.variantId && !item.variantSizeId && item.cost === undefined
            && quantity === item.quantity && quantity === shipping.quantity
            && shipping.description === productName && items.filter(row => row.lineId === item.lineId).length === 1
            && Number.isSafeInteger(shipping.amountCents) && shipping.amountCents === orderAmountCents(item.unitPrice, quantity)
            && Number.isSafeInteger(shipping.orderCents) && shipping.orderCents === orderRecognition.grossCents
            && typeof shipping.sourceRef === "string" && shipping.sourceRef.trim()) {
            const passThrough = shipping.treatment === "pass_through" && shipping.amountCents > 0
              && shipping.amountCents <= recognizedSales && !orderRecognition.unverified
              && !order.incidents?.length && !receiptProof && effectiveReceipts.length === 1
              && (order.paymentsReceivedCents === undefined || order.paymentsReceivedCents === orderRecognition.grossCents)
              && effectiveReceipts[0].kind === "payment" && effectiveReceipts[0].date === date
              && orderAmountCents(effectiveReceipts[0].amount) === orderRecognition.grossCents;
            (coverage.customerPaidShipping ??= []).push({
              ...(passThrough ? { excludedFromSales: true } : {}),
              orderId: order.id, lineId: item.lineId, reference, productName, amountCents: shipping.amountCents,
            });
            if (passThrough) recognizedSales -= shipping.amountCents;
            else if (shipping.amountCents > 0) {
              coverage.unreadableData.push({ orderId: order.id, reference, shippingChargeCents: shipping.amountCents,
                reason: "Envío pagado por la clienta · falta conciliar el importe incluido en la venta" });
            }
            continue;
          }
          const frozenCost = typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost >= 0 ? item.cost : undefined;
          const inherited = !item.productId ? undefined
            : transitionCostBaseOf(inputs.products, inputs.adoptedCostBases, storeId, item.productId, item.variantId);
          const unitCost = frozenCost ?? inherited;
          if (unitCost === undefined) {
            coverage.linesWithoutCost.push({ ...(!item.productId ? {unclassified: true} : {}), ...(item.lineId ? {lineId: item.lineId} : {}), orderId: order.id, reference, productName, quantity });
            continue;
          }
          if (frozenCost === undefined) {
            coverage.linesWithInheritedCost.push({ orderId: order.id, reference, productName, quantity, unitCost, productId: item.productId, variantId: item.variantId });
          }
          const amountCents = orderAmountCents(unitCost, quantity);
          costCents += amountCents;
          details.costs.push({ ...common, kind: "cost", productName, amountCents: -amountCents,
            concept: `Costo de ${productName}`, evidence: frozenCost === undefined ? "inherited" : "verified" });
        }
        if (recognizedSales > 0) {
          salesCents += recognizedSales;
          details.sales.push({
            ...common, kind: "sale", amountCents: recognizedSales, evidence: "verified",
            concept: SETTLED_SALE_CONCEPT,
          });
        }
        const retainedCost = settlementEvidence?.retainedCosts[order.id];
        if (retainedCost && retainedCost.orderCents === items.reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0)
          && Number.isSafeInteger(retainedCost.costCents) && retainedCost.costCents > 0
          && !items.some((item) => item.productName === retainedCost.productName)) {
          costCents += retainedCost.costCents;
          details.costs.push({ ...common, kind: "cost", productName: retainedCost.productName, amountCents: -retainedCost.costCents,
            concept: "Costo acreditado de la pieza conservada", evidence: "verified" });
        } else if (retainedCost && !items.some((item) => item.productName === retainedCost.productName)) {
          coverage.unreadableData.push({ orderId: order.id, reference, reason: "Costo histórico de incidencia por verificar" });
        }
      }
    }

    // ── Ventas: entregas verificables, cada evento UNA vez (id idempotente).
    // #129 r2: corrupt amounts/dates degrade THIS order into coverage instead
    // of throwing RangeError and killing the whole preview.
    const convertedToPoint = Boolean(order.convertedToPointId);
    // #568: once the reservation moved to a physical point, its point cuts
    // are the sales source. Old order payment/incident ledgers must not be
    // recognized a second time from the converted order.
    if (convertedToPoint) {
      // Preserve an undated legacy deposit as a review exception; the point
      // cut remains the only sales/collection source for the converted order.
      recordUnconfirmedDeposit(order);
      continue;
    }
    if (!convertedToPoint && !settlement) {
      let unreadable = false;
      let deliveredGross = 0;
      let lastDelivery = "";
      const seenDeliveryIds = new Set<string>();
      for (const delivery of order.deliveries ?? []) {
        if (seenDeliveryIds.has(delivery.id)) continue; // retry of the same intent
        seenDeliveryIds.add(delivery.id);
        if (typeof delivery.deliveredAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(delivery.deliveredAt)) {
          unreadable = true;
          continue;
        }
        if (cdmxMonthKey(delivery.deliveredAt) !== monthKey) continue;
        for (const line of delivery.lines) {
          if (!Number.isInteger(line.quantity) || line.quantity <= 0) continue;
          const item = deliveryValuationItem(items, line);
          if (!item) {
            // The delivery declares pieces whose line left the order: the
            // evidence stays VISIBLE (review r2: never silently dropped).
            coverage.deliveredWithoutLine.push({ orderId: order.id, reference: orderReference(order), quantity: line.quantity });
            continue;
          }
          if (typeof item.unitPrice !== "number" || !Number.isFinite(item.unitPrice)) {
            unreadable = true;
            continue;
          }
          if (order.partner && !isThirdPartyCollection(item)) {
            deliveredGross += orderAmountCents(item.unitPrice, line.quantity);
            if (delivery.deliveredAt > lastDelivery) lastDelivery = delivery.deliveredAt;
          }
          salesCents += orderAmountCents(item.unitPrice, line.quantity);
          details.sales.push({
            date: delivery.deliveredAt.slice(0, 10),
            kind: "sale",
            reference: orderReference(order),
            orderId: order.id,
            customerName: customerNameOf(order.customerId),
            concept: `Venta entregada · ${item.productName}`,
            productName: item.productName,
            amountCents: orderAmountCents(item.unitPrice, line.quantity),
            evidence: "verified",
          });
          // #918: the delivery event's SEALED historical cost is the backend
          // truth — read it first, never the mutable `items[].cost` (a direct
          // SDK recost must not move recognized costs). Legacy events without
          // a seal keep the line-snapshot and transition paths below.
          if (typeof line.unitCostCents === "number" && Number.isSafeInteger(line.unitCostCents) && line.unitCostCents >= 0) {
            const costAmount = line.unitCostCents * line.quantity;
            costCents += costAmount;
            details.costs.push({
              date: delivery.deliveredAt.slice(0, 10),
              kind: "cost",
              reference: orderReference(order),
              orderId: order.id,
              customerName: customerNameOf(order.customerId),
              concept: `Costo de ${item.productName}`,
              productName: item.productName,
              amountCents: -costAmount,
              evidence: "verified",
            });
          } else if (typeof item.cost === "number" && Number.isFinite(item.cost)) {
            const costAmount = orderAmountCents(item.cost, line.quantity);
            costCents += costAmount;
            details.costs.push({
              date: delivery.deliveredAt.slice(0, 10),
              kind: "cost",
              reference: orderReference(order),
              orderId: order.id,
              customerName: customerNameOf(order.customerId),
              concept: `Costo de ${item.productName}`,
              productName: item.productName,
              amountCents: -costAmount,
              evidence: "verified",
            });
          } else {
            // #630: merchandise registered before the historical-cost policy may
            // never have had a capturable cost — its EXISTING catalog cost is
            // the transition base (PO, 30-nov). Post-policy pieces keep rule 4:
            // a missing cost stays a pending incidence, never catalog-substituted.
            const transitionCost = transitionCostBaseOf(inputs.products, inputs.adoptedCostBases, storeId, line.productId, line.variantId);
            if (transitionCost !== undefined) {
              const costAmount = orderAmountCents(transitionCost, line.quantity);
              costCents += costAmount;
              coverage.linesWithInheritedCost.push({
                orderId: order.id,
                reference: orderReference(order),
                productName: item.productName,
                quantity: line.quantity,
                unitCost: transitionCost,
                // #630 r2: the dimension the adopted base freezes (screen seals
                // it the first time the recognized line adopts).
                productId: line.productId,
                variantId: line.variantId,
              });
              details.costs.push({
                date: delivery.deliveredAt.slice(0, 10),
                kind: "cost",
                reference: orderReference(order),
                orderId: order.id,
                customerName: customerNameOf(order.customerId),
                concept: `Costo de ${item.productName} · base heredada de transición`,
                productName: item.productName,
                amountCents: -costAmount,
                evidence: "inherited",
              });
            } else {
              coverage.linesWithoutCost.push({ ...(!item.productId ? {unclassified: true} : {}), ...(item.lineId ? {lineId: item.lineId} : {}), orderId: order.id, reference: orderReference(order), productName: item.productName, quantity: line.quantity });
            }
          }
        }
      }
      if (order.partner && lastDelivery) {
        if (deliveredGross !== order.partner.grossCents) {
          coverage.unreadableData.push({ orderId: order.id, reference: orderReference(order),
            reason: "Entrega parcial de partner. Falta definir la distribución de comisión entre entregas." });
        } else {
          try {
            recognizePartnerCommission(order, lastDelivery.slice(0, 10));
          } catch {
            unreadable = true;
          }
        }
      }
      if (unreadable) {
        coverage.unreadableData.push({ orderId: order.id, reference: orderReference(order), reason: "monto o fecha no interpretable" });
      }

      // Legacy «Entregado» without delivery evidence: no verifiable date —
      // stays OUT of the sales and VISIBLE (never silently recognized).
      if ((order.deliveries ?? []).length === 0 && effectiveOrderStatus(order) === "delivered") {
        coverage.deliveredWithoutDate.push({ orderId: order.id, reference: orderReference(order) });
      }
    }

    // ── Cobros: su fecha real. Sin fecha = «Fecha por confirmar» (fuera del total).
    // Delivery evidence (valid dates only) classifies the origin of each in-month
    // payment: money before ANY delivery = anticipo; after a delivery in an
    // EARLIER month = pago de venta previa; after a same-month delivery =
    // liquidación. No evidence = origen pendiente de clasificar (never guessed).
    const deliveryDates = (order.deliveries ?? [])
      .filter((d) => typeof d.deliveredAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(d.deliveredAt))
      .map((d) => d.deliveredAt.slice(0, 10))
      .sort();
    for (const payment of effectiveReceipts) {
      // #458 r3 (UX review): a dated ADJUSTMENT participates SIGNED in its
      // date month — the operadora's own corrective path discounts. Skipping
      // them left duplicated collections standing after a repair.
      if (payment.kind !== "payment" && payment.kind !== "adjustment") continue;
      if (payment.kind === "adjustment" && payment.date) {
        if (monthKeyOf({ year: Number(payment.date.slice(0, 4)), month: Number(payment.date.slice(5, 7)) }) === monthKey) {
          const amount = signedCents(payment.amount);
          collectionsCents += amount;
          // #631 r2: a dated adjustment belongs to the by-medium cotejo too —
          // otherwise the per-medium rows cannot explain the period's total.
          // An unknowable medium is reported apart, never guessed.
          if (payment.method === "transfer") transferCollectionsCents += amount;
          else if (payment.method === "cash") cashCollectionsCents += amount;
          else adjustmentsWithoutMediumCents += amount;
          details.collections.push({
            date: payment.date,
            kind: "collection",
            reference: orderReference(order),
            orderId: order.id,
            sourceId: payment.id,
            collectionMethod: payment.method,
            customerName: customerNameOf(order.customerId),
            concept: "Ajuste correctivo de cobros",
            amountCents: amount,
            evidence: "verified",
          });
          const adjBucket = groupTotals.get("sin_clasificar") ?? { totalCents: 0, count: 0 };
          adjBucket.totalCents += amount;
          adjBucket.count += 1;
          groupTotals.set("sin_clasificar", adjBucket);
        }
        continue;
      }
      if (!payment.date) {
        undatedCollectionsCents += signedCents(payment.amount);
        coverage.unconfirmedCollections.push({ orderId: order.id, reference: orderReference(order), paymentId: payment.id, amountCents: signedCents(payment.amount) });
        details.excludedCollections.push({ reference: orderReference(order), orderId: order.id, sourceId: payment.id, amountCents: signedCents(payment.amount), cause: "sin fecha verificable" });
        continue;
      }
      if (monthKeyOf({ year: Number(payment.date.slice(0, 4)), month: Number(payment.date.slice(5, 7)) }) === monthKey) {
        const amount = signedCents(payment.amount);
        collectionsCents += amount;
        if (payment.method === "transfer") transferCollectionsCents += amount;
        else if (payment.method === "cash") cashCollectionsCents += amount;
        let group: CollectionGroupKey;
        if (orderRecognition) {
          if (orderRecognition.recognizedAt && orderRecognition.recognizedAt.slice(0, 7) === monthKey) {
            group = payment.date < orderRecognition.recognizedAt ? "anticipos_del_mes" : "liquidaciones_del_mes";
          } else {
            group = !orderRecognition.unverified && effectiveOrderStatus(order) !== "cancelled" && !orderRecognition.recognizedAt
              ? "anticipos_del_mes" : "sin_clasificar";
          }
        } else if (deliveryDates.length === 0) {
          group = "sin_clasificar";
        } else if (payment.date < deliveryDates[0]) {
          group = "anticipos_del_mes";
        } else if (deliveryDates.every((d) => cdmxMonthKey(d) < monthKey)) {
          group = "pagos_de_ventas_previas";
        } else {
          group = "liquidaciones_del_mes";
        }
        const bucket = groupTotals.get(group) ?? { totalCents: 0, count: 0 };
        bucket.totalCents += amount;
        bucket.count += 1;
        groupTotals.set(group, bucket);
        details.collections.push({
          date: payment.date,
          kind: "collection",
          reference: orderReference(order),
          orderId: order.id,
          sourceId: payment.id,
          collectionMethod: payment.method,
          customerName: customerNameOf(order.customerId),
          concept: payment.id === `documented_legacy:${order.id}`
            ? `Cobro histórico acreditado${receiptProof?.sourceRef ? ` · ${receiptProof.sourceRef}` : ""}`
            : COLLECTION_GROUP_LABELS[group],
          amountCents: amount,
          evidence: "verified",
        });
      }
    }

    // ── #456 r2: posventa CONFIRMADA ajusta el mes de su confirmación
    // (#203/#212): a refund reverses the sale AND the reversible cost (the
    // piece returns to the shelf); a charged replacement books its delta.
    // An agreed-but-unconfirmed refund stays OUT (compromised ≠ confirmed).
    for (const incident of orderRecognition ? orderRecognition.postSettlementIncidents : order.incidents ?? []) {
      const confirmedAt = (incident.events ?? []).find((event) => event.kind === "confirmed")?.at;
      if (!confirmedAt || cdmxMonthKey(confirmedAt) !== monthKey) continue;
      const adjustment = incidentSaleAdjustmentCents(incident);
      if (!adjustment) continue;
      salesCents += adjustment;
      posventaAdjustmentCents += adjustment;
      details.sales.push({
        date: confirmedAt.slice(0, 10),
        kind: "sale",
        reference: orderReference(order),
        orderId: order.id,
        customerName: customerNameOf(order.customerId),
        concept: "Ajuste de posventa confirmado (devolución o reemplazo)",
        amountCents: adjustment,
        evidence: "verified",
      });
      // Reversible cost: the refunded piece's line, when its cost is KNOWN.
      if (adjustment < 0 && typeof incident.quantity === "number") {
        const item = items.find(
          (candidate) => stockDimensionKey(candidate.productId ?? "", candidate.variantId) === stockDimensionKey(incident.productId ?? "", incident.variantId)
        );
        if (item && typeof item.cost === "number" && Number.isFinite(item.cost)) {
          const costReversal = orderAmountCents(item.cost, incident.quantity);
          costCents -= costReversal;
          details.costs.push({
            date: confirmedAt.slice(0, 10),
            kind: "cost",
            reference: orderReference(order),
            orderId: order.id,
            concept: `Costo reversible de ${item.productName} (pieza devuelta)`,
            productName: item.productName,
            amountCents: costReversal,
            evidence: "verified",
          });
        }
      }
    }

    // #455 r4 (UX) + #458 r5: each EXECUTED refund nets "Dinero recibido" as
    // a signed outflow in the month the money actually LEFT — the EVENT's own
    // CDMX month, not the confirmation's (a devolución confirmed 28-nov and
    // handed back 3-dic belongs to December; November never sees it). The
    // confirm event's own figure lands in its confirmation month by
    // construction (money returned in the same act), and executions split
    // across months each land in theirs.
    for (const incident of order.incidents ?? []) {
      for (const execEvent of incident.events ?? []) {
        const cents = (execEvent.kind === "confirmed" || execEvent.kind === "refund_executed")
          && typeof execEvent.detail?.refundExecutedCents === "number"
          && Number.isSafeInteger(execEvent.detail.refundExecutedCents)
          ? execEvent.detail.refundExecutedCents
          : 0;
        if (cents <= 0) continue;
        if (cdmxMonthKey(execEvent.at) !== monthKey) continue;
        collectionsCents -= cents;
        const refundBucket = groupTotals.get("reembolsos_posventa") ?? { totalCents: 0, count: 0 };
        refundBucket.totalCents -= cents;
        refundBucket.count += 1;
        groupTotals.set("reembolsos_posventa", refundBucket);
        details.collections.push({
          date: cdmxDateOf(execEvent.at),
          kind: "collection",
          reference: orderReference(order),
          orderId: order.id,
          sourceId: execEvent.id,
          customerName: customerNameOf(order.customerId),
          concept: "Reembolso de posventa entregado",
          amountCents: -cents,
          evidence: "verified",
        });
      }
    }

    recordUnconfirmedDeposit(order, orderRecognition?.unresolvedLegacyCents);
  }

  // ── Gastos: UNA sola vez por su fecha (las asignaciones reparten, no suman).
  for (const expense of expenses) {
    if (expense.storeId !== storeId) continue;
    const proof = settlementEvidence?.expenses[expense.id];
    const evidenceMatches = !proof || (proof.recordedDate === expense.date && proof.amountCents === orderAmountCents(expense.amount));
    const effectiveDate = proof?.effectiveDate ?? expense.date;
    if (settlement && (!evidenceMatches || proof?.kind === "pending")) {
      if (expense.date?.slice(0, 7) === monthKey) {
        settlement.pendingExpensesCents += orderAmountCents(expense.amount);
        coverage.unreadableExpenses.push({ expenseId: expense.id, reason: "Periodo del gasto pendiente de acreditar" });
      }
      continue;
    }
    if (settlement && proof?.kind === "equipment" && effectiveDate.slice(0, 7) === monthKey) {
      settlement.equipmentCents += orderAmountCents(expense.amount);
    }
    if (settlement && proof?.kind === "packaging" && effectiveDate.slice(0, 7) === monthKey) {
      settlement.packagingPurchasesCents += orderAmountCents(expense.amount);
    }
    if (!isDateOnlyString(effectiveDate)) {
      coverage.unreadableExpenses.push({
        expenseId: typeof expense.id === "string" ? expense.id : "",
        reason: "fecha no interpretable",
      });
      continue;
    }
    if (effectiveDate.slice(0, 7) === monthKey) {
      const amount = orderAmountCents(expense.amount);
      expensesCents += amount;
      // #980: the human concept leads and the canonical folio stays visible
      // as the secondary reference; when a reconciled proof moved the
      // recognition, BOTH dates travel with the row (#456 r3). `reference`
      // keeps the folio and `expenseCategoryLabel` mirrors the sealed-era
      // concept so snapshotFingerprint stays byte-stable (#904 contract).
      const label = expense.description?.trim() || (LOOSE_EXPENSE_CATEGORY_LABEL[expense.category] ?? "Gasto");
      const categoryLabel = LOOSE_EXPENSE_CATEGORY_LABEL[expense.category] ?? "Gasto";
      const folio = `#${expense.id.slice(0, 6).toUpperCase()}`;
      details.expenses.push({
        date: effectiveDate,
        kind: "expense",
        expenseId: expense.id,
        folio,
        reference: folio,
        concept: label,
        expenseCategoryLabel: categoryLabel,
        amountCents: -amount,
        evidence: "verified",
        expenseClass: "operating",
        ...(effectiveDate !== expense.date ? { sourceDate: expense.date } : {}),
      });
    }
  }

  // ── #655: purchase tickets without a payment method — a PENDING state, not
  // a value. Informational for the close: the outlay is real regardless of
  // method, but its classification (card debt / own money / third party)
  // stays pending until the operator classifies the ticket.
  for (const purchase of inputs.purchases ?? []) {
    if (purchase.storeId !== storeId || !isDateOnlyString(purchase.date) || purchase.date.slice(0, 7) !== monthKey) continue;
    // #558: only individual evidence supersedes the historical whole purchase.
    if (purchase.paymentMethod !== undefined && !purchase.tickets?.some(ticket =>
      (purchase.ticketPaymentMethods?.[ticket.id] ?? ticket.paymentMethod) !== undefined)) continue;
    for (const ticket of purchase.tickets ?? []) {
      // Testing menor: ONE canonical precedence (evidence overlay → ticket
      // field) — the same function the pending queue and position use.
      if (effectiveTicketMethod(purchase, ticket) !== undefined) continue;
      coverage.purchaseTicketsWithoutMethod.push({
        purchaseId: purchase.id ?? "",
        ticketId: ticket.id,
        label: purchase.name ?? ticket.supplierName ?? ticket.folio ?? "Compra sin clasificar",
        amount: ticket.totalConfirmed,
      });
    }
  }

  // ── #524 Puntos de venta: la venta bruta entra al mes EFECTIVO del corte
  // (con su canal), la comisión es gasto operativo, la baja una pérdida
  // identificable, el costo de lo vendido entra UNA vez — y el cobro sólo
  // existe en su fecha real, por más que la venta quedara en otro mes.
  let pointSalesCents = 0;
  const pointNameOf = (pointId: string) => inputs.points?.find((p) => p.id === pointId)?.name;
  const METHOD_LABEL: Record<string, string> = { cash: "efectivo", transfer: "transferencia" };
  for (const op of inputs.pointOperations ?? []) {
    if (op.storeId !== storeId) continue;
    if ((op.kind === "correccion" || op.kind === "anulacion") && op.financialAdjustment?.status === "pending" &&
        op.financialAdjustment.sourcePeriod <= monthKey) {
      coverage.pendingPointAdjustments.push({
        correctionId: op.id,
        sourcePeriod: op.financialAdjustment.sourcePeriod,
        pointId: op.pointId,
      });
    }
    if (op.kind === "ajuste_financiero" && op.date && cdmxMonthKey(op.date) === monthKey) {
      const delta = op.delta;
      if (!delta?.complete || ![delta.grossSaleCents, delta.soldCostCents, delta.commissionCents, delta.writeOffCostCents].every(Number.isSafeInteger)) {
        coverage.unreadableData.push({ orderId: op.id, reference: op.id, reason: "ajuste financiero sin desglose completo" });
        continue;
      }
      const pointName = pointNameOf(op.pointId) ?? "punto";
      // #980: adjustments carry their point/cut keys so the drilldown contract
      // (#456) reaches them like any other point row.
      const adjustmentSource = { pointId: op.pointId, corteId: op.id };
      salesCents += delta.grossSaleCents!;
      pointSalesCents += delta.grossSaleCents!;
      if (delta.grossSaleCents !== 0) details.sales.push({
        ...adjustmentSource, date: op.date, kind: "sale", reference: op.id,
        concept: `Ajuste de venta en punto · ${pointName}`,
        amountCents: delta.grossSaleCents!, evidence: "verified",
      });
      costCents += delta.soldCostCents!;
      if (delta.soldCostCents !== 0) details.costs.push({
        ...adjustmentSource, date: op.date, kind: "cost", reference: op.id,
        concept: `Ajuste de costo de venta en punto · ${pointName}`,
        amountCents: -delta.soldCostCents!, evidence: "verified",
      });
      expensesCents += delta.commissionCents! + delta.writeOffCostCents!;
      if (delta.commissionCents !== 0) details.expenses.push({
        ...adjustmentSource, date: op.date, kind: "expense", reference: op.id,
        concept: `Ajuste de comisión de punto · ${pointName}`,
        amountCents: -delta.commissionCents!, evidence: "verified",
        expenseClass: "commission",
      });
      if (delta.writeOffCostCents !== 0) details.expenses.push({
        ...adjustmentSource, date: op.date, kind: "expense", reference: op.id,
        concept: `Ajuste de costo de bajas en punto · ${pointName}`,
        amountCents: -delta.writeOffCostCents!, evidence: "verified",
        expenseClass: "writeOff",
      });
    }
    if (op.kind === "corte" && op.status !== "anulado") {
      const source = { pointId: op.pointId, corteId: op.id };
      const pointName = pointNameOf(op.pointId) ?? "punto";
      const totals = op.totals;
      const date = op.effectiveDate;
      if (!isCutDate(date)) {
        coverage.pointCortesWithoutCost.push({ ...source, pointName, issue: "effectiveDate", pendingUnits: 0 });
        continue;
      }
      if (cdmxMonthKey(date) !== monthKey) continue;
      const evidence = pointCutEvidence(totals);
      function verified(field: CutField, subtotal: number, pendingUnits?: number): number | null {
        const cents = evidence[field];
        if (cents !== null && Number.isSafeInteger(subtotal + cents)
          && (field !== "grossSaleCents" || Number.isSafeInteger(pointSalesCents + cents))) {
          return cents;
        }
        const costField = field === "soldCostCents" || field === "writeOffCostCents";
        const gap = { ...source, pointName, field };
        if (costField && (pendingUnits === undefined || !Number.isSafeInteger(pendingUnits) || pendingUnits < 0)) {
          coverage.pointCortesWithoutCost.push({ ...gap, issue: "pendingUnits", pendingUnits: 0 });
        } else {
          coverage.pointCortesWithoutCost.push({ ...gap, pendingUnits: pendingUnits ?? 0 });
        }
        return null;
      }
      const sale = verified("grossSaleCents", salesCents);
      if (sale !== null) {
        salesCents += sale;
        pointSalesCents += sale;
        if (sale !== 0) details.sales.push({
          ...source, date, kind: "sale", reference: op.id, concept: `Punto · ${pointName}`,
          amountCents: sale, evidence: "verified",
        });
      }
      const soldCost = verified("soldCostCents", costCents, totals?.pendingCostUnits);
      if (soldCost !== null) {
        costCents += soldCost;
        if (soldCost !== 0) details.costs.push({
          ...source, date, kind: "cost", reference: op.id, concept: `Costo de venta en punto · ${pointName}`,
          amountCents: -soldCost, evidence: "verified",
        });
      }
      const commission = verified("commissionCents", expensesCents);
      if (commission !== null) {
        expensesCents += commission;
        // A zero sealed fee is real but uninformative: totals keep it, the
        // drilldown must not list it (#989, same filter as adjustments).
        if (commission !== 0) details.expenses.push({
          ...source, date, kind: "expense", reference: op.id, concept: `Comisión de punto · ${pointName}`,
          amountCents: -commission, evidence: "verified", expenseClass: "commission",
        });
      }
      const writeOff = verified("writeOffCostCents", expensesCents, totals?.writeOffPendingUnits);
      if (writeOff !== null) {
        expensesCents += writeOff;
        if (writeOff !== 0) details.expenses.push({
          ...source, date, kind: "expense", reference: op.id, concept: `Pérdida por bajas en punto · ${pointName}`,
          amountCents: -writeOff, evidence: "verified", expenseClass: "writeOff",
        });
      }

      // No tolerance hides a difference: a stored derived total that disagrees
      // with its own verified bases is an unreadable amount, not a value (#911).
      // Judge against what THIS close accredited, so an already-reported base
      // gap never duplicates itself as a derived contradiction.
      if (typeof totals?.netCents === "number" && evidence.netCents === null
        && sale !== null && commission !== null) {
        coverage.pointCortesWithoutCost.push({ ...source, pointName, field: "netCents", issue: "amount", pendingUnits: 0 });
      }
      if (typeof totals?.resultCents === "number" && evidence.resultCents === null
        && evidence.netCents !== null
        && [sale, commission, soldCost, writeOff].every(part => part !== null)) {
        coverage.pointCortesWithoutCost.push({ ...source, pointName, field: "resultCents", issue: "amount", pendingUnits: 0 });
      }
    }
    if (op.kind === "cobro" && op.date && cdmxMonthKey(op.date) === monthKey && typeof op.amountCents === "number") {
      collectionsCents += op.amountCents;
      if (op.method === "transfer") transferCollectionsCents += op.amountCents;
      else if (op.method === "cash") cashCollectionsCents += op.amountCents;
      const bucket = groupTotals.get("cobros_de_puntos") ?? { totalCents: 0, count: 0 };
      bucket.totalCents += op.amountCents;
      bucket.count += 1;
      groupTotals.set("cobros_de_puntos", bucket);
      details.collections.push({
        date: op.date,
        kind: "collection",
        reference: `Cobro en ${pointNameOf(op.pointId) ?? "punto"} · ${op.date}`,
        sourceId: op.id,
        collectionMethod: op.method,
        concept: `${COLLECTION_GROUP_LABELS.cobros_de_puntos} · ${METHOD_LABEL[op.method ?? ""] ?? ""}`.trim(),
        amountCents: op.amountCents,
        evidence: "verified",
      });
    }
    if (op.kind === "devolucion" && op.date && cdmxMonthKey(op.date) === monthKey && Number.isSafeInteger(op.amountCents) && op.amountCents! > 0) {
      const amount = op.amountCents!;
      collectionsCents -= amount;
      if (op.method === "transfer") transferCollectionsCents -= amount;
      else if (op.method === "cash") cashCollectionsCents -= amount;
      const bucket = groupTotals.get("cobros_de_puntos") ?? { totalCents: 0, count: 0 };
      bucket.totalCents -= amount;
      bucket.count += 1;
      groupTotals.set("cobros_de_puntos", bucket);
      details.collections.push({
        date: op.date,
        kind: "collection",
        reference: `Devolución de saldo en ${pointNameOf(op.pointId) ?? "punto"} · ${op.date}`,
        sourceId: op.id,
        collectionMethod: op.method,
        concept: `Devolución de saldo · ${METHOD_LABEL[op.method ?? ""] ?? ""}`.trim(),
        amountCents: -amount,
        evidence: "verified",
      });
    }
  }

  const adjustments = (inputs.historicalAdjustments ?? []).filter((entry) =>
    !settlement && entry.storeId === storeId && entry.periodKey === monthKey
  );
  const adjustmentsByOrder = new Map<string, HistoricalFinancialAdjustment[]>();
  for (const entry of adjustments) {
    const existing = adjustmentsByOrder.get(entry.orderId) ?? [];
    existing.push(entry);
    adjustmentsByOrder.set(entry.orderId, existing);
  }
  for (const [orderId, entries] of adjustmentsByOrder) {
    const [entry] = entries;
    const order = orders.find((candidate) => candidate.id === orderId && candidate.storeId === storeId);
    const reference = order ? orderReference(order) : orderId;
    const recognized = entry.kind === "historical_delivery";
    const validEvidence = entries.length === 1 && !!order && !order.convertedToPointId
      && entry.id === `${storeId}__${monthKey}__${orderId}`
      && !!entry.evidenceRef?.trim() && !!entry.createdBy?.trim() && Number.isFinite(Date.parse(entry.createdAt))
      && Number.isSafeInteger(entry.salesCents) && Number.isSafeInteger(entry.costCents);
    const validRecognition = recognized && order && effectiveOrderStatus(order) === "delivered"
      && !order.deliveries?.length && entry.salesCents > 0 && entry.costCents >= 0;
    const validTransfer = entry.kind === "stock_transfer" && order?.orderStatus === "cancelled"
      && entry.salesCents < 0 && entry.costCents <= 0
      && entry.baselineSalesCents >= -entry.salesCents && entry.baselineCostCents >= -entry.costCents
      && details.sales.filter((row) => row.orderId === orderId)
        .reduce((sum, row) => sum + row.amountCents, 0) === entry.baselineSalesCents
      && details.costs.filter((row) => row.orderId === orderId)
        .reduce((sum, row) => sum - row.amountCents, 0) === entry.baselineCostCents;
    if (!validEvidence || (!validRecognition && !validTransfer)) {
      coverage.unreadableData.push({ orderId, reference, reason: "Regularización histórica pendiente de verificar" });
      continue;
    }

    const common = {
      date: monthKey, reference, orderId, sourceId: entry.id, evidence: "verified" as const,
      customerName: customerNameOf(order.customerId),
      concept: recognized ? "Entrega histórica · periodo acreditado" : "Regularización de surtido interno",
    };
    salesCents += entry.salesCents;
    costCents += entry.costCents;
    details.sales.push({ ...common, kind: "sale", amountCents: entry.salesCents });
    if (entry.costCents !== 0) details.costs.push({ ...common, kind: "cost", amountCents: -entry.costCents });
    if (recognized) coverage.deliveredWithoutDate = coverage.deliveredWithoutDate.filter((row) => row.orderId !== orderId);
  }

  const reconciliationNotes: Array<{ reference: string; reason: string }> = [];
  for (const exception of settlementEvidence?.pending ?? []) {
    if (exception.period !== monthKey) continue;
    if (exception.scope === "collections") {
      reconciliationNotes.push({ reference: exception.reference, reason: exception.reason });
      continue;
    }
    const existing = coverage.unreadableData.find((row) => row.reference === exception.reference);
    if (existing) existing.reason = exception.reason;
    else coverage.unreadableData.push({ orderId: "", reference: exception.reference, reason: exception.reason });
  }

  const grossMarginCents = salesCents - costCents;
  const operatingResultCents = grossMarginCents - expensesCents;
  // #968 (PO 27-dic): «complete» is the TRUSTWORTHY-COMPUTE flag — the sums
  // reconcile to the cent with the same canonical rules. Evidence gaps
  // (fechas/costos/cobros sin acreditar, cortes pendientes) stay visible in
  // their coverage queues and OUT of the totals; they never block the close
  // nor turn the result into «Sin determinar» (unknown ≠ zero). Technical
  // read failures gate in closeStatus (paymentsFailed/adjustmentsFailed/
  // sourcesIssue), never here — a failed read cannot build a reliable cut.
  coverage.complete =
    [salesCents, costCents, grossMarginCents, expensesCents, operatingResultCents].every(Number.isSafeInteger);

  // #629 (PO 30-nov): legacy «Entregado» without evidence, promised to THIS
  // month — its would-be figures read APART, origin «promesa». No delivery is
  // fabricated; createdAt/payments are never delivery substitutes; the order
  // stays a pending (deliveredWithoutDate) until real evidence lands.
  const estimatedLegacy = { rows: [] as Array<{ orderId: string; reference: string; promisedDate: string; salesCents: number | null; costCents: number | null }>, salesCents: null as number | null, costCents: null as number | null };
  for (const order of orders) {
    if (order.storeId !== storeId) continue;
    if ((order.deliveries ?? []).length > 0 || effectiveOrderStatus(order) !== "delivered") continue;
    if (typeof order.promisedDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(order.promisedDate)) continue;
    // #629 r2 (revisión, menor): a promise must be a REAL calendar date —
    // «2026-02-31» is not February evidence; the order stays a pending.
    {
      const [year, month, day] = order.promisedDate.split("-").map(Number);
      const calendar = new Date(Date.UTC(year, month - 1, day));
      if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) continue;
    }
    if (cdmxMonthKey(order.promisedDate) !== monthKey) continue;
    const items = orderItems(order);
    let sales: number | null = 0;
    let cost: number | null = 0;
    for (const item of items) {
      // #629 r2 (revisión, importante): damaged legacy figures must degrade
      // the ESTIMATE, never abort the whole close — a negative price/cost
      // fails orderAmountCents with RangeError and took the screen down.
      if (typeof item.unitPrice !== "number" || !Number.isFinite(item.unitPrice) || item.unitPrice < 0 || !Number.isInteger(item.quantity) || item.quantity <= 0) {
        sales = null;
        continue;
      }
      if (sales !== null) sales += orderAmountCents(item.unitPrice, item.quantity);
      if (cost !== null && typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost >= 0) {
        cost += orderAmountCents(item.cost, item.quantity);
      } else {
        cost = null;
      }
    }
    estimatedLegacy.rows.push({
      orderId: order.id,
      reference: orderReference(order),
      promisedDate: order.promisedDate,
      salesCents: sales,
      costCents: cost,
    });
  }
  if (estimatedLegacy.rows.length > 0) {
    estimatedLegacy.salesCents = estimatedLegacy.rows.every((row) => row.salesCents !== null)
      ? estimatedLegacy.rows.reduce((sum, row) => sum + (row.salesCents ?? 0), 0)
      : null;
    estimatedLegacy.costCents = estimatedLegacy.rows.every((row) => row.costCents !== null)
      ? estimatedLegacy.rows.reduce((sum, row) => sum + (row.costCents ?? 0), 0)
      : null;
  }

  return {
    month,
    monthLabel: `${MONTH_NAMES[month.month - 1]} ${month.year}`,
    ...(settlement ? { settlement: { ...settlement, ...(reconciliationNotes.length > 0 ? { reconciliationNotes } : {}) } } : {}),
    salesCents,
    posventaAdjustmentCents,
    costCents,
    grossMarginCents,
    expensesCents,
    operatingResultCents,
    collectionsCents,
    coverage,
    details,
    collectionGroups: [...groupTotals.entries()].map(([group, bucket]) => ({
      group,
      label: COLLECTION_GROUP_LABELS[group],
      totalCents: bucket.totalCents,
      count: bucket.count,
    })),
    costCoverage: { partialByMissingCost: coverage.linesWithoutCost.length > 0 || coverage.pointCortesWithoutCost.some(gap => gap.field === "soldCostCents") },
    estimatedLegacyDeliveries: estimatedLegacy,
    collectionsByMedium: { cashCents: cashCollectionsCents, transferCents: transferCollectionsCents, undatedCents: undatedCollectionsCents, adjustmentsCents: adjustmentsWithoutMediumCents },
    salesByChannel: [
      { channel: "pedidos", label: settlement ? "Pedidos liquidados" : "Pedidos entregados", totalCents: salesCents - pointSalesCents },
      { channel: "puntos_fisicos", label: "Puntos de venta", totalCents: pointSalesCents },
    ],
  };
}

// Preserve zoned historical instants, but reject calendar rollover and local-time guesses.
function isCutDate(value: unknown): value is string {
  if (typeof value !== "string" || !isDateOnlyString(value.slice(0, 10))) return false;
  return value.length === 10 || (/^T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.slice(10))
    && Number.isFinite(Date.parse(value)));
}

function isDateOnlyString(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function signedCents(pesos: number): number {
  return moneyToCents(pesos);
}
