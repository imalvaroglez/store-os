import { partnerAgreement } from "../../../functions/src/creditMath.mjs";
import { editableQuote, parsePartnerPercent, partnerPercentText, rateError } from "../../lib/partner";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore, newCustomer } from "../../app/StoreProvider";
import { DevelopmentDiagnosticsNotice } from "../../app/DevelopmentDiagnosticsNotice";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  IconButton,
  Money,
  SearchSelect,
  SelectField,
  StatRow,
  TextArea,
  TextField,
  ProductImage,
  useToast,
} from "../../design-system";
import { customersForStore } from "../../lib/selectors";
import { defaultTier, orderTierRecommendation, tiersForStore, type CartQtyLine } from "../../lib/pricing";
import { combinationSku, isVariantProduct, variantHasSizes, variantStock } from "../../lib/variants";
import { lineNeedsSize, lineSoldWithoutSize } from "../../lib/inventory";
import { variantEffectivePrice } from "../../lib/variantPrice";
import { formatMoney, moneyToCents, parseAmount, sanitizeDecimalInput, sanitizeIntegerInput } from "../../lib/money";
import { changedCostLines, changedPriceLines, effectiveOrderStatus, orderFolioLabel, orderDebtCents, orderItems, orderTotals, paymentStatusForOrder, tierWarning } from "../../lib/orders";
import { attributeProjectedShortageToLines, orderWillHoldPieces, stockDimensionKey } from "../../lib/inventory";
import {
  cancelDeliveryConfirmationRequired,
  cancelDeliveryExceptionNote,
  cancelDeliveryReconciliationNote,
  cancelDeliveryRows,
  linkedDeliveryReconciliation,
  resolveCancelDeliveryConfirmation,
  type CancelDeliveryConfirmation,
  type CancelDeliveryDimensionRow,
  type CancelDeliveryIntent,
} from "../../lib/cancelDeliveryConfirmation";
import { formatOrderUnitPrice, orderAmountCents } from "../../lib/orderMoney";
import { itemsProfitBreakdown } from "../../lib/saleProfit";
import { uid } from "../../lib/ids";
import { CancelDeliveryConfirmationError, CreditCoverageError, CreditCustomerChangeError, DeliveryWithBalanceError, InsufficientStockError, OrderAlreadySavedError, PriceCorrectionError, StaleOrderError } from "../../app/firebase/firestoreData";
import { IncidentEvidenceError, incidentClosedNoChange } from "./incidents";
import { DeliveryEvidenceError, closedDeliveredLines, deliveredByDimension, deliveryEvidenceError, pendingDeliveries } from "../../lib/deliveries";
import { orderDraftKey, loadOrderDraft, saveOrderDraft, clearOrderDraft, type OrderDraftSnapshot } from "./orderDraft";
import { cdmxToday } from "../../lib/monthlyClose";
import { createIncidentContext, isDevelopmentIncidentCaptureEnabled, reportOperationalEvents, safeIncidentErrorCode, type OperationalEvent } from "../../app/firebase/incidentDiagnostics";
import { groupOrderLines } from "./orderGrouping";
import { ORDER_STATUS_LABELS } from "./orderStatus";
import {
  INSTALLMENT_FREQUENCY_LABELS,
  installmentDueDate,
  splitInstallmentCents,
  validateInstallmentPlanInput,
  type InstallmentFrequency,
} from "./installments";
import { CustomerForm } from "../customers/CustomerForm";
import { PriorDebtsPanel } from "./PriorDebtsPanel";
import { navigate } from "../../lib/router";
import { CURRENT_ORDER_SCHEMA_VERSION } from "../../types";
import type { Customer, Order, OrderItem, OrderStatus, Product , OrderIncident} from "../../types";

type DraftLine = OrderItem & {
  key: string;
  quantityText: string;
  unitPriceText: string;
  costText: string;
  productQuery: string;
  needsProductChoice?: boolean;
};

const STATUS_OPTIONS: { value: OrderStatus; label: string }[] = (
  Object.keys(ORDER_STATUS_LABELS) as OrderStatus[]
).map((status) => ({ value: status, label: ORDER_STATUS_LABELS[status] }));

function lineFromItem(item?: OrderItem): DraftLine {
  const quantity = item?.quantity ?? 1;
  const unitPrice = item?.unitPrice ?? 0;
  return {
    key: uid("line"),
    lineId: item?.lineId,
    convertedFromProductId: item?.convertedFromProductId,
    thirdPartyCollection: item?.thirdPartyCollection,
    priceSource: item ? (item.priceSource ?? "manual") : "automatic",
    categorySnapshot: item?.categorySnapshot,
    productId: item?.productId,
    variantId: item?.variantId,
    variantColor: item?.variantColor,
    variantSku: item?.variantSku,
    variantSizeId: item?.variantSizeId,
    variantSize: item?.variantSize,
    variantSizeSku: item?.variantSizeSku,
    productName: item?.productName ?? "",
    productQuery: item?.productName ?? "",
    quantity,
    quantityText: String(quantity),
    priceTier: item?.priceTier,
    unitPrice,
    unitPriceText: item ? String(unitPrice) : "",
    subtotal: quantity * unitPrice,
    cost: item?.cost,
    costText: item?.cost == null ? "" : String(item.cost),
  };
}

/** #461: the exact color and talla a draft line names — ONE builder for the
 * totals, the profit estimate and the saved item, so they can never disagree. */
function lineDimensionFields(
  line: Pick<DraftLine, "variantId" | "variantColor" | "variantSku" | "variantSizeId" | "variantSize" | "variantSizeSku">
): Pick<OrderItem, "variantId" | "variantColor" | "variantSku" | "variantSizeId" | "variantSize" | "variantSizeSku"> {
  if (!line.variantId) return {};
  return {
    variantId: line.variantId,
    variantColor: line.variantColor,
    variantSku: line.variantSku,
    ...(line.variantSizeId
      ? { variantSizeId: line.variantSizeId, variantSize: line.variantSize, variantSizeSku: line.variantSizeSku }
      : {}),
  };
}

function numberFromText(value: string): number {
  return Math.max(0, parseAmount(value) ?? 0);
}

function safePersistenceErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z][A-Za-z0-9_-]*)?$/.test(code)
    ? code
    : undefined;
}

function quantityFromText(value: string): number | null {
  const quantity = parseAmount(value);
  return quantity != null && Number.isSafeInteger(quantity) && quantity > 0 ? quantity : null;
}

// "T00:00:00" is load-bearing: a bare yyyy-mm-dd parses as UTC and shows the
// previous day in Mexico (UTC-6) — the same trap OrderCard documents.
function formatPlanDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "numeric" });
}

