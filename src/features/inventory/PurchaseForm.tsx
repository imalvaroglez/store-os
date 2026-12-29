import { useRef, useEffect, useMemo, useState } from "react";
import { useStore, newSupplier, newProduct } from "../../app/StoreProvider";
import { DevelopmentDiagnosticsNotice } from "../../app/DevelopmentDiagnosticsNotice";
import {
  Button,
  TabList,
  Disclosure,
  Card,
  CheckboxField,
  SelectField,
  SearchSelect,
  TextField,
  TextArea,
  IconButton,
  Sheet,
  Badge,
  useToast,
} from "../../design-system";
import { suppliersForStore, productsForStore } from "../../lib/selectors";
import { todayIso, nowIso, formatDate } from "../../lib/dates";
import { lastPaymentMethodUsed, PURCHASE_PAYMENT_METHOD_LABEL } from "../financial/position";
import type { PurchasePaymentMethod } from "../../types";
import { formatMoney, formatMoneyExact, moneyToCents, parseAmount, sanitizeDecimalInput } from "../../lib/money";
import { tiersForStore } from "../../lib/pricing";
import { slugify, suggestSkuBase, uniqueProductSku, uniqueProductSlug } from "../../lib/catalog";
import { uid } from "../../lib/ids";
import {
  legacyPurchaseTicket,
  purchaseCostAllocation,
  purchaseProductCosts,
  purchaseProductSaleCosts,
  purchaseSaleExpenseTotalCents,
} from "../../lib/purchases";
import { suggestedProductFor } from "../../lib/supplierLinks";
import { openPurchasePdf } from "../../app/firebase/purchaseDocument";
import { StalePurchaseError } from "../../app/firebase/firestoreData";
import { createIncidentContext, createOperationalTracker, isDevelopmentIncidentCaptureEnabled, reportOperationalEvents, safeIncidentErrorCode, type IncidentContext, type OperationalEvent, type OperationalEventType } from "../../app/firebase/incidentDiagnostics";
import {
  effectivePurchaseStatus,
  isSaleExpense,
  lineStatus,
  purchaseTotals,
  purchaseRecordedTotal,
  purchaseConfirmedTotal,
  purchaseTicketTotals,
  purchaseSourcingExpenseTotal,
  PURCHASE_EXPENSE_CATEGORY_LABEL,
  recalcPurchaseStatus,
  type PriceTierDef,
  type Purchase,
  type PurchaseExpense,
  type PurchaseExpenseCategory,
  type PurchaseLine,
  type PurchaseLineStatus,
  type PurchaseTicket,
  type Supplier,
  type Product,
} from "../../types";
import { purchaseReviewIssues, ticketAmountKey, type PurchaseReviewIssue } from "./purchaseReview";
import {
  unconfirmedAnomalyWarnings,
  verifiedHistoricalUnitCosts,
  type CostAnomalyKind,
} from "./costAnomaly";
import { SupplierForm } from "./SupplierForm";

// Saving only persists the Purchase as a draft.
// "Receive merchandise" (Recibir mercancía) is the only operation that moves inventory.
// Ticket-scoped capture; global filters and trip expenses live in review.
// Navigation and totals remain reachable without returning to the page top.
const LINE_STATUS_LABEL: Record<PurchaseLineStatus, string> = {
  amount_review: "Importe por revisar",
  unlinked: "Sin vincular",
  new_product: "Nuevo",
  linked: "Vinculado",
};
const LINE_STATUS_TONE: Record<PurchaseLineStatus, "warning" | "info" | "success"> = {
  amount_review: "warning",
  unlinked: "warning",
  new_product: "info",
  linked: "success",
};

const EXPENSE_CATEGORY_OPTIONS = Object.entries(PURCHASE_EXPENSE_CATEGORY_LABEL).map(([value, label]) => ({
  value: value as PurchaseExpenseCategory,
  label,
}));

type Filter = "all" | PurchaseLineStatus;

export function PurchaseForm({ purchase, onDone }: { purchase: Purchase; onDone: () => void }) {
  const { state, authUser, activeStore, upsertPurchase, upsertProduct, createDraftProductsForPurchase, receivePurchase, adjustReceivedPurchase, confirmSupplierLink, revokeSupplierLink, classifyPurchasePayment, cloud } = useStore();
  // #279: captured once with the purchase; default = the store's most
  // recent classified record.
  const defaultMethod = lastPaymentMethodUsed({ purchases: state.purchases, expenses: state.expenses });
  const toast = useToast();
  const diagnostics = useRef<{ purchase: IncidentContext; receiving: IncidentContext; tracker: ReturnType<typeof createOperationalTracker> } | null>(null);
  const operationalCaptureEnabled = isDevelopmentIncidentCaptureEnabled(import.meta.env.DEV, import.meta.env.VITE_FIREBASE_PROJECT_ID, import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true");
  if (!diagnostics.current) {
    const tracker = createOperationalTracker();
    diagnostics.current = {
      purchase: createIncidentContext("purchase", purchase.storeId, tracker.sessionId),
      receiving: createIncidentContext("receiving", purchase.storeId, tracker.sessionId),
      tracker,
    };
  }
  const operationalQueues = useRef(new Map<string, { context: IncidentContext; events: OperationalEvent[] }>());
  function flushOperational(context: IncidentContext) {
    if (!operationalCaptureEnabled) return;
    const entry = operationalQueues.current.get(context.operationId);
    if (!entry) return;
    const events = entry.events.splice(0, 25);
    if (entry.events.length === 0) operationalQueues.current.delete(context.operationId);
    if (events.length) void reportOperationalEvents(context, diagnostics.current!.tracker.sessionId, events);
  }
  function recordOperational(context: IncidentContext, type: OperationalEventType, fields: Omit<OperationalEvent, "type" | "sequence" | "elapsedMs"> = {}) {
    if (!operationalCaptureEnabled) return;
    const current = diagnostics.current!;
    const entry = operationalQueues.current.get(context.operationId) ?? { context, events: [] };
    entry.events.push(current.tracker.event(type, fields));
    operationalQueues.current.set(context.operationId, entry);
    if (["editor_create_opened", "editor_edit_opened", "validation_rejected", "save_succeeded", "save_rejected", "draft_saved", "draft_save_failed", "receive_succeeded", "receive_rejected"].includes(type) || entry.events.length >= 8) flushOperational(context);
  }
  // #373: the revision this form is editing against — advanced on every save
  // so the in-place draft loop stays fresh, rejected when another tab moved on.
  const revisionRef = useRef<number | null>(purchase.revision ?? null);
  const purchaseAttempts = useRef(0);
  const receivingAttempts = useRef(0);
  const miniProductContext = useRef<IncidentContext | null>(null);
  const miniProductAttempts = useRef(0);
  const lateExpenseContext = useRef<IncidentContext | null>(null);
  const lateExpenseAttempts = useRef(0);
  // #373 r2 (hallazgo CRÍTICO de revisión): the expense baseline must be «what
  // the form LAST SAVED», not the frozen opening prop — otherwise every save
  // re-appends the form's own prior expenses as «concurrent» assignments and
  // duplicates them (review #416 ronda 2). Advanced together with the revision.
  const baselineRef = useRef<Purchase>(purchase);
  const [draft, setDraft] = useState<Purchase>(() => {
    const editable = effectivePurchaseStatus(purchase) !== "received";
    // #558: the TICKET is the classification unit. Editing seeds each ticket
    // with the contextual suggestion (#279 MAYOR-2: what the form shows is
    // what it saves); a received purchase keeps its historical, purchase-level
    // classification until the operator reclassifies ticket by ticket.
    const suggested = editable ? purchase.paymentMethod ?? defaultMethod : undefined;
    const tickets = (purchase.tickets?.length ? purchase.tickets : [legacyPurchaseTicket(purchase)]).map((ticket) =>
      ticket.paymentMethod || !suggested ? ticket : { ...ticket, paymentMethod: suggested }
    );
    return {
      ...purchase,
      tickets,
      ...(editable ? { costingMethod: "latest_purchase" as const } : {}),
      // #279 QA (MAYOR-2): the contextual default is SELECTED — what the
      // form displays is what it saves (an untouched capture classifies).
      ...(editable && suggested ? { paymentMethod: suggested } : {}),
      lines: purchase.lines.map((line) => ({ ...line, lineId: line.lineId ?? uid("pl"), ...(editable ? { ticketId: line.ticketId ?? tickets[0].id } : {}) })),
    };
  });
  const [activeTicketId, setActiveTicketId] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get("abrir") === draft.id ? params.get("ticket") : null;
    return draft.tickets?.find(ticket => ticket.id === requested)?.id ?? draft.tickets?.[0]?.id ?? legacyPurchaseTicket(draft).id;
  });
  const [creatingSupplier, setCreatingSupplier] = useState(false);
  const [supplierDraft, setSupplierDraft] = useState<Supplier | null>(null);
  const [productLineIdx, setProductLineIdx] = useState<number | null>(null);
  const [productDraft, setProductDraft] = useState<Product | null>(null);
  const [review, setReview] = useState(false);
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [bulkCreating, setBulkCreating] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [expenseAmountDrafts, setExpenseAmountDrafts] = useState<Record<string, string>>({});
  // Post-reception expense capture (FER-02): append-only, never inventory.
  const [lateExpense, setLateExpense] = useState<PurchaseExpense | null>(null);
  const [lateAmountDraft, setLateAmountDraft] = useState("");
  const [savingLate, setSavingLate] = useState(false);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, string>>({});
  const [productQueries, setProductQueries] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!focusTarget) return;
    const root = document.getElementById(focusTarget);
    const field = root?.matches("input, button, select, [tabindex]") ? root : root?.querySelector<HTMLElement>("input, button, select");
    field?.focus();
    field?.scrollIntoView?.({ block: focusTarget.startsWith("review:") ? "start" : "center" });
    setFocusTarget(null);
  }, [focusTarget, review, activeTicketId]);

  useEffect(() => {
    const flushAll = () => [...operationalQueues.current.values()].forEach((entry) => flushOperational(entry.context));
    window.addEventListener("pagehide", flushAll);
    return () => { window.removeEventListener("pagehide", flushAll); flushAll(); };
  }, []);

  useEffect(() => {
    recordOperational(
      diagnostics.current!.purchase,
      state.purchases.some((item) => item.id === purchase.id && item.storeId === purchase.storeId) ? "editor_edit_opened" : "editor_create_opened",
    );
  }, []);

  if (!activeStore) return null;
  const isTiered = activeStore.type === "inventory_tiered";
  const suppliers = suppliersForStore(state.suppliers, activeStore.id);
  const products = productsForStore(state.products, activeStore.id)
    .sort((a, b) => a.name.localeCompare(b.name, "es-MX", { sensitivity: "base" }));
  const locked = effectivePurchaseStatus(draft) === "received";
  const editDisabled = locked || saving || receiving || bulkCreating;
  const tickets = draft.tickets ?? [legacyPurchaseTicket(draft)];
  // #558: per-ticket classification state. Effective method = the received
  // evidence overlay first (#558), then the ticket's own field (editable
  // captures); the uniform method (all tickets agree) mirrors the purchase
  // level for the suggestion engine; a legacy received purchase without
  // ticket evidence keeps its historical label.
  const effectiveTicketMethod = (ticket: PurchaseTicket) =>
    draft.ticketPaymentMethods?.[ticket.id] ?? ticket.paymentMethod;
  const ticketMethods = tickets.map(effectiveTicketMethod);
  const uniformTicketMethod = ticketMethods.length > 0
    && ticketMethods.every((method) => method !== undefined && method === ticketMethods[0])
    ? ticketMethods[0]
    : undefined;
  const hasTicketEvidence = (purchase.tickets ?? []).some((ticket) =>
    purchase.ticketPaymentMethods?.[ticket.id] !== undefined || ticket.paymentMethod !== undefined);
  const legacyWholePurchase = !hasTicketEvidence && purchase.paymentMethod !== undefined;
  const classificationDirty = locked && (
    uniformTicketMethod !== purchase.paymentMethod
    || tickets.some((ticket) => {
      const saved = (purchase.tickets ?? []).find((candidate) => candidate.id === ticket.id);
      return effectiveTicketMethod(ticket) !== (saved ? purchase.ticketPaymentMethods?.[ticket.id] ?? saved.paymentMethod : undefined);
    })
  );
  /** The overlay sent on a received correction: every ticket's effective
   * method (undefined entries stay pending by absence). */
  const classificationOverlay = () => {
    const overlay: Record<string, PurchasePaymentMethod> = {};
    for (const ticket of tickets) {
      const method = effectiveTicketMethod(ticket);
      if (method) overlay[ticket.id] = method;
    }
    return overlay;
  };
  // #211 r3 (UX review): the real weekly flow TYPES the supplier instead of
  // picking it from the list. A typed name that matches an existing supplier
  // resolves to its id — without this, the suggestion and «Recordar» were
  // unreachable in that flow and no association could ever be confirmed.
  const resolveSupplierId = (ticketId: string): string | undefined => {
    const ticket = tickets.find((t) => t.id === ticketId);
    if (!ticket) return undefined;
    if (ticket.supplierId) return ticket.supplierId;
    const typed = (ticket.supplierName ?? "").trim().toLocaleLowerCase("es-MX");
    if (!typed) return undefined;
    return suppliers.find((s) => s.name.trim().toLocaleLowerCase("es-MX") === typed)?.id;
  };
  const activeTicket = tickets.find((ticket) => ticket.id === activeTicketId) ?? tickets[0];
  const activeTotals = draft.tickets ? purchaseTicketTotals(draft, activeTicket.id) : purchaseTotals(draft);

  // Spec §1 totals live in purchaseTotals (single source, shared with status).
  const { merchandise, calculated } = purchaseTotals(draft);
  const sourcingExpenses = draft.sourcingExpenses ?? [];
  const sourcingExpenseTotal = purchaseSourcingExpenseTotal(draft);
  const recordedTotal = purchaseRecordedTotal(draft);
  const incompleteExpenseCount = sourcingExpenses.filter(
    (expense) => !Number.isFinite(expense.amount) || expense.amount <= 0
  ).length;
  // A confirmed total of 0 is REAL (free order); never fall back to `calculated`
  // or the difference would vanish. Missing/non-finite reads as 0 → mismatch.
  const totalPaid = Number.isFinite(activeTicket.totalConfirmed) ? activeTicket.totalConfirmed : 0;
  const mismatch = Math.abs(activeTotals.calculated - totalPaid);
  const mismatchConfirmed =
    draft.confirmedMismatchAmount != null && Math.abs(mismatch - draft.confirmedMismatchAmount) < 0.005;
  const status = recalcPurchaseStatus(draft);
  const reviewIssues = purchaseReviewIssues(draft, amountDrafts, products);
  const inputIssues = reviewIssues.filter((issue) => issue.input);
  const invalidInput = inputIssues.length > 0;
  const missingVariantSelection = reviewIssues.some((issue) => issue.target.startsWith("variant:") || issue.target.startsWith("size:"));
  const fieldError = (key: string) => reviewIssues.find((issue) => issue.target === key && issue.input)?.message;
  // #651: commercial cost anomalies ALERT without blocking (#764 owns the
  // blocking arithmetic); receiving requires a traceable reason per anomaly.
  const anomalyHistory = useMemo(
    () => verifiedHistoricalUnitCosts(state.purchases.filter((item) => item.id !== draft.id)),
    [state.purchases, draft.id]
  );
  const pendingAnomalies = unconfirmedAnomalyWarnings(draft, amountDrafts, products, anomalyHistory);
  const [anomalyReason, setAnomalyReason] = useState("");
  function confirmAnomalousCosts() {
    // FI-F3 (#651 B1): an economic authorization needs a responsible actor;
    // without an authenticated user there is nothing to attribute it to.
    const uid = authUser?.uid;
    if (!anomalyReason.trim() || !uid) return;
    // UX-2: only PENDING anomalies are confirmed — an existing reason/actor
    // for another line is never silently overwritten by a bulk motive.
    const byLine = new Map<string, CostAnomalyKind[]>();
    for (const warning of pendingAnomalies) {
      byLine.set(warning.lineId, [...(byLine.get(warning.lineId) ?? []), warning.kind]);
    }
    const confirmations = { ...(draft.costAnomalyConfirmations ?? {}) };
    for (const [lineId, warnings] of byLine) {
      const warning = pendingAnomalies.find((item) => item.lineId === lineId);
      if (!warning) continue;
      confirmations[lineId] = { reason: anomalyReason.trim(), at: nowIso(), unitCost: warning.unitCost, warnings, by: uid };
    }
    setDraft({ ...draft, costAnomalyConfirmations: confirmations });
    setAnomalyReason("");
  }
  // The single rule lives in recalcPurchaseStatus; the button just obeys it.
  let allocations: ReturnType<typeof purchaseCostAllocation> = [];
  let productCosts: ReturnType<typeof purchaseProductCosts> = new Map();
  let allocationError: string | undefined;
  if (draft.costingMethod === "latest_purchase" && draft.lines.length > 0) {
    try {
      allocations = locked && draft.costAllocations ? draft.costAllocations : purchaseCostAllocation(draft);
      productCosts = purchaseProductCosts(draft, allocations);
    }
    catch (error) { allocationError = error instanceof Error ? error.message : "Revisa los costos de los productos y los gastos."; }
  }
  const canReceive = !locked && status === "ready" && draft.lines.length > 0 && !allocationError && !invalidInput && !missingVariantSelection;
  // Sale-side allocation for the cost card: live while editing; once received,
  // the persisted snapshot plus every post-reception adjustment (FER-02).
  const saleCentsTotal = locked ? purchaseSaleExpenseTotalCents(draft)
    : allocations.reduce((sum, allocation) => sum + (allocation.saleExpenseCents ?? 0), 0);
  const saleByProduct = locked ? purchaseProductSaleCosts(draft)
    : purchaseProductSaleCosts({ ...draft, costAllocations: allocations });
  const quantityByLineId = new Map(draft.lines.map((line) => [line.lineId ?? "", line.quantity]));
  const incompleteTickets = tickets.filter((ticket) => reviewIssues.some((issue) => issue.ticketId === ticket.id));

  const statuses = useMemo(() => draft.lines.map(lineStatus), [draft.lines]);
  const counts = useMemo(() => {
    const c: Record<PurchaseLineStatus, number> = { amount_review: 0, unlinked: 0, new_product: 0, linked: 0 };
    for (const s of statuses) c[s] += 1;
    return c;
  }, [statuses]);
  useEffect(() => {
    if (filter !== "all" && counts[filter] === 0) setFilter("all");
  }, [filter, counts]);
  const hasUnknown = counts.amount_review > 0;
  const activeUnknownCount = draft.lines.filter((line) => line.ticketId === activeTicket.id && line.sourceAmountType === "unknown").length;
  const visible = statuses.map((s, i) => ({ line: draft.lines[i], status: s, idx: i }))
    .filter((r) => review ? filter === "all" || r.status === filter : (r.line.ticketId ?? tickets[0].id) === activeTicket.id);
  const visibleUnlinked = visible.filter((row) => !row.line.productId).length;
  const visibleUnknown = visible.some((row) => row.status === "amount_review");
  const tabsId = `purchase-${draft.id}`;
  const tabValue = review ? "review" : activeTicket.id;

  const blockReason = locked
    ? undefined
    : invalidInput
      ? "Revisa los importes y las cantidades que estás escribiendo"
    : counts.amount_review > 0
      ? `${counts.amount_review} ${counts.amount_review === 1 ? "línea tiene un importe sin interpretar" : "líneas tienen importes sin interpretar"}`
      : counts.unlinked > 0
        ? `${counts.unlinked} ${counts.unlinked === 1 ? "línea no está vinculada a un producto" : "líneas no están vinculadas a un producto"}`
        : incompleteExpenseCount > 0
          ? `${incompleteExpenseCount} ${incompleteExpenseCount === 1 ? "gasto necesita" : "gastos necesitan"} un importe mayor que cero`
        : allocationError
          ? allocationError
        : incompleteTickets.length > 0
          ? `Revisa los productos y el total pagado de ${incompleteTickets.length === 1 ? "un ticket" : `${incompleteTickets.length} tickets`}`
        : mismatch > 0.5 && !mismatchConfirmed
          ? `diferencia de ${formatMoneyExact(mismatch)} sin confirmar`
          : undefined;

  function invalidateMismatch(d: Purchase): Purchase {
    return d.confirmedMismatchAmount != null ? { ...d, confirmedMismatchAmount: undefined } : d;
  }
  function ticketLabel(ticket: PurchaseTicket, index: number) {
    return `${ticket.folio ? `#${ticket.folio}` : `Ticket ${index + 1}`} · ${suppliers.find((supplier) => supplier.id === ticket.supplierId)?.name ?? ticket.supplierName ?? "Sin proveedor"}`;
  }
  function updateTicket(patch: Partial<PurchaseTicket>) {
    const nextTickets = tickets.map((ticket) => ticket.id === activeTicket.id ? { ...ticket, ...patch } : ticket);
    setDraft(invalidateMismatch({ ...draft, tickets: nextTickets, totalConfirmed: nextTickets.reduce((sum, ticket) => sum + ticket.totalConfirmed, 0) }));
  }
  function selectTicket(id: string) {
    setActiveTicketId(id);
    setReview(false);
  }
  function showReview() { setReview(true); setFocusTarget(`review:${draft.id}`); }
  function openIssue(issue: PurchaseReviewIssue) {
    selectTicket(issue.ticketId);
    setFocusTarget(issue.target);
  }
  function addTicket() {
    const ticket: PurchaseTicket = { id: uid("pt"), totalConfirmed: 0 };
    setDraft(invalidateMismatch({ ...draft, tickets: [...tickets, ticket], costingMethod: "latest_purchase" }));
    selectTicket(ticket.id);
  }
  function removeTicket() {
    if (tickets.length <= 1 || draft.lines.some((line) => line.ticketId === activeTicket.id)) return;
    const next = tickets.filter((ticket) => ticket.id !== activeTicket.id);
    setDraft(invalidateMismatch({ ...draft, tickets: next, totalConfirmed: next.reduce((sum, ticket) => sum + ticket.totalConfirmed, 0) }));
    selectTicket(next[0].id);
  }
  function addLine() {
    // Any line change — including adding — invalidates a prior confirmation.
    recordOperational(diagnostics.current!.purchase, "line_added");
    setDraft(invalidateMismatch({ ...draft, lines: [...draft.lines, { lineId: uid("pl"), ticketId: activeTicket.id, productId: "", name: "", quantity: 1, unitCost: 0 }] }));
  }
  function updateLine(idx: number, patch: Partial<PurchaseLine>) {
    if (patch.variantId) recordOperational(diagnostics.current!.purchase, "variant_selected", { productId: draft.lines[idx]?.productId, variantId: patch.variantId });
    if (patch.variantSizeId) recordOperational(diagnostics.current!.purchase, "size_selected", { productId: draft.lines[idx]?.productId, variantId: draft.lines[idx]?.variantId, sizeId: patch.variantSizeId });
    if (patch.unitCost != null) {
      const key = `line:${draft.lines[idx].lineId}`;
      setAmountDrafts((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
    // Any line edit invalidates a prior explicit mismatch confirmation.
    setDraft(invalidateMismatch({ ...draft, lines: draft.lines.map((l, i) => (i === idx ? { ...l, ...patch } : l)) }));
  }
  function removeLine(idx: number) {
    const line = draft.lines[idx];
    const lineId = line.lineId;
    recordOperational(diagnostics.current!.purchase, "line_removed", { productId: line.productId || undefined, variantId: line.variantId, sizeId: line.variantSizeId });
    setAmountDrafts((previous) => {
      const next = { ...previous };
      delete next[`line:${lineId}`]; delete next[`quantity:${lineId}`];
      return next;
    });
    setDraft(invalidateMismatch({ ...draft, lines: draft.lines.filter((_, i) => i !== idx) }));
  }
  function setAdjustment(field: "discount" | "shipping" | "tax", raw: string) {
    setAmountDrafts((previous) => ({ ...previous, [ticketAmountKey(activeTicket.id, field)]: raw }));
    updateTicket({ [field]: parseAmount(raw) ?? 0 });
  }
  function setTotalPaid(raw: string) {
    setAmountDrafts((previous) => ({ ...previous, [ticketAmountKey(activeTicket.id, "totalConfirmed")]: raw }));
    updateTicket({ totalConfirmed: parseAmount(raw) ?? 0 });
  }
  function setUnitCost(idx: number, raw: string) {
    updateLine(idx, { unitCost: parseAmount(raw) ?? 0 });
    // Keep the editable text so a trailing decimal separator survives typing.
    setAmountDrafts((previous) => ({ ...previous, [`line:${draft.lines[idx].lineId}`]: raw }));
  }
  function updateExpense(id: string, patch: Partial<PurchaseExpense>) {
    setDraft({
      ...draft,
      sourcingExpenses: sourcingExpenses.map((expense) =>
        expense.id === id ? { ...expense, ...patch } : expense
      ),
    });
  }
  function addExpense() {
    setDraft({
      ...draft,
      sourcingExpenses: [
        ...sourcingExpenses,
        { id: uid("pe"), category: "sourcing_transport", amount: 0 },
      ],
    });
  }
  function removeExpense(id: string) {
    setDraft({
      ...draft,
      sourcingExpenses: sourcingExpenses.filter((expense) => expense.id !== id),
    });
    setExpenseAmountDrafts((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }
  function setExpenseAmount(id: string, raw: string) {
    setExpenseAmountDrafts((previous) => ({ ...previous, [id]: raw }));
    const parsed = parseAmount(raw);
    const amount = parsed == null ? 0 : moneyToCents(parsed) / 100;
    updateExpense(id, { amount });
  }
  function setQuantity(idx: number, raw: string) {
    const parsed = parseAmount(raw);
    const qty = parsed != null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    const line = draft.lines[idx];
    // When the printed amount is the LINE total, the unit cost follows quantity.
    const unitCost = qty > 0 && line.sourceAmountType === "line" && line.sourceAmount != null ? line.sourceAmount / qty : line.unitCost;
    updateLine(idx, { quantity: qty, unitCost });
    setAmountDrafts((previous) => ({ ...previous, [`quantity:${line.lineId}`]: raw }));
  }
  function openMiniForm(idx: number) {
    if (!activeStore) return;
    if (!cloud) { toast.error("Inicia sesión y conecta Firebase para crear productos."); return; }
    const line = draft.lines[idx];
    const costIssue = inputIssues.find((issue) => issue.target === `line:${line.lineId}`);
    if (costIssue) {
      openIssue(costIssue);
      toast.error("Corrige el costo por pieza antes de crear este producto.");
      return;
    }
    const base = newProduct(activeStore.id);
    miniProductContext.current = createIncidentContext("product", activeStore.id, diagnostics.current!.tracker.sessionId);
    miniProductAttempts.current = 0;
    recordOperational(miniProductContext.current, "editor_create_opened");
    const fullName = line.variant ? `${line.name} ${line.variant}` : line.name;
    setProductDraft({
      ...base,
      name: fullName,
      cost: line.unitCost,
      sku: uniqueProductSku(products, activeStore.id, base.id, suggestSkuBase(fullName, activeStore.skuPrefix ?? "")),
    });
    setProductLineIdx(idx);
  }
  function pickProduct(idx: number, productId: string) {
    const product = products.find((p) => p.id === productId);
    recordOperational(diagnostics.current!.purchase, "product_selected", { productId, productStatus: product?.status ?? "published" });
    if (product) {
      setProductQueries((previous) => ({ ...previous, [draft.lines[idx].lineId!]: product.name }));
      // Linking identifies the product; it does not edit the purchase amount
      // or interpret the printed ticket. Both are explicit operator actions.
      // The ticket's own text is likewise never replaced (#206): the linked
      // product shows in "Producto en Store OS", and "Producto del ticket"
      // only prefills from the product when nothing was captured yet.
      const captured = draft.lines[idx].name.trim();
      updateLine(idx, {
        productId,
        name: captured || product.name,
        matchStatus: "matched",
        // #124: the color belongs to the newly linked product; #461: so does
        // the talla — both reset on relink, never silently reassigned.
        variantId: undefined,
        variantSizeId: undefined,
      });
    } else {
      // Unlinking clears the association only — the captured ticket text
      // stays exactly as the operator typed or imported it.
      updateLine(idx, { productId: "", matchStatus: "unmatched" });
    }
  }
  // Different suppliers can print different amount semantics. Resolve only
  // the selected ticket, leaving other tickets and their edited text intact.
  function resolveTicketAmounts(type: "unit" | "line") {
    const targets = draft.lines.filter((line) => line.ticketId === activeTicket.id && line.sourceAmountType === "unknown");
    setAmountDrafts((previous) => {
      const next = { ...previous };
      for (const line of targets) delete next[`line:${line.lineId}`];
      return next;
    });
    setDraft(invalidateMismatch({
      ...draft,
      lines: draft.lines.map((l) =>
        l.ticketId === activeTicket.id && l.sourceAmountType === "unknown" && l.sourceAmount != null
          ? { ...l, sourceAmountType: type, unitCost: type === "unit" ? l.sourceAmount : l.sourceAmount / (l.quantity || 1) }
          : l
      ),
    }));
  }
  function resolveAmount(idx: number, type: "unit" | "line") {
    const l = draft.lines[idx];
    if (l.sourceAmount == null) return;
    updateLine(idx, { sourceAmountType: type, unitCost: type === "unit" ? l.sourceAmount : l.sourceAmount / (l.quantity || 1) });
  }

  async function saveDraft(receive = false) {
    if (saving || receiving) return;
    const purchaseContext = diagnostics.current!.purchase;
    const receivingContext = diagnostics.current!.receiving;
    if (!cloud) {
      recordOperational(receive ? receivingContext : purchaseContext, "save_rejected", { stage: "frontend", errorCode: "unknown", reason: "network_unavailable" });
      toast.error("Inicia sesión y conecta Firebase para guardar la compra de inventario.");
      return;
    }
    if (invalidInput) { recordOperational(purchaseContext, "validation_rejected", { stage: "validation", errorCode: "validation.purchase.invalid_fields", reason: "invalid_fields" }); showReview(); toast.error("Revisa los importes y las cantidades que estás escribiendo."); return; }
    if (incompleteExpenseCount > 0) {
      recordOperational(purchaseContext, "validation_rejected", { stage: "validation", errorCode: "validation.purchase.incomplete_expense", reason: "incomplete_expense" });
      toast.error("Completa el importe de cada gasto o quita los gastos vacíos.");
      return;
    }
    if (draft.lines.length === 0) {
      recordOperational(purchaseContext, "validation_rejected", { stage: "validation", errorCode: "validation.purchase.no_purchase_lines", reason: "no_purchase_lines" });
      toast.error("Agrega al menos una pieza.");
      return;
    }
    if (receive && !canReceive) {
      recordOperational(receivingContext, "validation_rejected", { stage: "validation", errorCode: "validation.receiving.purchase_not_receivable", reason: "purchase_not_receivable" });
      toast.error(blockReason ? `No se puede recibir: ${blockReason}.` : "Resuelve la compra antes de recibir.");
      return;
    }
    // #651: an anomalous cost is NOT rejected (the value is preserved); it
    // only requires an explicit traceable reason before it enters inventory.
    if (receive && pendingAnomalies.length > 0) {
      showReview();
      toast.error("Confirma el motivo de cada costo excepcional antes de recibir.");
      return;
    }
    // Saving persists ONLY the purchase — never products (lifecycle contract).
    const next: Purchase = {
      ...draft,
      // Materialize the resolved supplier ids so the purchase (and the next
      // one opened from it) carries a real supplier, not just typed text.
      tickets: tickets.map((ticket) =>
        ticket.supplierId || !ticket.supplierName
          ? ticket
          : { ...ticket, supplierId: resolveSupplierId(ticket.id) ?? undefined }
      ),
      subtotal: merchandise,
      totalConfirmed: purchaseConfirmedTotal(draft),
      status: receive ? "ready" : status,
      // #558: the purchase level only asserts a method when EVERY ticket
      // agrees on the same one; mixed or pending classifications stay per
      // ticket.
      paymentMethod: tickets.length > 0
        && tickets.every((ticket) => ticket.paymentMethod !== undefined)
        && tickets.every((ticket) => ticket.paymentMethod === tickets[0].paymentMethod)
        ? (tickets[0].paymentMethod as PurchasePaymentMethod)
        : undefined,
      updatedAt: nowIso(),
    };
    setSaving(true);
    const saveStartedAt = performance.now();
    const attempt = (purchaseAttempts.current += 1);
    recordOperational(purchaseContext, "save_attempted", { attempt });
    try {
      // #373: revision contract — the save is rejected if the purchase changed
      // in another tab/device since THIS form loaded it (no silent last-wins).
      // The saved revision is kept for the in-place "Borrador guardado" loop.
      const saved = await upsertPurchase(next, revisionRef.current, baselineRef.current, purchaseContext);
      // The provider returns the SAVED purchase (with its fresh revision);
      // stay defensive for a void return so the receive step below never
      // depends on it.
      if (saved) {
        revisionRef.current = saved.revision ?? revisionRef.current;
        baselineRef.current = saved; // r2: expenses saved here are «known» next save
        Object.assign(next, saved);
      }
    } catch (e) {
      recordOperational(purchaseContext, "save_rejected", {
        stage: "persistence", errorCode: safeIncidentErrorCode(e, "purchase", "persistence"),
        durationMs: Math.max(0, Math.round(performance.now() - saveStartedAt)),
        reason: e instanceof StalePurchaseError ? "stale_revision" : "server_rejected", attempt,
      });
      toast.error(e instanceof StalePurchaseError
        ? e.message
        : "No se pudo guardar la compra. Revisa tu conexión e intenta de nuevo.");
      return;
    } finally {
      setSaving(false);
    }
    if (!receive) {
      setDraft(next);
      recordOperational(purchaseContext, "draft_saved", { durationMs: Math.max(0, Math.round(performance.now() - saveStartedAt)), attempt });
      toast.success("Borrador guardado.");
      return;
    }
    recordOperational(purchaseContext, "save_succeeded", { durationMs: Math.max(0, Math.round(performance.now() - saveStartedAt)), attempt });
    setReceiving(true);
    const receiveStartedAt = performance.now();
    const receiveAttempt = (receivingAttempts.current += 1);
    recordOperational(receivingContext, "receive_attempted", { attempt: receiveAttempt });
    try {
      const result = await receivePurchase(next, receivingContext);
      recordOperational(receivingContext, "receive_succeeded", { durationMs: Math.max(0, Math.round(performance.now() - receiveStartedAt)), attempt: receiveAttempt, ...(result === "already" ? { reason: "already_saved" as const } : {}) });
      toast.success(
        result === "already"
          ? "Esta compra ya había sido recibida; el inventario no cambió."
          : "Compra recibida: el inventario se actualizó."
      );
      onDone();
    } catch (e) {
      recordOperational(receivingContext, "receive_rejected", {
        stage: "persistence", errorCode: safeIncidentErrorCode(e, "receiving", "persistence"),
        durationMs: Math.max(0, Math.round(performance.now() - receiveStartedAt)), reason: "server_rejected", attempt: receiveAttempt,
      });
      toast.error(e instanceof Error && !("code" in e) && e.message ? e.message : "No se pudo recibir la mercancía. Intenta de nuevo.");
    } finally {
      setReceiving(false);
    }
  }

  // Post-reception expense (FER-02): append-only evidence via its own cloud
  // transaction; the received inventory snapshot never changes.
  async function saveLateExpense() {
    if (!lateExpense) return;
    const context = lateExpenseContext.current ?? createIncidentContext("receiving", draft.storeId, diagnostics.current!.tracker.sessionId);
    const parsed = parseAmount(lateAmountDraft);
    if (parsed == null || parsed <= 0) {
      recordOperational(context, "validation_rejected", { stage: "validation", reason: "invalid_amount", errorCode: "validation.receiving.invalid_amount" });
      toast.error("Escribe un importe mayor que cero.");
      return;
    }
    const amount = moneyToCents(parsed) / 100;
    const startedAt = performance.now();
    const attempt = (lateExpenseAttempts.current += 1);
    recordOperational(context, "save_attempted", { attempt });
    setSavingLate(true);
    try {
      const updated = await adjustReceivedPurchase(draft, { ...lateExpense, amount }, context);
      recordOperational(context, "save_succeeded", { durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt });
      setDraft((d) => ({
        ...d,
        sourcingExpenses: updated.sourcingExpenses,
        saleCostAdjustments: updated.saleCostAdjustments,
        updatedAt: updated.updatedAt,
      }));
      setLateExpense(null);
      setLateAmountDraft("");
      toast.success("Gasto agregado a la compra recibida.");
    } catch (e) {
      recordOperational(context, "save_rejected", { stage: "persistence", errorCode: safeIncidentErrorCode(e, "receiving", "persistence"), reason: "server_rejected", durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt });
      toast.error(e instanceof Error && !("code" in e) && e.message ? e.message : "No se pudo guardar el gasto. Revisa tu conexión e intenta de nuevo.");
    } finally {
      setSavingLate(false);
    }
  }

  // Bulk-create one private product per unlinked line (cloud-only). SKUs avoid collisions within the batch.
  async function bulkCreateProducts() {
    if (!activeStore || !cloud) return;
    if (invalidInput || incompleteExpenseCount > 0) {
      showReview();
      toast.error("Revisa los campos pendientes antes de crear el lote y guardar la compra.");
      return;
    }
    const targets = visible.filter((row) => !row.line.productId);
    if (!targets.length) return;
    if (visibleUnknown) {
      toast.error("Primero interpreta los importes (unitario o total por línea).");
      return;
    }
    if (targets.length > 499) {
      toast.error(`Son ${targets.length} líneas; el máximo por lote es 499.`);
      return;
    }
    setBulkCreating(true);
    const startedAt = performance.now();
    const attempt = (purchaseAttempts.current += 1);
    recordOperational(diagnostics.current!.purchase, "save_attempted", { attempt });
    try {
      // `products` is the store-scoped selector (never raw state.products).
      // The SKU generator sees the accumulated batch so two lines with the
      // same name can never collide inside one lot.
      const batchProducts: Product[] = [];
      const lines = draft.lines.map((l, i) => {
        if (l.productId || !visible.some((row) => row.idx === i)) {
          return l;
        }
        const base = newProduct(activeStore.id);
        const fullName = l.variant ? `${l.name} ${l.variant}` : l.name;
        const seen = [...batchProducts, ...products];
        const sku = uniqueProductSku(seen, activeStore.id, base.id, suggestSkuBase(fullName, activeStore.skuPrefix ?? ""));
        // #356: the BULK path must initialize the ficha exactly like the
        // mini form (hotfix 1.15.1): a public route and a tracked zero shelf —
        // never a blank-inventory ficha waiting for its first reception.
        const slug = uniqueProductSlug(seen, activeStore.id, base.id, slugify(fullName));
        batchProducts.push({
          ...base,
          name: fullName,
          cost: l.unitCost,
          sku,
          slug,
          ...(activeStore.type === "inventory_tiered" ? { quantityOnHand: 0 } : {}),
        });
        return { ...l, productId: base.id, matchStatus: "new_product" as const };
      });
      // The batch itself must carry the invalidation, not just local state.
      const next: Purchase = invalidateMismatch({ ...draft, lines, subtotal: merchandise, updatedAt: nowIso() });
      await createDraftProductsForPurchase(batchProducts, next, diagnostics.current!.purchase);
      setDraft(next);
      recordOperational(diagnostics.current!.purchase, "save_succeeded", { durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt });
      toast.success(`${batchProducts.length} ${batchProducts.length === 1 ? "producto creado" : "productos creados"} y vinculados.`);
    } catch (error) {
      recordOperational(diagnostics.current!.purchase, "save_rejected", {
        stage: "persistence", errorCode: safeIncidentErrorCode(error, "purchase", "persistence"),
        reason: "server_rejected", durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt,
      });
      toast.error("No se pudo crear el lote. Revisa tu conexión e intenta de nuevo.");
    } finally {
      setBulkCreating(false);
    }
  }

  const supplierSuggestion =
    activeTicket.supplierName &&
    !suppliers.some((s) => s.name.toLowerCase() === activeTicket.supplierName!.toLowerCase())
      ? activeTicket.supplierName
      : undefined;
  // The detected-supplier hint shows whenever the PDF named one, even after
  // linking, so "Usar" stays reachable for an existing match (spec §2).
  const matchingSupplier = activeTicket.supplierName
    ? suppliers.find((s) => s.name.toLowerCase() === activeTicket.supplierName!.toLowerCase())
    : undefined;

  const linesSection = (
<div className="min-w-0 space-y-3">
        <h2 className="font-semibold text-ink">{review ? "Productos de toda la compra" : "Productos de este ticket"}</h2>
        {review && <div className="flex flex-wrap gap-1">
          <FilterChip active={filter === "all"} onClick={() => setFilter("all")} label={`Todas (${draft.lines.length})`} />
          {counts.amount_review > 0 && <FilterChip active={filter === "amount_review"} onClick={() => setFilter("amount_review")} label={`Importes (${counts.amount_review})`} />}
          {counts.unlinked > 0 && <FilterChip active={filter === "unlinked"} onClick={() => setFilter("unlinked")} label={`Sin vincular (${counts.unlinked})`} />}
          {counts.new_product > 0 && <FilterChip active={filter === "new_product"} onClick={() => setFilter("new_product")} label={`Nuevos (${counts.new_product})`} />}
          {counts.linked > 0 && <FilterChip active={filter === "linked"} onClick={() => setFilter("linked")} label={`Vinculadas (${counts.linked})`} />}
        </div>}
        {visible.length === 0 && <p className="text-sm text-ink-soft">{review ? "No hay productos con este filtro." : "Agrega los productos de este ticket."}</p>}
        {visible.map(({ line, status: st, idx }) => (
          <Card key={line.lineId} className="p-3! bg-surface-muted! space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone={LINE_STATUS_TONE[st]}>{LINE_STATUS_LABEL[st]}</Badge>
              {review && <span className="text-xs text-ink-soft">{ticketLabel(tickets.find((ticket) => ticket.id === line.ticketId) ?? tickets[0], tickets.findIndex((ticket) => ticket.id === line.ticketId))}</span>}
              {!locked && <IconButton variant="ghost" aria-label="Quitar línea" disabled={editDisabled} onClick={() => removeLine(idx)}>✕</IconButton>}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <TextField aria-label="Producto del ticket" label="Producto del ticket" value={line.name} disabled={editDisabled}
                onChange={(e) => updateLine(idx, { name: e.target.value, matchStatus: e.target.value ? line.matchStatus : "unmatched" })} />
              <div id={`link:${line.lineId}`} className="min-w-0 scroll-mt-48">
                {(() => {
                  // #211: a CONFIRMED association for this exact supplier+code
                  // suggests the product — an explicit, reviewable action, never
                  // an automatic selection.
                  if (line.productId || editDisabled) return null;
                  const supplierId = line.ticketId ? resolveSupplierId(line.ticketId) : undefined;
                  const suggestion = supplierId && line.name.trim()
                    ? suggestedProductFor(state.supplierLinks ?? [], activeStore.id, supplierId, line.name)
                    : null;
                  const product = suggestion ? products.find((p) => p.id === suggestion.productId) : undefined;
                  if (!product) return null;
                  return (
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="text-xs text-on-surface-soft">
                        Compras previas con «{line.name.trim()}» de este proveedor: {product.name}
                      </span>
                      <Button size="sm" variant="secondary" onClick={() => pickProduct(idx, product.id)}>
                        Usar {product.name}
                      </Button>
                    </div>
                  );
                })()}
                <SearchSelect label="Producto en Store OS"
                  value={productQueries[line.lineId!] ?? products.find((product) => product.id === line.productId)?.name ?? ""}
                  disabled={editDisabled} onChange={(value) => {
                    setProductQueries((previous) => ({ ...previous, [line.lineId!]: value }));
                    if (line.productId) updateLine(idx, { productId: "", matchStatus: "unmatched" });
                  }} onSelect={(option) => pickProduct(idx, option.value)}
                  options={products.map((product) => ({
                    value: product.id,
                    label: product.name,
                    detail: product.variants?.length
                      ? `Por colores: ${product.variants.map((v) => `${v.color} ${v.quantityOnHand ?? 0}`).join(", ")}`
                      : `Existencia: ${product.quantityOnHand ?? 0}`,
                    keywords: [product.sku, ...(product.variants?.map((v) => v.sku) ?? [])].filter(Boolean).join(" "),
                  }))}
                  placeholder="Buscar por nombre o clave…" action={{ label: "+ Crear nuevo producto", onClick: () => openMiniForm(idx) }} />
              </div>
            </div>
            {(() => {
              // #211: linking a captured code offers to REMEMBER the association
              // for future purchases of this supplier — explicit confirmation
              // only, never silent learning.
              if (editDisabled) return null;
              const supplierId = line.ticketId ? resolveSupplierId(line.ticketId) : undefined;
              const captured = line.name.trim();
              if (!line.productId || !supplierId || !captured) return null;
              const existing = suggestedProductFor(state.supplierLinks ?? [], activeStore.id, supplierId, captured);
              if (existing?.productId === line.productId) {
                return (
                  <div className="flex flex-wrap items-center gap-2 mt-2">
                    <p className="text-xs text-on-surface-soft">Asociación recordada para «{captured}» de este proveedor.</p>
                    {/* #211: a wrong or dead association can be FORGOTTEN here —
                        future captures stop suggesting it; purchases that already
                        used it keep their recorded product and cost. */}
                    <Button size="sm" variant="ghost" className="px-0!"
                      onClick={() => void revokeSupplierLink(activeStore.id, supplierId, captured)
                        .then(() => toast.success("Asociación olvidada: ya no se sugerirá en compras futuras."))
                        // Same catch+toast contract as «Recordar» — a failed
                        // revoke must SAY so, never pass as forgotten.
                        .catch(() => toast.error("No se pudo olvidar la asociación. Inténtalo de nuevo."))}
                    >
                      Olvidar «{captured}»
                    </Button>
                  </div>
                );
              }
              const linkedName = products.find((p) => p.id === line.productId)?.name ?? "producto";
              return (
                <Button size="sm" variant="ghost" className="px-0! mt-2"
                  onClick={() => void confirmSupplierLink({
                    storeId: activeStore.id,
                    supplierId,
                    code: captured,
                    productId: line.productId,
                    productName: linkedName,
                  })
                    .then(() => toast.success("Asociación recordada para futuras compras."))
                    // #211 r2 M2: a failed save must SAY so — same catch+toast
                    // contract as the rest of the form, never a silent rejection.
                    .catch(() => toast.error("No se pudo guardar la asociación. Inténtalo de nuevo."))}
                >
                  Recordar «{captured}» → {linkedName}
                </Button>
              );
            })()}
            {(() => {
              // #124 (decisión 2): buying a design sold by color targets the
              // exact color — reception adjusts that color's cost and shelf.
              // #355: the color NAME is the label; the full clave rides as a
              // secondary detail in the hint, not inside the option label.
              const product = products.find((item) => item.id === line.productId);
              if (!product || !product.variants?.length) return null;
              const selected = product.variants.find((v) => v.id === line.variantId);
              return (
                <>
                <SelectField
                  id={`variant:${line.lineId}`}
                  label="Color comprado"
                  value={selected ? line.variantId! : ""}
                  disabled={editDisabled}
                  onChange={(value) => updateLine(idx, { variantId: value || undefined, variantSizeId: undefined })}
                  hint={`Se vende por color: la compra va a un color concreto.${selected?.sku ? ` Clave: ${selected.sku}.` : ""}`}
                  placeholder="Elige un color"
                  options={product.variants.map((variant) => ({
                    value: variant.id,
                    label: variant.color || "Color sin nombre",
                  }))}
                />
                {/* #461: a color that sells by size receives its EXACT
                    combination — only its own tallas exist as options and the
                    clave rides in the hint, never retyped. */}
                {selected?.sizes?.length ? (
                  <SelectField
                    id={`size:${line.lineId}`}
                    label="Talla comprada"
                    value={selected.sizes.some((size) => size.id === line.variantSizeId) ? line.variantSizeId! : ""}
                    disabled={editDisabled}
                    onChange={(value) => updateLine(idx, { variantSizeId: value || undefined })}
                    hint={`Ese color se vende por talla: la compra va a una combinación concreta.${
                      selected.sizes.find((s) => s.id === line.variantSizeId)?.sku ? ` Clave: ${selected.sizes.find((s) => s.id === line.variantSizeId)!.sku}.` : ""
                    }`}
                    placeholder="Elige una talla"
                    options={selected.sizes.map((size) => ({
                      value: size.id,
                      label: size.size,
                    }))}
                  />
                ) : null}
                </>
              );
            })()}
            <div className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_auto] gap-3 items-start">
              <TextField id={`quantity:${line.lineId}`} aria-label="Cantidad" label="Cantidad" inputMode="numeric"
                value={amountDrafts[`quantity:${line.lineId}`] ?? line.quantity.toString()} disabled={editDisabled}
                error={fieldError(`quantity:${line.lineId}`)} onChange={(e) => setQuantity(idx, e.target.value)} />
              <TextField id={`line:${line.lineId}`} aria-label="Costo por pieza" label="Costo por pieza" inputMode="decimal"
                value={amountDrafts[`line:${line.lineId}`] ?? (line.unitCost ?? 0).toString()} disabled={editDisabled}
                error={fieldError(`line:${line.lineId}`)} onChange={(e) => setUnitCost(idx, e.target.value)} />
              <div className="col-span-2 sm:col-span-1 sm:text-right text-sm"><p className="text-xs text-ink-soft">Total de la línea</p><p className="font-semibold py-2">{formatMoneyExact(line.quantity * (line.unitCost ?? 0))}</p></div>
            </div>
            {line.sourceAmount != null && <div id={`source:${line.lineId}`} className="flex flex-wrap items-center gap-2 text-sm scroll-mt-48">
              <span className="text-ink-soft">Importe del PDF: {formatMoneyExact(line.sourceAmount)}</span>
              {st === "amount_review" && !locked && <>
                <Button size="sm" variant="secondary" disabled={editDisabled} onClick={() => resolveAmount(idx, "unit")}>Unitario</Button>
                <Button size="sm" variant="secondary" disabled={editDisabled} onClick={() => resolveAmount(idx, "line")}>Total línea</Button>
              </>}
            </div>}
          </Card>
        ))}
        {!locked && <div className="flex flex-wrap gap-2">
          {!review && <Button id={`add:${activeTicket.id}`} size="sm" variant="secondary" disabled={editDisabled} onClick={addLine}>+ Agregar línea</Button>}
          {cloud && visibleUnlinked > 1 && !visibleUnknown && <Button size="sm" variant="secondary" disabled={editDisabled || invalidInput || incompleteExpenseCount > 0} onClick={() => void bulkCreateProducts()}>
            {bulkCreating ? "Creando…" : `Crear ${visibleUnlinked} productos`}
          </Button>}
        </div>}
      </div>
  );

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <DevelopmentDiagnosticsNotice enabled={import.meta.env.DEV && import.meta.env.VITE_FIREBASE_PROJECT_ID === "store-os-dev" && import.meta.env.VITE_STORE_OS_DIAGNOSTICS_ENABLED === "true"} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <TextField label="Nombre de la compra" placeholder="Ej. Centro joyero — 30 de octubre" value={draft.name ?? ""} disabled={editDisabled} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        <Card className="p-3! bg-surface-muted! text-sm">
          Una compra reúne los tickets del mismo viaje o surtido, aunque sean de distintos proveedores.
        </Card>
      </div>
      <div className="sticky top-(--admin-header-height,0px) z-30 bg-paper border-y border-edge py-2 space-y-2">
        <TabList id={tabsId} label="Tickets y revisión" value={tabValue} disabled={saving || receiving || bulkCreating}
          items={[...tickets.map((ticket, index) => ({ value: ticket.id, label: ticketLabel(ticket, index) })), { value: "review", label: "Revisión general" }]}
          onChange={(value) => value === "review" ? setReview(true) : selectTicket(value)} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-ink min-w-0 wrap-break-word">{review ? "Todos los tickets y gastos de la compra" : ticketLabel(activeTicket, tickets.indexOf(activeTicket))}</p>
          {!locked && <Button size="sm" variant="secondary" disabled={editDisabled} onClick={addTicket}>+ Agregar ticket</Button>}
        </div>
      </div>
      <section id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-tab-${tabValue}`} className="space-y-4">
      {review && (
        <section id={`review:${draft.id}`} tabIndex={-1} aria-label="Resumen de tickets" className="space-y-3 scroll-mt-[calc(var(--admin-header-height,0px)+9rem)]">
          <h2 className="font-semibold text-ink">Revisa antes de recibir</h2>
          <p className="text-sm text-ink-soft">Guardar borrador conserva la captura. Recibir mercancía actualiza el inventario cuando todos los tickets están completos.</p>
          {tickets.map((ticket, index) => {
            const totals = draft.tickets ? purchaseTicketTotals(draft, ticket.id) : purchaseTotals(draft);
            const issues = locked ? [] : reviewIssues.filter((issue) => issue.ticketId === ticket.id);
            return (
              <Card key={ticket.id} className="space-y-2 p-3!">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold text-ink">{ticketLabel(ticket, index)}</h3>
                  <Badge tone={issues.length ? "warning" : "success"}>{issues.length ? `${issues.length} pendientes` : locked ? "Recibido" : "Completo"}</Badge>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-sm">
                  <div><dt className="text-ink-soft">Calculado</dt><dd>{formatMoneyExact(totals.calculated)}</dd></div>
                  <div><dt className="text-ink-soft">Pagado</dt><dd>{formatMoneyExact(ticket.totalConfirmed)}</dd></div>
                  <div><dt className="text-ink-soft">Diferencia</dt><dd>{formatMoneyExact(Math.abs(totals.calculated - ticket.totalConfirmed))}</dd></div>
                  <div>
                    <dt className="text-ink-soft">Forma de pago</dt>
                    <dd>{effectiveTicketMethod(ticket)
                      ? PURCHASE_PAYMENT_METHOD_LABEL[effectiveTicketMethod(ticket)!]
                      : locked && legacyWholePurchase
                        ? `${PURCHASE_PAYMENT_METHOD_LABEL[purchase.paymentMethod!]} (toda la compra)`
                        : "Pendiente de clasificar"}</dd>
                  </div>
                </dl>
                {issues.length > 0 && <ul className="space-y-1">{issues.slice(0, 3).map((issue, i) => (
                  <li key={`${issue.target}:${i}`}><Button variant="ghost" className="text-left text-danger! whitespace-normal" onClick={() => openIssue(issue)}>
                    <span className="sr-only">{ticketLabel(ticket, index)}: </span>{issue.message}
                  </Button></li>
                ))}</ul>}
                {issues.length > 3 && <p className="text-xs text-ink-soft">Y {issues.length - 3} pendientes más en este ticket.</p>}
                <Button variant="secondary" size="sm" onClick={() => { selectTicket(ticket.id); setFocusTarget(ticketAmountKey(ticket.id, "totalConfirmed")); }}>
                  {locked ? "Ver ticket" : "Revisar ticket"}
                </Button>
              </Card>
            );
          })}
        </section>
      )}
      {!review && <>
      {/* ── Cabecera ── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <SelectField
            label="Proveedor"
            value={activeTicket.supplierId ?? ""}
            onChange={(v) => updateTicket({ supplierId: v || undefined, supplierName: suppliers.find((supplier) => supplier.id === v)?.name ?? activeTicket.supplierName })}
            options={suppliers.map((s) => ({ value: s.id, label: s.name }))}
            placeholder="Elegir proveedor…"
            disabled={editDisabled}
          />
          {!locked && (
            <Button
              size="sm"
              variant="ghost"
              className="mt-1 -ml-2"
              disabled={editDisabled}
              onClick={() => {
                if (!activeStore) return;
                setSupplierDraft({ ...newSupplier(activeStore.id), name: activeTicket.supplierName ?? "" });
                setCreatingSupplier(true);
              }}
            >
              + Nuevo proveedor
            </Button>
          )}
          {!activeTicket.supplierId && <TextField label="Nombre del proveedor (si no está en la lista)" value={activeTicket.supplierName ?? ""} disabled={editDisabled} onChange={(event) => updateTicket({ supplierName: event.target.value })} />}
          {(activeTicket.supplierId == null || supplierSuggestion) && activeTicket.supplierName && draft.origin === "pdf" && (
            <div className="mt-1 text-xs text-on-surface-soft">
              Proveedor detectado: {supplierSuggestion}{" "}
              {matchingSupplier ? (
                <Button size="sm" variant="ghost" className="px-1!" disabled={editDisabled} onClick={() => updateTicket({ supplierId: matchingSupplier.id })}>
                  Usar {matchingSupplier.name}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="px-1!"
                  disabled={editDisabled}
                  onClick={() => {
                    if (!activeStore) return;
                    setSupplierDraft({ ...newSupplier(activeStore.id), name: supplierSuggestion ?? activeTicket.supplierName ?? "" });
                    setCreatingSupplier(true);
                  }}
                >
                  Crear {supplierSuggestion}
                </Button>
              )}
            </div>
          )}
        </div>
        <div>
          <TextField
            label="Fecha de la compra"
            type="date"
            value={draft.date || todayIso()}
            disabled={editDisabled}
            onChange={(e) => setDraft({ ...draft, date: e.target.value, dateInferred: false })}
          />
          {draft.dateInferred && <p className="text-xs text-on-surface-soft mt-1">Año sugerido según el documento — edítalo si no es correcto.</p>}
        </div>
        <div>
          {locked && legacyWholePurchase ? (
            <p className="text-xs text-on-surface-soft">
              Compra clasificada históricamente como {PURCHASE_PAYMENT_METHOD_LABEL[purchase.paymentMethod!]} (toda la compra).
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <TextField
            label="Folio del ticket"
            placeholder="3023"
            value={activeTicket.folio ?? ""}
            disabled={editDisabled}
            onChange={(e) => updateTicket({ folio: e.target.value || undefined })}
          />
          <SelectField
            label="Forma de pago"
            value={effectiveTicketMethod(activeTicket) ?? ""}
            disabled={saving || receiving || bulkCreating}
            onChange={(value) => locked
              ? setDraft((prev) => {
                  // Overlay sobre evidencia recibida: sin método = sin entrada.
                  const overlay = { ...prev.ticketPaymentMethods };
                  if (value) overlay[activeTicket.id] = value as PurchasePaymentMethod;
                  else delete overlay[activeTicket.id];
                  return { ...prev, ticketPaymentMethods: overlay };
                })
              : updateTicket({ paymentMethod: value ? (value as PurchasePaymentMethod) : undefined })}
            hint={locked ? "Clasificar mueve el dinero entre caja y adeudo de tarjeta; el inventario no cambia." : undefined}
            options={[
              { value: "", label: "Pendiente de clasificar" },
              ...PAYMENT_METHOD_OPTIONS.map((option) =>
                option.value === defaultMethod && !activeTicket.paymentMethod && !purchase.paymentMethod
                  ? { ...option, label: `${option.label} (última)` }
                  : option
              ),
            ]}
          />
          {locked && classificationDirty ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={savingLate}
              onClick={() => {
                setSavingLate(true);
                classifyPurchasePayment(purchase, { paymentMethod: uniformTicketMethod, ticketPaymentMethods: classificationOverlay() })
                  .then(() => {
                    toast.success("Forma de pago guardada.");
                  })
                  .catch((error) => {
                    // #558: a revision conflict explains itself and the
                    // capture stays open on the form.
                    toast.error(error instanceof StalePurchaseError
                      ? error.message
                      : "No se pudo guardar la forma de pago. Inténtalo de nuevo.");
                  })
                  .finally(() => setSavingLate(false));
              }}
            >
              Guardar forma de pago
            </Button>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-soft">
            {draft.origin === "pdf" && <Badge tone="info">PDF importado</Badge>}
            {locked && <Badge tone="success">Recibida</Badge>}
            {!locked && incompleteTickets.some((ticket) => ticket.id === activeTicket.id) && <Badge tone="warning">Revisar</Badge>}
            {activeTicket.documentPath && (
              <Button
                size="sm"
                variant="ghost"
                className="px-1!"
                onClick={async () => {
                  try {
                    const url = await openPurchasePdf(activeTicket.documentPath!);
                    window.open(url, "_blank");
                  } catch {
                    toast.error("No se pudo abrir el documento.");
                  }
                }}
              >
                Ver documento original
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* ── Resolución global de importes ── */}
      {activeUnknownCount > 0 && !locked && (
        <div className="rounded-lg bg-warning/10 p-3 flex flex-col sm:flex-row sm:items-center gap-2">
          <p className="text-sm text-ink flex-1">
            Hay {activeUnknownCount} {activeUnknownCount === 1 ? "importe sin interpretar" : "importes sin interpretar"} en este ticket. ¿Qué
            significan en su documento?
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={editDisabled} onClick={() => resolveTicketAmounts("unit")}>
              Unitarios
            </Button>
            <Button size="sm" variant="secondary" disabled={editDisabled} onClick={() => resolveTicketAmounts("line")}>
              Total por línea
            </Button>
          </div>
        </div>
      )}

      </>}
      <div className={review ? "space-y-4" : "grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_19rem] gap-4 items-start"}>
      {!review && linesSection}
        {!locked && pendingAnomalies.length > 0 && (
          <div className="rounded-lg bg-warning/10 p-3 space-y-2 xl:col-span-2">
            <p className="text-sm font-medium text-ink">Costos excepcionales por confirmar</p>
            <ul className="space-y-1">
              {pendingAnomalies.map((warning) => (
                <li key={`${warning.lineId}:${warning.kind}`} className="text-sm text-ink">{warning.message}</li>
              ))}
            </ul>
            <TextArea
              label="Motivo del costo excepcional"
              placeholder="P. ej. proveedor especial, talla premium…"
              rows={2}
              value={anomalyReason}
              onChange={(e) => setAnomalyReason(e.target.value)}
            />
            <Button size="sm" variant="secondary" disabled={!anomalyReason.trim()} onClick={confirmAnomalousCosts}>
              Confirmar costo excepcional con este motivo
            </Button>
            <p className="text-xs text-on-surface-soft">
              El valor se conserva exactamente como lo capturaste; el motivo queda registrado en la compra.
            </p>
          </div>
        )}

      {/* ── Totales y reconciliación (contenido, no footer) ── */}
      {!review && <Card className="space-y-3 xl:sticky xl:top-36">
        <h2 className="font-semibold text-ink">Totales de {activeTicket.folio ? `#${activeTicket.folio}` : `Ticket ${tickets.indexOf(activeTicket) + 1}`}</h2>
        <div className="flex justify-between gap-3 text-sm">
          <span className="text-ink-soft">Subtotal de productos de este ticket</span>
          <span className="font-semibold text-ink">{formatMoneyExact(activeTotals.merchandise)}</span>
        </div>
        <div className="space-y-3">
          <TextField
            label="Descuento"
            aria-label="Descuento"
            id={ticketAmountKey(activeTicket.id, "discount")}
            error={fieldError(ticketAmountKey(activeTicket.id, "discount"))}
            hint="Pesos descontados por el proveedor."
            inputMode="decimal"
            disabled={editDisabled}
            value={amountDrafts[ticketAmountKey(activeTicket.id, "discount")] ?? (activeTicket.discount ?? 0).toString()}
            onChange={(e) => setAdjustment("discount", e.target.value)}
          />
          <TextField
            label="Envío"
            aria-label="Envío"
            id={ticketAmountKey(activeTicket.id, "shipping")}
            error={fieldError(ticketAmountKey(activeTicket.id, "shipping"))}
            hint="Cargo del proveedor; no el traslado para surtir."
            inputMode="decimal"
            disabled={editDisabled}
            value={amountDrafts[ticketAmountKey(activeTicket.id, "shipping")] ?? (activeTicket.shipping ?? 0).toString()}
            onChange={(e) => setAdjustment("shipping", e.target.value)}
          />
          <TextField
            label="Impuestos"
            aria-label="Impuestos"
            id={ticketAmountKey(activeTicket.id, "tax")}
            error={fieldError(ticketAmountKey(activeTicket.id, "tax"))}
            hint="Solo el importe adicional que no esté incluido en los productos."
            inputMode="decimal"
            disabled={editDisabled}
            value={amountDrafts[ticketAmountKey(activeTicket.id, "tax")] ?? (activeTicket.tax ?? 0).toString()}
            onChange={(e) => setAdjustment("tax", e.target.value)}
          />
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-ink-soft">Total calculado de este ticket</span>
          <span>{formatMoneyExact(activeTotals.calculated)}</span>
        </div>
        <TextField
          label="Total pagado"
          aria-label="Total pagado"
            id={ticketAmountKey(activeTicket.id, "totalConfirmed")}
            error={fieldError(ticketAmountKey(activeTicket.id, "totalConfirmed"))}
          hint="Lo que pagaste por este ticket, incluidos sus ajustes y su envío."
          inputMode="decimal"
          disabled={editDisabled}
          value={amountDrafts[ticketAmountKey(activeTicket.id, "totalConfirmed")] ?? activeTicket.totalConfirmed.toString()}
          onChange={(e) => setTotalPaid(e.target.value)}
        />
        {mismatch > (draft.tickets ? 0.005 : 0.5) && !locked && (
          <div className="rounded-lg bg-warning/10 p-3 space-y-2">
            <p className="text-sm text-ink">
              Hay una diferencia de {formatMoneyExact(mismatch)} entre la mercancía registrada y el total pagado.
            </p>
            {hasUnknown && (
              <p className="text-xs text-on-surface-soft">
                Además, hay importes del PDF que no pudimos interpretar (unitario vs total de línea): revisa el costo
                unitario de cada línea marcada.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!draft.tickets && !mismatchConfirmed && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setDraft({ ...draft, confirmedMismatchAmount: mismatch })}
                >
                  Recibir así, con diferencia de {formatMoney(mismatch)}
                </Button>
              )}
              {mismatchConfirmed && <Badge tone="info">Diferencia confirmada ({formatMoneyExact(mismatch)})</Badge>}
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2 border-t border-edge pt-3">
          {tickets.indexOf(activeTicket) > 0 && <Button size="sm" variant="secondary" disabled={editDisabled && !locked} onClick={() => { const id = tickets[tickets.indexOf(activeTicket) - 1].id; selectTicket(id); setFocusTarget(ticketAmountKey(id, "totalConfirmed")); }}>Ticket anterior</Button>}
          {tickets.indexOf(activeTicket) < tickets.length - 1 && <Button size="sm" variant="secondary" disabled={editDisabled && !locked} onClick={() => { const id = tickets[tickets.indexOf(activeTicket) + 1].id; selectTicket(id); setFocusTarget(ticketAmountKey(id, "totalConfirmed")); }}>Siguiente ticket</Button>}
          <Button size="sm" variant="secondary" onClick={showReview}>Revisar toda la compra</Button>
          {!locked && tickets.length > 1 && !draft.lines.some((line) => line.ticketId === activeTicket.id) && <Button size="sm" variant="ghost" disabled={editDisabled} onClick={removeTicket}>Quitar ticket vacío</Button>}
        </div>
      </Card>}
      </div>
      {review && <>
      {/* ── Gastos separados del documento del proveedor ── */}
      <div className="border-t border-edge pt-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold text-ink">Gastos de surtido</h3>
            <p className="text-xs text-ink-soft mt-1">
              {draft.costingMethod === "latest_purchase" ? "Marca los gastos que se repartirán entre todas las piezas del viaje. La entrega y los empaques son gastos de venta: se reparten aparte y se cuentan al vender. El envío del proveedor se captura en su ticket." : "Se registran aparte del total del proveedor y no cambian el costo por pieza."}
            </p>
          </div>
          {!locked && (
            <Button size="sm" variant="secondary" disabled={editDisabled} onClick={addExpense}>
              + Agregar gasto
            </Button>
          )}
        </div>

        {sourcingExpenses.length === 0 ? (
          <p className="text-sm text-on-surface-soft">No hay gastos adicionales registrados.</p>
        ) : (
          <div className="space-y-3">
            {sourcingExpenses.map((expense) => (
              <Card
                key={expense.id}
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1.2fr_0.7fr_1.2fr_auto] gap-3 items-end p-3!"
              >
                <SelectField
                  label="Tipo de gasto"
                  value={expense.category}
                  disabled={editDisabled}
                  onChange={(category) => updateExpense(expense.id, { category })}
                  options={EXPENSE_CATEGORY_OPTIONS}
                />
                <TextField
                  label="Importe"
                  inputMode="decimal"
                  placeholder="0.00"
                  required
                  disabled={editDisabled}
                  value={expenseAmountDrafts[expense.id] ?? (expense.amount > 0 ? expense.amount.toFixed(2) : "")}
                  onChange={(e) => setExpenseAmount(expense.id, e.target.value)}
                />
                <TextField
                  label="Descripción (opcional)"
                  placeholder="4 camiones"
                  disabled={editDisabled}
                  value={expense.description ?? ""}
                  onChange={(e) => updateExpense(expense.id, { description: e.target.value })}
                />
                {!locked && (
                  <Button size="sm" variant="ghost" disabled={editDisabled} onClick={() => removeExpense(expense.id)}>
                    Quitar
                  </Button>
                )}
                {draft.costingMethod === "latest_purchase" && (isSaleExpense(expense) ? (
                  <p className="sm:col-span-2 lg:col-span-4 text-xs text-on-surface-soft">
                    Se reparte entre las piezas del viaje y se cuenta al vender; no entra al costo del inventario.
                  </p>
                ) : (
                  <div className="sm:col-span-2 lg:col-span-4"><CheckboxField label="Costo del inventario" caption="Repartir este gasto entre las piezas del viaje"
                    disabled={editDisabled}
                    checked={expense.includeInInventoryCost ?? expense.category === "sourcing_transport"}
                    onChange={(includeInInventoryCost) => { if (!locked) updateExpense(expense.id, { includeInInventoryCost }); }} /></div>
                ))}
              </Card>
            ))}
          </div>
        )}

        <div className="rounded-lg border border-edge p-3 space-y-1 text-sm">
          <div className="flex justify-between gap-3">
            <span className="text-ink-soft">Gastos adicionales</span>
            <span>{formatMoneyExact(sourcingExpenseTotal)}</span>
          </div>
          <div className="flex justify-between gap-3 font-semibold">
            <span>Total de tickets + gastos</span>
            <span>{formatMoneyExact(recordedTotal)}</span>
          </div>
        </div>
      </div>

      {/* ── Gastos agregados después de recibir (FER-02, solo compras recibidas) ── */}
      {locked && draft.costingMethod === "latest_purchase" && (
        <div className="border-t border-edge pt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold text-ink">Gastos agregados después de recibir</h3>
              <p className="text-xs text-ink-soft mt-1">
                Se suman al total desembolsado y, si son de venta, se reparten entre las piezas. El costo del inventario ya recibido no cambia.
              </p>
            </div>
            {!lateExpense && (
              <Button size="sm" variant="secondary" onClick={() => {
                lateExpenseContext.current = createIncidentContext("receiving", draft.storeId, diagnostics.current!.tracker.sessionId);
                setLateExpense({ id: uid("pe"), category: "customer_delivery", amount: 0 });
                recordOperational(lateExpenseContext.current, "editor_create_opened");
              }}>
                + Agregar gasto después de recibir
              </Button>
            )}
          </div>
          {(draft.saleCostAdjustments ?? []).length === 0 && !lateExpense && (
            <p className="text-sm text-on-surface-soft">Ningún gasto agregado después de recibir.</p>
          )}
          {(draft.saleCostAdjustments ?? []).map((entry) => {
            const pieces = (entry.allocations ?? []).reduce((sum, allocation) => sum + (quantityByLineId.get(allocation.lineId) ?? 0), 0);
            return (
              <div key={entry.id} className="rounded-lg border border-edge p-3 text-sm space-y-1">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="font-medium text-ink">{PURCHASE_EXPENSE_CATEGORY_LABEL[entry.category]}{entry.description ? ` · ${entry.description}` : ""}</span>
                  <span>{formatMoneyExact(entry.amount)}</span>
                </div>
                <p className="text-xs text-on-surface-soft">
                  {formatDate(entry.at)}
                  {entry.allocations ? ` · repartido entre ${pieces} ${pieces === 1 ? "pieza" : "piezas"} como gasto de venta` : " · sin reparto: solo se registra el desembolso"}
                </p>
              </div>
            );
          })}
          {lateExpense && (
            <Card className="p-3! grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1.2fr_0.7fr_1.2fr_auto] gap-3 items-end">
              <SelectField
                label="Tipo de gasto"
                value={lateExpense.category}
                onChange={(category) => setLateExpense({ ...lateExpense!, category })}
                options={EXPENSE_CATEGORY_OPTIONS}
              />
              <TextField
                label="Importe"
                inputMode="decimal"
                placeholder="0.00"
                required
                value={lateAmountDraft}
                onChange={(e) => {
                  setLateAmountDraft(e.target.value);
                  const parsed = parseAmount(e.target.value);
                  setLateExpense({ ...lateExpense!, amount: parsed == null ? 0 : moneyToCents(parsed) / 100 });
                }}
              />
              <TextField
                label="Descripción (opcional)"
                value={lateExpense.description ?? ""}
                onChange={(e) => setLateExpense({ ...lateExpense!, description: e.target.value || undefined })}
              />
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" disabled={savingLate} onClick={() => {
                  if (lateExpenseContext.current) recordOperational(lateExpenseContext.current, "editor_cancelled");
                  setLateExpense(null); setLateAmountDraft("");
                }}>
                  Cancelar
                </Button>
                <Button size="sm" disabled={savingLate} onClick={() => void saveLateExpense()}>
                  {savingLate ? "Guardando…" : "Guardar gasto"}
                </Button>
              </div>
              <p className="sm:col-span-2 lg:col-span-4 text-xs text-on-surface-soft">
                {isSaleExpense(lateExpense)
                  ? "Se repartirá entre las piezas del viaje como gasto de venta, con centavos exactos."
                  : "Se registrará en el total desembolsado; no cambia el costo del inventario."}
              </p>
            </Card>
          )}
        </div>
      )}

      {draft.costingMethod === "latest_purchase" && (
        <Card className="bg-surface-muted! space-y-3">
          <h3 className="font-semibold text-ink">Costo del inventario de esta compra</h3>
          <p className="text-sm text-ink-soft">Al recibir, se usará el costo completo de la última compra, sin promediar con las piezas que ya tenías. Los centavos del reparto se conservan en el total.</p>
          {hasUnknown ? <p className="text-sm text-ink-soft">Interpreta los importes del PDF para revisar el costo completo.</p> : allocationError ? <p role="alert" className="text-danger">{allocationError}</p> : <>
            <div className="flex justify-between gap-3 text-sm"><span>Productos de todos los tickets</span><span>{formatMoneyExact(merchandise)}</span></div>
            <div className="flex justify-between gap-3 text-sm"><span>Envío y ajustes de los tickets</span><span>{formatMoneyExact(allocations.reduce((sum, allocation) => sum + allocation.supplierAdjustmentCents, 0) / 100)}</span></div>
            <div className="flex justify-between gap-3 text-sm"><span>Gastos del viaje repartidos</span><span>{formatMoneyExact(allocations.reduce((sum, allocation) => sum + allocation.sourcingExpenseCents, 0) / 100)}</span></div>
            {saleCentsTotal > 0 && <div className="flex justify-between gap-3 text-sm"><span>Gastos de venta repartidos</span><span>{formatMoneyExact(saleCentsTotal / 100)}</span></div>}
            <div className="flex justify-between gap-3 font-semibold"><span>Costo completo de las piezas</span><span>{formatMoneyExact(allocations.reduce((sum, allocation) => sum + allocation.totalCents, 0) / 100)}</span></div>
            <Disclosure label="Ver costo por producto">
            {[...productCosts].map(([id, cost]) => {
              const sale = saleByProduct.get(id);
              return (
                <div key={id} className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-sm">
                  <span className="min-w-0 truncate">{products.find((product) => product.id === id)?.name ?? draft.lines.find((line) => line.productId === id)?.name} · {cost.quantity} piezas</span>
                  <span className="shrink-0">{formatMoneyExact(cost.cents / 100 / cost.quantity)} por pieza</span>
                  {sale && sale.cents > 0 && <span className="w-full text-right text-on-surface-soft">más {formatMoneyExact(sale.cents / 100 / sale.quantity)} de gasto de venta por pieza</span>}
                </div>
              );
            })}
            </Disclosure>
          </>}
        </Card>
      )}

      <TextArea
        label="Notas"
        value={draft.notes ?? ""}
        disabled={editDisabled}
        onChange={(e) => setDraft({ ...draft, notes: e.target.value || undefined })}
      />

      <Disclosure label={`Revisar productos (${draft.lines.length} renglones)`}>{linesSection}</Disclosure>
      </>}
      </section>

      {locked ? (
        <p className="text-sm text-on-surface-soft">
          Compra recibida: el inventario ya se actualizó y esta compra ya no se puede editar ni borrar.
        </p>
      ) : (
        /* Sticky footer: total, diferencia y acciones — nothing else.
           #971: mismo patrón visual de la barra persistente de Pedidos. */
        <div role="group" aria-label="Acciones de la compra" className="sticky z-30 mt-4 border border-edge bg-paper/95 backdrop-blur-sm px-4 py-2.5 shadow-lift bottom-[var(--bottom-nav-height,calc(4.75rem+env(safe-area-inset-bottom)))] md:bottom-4 rounded-lg">
          <div className="max-w-5xl mx-auto">
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
              <span className="text-ink-soft">
                Compra {formatMoneyExact(calculated + sourcingExpenseTotal)}
                {!review && mismatch > 0.5 && <span className="text-warning"> · difiere {formatMoneyExact(mismatch)}</span>}
              </span>
              {blockReason && <Button size="sm" variant="ghost" className="text-xs text-danger! text-left whitespace-normal" onClick={showReview}>{blockReason} · Ver pendientes</Button>}
            </div>
            <div className="flex gap-2 mt-1.5">
              <Button variant="secondary" className="flex-1" disabled={saving || receiving || bulkCreating || incompleteExpenseCount > 0} onClick={() => void saveDraft(false)}>
                {saving ? "Guardando…" : "Guardar borrador"}
              </Button>
              <Button className="flex-1" disabled={saving || bulkCreating || !canReceive || incompleteExpenseCount > 0 || receiving} onClick={() => void saveDraft(true)}>
                {receiving ? "Recibiendo…" : "Recibir mercancía"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {creatingSupplier && supplierDraft && (
        <Sheet open onClose={() => setCreatingSupplier(false)} title="Nuevo proveedor">
          <SupplierForm
            supplier={supplierDraft}
            onDone={(saved) => {
                updateTicket({ supplierId: saved.id, supplierName: saved.name });
              setCreatingSupplier(false);
              setSupplierDraft(null);
            }}
          />
        </Sheet>
      )}

      {productLineIdx !== null && productDraft && activeStore && (
        <Sheet
          open
          onClose={() => {
            setProductLineIdx(null);
            setProductDraft(null);
          }}
          title="Nuevo producto"
        >
          <ProductMiniForm
            draft={productDraft}
            isTiered={isTiered}
            tiers={tiersForStore(activeStore)}
            onDone={async (saved) => {
              const context = miniProductContext.current ?? createIncidentContext("product", activeStore.id);
              const startedAt = performance.now();
              const attempt = ++miniProductAttempts.current;
              recordOperational(context, "product_status_selected", { productId: saved.id, productStatus: saved.status ?? "draft" });
              recordOperational(context, "save_attempted", { productId: saved.id, productStatus: saved.status ?? "draft", attempt });
              try {
                await upsertProduct({
                  ...saved,
                  slug: uniqueProductSlug(products, activeStore.id, saved.id, slugify(saved.name), saved.slug),
                  ...(isTiered ? { quantityOnHand: saved.quantityOnHand ?? 0 } : {}),
                }, undefined, context);
              } catch (error) {
                recordOperational(context, "save_rejected", { stage: "persistence", errorCode: safeIncidentErrorCode(error, "product", "persistence"), reason: "server_rejected", durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt });
                throw error;
              }
              recordOperational(context, "save_succeeded", { productId: saved.id, durationMs: Math.max(0, Math.round(performance.now() - startedAt)), attempt });
              setProductQueries((previous) => ({ ...previous, [draft.lines[productLineIdx].lineId!]: saved.name }));
              // Creating a product links it to the line but never rewrites
              // the ticket's captured text or cost (#206): the mini form was
              // prefilled FROM the line; its edits belong to the product
              // master, not retroactively to the purchase line.
              const captured = draft.lines[productLineIdx].name.trim();
              updateLine(productLineIdx, {
                productId: saved.id,
                name: captured || saved.name,
                matchStatus: "new_product",
              });
              setProductLineIdx(null);
              setProductDraft(null);
            }}
            onDraftChange={setProductDraft}
          />
        </Sheet>
      )}
    </div>
  );
}

function FilterChip({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <Button
      size="sm"
      variant={active ? "primary" : "ghost"}
      className="rounded-full! px-3! py-1.5! text-xs!"
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

// Minimal product creator for the purchase flow (F2). Creates a product with
// name + cost + sale price (private by default; toggle to publish). The full
// ProductForm (photo, categories, SEO) is filled later from the catalog. Caller
// owns the draft via onDraftChange so it can upsert+pick on save.
function ProductMiniForm({
  draft,
  isTiered,
  tiers,
  onDone,
  onDraftChange,
}: {
  draft: Product;
  isTiered: boolean;
  tiers: PriceTierDef[];
  onDone: (saved: Product) => Promise<void>;
  onDraftChange: (p: Product) => void;
}) {
  const [publish, setPublish] = useState(false);
  const [tierPrices, setTierPrices] = useState<Record<string, string>>(
    () => Object.fromEntries(Object.entries(draft.prices ?? {}).map(([k, v]) => [k, v?.toString() ?? "0"]))
  );
  const [price, setPrice] = useState(draft.price?.toString() ?? "0");
  const [cost, setCost] = useState(draft.cost?.toString() ?? "0");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const toast = useToast();

  async function save() {
    if (saving) return;
    if (!draft.name.trim()) {
      toast.error("Pon un nombre al producto.");
      return;
    }
    const saved: Product = {
      ...draft,
      name: draft.name.trim(),
      cost: parseAmount(cost),
      prices: isTiered
        ? Object.fromEntries(tiers.map((t) => [t.id, parseAmount(tierPrices[t.id]) ?? 0]))
        : draft.prices,
      price: isTiered ? draft.price : parseAmount(price),
      // Purchasing a product never publishes it by itself (invariant 5).
      status: publish ? "published" : "draft",
      isPublic: publish,
      updatedAt: nowIso(),
    };
    setSaving(true);
    setSaveError(null);
    try {
      await onDone(saved);
    } catch {
      setSaveError("No se pudo crear el producto. Revisa tu conexión e intenta de nuevo.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {saveError && <p role="alert" className="text-sm text-danger">{saveError}</p>}
      <TextField
        label="Nombre"
        placeholder="Ej. Anillo de plata 925"
        value={draft.name}
        onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
        autoFocus
      />
      <TextField label="Costo" inputMode="decimal" placeholder="0" value={cost} onChange={(e) => setCost(sanitizeDecimalInput(e.target.value))} />
      {isTiered ? (
        <div className={tiers.length > 2 ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
          {tiers.map((t) => (
            <TextField
              key={t.id}
              label={t.label}
              inputMode="decimal"
              placeholder="0"
              value={tierPrices[t.id] ?? ""}
              onChange={(e) => setTierPrices((m) => ({ ...m, [t.id]: sanitizeDecimalInput(e.target.value) }))}
            />
          ))}
        </div>
      ) : (
        <TextField label="Precio de venta" inputMode="decimal" placeholder="0" value={price} onChange={(e) => setPrice(sanitizeDecimalInput(e.target.value))} />
      )}
      <CheckboxField
        label="Publicar en el catálogo"
        checked={publish}
        onChange={setPublish}
        hint="Si no, queda como borrador privado. Completa la ficha después."
      />
      <Button full size="lg" onClick={() => void save()} disabled={saving || !draft.name.trim()}>
        {saving ? "Creando…" : "Crear producto"}
      </Button>
    </div>
  );
}

const PAYMENT_METHOD_OPTIONS = (Object.keys(PURCHASE_PAYMENT_METHOD_LABEL) as PurchasePaymentMethod[])
  .map((method) => ({ value: method, label: PURCHASE_PAYMENT_METHOD_LABEL[method] }));