export function OrderForm({
  order,
  isNew = false,
  onDone,
  onCancel,
}: {
  order: Order;
  isNew?: boolean;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const { state, activeStore, upsertOrder, applyDeliveryReconciliation, draftOwnerId } = useStore();
  const toast = useToast();
  // #886 inc.2: capture state for the authorized reconciliation of one
  // discrepant cancellation confirmation — the owner states the REAL final
  // quantities and the resulting financial adjustment; the trusted callable
  // writes the append-only trail (the original evidence is never rewritten).
  const [reconciliationDraft, setReconciliationDraft] = useState<{
    confirmationId: string;
    confirmed: string[];
    amount: string;
    note: string;
  } | null>(null);
  const [reconciliationBusy, setReconciliationBusy] = useState(false);
  const openDeliveryReconciliation = (record: CancelDeliveryConfirmation) => {
    setReconciliationDraft({
      confirmationId: record.id,
      confirmed: record.lines.map((line) => String(line.confirmed)),
      amount: "",
      note: "",
    });
  };
  const submitDeliveryReconciliation = async (record: CancelDeliveryConfirmation) => {
    const draft = reconciliationDraft;
    if (!draft || draft.confirmationId !== record.id || reconciliationBusy) return;
    if (!draft.note.trim()) {
      toast.error("Escribe el motivo de la reconciliación.");
      return;
    }
    const lines = record.lines.map((line, index) => ({
      productId: line.productId,
      ...(line.variantId ? { variantId: line.variantId } : {}),
      ...(line.variantSizeId ? { variantSizeId: line.variantSizeId } : {}),
      confirmed: Math.max(0, Math.round(parseAmount(draft.confirmed[index] ?? String(line.confirmed)) || 0)),
      recorded: line.recorded,
      pending: line.pending,
    }));
    const amountCents = moneyToCents(parseAmount(draft.amount) || 0);
    if (!Number.isFinite(amountCents)) {
      toast.error("El ajuste financiero no es válido.");
      return;
    }
    setReconciliationBusy(true);
    try {
      await applyDeliveryReconciliation(order, record.id, { lines, amountCents, note: draft.note.trim() });
      setReconciliationDraft(null);
      toast.success("Reconciliación registrada; la excepción queda cerrada con evidencia.");
    } catch (error: unknown) {
      const message = error instanceof Error && error.message ? error.message : "No se pudo registrar la reconciliación.";
      toast.error(message);
    } finally {
      setReconciliationBusy(false);
    }
  };
  const operationalCaptureEnabled = isDevelopmentIncidentCaptureEnabled(import.meta.env.DEV, import.meta.env.VITE_FIREBASE_PROJECT_ID, import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true");
  const operationalSession = useRef(`ses_${crypto.randomUUID().replace(/-/g, "")}`);
  const operationalContext = useRef(createIncidentContext("order", order.storeId, operationalSession.current));
  const operationalStartedAt = useRef(performance.now());
  const operationalSequence = useRef(0);
  const operationalAttempts = useRef(0);
  const saveStartedAt = useRef<number | null>(null);
  const operationalQueue = useRef<OperationalEvent[]>([]);
  const openTraceRecorded = useRef(false);
  const recordOperational = (event: Omit<OperationalEvent, "sequence" | "elapsedMs">) => {
    if (!operationalCaptureEnabled) return;
    const validation = event.type === "order_validation_rejected";
    operationalQueue.current.push({ ...event, ...(validation ? { stage: "validation" as const, errorCode: `validation.order.${event.reason ?? "invalid_fields"}` } : {}), sequence: ++operationalSequence.current, elapsedMs: Math.max(0, Math.round(performance.now() - operationalStartedAt.current)) });
    if (operationalQueue.current.length >= 8) void flushOperational();
  };
  const flushOperational = async () => {
    if (!operationalCaptureEnabled) return;
    const events = operationalQueue.current.splice(0, 25);
    await reportOperationalEvents(operationalContext.current, operationalSession.current, events);
  };
  useEffect(() => {
    const flushOnExit = () => { void flushOperational(); };
    window.addEventListener("pagehide", flushOnExit);
    return () => {
      window.removeEventListener("pagehide", flushOnExit);
      void flushOperational();
    };
    // This listener only flushes already-created operational events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const isTiered = activeStore?.type === "inventory_tiered";
  const tiers = tiersForStore(activeStore);
  const defaultPriceTier = defaultTier(activeStore)?.id ?? tiers[0]?.id;
  const customers = activeStore ? customersForStore(state.customers, activeStore.id) : [];
  const products = activeStore ? state.products.filter((p) => p.storeId === activeStore.id) : [];
  const initialItems = orderItems(order);
  // Offline draft (E1): restore a capture interrupted by a lost connection or
  // an accidental close — clearly labeled, discardable, and never restored over
  // a newer save from another device.
  const draftKey = useMemo(() => orderDraftKey(order.storeId, order.id, isNew, draftOwnerId), [order.storeId, order.id, isNew, draftOwnerId]);
  const draftCandidate = useMemo(() => loadOrderDraft(draftKey, order, true), [draftKey]);
  const completedDraft = !isNew && !!draftCandidate?.mutationId && draftCandidate.mutationId === order.lastMutationId;
  const restoredDraft = useMemo(() => completedDraft ? null : loadOrderDraft(draftKey, order, isNew), [draftKey]); // once per editor mount
  const [conflictingDraft, setConflictingDraft] = useState(() =>
    !isNew && !restoredDraft && !completedDraft ? draftCandidate : null
  );
  useEffect(() => {
    if (completedDraft && !clearOrderDraft(draftKey)) toast.error("No se pudo borrar el borrador de este dispositivo.");
    // The candidate is evaluated once, when the editor opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);
  const [draftRestored, setDraftRestored] = useState(!!restoredDraft);
  useEffect(() => {
    if (!openTraceRecorded.current) {
      openTraceRecorded.current = true;
      recordOperational({ type: isNew ? "order_create_opened" : "order_edit_opened" });
      if (restoredDraft) recordOperational({ type: "order_draft_restored" });
    }
    // Initial editor state is one operation trace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [lines, setLines] = useState<DraftLine[]>(() =>
    restoredDraft?.lines as DraftLine[] ?? (initialItems.length ? initialItems.map(lineFromItem) : [lineFromItem()])
  );
  const actionBarRef = useRef<HTMLDivElement | null>(null);
  const actionSpacerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const actionBar = actionBarRef.current;
    const spacer = actionSpacerRef.current;
    if (!actionBar || !spacer) return;
    const measure = () => {
      spacer.style.height = `${actionBar.getBoundingClientRect().height + 16}px`;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(actionBar);
    return () => observer.disconnect();
  }, []);
  const [customerId, setCustomerId] = useState(restoredDraft?.customerId ?? order.customerId);
  const partnerLocked = !!order.partner && !isNew && !editableQuote(order);
  const [partnerPercent, setPartnerPercent] = useState(() =>
    partnerLocked ? partnerPercentText(order.partner?.percentMicros)
      : restoredDraft?.partnerPercent ?? partnerPercentText(!isNew && customerId === order.customerId
        ? order.partner?.percentMicros : customers.find(c => c.id === customerId)?.partnerPercentMicros));
  const [customerQuery, setCustomerQuery] = useState(
    () => restoredDraft?.customerQuery ?? customers.find((c) => c.id === order.customerId)?.name ?? ""
  );
  const hasPaymentEvidence = order.inheritedDepositMaterialized === true || typeof order.paymentsReceivedCents === "number";
  // #271 (PO 2026-11-09): lowering the anticipo with payment evidence needs a
  // SIGNED motive — a silent edit erased real money from the view.
  const [depositCorrectionNote, setDepositCorrectionNote] = useState("");
  // #914: correcting a line price on a delivered/paid order needs the SAME
  // signed motive — the correction lands as append-only evidence.
  const [priceCorrectionNote, setPriceCorrectionNote] = useState("");
  // #915: correcting a DELIVERED line's cost needs the SAME signed motive —
  // the correction lands as append-only `costCorrections` evidence.
  const [costCorrectionNote, setCostCorrectionNote] = useState("");
  // #915: removing the pending remainder of a PARTIALLY delivered line needs
  // its signed motive — the closure lands as append-only `lineClosures`
  // evidence with the freed pieces and the lower saldo it produces.
  const [lineClosureNote, setLineClosureNote] = useState("");
  // #915: the per-line cost editor (cost is catalog data, so the ordinary
  // editor never captures it — the correction is an explicit action).
  const [costEditKey, setCostEditKey] = useState<string | null>(null);
  const [costEditText, setCostEditText] = useState("");
  const orderHasDeliveryEvidence = (order.deliveries?.length ?? 0) > 0;
  const savedUnitPrices = useMemo(() => {
    const saved = new Map<string, number>();
    for (const item of orderItems(order)) {
      if (item.lineId) saved.set(item.lineId, item.unitPrice);
    }
    return saved;
  }, [order]);
  // Live draft-vs-saved repricing detection (the same lineId match the
  // transaction uses), so the motive prompt appears the moment a price moves.
  const priceCorrectionPending = (orderHasDeliveryEvidence || hasPaymentEvidence)
    && lines.some((line) => line.lineId != null
      && savedUnitPrices.has(line.lineId)
      && numberFromText(line.unitPriceText) !== savedUnitPrices.get(line.lineId));
  // #915: same live detection for a recosted delivered line — the motive
  // prompt appears the moment a cost moves (the transaction re-derives the
  // change against the FRESH doc; this is fast feedback, never the authority).
  const savedUnitCosts = useMemo(() => {
    const saved = new Map<string, number>();
    for (const item of orderItems(order)) {
      if (item.lineId != null) saved.set(item.lineId, item.cost ?? 0);
    }
    return saved;
  }, [order]);
  const costCorrectionPending = orderHasDeliveryEvidence
    && lines.some((line) => line.lineId != null
      && savedUnitCosts.has(line.lineId)
      && (numberFromText(line.costText) ?? 0) !== savedUnitCosts.get(line.lineId));
  const [deposit, setDeposit] = useState(hasPaymentEvidence ? String(order.deposit ?? 0) : restoredDraft?.deposit ?? String(order.deposit ?? 0));
  // #165 installment capture. Nothing is defaulted: the count, the frequency
  // and the first due date are the operator's agreement, per order.
  const [installmentsOn, setInstallmentsOn] = useState(
    restoredDraft?.installmentsOn ?? !!order.installments
  );
  const [cuotasText, setCuotasText] = useState(
    restoredDraft?.cuotasText ?? (order.installments ? String(order.installments.count) : "")
  );
  const [frequency, setFrequency] = useState<InstallmentFrequency | "">(
    (restoredDraft?.frequency as InstallmentFrequency | undefined) ?? order.installments?.frequency ?? ""
  );
  const [firstDueDate, setFirstDueDate] = useState(
    restoredDraft?.firstDueDate ?? order.installments?.firstDueDate ?? ""
  );
  const [promisedDate, setPromisedDate] = useState(restoredDraft?.promisedDate ?? order.promisedDate ?? "");
  // #773: declared once at creation (the field renders only for new orders).
  const [commercialDate, setCommercialDate] = useState(restoredDraft?.commercialDate ?? "");
  const [orderStatus, setOrderStatus] = useState<OrderStatus>(
    restoredDraft?.orderStatus ?? effectiveOrderStatus(order)
  );
  const [notes, setNotes] = useState(restoredDraft?.notes ?? order.notes ?? "");
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  // R9 (PO 2026-11-03): delivering with an uncovered saldo waits here for the
  // operator's explicit confirmation; the confirmed save records the evidence.
  const [pendingDeliveryCents, setPendingDeliveryCents] = useState<number | null>(null);
  // #552: the canonical version a conflicted save answered with — shown in a
  // read-only dialog so the operator can review it WITHOUT losing her
  // capture (the form below stays open and editable).
  const [savedVersion, setSavedVersion] = useState<{ order: Order; kind: "already-saved" | "stale" } | null>(null);
  // #886: the delivery confirmation at cancellation — the drafted save waits
  // here while the operator says what actually left the shelf (default 0).
  // `armed` is the explicit second step that acknowledges a discrepancy
  // against the recorded evidence (same arm-to-confirm discipline as #474).
  const [cancelConfirm, setCancelConfirm] = useState<null | {
    rows: CancelDeliveryDimensionRow[];
    values: Record<string, string>;
    armed: boolean;
  }>(null);
  const cancelSaveRef = useRef<Order | null>(null);
  const pendingOrderRef = useRef<Order | null>(null);
  // #271: the delivery-with-balance retry replays the SAME save — the deposit
  // correction motive must survive it.
  const pendingDepositNoteRef = useRef<string | null>(null);
  const savingRef = useRef(false);
  const expectedRevision = useRef(restoredDraft?.expectedRevision !== undefined ? restoredDraft.expectedRevision : isNew ? null : (order.revision ?? 0));
  const mutationId = useRef(restoredDraft?.mutationId ?? uid("mutation"));
  const mutationPayload = useRef(restoredDraft?.mutationPayload ?? "");
  const draftSaved = useRef(!!restoredDraft);
  const draftTraceOutcome = useRef<"none" | "saved" | "failed">("none");
  const loadedUpdatedAt = useRef(restoredDraft?.orderUpdatedAt ?? order.updatedAt);

  // Persist the draft on every real change. The first-render snapshot doubles
  // as the baseline: an untouched editor never (re)writes a draft, so simply
  // opening an order never raises the "recovered draft" banner next time.
  const snapshotDraft = () =>
    JSON.stringify({ orderUpdatedAt: loadedUpdatedAt.current, orderId: restoredDraft?.orderId ?? order.id, orderCreatedAt: restoredDraft?.orderCreatedAt ?? order.createdAt, expectedRevision: expectedRevision.current, mutationId: mutationId.current, mutationPayload: mutationPayload.current, customerId, customerQuery, partnerPercent, lines, deposit, promisedDate, commercialDate, orderStatus, notes, installmentsOn, cuotasText, frequency, firstDueDate });
  const baselineSnapshot = useRef(snapshotDraft());
  const discardedDraft = useRef(false);
  useEffect(() => {
    const current = snapshotDraft();
    if (conflictingDraft) return;
    if (discardedDraft.current) {
      discardedDraft.current = false;
      baselineSnapshot.current = current;
      return;
    }
    if (current === baselineSnapshot.current) return; // untouched
    draftSaved.current = saveOrderDraft(draftKey, {
      ...(JSON.parse(current) as Omit<OrderDraftSnapshot, "savedAt">),
      savedAt: new Date().toISOString(),
    });
    if (draftSaved.current && draftTraceOutcome.current !== "saved") {
      draftTraceOutcome.current = "saved";
      recordOperational({ type: "order_draft_saved" });
    } else if (!draftSaved.current && draftTraceOutcome.current !== "failed") {
      draftTraceOutcome.current = "failed";
      recordOperational({ type: "order_draft_save_failed", reason: "draft_storage_unavailable" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, customerId, customerQuery, partnerPercent, lines, deposit, promisedDate, commercialDate, orderStatus, notes, installmentsOn, cuotasText, frequency, firstDueDate, conflictingDraft]);

  function discardDraft() {
    if (!clearOrderDraft(draftKey)) {
      toast.error("No se pudo descartar el borrador en este dispositivo.");
      return;
    }
    discardedDraft.current = true;
    setDraftRestored(false);
    setLines(initialItems.length ? initialItems.map(lineFromItem) : [lineFromItem()]);
    setCustomerId(order.customerId);
    setPartnerPercent(partnerPercentText(order.partner?.percentMicros));
    setCustomerQuery(customers.find((c) => c.id === order.customerId)?.name ?? "");
    setDeposit(String(order.deposit ?? 0));
    setInstallmentsOn(!!order.installments);
    setCuotasText(order.installments ? String(order.installments.count) : "");
    setFrequency(order.installments?.frequency ?? "");
    setFirstDueDate(order.installments?.firstDueDate ?? "");
    setPromisedDate(order.promisedDate ?? "");
    setCommercialDate("");
    setOrderStatus(effectiveOrderStatus(order));
    setNotes(order.notes ?? "");
  }

  // OLI-011 (#91): the fresh line lands on TOP and takes the focus — Fer
  // captures 40–50 lines per order without scrolling or reaching for the mouse.
  const newProductInput = useRef<HTMLInputElement | null>(null);
  const focusNewLine = useRef(false);

  useLayoutEffect(() => {
    if (!focusNewLine.current) return;
    focusNewLine.current = false;
    const input = newProductInput.current;
    input?.focus({ preventScroll: true });
    input?.scrollIntoView?.({ block: "center", behavior: "auto" });
  }, [lines]);

  function addLine() {
    focusNewLine.current = true;
    // Capture order stays stable in the data (first captured = first saved);
    // only the VIEW is a stack — the fresh line renders on top (see below).
    const fresh = lineFromItem();
    setEnteringKey(fresh.key);
    setLines((current) => [...current, fresh]);
  }

  // OLI-008 (#92): the customer's assigned tier drives automatic pricing;
  // manually-priced lines keep their price (priceSource === "manual").
  const [pendingCustomer, setPendingCustomer] = useState<Customer | null>(null);
  const [orderTierOverride, setOrderTierOverride] = useState("");
  // #701: a rejected tier recommendation stays hidden while the commercial
  // condition holds; it returns when the condition is lost and regained.
  const [dismissedTierRec, setDismissedTierRec] = useState<string | null>(null);
  const selectedCustomer = customers.find((customer) => customer.id === customerId);
  const isPartner = !isNew && customerId === order.customerId ? !!order.partner : selectedCustomer?.segment === "partner";
  const percentMicros = isPartner ? parsePartnerPercent(partnerPercent) : undefined;
  const rateInvalid = isPartner && percentMicros === undefined;
  const assignedTier = selectedCustomer?.assignedPriceTierId;
  const missingTier = !partnerLocked && isTiered && !!assignedTier && !tiers.some((tier) => tier.id === assignedTier) && !orderTierOverride;
  const currentTier = orderTierOverride || assignedTier || defaultPriceTier;

  /** #467: the effective price for a line's tier — the VARIANT's own map when
   * the line carries a color (a color with own prices and a missing level is
   * SIN precio: never the design's figure), the design's map otherwise.
   * undefined = sin precio (the line empties for manual capture). */
  function effectiveLinePrice(
    product: Product | undefined,
    line: Pick<DraftLine, "variantId">,
    tierId: string
  ): number | undefined {
    if (!product) return undefined;
    const variant = line.variantId ? product.variants?.find((v) => v.id === line.variantId) : undefined;
    if (variant) return variantEffectivePrice(variant, tierId, product);
    const price = product.prices?.[tierId];
    return price !== undefined && price > 0 ? price : undefined;
  }

  function applyCustomer(customer: Customer, reprice: boolean) {
    const tier = customer.assignedPriceTierId ?? defaultPriceTier;
    const tierAvailable = !isTiered || tiers.some((candidate) => candidate.id === tier);
    if (reprice) setLines((current) => current.map((line) => {
      if (line.priceSource !== "automatic" || !line.productId) return line;
      const product = products.find((item) => item.id === line.productId);
      const price = isTiered ? (tierAvailable ? effectiveLinePrice(product, line, tier ?? "") : undefined) : product?.price;
      return { ...line, priceTier: isTiered ? tier : undefined, unitPriceText: price == null ? "" : String(price), unitPrice: price ?? 0 };
    }));
    setOrderTierOverride("");
    setDismissedTierRec(null); // #701: a new customer reevaluates the recommendation.
    setPartnerPercent(partnerPercentText(!isNew && customer.id === order.customerId
      ? order.partner?.percentMicros : customer.partnerPercentMicros));
    setCustomerId(customer.id);
    setCustomerQuery(customer.name);
    setPendingCustomer(null);
  }

  function chooseCustomer(customer: Customer) {
    // #915 (decisión PO): la clienta queda fija desde el primer guardado —
    // solo se elige o cambia antes de guardar por primera vez. Cubre también
    // los pedidos con acuerdo de partner que antes tenían su propio mensaje.
    if (!isNew && customer.id !== order.customerId) {
      toast.error("La clienta queda fija desde el primer guardado del pedido.");
      setCustomerQuery(selectedCustomer?.name ?? "");
      return;
    }
    if (customer.id === customerId) { setCustomerQuery(customer.name); return; }
    if (customerId && lines.some((line) => line.productName.trim())) setPendingCustomer(customer);
    else applyCustomer(customer, true);
  }

  function resolveMissingTier(tier: string) {
    setOrderTierOverride(tier);
    setLines((current) => current.map((line) => {
      if (line.priceSource !== "automatic" || !line.productId) return line;
      const price = effectiveLinePrice(products.find((product) => product.id === line.productId), line, tier);
      return { ...line, priceTier: tier, unitPriceText: price == null ? "" : String(price), unitPrice: price ?? 0 };
    }));
  }

  // #701: apply a content-qualified tier to every automatic line in one
  // coherent action (same repricing rule as applyCustomer/resolveMissingTier).
  // Manual prices survive; lines without the tier's price go «Por confirmar».
  function applyRecommendedTier(tierId: string) {
    resolveMissingTier(tierId);
    setDismissedTierRec(null);
  }

  // OLI-012 (#93): category review mode with per-line focus recovery.
  const [reviewing, setReviewing] = useState(false);
  // The just-added line plays the theme's riseIn entrance once (mount only).
  const [enteringKey, setEnteringKey] = useState<string | null>(null);
  const [focusLine, setFocusLine] = useState<string | null>(() => {
    const id = window.history.state?.closeLineId;
    return id ? lines.find(line => line.lineId === id)?.key ?? null : null;
  });
  // #325: shortage hops land on the QUANTITY input — that is where Fer fixes
  // the faltante; review-mode "Editar" jumps keep the product selector.
  const [focusPrefersQuantity, setFocusPrefersQuantity] = useState(false);
  const productInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const quantityInputs = useRef<Record<string, HTMLInputElement | null>>({});
  useLayoutEffect(() => {
    if (reviewing || !focusLine) return;
    const input = (focusPrefersQuantity ? quantityInputs.current[focusLine] : undefined) ?? productInputs.current[focusLine];
    input?.focus({ preventScroll: true });
    input?.scrollIntoView?.({ block: "center", behavior: "auto" });
    setFocusLine(null);
    setFocusPrefersQuantity(false);
  }, [reviewing, focusLine, focusPrefersQuantity]);

  const customerOptions = customers.map((customer) => ({
    value: customer.id,
    label: customer.name,
    detail: customer.phone ?? customer.instagram,
    keywords: [customer.phone, customer.instagram].filter(Boolean).join(" "),
  }));
  const productOptions = products.map((product) => {
    const price = isTiered ? product.prices?.[currentTier ?? ""] : product.price;
    const colors = product.variants?.map((variant) => variant.color).filter(Boolean) ?? [];
    return {
      value: product.id,
      label: product.name,
      detail: [
        product.sku,
        colors.length > 0 ? `Colores: ${colors.join(", ")}` : "",
        product.status === "archived" ? "Archivado" : "",
        price == null ? "Sin precio" : formatMoney(price),
        isTiered && typeof product.quantityOnHand === "number" ? `Existencia ${product.quantityOnHand}` : "",
      ].filter(Boolean).join(" · "),
      keywords: [product.sku, product.category, ...colors, ...(product.variants ?? []).map((variant) => variant.sku)].filter(Boolean).join(" "),
    };
  });
  const totals = useMemo(() => {
    try {
      if (rateInvalid) return null;
      const draft = {
        ...order,
        // Invalid draft quantities contribute nothing to the estimate, while
        // valid lines preserve the exact variant dimensions selected by #461.
        items: lines.flatMap((line) => {
          const quantity = quantityFromText(line.quantityText);
          if (quantity == null) return [];
          return [{
            productId: line.productId,
            ...(line.thirdPartyCollection ? { thirdPartyCollection: true as const } : {}),
            ...lineDimensionFields(line),
            productName: line.productName,
            quantity,
            priceTier: line.priceTier,
            unitPrice: numberFromText(line.unitPriceText),
            subtotal: orderAmountCents(numberFromText(line.unitPriceText), quantity) / 100,
            cost: line.cost,
          }];
        }),
        deposit: numberFromText(deposit),
      };
      const partner = percentMicros === undefined ? undefined : partnerAgreement(draft.items, percentMicros);
      const summary = orderTotals({ ...draft, partner });
      const netCents = orderDebtCents({ ...draft, partner });
      return { ...summary, partner, netCents };
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  }, [deposit, lines, order, percentMicros, rateInvalid]);
  const draftPieces = useMemo(() => {
    let pieces = 0;
    for (const line of lines) {
      const quantity = quantityFromText(line.quantityText);
      if (quantity == null) continue;
      pieces += quantity;
      if (!Number.isSafeInteger(pieces)) return null;
    }
    return pieces;
  }, [lines]);
  // #701: content-qualified tier recommendation from the SHARED qualification
  // rules of the public cart (tierQualifies via orderTierRecommendation) — the
  // draft's lines reduced to what qualification needs. Recommendation only:
  // prices never change without the operator's explicit confirmation.
  const tierRecommendation = useMemo(() => {
    if (!isTiered) return null;
    const cartLines: CartQtyLine[] = lines.flatMap((line) => {
      const quantity = quantityFromText(line.quantityText);
      const product = line.productId ? products.find((item) => item.id === line.productId) : undefined;
      if (quantity == null || !product) return [];
      const unitPrices: Record<string, number> = {};
      for (const tier of tiers) {
        const price = effectiveLinePrice(product, line, tier.id);
        if (price != null) unitPrices[tier.id] = price;
      }
      return [{ qty: quantity, unitPrices }];
    });
    return orderTierRecommendation(tiers, cartLines, currentTier);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effectiveLinePrice is a stable pure helper.
  }, [isTiered, lines, products, tiers, currentTier]);
  const recommendedTier = tierRecommendation ? tiers.find((tier) => tier.id === tierRecommendation.tierId) : undefined;
  const recommendationKey = tierRecommendation && recommendedTier ? `${tierRecommendation.direction}:${tierRecommendation.tierId}` : null;
  // Losing the condition clears the dismissal, so regaining it re-offers.
  useEffect(() => {
    if (!recommendationKey) setDismissedTierRec(null);
  }, [recommendationKey]);
  const showTierRecommendation = !partnerLocked && !!(tierRecommendation && recommendedTier && dismissedTierRec !== recommendationKey);
  // Lines that would stay «Por confirmar» after applying: the banner must say
  // so BEFORE the operator confirms (never a silent partial mass application).
  const recommendationMissingPrices = useMemo(() => {
    if (!showTierRecommendation || !recommendedTier) return 0;
    return lines.filter((line) => line.priceSource === "automatic" && line.productId
      && effectiveLinePrice(products.find((item) => item.id === line.productId), line, recommendedTier.id) == null).length;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effectiveLinePrice is a stable pure helper.
  }, [showTierRecommendation, recommendedTier, lines, products]);
  // #309 + #325: per-line shortage from the SHARED canonical derivation —
  // PROJECTED onto the draft in progress. The SAVED order's holds return to
  // the shelf first, and the gate uses the DRAFT's lifecycle state: a draft
  // being cancelled holds nothing and must not read as shortage (review P2).
  // Editor summary, line badges and, after Guardar, the card's "Faltan N"
  // badge all show the SAME totals — and the faltante appears the moment Fer
  // raises a line, not after saving. The FIRST line with pieces claims the
  // dimension's FULL missing count. Observability only; never mutates.
  const draftWillHold = useMemo(
    () => orderWillHoldPieces({ ...order, orderStatus }),
    [order, orderStatus]
  );
  // #368: lines that sustain an incident carry its story — the save rejects
  // changes to them, so the link must be VISIBLE on the line, not discovered
  // at save time. #560: a «Sin cambio» close without executed facts releases
  // the line — the badge (and its "cannot remove" promise) must go with it.
  const incidentLines = useMemo(() => {
    const byLine = new Map<string, OrderIncident>();
    for (const incident of order.incidents ?? []) {
      if (incident.lineId && !incidentClosedNoChange(incident)) byLine.set(incident.lineId, incident);
    }
    return byLine;
  }, [order.incidents]);
  // #584: delivered pieces per draft line — the evidence must be VISIBLE on
  // the line (same contract as incident lines), not discovered at save time.
  // Dimension-keyed: a line shows the delivered count of its product+variant.
  const deliveredByLine = useMemo(() => {
    const delivered = deliveredByDimension(order);
    const byLine = new Map<string, number>();
    if (delivered.size === 0) return byLine;
    for (const line of lines) {
      if (!line.productId) continue;
      const quantity = delivered.get(stockDimensionKey(line.productId, line.variantId, line.variantSizeId)) ?? 0;
      if (quantity > 0) byLine.set(line.key, quantity);
    }
    return byLine;
  }, [lines, order]);
  // #915: a closure is pending when a partially delivered dimension's draft
  // quantity drops to exactly its delivered count (the removal the × button
  // now performs). Dimension-aggregated, the same base the transaction
  // judges — this is fast feedback for the motive prompt, never the authority.
  const lineClosurePending = useMemo(() => {
    if (!orderHasDeliveryEvidence) return false;
    const delivered = deliveredByDimension(order);
    if (delivered.size === 0) return false;
    const saved = new Map<string, number>();
    for (const item of orderItems(order)) {
      if (!item.productId) continue;
      const key = stockDimensionKey(item.productId, item.variantId, item.variantSizeId);
      saved.set(key, (saved.get(key) ?? 0) + item.quantity);
    }
    const current = new Map<string, number>();
    for (const line of lines) {
      if (!line.productId) continue;
      const key = stockDimensionKey(line.productId, line.variantId, line.variantSizeId);
      current.set(key, (current.get(key) ?? 0) + (quantityFromText(line.quantityText) ?? 0));
    }
    for (const [key, deliveredQuantity] of delivered) {
      if ((saved.get(key) ?? 0) > deliveredQuantity && (current.get(key) ?? 0) === deliveredQuantity) return true;
    }
    return false;
  }, [lines, order, orderHasDeliveryEvidence]);
  const lineShortage = useMemo(
    () =>
      attributeProjectedShortageToLines(
        lines.map((line) => ({
          key: line.key,
          ...(line.productId ? { productId: line.productId } : {}),
          ...(line.variantId ? { variantId: line.variantId } : {}),
          ...(line.variantSizeId ? { variantSizeId: line.variantSizeId } : {}),
          quantity: quantityFromText(line.quantityText) ?? 0,
        })),
        order,
        draftWillHold,
        products
      ),
    [lines, order, draftWillHold, products]
  );
  const shortagePieces = [...lineShortage.values()].reduce((sum, missing) => sum + missing, 0);
  // #325: "Ver faltantes" hops through EVERY short line, advancing from the
  // LAST visited one. Fixing a line removes it from the list; advancing from
  // the last VISITED line (instead of a plain counter) never skips an
  // unvisited one (review P3).
  const shortageKeys = lines.filter((line) => (lineShortage.get(line.key) ?? 0) > 0).map((line) => line.key);
  const [lastShortageKey, setLastShortageKey] = useState<string | null>(null);
  const focusNextShortage = () => {
    if (shortageKeys.length === 0) return;
    const lastIndex = lastShortageKey ? shortageKeys.indexOf(lastShortageKey) : -1;
    const next = shortageKeys[(lastIndex + 1) % shortageKeys.length];
    setLastShortageKey(next);
    setFocusPrefersQuantity(true);
    setFocusLine(next);
  };
  // The label reports the stop the LAST click landed on (or the first one
  // before any click) — not the next stop, which read as "already saw both".
  // When the visited line was just fixed (no longer short) the position falls
  // back to 1 — "(0/N)" would read as if nothing were left.
  const visitedIndex = lastShortageKey ? shortageKeys.indexOf(lastShortageKey) : -1;
  const shortageStop = visitedIndex > -1 ? visitedIndex + 1 : 1;
  const firstShortageKey = shortageKeys[0];

  // Full-cost profit preview (FER-03): precio − costo − gastos de venta por
  // pieza. Only lines with content enter the estimate; an empty placeholder
  // line is not "sin costo". An unsafe amount throws RangeError here too —
  // swallow it exactly like `totals` does so the form stays mounted and the
  // existing warning (plus the disabled Guardar) covers the operator.
  const profitView = useMemo(() => {
    try {
      const breakdown = itemsProfitBreakdown(
        lines
          .filter((line) => (line.productId || line.productName.trim()) && quantityFromText(line.quantityText) != null)
          .map((line) => ({
            ...(line.thirdPartyCollection ? { thirdPartyCollection: true as const } : {}),
            ...(line.productId ? { productId: line.productId } : {}),
            ...lineDimensionFields(line),
            productName: line.productName,
            quantity: quantityFromText(line.quantityText) ?? 0,
            unitPrice: numberFromText(line.unitPriceText),
            subtotal: 0,
            ...(line.cost != null && line.cost >= 0 ? { cost: line.cost } : {}),
          })),
        order.storeId,
        state.purchases,
      );
      if (!isPartner) return breakdown;
      const profitCents = breakdown.profitCents === null || breakdown.linesWithoutCost || !totals?.partner
        ? null : breakdown.profitCents - totals.partner.commissionCents;
      return { ...breakdown, profitCents };
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  }, [lines, order.storeId, state.purchases, totals, isPartner]);

  // #165: the agreement preview — derived live from the order total ÷ cuotas
  // with exact cents, dates derived from the first due date + frequency. Shown
  // BEFORE saving so the operator confirms exactly what was agreed.
  const planPreview = useMemo(() => {
    if (!installmentsOn || !totals) return null;
    try {
      const input = validateInstallmentPlanInput({
        countText: cuotasText,
        frequency,
        firstDueDate,
        totalCents: totals.netCents,
      });
      const amounts = splitInstallmentCents(totals.netCents, input.count);
      return {
        ...input,
        amounts,
        dueDates: amounts.map((_, i) => installmentDueDate(input.firstDueDate, input.frequency, i)),
      };
    } catch {
      return null; // incomplete capture: no preview, no invented agreement
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installmentsOn, cuotasText, frequency, firstDueDate, totals?.netCents]);

  function updateLine(key: string, patch: Partial<DraftLine>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }

  /** #915: apply the operator's corrected cost to a delivered line's draft
   * snapshot. The save re-derives the change against the fresh doc, demands
   * the motive and appends the signed costCorrections entry — this only
   * stages the correction in the editor. */
  function applyCostCorrection(line: DraftLine) {
    const cost = parseAmount(costEditText);
    if (cost == null || cost < 0) {
      toast.error("Escribe el costo correcto por pieza (número mayor o igual a cero).");
      return;
    }
    updateLine(line.key, { cost, costText: String(cost) });
    setCostEditKey(null);
    setCostEditText("");
    toast.success("Costo corregido en el borrador; al guardar se registrará con tu motivo firmado.");
  }

  function selectProduct(line: DraftLine, product: Product | undefined) {
    if (!product) {
      updateLine(line.key, { productId: undefined, productName: line.productQuery.trim(), productQuery: line.productQuery });
      return;
    }
    recordOperational({ type: "order_product_selected", productId: product.id, productStatus: product.status ?? "published" });
    // #949 (PO 22-dic): an ORDINARY archived product is sellable in admin
    // orders (stock demand follows #930); only a RETIRED identity (fused into
    // a canonical ficha, #461) may not take reservations — point to the
    // canonical ficha instead.
    if (product.mergedInto) {
      recordOperational({ type: "order_validation_rejected", reason: "archived_product", productId: product.id, productStatus: product.status ?? "archived" });
      void flushOperational();
      toast.error("Esta ficha se fusionó en otra pieza; elige la ficha canónica en el catálogo.");
      return;
    }
    const manualTier = isTiered && line.priceSource === "manual" && !!line.priceTier;
    const priceTier = manualTier ? line.priceTier : currentTier;
    const tierPrice = isTiered ? product.prices?.[priceTier ?? ""] : product.price;
    // Missing tier → undefined forces manual capture (#92). A tier without a
    // configured price keeps the line's current price instead of dropping to
    // $0 (#93's fallback) — but never masks the missing-tier case.
    const currentPrice = numberFromText(line.unitPriceText);
    // #421: linking an ALREADY-CAPTURED line (no product yet) keeps the AGREED
    // price — the catalog price must never silently overwrite what Fer and the
    // clienta closed (repricing is a manual act). First link only: CHANGING an
    // existing link keeps main's behavior — the new product's catalog price
    // wins, and a residual price from the PREVIOUS product never leaks into
    // the new line (review MAYOR: a dropdown pick without typing kept the old
    // price silently, marked "manual").
    const firstLink = line.productId == null;
    // #467 (re-review, ruta #93): a per-COLOR design must never seed the line
    // with the DESIGN's price map — the color chosen next owns the price, and a
    // level the chosen color lacks must stay EMPTY (never the design's figure,
    // never a misleading manual badge). A price Fer actually TYPED is kept.
    // Tiered only: in non-tiered stores the base price IS the shared color
    // price (no per-color maps exist) — blocking it would strand the line
    // without any price (e2e #394 regression).
    const colorDesign = isTiered && (product.variants?.length ?? 0) > 0;
    const unitPrice = colorDesign
      ? currentPrice > 0 && line.priceSource === "manual" ? currentPrice : undefined
      : missingTier && !manualTier
        ? undefined
        : firstLink
          ? currentPrice > 0 ? currentPrice : tierPrice
          : tierPrice ?? (currentPrice > 0 ? currentPrice : undefined);
    const category = state.categories.find((item) => item.storeId === order.storeId && item.id === product.categoryIds?.[0]);
    const categorySnapshot = line.productId === product.id ? line.categorySnapshot : category ? { id: category.id, name: category.name } : undefined;
    updateLine(line.key, {
      thirdPartyCollection: undefined,
      productId: product.id,
      needsProductChoice: false,
      priceSource: manualTier || (firstLink && currentPrice > 0) ? "manual" : "automatic",
      // #124: the color choice belongs to the new product; a design sold by
      // color starts unchosen (mandatory) and per-color cost lands on pick.
      // #461: so does the talla — the exact combination is chosen per product.
      variantId: undefined,
      variantColor: undefined,
      variantSku: undefined,
      variantSizeId: undefined,
      variantSize: undefined,
      variantSizeSku: undefined,
      categorySnapshot,
      productName: product.name,
      productQuery: product.name,
      priceTier: isTiered ? priceTier : undefined,
      unitPrice: unitPrice ?? 0,
      unitPriceText: unitPrice == null ? "" : String(unitPrice),
      cost: product.cost,
      costText: product.cost == null ? "" : String(product.cost),
    });
  }

  /** #124: choosing the exact color — snapshots color/clave and adopts the
   * color's own cost (decision 2) while the price stays the design's. */
  function selectVariant(line: DraftLine, variantId: string) {
    const product = products.find((item) => item.id === line.productId);
    if (!product) return;
    const variant = product.variants?.find((v) => v.id === variantId);
    if (!variant) {
      updateLine(line.key, { variantId: undefined, variantColor: undefined, variantSku: undefined, variantSizeId: undefined, variantSize: undefined, variantSizeSku: undefined });
      return;
    }
    recordOperational({ type: "order_variant_selected", productId: product.id, variantId: variant.id, productStatus: product.status ?? "published" });
    // #467: selecting a color re-prices the AUTOMATIC line with the color's
    // EFFECTIVE price (own map or shared design price) — orders and catalog
    // read the same source. A sin-precio level empties the automatic price
    // (manual capture stays free); manual prices are never touched.
    let reprice: Partial<DraftLine> = {};
    // #467 (re-review): a manual-TIER line with NO typed price (tier chosen
    // before the product — ruta #93) also re-prices from the color; only a
    // price Fer actually typed stays untouched.
    const typedManual = line.priceSource === "manual" && numberFromText(line.unitPriceText) > 0;
    if (isTiered && (line.priceSource === "automatic" || !typedManual)) {
      const effective = variantEffectivePrice(variant, line.priceTier ?? currentTier ?? "", product);
      reprice = effective === undefined
        ? { unitPriceText: "", unitPrice: 0 }
        : { unitPriceText: String(effective), unitPrice: effective, priceSource: "automatic" };
    }
    updateLine(line.key, {
      variantId: variant.id,
      variantColor: variant.color,
      variantSku: variant.sku ?? (variant.skuSuffix ? `${product.sku ?? ""}-${variant.skuSuffix}` : undefined),
      // #461: a talla belongs to ITS color — changing the color never carries
      // the previous talla over (Plateado · 6 may not exist).
      variantSizeId: undefined,
      variantSize: undefined,
      variantSizeSku: undefined,
      ...(variant.cost != null ? { cost: variant.cost, costText: String(variant.cost) } : {}),
      ...reprice,
    });
  }

  /** #461: choosing the exact talla — snapshots talla and clave and adopts
   * the combination's OWN confirmed cost (it may differ from the color's). */
  function selectSize(line: DraftLine, sizeId: string) {
    const product = products.find((item) => item.id === line.productId);
    const variant = product?.variants?.find((v) => v.id === line.variantId);
    const size = variant?.sizes?.find((s) => s.id === sizeId);
    if (!product || !variant || !size) {
      updateLine(line.key, { variantSizeId: undefined, variantSize: undefined, variantSizeSku: undefined });
      return;
    }
    recordOperational({ type: "order_size_selected", productId: product.id, variantId: variant.id, sizeId: size.id, productStatus: product.status ?? "published" });
    updateLine(line.key, {
      variantSizeId: size.id,
      variantSize: size.size,
      variantSizeSku: size.sku ?? combinationSku(product.sku, variant, size),
      ...(size.cost != null ? { cost: size.cost, costText: String(size.cost) } : {}),
    });
  }

  function exactProductMatches(query: string) {
    const name = query.trim().toLocaleLowerCase("es-MX");
    return products.filter((product) => product.name.trim().toLocaleLowerCase("es-MX") === name);
  }

  function changeProductQuery(line: DraftLine, value: string) {
    const matches = exactProductMatches(value);
    const product = products.find((candidate) => candidate.id === value) ?? (matches.length === 1 ? matches[0] : undefined);
    if (product) {
      selectProduct(line, product);
      return;
    }
    updateLine(line.key, {
      thirdPartyCollection: undefined,
      productId: undefined,
      categorySnapshot: undefined,
      productName: value,
      productQuery: value,
      needsProductChoice: matches.length > 1,
      variantId: undefined,
      variantColor: undefined,
      variantSku: undefined,
      variantSizeId: undefined,
      variantSize: undefined,
      variantSizeSku: undefined,
      ...(line.productId ? { priceSource: "automatic", priceTier: undefined, unitPriceText: "", cost: undefined, costText: "" } : {}),
    });
  }

  function changeTier(line: DraftLine, value: string) {
    const product = products.find((candidate) => candidate.id === line.productId);
    // #467 (QA UX): the tier change re-prices through the SAME source as the
    // color choice — a color with own prices and a missing level is SIN
    // precio (empty for manual capture), never the design's figure. The
    // app-filled price is automatic: the "ajustado manualmente" badge only
    // ever marks prices a person actually typed.
    const unitPrice = isTiered ? effectiveLinePrice(product, line, value) : product?.price;
    updateLine(line.key, {
      priceTier: isTiered ? value : undefined,
      // A tier chosen BEFORE the product stays an explicit (manual-tier) line
      // so the product selection honors it; on a filled line the app fills
      // the price → automatic, and the manual badge only marks hand-typed
      // prices (#93 pre-select flow preserved).
      priceSource: line.productId ? "automatic" : "manual",
      unitPrice: unitPrice ?? 0,
      unitPriceText: unitPrice == null ? "" : String(unitPrice),
    });
  }

  async function submit() {
    if (savingRef.current || conflictingDraft) return;
    if (!totals) { recordOperational({ type: "order_validation_rejected", reason: "invalid_amount" }); void flushOperational(); toast.error("Revisa los importes o cantidades demasiado grandes."); return; }
    if (!customerId || customerQuery !== selectedCustomer?.name) { recordOperational({ type: "order_validation_rejected", reason: "missing_customer" }); void flushOperational(); toast.error("Elige una clienta para guardar el pedido.");
      return;
    }
    if (missingTier) {
      recordOperational({ type: "order_validation_rejected", reason: "missing_tier" }); void flushOperational();
      toast.error("Elige un nivel de precio disponible.");
      return;
    }
    // #124 (decisión 5): la venta identifica el color exacto — sin color no
    // se puede reservar la existencia correcta.
    for (const [index, line] of lines.entries()) {
      if (line.needsProductChoice && exactProductMatches(line.productQuery).length > 1) {
        recordOperational({ type: "order_validation_rejected", reason: "ambiguous_product" }); void flushOperational();
        toast.error(`Hay varias fichas con ese nombre. Elige el producto del artículo ${index + 1} en la lista.`);
        setFocusPrefersQuantity(false);
        setFocusLine(line.key);
        setReviewing(false);
        return;
      }
      const product = line.productId ? products.find((item) => item.id === line.productId) : undefined;
      if (product && isVariantProduct(product) && line.productId && !line.variantId) {
        recordOperational({ type: "order_validation_rejected", reason: "missing_variant", productId: product.id, productStatus: product.status ?? "published" }); void flushOperational();
        toast.error(`Elige el color del artículo ${index + 1} (${product.name}).`);
        return;
      }
      // #461 (decisión: la pieza se identifica por color y talla): a color that
      // sells by size needs its exact talla — without it no combination is
      // reserved and the sale could not discount the right shelf.
      if (product && lineNeedsSize(order, line, product)) {
        recordOperational({ type: "order_validation_rejected", reason: "missing_size", productId: product.id, variantId: line.variantId, productStatus: product.status ?? "published" }); void flushOperational();
        const variant = product.variants?.find((v) => v.id === line.variantId);
        toast.error(`Elige la talla del artículo ${index + 1} (${variant?.color ?? product.name}).`);
        return;
      }
    }
    const normalizedItems: OrderItem[] = partnerLocked ? orderItems(order) : [];
    for (const line of partnerLocked ? [] : lines) {
      const productName = line.productName.trim();
      const quantity = parseAmount(line.quantityText);
      const unitPrice = parseAmount(line.unitPriceText);
      if (!productName || !quantity || !Number.isSafeInteger(quantity) || quantity <= 0) {
        recordOperational({ type: "order_validation_rejected", reason: "invalid_quantity" }); void flushOperational();
        toast.error("Cada línea necesita un nombre y una cantidad entera positiva.");
        return;
      }
      if (unitPrice == null || unitPrice < 0) {
        recordOperational({ type: "order_validation_rejected", reason: "invalid_unit_price" }); void flushOperational();
        toast.error("Revisa los precios de las líneas.");
        return;
      }
      const cost = parseAmount(line.costText);
      // Persist the tier the SELECT showed (line.priceTier ?? default), so the
      // saved snapshot never disagrees with what was on screen.
      const tier = isTiered ? line.priceTier ?? currentTier : undefined;
      normalizedItems.push({
        // A new line adopts its draft key as its permanent identity; an edited
        // line keeps the lineId it was loaded with.
        lineId: line.lineId ?? line.key,
        ...(line.convertedFromProductId ? { convertedFromProductId: line.convertedFromProductId } : {}),
        ...(line.productId ? { productId: line.productId } : {}),
        ...(line.thirdPartyCollection ? { thirdPartyCollection: true as const } : {}),
        ...lineDimensionFields(line),
        priceSource: line.productId ? (line.priceSource ?? "manual") : "manual",
        ...(line.categorySnapshot ? { categorySnapshot: line.categorySnapshot } : {}),
        productName,
        quantity,
        ...(tier ? { priceTier: tier } : {}),
        unitPrice,
        subtotal: orderAmountCents(unitPrice, quantity) / 100,
        ...(cost != null ? { cost } : {}),
      });
    }
    if (deposit.trim() && parseAmount(deposit) == null) {
      recordOperational({ type: "order_validation_rejected", reason: "invalid_deposit" }); void flushOperational();
      toast.error("Revisa el anticipo.");
      return;
    }
    // #584: an edit may not strand delivery evidence — reject before saving
    // (same fail-closed contract as the incident guard; the transaction
    // re-checks against the saved doc for two-session safety).
    const deliveredStrandError = deliveryEvidenceError(order, normalizedItems);
    if (deliveredStrandError) {
      recordOperational({ type: "order_validation_rejected", reason: "delivery_evidence" }); void flushOperational();
      toast.error(deliveredStrandError);
      return;
    }
    // #333: "Entregado" is EARNED by delivery evidence, not typed by hand —
    // pieces still pending would become untrackable (review P2).
    if (
      orderStatus === "delivered" &&
      effectiveOrderStatus(order) !== "delivered" &&
      pendingDeliveries({ ...order, items: normalizedItems } as Order).length > 0
    ) {
      recordOperational({ type: "order_validation_rejected", reason: "pending_delivery" }); void flushOperational();
      toast.error("Quedan piezas sin registrar su entrega: usa el botón «Entregar» de la tarjeta para registrar qué recibió la clienta.");
      return;
    }
    if (hasPaymentEvidence && numberFromText(deposit) > (order.deposit ?? 0)) {
      recordOperational({ type: "order_validation_rejected", reason: "payment_evidence" }); void flushOperational();
      toast.error("El anticipo no puede subir cuando el pedido ya tiene cobros. Registra un cobro.");
      return;
    }
    const loweringWithEvidence =
      hasPaymentEvidence &&
      order.inheritedDepositMaterialized !== true &&
      numberFromText(deposit) < (order.deposit ?? 0);
    if (loweringWithEvidence && !depositCorrectionNote.trim()) {
      recordOperational({ type: "order_validation_rejected", reason: "deposit_correction_reason" }); void flushOperational();
      toast.error("Escribe el motivo de la corrección del anticipo: queda como registro firmado de quién, cuánto y por qué.");
      return;
    }
    // #914: repricing a line on a delivered or paid order needs its signed
    // motive — the correction lands as append-only evidence and the summary
    // above already shows the resulting total/received/saldo before saving.
    // The transaction re-derives the change against the FRESH doc, so this
    // pre-check is fast feedback, never the authority.
    if (
      (orderHasDeliveryEvidence || hasPaymentEvidence)
      && changedPriceLines(order, { items: normalizedItems }).length > 0
      && !priceCorrectionNote.trim()
    ) {
      recordOperational({ type: "order_validation_rejected", reason: "price_correction_reason" }); void flushOperational();
      toast.error("Escribe el motivo de la corrección del precio: queda como registro firmado de quién, de cuánto a cuánto y por qué.");
      return;
    }
    // #915: recosting a delivered line needs its signed motive — the
    // correction lands as append-only `costCorrections` evidence.
    if (
      orderHasDeliveryEvidence
      && changedCostLines(order, { items: normalizedItems }).length > 0
      && !costCorrectionNote.trim()
    ) {
      recordOperational({ type: "order_validation_rejected", reason: "cost_correction_reason" }); void flushOperational();
      toast.error("Escribe el motivo de la corrección del costo: queda como registro firmado de quién, de cuánto a cuánto y por qué.");
      return;
    }
    // #915: closing a partially delivered line (removing its pending
    // remainder) needs its signed motive — the closure lands as append-only
    // `lineClosures` evidence and the transaction re-derives the change
    // against the FRESH doc.
    if (
      orderHasDeliveryEvidence
      && closedDeliveredLines(order, normalizedItems).length > 0
      && !lineClosureNote.trim()
    ) {
      recordOperational({ type: "order_validation_rejected", reason: "line_closure_reason" }); void flushOperational();
      toast.error("Escribe el motivo del cierre de la línea: queda como registro firmado de quién, cuánto y por qué.");
      return;
    }
    // #165: validate the whole agreement before saving anything. Errors are
    // the operator's exact reason, in Spanish.
    let installments: Order["installments"];
    if (installmentsOn) {
      try {
        const input = validateInstallmentPlanInput({
          countText: cuotasText,
          frequency,
          firstDueDate,
          totalCents: totals.netCents,
        });
        installments = {
          ...input,
          // Preserve the original agreement moment across edits (evidence).
          agreedAt: order.installments?.agreedAt ?? new Date().toISOString(),
          agreedBy: order.installments?.agreedBy ?? draftOwnerId,
        };
      } catch (error) {
        recordOperational({ type: "order_validation_rejected", reason: "invalid_installment_plan" }); void flushOperational();
        toast.error(error instanceof Error ? error.message : "Revisa el plan de pagos.");
        return;
      }
    }
    // No separate down payment exists (decision iii): a NEW plan order starts
    // with zero anticipo and money arrives as registered cobros. An existing
    // order's stored deposit is evidence and is never zeroed here.
    const paid = installmentsOn && isNew ? 0 : orderAmountCents(numberFromText(deposit)) / 100;
    const customerName = customerId === order.customerId && order.customerName
      ? order.customerName
      : customers.find((customer) => customer.id === customerId)?.name;
    if (isPartner && paid) {
      toast.error("Registra el anticipo del partner en Cobros después de confirmar el pedido.");
      return;
    }
    const partner = percentMicros === undefined ? undefined : partnerAgreement(normalizedItems, percentMicros);
    const next: Order = {
      id: restoredDraft?.orderId ?? order.id,
      storeId: order.storeId,
      customerId,
      ...(customerName ? { customerName } : {}),
      items: normalizedItems,
      ...(partner ? { partner } : {}),
      deposit: paid,
      orderStatus,
      paymentStatus: paymentStatusForOrder({ ...order, partner, items: normalizedItems, deposit: paid }),
      ...(promisedDate ? { promisedDate } : {}),
      // #773: creation declares the commercial date once; later edits go
      // through the consultation card's audited flow, so the editor only
      // ever carries the stored evidence verbatim (never drops it).
      ...(isNew && commercialDate ? { commercialDate } : {}),
      ...(order.commercialDate && !isNew ? { commercialDate: order.commercialDate } : {}),
      ...(order.commercialDateEdits?.length && !isNew ? { commercialDateEdits: order.commercialDateEdits } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      // #165: the plan + its one-shot reservation mark + edit evidence travel
      // with the order; dropping them on edit would un-reserve by accident.
      ...(installments ? { installments } : {}),
      ...(order.installmentsReservedAt ? { installmentsReservedAt: order.installmentsReservedAt } : {}),
      ...(order.installmentsHistory?.length ? { installmentsHistory: order.installmentsHistory } : {}),
      schemaVersion: CURRENT_ORDER_SCHEMA_VERSION,
      createdAt: restoredDraft?.orderCreatedAt ?? order.createdAt,
      updatedAt: new Date().toISOString(),
    };
    const payload = JSON.stringify({ ...next, updatedAt: "" });
    if (mutationPayload.current !== payload) mutationId.current = uid("mutation");
    mutationPayload.current = payload;
    draftSaved.current = saveOrderDraft(draftKey, {
      ...(JSON.parse(snapshotDraft()) as Omit<OrderDraftSnapshot, "savedAt">),
      savedAt: new Date().toISOString(),
    });
    // #886 (PO mandate): cancelling an order that holds pieces or carries
    // delivery evidence first asks «¿Qué piezas sí se entregaron a la
    // clienta?» — default 0, everything registered. The drafted save resumes
    // from the dialog's confirm; plain orders and background paths keep
    // today's single save (the #883 automatic release stays untouched).
    if (cancelDeliveryConfirmationRequired(order, orderStatus)) {
      cancelSaveRef.current = next;
      // #886 (qa-20261217-01 M4): a dimension that survives only as
      // historical delivery evidence shows the product doc's name, never a
      // raw productId (the ID stays the honest fallback when the ficha is
      // gone).
      const rows = cancelDeliveryRows({ ...next, deliveries: order.deliveries }, (productId) =>
        products.find((product) => product.id === productId)?.name);
      setCancelConfirm({ rows, values: Object.fromEntries(rows.map((row) => [row.key, "0"])), armed: false });
      return;
    }
    await persist(next, false, loweringWithEvidence ? depositCorrectionNote.trim() : undefined, undefined, priceCorrectionNote.trim() || undefined, costCorrectionNote.trim() || undefined, lineClosureNote.trim() || undefined);
  }

  /** Shared persistence tail: one place for the success path and the
   * delivery-with-balance confirmation (PO 2026-11-03 R9). The #886
   * cancellation delivery confirmation rides the same save. */
  async function persist(next: Order, confirmDeliveredWithBalance = false, depositCorrectionNote?: string, cancelDeliveryConfirmation?: CancelDeliveryIntent, priceCorrectionNote?: string, costCorrectionNote?: string, lineClosureNote?: string) {
    try {
      savingRef.current = true;
      setSaving(true);
      saveStartedAt.current = performance.now();
      operationalAttempts.current += 1;
      recordOperational({ type: "order_save_attempted", attempt: operationalAttempts.current });
      void flushOperational();
      await upsertOrder(next, {
        expectedRevision: expectedRevision.current,
        mutationId: mutationId.current,
        ...(confirmDeliveredWithBalance ? { confirmDeliveredWithBalance: true } : {}),
        ...(depositCorrectionNote ? { depositCorrectionNote } : {}),
        ...(cancelDeliveryConfirmation ? { cancelDeliveryConfirmation } : {}),
        ...(priceCorrectionNote ? { priceCorrectionNote } : {}),
        ...(costCorrectionNote ? { costCorrectionNote } : {}),
        ...(lineClosureNote ? { lineClosureNote } : {}),
        diagnosticContext: operationalContext.current,
      });
      const cleared = clearOrderDraft(draftKey);
      recordOperational({ type: "order_save_succeeded", attempt: operationalAttempts.current, durationMs: Math.max(0, Math.round(performance.now() - (saveStartedAt.current ?? performance.now()))) });
      saveStartedAt.current = null;
      void flushOperational();
      setDepositCorrectionNote("");
      setPriceCorrectionNote("");
      setCostCorrectionNote("");
      setLineClosureNote("");
      pendingDepositNoteRef.current = null;
      toast.success("Pedido guardado");
      if (!cleared) toast.error("No se pudo borrar el borrador de este dispositivo.");
      setPendingDeliveryCents(null);
      onDone();
    } catch (error) {
      const reason = error instanceof StaleOrderError ? "stale_revision"
        : error instanceof OrderAlreadySavedError ? "already_saved"
          : error instanceof IncidentEvidenceError ? "incident_evidence"
            : error instanceof DeliveryEvidenceError ? "delivery_evidence"
              : error instanceof CreditCoverageError ? "credit_coverage"
                : error instanceof CreditCustomerChangeError ? "customer_change"
                  : error instanceof DeliveryWithBalanceError ? "delivery_balance_confirmation"
                : error instanceof CancelDeliveryConfirmationError ? "cancel_delivery_confirmation" : "server_rejected";
      recordOperational({ type: "order_save_rejected", reason, attempt: operationalAttempts.current, stage: "persistence", errorCode: safeIncidentErrorCode(error, "order", "persistence"), durationMs: Math.max(0, Math.round(performance.now() - (saveStartedAt.current ?? performance.now()))) });
      saveStartedAt.current = null;
      void flushOperational();
      if (error instanceof StaleOrderError) {
        toast.error(error.current?.convertedToPointId
          ? "El pedido se convirtió en surtido de un punto de venta. Tu captura se conservó; el cobro se administra en Puntos de venta."
          : error.message);
        // #552: the canonical current version travels in the error — offer it
        // read-only so she can reconcile WITHOUT losing her capture. The edit
        // stays blocked (never auto-adopts a foreign revision).
        if (error.current) setSavedVersion({ order: error.current, kind: "stale" });
        return; // keep the editor open — the operator reconciles from the fresh copy
      }
      // #552: a «Nuevo pedido» save that finds the order already stored is
      // this draft's own earlier save (lost response / kept editing). The
      // state is VERIFIED, not "another device": describe it, keep the
      // capture, and reconcile the editor onto the saved revision so a
      // reviewed retry becomes a legitimate edit (one order, one net
      // reservation — the transaction re-validates and fails closed again if
      // anything moved in between).
      if (error instanceof OrderAlreadySavedError) {
        expectedRevision.current = error.current.revision ?? 0;
        setSavedVersion({ order: error.current, kind: "already-saved" });
        // The reconciled revision must survive a reload with the capture.
        draftSaved.current = saveOrderDraft(draftKey, {
          ...(JSON.parse(snapshotDraft()) as Omit<OrderDraftSnapshot, "savedAt">),
          savedAt: new Date().toISOString(),
        });
        toast.error("Este pedido ya está guardado con tu captura anterior. Revisa la comparación; al volver a guardar, la versión guardada tomará tus cambios.");
        return;
      }
      // #368: the incident-evidence guard explains itself — show WHY the save
      // was rejected instead of a generic failure (the capture stays here).
      if (error instanceof IncidentEvidenceError) {
        toast.error(error.message);
        return;
      }
      // #584: the delivery-evidence guard explains itself the same way — the
      // capture stays and the delivered pieces keep their backing line.
      if (error instanceof DeliveryEvidenceError) {
        toast.error(error.message);
        return;
      }
      // #366: a credit-coverage block explains WHAT sustained saldo a favor
      // the edit would strand — never a generic retry-loop toast.
      if (error instanceof CreditCoverageError) {
        toast.error(error.message);
        return;
      }
      // #367: the clienta-change block explains HOW to leave the block
      // (restitute or finish the credit) instead of a generic retry toast.
      if (error instanceof CreditCustomerChangeError) {
        toast.error(error.message);
        return;
      }
      // R9: delivering with an uncovered saldo needs an explicit confirmation
      // that gets RECORDED on the order (retroactive / contraentrega flows).
      if (error instanceof DeliveryWithBalanceError) {
        pendingOrderRef.current = next;
        pendingDepositNoteRef.current = depositCorrectionNote ?? null;
        setPendingDeliveryCents(error.balanceCents);
        return;
      }
      // #886 (qa-20261217-01 M5): the confirmation dialog already closed
      // when the fresh doc rejected the save — the transaction's exact
      // fail-closed reason travels as its own error and THIS parent surfaces
      // it, instead of a generic save-failure note left over from the
      // unmounted dialog. The capture stays as a local draft either way.
      if (error instanceof CancelDeliveryConfirmationError) {
        toast.error(error.message);
        return;
      }
      // #914: the price-correction gate explains itself (missing signed
      // motive, or a delivery month whose close is already authorized) — the
      // capture stays here as a draft.
      if (error instanceof PriceCorrectionError) {
        toast.error(error.message);
        return;
      }
      if (error instanceof InsufficientStockError) {
        const shortages = error.shortages.map((shortage) => {
          const lineIndex = next.items.findIndex((item) =>
            item.productId === shortage.productId &&
            (shortage.variantId ? item.variantId === shortage.variantId : !item.variantId) &&
            (shortage.variantSizeId ? item.variantSizeId === shortage.variantSizeId : !item.variantSizeId)
          );
          const line = lineIndex >= 0 ? next.items[lineIndex] : undefined;
          const product = products.find((candidate) => candidate.id === shortage.productId);
          const variant = shortage.variantId
            ? product?.variants?.find((candidate) => candidate.id === shortage.variantId)
            : undefined;
          const size = shortage.variantSizeId
            ? variant?.sizes?.find((candidate) => candidate.id === shortage.variantSizeId)
            : undefined;
          const dimension = [
            line?.variantColor ?? variant?.color,
            line?.variantSize ?? size?.size,
          ].filter(Boolean).join(" · ");
          const name = line?.productName || product?.name || "producto";
          const label = lineIndex >= 0
            ? `artículo ${lineIndex + 1} (${name}${dimension ? ` · ${dimension}` : ""})`
            : `${name}${dimension ? ` · ${dimension}` : ""}`;
          const pieces = shortage.missing === 1 ? "1 pieza" : `${shortage.missing} piezas`;
          return `${label}: falta${shortage.missing === 1 ? "" : "n"} ${pieces}`;
        });
        const captureStatus = draftSaved.current
          ? "Tu captura quedó guardada en este dispositivo."
          : "No se pudo guardar el borrador en este dispositivo. Mantén esta pantalla abierta y vuelve a intentar.";
        toast.error(`No hay existencias suficientes para ampliar la reserva de este pedido: ${shortages.join("; ")}. Surte inventario y vuelve a guardar. ${captureStatus}`);
        return;
      }
      // The capture is NOT lost: it lives on as a local draft (persisted by the
      // effect above) and will be offered again on the next visit.
      const baseMessage = draftSaved.current
        ? "No se pudo guardar el pedido. Tu captura quedó como borrador en este dispositivo."
        : "No se pudo guardar el pedido ni conservar el borrador. Mantén esta pantalla abierta y vuelve a intentar.";
      const errorCode = safePersistenceErrorCode(error);
      toast.error(errorCode ? `${baseMessage} Referencia técnica: ${errorCode}.` : baseMessage);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  /** #886: live derivation for the cancellation dialog — per-row confirmed
   * values, the discrepancy against recorded evidence, and the resulting
   * preview (what returns to the shelf vs what stays delivered). */
  const cancelConfirmView = (() => {
    if (!cancelConfirm) return null;
    const perRow = cancelConfirm.rows.map((row) => ({
      row,
      confirmed: parseAmount(cancelConfirm.values[row.key] ?? "") ?? 0,
    }));
    const discrepancyRows = perRow.filter(({ row, confirmed }) => row.recorded > 0 && confirmed !== row.recorded);
    return {
      ...cancelConfirm,
      perRow,
      discrepancyRows,
      allZero: perRow.every(({ confirmed }) => confirmed === 0),
      releaseTotal: perRow.reduce((sum, { row, confirmed }) => sum + Math.max(0, row.pending - Math.max(0, confirmed - row.recorded)), 0),
      deliveredTotal: perRow.reduce((sum, { row, confirmed }) => sum + Math.max(confirmed, row.recorded), 0),
    };
  })();

  /** #886: the dialog's confirm — resolve the operator's quantities into the
   * save intent and resume the drafted cancellation. The preview resolution
   * fails closed HERE (exact Spanish reason); the transaction re-validates
   * against the fresh doc as the final authority. */
  function confirmCancelDelivery() {
    const draft = cancelSaveRef.current;
    const state = cancelConfirm;
    if (!draft || !state) return;
    const lines: CancelDeliveryIntent["lines"] = state.rows.flatMap((row) => {
      const quantity = parseAmount(state.values[row.key] ?? "");
      if (!quantity || !Number.isInteger(quantity) || quantity <= 0) return [];
      return [{
        productId: row.productId,
        ...(row.variantId ? { variantId: row.variantId } : {}),
        ...(row.variantSizeId ? { variantSizeId: row.variantSizeId } : {}),
        quantity,
      }];
    });
    const intent: CancelDeliveryIntent = { lines, discrepancyAcknowledged: state.armed };
    const preview = resolveCancelDeliveryConfirmation({
      order: { ...draft, deliveries: order.deliveries },
      intent,
      by: draftOwnerId,
      confirmationId: `${mutationId.current}-cancel-delivery`,
      recordedAt: new Date().toISOString(),
      deliveredAt: cdmxToday(),
    });
    if (preview.error) {
      toast.error(preview.error);
      return;
    }
    setCancelConfirm(null);
    cancelSaveRef.current = null;
    void persist(draft, false, undefined, intent, priceCorrectionNote.trim() || undefined, costCorrectionNote.trim() || undefined, lineClosureNote.trim() || undefined);
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 pb-8">
      <DevelopmentDiagnosticsNotice enabled={import.meta.env.DEV && import.meta.env.VITE_FIREBASE_PROJECT_ID === "store-os-dev" && import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true"} />
      <fieldset disabled={saving} className="space-y-6">
      {conflictingDraft && (
        <div className="rounded-lg bg-warning/10 p-3 space-y-3">
          <p>Hay una captura anterior basada en una versión distinta del pedido. Revísala antes de descartarla.</p>
          <details>
            <summary>Ver captura anterior</summary>
            <p>Cliente: {conflictingDraft.customerQuery || "Sin cliente"}</p>
            <ul>{(conflictingDraft.lines as DraftLine[]).map((line) => (
              <li key={line.key}>{line.quantityText} × {line.productName || "Producto sin nombre"}{line.thirdPartyCollection && " · Por cuenta de tercero"} · ${line.unitPriceText}</li>
            ))}</ul>
            {conflictingDraft.notes && <p>Notas: {conflictingDraft.notes}</p>}
          </details>
          <Button variant="ghost" onClick={() => { if (clearOrderDraft(draftKey)) setConflictingDraft(null); else toast.error("No se pudo descartar el borrador en este dispositivo."); }}>Descartar captura anterior</Button>
        </div>
      )}
      {draftRestored && (
        <div className="flex items-center justify-between gap-3 rounded-lg bg-warning/10 p-3">
          <p className="text-sm text-on-surface">
            <span className="font-medium">Borrador recuperado</span> de tu última captura en este
            dispositivo. Todavía no está guardado en la nube.
          </p>
          <Button variant="ghost" size="sm" onClick={discardDraft}>Descartar</Button>
        </div>
      )}
      <div className="space-y-2">
        <fieldset disabled={partnerLocked} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2 max-w-4xl">
        <SearchSelect
          label="Cliente"
          placeholder="Busca por nombre o teléfono"
          value={customerQuery}
          options={customerOptions}
          onChange={(value) => {
            setCustomerQuery(value);
            // An exact, UNIQUE name in this store binds the client (typing the
            // full name is the natural flow); anything else clears the pick so
            // a duplicate name can never silently reassign the order.
            const matches = customers.filter((customer) => customer.name === value);
            if (matches.length === 1) chooseCustomer(matches[0]);
          }}
          onSelect={(option) => {
            const customer = customers.find((item) => item.id === option.value);
            if (!customer) return;
            chooseCustomer(customer);
          }}
        />
        <Button variant="ghost" size="sm" onClick={() => setNewCustomerOpen(true)}>+ Nuevo cliente</Button>
        </fieldset>
        {isPartner && (
          <div className="max-w-sm">
            <TextField label="Comisión del partner (%)" aria-label="Comisión del partner (%)" inputMode="decimal"
              value={partnerPercent} onChange={event => setPartnerPercent(event.target.value)}
              readOnly={partnerLocked} error={rateInvalid ? rateError : undefined}
              hint={partnerLocked ? "Acuerdo confirmado. Cambiar piezas o comisión requiere una corrección autorizada."
                : "Se retiene sobre productos. Registra los pagos en Cobros al confirmar el pedido."} />
          </div>
        )}
        {!partnerLocked && isTiered && selectedCustomer && !missingTier && <p className="text-sm text-ink-soft" aria-live="polite">Precio para este pedido: <strong className="text-ink">{tiers.find((tier) => tier.id === currentTier)?.label ?? "Precio de la tienda"}</strong>. Se aplica a los productos nuevos; los precios ajustados a mano se conservan.</p>}
        {showTierRecommendation && recommendedTier && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-warning/10 p-3" role="status">
            <p className="text-sm text-ink">
              {tierRecommendation!.direction === "upgrade"
                ? <>Este pedido ya califica para precio <strong>{recommendedTier.label}</strong>. ¿Deseas aplicarlo a todas las piezas?</>
                : <>Este pedido ya no cumple el mínimo para precio <strong>{tiers.find((tier) => tier.id === currentTier)?.label}</strong>. ¿Deseas cambiar a <strong>{recommendedTier.label}</strong>?</>}
              {recommendationMissingPrices > 0 && <> {recommendationMissingPrices === 1 ? "1 línea quedará" : `${recommendationMissingPrices} líneas quedarán`} «Por confirmar» por falta de precio en ese nivel.</>}
              {" "}Los precios ajustados a mano se conservan.
            </p>
            <Button variant="ghost" size="sm" onClick={() => applyRecommendedTier(recommendedTier.id)}>
              {tierRecommendation!.direction === "upgrade" ? `Aplicar precio ${recommendedTier.label}` : `Cambiar a ${recommendedTier.label}`}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => recommendationKey && setDismissedTierRec(recommendationKey)}>Conservar precios actuales</Button>
          </div>
        )}
        {missingTier && <p className="text-danger">El nivel de precio de esta clienta ya no está disponible. Elige uno para este pedido.</p>}
        {!partnerLocked && isTiered && assignedTier && !tiers.some((tier) => tier.id === assignedTier) && (
          <SelectField label="Nivel de precio para el pedido" value={orderTierOverride} onChange={resolveMissingTier} options={[{ value: "", label: "Selecciona un nivel" }, ...tiers.map((tier) => ({ value: tier.id, label: tier.label }))]} />
        )}
      </div>

      {shortagePieces > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="warning">
            {shortagePieces === 1 ? "Falta 1 pieza" : `Faltan ${shortagePieces} piezas`} en {lineShortage.size}{" "}
            {lineShortage.size === 1 ? "producto" : "productos"}
          </Badge>
          {!reviewing && firstShortageKey && (
            <Button variant="ghost" size="sm" onClick={focusNextShortage}>
              {shortageKeys.length > 1 ? `Ver faltantes (${shortageStop}/${shortageKeys.length})` : "Ver faltantes"}
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant={reviewing ? "secondary" : "primary"} aria-pressed={!reviewing} onClick={() => setReviewing(false)}>Capturar</Button>
        <Button variant={reviewing ? "primary" : "secondary"} aria-pressed={reviewing} onClick={() => setReviewing(true)}>Revisar por categoría</Button>
      </div>
      {reviewing ? (
        <div className="space-y-4">
          {groupOrderLines(lines).map((group, index) => (
            <Card key={`${group.name}-${index}`} className="space-y-3 p-4">
              <h2 className="font-semibold text-on-surface">{group.name}</h2>
              {group.lines.map((line) => {
                const missing = lineShortage.get(line.key) ?? 0;
                // #345: at md+ the price × quantity and its subtotal fill the
                // ~700px gap between the name and the actions (density standard
                // #315) — mobile keeps the one-line row.
                const unitPrice = numberFromText(line.unitPriceText);
                const reviewQty = quantityFromText(line.quantityText) ?? 0;
                let reviewSubtotal: number | null;
                try { reviewSubtotal = orderAmountCents(unitPrice, reviewQty) / 100; } catch { reviewSubtotal = null; }
                return (
                  <div key={line.key} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2.5">
                      <OrderLinePhoto products={products} productId={line.productId} variantId={line.variantId} className="h-10 w-10 shrink-0" />
                      <span className="min-w-0 wrap-break-word">{line.quantityText} × {line.productName || "Producto sin nombre"}{line.thirdPartyCollection && " · Por cuenta de tercero"}{line.variantColor ? ` · ${line.variantColor}` : ""}{line.variantSize ? ` · ${line.variantSize}` : ""}</span>
                    </span>
                    <span className="ml-auto hidden items-baseline gap-2 text-sm text-ink-soft md:flex tabular-nums">
                      {unitPrice > 0 && <>{formatOrderUnitPrice(unitPrice)} × {reviewQty} =</>}
                      <span className="serif-display tnum text-ink">{reviewSubtotal == null ? "—" : <Money exact amount={reviewSubtotal} />}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {missing > 0 && <Badge tone="warning">Falta {missing}</Badge>}
                      <Button variant="ghost" size="sm" aria-label={`Editar ${line.productName || "producto sin nombre"}`} onClick={() => { setFocusLine(line.key); setReviewing(false); }}>Editar</Button>
                    </span>
                  </div>
                );
              })}
            </Card>
          ))}
        </div>
      ) : <fieldset disabled={partnerLocked} className="min-w-0 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="serif-display text-lg font-semibold text-ink">Productos</h2>
          </div>
          <Button variant="secondary" size="sm" onClick={addLine}>+ Agregar línea</Button>
        </div>
        {lines.map((line, captureIndex) => ({ line, captureIndex })).reverse().map(({ line, captureIndex }) => {
          const currentQuantity = quantityFromText(line.quantityText) ?? 0;
          const quantityError = currentQuantity > 0 ? undefined : "Corrige la cantidad a un entero positivo o elimina esta línea.";
          const currentPrice = numberFromText(line.unitPriceText);
          let lineSubtotal: number | null;
          try { lineSubtotal = orderAmountCents(currentPrice, currentQuantity) / 100; }
          catch (error) {
            if (!(error instanceof RangeError)) throw error;
            lineSubtotal = null;
          }
          const selectedTier = tiers.find((tier) => tier.id === line.priceTier);
          const warning = selectedTier ? tierWarning({ quantity: currentQuantity, subtotal: lineSubtotal ?? 0 }, selectedTier) : null;
          return (
            <Card
              key={line.key}
              className={`space-y-4 p-4 md:p-5 shadow-none${line.key === enteringKey ? " animate-[riseIn_var(--motion-base)_var(--ease-smooth)]" : ""}`}
            >
              <div className="flex items-center justify-between gap-2">
                {/* Article numbers follow CAPTURE order (stable per article);
                    the stack view shows the newest on top without renumbering. */}
                <span className="flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-on-surface-soft">Artículo {captureIndex + 1}</span>
                  {(lineShortage.get(line.key) ?? 0) > 0 && <Badge tone="warning">Falta {lineShortage.get(line.key)}</Badge>}
                  {/* #421 r2: only a CAPTURED name (still unlinked) warns — an
                      empty new line is not "captured by name" (review M1). */}
                  {isTiered && !line.thirdPartyCollection && !line.productId && !!line.productName.trim() && (
                    <span className="cursor-help" title="Este artículo se capturó por nombre y no tiene ficha del catálogo: sus piezas NO se apartan del inventario hasta vincular la ficha (buscar y elegirla arriba, conservando cantidad y precio).">
                      <Badge tone="warning">No aparta existencias</Badge>
                    </span>
                  )}
                  {line.lineId && incidentLines.has(line.lineId) && (
                    <span className="cursor-help" title="Incidencia registrada: esta línea sustenta la solución acordada. No se puede quitar ni cambiar pieza, cantidad o precio aquí; los cambios de esa atención se registran desde la incidencia del pedido.">
                      <Badge tone="info">Incidencia</Badge>
                    </span>
                  )}
                  {(deliveredByLine.get(line.key) ?? 0) > 0 && (
                    <span
                      className="cursor-help"
                      title={`Entrega registrada: la clienta ya recibió ${deliveredByLine.get(line.key)} ${deliveredByLine.get(line.key) === 1 ? "pieza" : "piezas"} de esta línea. No se puede bajar la cantidad por debajo de lo entregado, porque la entrega quedaría sin respaldo. Para quitar el resto no entregado usa «×»: la cantidad queda en lo entregado y el cierre se firma con tu motivo. Si esas piezas no se entregaron, registra la diferencia desde la incidencia del pedido.`}
                    >
                      <Badge tone="info">Entregadas {deliveredByLine.get(line.key)}</Badge>
                    </span>
                  )}
                </span>
                {lines.length > 1 && (
                  (deliveredByLine.get(line.key) ?? 0) > 0 && currentQuantity <= (deliveredByLine.get(line.key) ?? 0) ? (
                    <span
                      className="cursor-help"
                      title={`Esta línea quedó completamente entregada: conserva la evidencia de lo recibido y no se puede quitar del pedido.`}
                    >
                      <IconButton variant="ghost" aria-label={`Eliminar artículo ${captureIndex + 1}`} disabled className="text-lg">
                        ×
                      </IconButton>
                    </span>
                  ) : (
                    <IconButton
                      variant="ghost"
                      aria-label={`Eliminar artículo ${captureIndex + 1}`}
                      onClick={() => {
                        const deliveredCount = deliveredByLine.get(line.key) ?? 0;
                        if (deliveredCount > 0) {
                          // #915: the line keeps its delivery evidence — the
                          // removal becomes a SIGNED closure: the pending
                          // remainder stops being owed, the quantity pins to
                          // the delivered count and the motive prompt appears.
                          recordOperational({ type: "order_line_closure_pending", ...(line.productId ? { productId: line.productId } : {}), ...(line.variantId ? { variantId: line.variantId } : {}), ...(line.variantSizeId ? { sizeId: line.variantSizeId } : {}) });
                          setLines((current) => current.map((item) => (item.key === line.key ? { ...item, quantityText: String(deliveredCount) } : item)));
                          return;
                        }
                        recordOperational({ type: "order_line_removed", ...(line.productId ? { productId: line.productId } : {}), ...(line.variantId ? { variantId: line.variantId } : {}), ...(line.variantSizeId ? { sizeId: line.variantSizeId } : {}) });
                        setLines((current) => current.filter((item) => item.key !== line.key));
                      }}
                      className="text-lg"
                    >
                      ×
                    </IconButton>
                  )
                )}
              </div>
              {/* #310: thumbnail travels WITH the selector (aligned row) —
                  the photo no longer hangs below the product field. */}
              <div className="flex items-start gap-3">
                <OrderLinePhoto products={products} productId={line.productId} variantId={line.variantId} className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1">
                  <SearchSelect
                    inputRef={(input) => {
                      productInputs.current[line.key] = input;
                      if (captureIndex === lines.length - 1) newProductInput.current = input; // addLine focuses the newest (rendered on top)
                    }}
                    label="Producto"
                    placeholder="Busca o escribe un producto"
                    value={line.productQuery}
                    options={productOptions}
                    emptyLabel="No aparece en el catálogo; puedes dejarlo como producto personalizado."
                    onChange={(value) => changeProductQuery(line, value)}
                    onSelect={(option) => {
                      const product = products.find((item) => item.id === option.value);
                      if (product) selectProduct(line, product);
                    }}
                  />
                </div>
              </div>
              {!line.productId && !line.convertedFromProductId && line.cost == null && !!line.productName.trim() && (
                isNew || (!order.paymentsReceivedCents && !order.deposit && !order.deliveries?.length
                  && !order.incidents?.length && !["delivered", "cancelled"].includes(order.orderStatus)) ? (
                  <CheckboxField
                    label="Cobro por cuenta de un tercero"
                    checked={!!line.thirdPartyCollection}
                    onChange={checked => updateLine(line.key, { thirdPartyCollection: checked ? true : undefined })}
                    hint={line.thirdPartyCollection ? "Se cobra a la clienta y queda fuera de ventas y ganancia." : undefined}
                  />
                ) : line.thirdPartyCollection && <p className="text-sm text-ink-soft">Cobro por cuenta de un tercero</p>
              )}
              {(() => {
                // #124: designs sold by color REQUIRE the exact color (decision 5).
                // #355: the color NAME is the option label; the full clave rides
                // as a secondary detail in the hint once the color is chosen.
                const product = products.find((item) => item.id === line.productId);
                if (!product || !isVariantProduct(product)) return null;
                const selected = product.variants!.find((v) => v.id === line.variantId);
                const existence = (stock: number | null, soldOut: "agotado" | "agotada" = "agotado") =>
                  stock == null ? " (sin rastreo)" : stock <= 0 ? ` — ${soldOut}` : ` (existencia ${stock})`;
                // #461: a color that sells by size asks for the exact talla.
                const chosenSize = selected?.sizes?.find((s) => s.id === line.variantSizeId);
                const soldWithoutSize = lineSoldWithoutSize(order, line);
                return (
<div className="max-w-2xl">
                  <>
                    <SelectField
                      label="Color"
                      aria-required="true"
                      value={line.variantId ?? ""}
                      onChange={(value) => selectVariant(line, value)}
                      hint={selected?.sku ? `Clave: ${selected.sku}.` : undefined}
                      options={[
                        { value: "", label: "Elige el color de este producto" },
                        ...product.variants!.map((variant) => ({
                          value: variant.id,
                          // With tallas the color's shelf is the sum of its combinations.
                          label: variant.color + existence(variantHasSizes(variant) ? variantStock(variant) : (variant.quantityOnHand ?? null)),
                        })),
                      ]}
                    />
                    {selected && variantHasSizes(selected) && !soldWithoutSize && (
                      <SelectField
                        label="Talla"
                        aria-required="true"
                        value={line.variantSizeId ?? ""}
                        onChange={(value) => selectSize(line, value)}
                        hint={chosenSize?.sku ? `Clave: ${chosenSize.sku}.` : undefined}
                        options={[
                          { value: "", label: "Elige la talla de este producto" },
                          ...selected.sizes!.map((size) => ({
                            value: size.id,
                            label: size.size + existence(typeof size.quantityOnHand === "number" ? size.quantityOnHand : null, "agotada"),
                          })),
                        ]}
                      />
                    )}
                    {selected && variantHasSizes(selected) && soldWithoutSize && (
                      <p className="text-xs text-on-surface-soft">
                        Vendida sin talla: la entrega registrada de este artículo se hizo sin talla y se conserva así.
                      </p>
                    )}
                  </>
                </div>
                );
              })()}
              {/* #467: the badge marks a price Fer actually TYPED — a manual
                  TIER with an empty price (ruta #93) is a pending capture,
                  not an adjustment. */}
              {!line.thirdPartyCollection && line.priceSource === "manual" && numberFromText(line.unitPriceText) > 0 && <p className="text-xs text-on-surface-soft">Precio ajustado manualmente.</p>}
              {line.productId && !line.unitPriceText && <p className="text-danger">Falta capturar el precio de este producto.</p>}
              <div className="grid grid-cols-2 gap-3 md:grid-cols-[minmax(7rem,0.65fr)_minmax(9rem,1fr)_minmax(10rem,1fr)_minmax(8rem,0.9fr)]">
                <TextField
                  label="Cantidad"
                  error={quantityError}
                  aria-invalid={!!quantityError}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  inputRef={(input) => {
                    quantityInputs.current[line.key] = input;
                  }}
                  value={line.quantityText}
                  onChange={(event) => {
                    const value = sanitizeIntegerInput(event.target.value);
                    updateLine(line.key, { quantityText: value, quantity: parseAmount(value) ?? 0 });
                  }}
                />
                <TextField
                  label="Precio unitario"
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9]*[.]?[0-9]*"
                  value={line.unitPriceText}
                  onChange={(event) => {
                    const value = sanitizeDecimalInput(event.target.value);
                    updateLine(line.key, { unitPriceText: value, unitPrice: numberFromText(value), priceSource: "manual" });
                  }}
                />
                {isTiered && !line.thirdPartyCollection && (
                  <div className="col-span-2 md:col-span-1">
                    <SelectField
                      label="Nivel de precio"
                      value={line.priceTier ?? currentTier ?? ""}
                      onChange={(value) => changeTier(line, value)}
                      options={tiers.map((tier) => ({ value: tier.id, label: tier.label }))}
                    />
                  </div>
                )}
                {!isTiered && <div className="hidden md:block" aria-hidden />}
                {/* #310: subtotal rides the same aligned row (4th column) — the
                    one-line box below was a whole extra block per article. */}
                <div className="col-span-2 flex min-h-11 items-center md:col-span-1">
                  <StatRow label="Subtotal">{lineSubtotal == null ? "—" : <Money exact amount={lineSubtotal} />}</StatRow>
                </div>
              </div>
              {/* No cost INPUT here: cost is catalog data that rides along in the
                  line snapshot to feed the saved order's estimated profit — it is
                  not something the operator captures, and an editable field with
                  no visible effect was noise (field feedback, dev trial). */}
              {/* #915: an ALREADY DELIVERED line's cost is still corrigible,
                  but only as an explicit signed action — never a silent
                  editable field. Applying the correction edits the draft
                  snapshot; the save demands the motive and the transaction
                  appends the `costCorrections` entry. */}
              {orderHasDeliveryEvidence && line.lineId != null && (
                <div className="mt-1">
                  {costEditKey === line.key ? (
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <TextField
                        label="Costo correcto por pieza"
                        inputMode="decimal"
                        value={costEditText}
                        onChange={(event) => setCostEditText(sanitizeDecimalInput(event.target.value))}
                        placeholder="p. ej. 480"
                      />
                      <div className="flex gap-2 pb-1">
                        <Button variant="secondary" onClick={() => { setCostEditKey(null); setCostEditText(""); }}>
                          Cancelar
                        </Button>
                        <Button onClick={() => applyCostCorrection(line)}>Aplicar</Button>
                      </div>
                    </div>
                  ) : (
                    <Button variant="ghost" onClick={() => { setCostEditKey(line.key); setCostEditText(line.costText); }}>
                      Corregir costo
                    </Button>
                  )}
                </div>
              )}
              {warning && <Badge tone="warning">{warning}</Badge>}
            </Card>
          );
        })}
      </fieldset>}

      <CheckboxField
        label="Pagos por partes"
        hint="Cuotas y fechas acordadas en este pedido, sin intereses. La pieza se aparta con el primer abono y se entrega al liquidar."
        checked={installmentsOn}
        onChange={setInstallmentsOn}
      />
      {installmentsOn && (
        <Card className="space-y-3 p-4 md:p-5 shadow-none">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <TextField
              label="Número de cuotas"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              value={cuotasText}
              onChange={(event) => setCuotasText(sanitizeIntegerInput(event.target.value))}
            />
            <SelectField
              label="Frecuencia"
              value={frequency}
              onChange={(value) => setFrequency(value as InstallmentFrequency)}
              placeholder="Selecciona la frecuencia"
              options={(Object.keys(INSTALLMENT_FREQUENCY_LABELS) as InstallmentFrequency[]).map((value) => ({
                value,
                label: INSTALLMENT_FREQUENCY_LABELS[value],
              }))}
            />
            <TextField
              label="Primera fecha de vencimiento"
              type="date"
              value={firstDueDate}
              onChange={(event) => setFirstDueDate(event.target.value)}
            />
          </div>
          {planPreview && totals ? (
            <div className="space-y-2" aria-label="Acuerdo de pagos">
              <p className="text-sm font-medium text-on-surface">
                {planPreview.count} {planPreview.count === 1 ? "cuota" : "cuotas"} ·{" "}
                {INSTALLMENT_FREQUENCY_LABELS[planPreview.frequency]}
              </p>
              <ul className="max-h-48 overflow-y-auto divide-y divide-edge" aria-label="Calendario de cuotas">
                {planPreview.amounts.map((amountCents, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 py-1 text-sm">
                    <span className="min-w-0 text-on-surface-soft">
                      Cuota {i + 1} · {formatPlanDate(planPreview.dueDates[i])}
                    </span>
                    <span className="serif-display tnum shrink-0">
                      <Money exact amount={amountCents / 100} />
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-on-surface-soft">
                Última fecha: {formatPlanDate(planPreview.dueDates[planPreview.dueDates.length - 1])}. La suma del
                plan es exactamente el total: <Money exact amount={totals.netCents / 100} />.
              </p>
            </div>
          ) : (
            <p className="text-xs text-on-surface-soft">
              Captura cuotas, frecuencia y primera fecha para ver el acuerdo antes de guardar.
            </p>
          )}
        </Card>
      )}
      <div className={`grid grid-cols-1 gap-3 max-w-4xl ${installmentsOn ? "sm:grid-cols-2" : "sm:grid-cols-2 lg:grid-cols-3"}`}>
        {!installmentsOn && !isPartner && (
          <TextField
            label="Anticipo"
            disabled={order.inheritedDepositMaterialized === true}
            hint={order.inheritedDepositMaterialized === true ? "El anticipo ya está registrado en el historial de cobros." : undefined}
            type="text"
            inputMode="decimal"
            pattern="[0-9]*[.]?[0-9]*"
            value={deposit}
            onChange={(event) => setDeposit(sanitizeDecimalInput(event.target.value))}
          />
        )}
        {!installmentsOn && isPartner && (
          <p className="text-xs text-on-surface-soft self-end">El anticipo de un pedido partner se registra en Cobros después de confirmar el pedido.</p>
        )}
        <TextField label="Fecha prometida" type="date" value={promisedDate} onChange={(event) => setPromisedDate(event.target.value)} />
        <SelectField label="Estado del pedido" value={orderStatus} onChange={setOrderStatus} options={partnerLocked ? STATUS_OPTIONS.filter(({ value }) => !["asked", "quoted"].includes(value)) : STATUS_OPTIONS} />
        {isNew && (
          <TextField label="Fecha comercial (opcional)" type="date" value={commercialDate} onChange={(event) => setCommercialDate(event.target.value)} hint="La fecha con la que operó la venta, si se capturó después." />
        )}
      </div>
      {/* #886: a delivery discrepancy recorded at cancellation stays visible
          on the order until a linked, authorized correction reconciles it —
          the recorded evidence is never rewritten silently.
          #886 inc.2: once the owner registers the linked reconciliation
          (trusted callable, append-only), the exception stops rendering and
          the reconciliation shows with its own evidence instead. */}
      {(order.cancelDeliveryConfirmations ?? []).map((record) => ({
        record,
        note: cancelDeliveryExceptionNote(record),
        reconciliation: linkedDeliveryReconciliation(order, record.id),
      }))
        .filter((entry) => entry.reconciliation || entry.note)
        .map(({ record, note, reconciliation }) => (
          <div key={record.id} className="space-y-2 rounded-xl bg-surface p-3 ring-1 ring-edge" role="status">
            {reconciliation ? (
              <>
                <p className="text-xs text-on-surface-soft">{cancelDeliveryReconciliationNote(reconciliation)}</p>
                <p className="text-xs text-on-surface-soft">
                  Reconcilió {reconciliation.by} · {new Date(reconciliation.at).toLocaleString("es-MX")}
                </p>
              </>
            ) : (
              <>
                <p className="text-xs text-on-surface-soft">{note}</p>
                {reconciliationDraft?.confirmationId === record.id ? (
                  <div className="space-y-2">
                    {record.lines.map((line, index) => (
                      <TextField
                        key={`${record.id}:${index}`}
                        label={`Piezas realmente entregadas${line.variantSizeId ? ` (talla ${line.variantSizeId})` : ""}`}
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={reconciliationDraft.confirmed[index] ?? String(line.confirmed)}
                        onChange={(event) => setReconciliationDraft((current) => current && current.confirmationId === record.id
                          ? { ...current, confirmed: current.confirmed.map((value, i) => (i === index ? sanitizeIntegerInput(event.target.value) : value)) }
                          : current)}
                      />
                    ))}
                    <TextField
                      label="Ajuste financiero (usar − para devolución)"
                      type="text"
                      inputMode="text"
                      value={reconciliationDraft.amount}
                      onChange={(event) => setReconciliationDraft((current) => current && current.confirmationId === record.id
                        ? { ...current, amount: event.target.value }
                        : current)}
                      hint="La diferencia de importe que resulta de las cantidades reales; queda como evento financiero del pedido."
                    />
                    <TextField
                      label="Motivo de la reconciliación"
                      value={reconciliationDraft.note}
                      onChange={(event) => setReconciliationDraft((current) => current && current.confirmationId === record.id
                        ? { ...current, note: event.target.value }
                        : current)}
                      placeholder="p. ej. la clienta confirmó recibir solo una de las dos piezas"
                    />
                    <div className="flex gap-2">
                      <Button disabled={reconciliationBusy} onClick={() => void submitDeliveryReconciliation(record)}>
                        {reconciliationBusy ? "Registrando…" : "Registrar reconciliación"}
                      </Button>
                      <Button variant="ghost" disabled={reconciliationBusy} onClick={() => setReconciliationDraft(null)}>Cancelar</Button>
                    </div>
                  </div>
                ) : (
                  <Button variant="ghost" onClick={() => openDeliveryReconciliation(record)}>
                    Registrar corrección vinculada
                  </Button>
                )}
              </>
            )}
          </div>
        ))}
      {hasPaymentEvidence &&
        order.inheritedDepositMaterialized !== true &&
        numberFromText(deposit) < (order.deposit ?? 0) && (
          <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
            <p className="text-xs text-on-surface-soft">
              Estás bajando el anticipo de un pedido con cobros registrados. La corrección queda como registro
              firmado (quién, de cuánto a cuánto, por qué); el dinero ya recibido no se borra en silencio.
            </p>
            <TextField
              label="Motivo de la corrección del anticipo"
              value={depositCorrectionNote}
              onChange={(event) => setDepositCorrectionNote(event.target.value)}
              placeholder="p. ej. anticipo capturado por error, era $100"
            />
          </div>
        )}
      {priceCorrectionPending && (
        <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
          <p className="text-xs text-on-surface-soft">
            Estás corrigiendo el precio de un pedido{orderHasDeliveryEvidence ? " entregado" : ""}
            {orderHasDeliveryEvidence && hasPaymentEvidence ? " o" : ""}{hasPaymentEvidence ? " con cobros" : ""}. El
            resumen del pedido ya muestra el total, lo cobrado y el saldo resultantes; la corrección queda como registro
            firmado (quién, de cuánto a cuánto, por qué) y las piezas, entregas y cobros recibidos no cambian.
          </p>
          <TextField
            label="Motivo de la corrección del precio"
            value={priceCorrectionNote}
            onChange={(event) => setPriceCorrectionNote(event.target.value)}
            placeholder="p. ej. el precio acordado era $10 más"
          />
        </div>
      )}
      {costCorrectionPending && (
        <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
          <p className="text-xs text-on-surface-soft">
            Estás corrigiendo el costo de una pieza entregada. La ganancia estimada del pedido se recalcula con el
            costo corregido; la corrección queda como registro firmado (quién, de cuánto a cuánto, por qué) y el
            precio, las entregas y los cobros recibidos no cambian.
          </p>
          <TextField
            label="Motivo de la corrección del costo"
            value={costCorrectionNote}
            onChange={(event) => setCostCorrectionNote(event.target.value)}
            placeholder="p. ej. el costo real fue $480, se capturó $500"
          />
        </div>
      )}
      {lineClosurePending && (
        <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
          <p className="text-xs text-on-surface-soft">
            Estás quitando el resto no entregado de una línea con entregas registradas. Las piezas ya entregadas
            conservan su registro; el total y el saldo bajan en el resumen, y las piezas liberadas vuelven al
            inventario al guardar. El cierre queda como registro firmado (quién, cuántas piezas, por qué).
          </p>
          <TextField
            label="Motivo del cierre de la línea"
            value={lineClosureNote}
            onChange={(event) => setLineClosureNote(event.target.value)}
            placeholder="p. ej. la clienta ya no quiere las piezas restantes"
          />
        </div>
      )}
      {/* #915/#914: the signed correction trails stay visible on the ficha —
          the operator always sees what was repriced/recosted/closed, when and why. */}
      {(order.priceCorrections?.length || order.costCorrections?.length || order.lineClosures?.length) ? (
        <div className="space-y-2 rounded-xl bg-surface p-3 ring-1 ring-edge" role="status">
          <p className="text-sm font-medium">Correcciones firmadas de este pedido</p>
          <ul className="space-y-1 text-xs text-on-surface-soft">
            {(order.priceCorrections ?? []).map((entry) => (
              <li key={entry.id}>
                Precio de «{entry.productName}» corregido de ${entry.fromUnitPrice} a ${entry.toUnitPrice} — {entry.reason} ({entry.at.slice(0, 10)})
              </li>
            ))}
            {(order.costCorrections ?? []).map((entry) => (
              <li key={entry.id}>
                Costo de «{entry.productName}» corregido de ${entry.fromUnitCost} a ${entry.toUnitCost} — {entry.reason} ({entry.at.slice(0, 10)})
              </li>
            ))}
            {(order.lineClosures ?? []).map((entry) => (
              <li key={entry.id}>
                Resto no entregado de «{entry.productName}» quitado ({entry.removedQuantity} de {entry.orderedQuantity} piezas; entregadas {entry.deliveredQuantity}) — {entry.reason} ({entry.at.slice(0, 10)})
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <TextArea label="Notas" value={notes} onChange={(event) => setNotes(event.target.value)} />

      <div role="group" aria-label="Resumen detallado del pedido" className="rounded-xl border border-edge bg-paper/95 p-4 shadow-lift">
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3 lg:grid-cols-5">
          <StatRow label="Piezas">{draftPieces ?? "—"}</StatRow>
          <StatRow label={isPartner ? "Total bruto" : "Total"}>{totals ? <Money exact amount={totals.estimatedTotal} /> : "—"}</StatRow>
          {totals?.partner && <>
            <StatRow label="Comisión retenida"><Money exact amount={-totals.partner.commissionCents / 100} /></StatRow>
            <StatRow label="Neto a cobrar"><Money exact amount={totals.netCents / 100} /></StatRow>
          </>}
          <StatRow label="Recibido">{totals ? <Money exact amount={totals.paid} /> : "—"}</StatRow>
          <StatRow label="Saldo" tone={totals && totals.balance > 0 ? "danger" : "success"}>{totals ? <Money exact amount={totals.balance} /> : "—"}</StatRow>
          {/* #560: the draft's effect on the clienta's saldo a favor — visible
              BEFORE saving (retiring a wrongly-charged line grows it live). */}
          {totals && totals.availableCredit > 0 && (
            <StatRow label="A favor" tone="success"><Money exact amount={totals.availableCredit} /></StatRow>
          )}
          {isPartner && <StatRow label="Costo de compra">{profitView?.profitCents == null ? "Por verificar" : <Money exact amount={profitView.acquisitionCents / 100} />}</StatRow>}
          <StatRow
            label="Ganancia"
            tone={profitView?.profitCents != null && profitView.profitCents < 0 ? "danger" : "default"}
          >{profitView?.profitCents == null ? "—" : <Money exact amount={profitView.profitCents / 100} />}</StatRow>
        </div>
        {/* #559: next to the saldo, what the clienta owes on her OTHER
            orders and the total to collect — visibility only; cobros stay
            per-order under the standing contract. */}
        <PriorDebtsPanel
          storeId={order.storeId}
          customerId={customerId ?? undefined}
          currentOrderId={restoredDraft?.orderId ?? order.id}
          currentPendingCents={totals ? moneyToCents(totals.balance) : 0}
          currentCreditCents={totals ? moneyToCents(totals.availableCredit) : 0}
          pendingSync
          onVisitOrder={(orderId) => navigate(`/pedidos/${orderId}`)}
        />
        {profitView?.profitCents != null && profitView.linesWithoutCost > 0 && (
          <p className="text-xs text-on-surface-soft mt-1">
            {profitView.linesWithoutCost} {profitView.linesWithoutCost === 1 ? "línea sin costo no cuenta" : "líneas sin costo no cuentan"} en la ganancia.
          </p>
        )}
        {!totals && !rateInvalid && <p className="text-danger">Revisa los importes o cantidades demasiado grandes.</p>}
      </div>

        {/*
          #234: the save action must be reachable WITHOUT scrolling — a 1-line
          order had "Guardar pedido" ~4 viewports down on mobile. The action row
          sticks above the bottom nav while the form scrolls (md: the row stays
          in its natural place at the end).
        */}
        <div ref={actionBarRef} role="group" aria-label="Acciones del pedido" className="fixed inset-x-0 bottom-[var(--bottom-nav-height,4.75rem)] md:sticky md:bottom-4 md:inset-x-auto z-20 mt-4 mb-0 border border-edge bg-paper/95 backdrop-blur-sm px-4 py-2.5 shadow-lift md:rounded-md">
          <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
            <div role="group" aria-label="Resumen del pedido" className="flex items-center justify-between gap-4 text-xs md:justify-start md:gap-5 md:text-sm">
              <p><span className="text-on-surface-soft">Piezas </span>{draftPieces ?? "—"}</p>
              <p><span className="text-on-surface-soft">{isPartner ? "Neto" : "Total"} </span>{totals ? <Money exact amount={totals.netCents / 100} /> : "—"}</p>
              <p><span className="text-on-surface-soft">Saldo </span>{totals ? <Money exact amount={totals.balance} /> : "—"}</p>
            </div>
            <div className="flex w-full gap-3 md:flex-1">
              {onCancel && <Button variant="ghost" full onClick={() => { recordOperational({ type: "order_cancelled" }); void flushOperational(); onCancel(); }}>Cancelar</Button>}
              <Button full size="lg" aria-describedby={!customerId ? "order-save-reason" : undefined} onClick={submit} disabled={saving || !!conflictingDraft || !customerId || lines.length === 0 || lines.some((line) => quantityFromText(line.quantityText) == null) || !totals}>Guardar pedido</Button>
            </div>
            {rateInvalid && <p className="text-xs text-danger">Revisa la comisión del partner.</p>}
            {!customerId && (
              <p id="order-save-reason" className="text-xs text-on-surface-soft">Elige o crea una clienta para poder guardar.</p>
            )}
          </div>
        </div>
        {/* The fixed bar's measured height keeps the final form fields reachable. */}
        <div ref={actionSpacerRef} className="md:hidden" aria-hidden="true" />

      <Dialog open={!!pendingCustomer} title="Cambiar cliente" onClose={() => { setPendingCustomer(null); setCustomerQuery(selectedCustomer?.name ?? ""); }} footer={<div className="flex w-full flex-col gap-2">
        <Button full onClick={() => pendingCustomer && applyCustomer(pendingCustomer, true)}>Aplicar precios de {pendingCustomer?.name}</Button>
        <Button full variant="secondary" onClick={() => pendingCustomer && applyCustomer(pendingCustomer, false)}>Conservar importes</Button>
        <Button full variant="ghost" onClick={() => { setPendingCustomer(null); setCustomerQuery(selectedCustomer?.name ?? ""); }}>Cancelar</Button>
      </div>}>
        <p>Los precios ajustados a mano se conservan.</p>
      </Dialog>
      <Dialog open={newCustomerOpen} title="Nuevo cliente" onClose={() => setNewCustomerOpen(false)}>
        <CustomerForm
          customer={{
            ...(activeStore ? newCustomer(activeStore.id) : newCustomer(order.storeId)),
            // #219 (UX menor): what Fer already typed seeds the new ficha —
            // a phone-like query becomes the phone, anything else the name.
            ...(customerQuery.trim()
              ? /^\+?[\d\s().-]{8,}$/.test(customerQuery.trim())
                ? { phone: customerQuery.trim() }
                : { name: customerQuery.trim() }
              : {}),
          }}
          onDone={() => setNewCustomerOpen(false)}
          onSaved={(customer) => {
            // Creating a customer inline IS the explicit choice to switch:
            // skip the confirmation dialog (which would strand the switch when
            // the editor was restored from a draft of another customer).
            // #915: en pedido guardado la ficha nueva se crea pero no se
            // aplica — la clienta quedó fija en el primer guardado.
            if (!isNew) {
              toast.error("La clienta queda fija desde el primer guardado del pedido.");
              setNewCustomerOpen(false);
              return;
            }
            applyCustomer(customer, true);
          }}
        />
      </Dialog>
      </fieldset>
      {pendingDeliveryCents != null && (
        <Dialog
          open
          title="Entregar con saldo pendiente"
          onClose={() => setPendingDeliveryCents(null)}
        >
          <p className="text-sm text-on-surface-soft space-y-2">
            Este pedido quedará entregado con un saldo de{" "}
            <Money exact amount={pendingDeliveryCents / 100} /> por cobrar. La entrega queda
            registrada a tu nombre como autorización explícita. Si la clienta paga al entregar
            (contraentrega), registra el cobro después de guardar.
          </p>
          <div className="flex gap-2 pt-4">
            <Button variant="secondary" full disabled={saving} onClick={() => setPendingDeliveryCents(null)}>
              Volver a revisar
            </Button>
            <Button
              full
              disabled={saving}
              onClick={() => {
                const order = pendingOrderRef.current;
                if (order) void persist(order, true, pendingDepositNoteRef.current ?? undefined, undefined, priceCorrectionNote.trim() || undefined, costCorrectionNote.trim() || undefined, lineClosureNote.trim() || undefined);
              }}
            >
              Entregar con saldo
            </Button>
          </div>
        </Dialog>
      )}
      {/* #886 (PO): the cancellation delivery confirmation — default 0 per
          piece, the usual no-delivery route is ONE confirmation for the whole
          order, and a contradiction of the recorded evidence demands the
          explicit second step before the save resumes. */}
      {cancelConfirmView && (
        <Dialog
          open
          title="¿Qué piezas sí se entregaron a la clienta?"
          tone="danger"
          onClose={() => { setCancelConfirm(null); cancelSaveRef.current = null; }}
          pinnedFooter
          pinnedNotice={cancelConfirmView.armed && cancelConfirmView.discrepancyRows.length > 0 ? (
            <div className="rounded-lg bg-warning/10 p-2 text-xs space-y-1">
              <p className="font-medium text-ink">Tu confirmación no coincide con las entregas registradas</p>
              {cancelConfirmView.discrepancyRows.map(({ row, confirmed }) => (
                <p key={row.key} className="text-on-surface-soft">
                  {row.productName}{row.variantColor ? ` · ${row.variantColor}` : ""}{row.variantSize ? ` · talla ${row.variantSize}` : ""}: registradas {row.recorded}, confirmadas {confirmed}.
                </p>
              ))}
              <p className="text-on-surface-soft">La evidencia registrada se conserva; una diferencia solo se corrige con una corrección vinculada autorizada.</p>
            </div>
          ) : undefined}
          footer={
            <div className="flex w-full gap-2">
              <Button variant="secondary" full disabled={saving} onClick={() => { setCancelConfirm(null); cancelSaveRef.current = null; }}>Volver</Button>
              <Button
                full
                variant={cancelConfirmView.armed ? "danger" : "primary"}
                disabled={saving}
                onClick={() => {
                  // The second step exists ONLY to acknowledge a discrepancy
                  // against recorded evidence; any value edit disarms.
                  if (cancelConfirmView.discrepancyRows.length > 0 && !cancelConfirmView.armed) {
                    setCancelConfirm({ rows: cancelConfirmView.rows, values: cancelConfirmView.values, armed: true });
                    return;
                  }
                  confirmCancelDelivery();
                }}
              >
                {cancelConfirmView.armed
                  ? "Confirmar discrepancia y cancelar"
                  : cancelConfirmView.allZero && cancelConfirmView.discrepancyRows.length === 0
                    ? "Ninguna pieza entregada — Confirmar cancelación"
                    : "Confirmar cancelación"}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <p className="text-sm text-on-surface-soft">
              Por defecto se registra que ninguna pieza se entregó. Confirma solo lo que la clienta se llevó: lo confirmado queda como entregado y el resto vuelve al disponible.
            </p>
            <div className="space-y-2">
              {cancelConfirmView.perRow.map(({ row, confirmed }) => (
                <div key={row.key} className="flex items-center justify-between gap-3 border-b border-rule pb-2">
                  <div className="min-w-0">
                    <p className="text-sm text-ink truncate">
                      {row.productName}{row.variantColor ? ` · ${row.variantColor}` : ""}{row.variantSize ? ` · talla ${row.variantSize}` : ""}
                    </p>
                    <p className="text-xs text-on-surface-soft">
                      Pendientes: {row.pending}{row.recorded > 0 ? ` · Registradas: ${row.recorded}` : ""}
                      {row.recorded > 0 && confirmed !== row.recorded ? " · Difiere del registro" : ""}
                    </p>
                  </div>
                  <div className="w-24 shrink-0">
                    <TextField
                      label="Entregadas"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={cancelConfirmView.values[row.key] ?? "0"}
                      onChange={(event) => setCancelConfirm({
                        rows: cancelConfirmView.rows,
                        values: { ...cancelConfirmView.values, [row.key]: sanitizeIntegerInput(event.target.value) },
                        armed: false,
                      })}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="rounded-xl bg-surface p-3">
              <StatRow label="Vuelven al disponible">{cancelConfirmView.releaseTotal} pzas</StatRow>
              <StatRow label="Quedan como entregadas">{cancelConfirmView.deliveredTotal} pzas</StatRow>
              <p className="text-xs text-on-surface-soft mt-1">
                El dinero del pedido no cambia: cancelar no crea devoluciones automáticas.
              </p>
            </div>
          </div>
        </Dialog>
      )}
      {savedVersion && (
        <Dialog
          open
          title={savedVersion.kind === "already-saved"
            ? "Este pedido ya está guardado"
            : savedVersion.order.convertedToPointId ? "Pedido convertido a surtido" : "Versión vigente del pedido"}
          onClose={() => setSavedVersion(null)}
          footer={
            savedVersion.kind === "already-saved" ? (
              <Button variant="ghost" onClick={() => setSavedVersion(null)}>Seguir con mi captura</Button>
            ) : savedVersion.order.convertedToPointId ? (
              <div className="flex w-full flex-col gap-2">
                <Button full onClick={() => { setSavedVersion(null); navigate("/ventas/puntos"); }}>Ir a Puntos de venta</Button>
                <Button full variant="secondary" onClick={() => setSavedVersion(null)}>Conservar captura abierta</Button>
              </div>
            ) : undefined
          }
        >
          <div className="space-y-2">
            <p className="text-sm text-on-surface-soft">
              {savedVersion.kind === "already-saved"
                ? "Tu captura anterior ya quedó guardada como este pedido. No se creó un duplicado ni se descartó tu captura nueva: al volver a guardar, la versión guardada tomará tus cambios."
                : savedVersion.order.convertedToPointId
                  ? "El pedido se convirtió en surtido después de que abriste esta captura. Se conserva sin aplicar; la mercancía y su cobro se administran en Puntos de venta."
                  : "Tu captura parte de una revisión anterior; esta es la versión vigente del pedido. Tu captura sigue abierta en el formulario."}
            </p>
            <p className="text-sm text-on-surface-soft">
              {orderFolioLabel(savedVersion.order)} · {savedVersion.order.customerName ?? savedVersion.order.customerId ?? "clienta"} ·{" "}
              {ORDER_STATUS_LABELS[effectiveOrderStatus(savedVersion.order)] ?? effectiveOrderStatus(savedVersion.order)} · revisión{" "}
              {savedVersion.order.revision ?? 0}
            </p>
            <div className="space-y-1">
              {orderItems(savedVersion.order).map((item, index) => (
                <div key={index} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-1 text-sm last:border-0">
                  <span className="min-w-0 flex-1">{item.productName}</span>
                  <span className="text-on-surface-soft">{item.quantity} pzas</span>
                  <span className="font-semibold text-on-surface"><Money exact amount={item.unitPrice} /></span>
                </div>
              ))}
            </div>
            <StatRow label="Total estimado">
              <Money exact amount={orderTotals(savedVersion.order).estimatedTotal} />
            </StatRow>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function OrderLinePhoto({ products, productId, variantId, className = "h-20 w-20" }: { products: Product[]; productId?: string; variantId?: string; className?: string }) {
  const product = products.find((candidate) => candidate.id === productId);
  if (!product) return null;
  // #124: a chosen color shows ITS photo (the exact piece leaving the shelf).
  const variant = variantId ? product.variants?.find((v) => v.id === variantId) : undefined;
  const variantCover = variant?.photos?.find((image) => image.isPrimary) ?? variant?.photos?.[0];
  const cover = variantCover ?? product.images?.find((image) => image.isPrimary) ?? product.images?.[0];
  const src = cover?.url ?? product.imageUrl;
  return (
    <ProductImage
      src={src}
      alt={src ? `Foto de ${product.name}` : `Foto no disponible de ${product.name}`}
      size="thumb"
      className={className}
    />
  );
}
